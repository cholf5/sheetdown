import type { SheetData } from './cell.js';
import type { DataIssue } from './issue.js';

/** 一个数据文件的解析结果。行已补齐到全文件最大列数。 */
export interface ParsedTsv {
  readonly data: SheetData;
  readonly issues: readonly DataIssue[];
}

/** 规范化的结果：规范形态的文本、解析出的数据，以及解析时发现的问题。 */
export interface CanonicalTsv extends ParsedTsv {
  /** 规范形态的文本 */
  readonly text: string;
}
