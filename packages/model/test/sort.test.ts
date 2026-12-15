import { describe, expect, it } from 'vitest';
import {
  compareSortValues,
  isBlankSortValue,
  numberCell,
  sortRowRange,
  textCell,
} from '../src/index.js';

const row = (...values: (string | number)[]) =>
  values.map((value) => (typeof value === 'number' ? numberCell(String(value)) : textCell(value)));

const data = [
  row('id', 'name'),
  row(10, 'beta'),
  row(2, 'Alpha'),
  row(1, 'alpha'),
  row('', ''),
  row('gamma', 'text'),
];

describe('compareSortValues', () => {
  it('两边都能解析为数字时按数值，而不是按字面量', () => {
    expect(compareSortValues('10', '2')).toBeGreaterThan(0);
    expect(compareSortValues('2', '10')).toBeLessThan(0);
    expect(compareSortValues('001', '1')).toBe(0);
    expect(compareSortValues('+3', '3')).toBe(0);
    expect(compareSortValues('.5', '0.5')).toBe(0);
  });

  it('否则按字符串，不区分大小写', () => {
    expect(compareSortValues('Alpha', 'alpha')).toBe(0);
    expect(compareSortValues('alpha', 'Beta')).toBeLessThan(0);
    expect(compareSortValues('b', 'A')).toBeGreaterThan(0);
  });

  it('数字与非数字混合时按字符串', () => {
    expect(compareSortValues('10', 'a')).toBeLessThan(0);
    expect(compareSortValues('a', '10')).toBeGreaterThan(0);
  });
});

describe('sortRowRange', () => {
  it('按列升序：数字按数值、字符串不区分大小写、相等保持原顺序（稳定）', () => {
    const result = sortRowRange(data, 1, 5, 0, 'asc');
    // 1 / 2 / 10 / 文本 "gamma" / 空白（数字字面量的文本也算数字）
    expect(result.order).toEqual([3, 2, 1, 5, 4]);
    expect(result.basis).toBe('mixed');
    expect(result.blankCount).toBe(1);
  });

  it('降序：只反转非空白之间的大小关系，空白仍然排最后', () => {
    const result = sortRowRange(data, 1, 5, 0, 'desc');
    expect(result.order).toEqual([5, 1, 2, 3, 4]);
    expect(result.order[result.order.length - 1]).toBe(4);
  });

  it('全数字列 basis=number；全文本列 basis=text', () => {
    const numeric = sortRowRange([row('h'), row(3), row(1), row(2)], 1, 3, 0, 'asc');
    expect(numeric.basis).toBe('number');
    const text = sortRowRange([row('h'), row('b'), row('a')], 1, 2, 0, 'asc');
    expect(text.basis).toBe('text');
  });

  it('相等值保持原行序（稳定排序）', () => {
    const tied = [row('h'), row('A', 'first'), row('a', 'second'), row('A', 'third')];
    expect(sortRowRange(tied, 1, 3, 0, 'asc').order).toEqual([1, 2, 3]);
    expect(sortRowRange(tied, 1, 3, 0, 'desc').order).toEqual([1, 2, 3]);
  });

  it('空白判定按 trim；空白行整体稳定排在最后', () => {
    expect(isBlankSortValue('')).toBe(true);
    expect(isBlankSortValue('  \t')).toBe(true);
    expect(isBlankSortValue(' 0 ')).toBe(false);
    const blanks = [row('h'), row('   '), row('b'), row(''), row('a')];
    expect(sortRowRange(blanks, 1, 4, 0, 'asc').order).toEqual([4, 2, 1, 3]);
  });

  it('范围外的行不参与', () => {
    const result = sortRowRange(data, 1, 3, 0, 'asc');
    expect(result.order.every((row) => row >= 1 && row < 4)).toBe(true);
  });
});
