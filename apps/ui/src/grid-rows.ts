/**
 * 行的中间插入 / 删除：渲染层这一半的纯函数——选区 → 一笔事务、形状变化后的选区落点。
 *
 * 真正的重映射（样式选择器 / 公式坐标 / freeze_rows）全在 `@sheetdown/workbook` 的 Document 里；
 * 渲染层只负责说"在哪一行、插几行 / 删几行"，以及算清下一次投影时选区该落在哪。
 */
import type { StyleSelection } from './grid-style';

export type RowActionKind = 'insert' | 'delete';

export interface RowCommandTarget {
  readonly kind: RowActionKind;
  readonly at: number;
  readonly count: number;
}

/** 一次行动作 → 一笔事务（`rows.insert` 或 `rows.delete`）。 */
export function rowTransaction(
  sheet: string,
  kind: RowActionKind,
  at: number,
  count: number,
): {
  readonly ops: readonly [
    {
      readonly op: 'rows.insert' | 'rows.delete';
      readonly sheet: string;
      readonly at: number;
      readonly count: number;
    },
  ];
} {
  return {
    ops: [
      {
        op: kind === 'insert' ? 'rows.insert' : 'rows.delete',
        sheet,
        at,
        count,
      },
    ],
  };
}

/**
 * 形状重建之后选区落在哪里：
 * - 插入：选区在插入点下方（或正好是插入点）→ 落到新插的第一行；在插入点上方 → 留在原格；
 * - 删除：选区在删除区下方 → 上移 count；落在被删区里 → 夹到删除点；最后整体夹进新形状。
 *
 * 永远不回到 A1（除非表本来就只剩/删到第 0 行），也不会指向已经不存在的行。
 */
export function selectionAfterRowEdit(
  selection: StyleSelection | null,
  kind: RowActionKind,
  at: number,
  count: number,
  extent: { readonly rows: number; readonly cols: number },
): { readonly row: number; readonly col: number } {
  let row = selection?.row ?? at;
  let col = selection?.col ?? 0;
  if (kind === 'insert') {
    if (row >= at) row = at;
  } else if (row >= at + count) {
    row -= count;
  } else if (row >= at) {
    row = at;
  }
  const maxRow = Math.max(0, extent.rows - 1);
  const maxCol = Math.max(0, extent.cols - 1);
  row = Math.max(0, Math.min(row, maxRow));
  col = Math.max(0, Math.min(col, maxCol));
  return { row, col };
}

/** 命令参数里的行数：没给 = `undefined`（用选区行数）；不是 ≥ 1 的整数 = `null`。 */
export function rowCountArgument(text: string | undefined): number | undefined | null {
  if (text === undefined) return undefined;
  const trimmed = text.trim();
  if (trimmed === '') return undefined;
  if (!/^\d+$/u.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) && value >= 1 ? value : null;
}

/** 从选区算"插在上方 / 下方 / 删除"的目标区间。没有选区或选区是整列时返回 `null`。 */
export function rowTargetFromSelection(
  selection: StyleSelection | null,
  action: 'insert-above' | 'insert-below' | 'delete',
  overrideCount?: number,
): RowCommandTarget | null {
  if (selection === null) return null;
  if (selection.kind !== 'cells' && selection.kind !== 'rows') return null;
  const count = overrideCount ?? Math.max(1, selection.rows);
  if (!Number.isInteger(count) || count < 1) return null;
  if (action === 'insert-above') return { kind: 'insert', at: selection.row, count };
  if (action === 'insert-below') {
    return { kind: 'insert', at: selection.row + Math.max(1, selection.rows), count };
  }
  return { kind: 'delete', at: selection.row, count };
}
