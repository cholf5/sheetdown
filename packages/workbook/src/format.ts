/**
 * `sd fmt` 的引擎：把受管文件写成规范形态。
 *
 * 三条纪律：
 * 1. **只有字节需要变才写**：已经规范的返回空 `changes`，一个字节不碰（跑一次 fmt 之后 `git status` 应为空）。
 * 2. **写前自检语义**：把要写的文本再解析一次，与原文件逐项比（单元格 / 样式规则 / meta 表 / 公式集合）；
 *    比不出来或比不相等就进 `blocked`，绝不下手。fmt 不许改语义。
 * 3. **不碰非受管文件**：只认 `index.sd` 与"有 data.tsv 的 sheet 目录"里的四个受管文件；
 *    不建目录、不删文件（空的 style.css / formula.tsv 保持原样）。
 *
 * 规范形态的定义只有一处（`@sheetdown/check` 的 `canonicalizeManagedFile`），与 `sd check` 的
 * `layout/not-canonical` 完全共用：这样 fmt 写完，check 就不会再告警。
 */

import { canonicalizeManagedFile, managedFileSemanticsEqual } from '@sheetdown/check';
import { openWorkbook } from './open.js';
import { DATA_FILE, FORMULA_FILE, INDEX_FILE, META_FILE, STYLE_FILE } from './sheets.js';
import { joinPath, type Storage } from './storage.js';

/** 一个需要改写的受管文件（`file` 是 workbook 相对路径，`/` 分隔）。 */
export interface FormatChange {
  readonly file: string;
  readonly before: string;
  readonly after: string;
}

/** 想改但不敢改的文件。出现任何一条，调用方就不该写盘。 */
export type FormatBlockReason =
  /** 内容有 error，不存在可保存的规范形态 */
  | 'has-error'
  /** 规范化前后的解析结果不相等 —— 这一条永远意味着代码有 bug，不许写 */
  | 'semantics-changed'
  /** 规范形态自己不幂等（再规范化一次还会变） */
  | 'not-idempotent';

export interface FormatBlocked {
  readonly file: string;
  readonly reason: FormatBlockReason;
  readonly message: string;
}

export interface FormatPlan {
  readonly changes: readonly FormatChange[];
  readonly blocked: readonly FormatBlocked[];
}

/** 参与规范化的受管文件，顺序固定（index 在前，然后按 sheet 排序）。 */
async function managedFiles(storage: Storage, dir: string): Promise<readonly string[]> {
  const opened = await openWorkbook(storage, dir);
  const files: string[] = [];

  if (opened.project.index.exists) files.push(INDEX_FILE);

  for (const sheet of opened.sheets) {
    files.push(`${sheet.dir}/${DATA_FILE}`);
    files.push(`${sheet.dir}/${STYLE_FILE}`);
    files.push(`${sheet.dir}/${META_FILE}`);
    files.push(`${sheet.dir}/${FORMULA_FILE}`);
  }

  return files;
}

/**
 * 算一份格式化计划：读一遍受管文件，逐个算规范形态，过滤掉本来就规范的。
 *
 * 不写盘。有 error 的文件（`canonicalizeManagedFile` 返回 `null`）进 `blocked`，不在这里抛异常：
 * 判断"要不要整体拒绝"是调用方的事（`sd fmt` 的做法是：有 blocked 就一个文件也不写）。
 */
export async function planFormat(storage: Storage, dir: string): Promise<FormatPlan> {
  const changes: FormatChange[] = [];
  const blocked: FormatBlocked[] = [];

  for (const file of await managedFiles(storage, dir)) {
    const before = await storage.readText(joinPath(dir, ...file.split('/')));
    if (before === null) continue;

    const after = canonicalizeManagedFile(file, before);
    if (after === null) {
      blocked.push({
        file,
        reason: 'has-error',
        message: '内容有 error，不存在可保存的规范形态；先修 error。',
      });
      continue;
    }
    if (after === before) continue;

    if (!managedFileSemanticsEqual(file, before, after)) {
      blocked.push({
        file,
        reason: 'semantics-changed',
        message: '规范化前后的解析结果不相等，拒绝写入（这是实现 bug，请报告）。',
      });
      continue;
    }

    // 幂等：规范形态再规范化一次必须还是自己。做不到就说明定义本身不稳。
    if (canonicalizeManagedFile(file, after) !== after) {
      blocked.push({
        file,
        reason: 'not-idempotent',
        message: '规范形态不幂等（再格式化一次还会变），拒绝写入。',
      });
      continue;
    }

    changes.push({ file, before, after });
  }

  return { changes, blocked };
}

/** 按计划写盘：只写计划里的文件，别的都不碰。返回写过的相对路径。 */
export async function applyFormat(
  storage: Storage,
  dir: string,
  changes: readonly FormatChange[],
): Promise<readonly string[]> {
  const written: string[] = [];
  for (const change of changes) {
    await storage.writeText(joinPath(dir, ...change.file.split('/')), change.after);
    written.push(change.file);
  }
  return written;
}
