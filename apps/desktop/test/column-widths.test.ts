import { describe, expect, it } from 'vitest';
import { columnWidthsOf } from '../src/main/session';

const rules = (...decls: readonly (readonly [string, string])[]) =>
  decls.map(([selector, decl]) => ({ selector, decl }));

describe('columnWidthsOf', () => {
  it('整列规则落到每一列，后写覆盖先写', () => {
    const widths = columnWidthsOf(
      rules(['A', 'width: 120'], ['A:C', 'width: 64'], ['B', 'width: 200']),
      3,
    );
    expect(widths).toEqual([64, 200, 64]);
  });

  it('`width: auto` 是取消值，盖回默认列宽', () => {
    expect(columnWidthsOf(rules(['A', 'width: 120'], ['A', 'width: auto']), 2)).toEqual([
      null,
      null,
    ]);
  });

  it('非列选择器、非 width 的属性都不影响列宽', () => {
    const widths = columnWidthsOf(
      rules(
        ['B2', 'width: 300'],
        ['A', 'bold; size: 12'],
        ['2:4', 'height: 30'],
        ['A', 'width: 80'],
      ),
      2,
    );
    expect(widths).toEqual([80, null]);
  });

  it('规则越界的列号被裁掉，不往数组里塞洞', () => {
    expect(columnWidthsOf(rules(['XFD', 'width: 50']), 3)).toEqual([null, null, null]);
  });

  it('读不出来的选择器 / decl 直接跳过（诊断另有其人）', () => {
    expect(columnWidthsOf(rules(['', 'width: 10'], ['A', 'width:']), 1)).toEqual([null]);
  });
});
