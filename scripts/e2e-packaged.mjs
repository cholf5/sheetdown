#!/usr/bin/env node
/**
 * 打包冒烟：**打完包 → 把产物里的东西解出来 → 拿解出来的可执行文件跑 e2e**。
 *
 * 为什么不是"打包后跑 `electron .`"：那样测的还是仓库。`process.cwd()`、资源绝对路径、
 * asar 里的 preload、少一个 dll 的问题，只有真的从产物启动才看得见。
 *
 * 流程（Windows 优先，其它平台退到 `--dir` 的未打包目录）：
 * 1. `npm run build`——`@sheetdown/*` 要先进 `out/main/index.js`；
 * 2. Windows：`electron-builder --win zip`，用 PowerShell 的 `ZipFile` 列一遍条目（顺手断言
 *    源码 / 测试 / 夹具 / .git 没混进去），再解到临时目录；
 *    其它平台：`electron-builder --dir`，直接用 `release` 下的可执行文件；
 * 3. `node --test apps/desktop/e2e/packaged.test.mjs`，用 `SHEETDOWN_PACKAGED_APP` 指过去。
 *
 * 不需要签名的钥匙串、不需要发布 token：这一步只证明"装之前那个 exe 能跑"。
 */
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DESKTOP = path.join(ROOT, 'apps', 'desktop');
const RELEASE = path.join(DESKTOP, 'release');
const isWindows = process.platform === 'win32';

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
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} ${args.join(' ')} 退出码 ${code}`));
    });
  });
}

function capture(command, args) {
  return new Promise((resolve, reject) => {
    // 不走 shell：PowerShell 脚本里全是 `|` 与引号，交给 cmd 会被拆得七零八落。
    const child = spawn(command, args, { cwd: ROOT, shell: false });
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

/** 解 zip 并列出条目（Windows 用 .NET 的 ZipFile，不引第三方库）。 */
async function unzipWindows(zipPath, destination) {
  const script = [
    '$ErrorActionPreference = "Stop"',
    'Add-Type -AssemblyName System.IO.Compression.FileSystem',
    `$zip = [IO.Compression.ZipFile]::OpenRead('${zipPath.replaceAll("'", "''")}')`,
    '$zip.Entries | ForEach-Object { $_.FullName }',
    '$zip.Dispose()',
    `[IO.Compression.ZipFile]::ExtractToDirectory('${zipPath.replaceAll("'", "''")}', '${destination.replaceAll("'", "''")}')`,
  ].join('; ');
  const stdout = await capture('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    script,
  ]);
  return stdout.split(/\r?\n/u).filter((line) => line !== '');
}

async function listZipUnix(zipPath) {
  try {
    const stdout = await capture('unzip', ['-Z1', zipPath]);
    return stdout.split(/\r?\n/u).filter((line) => line !== '');
  } catch {
    return null;
  }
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
  const asar = entries.find((entry) => entry.endsWith('resources/app.asar'));
  if (asar === undefined)
    throw new Error('产物里没有 resources/app.asar：asar 没开或者 entries 变了');
  log(`产物清单干净：${entries.length} 个条目，含 resources/app.asar`);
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

log('构建 workspace（out/ 是打包的唯一输入）');
await run('npm', ['run', 'build'], { shell: isWindows });

let executablePath = null;
let scratch = null;

if (isWindows) {
  log('打包 Windows 免安装 zip');
  await electronBuilder(['--win', 'zip']);
  const zip = newest(/^Sheetdown-.*\.zip$/u);
  if (zip === null) throw new Error(`${RELEASE} 里没有 zip 产物`);
  console.log(`  产物：${path.basename(zip.full)} ${humanSize(zip.size)}`);
  scratch = await mkdtemp(path.join(tmpdir(), 'sheetdown-packaged-'));
  const entries = await unzipWindows(zip.full, scratch);
  assertClean(entries);
  executablePath = findExecutable(scratch);
} else {
  log(`打包 ${process.platform} 的未打包目录（--dir）`);
  await electronBuilder(['--dir']);
  const archive = newest(/\.(dmg|AppImage)$/u);
  if (archive !== null) {
    const entries = await listZipUnix(archive.full);
    console.log(
      `  归档：${path.basename(archive.full)} ${humanSize(archive.size)}${
        entries === null ? '（列不出条目，跳过清单断言）' : `（${entries.length} 个条目）`
      }`,
    );
  }
  executablePath = findExecutable(RELEASE);
}

if (executablePath === null) throw new Error('产物里找不到可执行文件');
console.log(`  启动：${executablePath}`);

const cleanup = async () => {
  if (scratch !== null) await rm(scratch, { recursive: true, force: true });
};

try {
  log('跑打包后的 e2e 冒烟（打开 → 改一格 → 保存 → 磁盘字节）');
  await run(
    process.execPath,
    ['--test', '--test-concurrency=1', 'apps/desktop/e2e/packaged.test.mjs'],
    { env: { SHEETDOWN_PACKAGED_APP: executablePath, NODE_OPTIONS: '' } },
  );
} finally {
  await cleanup();
}

log('打包冒烟通过');
