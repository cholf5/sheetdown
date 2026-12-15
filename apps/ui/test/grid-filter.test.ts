import { describe, expect, it } from 'vitest';
import {
  type ColumnFilter,
  columnValues,
  filterHiddenRows,
  filterSummary,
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

const ITEMS = gridOf([
  ['id', 'kind', 'hp'],
  ['1', '史莱姆', '30'],
  ['2', '哥布林', '50'],
  ['3', '史莱姆', '70'],
  ['4', '哥布林王', '90'],
]);

describe('筛选匹配', () => {
  it('只保留列里勾上的值，其余行标记为被筛掉', () => {
    const filter: ColumnFilter[] = [{ column: 1, values: ['史莱姆'] }];
    expect(filterHiddenRows(ITEMS, filter)).toEqual([true, false, true, false, true]);
  });

  it('多列是 AND：任一列不匹配就隐藏', () => {
    const filter: ColumnFilter[] = [
      { column: 1, values: ['史莱姆', '哥布林'] },
      { column: 2, values: ['50', '70'] },
    ];
    // 行 0 的 B/C 都不在；行 1 的 hp 30 不在；行 2 命中；行 3 命中；行 4 都不在。
    expect(filterHiddenRows(ITEMS, filter)).toEqual([true, true, false, false, true]);
  });

  it('空条件不隐藏任何行；空的值集合把整列都排除', () => {
    expect(filterHiddenRows(ITEMS, [])).toEqual([false, false, false, false, false]);
    expect(filterHiddenRows(ITEMS, [{ column: 0, values: [] }])).toEqual([
      true,
      true,
      true,
      true,
      true,
    ]);
  });

  it('缺列 / 短行按空文本算，不抛异常', () => {
    const ragged = gridOf([['a', 'b'], ['1']]);
    expect(filterHiddenRows(ragged, [{ column: 1, values: [''] }])).toEqual([true, false]);
  });
});

describe('去重值排序', () => {
  it('去重、数字按数值（10 在 2 后面）、空白排最后', () => {
    const grid = gridOf([
      ['b', ''],
      ['10', 'x'],
      ['2', 'x'],
      ['b', ''],
      ['', 'y'],
      ['1.50', ''],
    ]);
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
      {
        hiddenRows: [false, false, true, false, false],
      },
    );
    const filter: ColumnFilter[] = [{ column: 1, values: ['史莱姆'] }];
    const hidden = filterHiddenRows(grid, filter);

    const filtered = withFilterHidden(grid, hidden);
    expect([0, 1, 2, 3, 4].map((row) => isRowHidden(filtered, row))).toEqual([
      true,
      false,
      true, // 手动隐藏，与筛选无关
      false,
      true,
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
});

describe('条件规整 / 列号映射', () => {
  it('等价于全选的条件被丢掉（它筛不掉任何行）', () => {
    expect(
      normalizeFilters(ITEMS, [{ column: 1, values: ['史莱姆', '哥布林', '哥布林王', 'kind'] }]),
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

describe('状态条数字', () => {
  it('列数 / 没被筛掉的行数 / 总行数', () => {
    const filter: ColumnFilter[] = [{ column: 1, values: ['史莱姆'] }];
    const hidden = filterHiddenRows(ITEMS, filter);
    expect(filterSummary(ITEMS, filter, hidden)).toEqual({ columns: 1, visible: 2, total: 5 });
  });
});
