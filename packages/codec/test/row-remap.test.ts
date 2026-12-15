import { describe, expect, it } from 'vitest';
import {
  remapRowIntervalOnDelete,
  remapRowIntervalOnInsert,
  remapSelectorForRowEdit,
  rewriteFormulaForRowEdit,
  scanFormulaReferences,
} from '../src/index.js';

describe('行区间重映射', () => {
  it('插入：上方不动、下方整体下移、跨过插入点终点增长（Excel）', () => {
    const at = 2;
    const count = 3;
    // 区间 [0,1] 在插入点上方（行 0,1 都不动）
    expect(remapRowIntervalOnInsert({ from: 0, to: 1 }, at, count)).toEqual({ from: 0, to: 1 });
    // 区间 [2,4] 起点正好在插入点 → 整体下移
    expect(remapRowIntervalOnInsert({ from: 2, to: 4 }, at, count)).toEqual({ from: 5, to: 7 });
    // 区间 [1,3] 跨过插入点 → 终点增长
    expect(remapRowIntervalOnInsert({ from: 1, to: 3 }, at, count)).toEqual({ from: 1, to: 6 });
    // 单点行 2 正好在插入点 → 下移
    expect(remapRowIntervalOnInsert({ from: 2, to: 2 }, at, count)).toEqual({ from: 5, to: 5 });
  });

  it('删除：上方不动、下方上移、完全被删丢掉、部分重叠收缩', () => {
    const at = 2;
    const count = 3; // 删 [2,5)
    expect(remapRowIntervalOnDelete({ from: 0, to: 1 }, at, count)).toEqual({ from: 0, to: 1 });
    expect(remapRowIntervalOnDelete({ from: 5, to: 7 }, at, count)).toEqual({ from: 2, to: 4 });
    expect(remapRowIntervalOnDelete({ from: 2, to: 4 }, at, count)).toBeNull();
    expect(remapRowIntervalOnDelete({ from: 3, to: 3 }, at, count)).toBeNull();
    // 左侧重叠：右端落在被删区间里
    expect(remapRowIntervalOnDelete({ from: 0, to: 3 }, at, count)).toEqual({ from: 0, to: 1 });
    // 右侧重叠：起点落在被删区间里
    expect(remapRowIntervalOnDelete({ from: 3, to: 8 }, at, count)).toEqual({ from: 2, to: 5 });
    // 包住整段删除：整体缩短 count
    expect(remapRowIntervalOnDelete({ from: 1, to: 6 }, at, count)).toEqual({ from: 1, to: 3 });
  });
});

describe('样式选择器重映射', () => {
  it('纯列选择器一个字都不动', () => {
    const edit = { kind: 'insert' as const, at: 1, count: 2 };
    expect(remapSelectorForRowEdit('B:B', edit)).toEqual({ ok: true, selector: 'B:B' });
    expect(remapSelectorForRowEdit('A:C', edit)).toEqual({ ok: true, selector: 'A:C' });
    expect(remapSelectorForRowEdit('B:D', { kind: 'delete', at: 0, count: 99 })).toEqual({
      ok: true,
      selector: 'B:D',
    });
  });

  it('纯行选择器与矩形按行坐标重映射；行高 / 隐藏同一个入口', () => {
    expect(remapSelectorForRowEdit('2:4', { kind: 'insert', at: 1, count: 2 })).toEqual({
      ok: true,
      selector: '4:6',
    });
    expect(remapSelectorForRowEdit('1:3', { kind: 'insert', at: 1, count: 2 })).toEqual({
      ok: true,
      selector: '1:5',
    });
    expect(remapSelectorForRowEdit('B2', { kind: 'insert', at: 1, count: 2 })).toEqual({
      ok: true,
      selector: 'B4',
    });
    expect(remapSelectorForRowEdit('B2:C3', { kind: 'delete', at: 1, count: 1 })).toEqual({
      ok: true,
      selector: 'B2:C2',
    });
    expect(remapSelectorForRowEdit('2:2', { kind: 'delete', at: 1, count: 1 })).toEqual({
      ok: true,
      selector: null,
    });
    expect(remapSelectorForRowEdit('A2:B3', { kind: 'delete', at: 1, count: 2 })).toEqual({
      ok: true,
      selector: null,
    });
  });
});

describe('公式 A1 引用重写', () => {
  it('扫描：函数、字符串、数字、跨表、区间、整行整列、绝对引用都认得', () => {
    const scan = scanFormulaReferences(
      '=SUM($A$1:B2)+LOG10(2)+Sheet2!A3+\'My Sheet\'!$B$4+A:C+$2:$3&"A1"',
    );
    expect(scan.problems).toEqual([]);
    expect(scan.references.map((reference) => reference.text)).toEqual([
      '$A$1:B2',
      'Sheet2!A3',
      "'My Sheet'!$B$4",
      'A:C',
      '$2:$3',
    ]);
  });

  it('插入：下方引用下移、区间按 Excel 展开、公式其余文本逐字节保留', () => {
    const result = rewriteFormulaForRowEdit('=SUM($A$1:A3)+A2*2+Sheet2!A2', {
      formulaSheet: 'calc',
      targetSheet: 'calc',
      edit: { kind: 'insert', at: 1, count: 2 },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // A1:A3 跨过插入点 → A1:A5；A2 → A4；Sheet2!A2 指向别表，不动
    expect(result.source).toBe('=SUM($A$1:A5)+A4*2+Sheet2!A2');
  });

  it('跨表引用：引用目标表的跨表前缀跟着重映射，指向别表的不动', () => {
    const result = rewriteFormulaForRowEdit('=calc!A2+other!A2', {
      formulaSheet: 'summary',
      targetSheet: 'calc',
      edit: { kind: 'insert', at: 1, count: 2 },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.source).toBe('=calc!A4+other!A2');
  });

  it('删除：引用被删行拒绝并给出引用原文；下方引用上移', () => {
    const rejected = rewriteFormulaForRowEdit('=A2*2', {
      formulaSheet: 'calc',
      targetSheet: 'calc',
      edit: { kind: 'delete', at: 1, count: 1 },
    });
    expect(rejected.ok).toBe(false);
    if (rejected.ok) return;
    expect(rejected.code).toBe('deleted-reference');
    expect(rejected.message).toContain('A2');

    const shifted = rewriteFormulaForRowEdit('=A3*2', {
      formulaSheet: 'calc',
      targetSheet: 'calc',
      edit: { kind: 'delete', at: 1, count: 1 },
    });
    expect(shifted.ok).toBe(true);
    if (!shifted.ok) return;
    expect(shifted.source).toBe('=A2*2');

    // 整列引用不受行删除影响
    const wholeCol = rewriteFormulaForRowEdit('=SUM(A:A)', {
      formulaSheet: 'calc',
      targetSheet: 'calc',
      edit: { kind: 'delete', at: 0, count: 5 },
    });
    expect(wholeCol.ok).toBe(true);
  });

  it('认不出的写法保守拒绝：外部工作簿、命名区域、INDIRECT', () => {
    for (const source of ['=[Book]Sheet1!A1', '=Rate*A2', '=INDIRECT("A2")', '=Table1[Col]']) {
      const result = rewriteFormulaForRowEdit(source, {
        formulaSheet: 'calc',
        targetSheet: 'calc',
        edit: { kind: 'insert', at: 0, count: 1 },
      });
      expect(result.ok, source).toBe(false);
      if (!result.ok) expect(result.code).toBe('unsupported');
    }
  });
});
