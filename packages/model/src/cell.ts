/**
 * 单元格模型。
 *
 * 三条不变量：
 * 1. 文本与数字是两种不同的值：`123` 是数字，`"123"` 是文本。
 * 2. 数字保留原始字面量，不做数值转换：`1.50` 不会变成 `1.5`，`001` 不会变成 `1`。
 * 3. 空单元格就是文本 `''`，不另设 null / undefined 状态。
 */

/** 文本单元格。空单元格是 `{ kind: 'text', value: '' }`。 */
export interface TextCell {
  readonly kind: 'text';
  readonly value: string;
}

/** 数字单元格。`literal` 是文件里的原始字面量，逐字保留。 */
export interface NumberCell {
  readonly kind: 'number';
  readonly literal: string;
}

export type Cell = TextCell | NumberCell;

/** 一行单元格。解析结果里的行已按全文件最大列数右侧补齐。 */
export type Row = readonly Cell[];

/** 一个数据文件的全部行。 */
export type SheetData = readonly Row[];

export const EMPTY_CELL: TextCell = { kind: 'text', value: '' };

export function textCell(value: string): TextCell {
  return { kind: 'text', value };
}

export function numberCell(literal: string): NumberCell {
  return { kind: 'number', literal };
}

/** 空单元格：文本且内容为空。 */
export function isEmptyCell(cell: Cell): boolean {
  return cell.kind === 'text' && cell.value === '';
}

/** 单元格的字符串内容：文本取 `value`，数字取原始字面量。 */
export function cellValue(cell: Cell): string {
  return cell.kind === 'text' ? cell.value : cell.literal;
}

/**
 * 数字字面量的语法（v2 原文，不得自行收窄）：
 *
 * - 可选正负号：`+1`、`-1` 都是数字
 * - 允许前导零（`001`），字面量原样保留
 * - 省整数位（`.5`）与省小数位（`1.`）都算数字
 * - 不接受指数（`1e5`）、`NaN`、`Infinity`、`0x10`，这些是文本
 *
 * 放宽到这一步不是“越宽越好”：写 `+1` 的地方如果被当成文本，就会静默降级成字符串导出。
 */
export const NUMBER_LITERAL_PATTERN = /^[+-]?(\d+(\.\d*)?|\.\d+)$/;

export function isNumberLiteral(text: string): boolean {
  return NUMBER_LITERAL_PATTERN.test(text);
}
