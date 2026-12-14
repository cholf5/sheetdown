/**
 * `sd check --json` 的对外契约。
 *
 * 键序与缺省值都锁死：`version` / `issues` / `summary`；issue 固定
 * `level` / `code` / `file` / `message`，`sheet` / `row` / `col` 有才出现（不是 null）。
 * 里面**不得出现绝对路径**：同一张表在不同机器上必须产出相同字节。
 */
import type { IssueLevel } from './issue.js';

/** `--json` 契约的版本；只有字段形状变化才 +1（不是 CLI 版本，也不是 index.sd 的 version）。 */
export const CHECK_JSON_VERSION = 1;

export interface CheckIssue {
  readonly level: IssueLevel;
  readonly code: string;
  /** workbook 相对路径，`/` 分隔；不指向具体文件时是空串 */
  readonly file: string;
  readonly sheet?: string;
  readonly row?: number;
  readonly col?: number;
  readonly message: string;
}

export interface CheckSummary {
  readonly errors: number;
  readonly warnings: number;
}

export interface CheckReport {
  readonly version: typeof CHECK_JSON_VERSION;
  readonly issues: readonly CheckIssue[];
  readonly summary: CheckSummary;
}
