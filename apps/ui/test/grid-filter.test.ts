import { describe, expect, it } from 'vitest';
import {
  type ColumnFilter,
  columnHeader,
  columnValues,
  filterableColumn,
  filterHiddenRows,
  filterSummary,
  firstVisibleDataRow,
  firstVisibleRow,
  isRowHidden,
  normalizeFilters,
  remapColumnFilters,
  sortFilterValues,
  withFilterHidden,
} from '../src/grid-filter';
import type { Grid, GridCell } from '../src/grid-projection';

function gridOf(rows: readonly (readonly string[])[], overrides: Partial<Grid> = {}): Grid {
  const rowCount = rows.length;
  const columnCount = rows.reduce((max, row) => Math.max(max, row.length), 0);
  return {
    workbook: 'test-book',
    sheet: 'grid',
    title: 'grid',
    rows: rows.map((row) => row.map((text): GridCell => ['text', text])),
    rowCount,
    columnCount,
    draftRows: 0,
    draftColumns: 0,
    columnWidths: Array.from({ length: columnCount }, () => null),
    rowHeights: Array.from({ length: rowCount }, () => null),
    hiddenColumns: Array.from({ length: columnCount }, () => false),
    hiddenRows: Array.from({ length: rowCount }, () => false),
    filterHiddenRows: Array.from({ length: rowCount }, () => false),
    cellStyles: {},
    formulas: {},
    freeze: { rows: 0, columns: 0 },
    ...overrides,
  };
}

/** 第 0 行是表头 `id / kind / hp`，四个数据行。 */
const ITEMS = gridOf([
  ['id', 'kind', 'hp'],
  ['1', '史莱姆', '30'],
  ['2', '哥布林', '50'],
  ['3', '史莱姆', '70'],
  ['4', '哥布林王', '90'],
]);

describe('筛选匹配（数据行；表头永远不参与）', () => {
  it('只保留列里勾上的值，其余数据行标记为被筛掉', () => {
    const filter: ColumnFilter[] = [{ column: 1, values: ['史莱姆'] }];
    // 第 0 行是表头（B1 = kind），永远可见。
    expect(filterHiddenRows(ITEMS, filter)).toEqual([false, false, true, false, true]);
  });

  it('表头行永远可见：哪怕表头值不在保留值里', () => {
    const hidden = filterHiddenRows(ITEMS, [{ column: 0, values: ['1'] }]);
    expect(hidden[0]).toBe(false);
    expect(hidden).toEqual([false, false, true, true, true]);
  });

  it('多列是 AND：任一列不匹配就隐藏', () => {
    const filter: ColumnFilter[] = [
      { column: 1, values: ['史莱姆', '哥布林'] },
      { column: 2, values: ['50', '70'] },
    ];
    // 行 1 的 hp 30 不在；行 2 命中；行 3 命中；行 4 的 kind 不在。
    expect(filterHiddenRows(ITEMS, filter)).toEqual([false, true, false, false, true]);
  });

  it('空条件不隐藏任何行；空的值集合把整列数据行都排除（表头仍在）', () => {
    expect(filterHiddenRows(ITEMS, [])).toEqual([false, false, false, false, false]);
    expect(filterHiddenRows(ITEMS, [{ column: 0, values: [] }])).toEqual([
      false,
      true,
      true,
      true,
      true,
    ]);
  });

  it('缺列 / 短行按空文本算，不抛异常', () => {
    const ragged = gridOf([['a', 'b'], ['1'], ['2', 'x']]);
    expect(filterHiddenRows(ragged, [{ column: 1, values: [''] }])).toEqual([false, false, true]);
  });
});

describe('表头口径（与 header/empty-column 同一条判据）', () => {
  const broken = gridOf([
    ['id', '', 'hp'],
    ['1', 'x', '10'],
    ['2', 'y', '20'],
  ]);

  it('表头缺格 / 空白都算空，不能作为筛选依据', () => {
    expect(columnHeader(broken, 0)).toBe('id');
    expect(columnHeader(broken, 1)).toBe('');
    expect(filterableColumn(broken, 1)).toBe(false);
    expect(filterableColumn(broken, 9)).toBe(false);
    expect(columnHeader(ITEMS, 1)).toBe('kind');
  });

  it('指向空表头列的条件被剔除，而不是静默按空值匹配', () => {
    const filters: ColumnFilter[] = [{ column: 1, values: ['x'] }];
    expect(normalizeFilters(broken, filters)).toEqual([]);
    expect(filterHiddenRows(broken, filters)).toEqual([false, false, false]);
  });

  it('数据比表头宽时，多出来那几列同样不能筛（header/row-too-wide）', () => {
    const wide = gridOf([
      ['id', ''],
      ['1', 'x', 'extra'],
    ]);
    expect(normalizeFilters(wide, [{ column: 2, values: ['extra'] }])).toEqual([]);
    expect(filterHiddenRows(wide, [{ column: 2, values: ['other'] }])).toEqual([false, false]);
  });
});

describe('去重值排序（只看数据行）', () => {
  it('去重、数字按数值（10 在 2 后面）、空白排最后', () => {
    const grid = gridOf([
      ['b', ''],
      ['10', 'x'],
      ['2', 'x'],
      ['b', ''],
      ['', 'y'],
      ['1.50', ''],
    ]);
    // 表头（第 0 行）的 `b` 不进值清单；数据行里的 `b` 仍在。
    expect(columnValues(grid, 0)).toEqual(['1.50', '2', '10', 'b', '']);
  });

  it('相同数值的写法保留原字面量（1.50 不会被改写成 1.5）', () => {
    expect(sortFilterValues(['1.5', '1.50', '+1', '1'])).toEqual(['+1', '1', '1.5', '1.50']);
  });
});

describe('清除筛选只恢复筛选行', () => {
  it('手动隐藏的行在清除筛选后仍然隐藏', () => {
    // 第 3 行（行号 2）是用户手动隐藏的（style.css 里的 `3:3 { hidden }`）。
    const grid = gridOf(
      ITEMS.rows.map((row) => row.map(([, text]) => text)),
      { hiddenRows: [false, false, true, false, false] },
    );
    const filter: ColumnFilter[] = [{ column: 1, values: ['史莱姆'] }];
    const hidden = filterHiddenRows(grid, filter);

    const filtered = withFilterHidden(grid, hidden);
    expect([0, 1, 2, 3, 4].map((row) => isRowHidden(filtered, row))).toEqual([
      false, // 表头永远可见
      false,
      true, // 手动隐藏，与筛选无关
      false,
      true, // 筛选
    ]);

    // 清除筛选：只重算 filterHiddenRows，hiddenRows 一个字没动。
    const cleared = withFilterHidden(grid, filterHiddenRows(grid, []));
    expect(cleared.filterHiddenRows).toEqual([false, false, false, false, false]);
    expect(cleared.hiddenRows).toEqual([false, false, true, false, false]);
    expect([0, 1, 2, 3, 4].map((row) => isRowHidden(cleared, row))).toEqual([
      false,
      false,
      true, // 手动隐藏的那一行仍然隐藏
      false,
      false,
    ]);
  });

  it('第一个可见行同时跳过手动隐藏与筛选隐藏', () => {
    const grid = gridOf([['a'], ['b'], ['c'], ['d']], {
      hiddenRows: [true, false, false, false],
      filterHiddenRows: [false, true, false, false],
    });
    expect(firstVisibleRow(grid)).toBe(2);
    expect(firstVisibleRow(gridOf([['a'], ['b']], { hiddenRows: [true, true] }))).toBeNull();
  });

  it('选区落点优先数据行；数据行全藏住才回到表头', () => {
    expect(
      firstVisibleDataRow(
        gridOf([['h'], ['a'], ['b']], { filterHiddenRows: [false, true, false] }),
      ),
    ).toBe(2);
    expect(
      firstVisibleDataRow(gridOf([['h'], ['a'], ['b']], { filterHiddenRows: [false, true, true] })),
    ).toBe(0);
  });
});

describe('条件规整 / 列号映射', () => {
  it('等价于全选的条件被丢掉（它筛不掉任何行）', () => {
    // 值清单只含数据行（不含表头 `kind`）。
    expect(
      normalizeFilters(ITEMS, [{ column: 1, values: ['史莱姆', '哥布林', '哥布林王'] }]),
    ).toEqual([]);
    expect(normalizeFilters(ITEMS, [{ column: 99, values: ['x'] }])).toEqual([]);
  });

  it('插列 / 删列之后条件跟着挪，删掉的列条件一起消失', () => {
    const filters: ColumnFilter[] = [
      { column: 1, values: ['x'] },
      { column: 3, values: ['y'] },
    ];
    expect(remapColumnFilters(filters, 'insert', 0, 1)).toEqual([
      { column: 2, values: ['x'] },
      { column: 4, values: ['y'] },
    ]);
    expect(remapColumnFilters(filters, 'delete', 1, 1)).toEqual([{ column: 2, values: ['y'] }]);
    expect(remapColumnFilters(filters, 'delete', 0, 2)).toEqual([{ column: 1, values: ['y'] }]);
  });
});

describe('状态条数字（只数数据行）', () => {
  it('列数 / 没被筛掉的数据行数 / 数据行总数（表头不计）', () => {
    const filter: ColumnFilter[] = [{ column: 1, values: ['史莱姆'] }];
    const hidden = filterHiddenRows(ITEMS, filter);
    expect(filterSummary(ITEMS, filter, hidden)).toEqual({ columns: 1, visible: 2, total: 4 });
  });

  it('只有表头、没有数据行时是 0 / 0', () => {
    const headerOnly = gridOf([['id', 'kind']]);
    expect(filterSummary(headerOnly, [], filterHiddenRows(headerOnly, []))).toEqual({
      columns: 0,
      visible: 0,
      total: 0,
    });
  });
});
