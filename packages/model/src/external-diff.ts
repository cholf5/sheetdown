/**
 * 外部改动的行级 diff 模型（主进程按 `Document.externalDiff()` 算出来给界面画）。
 *
 * 它**复用** `ExternalReport.changes`（`external-diff.ts` 的单元级三元），不另做一套判定：
 * 变更行来自 `ExternalReport.changes` 里的 `row` 单元，上下文行只是从 base / ours / theirs
 * 那两份快照里取相邻行补齐；左右两侧固定是「当前内存快照（ours）」与「磁盘（theirs）」。
 */
import type { ConflictCode } from './document.js';

/** 行级 diff 里每个变更块上下各带多少行上下文。 */
export const EXTERNAL_DIFF_CONTEXT_LINES = 3;

/** 一行在左右两侧的样子；`null` = 这一边没有这一行（与空行不同）。 */
export interface ExternalDiffRowLine {
  /** 0 起算的行号（与 `data.tsv` 物理行号一致） */
  readonly row: number;
  /** 这一行是不是外部改动命中的变更行（`false` = 只是上下文） */
  readonly changed: boolean;
  /** 当前内存快照（ours）这一行的各列文本；`null` = 没有这一行 */
  readonly ours: readonly string[] | null;
  /** 磁盘（theirs）这一行的各列文本；`null` = 没有这一行 */
  readonly theirs: readonly string[] | null;
  /** 变更行是「只对方改」还是冲突；上下文行为 `null` */
  readonly category: 'untouched' | 'conflicting' | null;
}

export interface ExternalDiffRowHunk {
  readonly kind: 'row';
  readonly sheet: string;
  /** 这个块涉及的变化行号（0 起算，升序） */
  readonly changedRows: readonly number[];
  readonly category: 'untouched' | 'conflicting';
  readonly code: ConflictCode | null;
  /** 变更行 + 上下各至多 `EXTERNAL_DIFF_CONTEXT_LINES` 行上下文 */
  readonly lines: readonly ExternalDiffRowLine[];
}

/** 非行级单元（样式 / 公式 / meta / 整张表）在左右两侧的值。 */
export interface ExternalDiffSide {
  /** 这一边有没有这个单元（`false` ≠ 空文本） */
  readonly present: boolean;
  readonly text: string;
}

export interface ExternalDiffUnitHunk {
  readonly kind: 'style' | 'formula' | 'meta' | 'dir';
  readonly key: string;
  readonly sheet: string;
  readonly category: 'untouched' | 'conflicting';
  readonly code: ConflictCode | null;
  readonly ours: ExternalDiffSide;
  readonly theirs: ExternalDiffSide;
}

export type ExternalDiffHunk = ExternalDiffRowHunk | ExternalDiffUnitHunk;

export interface ExternalDiffSheet {
  readonly sheet: string;
  readonly hunks: readonly ExternalDiffHunk[];
}

export interface ExternalDiffModel {
  readonly dir: string;
  readonly title: string;
  /** 变化单元的条数（与 `ExternalReport.changes.length` 一致） */
  readonly total: number;
  readonly sheets: readonly ExternalDiffSheet[];
}
