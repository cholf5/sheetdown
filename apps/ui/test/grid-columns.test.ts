import { describe, expect, it } from 'vitest';
import {
  columnCountArgument,
  columnTargetFromSelection,
  columnTransaction,
  selectionAfterColEdit,
} from '../src/grid-columns';

describe('列插入 / 删除的渲染层纯函数', () => {
  it('一次动作 → 一笔事务', () => {
    expect(columnTransaction('items', 'insert', 1, 2)).toEqual({
      ops: [{ op: 'cols.insert', sheet: 'items', at: 1, count: 2 }],
    });
    expect(columnTransaction('items', 'delete', 2, 1)).toEqual({
      ops: [{ op: 'cols.delete', sheet: 'items', at: 2, count: 1 }],
    });
    expect(columnCountArgument(undefined)).toBeUndefined();
    expect(columnCountArgument('3')).toBe(3);
    expect(columnCountArgument('1.5')).toBeNull();
    expect(columnCountArgument('0')).toBeNull();
  });

  it('选区 → 目标区间：左 / 右 / 删除，整行选区不作数', () => {
    const cell = { kind: 'cells' as const, row: 1, col: 2, rows: 1, cols: 1 };
    expect(columnTargetFromSelection(cell, 'insert-left')).toEqual({
      kind: 'insert',
      at: 2,
      count: 1,
    });
    expect(columnTargetFromSelection(cell, 'insert-right')).toEqual({
      kind: 'insert',
      at: 3,
      count: 1,
    });
    expect(columnTargetFromSelection(cell, 'delete')).toEqual({
      kind: 'delete',
      at: 2,
      count: 1,
    });
    const cols = { kind: 'columns' as const, row: 0, col: 1, rows: 3, cols: 2 };
    expect(columnTargetFromSelection(cols, 'insert-left')).toEqual({
      kind: 'insert',
      at: 1,
      count: 2,
    });
    expect(
      columnTargetFromSelection({ kind: 'rows', row: 0, col: 0, rows: 2, cols: 1 }, 'delete'),
    ).toBeNull();
  });

  it('插入后选区落在新增列或原位；删除后夹到合法范围', () => {
    const sel = { kind: 'cells' as const, row: 1, col: 2, rows: 1, cols: 1 };
    expect(selectionAfterColEdit(sel, 'insert', 2, 2, { rows: 4, cols: 5 })).toEqual({
      row: 1,
      col: 2,
    });
    expect(selectionAfterColEdit(sel, 'insert', 4, 1, { rows: 4, cols: 5 })).toEqual({
      row: 1,
      col: 2,
    });
    expect(selectionAfterColEdit(sel, 'delete', 1, 1, { rows: 4, cols: 2 })).toEqual({
      row: 1,
      col: 1,
    });
    expect(selectionAfterColEdit(sel, 'delete', 0, 2, { rows: 4, cols: 1 })).toEqual({
      row: 1,
      col: 0,
    });
  });
});
