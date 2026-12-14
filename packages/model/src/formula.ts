/**
 * `formula.tsv` 的词汇。
 *
 * 公式**不是单元格内容**：`data.tsv` 里的值永远是真相源，公式是稀疏旁路。
 */
import type { DataIssue } from './issue.js';
import type { CellPosition } from './style.js';

/** 一条公式：坐标 + 带 `=` 的原文（逐字保留，空格、大小写、函数名都不动）。 */
export interface FormulaCell {
  readonly coordinate: CellPosition;
  readonly source: string;
}

export interface ParsedFormula {
  readonly formulas: readonly FormulaCell[];
  readonly issues: readonly DataIssue[];
}
