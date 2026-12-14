import type { DataIssue, FormulaCell } from '@sheetdown/model';
import { describe, expect, it } from 'vitest';
import {
  canonicalizeFormula,
  checkFormulas,
  parseFormulaTsv,
  serializeFormulaTsv,
} from '../src/index.js';

const codes = (issues: readonly DataIssue[]): string[] => issues.map((issue) => issue.code);
const parse = (source: string) => parseFormulaTsv(source);

describe('解析', () => {
  it('一行一个公式格，正好两列', () => {
    const { formulas, issues } = parse('A1\t=SUM(B1:B2)\n');
    expect(formulas).toEqual([{ coordinate: { row: 1, col: 1 }, source: '=SUM(B1:B2)' }]);
    // 只要有公式就发一条 not-verified，且只发一条
    expect(codes(issues)).toEqual(['formula/not-verified']);
  });

  it('公式原文逐字保留：空格、大小写、函数名都不动', () => {
    const { formulas } = parse('A1\t= sum( B1 )\nB2\t=session_var("k")>=1\n');
    expect(formulas.map((formula) => formula.source)).toEqual([
      '= sum( B1 )',
      '=session_var("k")>=1',
    ]);
  });

  it('空行跳过；接受 CRLF', () => {
    const { formulas } = parse('A1\t=1\r\n\r\nB2\t=2\r\n');
    expect(formulas.map((formula) => formula.source)).toEqual(['=1', '=2']);
  });

  it('not-verified 只有一个：三条公式也只发一条', () => {
    const { issues } = parse('A1\t=1\nA2\t=2\nA3\t=3\n');
    expect(codes(issues)).toEqual(['formula/not-verified']);
  });
});

describe('转义', () => {
  it('公式里的制表符、换行、尾随空格走 02 的规则', () => {
    // 公式总是以 = 开头，所以 "=" 后面的空格是内部空格，不该转义；只有尾随空格写 \\s
    const source = 'A1\t=a\\tb\nA2\t=第一行\\n第二行\nA3\t=x\\s\n';
    const { formulas } = parse(source);
    expect(formulas.map((formula) => formula.source)).toEqual(['=a\tb', '=第一行\n第二行', '=x ']);
    // 规范输入写回后字节不变
    expect(serializeFormulaTsv(formulas)).toBe(source);
  });

  it('非规范写法规范化后语义不变（\\sx 变成 x 前面的普通空格）', () => {
    const { formulas } = parse('A1\t=\\sx\n');
    expect(formulas[0]?.source).toBe('= x');
    expect(serializeFormulaTsv(formulas)).toBe('A1\t= x\n');
    expect(parse(serializeFormulaTsv(formulas)).formulas[0]?.source).toBe('= x');
  });

  it('非法转义报 tsv 的码', () => {
    expect(codes(parse('A1\t=a\\qb\n').issues)).toContain('tsv/unknown-escape');
  });
});

describe('文件级', () => {
  it('空文件（存在但没内容）→ formula/empty-file，且没有 not-verified', () => {
    expect(codes(parse('').issues)).toEqual(['formula/empty-file']);
    expect(codes(parse('  \n\t\n').issues)).toEqual(['formula/empty-file']);
  });

  it('BOM 剥离并报 file/bom', () => {
    const { formulas, issues } = parse('\uFEFFA1\t=1\n');
    expect(formulas).toHaveLength(1);
    expect(codes(issues)).toEqual(['file/bom', 'formula/not-verified']);
  });
});

describe('错误码', () => {
  it('formula/bad-row：不是正好两列', () => {
    expect(codes(parse('A1\n').issues)).toContain('formula/bad-row');
    expect(codes(parse('A1\t=1\t2\n').issues)).toContain('formula/bad-row');
  });

  it('formula/bad-coord：坐标语法非法', () => {
    for (const coordinate of ['a1', '1A', 'A0', 'A', '5110836', 'ZZZZ1', 'A1048577', ' A1']) {
      expect(codes(parse(`${coordinate}\t=1\n`).issues)).toContain('formula/bad-coord');
    }
  });

  it('formula/missing-equals：不以 = 开头', () => {
    expect(codes(parse('A1\t1+1\n').issues)).toContain('formula/missing-equals');
    expect(codes(parse('A1\t\n').issues)).toContain('formula/missing-equals');
    expect(codes(parse('A1\t =1\n').issues)).toContain('formula/missing-equals');
  });

  it('formula/duplicate-coord：坐标重复（含 A01 与 A1 等价）', () => {
    expect(codes(parse('A1\t=1\nA1\t=2\n').issues)).toContain('formula/duplicate-coord');
    expect(codes(parse('A01\t=1\nA1\t=2\n').issues)).toContain('formula/duplicate-coord');
  });

  it('重复坐标：读入两条都留下，但不给可保存文本（error 只拦写回）', () => {
    const source = 'A1\t=1\nA1\t=2\n';
    const { formulas, issues } = parse(source);
    expect(formulas).toHaveLength(2);
    expect(codes(issues)).toEqual(['formula/duplicate-coord', 'formula/not-verified']);
    expect(canonicalizeFormula(source)).toBeNull();
  });

  it('坐标本身解析不了的行走不到 formulas 里（无法表示成 FormulaCell）', () => {
    const { formulas } = parse('A1\t=1\nbad\t=2\n');
    expect(formulas).toHaveLength(1);
  });

  it('A01 是宽容写法：归一成 A1，写回也写 A1', () => {
    const { formulas, issues } = parse('A01\t=1\n');
    expect(issues.map((issue) => issue.code)).toEqual(['formula/not-verified']);
    expect(formulas[0]?.coordinate).toEqual({ row: 1, col: 1 });
    expect(canonicalizeFormula('A01\t=1\n')).toBe('A1\t=1\n');
  });
});

describe('canonicalizeFormula（写回闸门）', () => {
  it('干净输入给出规范文本', () => {
    expect(canonicalizeFormula('B1\t=2\nA1\t=1\n')).toBe('A1\t=1\nB1\t=2\n');
  });

  it('有 error 就返回 null：重复坐标 / 非法转义 / 缺 = / 非两列', () => {
    expect(canonicalizeFormula('A1\t=1\nA1\t=2\n')).toBeNull();
    expect(canonicalizeFormula('A1\t=a\\qb\n')).toBeNull();
    expect(canonicalizeFormula('A1\t1+1\n')).toBeNull();
    expect(canonicalizeFormula('A1\t=1\t2\n')).toBeNull();
  });

  it('空文件不是 error：给空字符串（删文件是调用方的事）', () => {
    expect(canonicalizeFormula('')).toBe('');
  });
});

describe('写出', () => {
  const formula = (row: number, col: number, source: string): FormulaCell => ({
    coordinate: { row, col },
    source,
  });

  it('按行升序、同一行内按列升序', () => {
    const written = serializeFormulaTsv([
      formula(3, 1, '=c'),
      formula(1, 2, '=b'),
      formula(1, 1, '=a'),
    ]);
    expect(written).toBe('A1\t=a\nB1\t=b\nA3\t=c\n');
  });

  it('同内容必出同文本（乱序输入 → 相同输出）', () => {
    const a = serializeFormulaTsv([formula(2, 1, '=x'), formula(1, 1, '=y')]);
    const b = serializeFormulaTsv([formula(1, 1, '=y'), formula(2, 1, '=x')]);
    expect(a).toBe(b);
  });

  it('一条都不剩 → 空字符串（删文件是调用方的事）', () => {
    expect(serializeFormulaTsv([])).toBe('');
  });

  it('parse → serialize → parse 语义相同', () => {
    const source = 'B2\t=\\sx\\s\nA1\t=SUM(B1:B2)\n';
    const once = serializeFormulaTsv(parse(source).formulas);
    const twice = serializeFormulaTsv(parse(once).formulas);
    expect(twice).toBe(once);
  });
});

describe('越界检查', () => {
  it('超出 sheet 范围是 warn（已裁剪），界内不报', () => {
    const { formulas } = parse('A1\t=1\nA3\t=2\nC1\t=3\n');
    const parsed = { formulas, issues: [] };
    const issues = checkFormulas(parsed, { rows: 2, cols: 2 });
    expect(codes(issues)).toEqual(['formula/out-of-range', 'formula/out-of-range']);
    expect(issues[0]?.level).toBe('warn');
  });

  it('边界上的坐标不算越界', () => {
    const parsed = { formulas: [{ coordinate: { row: 2, col: 2 }, source: '=1' }], issues: [] };
    expect(checkFormulas(parsed, { rows: 2, cols: 2 })).toEqual([]);
  });
});

describe('物理行条目（保存路径按行增删换）', () => {
  it('空行不产生条目；坏行在 lines 里是 null，但仍占一个物理行号', () => {
    const { lines } = parse('A1\t=1\n\nB2\t=2\nB3\tnope\n');
    expect(lines).toEqual([
      { line: 0, formula: { coordinate: { row: 1, col: 1 }, source: '=1' } },
      { line: 2, formula: { coordinate: { row: 2, col: 2 }, source: '=2' } },
      { line: 3, formula: null },
    ]);
  });

  it('CRLF 与 BOM 下物理行号不变（行号只按 \\n 数）', () => {
    const { lines } = parse('\uFEFFA1\t=1\r\nB2\t=2\r\n');
    expect(lines.map((entry) => entry.line)).toEqual([0, 1]);
  });

  it('A01 归一成 A1（重复判定与写出都按归一后的坐标）', () => {
    const { lines, formulas } = parse('A01\t=1\n');
    expect(formulas[0]?.coordinate).toEqual({ row: 1, col: 1 });
    expect(lines[0]?.formula?.coordinate).toEqual({ row: 1, col: 1 });
  });
});
