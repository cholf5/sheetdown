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

/**
 * 一条**物理行**的解析结果，供保存路径按行插入 / 删除 / 替换用。
 *
 * `line` 是 0 起算的物理行号（与 `splitLines` 同一口径：`\r\n` 与 `\n` 都算行尾、
 * 末尾换行不额外产生空行）；空行不产生条目，所以它不是"每个行号都有一条"。
 * `formula` 为 `null` 表示这一行有结构错误（不是两列、坐标坏了、少了 `=`）：
 * 那种行的字节只能原样保留，Document 碰它就是把读不出来的东西写得更坏。
 */
export interface FormulaLine {
  readonly line: number;
  readonly formula: FormulaCell | null;
}

export interface ParsedFormula {
  readonly formulas: readonly FormulaCell[];
  /** 每个非空行的解析结果（与 `formulas` 不是同一份：坏行只在 `formulas` 里缺、在这里是 `null`） */
  readonly lines: readonly FormulaLine[];
  readonly issues: readonly DataIssue[];
}
