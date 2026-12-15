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
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const E2E = path.join(ROOT, 'apps', 'desktop', 'e2e');
const EXCLUDED = new Set(['packaged.test.mjs']);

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

const result = spawnSync(process.execPath, ['--test', '--test-concurrency=1', ...files], {
  cwd: ROOT,
  stdio: 'inherit',
  // 现有 e2e 的断言固定按中文文案写：统一把子进程语言钉成 zh-CN。
  // 语言相关的用例（locale.test.mjs）自己覆盖 SHEETDOWN_LOCALE=en。
  env: { ...process.env, SHEETDOWN_USER_DATA_DIR: userData, SHEETDOWN_LOCALE: 'zh-CN' },
});

try {
  rmSync(userData, { recursive: true, force: true });
} catch {
  // 临时目录，删不掉就留给系统；别让清理失败盖住真正的测试结论。
}

if (result.error) throw result.error;
process.exit(result.status ?? 1);
