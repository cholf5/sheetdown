/**
 * 进程树工具：e2e 里唯一允许"杀进程"的地方。
 *
 * 为什么必须按**树**杀：Playwright 启动的 Electron 下面还挂着 renderer / GPU / utility 子进程，
 * 只杀主进程会留下一堆孤儿，它们继续吃内存；宿主就是这么被跑 e2e 的任务拖到 OOM 的。
 *
 * 为什么放在 `scripts/` 而不是只放 e2e 里：启动器（`e2e-dev.mjs` / `e2e-packaged.mjs`）与
 * 用例里的 teardown 用的是同一套规则，两处必须一致。
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const isWindows = process.platform === 'win32';

/**
 * 杀掉整棵进程树。**永不抛**：teardown 里失败只代表"已经没了"，不该盖住真正的测试结论。
 *
 * - Windows：`taskkill /T /F /PID`（`/T` 连子孙进程一起，`/F` 强制）；
 * - POSIX：先试进程组（spawn 时带 `detached` 才有），再退回单进程 `SIGKILL`，最后 `pkill -P` 清子进程。
 */
export function killProcessTree(pid) {
  if (pid === undefined || pid === null || !Number.isInteger(pid) || pid <= 0) return false;
  if (isWindows) {
    const result = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    });
    return result.status === 0;
  }
  let killed = false;
  // 进程组：只有以 detached 启动时才存在；直接杀自己所在的组会误伤 runner，所以失败就忽略。
  try {
    process.kill(-pid, 'SIGKILL');
    killed = true;
  } catch {
    // 不是进程组组长，走下面的单进程路径。
  }
  try {
    process.kill(pid, 'SIGKILL');
    killed = true;
  } catch {
    // 已经退出。
  }
  spawnSync('pkill', ['-KILL', '-P', String(pid)], { stdio: 'ignore' });
  return killed;
}

/** PowerShell 里列 `electron.exe`：PID + 完整命令行（命令行是判定"属于本仓库"的唯一依据）。 */
function listWindowsElectron() {
  const script =
    'Get-CimInstance Win32_Process -Filter "Name=\'electron.exe\'" | ' +
    'ForEach-Object { "$($_.ProcessId)`t$($_.CommandLine)" }';
  const result = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    {
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  if (result.status !== 0 || typeof result.stdout !== 'string') return [];
  return result.stdout
    .split(/\r?\n/u)
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const [rawPid, ...rest] = line.split('\t');
      return { pid: Number(rawPid), commandLine: rest.join('\t') };
    })
    .filter((entry) => Number.isInteger(entry.pid) && entry.pid > 0);
}

function listPosixElectron() {
  const result = spawnSync('ps', ['-axo', 'pid=,command='], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.status !== 0 || typeof result.stdout !== 'string') return [];
  return result.stdout
    .split(/\r?\n/u)
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const match = /^\s*(\d+)\s+(.*)$/u.exec(line);
      return match === null ? null : { pid: Number(match[1]), commandLine: match[2] ?? '' };
    })
    .filter((entry) => entry !== null);
}

/**
 * 列出**从本仓库的 node_modules/electron 启动**的 Electron 进程。
 *
 * 只认命令行里带 `<仓库>/node_modules/electron` 的：开发机 / CI 上可能还开着用户自己的
 * Sheetdown（或别的 Electron 应用），它们不是 e2e 的泄漏，不该被算进来。
 */
export function listRepoElectron(root) {
  const needle = path.join(root, 'node_modules', 'electron').replaceAll('\\', '/').toLowerCase();
  const entries = isWindows ? listWindowsElectron() : listPosixElectron();
  return entries.filter((entry) =>
    entry.commandLine.replaceAll('\\', '/').toLowerCase().includes(needle),
  );
}
