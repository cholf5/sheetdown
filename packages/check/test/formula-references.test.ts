import type { FormulaCell } from '@sheetdown/model';
import { describe, expect, it } from 'vitest';
import { checkFormulaReferences, type FormulaReferenceSheet } from '../src/index.js';

function cell(row: number, col: number, source: string): FormulaCell {
  return { coordinate: { row, col }, source };
}

function sheet(dir: string, formulas: readonly FormulaCell[]): FormulaReferenceSheet {
  return { dir, formulas };
}

const codes = (issues: ReturnType<typeof checkFormulaReferences>): string[] =>
  issues.map((issue) => issue.code);

describe('formula/ref-sheet-missing：引用不存在的表', () => {
  it('点名公式、来源格与缺失表；目标格机器可读', () => {
    const issues = checkFormulaReferences([sheet('calc', [cell(2, 2, '=Sheet9!A1')])]);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      level: 'warn',
      code: 'formula/ref-sheet-missing',
      sourceSheet: 'calc',
      targetSheet: 'Sheet9',
      targetRow: 1,
      targetCol: 1,
    });
    expect(issues[0]?.message).toContain('calc!B2');
    expect(issues[0]?.message).toContain('=Sheet9!A1');
    expect(issues[0]?.message).toContain('Sheet9');
  });

  it('带引号 / 带 $ / 区间 / 整行整列都归一后仍不存在就报', () => {
    const missing = checkFormulaReferences([
      sheet('calc', [
        cell(2, 2, "='Nope Sheet'!$A$1"),
        cell(3, 2, '=Missing!A1:B2'),
        cell(4, 2, '=Missing!A:C'),
        cell(5, 2, '=Missing!2:4'),
      ]),
    ]);
    expect(codes(missing)).toEqual([
      'formula/ref-sheet-missing',
      'formula/ref-sheet-missing',
      'formula/ref-sheet-missing',
      'formula/ref-sheet-missing',
    ]);
    expect(missing[0]).toMatchObject({ targetSheet: 'Nope Sheet', targetRow: 1, targetCol: 1 });
    expect(missing[1]).toMatchObject({ targetSheet: 'Missing', targetRow: 1, targetCol: 1 });
    expect(missing[2]).toMatchObject({ targetSheet: 'Missing', targetRow: 1, targetCol: 1 });
    expect(missing[3]).toMatchObject({ targetSheet: 'Missing', targetRow: 2, targetCol: 1 });
    expect(missing[0]?.message).toContain('$A$1');
  });

  it('表名大小写 / 带引号 / 带空格归一后存在：不报', () => {
    const issues = checkFormulaReferences([
      sheet('calc', [
        cell(1, 1, '=items!A2'),
        cell(2, 1, '=ITEMS!$A$1'),
        cell(3, 1, "='My Sheet'!A1"),
        cell(4, 1, "='MY SHEET'!$B$2:C3"),
        cell(5, 1, "='O''Brien'!A1"),
      ]),
      sheet('items', []),
      sheet('My Sheet', []),
      sheet("O'Brien", []),
    ]);
    expect(issues).toEqual([]);
  });
});

describe('formula/ref-self：直接引用自己所在的格', () => {
  it('A1 = A1、$A$1、区间包含自己、带引号的本表引用、整行整列都算', () => {
    const sources = [
      '=A1',
      '=$A$1',
      '=SUM(A1:B2)',
      "='calc'!A1",
      '=SUM(A:A)',
      '=SUM(1:1)',
      '=A1+A1',
    ];
    for (const source of sources) {
      const issues = checkFormulaReferences([sheet('calc', [cell(1, 1, source)])]);
      expect(codes(issues), source).toEqual(['formula/ref-self']);
      expect(issues[0]).toMatchObject({
        level: 'warn',
        sourceSheet: 'calc',
        targetSheet: 'calc',
        targetRow: 1,
        targetCol: 1,
      });
    }
  });

  it('引用同表别的格、或别的表同坐标，不是自引用', () => {
    const issues = checkFormulaReferences([
      sheet('calc', [cell(1, 1, '=B2+other!A1')]),
      sheet('other', []),
    ]);
    expect(issues).toEqual([]);
  });

  it('跨表自引用（显式写自己表名）也能认出来', () => {
    const issues = checkFormulaReferences([sheet('calc', [cell(3, 4, '=CALC!$D$3')])]);
    expect(codes(issues)).toEqual(['formula/ref-self']);
    expect(issues[0]).toMatchObject({ targetSheet: 'calc', targetRow: 3, targetCol: 4 });
  });
});

describe('formula/ref-cycle：循环引用', () => {
  it('两格环 A1 → B1 → A1，说清环上的格与环本身', () => {
    const issues = checkFormulaReferences([sheet('calc', [cell(1, 1, '=B1'), cell(1, 2, '=A1')])]);
    expect(codes(issues)).toEqual(['formula/ref-cycle']);
    expect(issues[0]).toMatchObject({
      level: 'warn',
      sourceSheet: 'calc',
      targetSheet: 'calc',
      targetRow: 1,
      targetCol: 2,
    });
    expect(issues[0]?.message).toContain('calc!A1 → calc!B1 → calc!A1');
  });

  it('三格环 A1 → B1 → A2 → A1（含 $ / 区间也能成环）', () => {
    const issues = checkFormulaReferences([
      sheet('calc', [cell(1, 1, '=SUM($B$1:B1)'), cell(1, 2, '=A2'), cell(2, 1, '=A1')]),
    ]);
    expect(codes(issues)).toEqual(['formula/ref-cycle']);
    expect(issues[0]?.message).toContain('calc!A1 → calc!B1 → calc!A2 → calc!A1');
  });

  it('跨表环：锚点公式引用另一张表的格，跳转目标是被引用的表与格', () => {
    const issues = checkFormulaReferences([
      sheet('calc', [cell(1, 1, '=items!$B$2')]),
      sheet('items', [cell(2, 2, "='calc'!A1")]),
    ]);
    expect(codes(issues)).toEqual(['formula/ref-cycle']);
    expect(issues[0]).toMatchObject({
      sourceSheet: 'calc',
      targetSheet: 'items',
      targetRow: 2,
      targetCol: 2,
    });
    expect(issues[0]?.message).toContain('calc!A1 → items!B2 → calc!A1');
  });

  it('指向非公式格 / 空格子不构成环，也不报引用问题', () => {
    const issues = checkFormulaReferences([sheet('calc', [cell(1, 1, '=B1'), cell(2, 1, '=A1')])]);
    expect(issues).toEqual([]);
  });
});

describe('formula/ref-unparsed：扫描器不认识的写法点名没验', () => {
  it('命名区域 / INDIRECT / 外部工作簿都落到 ref-unparsed 并点名那段', () => {
    const cases: readonly (readonly [string, string])[] = [
      ['=Rate*A2', 'Rate'],
      ['=INDIRECT("A2")', 'INDIRECT'],
      ['=[Book]Sheet1!A1', 'Book'],
      ["='Unclosed!A1", 'Unclosed'],
    ];
    for (const [source, needle] of cases) {
      const issues = checkFormulaReferences([sheet('calc', [cell(2, 2, source)])]);
      expect(codes(issues), source).toEqual(['formula/ref-unparsed']);
      expect(issues[0]).toMatchObject({
        level: 'warn',
        sourceSheet: 'calc',
        targetSheet: 'calc',
        targetRow: 2,
        targetCol: 2,
      });
      expect(issues[0]?.message, source).toContain(needle);
      expect(issues[0]?.message, source).toContain(source);
    }
  });

  it('同一条公式里认识的引用也不拿来猜别的错：只报 ref-unparsed', () => {
    // 扫描器会把 A1 读成引用，但公式里混了认不出的表前缀写法；不猜自引用。
    const issues = checkFormulaReferences([sheet('calc', [cell(1, 1, '=Sheet-1!A1')])]);
    expect(codes(issues)).toEqual(['formula/ref-unparsed']);
  });
});

describe('宁缺勿滥：合法表上的空范围 / 普通引用不报', () => {
  it('引用合法表里的空格子 / 区间 / 整行整列都不报', () => {
    const issues = checkFormulaReferences([
      sheet('calc', [
        cell(1, 1, '=SUM(B2:C3)'),
        cell(2, 1, '=SUM($B$2:B3)'),
        cell(3, 1, "='My Sheet'!Z99"),
        cell(1, 5, '=SUM(2:4)'),
        cell(1, 6, '=SUM(B:C)'),
      ]),
      sheet('My Sheet', []),
    ]);
    expect(issues).toEqual([]);
  });

  it('常量 / 函数 / 字符串 / 布尔 / 错误值不是引用', () => {
    const issues = checkFormulaReferences([
      sheet('calc', [
        cell(1, 1, '=1+1'),
        cell(2, 1, '=IF(TRUE,"A1",#N/A)'),
        cell(3, 1, '=LOG10(2)'),
      ]),
    ]);
    expect(issues).toEqual([]);
  });
});
