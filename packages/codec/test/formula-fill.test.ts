import { describe, expect, it } from 'vitest';
import { rewriteFormulaForFill } from '../src/index.js';

function fill(source: string, rowOffset: number, colOffset: number): string {
  const result = rewriteFormulaForFill(source, { rowOffset, colOffset });
  expect(result.ok, source).toBe(true);
  if (!result.ok) throw new Error(result.message);
  return result.source;
}

describe('公式拖拽填充：按源 → 目标偏移重写引用', () => {
  it('相对引用跟着偏移走，其余文本逐字节保留', () => {
    expect(fill('=A2*2', 1, 0)).toBe('=A3*2');
    expect(fill('=A2*2', 0, 1)).toBe('=B2*2');
    expect(fill('=A2+B2', 2, 3)).toBe('=D4+E4');
  });

  it('绝对引用不动；混合引用只动相对的那一半', () => {
    expect(fill('=$B$1*A2', 1, 0)).toBe('=$B$1*A3');
    expect(fill('=$A$1+A1', 5, 5)).toBe('=$A$1+F6');
    expect(fill('=$A1+A$1', 2, 3)).toBe('=$A3+D$1');
    expect(fill('=a1+b$2', 1, 1)).toBe('=b2+c$2');
  });

  it('区间两端各自按 $ 判断，列名大小写风格保留', () => {
    expect(fill('=SUM(A1:B2)', 1, 1)).toBe('=SUM(B2:C3)');
    expect(fill('=SUM($A$1:B2)', 2, 0)).toBe('=SUM($A$1:B4)');
    expect(fill('=SUM($A1:B$2)', 1, 2)).toBe('=SUM($A2:D$2)');
    expect(fill('=sum(a1:b2)', 1, 0)).toBe('=sum(a2:b3)');
  });

  it('整行 / 整列引用只动对应轴', () => {
    expect(fill('=SUM(2:4)', 1, 5)).toBe('=SUM(3:5)');
    expect(fill('=SUM($2:4)', 1, 0)).toBe('=SUM($2:5)');
    expect(fill('=SUM(A:C)', 3, 1)).toBe('=SUM(B:D)');
    expect(fill('=SUM($A:C)', 0, 2)).toBe('=SUM($A:E)');
    expect(fill('=SUM(A:A)', 0, 2)).toBe('=SUM(C:C)');
  });

  it('跨表引用保持表名前缀（含引号表名），引用按同一规则偏移', () => {
    expect(fill('=Sheet2!A1', 1, 1)).toBe('=Sheet2!B2');
    expect(fill("='My Sheet'!$B$4+A1", 1, 0)).toBe("='My Sheet'!$B$4+A2");
    expect(fill("=SUM('My Sheet'!A1:B2)", 1, 0)).toBe("=SUM('My Sheet'!A2:B3)");
  });

  it('字符串、函数名、数字、布尔、错误值不当作引用', () => {
    expect(fill('=IF(A1>0,"A1",SUM(B1:B2))', 1, 0)).toBe('=IF(A2>0,"A1",SUM(B2:B3))');
    expect(fill('=TRUE+LOG10(2)+#N/A', 1, 1)).toBe('=TRUE+LOG10(2)+#N/A');
  });

  it('偏移为 0 时原样返回', () => {
    expect(rewriteFormulaForFill('=A1*2', { rowOffset: 0, colOffset: 0 })).toEqual({
      ok: true,
      source: '=A1*2',
      changed: false,
    });
  });

  it('认不出的写法保守拒绝（unsupported）', () => {
    for (const source of ['=[Book]Sheet1!A1', '=Rate*A2', '=INDIRECT("A2")', '=Table1[Col]']) {
      const result = rewriteFormulaForFill(source, { rowOffset: 1, colOffset: 0 });
      expect(result.ok, source).toBe(false);
      if (!result.ok) expect(result.code).toBe('unsupported');
    }
  });

  it('偏移后越出 Excel 边界拒绝（out-of-range）', () => {
    const up = rewriteFormulaForFill('=A1', { rowOffset: -1, colOffset: 0 });
    expect(up.ok).toBe(false);
    if (!up.ok) {
      expect(up.code).toBe('out-of-range');
      expect(up.reference).toBe('A1');
    }
    const left = rewriteFormulaForFill('=A1', { rowOffset: 0, colOffset: -1 });
    expect(left.ok).toBe(false);
    if (!left.ok) expect(left.code).toBe('out-of-range');
    // 绝对引用不参与偏移，因此不会越界
    expect(fill('=$A$1', -1, -1)).toBe('=$A$1');
  });
});
