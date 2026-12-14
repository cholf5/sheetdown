import { describe, expect, it } from 'vitest';
import { resolveSheetStyle } from '../src/index.js';

const rules = (...entries: readonly (readonly [string, string])[]) =>
  entries.map(([selector, decl]) => ({ selector, decl }));

describe('resolveSheetStyle：按属性层叠', () => {
  it('矩形 + 整列 + 单格重叠：后写只覆盖它提到的属性', () => {
    const resolved = resolveSheetStyle(
      rules(
        ['A1:C3', 'bold; size: 12; color: #112233'],
        ['B', 'bold: false; color: #445566'],
        ['B2', 'bold; bg: #FFCC00'],
      ),
      { rows: 3, cols: 3 },
    );

    // 矩形给了 bold/size/color；B 列把 bold 取消并改 color；B2 又把 bold 加回来并加 bg。
    expect(resolved.cells['0:0']).toEqual({ bold: true, size: 12, color: '#112233' });
    expect(resolved.cells['1:1']).toEqual({
      bold: true,
      size: 12,
      color: '#445566',
      bg: '#FFCC00',
    });
    expect(resolved.cells['2:1']).toEqual({ bold: null, size: 12, color: '#445566' });
    expect(resolved.cells['0:0']).not.toHaveProperty('italic');
    expect(resolved.cells['0:1']).toEqual({ bold: null, size: 12, color: '#445566' });
  });

  it('取消值是 null（显式取消），不是“没提”（缺省）', () => {
    const resolved = resolveSheetStyle(
      rules(
        [
          'A1',
          'bold; italic; underline; strike; wrap; size: 14; color: #112233; bg: #EEEEEE; align: center; valign: middle',
        ],
        [
          'A1',
          'bold: false; italic: false; underline: false; strike: false; wrap: false; size: auto; color: none; bg: none; align: auto; valign: auto',
        ],
      ),
      { rows: 1, cols: 2 },
    );

    expect(resolved.cells['0:0']).toEqual({
      bold: null,
      italic: null,
      underline: null,
      strike: null,
      wrap: null,
      size: null,
      color: null,
      bg: null,
      align: null,
      valign: null,
    });
    // 没被提到的格子根本不在结果里：与“被取消”是两种状态。
    expect(resolved.cells['0:1']).toBeUndefined();
  });

  it('取消之后还能再设上（按文件顺序，后写覆盖先写）', () => {
    const resolved = resolveSheetStyle(
      rules(['A1', 'bold; bg: #EEEEEE'], ['A1', 'bold: false; bg: none'], ['A1', 'bold']),
      { rows: 1, cols: 1 },
    );
    expect(resolved.cells['0:0']).toEqual({ bold: true, bg: null });
  });

  it('同一格子里多个属性互不牵连：改 color 不动 bold', () => {
    const resolved = resolveSheetStyle(
      rules(['A1', 'bold; color: #111111'], ['A1', 'color: #222222'], ['A1', 'bold: false']),
      { rows: 1, cols: 1 },
    );
    expect(resolved.cells['0:0']).toEqual({ bold: null, color: '#222222' });
  });
});

describe('resolveSheetStyle：三档选择器边界', () => {
  it('列 / 行 / 矩形交错，单元格属性三种选择器都落到格子上', () => {
    const resolved = resolveSheetStyle(
      rules(['A:B', 'bold'], ['2:3', 'italic'], ['A1:B2', 'color: #010203']),
      { rows: 4, cols: 3 },
    );

    expect(resolved.cells['0:0']).toEqual({ bold: true, color: '#010203' });
    expect(resolved.cells['1:0']).toEqual({ bold: true, italic: true, color: '#010203' });
    expect(resolved.cells['2:1']).toEqual({ bold: true, italic: true });
    expect(resolved.cells['0:2']).toBeUndefined();
  });

  it('width 只认列选择器，height 只认行选择器，hidden 只认行列选择器', () => {
    const resolved = resolveSheetStyle(
      rules(
        ['A:C', 'width: 90; height: 30; hidden'],
        ['1:2', 'height: 44; width: 70; hidden'],
        ['A1:C2', 'width: 300; height: 60; hidden'],
      ),
      { rows: 2, cols: 3 },
    );

    expect(resolved.columnStyles).toEqual([
      { width: 90, hidden: true },
      { width: 90, hidden: true },
      { width: 90, hidden: true },
    ]);
    expect(resolved.rowStyles).toEqual([
      { height: 44, hidden: true },
      { height: 44, hidden: true },
    ]);
    // 矩形上的 width / height / hidden 全部被跳过，不生成格子属性。
    expect(resolved.cells).toEqual({});
  });

  it('越界的选择器被裁剪到表范围内，不往数组里塞洞', () => {
    const resolved = resolveSheetStyle(
      rules(['D:F', 'width: 80; bold'], ['5:7', 'height: 50'], ['C4', 'italic']),
      { rows: 2, cols: 2 },
    );
    expect(resolved.columnStyles).toEqual([{}, {}]);
    expect(resolved.rowStyles).toEqual([{}, {}]);
    expect(resolved.cells).toEqual({});
  });

  it('宽高与隐藏的取消值按属性写回 null（默认列宽 / 默认行高 / 不隐藏）', () => {
    const resolved = resolveSheetStyle(
      rules(
        ['A', 'width: 120; hidden'],
        ['A', 'width: auto; hidden: false'],
        ['2', 'height: 50; hidden'],
        ['2', 'height: auto; hidden: false'],
      ),
      { rows: 2, cols: 2 },
    );
    expect(resolved.columnStyles[0]).toEqual({ width: null, hidden: null });
    expect(resolved.rowStyles[1]).toEqual({ height: null, hidden: null });
  });
});

describe('resolveSheetStyle：非法规则与空输入', () => {
  it('空规则、0 行 0 列都不报错', () => {
    expect(resolveSheetStyle([], { rows: 0, cols: 0 })).toEqual({
      rows: 0,
      columns: 0,
      columnStyles: [],
      rowStyles: [],
      cells: {},
    });
    expect(resolveSheetStyle([], { rows: 2, cols: 3 })).toEqual({
      rows: 2,
      columns: 3,
      columnStyles: [{}, {}, {}],
      rowStyles: [{}, {}],
      cells: {},
    });
  });

  it('一条非法规则被跳过，其余规则照常生效（不整表空白）', () => {
    const resolved = resolveSheetStyle(
      rules(
        ['B0', 'bg: #000000'],
        ['A1', 'border; italic; color: not-a-color'],
        ['A1', 'bold'],
        ['C:A', 'size: 20'],
        ['A1', 'size: 16'],
      ),
      { rows: 2, cols: 2 },
    );
    expect(resolved.cells['0:0']).toEqual({ bold: true, italic: true, size: 16 });
    expect(resolved.cells['0:1']).toBeUndefined();
  });

  it('小于 12px 的列宽（style/width-min）被跳过，不把规则画成不可见列', () => {
    const resolved = resolveSheetStyle(rules(['A', 'width: 5'], ['B', 'width: 80']), {
      rows: 1,
      cols: 2,
    });
    expect(resolved.columnStyles[0]).toEqual({});
    expect(resolved.columnStyles[1]).toEqual({ width: 80 });
  });
});
