import { type MetaTable, numberCell, type SheetSnapshot, textCell } from '@sheetdown/model';
import { describe, expect, it } from 'vitest';
import { type GridSource, sheetTitle, toGrid } from '../src/grid-projection';

function sheet(overrides: Partial<SheetSnapshot> & { dir: string }): SheetSnapshot {
  return {
    diskDir: null,
    data: [],
    extent: { rows: 0, cols: 0 },
    rules: [],
    meta: null,
    metaRaw: null,
    formulas: [],
    ...overrides,
  };
}

const items = sheet({
  dir: 'items',
  data: [
    [textCell('id'), textCell('name'), textCell('hp')],
    [numberCell('1'), textCell('史莱姆'), numberCell('30')],
    [numberCell('001'), textCell('哥布林'), numberCell('1.50')],
  ],
  extent: { rows: 3, cols: 3 },
});

const named = sheet({
  dir: 'notes',
  data: [[textCell('备忘')]],
  extent: { rows: 1, cols: 1 },
  meta: {
    version: null,
    name: '笔记',
    order: 0,
    freezeRows: null,
    freezeCols: null,
    raw: { name: '笔记', order: 0 } as MetaTable,
  },
});

const source: GridSource = {
  sheets: [items, named],
  columnWidths: { items: [120, null, 64], notes: [200, 999] },
};

describe('toGrid', () => {
  it('投影出值矩阵，数字保留原始字面量', () => {
    const grid = toGrid(source, 'items');
    expect(grid.sheet).toBe('items');
    expect(grid.rows).toEqual([
      ['id', 'name', 'hp'],
      ['1', '史莱姆', '30'],
      ['001', '哥布林', '1.50'],
    ]);
    expect(grid.rowCount).toBe(3);
    expect(grid.columnCount).toBe(3);
  });

  it('列宽按列数补齐，多余的截掉，缺的用 null', () => {
    expect(toGrid(source, 'items').columnWidths).toEqual([120, null, 64]);
    expect(toGrid(source, 'notes').columnWidths).toEqual([200]);
  });

  it('显示名取 meta.name，没有就用目录名', () => {
    expect(toGrid(source, 'items').title).toBe('items');
    expect(sheetTitle(named)).toBe('笔记');
  });

  it('空表不炸：0 行 0 列', () => {
    const empty = sheet({ dir: 'empty' });
    const grid = toGrid({ sheets: [empty], columnWidths: {} }, 'empty');
    expect(grid.rows).toEqual([]);
    expect(grid.rowCount).toBe(0);
    expect(grid.columnCount).toBe(0);
    expect(grid.columnWidths).toEqual([]);
  });

  it('快照里没有这张表就抛（调用方拿错了 sheet 名，不该静默画空）', () => {
    expect(() => toGrid(source, 'missing')).toThrow(/没有 sheet/);
  });
});
