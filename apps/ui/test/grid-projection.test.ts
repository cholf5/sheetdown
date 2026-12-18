import {
  type MetaTable,
  numberCell,
  type ResolvedSheetStyle,
  type SheetSnapshot,
  textCell,
} from '@sheetdown/model';
import { describe, expect, it } from 'vitest';
import {
  engineValueKind,
  type GridSource,
  gridForActiveSheet,
  sheetTitle,
  toGrid,
} from '../src/grid-projection';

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
  styles: {
    items: {
      rows: 3,
      columns: 3,
      columnStyles: [{ width: 120 }, {}, { width: 64 }],
      rowStyles: [{}, {}, {}],
      cells: {},
    },
    notes: {
      rows: 1,
      columns: 2,
      columnStyles: [{ width: 200 }, {}],
      rowStyles: [{}],
      cells: {},
    },
  },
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
    const grid = toGrid({ sheets: [texty], styles: {} }, 'texty');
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

  it('行高、隐藏行列与单元格层叠结果都从主进程算好的样式里来', () => {
    const resolved: ResolvedSheetStyle = {
      rows: 2,
      columns: 3,
      columnStyles: [{ width: 130 }, { width: null, hidden: null }, { hidden: true }],
      rowStyles: [{ height: 40 }, { hidden: true }],
      cells: {
        '0:0': { bold: true, color: '#112233', align: 'center' },
        '1:1': { bold: null, bg: null },
      },
    };
    const styled = sheet({
      dir: 'styled',
      data: [[textCell('a')]],
      extent: { rows: 2, cols: 3 },
    });
    const grid = toGrid({ sheets: [styled], styles: { styled: resolved } }, 'styled');
    expect(grid.columnWidths).toEqual([130, null, null]);
    expect(grid.rowHeights).toEqual([40, null]);
    expect(grid.hiddenColumns).toEqual([false, false, true]);
    expect(grid.hiddenRows).toEqual([false, true]);
    expect(grid.cellStyles).toEqual(resolved.cells);
  });

  it('快照里没有样式记录时，行列都是默认值与不隐藏', () => {
    const grid = toGrid({ sheets: [items], styles: {} }, 'items');
    expect(grid.columnWidths).toEqual([null, null, null]);
    expect(grid.rowHeights).toEqual([null, null, null]);
    expect(grid.hiddenColumns).toEqual([false, false, false]);
    expect(grid.hiddenRows).toEqual([false, false, false]);
    expect(grid.cellStyles).toEqual({});
  });

  it('公式源按 0 起算的 key 投影出来（formula.tsv 的坐标是 1 起算）', () => {
    const calc = sheet({
      dir: 'calc',
      data: [[textCell('v')], [numberCell('5')]],
      extent: { rows: 2, cols: 1 },
      formulas: [{ coordinate: { row: 2, col: 1 }, source: '=A2*2' }],
    });
    expect(toGrid({ sheets: [calc], styles: {} }, 'calc').formulas).toEqual({ '1:0': '=A2*2' });
    // 没有公式就是空表（不是 undefined，调用方不必再判空）
    expect(toGrid(source, 'items').formulas).toEqual({});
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
    const grid = toGrid({ sheets: [empty], styles: {} }, 'empty');
    expect(grid.rows).toEqual([]);
    expect(grid.rowCount).toBe(0);
    expect(grid.columnCount).toBe(0);
    expect(grid.columnWidths).toEqual([]);
  });

  it('快照里没有这张表就抛（调用方拿错了 sheet 名，不该静默画空）', () => {
    expect(() => toGrid(source, 'missing')).toThrow(/没有 sheet/);
  });

  describe('gridForActiveSheet：切标签中间帧里旧快照缺这张表时不炸', () => {
    it('有这张表：与 toGrid 同一份投影', () => {
      expect(gridForActiveSheet(source, 'items')).toEqual(toGrid(source, 'items'));
      expect(gridForActiveSheet(source, 'notes', { columns: 2 })).toEqual(
        toGrid(source, 'notes', { columns: 2 }),
      );
    });

    it('旧快照里没有这张表 / 还没有活动表：返回 null', () => {
      // 从刚新建的空 workbook（sheets: []）切回活动 sheet 是 items 的标签：中间帧就是这种输入。
      expect(gridForActiveSheet({ sheets: [], styles: {} }, 'items')).toBeNull();
      expect(gridForActiveSheet(source, 'missing')).toBeNull();
      expect(gridForActiveSheet(source, null)).toBeNull();
    });
  });

  it('默认不额外画草稿行 / 列：加行加列都是显式命令', () => {
    const grid = toGrid(source, 'items');
    expect(grid.draftRows).toBe(0);
    expect(grid.draftColumns).toBe(0);
    // 草稿区**不进** rowCount / columnCount：那是数据范围，不是画出来的范围。
    expect(grid.rowCount).toBe(3);
    expect(grid.columnCount).toBe(3);
  });

  it('加列只把草稿列数往右拓，数据范围与值都不动', () => {
    const grid = toGrid(source, 'items', { columns: 3 });
    expect(grid.draftColumns).toBe(3);
    expect(grid.columnCount).toBe(3);
    expect(grid.rows).toHaveLength(3);
  });

  it('engineValueKind：数字格用 NUMBER 只在字面量能逐字回来时', () => {
    // 右对齐的那一类：引擎 NUMBER 读出来的文本与 data.tsv 逐字相同。
    expect(engineValueKind('number', '50')).toBe('number');
    expect(engineValueKind('number', '-1')).toBe('number');
    expect(engineValueKind('number', '0.5')).toBe('number');
    expect(engineValueKind('number', '100000000000000000000')).toBe('number');
    expect(engineValueKind('number', '0.000001')).toBe('number');

    // 数字写法但引擎一转就变样：必须留在文本里（前导零 / 正号 / 尾零 / 省位 / 精度）。
    expect(engineValueKind('number', '0012')).toBe('text');
    expect(engineValueKind('number', '+5')).toBe('text');
    expect(engineValueKind('number', '1.50')).toBe('text');
    expect(engineValueKind('number', '.5')).toBe('text');
    expect(engineValueKind('number', '1.')).toBe('text');
    expect(engineValueKind('number', '9007199254740993')).toBe('text');

    // 文本格永远是文本，哪怕内容看起来是数字；指数写法按 spec 也是文本。
    expect(engineValueKind('text', '50')).toBe('text');
    expect(engineValueKind('text', '')).toBe('text');
    expect(engineValueKind('number', '1e3')).toBe('text');
  });
});
