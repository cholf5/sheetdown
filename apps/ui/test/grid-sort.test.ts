import { numberCell, type SheetSnapshot, textCell } from '@sheetdown/model';
import { describe, expect, it } from 'vitest';
import { sortReferenceReport, sortTargetFor, sortTransaction } from '../src/grid-sort';
import type { StyleSelection } from '../src/grid-style';

function sheetOf(
  name: string,
  rows: readonly (readonly (string | number)[])[],
  formulas: SheetSnapshot['formulas'] = [],
): SheetSnapshot {
  const data = rows.map((row) =>
    row.map((value) => (typeof value === 'number' ? numberCell(String(value)) : textCell(value))),
  );
  const cols = data.reduce((max, row) => Math.max(max, row.length), 0);
  return {
    dir: name,
    diskDir: null,
    data,
    extent: { rows: data.length, cols },
    rules: [],
    meta: null,
    metaRaw: null,
    formulas,
  };
}

const items = sheetOf('items', [
  ['id', 'name', 'val'],
  [3, 'C', 30],
  [1, 'A', 10],
  [2, 'B', 20],
]);

const cellSelection = (col: number): StyleSelection => ({
  kind: 'cells',
  row: 1,
  col,
  rows: 1,
  cols: 1,
});

describe('sortTargetFor', () => {
  it('按选区所在列排整张表的数据行（表头不动）', () => {
    const result = sortTargetFor(items, cellSelection(0), 'asc');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.target).toEqual({
      sheet: 'items',
      at: 1,
      count: 3,
      col: 0,
      direction: 'asc',
      basis: 'number',
      sequence: [2, 3, 1],
    });
    expect(sortTransaction(result.target).ops[0]).toMatchObject({
      op: 'rows.sort',
      at: 1,
      count: 3,
      col: 0,
      direction: 'asc',
      basis: 'number',
      sequence: [2, 3, 1],
    });
  });

  it('没有选区 / 数据行少于 2 行时拒绝', () => {
    expect(sortTargetFor(items, null, 'asc')).toEqual({ ok: false, reason: 'no-selection' });
    const single = sheetOf('single', [['h'], [1]]);
    expect(sortTargetFor(single, cellSelection(0), 'asc')).toEqual({
      ok: false,
      reason: 'not-enough-rows',
    });
    const empty = sheetOf('empty', []);
    expect(sortTargetFor(empty, cellSelection(0), 'asc')).toEqual({
      ok: false,
      reason: 'not-enough-rows',
    });
  });
});

describe('sortReferenceReport', () => {
  const target = (() => {
    const result = sortTargetFor(items, cellSelection(0), 'asc');
    if (!result.ok) throw new Error('fixture');
    return result.target;
  })();

  it('只报排序范围之外、引用了被排序行的公式格；公式格自己在范围里不报', () => {
    const withFormulas: SheetSnapshot = {
      ...items,
      formulas: [
        // 表头行（范围之外）引用数据行 → 报
        { coordinate: { row: 1, col: 4 }, source: '=SUM(A2:A4)' },
        // 数据行里的公式（范围之内）→ 跟着行走，不报
        { coordinate: { row: 2, col: 3 }, source: '=A2*10' },
        // 整列引用 → 不报（行换位不改变它指向哪一列）
        { coordinate: { row: 1, col: 5 }, source: '=SUM(A:A)' },
      ],
    };
    const report = sortReferenceReport([withFormulas], target);
    expect(report.count).toBe(1);
    expect(report.examples[0]).toMatchObject({
      where: 'items!D1',
      source: '=SUM(A2:A4)',
      reference: 'A2:A4',
    });
    expect(report.unparsedCount).toBe(0);
  });

  it('跨表引用同样计入；引用范围与排序范围不相交则不计', () => {
    const other = sheetOf(
      'other',
      [['x'], [1]],
      [
        { coordinate: { row: 1, col: 1 }, source: '=items!A2' },
        { coordinate: { row: 2, col: 1 }, source: '=items!A1' },
      ],
    );
    const report = sortReferenceReport([items, other], target);
    expect(report.count).toBe(1);
    expect(report.examples[0]?.where).toBe('other!A1');
  });

  it('认不出的引用写法单独计数，不静默当成没事', () => {
    const other = sheetOf(
      'other',
      [['x'], [1]],
      [{ coordinate: { row: 1, col: 1 }, source: '=[book]Sheet1!A1' }],
    );
    const report = sortReferenceReport([items, other], target);
    expect(report.count).toBe(0);
    expect(report.unparsedCount).toBe(1);
    expect(report.unparsedExamples[0]?.where).toBe('other!A1');
  });
});
