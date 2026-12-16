/**
 * 对外坐标的唯一口径：**A1**。
 *
 * 工具参数与返回值一律用 A1 写法：
 * - 单元格：`B2`
 * - 范围：`B2:D10`
 * - 跨表：`items!B2` / `items!B2:D10`（表名带空格或 `!` 时用单引号：`'My Sheet'!B2`，引号里 `''` 表示一个 `'`）
 * - 行范围：`2:4`（跨表 `items!2:4`）
 * - 列范围：`B:D`（跨表 `items!B:D`）
 *
 * 内部（Document 事务）的 row / col 从 0 起算，转换只发生在这一层。
 */
import { colIndex, colName } from './columns.js';
import { MAX_COLUMNS, MAX_ROWS } from './style.js';

export type A1ProblemCode = 'mcp/invalid-a1' | 'mcp/out-of-range';

export interface A1Problem {
  readonly code: A1ProblemCode;
  readonly message: string;
  readonly a1?: string;
}

export type A1Result<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly problem: A1Problem };

function invalid(message: string, a1?: string): { ok: false; problem: A1Problem } {
  return {
    ok: false,
    problem: { code: 'mcp/invalid-a1', message, ...(a1 === undefined ? {} : { a1 }) },
  };
}

function outOfRange(message: string, a1?: string): { ok: false; problem: A1Problem } {
  return {
    ok: false,
    problem: { code: 'mcp/out-of-range', message, ...(a1 === undefined ? {} : { a1 }) },
  };
}

export interface CellCoord {
  /** 1 起算 */
  readonly row: number;
  /** 1 起算 */
  readonly col: number;
}

export interface CellRef extends CellCoord {
  /** 跨表前缀；没有前缀是 `null` */
  readonly sheet: string | null;
}

export interface RectRef {
  readonly sheet: string | null;
  readonly from: CellCoord;
  readonly to: CellCoord;
  readonly single: boolean;
}

export interface RowRangeRef {
  readonly sheet: string | null;
  /** 1 起算，闭区间 */
  readonly from: number;
  readonly to: number;
}

export interface ColRangeRef {
  readonly sheet: string | null;
  /** 1 起算，闭区间 */
  readonly from: number;
  readonly to: number;
}

export interface RowAnchorRef {
  readonly sheet: string | null;
  /** 1 起算行号 */
  readonly row: number;
}

export interface ColAnchorRef {
  readonly sheet: string | null;
  /** 1 起算列号 */
  readonly col: number;
}

/** 1 起算行列 → `B2`。 */
export function formatCell(row: number, col: number): string {
  const letters = colName(col);
  if (letters === '' || !Number.isInteger(row) || row < 1 || row > MAX_ROWS) return '';
  return `${letters}${row}`;
}

/** 1 起算闭区间 → `B2`（单格）或 `B2:D10`。 */
export function formatRect(from: CellCoord, to: CellCoord): string {
  const start = formatCell(from.row, from.col);
  const end = formatCell(to.row, to.col);
  return start === end ? start : `${start}:${end}`;
}

function splitSheetPrefix(raw: string): A1Result<{ sheet: string | null; rest: string }> {
  const text = raw.trim();
  if (text === '') return invalid('坐标不能为空。');

  if (text.startsWith("'")) {
    let index = 1;
    let sheet = '';
    while (index < text.length) {
      const ch = text[index] as string;
      if (ch === "'") {
        if (text[index + 1] === "'") {
          sheet += "'";
          index += 2;
          continue;
        }
        if (text[index + 1] !== '!') {
          return invalid(`带引号的表名后面必须跟 !（如 'My Sheet'!B2）：${raw}`, raw);
        }
        const rest = text.slice(index + 2);
        if (sheet.length === 0) return invalid(`跨表坐标的表名不能为空：${raw}`, raw);
        if (rest.length === 0) return invalid(`! 后面缺少 A1 坐标：${raw}`, raw);
        return { ok: true, value: { sheet, rest } };
      }
      sheet += ch;
      index += 1;
    }
    return invalid(`带引号的表名没有闭合的单引号：${raw}`, raw);
  }

  const bang = text.lastIndexOf('!');
  if (bang === -1) return { ok: true, value: { sheet: null, rest: text } };
  const sheet = text.slice(0, bang);
  const rest = text.slice(bang + 1);
  if (sheet.length === 0) return invalid(`跨表坐标的表名不能为空（如 items!B2）：${raw}`, raw);
  if (sheet.includes('!')) {
    return invalid(`跨表坐标只能有一个 !（表名含 ! 时请用单引号）：${raw}`, raw);
  }
  if (sheet.includes("'")) {
    return invalid(`表名含单引号时请用单引号包起来，并把内部的 ' 写成 ''：${raw}`, raw);
  }
  if (rest.length === 0) return invalid(`! 后面缺少 A1 坐标：${raw}`, raw);
  return { ok: true, value: { sheet, rest } };
}

const CELL_PATTERN = /^([A-Za-z]+)([0-9]+)$/;

function parseCellPart(part: string, original: string): A1Result<CellCoord> {
  const match = CELL_PATTERN.exec(part);
  if (match === null) {
    return invalid(
      `无法解析 A1 坐标：${original}（应为列字母 + 1 起始行号，如 B2；单元格不要带 $ 或空格）。`,
      original,
    );
  }
  const letters = (match[1] as string).toUpperCase();
  const col = colIndex(letters);
  const row = Number(match[2] as string);
  if (col === null || !Number.isInteger(row) || row < 1) {
    return invalid(
      `无法解析 A1 坐标：${original}（列字母必须能对应列，行号从 1 开始）。`,
      original,
    );
  }
  if (col > MAX_COLUMNS || row > MAX_ROWS) {
    return outOfRange(
      `坐标超出 Excel 上限（列 ≤ ${colName(MAX_COLUMNS)}，行 ≤ ${MAX_ROWS}）：${original}。`,
      original,
    );
  }
  return { ok: true, value: { row, col } };
}

function parseDigits(text: string): number | null {
  if (!/^[0-9]+$/.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : null;
}

/** 解析单格 A1（可带跨表前缀）。 */
export function parseCellRef(raw: string): A1Result<CellRef> {
  const split = splitSheetPrefix(raw);
  if (!split.ok) return split;
  const { sheet, rest } = split.value;
  if (rest.includes(':')) {
    return invalid(`这里需要单格坐标，不要写范围：${raw}`, raw);
  }
  const cell = parseCellPart(rest, raw);
  if (!cell.ok) return cell;
  return { ok: true, value: { sheet, row: cell.value.row, col: cell.value.col } };
}

/** 解析单元格或矩形范围（可带跨表前缀）。 */
export function parseRectRef(raw: string): A1Result<RectRef> {
  const split = splitSheetPrefix(raw);
  if (!split.ok) return split;
  const { sheet, rest } = split.value;
  const parts = rest.split(':');
  if (parts.length > 2) {
    return invalid(`无法解析 A1 范围：${raw}（应为 B2 或 B2:D10）。`, raw);
  }
  const from = parseCellPart(parts[0] as string, raw);
  if (!from.ok) return from;
  const to = parts.length === 1 ? from : parseCellPart(parts[1] as string, raw);
  if (!to.ok) return to;
  if (to.value.row < from.value.row || to.value.col < from.value.col) {
    return invalid(`区间颠倒：${raw} 的起点在终点之后（A1 范围要写成左上:右下，如 B2:D10）。`, raw);
  }
  return {
    ok: true,
    value: {
      sheet,
      from: from.value,
      to: to.value,
      single: from.value.row === to.value.row && from.value.col === to.value.col,
    },
  };
}

/** 解析行范围：`3` / `3:5` / `items!3:5`（1 起算闭区间）。 */
export function parseRowRangeRef(raw: string): A1Result<RowRangeRef> {
  const split = splitSheetPrefix(raw);
  if (!split.ok) return split;
  const { sheet, rest } = split.value;
  const match = /^([0-9]+)(?::([0-9]+))?$/.exec(rest);
  if (match === null) {
    return invalid(`无法解析行范围：${raw}（应为 3 或 3:5；跨表写 items!3:5）。`, raw);
  }
  const from = parseDigits(match[1] as string);
  const to = match[2] === undefined ? from : parseDigits(match[2]);
  if (from === null || to === null || from < 1 || to < 1) {
    return invalid(`行号从 1 开始：${raw}。`, raw);
  }
  if (from > MAX_ROWS || to > MAX_ROWS) {
    return outOfRange(`行号超出 Excel 上限（行 ≤ ${MAX_ROWS}）：${raw}。`, raw);
  }
  if (to < from) return invalid(`区间颠倒：${raw} 的起点在终点之后。`, raw);
  return { ok: true, value: { sheet, from, to } };
}

/** 解析列范围：`B` / `B:D` / `items!B:D`（1 起算闭区间）。 */
export function parseColRangeRef(raw: string): A1Result<ColRangeRef> {
  const split = splitSheetPrefix(raw);
  if (!split.ok) return split;
  const { sheet, rest } = split.value;
  const match = /^([A-Za-z]+)(?::([A-Za-z]+))?$/.exec(rest);
  if (match === null) {
    return invalid(`无法解析列范围：${raw}（应为 B 或 B:D；跨表写 items!B:D）。`, raw);
  }
  const from = colIndex((match[1] as string).toUpperCase());
  const to = match[2] === undefined ? from : colIndex((match[2] as string).toUpperCase());
  if (from === null || to === null) {
    return invalid(`无法解析列范围：${raw}。`, raw);
  }
  if (from > MAX_COLUMNS || to > MAX_COLUMNS) {
    return outOfRange(`列号超出 Excel 上限（列 ≤ ${colName(MAX_COLUMNS)}）：${raw}。`, raw);
  }
  if (to < from) return invalid(`区间颠倒：${raw} 的起点在终点之后。`, raw);
  return { ok: true, value: { sheet, from, to } };
}

/** 插入行的锚点：A1 单元格（`A3`）或行号（`3`），新行插在它之前；可带跨表前缀。 */
export function parseRowAnchor(raw: string): A1Result<RowAnchorRef> {
  const split = splitSheetPrefix(raw);
  if (!split.ok) return split;
  const { sheet, rest } = split.value;
  if (/^[0-9]+$/.test(rest)) {
    const row = parseDigits(rest);
    if (row === null || row < 1) return invalid(`行号从 1 开始：${raw}。`, raw);
    if (row > MAX_ROWS) {
      return outOfRange(`行号超出 Excel 上限（行 ≤ ${MAX_ROWS}）：${raw}。`, raw);
    }
    return { ok: true, value: { sheet, row } };
  }
  const cell = parseCellPart(rest, raw);
  if (!cell.ok) return cell;
  return { ok: true, value: { sheet, row: cell.value.row } };
}

/** 插入列的锚点：A1 单元格（`B1`）或列字母（`B`），新列插在它之前；可带跨表前缀。 */
export function parseColAnchor(raw: string): A1Result<ColAnchorRef> {
  const split = splitSheetPrefix(raw);
  if (!split.ok) return split;
  const { sheet, rest } = split.value;
  if (/^[A-Za-z]+$/.test(rest)) {
    const col = colIndex(rest.toUpperCase());
    if (col === null) return invalid(`无法解析列字母：${raw}。`, raw);
    if (col > MAX_COLUMNS) {
      return outOfRange(`列号超出 Excel 上限（列 ≤ ${colName(MAX_COLUMNS)}）：${raw}。`, raw);
    }
    return { ok: true, value: { sheet, col } };
  }
  const cell = parseCellPart(rest, raw);
  if (!cell.ok) return cell;
  return { ok: true, value: { sheet, col: cell.value.col } };
}
