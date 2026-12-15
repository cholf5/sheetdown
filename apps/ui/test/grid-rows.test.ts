import { describe, expect, it } from 'vitest';
import { rowTargetFromSelection, rowTransaction, selectionAfterRowEdit } from '../src/grid-rows';

describe('行插入 / 删除的渲染层纯函数', () => {
  it('一次动作 → 一笔事务', () => {
    expect(rowTransaction('items', 'insert', 1, 2)).toEqual({
      ops: [{ op: 'rows.insert', sheet: 'items', at: 1, count: 2 }],
    });
    expect(rowTransaction('items', 'delete', 2, 1)).toEqual({
      ops: [{ op: 'rows.delete', sheet: 'items', at: 2, count: 1 }],
    });
  });

  it('选区 → 目标区间：上方 / 下方 / 删除，整列不作数', () => {
    const cell = { kind: 'cells' as const, row: 2, col: 1, rows: 1, cols: 1 };
    expect(rowTargetFromSelection(cell, 'insert-above')).toEqual({
      kind: 'insert',
      at: 2,
      count: 1,
    });
    expect(rowTargetFromSelection(cell, 'insert-below')).toEqual({
      kind: 'insert',
      at: 3,
      count: 1,
    });
    expect(rowTargetFromSelection(cell, 'delete')).toEqual({ kind: 'delete', at: 2, count: 1 });
    const rows = { kind: 'rows' as const, row: 1, col: 0, rows: 2, cols: 3 };
    expect(rowTargetFromSelection(rows, 'insert-above')).toEqual({
      kind: 'insert',
      at: 1,
      count: 2,
    });
    expect(
      rowTargetFromSelection({ kind: 'columns', row: 0, col: 0, rows: 1, cols: 2 }, 'delete'),
    ).toBeNull();
  });

  it('插入后选区落在新增行或原位，不回 A1', () => {
    const sel = { kind: 'cells' as const, row: 1, col: 1, rows: 1, cols: 1 };
    expect(selectionAfterRowEdit(sel, 'insert', 1, 2, { rows: 5, cols: 3 })).toEqual({
      row: 1,
      col: 1,
    });
    expect(selectionAfterRowEdit(sel, 'insert', 3, 1, { rows: 5, cols: 3 })).toEqual({
      row: 1,
      col: 1,
    });
    expect(selectionAfterRowEdit(null, 'insert', 2, 1, { rows: 5, cols: 2 })).toEqual({
      row: 2,
      col: 0,
    });
  });

  it('删除后选区夹到合法范围，不指向已存在的行之外', () => {
    const sel = { kind: 'cells' as const, row: 2, col: 1, rows: 1, cols: 1 };
    expect(selectionAfterRowEdit(sel, 'delete', 1, 1, { rows: 3, cols: 2 })).toEqual({
      row: 1,
      col: 1,
    });
    expect(selectionAfterRowEdit(sel, 'delete', 2, 1, { rows: 2, cols: 2 })).toEqual({
      row: 1,
      col: 1,
    });
    expect(selectionAfterRowEdit(sel, 'delete', 0, 2, { rows: 1, cols: 2 })).toEqual({
      row: 0,
      col: 1,
    });
  });
});
