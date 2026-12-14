import type { Cell, Row, SheetData } from '@sheetdown/model';
import { isEmptyCell, numberCell, textCell } from '@sheetdown/model';

export const text = (value: string): Cell => textCell(value);
export const num = (literal: string): Cell => numberCell(literal);
export const row = (...cells: Cell[]): Row => cells;
export const table = (...rows: Row[]): SheetData => rows;

/** 把不齐的表格补齐到最大列数（模拟解析结果的形态）。空表补到 1 列，避免零宽行。 */
export function padRows(rows: readonly (readonly Cell[])[]): Cell[][] {
  const max = rows.reduce((width, r) => Math.max(width, r.length), 0);
  const width = rows.length > 0 ? Math.max(1, max) : max;
  return rows.map((r) => {
    const padded = [...r];
    while (padded.length < width) padded.push(textCell(''));
    return padded;
  });
}

/** 去掉行末的空单元格：格式里它不可表示，所以不算语义的一部分。 */
export function stripTrailingEmpty(row: readonly Cell[]): Cell[] {
  let end = row.length;
  while (end > 0) {
    const last = row[end - 1];
    if (last === undefined || !isEmptyCell(last)) break;
    end -= 1;
  }
  return [...row].slice(0, end);
}

/** 语义比较用的归一形态：去行末空格子，再补齐列数。 */
export function normalizeRows(rows: readonly (readonly Cell[])[]): Cell[][] {
  return padRows(rows.map(stripTrailingEmpty));
}
