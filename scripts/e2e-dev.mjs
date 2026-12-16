#!/usr/bin/env node
/**
 * 开发态 e2e：用仓库里的 Electron 跑**除 packaged.test 之外**的全部用例。
 *
 * 为什么要单独一个收集器，而不是 `node --test "apps/desktop/e2e/*.test.mjs"`：
 * `packaged.test.mjs` 只该对着 `npm run e2e:packaged` 刚打出来的产物跑。混进来会怎样：
 * 开发机没有产物 → 静静地 SKIP；CI 里没有产物 → 按新策略变红，但那时红的是"收集方式"，
 * 不是"产物没验"。两边都不是我们想要的信息，所以这里明确把它排除。
 *
 * `--test-concurrency=1`：每个用例都会起一个 Electron；并行跑时"重算窗口关没关"这类
 * 时间断言会在 2 核 runner 上偶发地读到中间态（本机复现过）。e2e 要的是可重复，不是快。
 *
 * 进程安全（真实事故：e2e 留下的 Electron 把宿主拖到 OOM）：
 * - 子进程带 `SHEETDOWN_E2E=1`，主进程在这条路径上不弹任何关窗 / 关标签 / 退出确认；
 * - 无论正常结束、断言失败、超时还是异常，`finally` 里都按**进程树**强杀（Windows `taskkill /T /F`）；
 * - 跑完再扫一遍"本仓库 node_modules 下的 electron 进程"，有这次新漏出来的就打印 PID + 命令行、
 *   强杀，并让本次 e2e **失败**——下一次泄漏立刻变红，而不是默默吃内存。
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { killProcessTree, listRepoElectron } from './proc-tree.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const E2E = path.join(ROOT, 'apps', 'desktop', 'e2e');
const EXCLUDED = new Set(['packaged.test.mjs']);

/** 整轮 e2e 的上限。超时即杀树失败，不让一条卡住的用例把 runner 永远挂着。 */
const TIMEOUT_MS = Number(process.env.SHEETDOWN_E2E_TIMEOUT_MS ?? 60 * 60_000);

const files = readdirSync(E2E)
  .filter((name) => name.endsWith('.test.mjs') && !EXCLUDED.has(name))
  .sort()
  .map((name) => path.join(E2E, name));

if (files.length === 0) {
  console.error('apps/desktop/e2e 里没有可跑的用例');
  process.exit(1);
}

// e2e 会反复启动应用、打开夹具：userData 必须隔离到临时目录，否则最近打开列表会互相污染，
// 也会往开发机真实的列表里写夹具路径。需要更细隔离的用例（如最近列表）自己再覆盖这个变量。
const userData = mkdtempSync(path.join(tmpdir(), 'sheetdown-e2e-userdata-'));

/** 开跑前的快照：只用来区分"本来就在跑"和"这次漏出来的"，前者不参与判定。 */
const before = new Set(listRepoElectron(ROOT).map((proc) => proc.pid));

function runTests() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--test', '--test-concurrency=1', ...files], {
      cwd: ROOT,
      stdio: 'inherit',
      // 现有 e2e 的断言固定按中文文案写：统一把子进程语言钉成 zh-CN。
      // 语言相关的用例（locale.test.mjs）自己覆盖 SHEETDOWN_LOCALE=en。
      env: {
        ...process.env,
        SHEETDOWN_E2E: '1',
        SHEETDOWN_USER_DATA_DIR: userData,
        SHEETDOWN_LOCALE: 'zh-CN',
      },
    });

    let settled = false;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      console.error(`\ne2e 超过 ${TIMEOUT_MS}ms 未结束：强杀整棵进程树`);
      killProcessTree(child.pid);
    }, TIMEOUT_MS);

    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // 兜底：不管子进程是正常退出、断言失败、被超时强杀，还是自己抛了异常，
      // 都把整棵树收一遍（已经退干净的 PID 上这条命令只是空操作）。
      killProcessTree(child.pid);
      if (error !== null) reject(error);
      else resolve();
    };

    child.on('error', (error) => finish(error));
    child.on('exit', (code, signal) => {
      if (timedOut) finish(new Error('e2e 超时被终止'));
      else if (code === 0) finish(null);
      else finish(new Error(`e2e 退出码 ${code ?? 'null'}（signal ${signal ?? 'null'}）`));
    });
  });
}

let failure = null;
try {
  await runTests();
} catch (error) {
  failure = error;
} finally {
  try {
    rmSync(userData, { recursive: true, force: true });
  } catch {
    // 临时目录，删不掉就留给系统；别让清理失败盖住真正的测试结论。
  }
}

// 防未来泄漏：跑完扫一遍是否有本次新产生的 Electron 残留。
const leftovers = listRepoElectron(ROOT).filter((proc) => !before.has(proc.pid));
if (leftovers.length > 0) {
  console.error(`\n发现 ${leftovers.length} 个本仓库 Electron 进程残留（本次新产生），已强杀：`);
  for (const proc of leftovers) {
    console.error(`  PID ${proc.pid}  ${proc.commandLine}`);
    killProcessTree(proc.pid);
  }
  failure = new Error(`e2e 结束后仍有 ${leftovers.length} 个 Electron 进程残留`);
}

if (failure !== null) {
  console.error(failure.message);
  process.exit(1);
}
process.exit(0);
