#!/usr/bin/env node
/**
 * `sd fmt --check` 冒烟：CI 里跑，防止 fmt 的目标形态与 `sd check` 悄悄漂移。
 *
 * 步骤（全程在临时目录里拷副本，仓库工作区一个字节都不动）：
 * 1. 未格式化的副本：`sd fmt --check` 必须退出 1；
 * 2. `sd fmt` 必须退出 0，且只改受管文件（README 与空的 style.css / formula.tsv 不动）；
 * 3. 把格式化结果作为 git 基线，再跑一次 `sd fmt`，`git status` 必须为空（幂等、无多余改写）；
 * 4. 再 `sd fmt --check` 必须退出 0，且 `sd check --json` 里 0 个 error、0 条 layout/not-canonical。
 *
 * 夹具在 `scripts/fixtures/fmt/`，按字节保存（`.gitattributes` 里 `-text`）：CRLF 与 BOM 本身就是用例内容。
 * 需要先 `npm run build`（脚本跑的是 dist 里的真 `sd`）。
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE = path.join(ROOT, 'scripts', 'fixtures', 'fmt');
const SD = path.join(ROOT, 'packages', 'cli', 'dist', 'bin.js');

/** 临时仓库不要被本机的钩子 / 换行设置干扰：夹具里的 CRLF 是数据，不是要修的东西。 */
const GIT_CONFIG = [
  '-c',
  'core.hooksPath=',
  '-c',
  'core.autocrlf=false',
  '-c',
  'core.safecrlf=false',
  // CI runner 上没有全局 git 身份，`git commit` 会以“unable to auto-detect email address”
  // 失败，后面的幂等断言就成了假的。身份只活在这几条 `-c` 里，不写任何配置。
  '-c',
  'user.name=sheetdown-ci',
  '-c',
  'user.email=sheetdown-ci',
];

let problems = 0;

const ok = (text) => console.log(`  ✔ ${text}`);
const bad = (text) => {
  problems += 1;
  console.error(`  ✖ ${text}`);
};

function sd(args, cwd) {
  const result = spawnSync(process.execPath, [SD, ...args], { cwd, encoding: 'utf8' });
  if (result.error) throw result.error;
  return result;
}

function git(args, cwd) {
  const result = spawnSync('git', [...GIT_CONFIG, ...args], { cwd, encoding: 'utf8' });
  if (result.error) throw result.error;
  return result;
}

/** `git status --porcelain` → 相对路径列表。 */
function changedFiles(cwd) {
  return git(['status', '--porcelain'], cwd)
    .stdout.split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => line.slice(3).trim());
}

if (!existsSync(SD)) {
  console.error(`找不到 ${path.relative(ROOT, SD)}：先跑 npm run build。`);
  process.exit(1);
}

const workspace = await mkdtemp(path.join(tmpdir(), 'sheetdown-fmt-ci-'));
try {
  // 夹具根目录里就是 demo/，拷进临时工作区 → <临时>/demo
  await cp(FIXTURE, workspace, { recursive: true });
  git(['init', '-q'], workspace);
  git(['add', '-A'], workspace);
  const baseline = git(['commit', '-qm', 'fixture'], workspace);
  if (baseline.status !== 0) bad(`git 基线提交失败：${baseline.stderr.trim()}`);

  // 1. 未格式化 → 1
  const before = sd(['fmt', 'demo', '--check'], workspace);
  const firstLine = before.stdout.trim().split('\n')[0] ?? '';
  if (before.status !== 1) bad(`未格式化时 sd fmt --check 应退出 1，实际 ${before.status}`);
  else if (!firstLine.includes('需要格式化')) bad(`sd fmt --check 输出不对：${firstLine}`);
  else ok(`未格式化：sd fmt --check 退出 1（${firstLine}）`);

  // 2. 格式化 → 0，且只改受管文件
  const formatted = sd(['fmt', 'demo'], workspace);
  if (formatted.status !== 0)
    bad(`sd fmt 应退出 0，实际 ${formatted.status}：${formatted.stderr.trim()}`);
  const expected = [
    'demo/index.sd',
    'demo/items/data.tsv',
    'demo/items/formula.tsv',
    'demo/items/meta.toml',
    'demo/items/style.css',
    'demo/monsters/data.tsv',
  ];
  const changed = changedFiles(workspace).sort();
  if (JSON.stringify(changed) !== JSON.stringify([...expected].sort())) {
    bad(`改动的文件不对：\n    期望 ${expected.join(', ')}\n    实际 ${changed.join(', ')}`);
  } else {
    ok(`格式化只改受管文件（${changed.length} 个；README 与空的 style.css / formula.tsv 没动）`);
  }

  // 3. 幂等：以格式化结果为基线，再跑一次，工作区必须一个字节都不变
  git(['add', '-A'], workspace);
  const committed = git(['commit', '-qm', 'formatted'], workspace);
  if (committed.status !== 0) bad(`git 基线提交失败：${committed.stderr.trim()}`);
  const again = sd(['fmt', 'demo'], workspace);
  if (again.status !== 0) bad(`第二次 sd fmt 应退出 0，实际 ${again.status}`);
  const status = git(['status', '--porcelain'], workspace).stdout.trim();
  if (status !== '') bad(`再跑一次 sd fmt 后 git status 不空：\n${status}`);
  else ok('再跑 sd fmt 后 git status 空（幂等，没有多余改写）');

  // 4. --check → 0，且 check 里不再有 layout/not-canonical
  const after = sd(['fmt', 'demo', '--check'], workspace);
  if (after.status !== 0) bad(`格式化后 sd fmt --check 应退出 0，实际 ${after.status}`);
  else ok('格式化后 sd fmt --check 退出 0');

  const checked = sd(['check', 'demo', '--json'], workspace);
  const report = JSON.parse(checked.stdout);
  const notCanonical = report.issues.filter(
    (issue) => issue.code === 'layout/not-canonical',
  ).length;
  if (checked.status !== 0 || report.summary.errors !== 0 || notCanonical !== 0) {
    bad(
      `sd check 结果不对：退出 ${checked.status}、error ${report.summary.errors}、not-canonical ${notCanonical}`,
    );
  } else {
    ok('sd check：0 个 error、0 条 layout/not-canonical');
  }
} finally {
  await rm(workspace, { recursive: true, force: true });
}

if (problems > 0) {
  console.error(`\nsd fmt --check 冒烟失败：${problems} 项。`);
  process.exitCode = 1;
} else {
  console.log('\nsd fmt --check 冒烟通过。');
}
