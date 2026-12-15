/**
 * 按列排序的**比较规则**（纯函数，引擎与渲染层共用同一份）。
 *
 * 口径（`docs/design/sort.md`）：
 * - 两边都能解析为数字 → 按数值比；
 * - 否则 → 按字符串比，**不区分大小写**；
 * - **空白永远排最后**（升序 / 降序都一样）；
 * - 相等 → 0（由调用方用原始行号兜底，保证稳定排序）。
 *
 * "空白"按 `trim()` 后为空判断；数字字面量沿用 `NUMBER_LITERAL_PATTERN`
 * （允许 `+1` / `001` / `.5`，不接受指数、`NaN`、`0x10`）。
 */
import { type Cell, cellValue, isNumberLiteral, type SheetData } from './cell.js';

/** 升序 / 降序。 */
export type SortDirection = 'asc' | 'desc';

/**
 * 这一次排序实际用到的比较依据（写进 `rows.sort` op，便于回执 / 调试）：
 * - `number`：范围内所有非空白值都能解析为数字；
 * - `text`：没有任何非空白值能解析为数字；
 * - `mixed`：两者都有（逐对比较时仍然"两边都是数字才按数值"）。
 */
export type SortBasis = 'number' | 'text' | 'mixed';

/** 一次排序的纯结果：实际顺序（绝对行号，0 起算）+ 比较依据 + 空白数。 */
export interface SortRowResult {
  /** 原数据行号（0 起算）按新的先后顺序排列；只含 `[at, at + count)` 里的行 */
  readonly order: readonly number[];
  readonly basis: SortBasis;
  /** 范围内空白值的行数（它们总在原顺序里排在末尾） */
  readonly blankCount: number;
}

/** 排序用的值：空单元格是 `''`（与 `cellValue` 一致）。 */
export function sortValueOf(cell: Cell | undefined): string {
  return cell === undefined ? '' : cellValue(cell);
}

/** 空白：去掉首尾空白后为空。 */
export function isBlankSortValue(value: string): boolean {
  return value.trim() === '';
}

/**
 * 两个**非空白**值的大小比较：两边都是数字字面量按数值，否则按不区分大小写的字符串。
 */
export function compareSortValues(left: string, right: string): number {
  const a = left.trim();
  const b = right.trim();
  if (isNumberLiteral(a) && isNumberLiteral(b)) {
    const diff = Number(a) - Number(b);
    return diff === 0 ? 0 : diff < 0 ? -1 : 1;
  }
  const lowerA = a.toLowerCase();
  const lowerB = b.toLowerCase();
  if (lowerA === lowerB) return 0;
  return lowerA < lowerB ? -1 : 1;
}

/** 范围内一行在这个比较依据下算不算"数字"。 */
function isNumericRow(data: SheetData, row: number, col: number): boolean {
  const value = sortValueOf(data[row]?.[col]);
  return !isBlankSortValue(value) && isNumberLiteral(value.trim());
}

/**
 * 算出 `[at, at + count)` 这些数据行按 `col` 列排序后的顺序。
 *
 * 稳定：比较结果为 0 时按原始行号先后，不交换。空白行整体排在最后；降序只反转非空白之间
 * 的大小关系，不把空白翻到最前。
 *
 * 调用方负责范围校验（`at >= 1`：第 0 行是表头，永远不参与排序）；这里只做纯计算。
 */
export function sortRowRange(
  data: SheetData,
  at: number,
  count: number,
  col: number,
  direction: SortDirection,
): SortRowResult {
  const rows: number[] = [];
  let numeric = 0;
  let blank = 0;
  for (let offset = 0; offset < count; offset += 1) {
    const row = at + offset;
    if (row >= data.length) break;
    rows.push(row);
    if (isNumericRow(data, row, col)) numeric += 1;
    else if (isBlankSortValue(sortValueOf(data[row]?.[col]))) blank += 1;
  }

  const nonBlank = rows.length - blank;
  const basis: SortBasis =
    numeric === 0 ? 'text' : numeric === nonBlank && nonBlank > 0 ? 'number' : 'mixed';

  const compare = (left: number, right: number): number => {
    const leftValue = sortValueOf(data[left]?.[col]);
    const rightValue = sortValueOf(data[right]?.[col]);
    const leftBlank = isBlankSortValue(leftValue);
    const rightBlank = isBlankSortValue(rightValue);
    // 空白永远最后：这一条不受 direction 影响。
    if (leftBlank || rightBlank) {
      if (leftBlank && rightBlank) return left - right;
      return leftBlank ? 1 : -1;
    }
    const compared = compareSortValues(leftValue, rightValue);
    const oriented = direction === 'desc' ? -compared : compared;
    return oriented === 0 ? left - right : oriented;
  };

  const order = [...rows].sort(compare);
  return { order, basis, blankCount: blank };
}
