import { describe, expect, it } from 'vitest';
import { COMMAND_ID } from '../../desktop/src/shared/commands';
import { GRID_MENU_SECTIONS, type GridMenuContext, gridMenuItemEnabled } from '../src/grid-menu';
import type { StyleSelection } from '../src/grid-style';

const cells = (row = 1, col = 1): StyleSelection => ({
  kind: 'cells',
  row,
  col,
  rows: 1,
  cols: 1,
});
const rowsSelection = (row = 2): StyleSelection => ({
  kind: 'rows',
  row,
  col: 0,
  rows: 2,
  cols: 1,
});
const columnsSelection = (col = 2): StyleSelection => ({
  kind: 'columns',
  row: 0,
  col,
  rows: 1,
  cols: 2,
});

function context(overrides: Partial<GridMenuContext> = {}): GridMenuContext {
  return {
    hasWorkbook: true,
    selection: cells(),
    freezeRows: null,
    freezeCols: null,
    ...overrides,
  };
}

const enabled = (id: (typeof COMMAND_ID)[keyof typeof COMMAND_ID], ctx: GridMenuContext): boolean =>
  gridMenuItemEnabled(id, ctx);

describe('网格右键菜单', () => {
  it('分段齐全，sheet 操作固定在最后一段', () => {
    const flat = GRID_MENU_SECTIONS.flat();
    expect(flat).toEqual([
      COMMAND_ID.cut,
      COMMAND_ID.copy,
      COMMAND_ID.paste,
      COMMAND_ID.clear,
      COMMAND_ID.insertRowsAbove,
      COMMAND_ID.insertRowsBelow,
      COMMAND_ID.deleteRows,
      COMMAND_ID.insertColumnsLeft,
      COMMAND_ID.insertColumnsRight,
      COMMAND_ID.deleteColumns,
      COMMAND_ID.sortAscending,
      COMMAND_ID.sortDescending,
      COMMAND_ID.filter,
      COMMAND_ID.hideRows,
      COMMAND_ID.showRows,
      COMMAND_ID.hideColumns,
      COMMAND_ID.showColumns,
      COMMAND_ID.freezePanes,
      COMMAND_ID.unfreezePanes,
      COMMAND_ID.appendRows,
      COMMAND_ID.appendColumns,
      COMMAND_ID.createSheet,
      COMMAND_ID.renameSheet,
      COMMAND_ID.deleteSheet,
    ]);
    expect(GRID_MENU_SECTIONS.at(-1)).toEqual([
      COMMAND_ID.createSheet,
      COMMAND_ID.renameSheet,
      COMMAND_ID.deleteSheet,
    ]);
  });

  it('单元格选区：剪切 / 复制 / 粘贴 / 清除 / 行列插删 / 排序都可用；隐藏要整行或整列', () => {
    const ctx = context();
    for (const id of [
      COMMAND_ID.cut,
      COMMAND_ID.copy,
      COMMAND_ID.paste,
      COMMAND_ID.clear,
      COMMAND_ID.insertRowsAbove,
      COMMAND_ID.insertRowsBelow,
      COMMAND_ID.deleteRows,
      COMMAND_ID.insertColumnsLeft,
      COMMAND_ID.insertColumnsRight,
      COMMAND_ID.deleteColumns,
      COMMAND_ID.sortAscending,
      COMMAND_ID.sortDescending,
      COMMAND_ID.filter,
      COMMAND_ID.freezePanes,
      COMMAND_ID.appendRows,
      COMMAND_ID.appendColumns,
      COMMAND_ID.createSheet,
      COMMAND_ID.renameSheet,
      COMMAND_ID.deleteSheet,
    ]) {
      expect(enabled(id, ctx), id).toBe(true);
    }
    expect(enabled(COMMAND_ID.hideRows, ctx)).toBe(false);
    expect(enabled(COMMAND_ID.hideColumns, ctx)).toBe(false);
    expect(enabled(COMMAND_ID.showRows, ctx)).toBe(false);
    expect(enabled(COMMAND_ID.showColumns, ctx)).toBe(false);
    expect(enabled(COMMAND_ID.unfreezePanes, ctx)).toBe(false);
  });

  it('整行选区：列插删 / 排序 / 隐藏列置灰；隐藏行与冻结可用', () => {
    const ctx = context({ selection: rowsSelection() });
    expect(enabled(COMMAND_ID.insertRowsAbove, ctx)).toBe(true);
    expect(enabled(COMMAND_ID.deleteRows, ctx)).toBe(true);
    expect(enabled(COMMAND_ID.insertColumnsLeft, ctx)).toBe(false);
    expect(enabled(COMMAND_ID.deleteColumns, ctx)).toBe(false);
    expect(enabled(COMMAND_ID.sortAscending, ctx)).toBe(false);
    expect(enabled(COMMAND_ID.hideRows, ctx)).toBe(true);
    expect(enabled(COMMAND_ID.showRows, ctx)).toBe(true);
    expect(enabled(COMMAND_ID.hideColumns, ctx)).toBe(false);
    expect(enabled(COMMAND_ID.showColumns, ctx)).toBe(false);
    expect(enabled(COMMAND_ID.freezePanes, ctx)).toBe(true);
  });

  it('整列选区：行插删置灰；排序与隐藏列可用', () => {
    const ctx = context({ selection: columnsSelection() });
    expect(enabled(COMMAND_ID.insertRowsAbove, ctx)).toBe(false);
    expect(enabled(COMMAND_ID.deleteRows, ctx)).toBe(false);
    expect(enabled(COMMAND_ID.insertColumnsLeft, ctx)).toBe(true);
    expect(enabled(COMMAND_ID.deleteColumns, ctx)).toBe(true);
    expect(enabled(COMMAND_ID.sortAscending, ctx)).toBe(true);
    expect(enabled(COMMAND_ID.hideColumns, ctx)).toBe(true);
    expect(enabled(COMMAND_ID.hideRows, ctx)).toBe(false);
  });

  it('整表选区：行 / 列插删与排序都置灰；清除内容仍可用', () => {
    const ctx = context({
      selection: { kind: 'all', row: 0, col: 0, rows: 10, cols: 5 },
    });
    expect(enabled(COMMAND_ID.insertRowsAbove, ctx)).toBe(false);
    expect(enabled(COMMAND_ID.deleteColumns, ctx)).toBe(false);
    expect(enabled(COMMAND_ID.sortAscending, ctx)).toBe(false);
    expect(enabled(COMMAND_ID.clear, ctx)).toBe(true);
  });

  it('没有选区：剪切 / 复制 / 粘贴 / 清除 / 行列插删 / 排序 / 隐藏 / 冻结全部置灰；加行加列与 sheet 操作仍可用', () => {
    const ctx = context({ selection: null });
    for (const id of [
      COMMAND_ID.cut,
      COMMAND_ID.copy,
      COMMAND_ID.paste,
      COMMAND_ID.clear,
      COMMAND_ID.insertRowsAbove,
      COMMAND_ID.deleteRows,
      COMMAND_ID.insertColumnsLeft,
      COMMAND_ID.deleteColumns,
      COMMAND_ID.sortAscending,
      COMMAND_ID.hideRows,
      COMMAND_ID.hideColumns,
      COMMAND_ID.freezePanes,
    ]) {
      expect(enabled(id, ctx), id).toBe(false);
    }
    expect(enabled(COMMAND_ID.filter, ctx)).toBe(true);
    expect(enabled(COMMAND_ID.appendRows, ctx)).toBe(true);
    expect(enabled(COMMAND_ID.appendColumns, ctx)).toBe(true);
    expect(enabled(COMMAND_ID.createSheet, ctx)).toBe(true);
    expect(enabled(COMMAND_ID.renameSheet, ctx)).toBe(true);
    expect(enabled(COMMAND_ID.deleteSheet, ctx)).toBe(true);
  });

  it('没有 workbook：追加与 sheet 操作也置灰；冻结 / 取消冻结跟着当前表的值走', () => {
    const idle = context({ hasWorkbook: false });
    expect(enabled(COMMAND_ID.appendRows, idle)).toBe(false);
    expect(enabled(COMMAND_ID.createSheet, idle)).toBe(false);
    expect(enabled(COMMAND_ID.renameSheet, idle)).toBe(false);
    expect(enabled(COMMAND_ID.deleteSheet, idle)).toBe(false);
    expect(enabled(COMMAND_ID.filter, idle)).toBe(false);

    expect(enabled(COMMAND_ID.freezePanes, context({ selection: cells(0, 0) }))).toBe(false);
    expect(enabled(COMMAND_ID.freezePanes, context({ selection: cells(0, 2) }))).toBe(true);
    expect(enabled(COMMAND_ID.freezePanes, context({ selection: cells(2, 0) }))).toBe(true);
    expect(enabled(COMMAND_ID.unfreezePanes, context({ freezeRows: 1 }))).toBe(true);
    expect(enabled(COMMAND_ID.unfreezePanes, context({ freezeCols: 2 }))).toBe(true);
    // `freeze_rows = 0`（手改文件）也是显式值：删键是用户可见的动作。
    expect(enabled(COMMAND_ID.unfreezePanes, context({ freezeRows: 0 }))).toBe(true);
  });
});
