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
  meta: {
    version: null,
    name: null,
    order: null,
    freezeRows: 1,
    freezeCols: 2,
    raw: { freeze_rows: 1, freeze_cols: 2 } as MetaTable,
  },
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
  it('值带类型判别式，文本与数字不会互相抹平', () => {
    const grid = toGrid(source, 'items');
    expect(grid.sheet).toBe('items');
    expect(grid.rows).toEqual([
      [
        ['text', 'id'],
        ['text', 'name'],
        ['text', 'hp'],
      ],
      [
        ['number', '1'],
        ['text', '史莱姆'],
        ['number', '30'],
      ],
      // `001` 是数字、`1.50` 也是数字：字面量逐字保留，类型另存
      [
        ['number', '001'],
        ['text', '哥布林'],
        ['number', '1.50'],
      ],
    ]);
    expect(grid.rowCount).toBe(3);
    expect(grid.columnCount).toBe(3);
  });

  it('看起来像数字的文本仍然是文本', () => {
    const texty = sheet({
      dir: 'texty',
      data: [[textCell('001'), textCell('123'), numberCell('123')]],
      extent: { rows: 1, cols: 3 },
    });
    const grid = toGrid({ sheets: [texty], columnWidths: {} }, 'texty');
    expect(grid.rows[0]).toEqual([
      ['text', '001'],
      ['text', '123'],
      ['number', '123'],
    ]);
  });

  it('列宽按列数补齐，多余的截掉，缺的用 null', () => {
    expect(toGrid(source, 'items').columnWidths).toEqual([120, null, 64]);
    expect(toGrid(source, 'notes').columnWidths).toEqual([200]);
  });

  it('冻结行列跟着快照走，没有 meta 就是 0', () => {
    expect(toGrid(source, 'items').freeze).toEqual({ rows: 1, columns: 2 });
    expect(toGrid(source, 'notes').freeze).toEqual({ rows: 0, columns: 0 });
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
