import { describe, expect, it } from 'vitest';
import { isTabCloseScope, planTabClose } from '../../desktop/src/shared/tab-close';

const TABS = [
  { id: 'a', dirty: false },
  { id: 'b', dirty: true },
  { id: 'c', dirty: false },
  { id: 'd', dirty: true },
] as const;

describe('标签批量关闭选择', () => {
  it('关闭其他：排除目标标签，脏的跳过并保留', () => {
    expect(planTabClose(TABS, 'a', 'others')).toEqual({
      close: ['c'],
      skippedDirty: ['b', 'd'],
      confirmDirty: [],
    });
    // 目标自己是脏的也不会被关闭。
    const plan = planTabClose(TABS, 'b', 'others');
    expect(plan.close).toEqual(['a', 'c']);
    expect(plan.skippedDirty).toEqual(['d']);
    expect(plan.confirmDirty).toEqual([]);
  });

  it('关闭右侧：只选目标右侧，脏的跳过', () => {
    expect(planTabClose(TABS, 'a', 'right')).toEqual({
      close: ['c'],
      skippedDirty: ['b', 'd'],
      confirmDirty: [],
    });
    expect(planTabClose(TABS, 'b', 'right')).toEqual({
      close: ['c'],
      skippedDirty: ['d'],
      confirmDirty: [],
    });
    expect(planTabClose(TABS, 'c', 'right')).toEqual({
      close: [],
      skippedDirty: ['d'],
      confirmDirty: [],
    });
    expect(planTabClose(TABS, 'd', 'right')).toEqual({
      close: [],
      skippedDirty: [],
      confirmDirty: [],
    });
  });

  it('关闭已保存：只关干净标签，脏标签全部保留', () => {
    expect(planTabClose(TABS, 'a', 'saved')).toEqual({
      close: ['a', 'c'],
      skippedDirty: ['b', 'd'],
      confirmDirty: [],
    });
    expect(planTabClose([{ id: 'x', dirty: true }], 'x', 'saved')).toEqual({
      close: [],
      skippedDirty: ['x'],
      confirmDirty: [],
    });
  });

  it('关闭全部：全选，脏标签汇总成一次确认而不是逐个', () => {
    expect(planTabClose(TABS, 'a', 'all')).toEqual({
      close: ['a', 'b', 'c', 'd'],
      skippedDirty: [],
      confirmDirty: ['b', 'd'],
    });
    expect(planTabClose([{ id: 'x', dirty: false }], 'x', 'all')).toEqual({
      close: ['x'],
      skippedDirty: [],
      confirmDirty: [],
    });
  });

  it('目标不存在 / 空列表：不误关任何标签；口径校验只认四个值', () => {
    expect(planTabClose(TABS, 'missing', 'others')).toEqual({
      close: [],
      skippedDirty: [],
      confirmDirty: [],
    });
    expect(planTabClose(TABS, 'missing', 'right')).toEqual({
      close: [],
      skippedDirty: [],
      confirmDirty: [],
    });
    expect(planTabClose([], 'a', 'all')).toEqual({
      close: [],
      skippedDirty: [],
      confirmDirty: [],
    });
    for (const scope of ['others', 'right', 'saved', 'all']) {
      expect(isTabCloseScope(scope)).toBe(true);
    }
    expect(isTabCloseScope('everything')).toBe(false);
    expect(isTabCloseScope(null)).toBe(false);
  });
});
