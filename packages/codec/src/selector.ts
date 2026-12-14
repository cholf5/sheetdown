/**
 * 选择器的解析：`A:A` / `A:C`（列）、`2:4` / `34`（行）、`B3` / `A1:D2`（矩形）。
 *
 * 三种错误不混报，因为混报会把修的人引错方向：
 * - 形状认不出、行号 < 1 → 无法解析
 * - 两端倒序（两个轴都比）→ 区间颠倒
 * - 超 Excel 行列上限 → 超出上限
 */
import type { CellPosition, ParsedSelector, Selector, SelectorKind } from '@sheetdown/model';
import { MAX_COLUMNS, MAX_ROWS } from '@sheetdown/model';

const COLUMNS_PATTERN = /^([A-Z]+)(?::([A-Z]+))?$/;
const ROWS_PATTERN = /^([0-9]+)(?::([0-9]+))?$/;
const RECT_PATTERN = /^([A-Z]+)([0-9]+)(?::([A-Z]+)([0-9]+))?$/;

/** `A` → 1，`Z` → 26，`XFD` → 16384；只认大写字母，非法返回 `null`。 */
export function colIndex(letters: string): number | null {
  if (!/^[A-Z]+$/.test(letters)) return null;
  let index = 0;
  for (const letter of letters) index = index * 26 + (letter.charCodeAt(0) - 64);
  return index;
}

/** 1 → `A`，16384 → `XFD`；越界或非整数返回空串。 */
export function colName(index: number): string {
  if (!Number.isInteger(index) || index < 1 || index > MAX_COLUMNS) return '';
  let rest = index;
  let name = '';
  while (rest > 0) {
    const remainder = (rest - 1) % 26;
    name = String.fromCharCode(65 + remainder) + name;
    rest = Math.floor((rest - 1) / 26);
  }
  return name;
}

function failure(message: string): ParsedSelector {
  return { selector: null, issue: { level: 'error', code: 'style/selector-kind', message } };
}

function tooLarge(text: string): ParsedSelector {
  return failure(
    `超出 Excel 行列上限（列 ≤ ${MAX_COLUMNS}、行 ≤ ${MAX_ROWS}）：${text} 写不出合法表格。`,
  );
}

function reversed(text: string): ParsedSelector {
  return failure(`区间颠倒：${text} 的起点在终点之后。`);
}

function position(letters: string, rowText: string, text: string): CellPosition | ParsedSelector {
  const col = colIndex(letters);
  if (col === null) return failure(`无法解析的选择器：${text}`);
  const row = Number(rowText);
  if (row < 1) return failure(`无法解析的选择器：行号从 1 开始，${text} 里的 ${rowText} 不合法。`);
  if (col > MAX_COLUMNS || row > MAX_ROWS) return tooLarge(text);
  return { row, col };
}

function isPosition(value: CellPosition | ParsedSelector): value is CellPosition {
  return 'row' in value;
}

export function parseSelector(text: string): ParsedSelector {
  const trimmed = text.trim();
  if (trimmed === '') return failure('无法解析的选择器：选择器为空。');

  const rect = RECT_PATTERN.exec(trimmed);
  if (rect !== null) {
    const [, c1, r1, c2, r2] = rect;
    const from = position(c1 as string, r1 as string, trimmed);
    if (!isPosition(from)) return from;
    if (c2 === undefined || r2 === undefined) {
      const selector: Selector = { kind: 'rect', from, to: from, single: true };
      return { selector, issue: null };
    }
    const to = position(c2, r2, trimmed);
    if (!isPosition(to)) return to;
    if (to.row < from.row || to.col < from.col) return reversed(trimmed);
    return { selector: { kind: 'rect', from, to, single: false }, issue: null };
  }

  const columns = COLUMNS_PATTERN.exec(trimmed);
  if (columns !== null) {
    const [, first, second] = columns;
    const from = colIndex(first as string);
    const to = colIndex(second ?? (first as string));
    if (from === null || to === null) return failure(`无法解析的选择器：${trimmed}`);
    if (from > MAX_COLUMNS || to > MAX_COLUMNS) return tooLarge(trimmed);
    if (to < from) return reversed(trimmed);
    return { selector: { kind: 'col', from, to }, issue: null };
  }

  const rows = ROWS_PATTERN.exec(trimmed);
  if (rows !== null) {
    const [, first, second] = rows;
    const from = Number(first as string);
    const to = Number(second ?? (first as string));
    if (from < 1 || to < 1) {
      return failure(`无法解析的选择器：行号从 1 开始，${trimmed} 不合法。`);
    }
    if (from > MAX_ROWS || to > MAX_ROWS) return tooLarge(trimmed);
    if (to < from) return reversed(trimmed);
    return { selector: { kind: 'row', from, to }, issue: null };
  }

  return failure(`无法解析的选择器：${trimmed}`);
}

export function selectorKind(selector: Selector): SelectorKind {
  return selector.kind;
}
