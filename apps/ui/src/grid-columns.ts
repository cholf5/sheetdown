/**
 * 列的中间插入 / 删除：渲染层这一半的纯函数——选区 → 一笔事务、形状变化后的选区落点。
 *
 * 重映射（样式选择器 / 公式坐标与列引用 / freeze_cols）全在 `@sheetdown/workbook` 的 Document 里；
 * 这里只决定"在哪一列、插几列 / 删几列"以及下一次投影时选区该落在哪。
 * 注意：插在表尾（`at >= 当前最大列数`）会被 Document 拒绝（尾随空列写不进 data.tsv），
 * 这里不预判，让拒绝原因原样显示给用户。
 */
import type { StyleSelection } from './grid-style';

export type ColumnActionKind = 'insert' | 'delete';

export interface ColumnCommandTarget {
  readonly kind: ColumnActionKind;
  readonly at: number;
  readonly count: number;
}

/** 一次列动作 → 一笔事务（`cols.insert` 或 `cols.delete`）。 */
export function columnTransaction(
  sheet: string,
  kind: ColumnActionKind,
  at: number,
  count: number,
): {
  readonly ops: readonly [
    {
      readonly op: 'cols.insert' | 'cols.delete';
      readonly sheet: string;
      readonly at: number;
      readonly count: number;
    },
  ];
} {
  return {
    ops: [
      {
        op: kind === 'insert' ? 'cols.insert' : 'cols.delete',
        sheet,
        at,
        count,
      },
    ],
  };
}

/** 命令参数里的列数：没给 = `undefined`（用选区列数）；不是 ≥ 1 的整数 = `null`。 */
export function columnCountArgument(text: string | undefined): number | undefined | null {
  if (text === undefined) return undefined;
  const trimmed = text.trim();
  if (trimmed === '') return undefined;
  if (!/^\d+$/u.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) && value >= 1 ? value : null;
}

/** 从选区算"插在左侧 / 右侧 / 删除"的目标区间。没有选区或选区是整行时返回 `null`。 */
export function columnTargetFromSelection(
  selection: StyleSelection | null,
  action: 'insert-left' | 'insert-right' | 'delete',
  overrideCount?: number,
): ColumnCommandTarget | null {
  if (selection === null) return null;
  if (selection.kind !== 'cells' && selection.kind !== 'columns') return null;
  const count = overrideCount ?? Math.max(1, selection.cols);
  if (!Number.isInteger(count) || count < 1) return null;
  if (action === 'insert-left') return { kind: 'insert', at: selection.col, count };
  if (action === 'insert-right') {
    return { kind: 'insert', at: selection.col + Math.max(1, selection.cols), count };
  }
  return { kind: 'delete', at: selection.col, count };
}

/** 形状重建之后选区落在哪里（不回 A1；不指向已不存在的列 / 行）。 */
export function selectionAfterColEdit(
  selection: StyleSelection | null,
  kind: ColumnActionKind,
  at: number,
  count: number,
  extent: { readonly rows: number; readonly cols: number },
): { readonly row: number; readonly col: number } {
  let row = selection?.row ?? 0;
  let col = selection?.col ?? at;
  if (kind === 'insert') {
    if (col >= at) col = at;
  } else if (col >= at + count) {
    col -= count;
  } else if (col >= at) {
    col = at;
  }
  const maxRow = Math.max(0, extent.rows - 1);
  const maxCol = Math.max(0, extent.cols - 1);
  row = Math.max(0, Math.min(row, maxRow));
  col = Math.max(0, Math.min(col, maxCol));
  return { row, col };
}
