/**
 * workbook 读取结果与汇总诊断。
 *
 * 这里是"读出来能看"的最小形状：不涉及 Document、不涉及保存与冲突。
 */

import type { SheetData } from './cell.js';
import type { IndexFile } from './index-file.js';
import type { IssueLevel } from './issue.js';
import type { SheetMeta } from './meta.js';

/**
 * 汇总诊断：在格式层诊断上加"哪个文件 / 哪个 sheet"。
 *
 * `file` 是相对 workbook 根的路径（如 `items/meta.toml`），`sheet` 是 sheet 目录名。
 */
export interface WorkbookIssue {
  readonly level: IssueLevel;
  readonly code: string;
  readonly message: string;
  readonly file?: string;
  readonly sheet?: string;
  readonly row?: number;
  readonly column?: number;
}

/** 一个读出来的 sheet。 */
export interface WorkbookSheet {
  /** 目录名，也就是 sheet 名 */
  readonly dir: string;
  /** 显示名：`meta.name`，缺省用目录名 */
  readonly name: string;
  /** 排序键；`null` 表示没有 order（排在带 order 的之后） */
  readonly order: number | null;
  /** 冻结行数；`null` 表示不冻结 */
  readonly freezeRows: number | null;
  /** 冻结列数；`null` 表示不冻结 */
  readonly freezeCols: number | null;
  readonly data: SheetData;
  /** 解析后的元信息；`null` 表示 meta.toml 缺失或不合法 */
  readonly meta: SheetMeta | null;
}

/** workbook 本身。 */
export interface WorkbookProject {
  readonly dir: string;
  /** `index.exists` 为 `false` 表示目录里没有 index.sd */
  readonly index: IndexFile;
}

/** `openWorkbook` 的结果。读取只读不写，出错也不中断其他 sheet。 */
export interface OpenedWorkbook {
  readonly project: WorkbookProject;
  readonly sheets: readonly WorkbookSheet[];
  readonly issues: readonly WorkbookIssue[];
}
