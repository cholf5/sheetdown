import type { SheetData } from './cell.js';
import type { DataIssue } from './issue.js';

/** 一个数据文件的解析结果。行已补齐到全文件最大列数。 */
export interface ParsedTsv {
  readonly data: SheetData;
  readonly issues: readonly DataIssue[];
}

/**
 * 规范化的结果。
 *
 * 存在 error 级诊断时 `text` 为 `null`：这时候没有"可保存的规范文本"，
 * 调用方必须先把数据改对，不能拿一份带病文本去写盘。
 */
export interface CanonicalTsv extends ParsedTsv {
  readonly text: string | null;
}
