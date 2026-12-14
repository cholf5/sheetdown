/**
 * @sheetdown/model — 纯类型与不变量；不做 I/O，不依赖 Node 内置模块。
 *
 * 格式层与 Document 引擎共用的最小词汇都放这里：单元格、行、数据文件、诊断项。
 */

export {
  type Cell,
  cellValue,
  EMPTY_CELL,
  isEmptyCell,
  isNumberLiteral,
  NUMBER_LITERAL_PATTERN,
  type NumberCell,
  numberCell,
  type Row,
  type SheetData,
  type TextCell,
  textCell,
} from './cell.js';
export type { DecodedText } from './decoded-text.js';
export type { DataIssue, IssueLevel } from './issue.js';
export type { CanonicalTsv, ParsedTsv } from './parsed-tsv.js';
