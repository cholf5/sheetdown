import { describe, expect, it } from 'vitest';
import { colIndex, colName, parseSelector, selectorKind } from '../src/index.js';

const codes = (issue: { code: string } | null): string | null => issue?.code ?? null;

describe('列名与列号', () => {
  it('基本换算', () => {
    expect(colIndex('A')).toBe(1);
    expect(colIndex('Z')).toBe(26);
    expect(colIndex('AA')).toBe(27);
    expect(colIndex('XFD')).toBe(16384);
    expect(colName(1)).toBe('A');
    expect(colName(26)).toBe('Z');
    expect(colName(27)).toBe('AA');
    expect(colName(16384)).toBe('XFD');
  });

  it('非法输入不猜', () => {
    expect(colIndex('a')).toBeNull();
    expect(colIndex('A1')).toBeNull();
    expect(colIndex('')).toBeNull();
    expect(colName(0)).toBe('');
    expect(colName(16385)).toBe('');
  });
});

describe('选择器写法', () => {
  it('单列字母等价于 A:A（存量写法，必须宽容读）', () => {
    expect(parseSelector('A').selector).toEqual({ kind: 'col', from: 1, to: 1 });
    expect(parseSelector('B').selector).toEqual({ kind: 'col', from: 2, to: 2 });
  });

  it('列区间、行区间、单行', () => {
    expect(parseSelector('A:C').selector).toEqual({ kind: 'col', from: 1, to: 3 });
    expect(parseSelector('2:4').selector).toEqual({ kind: 'row', from: 2, to: 4 });
    expect(parseSelector('34').selector).toEqual({ kind: 'row', from: 34, to: 34 });
  });

  it('单格与矩形', () => {
    expect(parseSelector('B3').selector).toEqual({
      kind: 'rect',
      from: { row: 3, col: 2 },
      to: { row: 3, col: 2 },
      single: true,
    });
    expect(parseSelector('A1:D2').selector).toEqual({
      kind: 'rect',
      from: { row: 1, col: 1 },
      to: { row: 2, col: 4 },
      single: false,
    });
  });

  it('selectorKind 看解析结果', () => {
    const col = parseSelector('A:C').selector;
    const row = parseSelector('2:4').selector;
    const rect = parseSelector('B3').selector;
    expect(col === null ? null : selectorKind(col)).toBe('col');
    expect(row === null ? null : selectorKind(row)).toBe('row');
    expect(rect === null ? null : selectorKind(rect)).toBe('rect');
  });
});

describe('选择器错误：三种不混报', () => {
  it('无法解析：形状认不出、行号 < 1、小写字母', () => {
    for (const text of ['a1', 'A0', 'A1:A0', '0:2', 'A B', '', 'A1:', ':B2']) {
      const { selector, issue } = parseSelector(text);
      expect(selector).toBeNull();
      expect(codes(issue)).toBe('style/selector-kind');
      expect(issue?.message).toContain('无法解析');
    }
  });

  it('区间颠倒：两个轴都要判（D2:A2 只倒了列也算）', () => {
    for (const text of ['C:A', '4:2', 'D2:A1', 'D2:A2', 'A2:A1']) {
      const { selector, issue } = parseSelector(text);
      expect(selector).toBeNull();
      expect(codes(issue)).toBe('style/selector-kind');
      expect(issue?.message).toContain('颠倒');
    }
  });

  it('超出 Excel 上限：是非法，不是裁剪', () => {
    for (const text of ['A:ZZZZ', '2:1000000000', 'XFE', 'A1048577']) {
      const { selector, issue } = parseSelector(text);
      expect(selector).toBeNull();
      expect(codes(issue)).toBe('style/selector-kind');
      expect(issue?.message).toContain('超出');
    }
  });

  it('恰好在上限上的写法是合法的', () => {
    expect(parseSelector('XFD').selector).toEqual({ kind: 'col', from: 16384, to: 16384 });
    expect(parseSelector('1048576').selector).toEqual({
      kind: 'row',
      from: 1048576,
      to: 1048576,
    });
    expect(parseSelector('A1048576').selector).toMatchObject({ kind: 'rect' });
  });
});
