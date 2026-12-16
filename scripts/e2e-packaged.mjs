#!/usr/bin/env node
/**
 * 打包冒烟：**打完包 → 从产物里取出可执行文件 → 用它跑 e2e**。
 *
 * 为什么不是"打包后跑 `electron .`"：那样测的还是仓库。`process.cwd()`、资源绝对路径、
 * asar 里的 preload、少一个 dll 的问题，只有真的从产物启动才看得见。
 *
 * 三个平台取的是各自**真正会发给用户的那个包**，不是未打包目录：
 *
 * - Windows：`--win nsis zip`，把 zip 用 .NET 的 `ZipFile` 解开（顺手断言源码 / 测试 / 夹具没混进去）；
 * - Linux：`--linux AppImage`，用 AppImage 自带的 `--appimage-extract` 解开（不需要 FUSE）；
 * - macOS：`--mac dmg`，**arm64 与 x64 都产**（未签名意味着 Intel 用户没有别的路），
 *   `hdiutil` 挂载只读卷 → 把 `.app` 拷出来 → ad-hoc 签名 → 启动。两台 arch 里只冒烟本机那一份；
 *   另一份没有执行路径，但字节来自同一个构建。arm64 上未签名 app 会被内核直接拒（不是 Gatekeeper
 *   弹窗）；ad-hoc 签名只改 CI 里这份副本，不改变发行语义，原因与发行版的差别写在 `docs/build.md`。
 *
 * 不需要签名的钥匙串、不需要发布 token：这一步只证明"发出去的那个包里，程序能跑、能写盘"。
 */
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { chmod, cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { downloadArtifact } from '@electron/get';
import { killProcessTree } from './proc-tree.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DESKTOP = path.join(ROOT, 'apps', 'desktop');
const RELEASE = path.join(DESKTOP, 'release');
const require = createRequire(import.meta.url);
const VERSION = require(path.join(DESKTOP, 'package.json')).version;
const isWindows = process.platform === 'win32';
const isMac = process.platform === 'darwin';

/** 打包产物里不该出现的东西。命中就是 `files` 白名单漏了。 */
const FORBIDDEN = [
  { pattern: /(^|\/)src\//u, why: '源码' },
  { pattern: /(^|\/)test\//u, why: '测试' },
  { pattern: /(^|\/)e2e\//u, why: 'e2e' },
  { pattern: /(^|\/)node_modules\//u, why: 'node_modules（依赖已打进 bundle）' },
  { pattern: /(^|\/)\.git\//u, why: '.git' },
  { pattern: /(^|\/)docs\//u, why: '文档' },
  { pattern: /(^|\/)spec\//u, why: '规范' },
  { pattern: /\.(test|spec)\.mjs$/u, why: '测试文件' },
  { pattern: /(^|\/)tsconfig/u, why: 'tsconfig' },
];

function log(message) {
  console.log(`\n▸ ${message}`);
}

/**
 * 启动一个子进程并等它结束。
 *
 * `finally` 语义写在这里：不管正常退出、非零退出、超时还是 spawn 异常，都按**进程树**强杀，
 * 免得 electron-builder / Electron 的子孙进程留在后台（真实事故：e2e 残留把宿主拖到 OOM）。
 * 已经退干净时 `killProcessTree` 只是空操作。
 */
function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: 'inherit',
      cwd: options.cwd ?? ROOT,
      // 只有 npm 需要 shell（Windows 上是 npm.cmd）。其余命令本身就是可执行文件，
      // 走 shell 会让"仓库路径里有空格"变成一条看不懂的报错。
      shell: options.shell === true,
      env: { ...process.env, ...options.env },
    });
    let settled = false;
    const timer =
      options.timeoutMs === undefined
        ? null
        : setTimeout(() => {
            console.error(`\n${command} 超过 ${options.timeoutMs}ms 未结束：强杀整棵进程树`);
            finish(new Error(`${command} ${args.join(' ')} 超时`));
          }, options.timeoutMs);

    const finish = (error) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      killProcessTree(child.pid);
      if (error === null) resolve();
      else reject(error);
    };

    child.on('error', (error) => finish(error));
    child.on('exit', (code) => {
      if (code === 0) finish(null);
      else finish(new Error(`${command} ${args.join(' ')} 退出码 ${code}`));
    });
  });
}

function capture(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    // 不走 shell：PowerShell 脚本里全是 `|` 与引号，交给 cmd 会被拆得七零八落。
    const child = spawn(command, args, { cwd: options.cwd ?? ROOT, shell: false });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('exit', (code) => (code === 0 ? resolve(stdout) : reject(new Error(stderr))));
  });
}

/** 直接调 electron-builder 的 CLI：`npm run` 会把额外参数放到 `--config` 后面，被当成未知参数。 */
function electronBuilder(args) {
  return run(
    process.execPath,
    [
      path.join(ROOT, 'node_modules', 'electron-builder', 'cli.js'),
      ...args,
      '--config',
      'electron-builder.yml',
      // 显式关掉发布：本脚本只产包与冒烟，上传是 release.yml 的事。
      '--publish',
      'never',
    ],
    { cwd: DESKTOP },
  );
}

function humanSize(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** 目录里最新的一个匹配文件（打包会留下旧产物，取新的那个）。 */
function newest(pattern) {
  if (!existsSync(RELEASE)) return null;
  const matches = readdirSync(RELEASE)
    .filter((name) => pattern.test(name))
    .map((name) => {
      const full = path.join(RELEASE, name);
      const stats = statSync(full);
      return { name, full, size: stats.size, mtime: stats.mtimeMs };
    })
    .sort((left, right) => right.mtime - left.mtime);
  return matches[0] ?? null;
}

/**
 * 按 arch 后缀**确定性**地挑 dmg。
 *
 * mac 现在一次产两份（arm64 / x64）。继续用 `newest(/\.dmg$/)` 会随机挑到不是本机架构的那一份，
 * 启动直接 SIGKILL（架构不对）。这里只认 `-mac-<arch>.dmg`，并且多于一个就报错——名字规则变了
 * 应当让人知道，而不是悄悄选一个。
 */
function dmgForArch(arch) {
  if (!existsSync(RELEASE)) return null;
  // 名字是 `dmg.artifactName` 的确定产物：连版本一起认，release/ 里躺着旧版本也不会挑错。
  const name = `Sheetdown-${VERSION}-mac-${arch}.dmg`;
  if (!existsSync(path.join(RELEASE, name))) return null;
  const full = path.join(RELEASE, name);
  return { name, full, size: statSync(full).size };
}

/** 递归列出文件（相对 root、POSIX 分隔符），给"产物里混了什么"的断言用。 */
async function walk(root) {
  const found = [];
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const relative = path.relative(root, full).split(path.sep).join('/');
      if (entry.isDirectory()) stack.push(full);
      else found.push(relative);
    }
  }
  return found;
}

async function unzipWindows(zipPath, destination) {
  const quoted = (value) => `'${value.replaceAll("'", "''")}'`;
  const script = [
    '$ErrorActionPreference = "Stop"',
    'Add-Type -AssemblyName System.IO.Compression.FileSystem',
    `$zip = [IO.Compression.ZipFile]::OpenRead(${quoted(zipPath)})`,
    '$zip.Entries | ForEach-Object { $_.FullName }',
    '$zip.Dispose()',
    `[IO.Compression.ZipFile]::ExtractToDirectory(${quoted(zipPath)}, ${quoted(destination)})`,
  ].join('; ');
  const stdout = await capture('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    script,
  ]);
  return stdout.split(/\r?\n/u).filter((line) => line !== '');
}

function assertClean(entries) {
  const problems = [];
  for (const entry of entries) {
    for (const rule of FORBIDDEN) {
      if (rule.pattern.test(entry)) problems.push(`${entry}（${rule.why}）`);
    }
  }
  if (problems.length > 0) {
    throw new Error(`产物里混进了不该进去的东西：\n  ${problems.join('\n  ')}`);
  }
  const asar = entries.find((entry) => /(^|\/)resources\/app\.asar$/iu.test(entry));
  if (asar === undefined)
    throw new Error('产物里没有 resources/app.asar：asar 没开或者 entries 变了');
  log(`产物清单干净：${entries.length} 个条目，含 ${asar}`);
}

/** 在 release 目录里找那个该被启动的可执行文件。 */
function findExecutable(root) {
  const candidates =
    process.platform === 'win32'
      ? ['Sheetdown.exe']
      : process.platform === 'darwin'
        ? ['Sheetdown.app/Contents/MacOS/Sheetdown']
        : ['sheetdown'];
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const name of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, name.name);
      const relative = path.relative(root, full).split(path.sep).join('/');
      if (candidates.includes(relative) && name.isFile()) return full;
      if (name.isDirectory() && relative.split('/').length < 4) stack.push(full);
    }
  }
  return null;
}

function findAppBundle(root) {
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.endsWith('.app')) return path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(path.join(dir, entry.name));
    }
  }
  return null;
}

// electron@45 在第一次 require 时才下载 dist（npm 的 postinstall 不负责它）；electron-builder
// 只认磁盘上的 electronDist 路径，所以先把这一步落实，否则 CI 上会报 "electronDist does not exist"。
log('确认 Electron 运行时');
require('electron');
const electronVersion = require('electron/package.json').version;

log('构建 workspace（out/ 是打包的唯一输入）');
await run('npm', ['run', 'build'], { shell: isWindows });

let executablePath = null;
let scratch = null;
let mountedAt = null;

try {
  if (isWindows) {
    log('打包 Windows：NSIS 安装包 + 免安装 zip');
    await electronBuilder(['--win', 'nsis', 'zip']);
    const zip = newest(/^Sheetdown-.*\.zip$/u);
    if (zip === null) throw new Error(`${RELEASE} 里没有 zip 产物`);
    console.log(`  产物：${path.basename(zip.full)} ${humanSize(zip.size)}`);
    scratch = await mkdtemp(path.join(tmpdir(), 'sheetdown-packaged-'));
    const entries = await unzipWindows(zip.full, scratch);
    assertClean(entries);
    executablePath = findExecutable(scratch);
  } else if (isMac) {
    const hostArch = process.arch === 'arm64' ? 'arm64' : process.arch === 'x64' ? 'x64' : null;
    if (hostArch === null) throw new Error(`不认识的 macOS 架构：${process.arch}`);

    log('打包 macOS：dmg（arm64 + x64，未签名未公证）');
    for (const arch of ['arm64', 'x64']) {
      // `electronDist` 只指向当前机器那一份。另一份 arch 用 @electron/get 下 zip 再指过去：
      // 不这样做的话，x64 包里会混进 arm64 的 Electron 二进制——能打出来，但启动就死。
      const extra = [];
      if (arch !== hostArch) {
        log(`下载 ${arch} 的 Electron 运行时（${electronVersion}）`);
        const zip = await downloadArtifact({
          version: electronVersion,
          platform: 'darwin',
          arch,
          artifactName: 'electron',
        });
        extra.push(`--config.electronDist=${zip}`);
      }
      await electronBuilder(['--mac', 'dmg', `--${arch}`, ...extra]);
    }

    const dmg = dmgForArch(hostArch);
    if (dmg === null) throw new Error(`${RELEASE} 里没有 macOS ${hostArch} 的 dmg 产物`);
    console.log(
      `  产物：${path.basename(dmg.full)} ${humanSize(dmg.size)}（冒烟跑本机 ${hostArch}）`,
    );

    scratch = await mkdtemp(path.join(tmpdir(), 'sheetdown-packaged-'));
    const mount = path.join(scratch, 'mnt');
    await mkdir(mount, { recursive: true });
    await run('hdiutil', ['attach', '-nobrowse', '-readonly', '-mountpoint', mount, dmg.full]);
    mountedAt = mount;
    try {
      const bundle = findAppBundle(mount);
      if (bundle === null) throw new Error('dmg 里没有 .app');
      const target = path.join(scratch, path.basename(bundle));
      // 从只读卷拷出来再签：挂载点上不能改字节，而 arm64 需要至少一份 ad-hoc 签名才能 exec。
      await cp(bundle, target, { recursive: true, verbatimSymlinks: true });
      await run('xattr', ['-dr', 'com.apple.quarantine', target]).catch(() => undefined);
      await run('codesign', ['--force', '--deep', '--sign', '-', target]);
      assertClean(await walk(target));
      // 从 scratch 找：`Sheetdown.app/Contents/MacOS/Sheetdown` 是相对这个根写的。
      executablePath = findExecutable(scratch);
    } finally {
      await run('hdiutil', ['detach', mount, '-quiet']).catch(() => undefined);
      mountedAt = null;
    }
  } else {
    log('打包 Linux：AppImage');
    await electronBuilder(['--linux', 'AppImage']);
    const appImage = newest(/^Sheetdown-.*\.AppImage$/u);
    if (appImage === null) throw new Error(`${RELEASE} 里没有 AppImage 产物`);
    console.log(`  产物：${path.basename(appImage.full)} ${humanSize(appImage.size)}`);

    scratch = await mkdtemp(path.join(tmpdir(), 'sheetdown-packaged-'));
    await chmod(appImage.full, 0o755);
    // AppImage 运行时自带解包器：容器里没有 FUSE 也能取到里面的字节。
    await run(appImage.full, ['--appimage-extract'], { cwd: scratch });
    const extracted = path.join(scratch, 'squashfs-root');
    assertClean(await walk(extracted));
    executablePath = findExecutable(extracted);
  }

  if (executablePath === null) throw new Error('产物里找不到可执行文件');
  console.log(`  启动：${executablePath}`);

  log('跑打包后的 e2e 冒烟（打开 → 改一格 → 保存 → 磁盘字节）');
  // 与开发态 e2e 同一条规矩：userData 指到临时目录，别把夹具路径写进真实的最近列表。
  const userData = await mkdtemp(path.join(tmpdir(), 'sheetdown-packaged-userdata-'));
  try {
    await run(
      process.execPath,
      ['--test', '--test-concurrency=1', 'apps/desktop/e2e/packaged.test.mjs'],
      {
        env: {
          SHEETDOWN_PACKAGED_APP: executablePath,
          NODE_OPTIONS: '',
          SHEETDOWN_USER_DATA_DIR: userData,
          // 打包冒烟里的中文断言依赖 zh-CN；语言由环境变量显式钉住，不随机器系统语言漂。
          SHEETDOWN_LOCALE: 'zh-CN',
          // 与开发态 e2e 同一条隔离：产物也走"不弹关窗 / 退出确认"的测试模式。
          SHEETDOWN_E2E: '1',
        },
        // 卡住的冒烟同样要收尾：超时后 `run()` 会杀整棵进程树（打包产物 → 它的 renderer / GPU）。
        timeoutMs: Number(process.env.SHEETDOWN_E2E_TIMEOUT_MS ?? 30 * 60_000),
      },
    );
  } finally {
    await rm(userData, { recursive: true, force: true }).catch(() => undefined);
  }
} finally {
  if (mountedAt !== null) {
    await run('hdiutil', ['detach', mountedAt, '-quiet']).catch(() => undefined);
  }
  if (scratch !== null) await rm(scratch, { recursive: true, force: true });
}

log('打包冒烟通过');
