import type { DataIssue } from '@sheetdown/model';
import { describe, expect, it } from 'vitest';
import { checkStyle, parseStyleCss } from '../src/index.js';

const check = (source: string, rows: number, cols: number): DataIssue[] =>
  checkStyle(parseStyleCss(source), { rows, cols });

const codes = (source: string, rows: number, cols: number): string[] =>
  check(source, rows, cols).map((issue) => issue.code);

describe('属性 × 选择器类别', () => {
  it('width 只能用在列选择器上', () => {
    expect(codes('A { width: 100 }', 10, 5)).toEqual([]);
    expect(codes('A:C { width: 100 }', 10, 5)).toEqual([]);
    expect(codes('2:3 { width: 100 }', 10, 5)).toEqual(['style/attr-not-allowed']);
    expect(codes('B2 { width: 100 }', 10, 5)).toEqual(['style/attr-not-allowed']);
  });

  it('height 只能用在行选择器上', () => {
    expect(codes('2:3 { height: 30 }', 10, 5)).toEqual([]);
    expect(codes('A { height: 30 }', 10, 5)).toEqual(['style/attr-not-allowed']);
    expect(codes('B2 { height: 30 }', 10, 5)).toEqual(['style/attr-not-allowed']);
  });

  it('hidden 只能用在行 / 列选择器上', () => {
    expect(codes('A { hidden }', 10, 5)).toEqual([]);
    expect(codes('2:3 { hidden: false }', 10, 5)).toEqual([]);
    expect(codes('B2 { hidden }', 10, 5)).toEqual(['style/attr-not-allowed']);
    expect(codes('A1:C3 { hidden }', 10, 5)).toEqual(['style/attr-not-allowed']);
  });

  it('取消值也算"用了该属性"：width: auto 写在行上照样错', () => {
    expect(codes('2:3 { width: auto }', 10, 5)).toEqual(['style/attr-not-allowed']);
    expect(codes('B2 { height: auto }', 10, 5)).toEqual(['style/attr-not-allowed']);
  });
});

describe('列宽下限', () => {
  it('12 合法，11 与更小报 style/width-min', () => {
    expect(codes('A { width: 12 }', 10, 5)).toEqual([]);
    expect(codes('A { width: 11 }', 10, 5)).toEqual(['style/width-min']);
    expect(codes('A { width: 1 }', 10, 5)).toEqual(['style/width-min']);
  });

  it('auto 取消不受下限影响', () => {
    expect(codes('A { width: auto }', 10, 5)).toEqual([]);
  });

  it('类别错误先命中：行上的 width 只报 not-allowed，不叠加 width-min', () => {
    expect(codes('2:3 { width: 5 }', 10, 5)).toEqual(['style/attr-not-allowed']);
  });
});

describe('空表', () => {
  it('0 行或 0 列都报 style/empty-sheet（warn）', () => {
    expect(codes('A { bold }', 0, 0)).toEqual(['style/empty-sheet']);
    expect(codes('A { bold }', 5, 0)).toEqual(['style/empty-sheet']);
    expect(check('A { bold }', 0, 0)[0]?.level).toBe('warn');
  });

  it('空表上的选择器错误照报（顺序：先属性/选择器，后空表）', () => {
    expect(codes('A1 { width: 100 }', 0, 0)).toEqual([
      'style/attr-not-allowed',
      'style/empty-sheet',
    ]);
  });

  it('空表不再叠越界提示', () => {
    expect(codes('Z9 { bold }', 0, 0)).toEqual(['style/empty-sheet']);
  });
});

describe('越界', () => {
  it('行 / 列 / 矩形分别判，warn', () => {
    expect(codes('E { bold }', 10, 4)).toEqual(['style/selector-out-of-range']);
    expect(codes('11 { bold }', 10, 4)).toEqual(['style/selector-out-of-range']);
    expect(codes('B2:E3 { bold }', 10, 4)).toEqual(['style/selector-out-of-range']);
    expect(check('E { bold }', 10, 4)[0]?.level).toBe('warn');
  });

  it('边界内的不报', () => {
    expect(codes('D { bold }', 10, 4)).toEqual([]);
    expect(codes('10 { bold }', 10, 4)).toEqual([]);
    expect(codes('A1:D10 { bold }', 10, 4)).toEqual([]);
  });

  it('选择器本身解析不了时只由解析层报，这里不重复', () => {
    expect(codes('ZZZZ { bold }', 10, 4)).toEqual([]);
    expect(codes('C:A { bold }', 10, 4)).toEqual([]);
  });
});

describe('解析错误不重复报', () => {
  it('非法 decl 由解析层报，检查层跳过', () => {
    expect(codes('A { border }', 10, 5)).toEqual([]);
  });
});
