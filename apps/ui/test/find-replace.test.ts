import { describe, expect, it } from 'vitest';
import {
  containsPattern,
  type FindSource,
  findMatches,
  planReplace,
  replaceOccurrences,
  stepMatchIndex,
} from '../src/find-replace';

/** 与 e2e 夹具同形的 5×3 表：C2 是公式格（=UPPER("CAT")，缓存值 CAT）。 */
function source(options: { readonly formulasReal?: boolean } = {}): FindSource {
  const rows = [
    ['word', 'note', 'copy'],
    ['Cat', 'cat food', 'CAT'],
    ['Dog', 'hotdog', 'DOG'],
    ['cat', 'Catalog', '42'],
    ['bird', 'cat', '7'],
  ];
  return {
    sheet: 'find',
    rows: rows.map((line) => line.map((text) => ['text', text] as const)),
    formulas: options.formulasReal === false ? {} : { '1:2': '=UPPER("CAT")' },
  };
}

describe('findMatches：计数与顺序', () => {
  it('默认不区分大小写：命中格按行优先排列，同格多处命中只算一格', () => {
    const matches = findMatches(source(), 'cat', { caseSensitive: false });
    expect(matches.map((match) => [match.row, match.col])).toEqual([
      [1, 0],
      [1, 1],
      [1, 2],
      [3, 0],
      [3, 1],
      [4, 1],
    ]);
    expect(matches).toHaveLength(6);
    expect(matches.find((match) => match.row === 1 && match.col === 2)?.formula).toBe(true);
  });

  it('区分大小写开关真的改变命中集合与计数（6 → 3）', () => {
    const sensitive = findMatches(source(), 'cat', { caseSensitive: true });
    expect(sensitive.map((match) => [match.row, match.col])).toEqual([
      [1, 1],
      [3, 0],
      [4, 1],
    ]);
    // 公式源 =UPPER("CAT") 里有大写 CAT，不区分大小写时也算命中（与缓存值 CAT 同一格）。
    const upper = findMatches(source(), 'UPPER', { caseSensitive: false });
    expect(upper).toHaveLength(1);
    expect(upper[0]).toMatchObject({ row: 1, col: 2, formula: true });
  });

  it('空模式串不命中任何东西；子串匹配不做正则解释', () => {
    expect(findMatches(source(), '', { caseSensitive: false })).toEqual([]);
    expect(findMatches(source(), '.*', { caseSensitive: false })).toEqual([]);
    expect(containsPattern('Cat', 'at', { caseSensitive: false })).toBe(true);
    expect(containsPattern('Cat', 'at', { caseSensitive: true })).toBe(true);
    expect(containsPattern('Cat', 'AT', { caseSensitive: true })).toBe(false);
  });

  it('公式格即使没有行内缓存单元格，也能通过公式源被搜到', () => {
    const only = findMatches(
      { sheet: 's', rows: [[['text', 'a']]], formulas: { '0:2': '=SUM(A1:A3)' } },
      'sum',
      { caseSensitive: false },
    );
    expect(only).toEqual([{ row: 0, col: 2, formula: true }]);
  });
});

describe('stepMatchIndex：上一个 / 下一个都绕回', () => {
  it('没有当前命中时 next 选第一个、previous 选最后一个', () => {
    expect(stepMatchIndex(-1, 3, 'next')).toBe(0);
    expect(stepMatchIndex(-1, 3, 'previous')).toBe(2);
  });

  it('两端绕回：最后一个的下一个回到第一个；第一个的上一个到最后一个', () => {
    expect(stepMatchIndex(0, 3, 'next')).toBe(1);
    expect(stepMatchIndex(1, 3, 'next')).toBe(2);
    expect(stepMatchIndex(2, 3, 'next')).toBe(0);
    expect(stepMatchIndex(2, 3, 'previous')).toBe(1);
    expect(stepMatchIndex(1, 3, 'previous')).toBe(0);
    expect(stepMatchIndex(0, 3, 'previous')).toBe(2);
  });

  it('只有一个命中时原地不动；没有命中返回 -1', () => {
    expect(stepMatchIndex(0, 1, 'next')).toBe(0);
    expect(stepMatchIndex(0, 1, 'previous')).toBe(0);
    expect(stepMatchIndex(-1, 0, 'next')).toBe(-1);
    expect(stepMatchIndex(0, 0, 'previous')).toBe(-1);
  });
});

describe('replaceOccurrences：子串替换', () => {
  it('不区分大小写时保留未命中部分的原文大小写，替换文本原样插入', () => {
    expect(replaceOccurrences('Catalog', 'cat', 'fox', { caseSensitive: false })).toBe('foxalog');
    expect(replaceOccurrences('CAT', 'cat', 'fox', { caseSensitive: false })).toBe('fox');
    expect(replaceOccurrences('CAT', 'cat', 'fox', { caseSensitive: true })).toBe('CAT');
  });

  it('同一格内多处命中都替换；替换结果里的模式串不再递归替换', () => {
    expect(replaceOccurrences('a-a-a', 'a', 'b', { caseSensitive: true })).toBe('b-b-b');
    expect(replaceOccurrences('a', 'a', 'aa', { caseSensitive: true })).toBe('aa');
  });
});

describe('planReplace：公式格跳过、空模式串不发事务、一笔事务', () => {
  it('全部替换：跳过公式格并计数，5 个改动合成一笔事务', () => {
    const plan = planReplace(source(), 'cat', 'fox', { caseSensitive: false });
    expect(plan.replaced).toBe(5);
    expect(plan.skippedFormulas).toBe(1);
    expect(plan.transaction).not.toBeNull();
    const ops = plan.transaction?.ops ?? [];
    expect(ops.length).toBeGreaterThan(0);
    expect(ops.every((op) => op.sheet === 'find')).toBe(true);
    expect(ops.some((op) => (op as { op: string }).op === 'formula.set')).toBe(false);
    const touched: [number, number][] = [];
    for (const op of ops) {
      if (op.op === 'cells.set') {
        op.rows.forEach((line, rowOffset) => {
          line.forEach((_, colOffset) => {
            touched.push([op.row + rowOffset, op.col + colOffset]);
          });
        });
      }
    }
    expect(touched).not.toContainEqual([1, 2]);
    expect(touched).toContainEqual([1, 0]);
    expect(touched).toContainEqual([3, 1]);
  });

  it('单次替换只改目标格；目标是公式格时跳过并计数、不发事务', () => {
    const one = planReplace(source(), 'cat', 'fox', { caseSensitive: false }, { row: 1, col: 0 });
    expect(one.replaced).toBe(1);
    expect(one.skippedFormulas).toBe(0);
    const [op] = one.transaction?.ops ?? [];
    expect(op).toMatchObject({ op: 'cells.set', row: 1, col: 0 });

    const formula = planReplace(
      source(),
      'cat',
      'fox',
      { caseSensitive: false },
      { row: 1, col: 2 },
    );
    expect(formula).toEqual({ transaction: null, replaced: 0, skippedFormulas: 1 });
  });

  it('空模式串：全部替换与单次替换都不发事务', () => {
    expect(planReplace(source(), '', 'x', { caseSensitive: false })).toEqual({
      transaction: null,
      replaced: 0,
      skippedFormulas: 0,
    });
    expect(planReplace(source(), '', 'x', { caseSensitive: false }, { row: 1, col: 0 })).toEqual({
      transaction: null,
      replaced: 0,
      skippedFormulas: 0,
    });
  });

  it('替换文本没变化（区分大小写且模式串与替换串一样）不发事务', () => {
    const plan = planReplace(source(), 'cat', 'cat', { caseSensitive: true });
    expect(plan.transaction).toBeNull();
    expect(plan.replaced).toBe(0);
    expect(plan.skippedFormulas).toBe(0);
  });

  it('不区分大小写时，同样的替换串也会把大小写变体改成替换串的写法', () => {
    const plan = planReplace(source(), 'cat', 'cat', { caseSensitive: false });
    expect(plan.replaced).toBe(2);
    expect(plan.skippedFormulas).toBe(1);
  });

  it('值类型由字面量决定（沿用 fromGrid）：文本 → 数字、数字 → 文本都按字面量落', () => {
    const toNumber = planReplace(
      source(),
      '42',
      '100',
      { caseSensitive: false },
      { row: 3, col: 2 },
    );
    const [numberOp] = toNumber.transaction?.ops ?? [];
    if (numberOp?.op !== 'cells.set') throw new Error('应该是一条 cells.set');
    expect(numberOp.rows[0]?.[0]).toEqual({ kind: 'number', literal: '100' });

    const toText = planReplace(source(), '7', 'abc', { caseSensitive: false }, { row: 4, col: 2 });
    const [textOp] = toText.transaction?.ops ?? [];
    if (textOp?.op !== 'cells.set') throw new Error('应该是一条 cells.set');
    expect(textOp.rows[0]?.[0]).toEqual({ kind: 'text', value: 'abc' });

    const toEmpty = planReplace(source(), '42', '', { caseSensitive: false }, { row: 3, col: 2 });
    expect(toEmpty.transaction?.ops).toEqual([
      { op: 'cells.clear', sheet: 'find', row: 3, col: 2, rows: 1, cols: 1 },
    ]);
  });
});
