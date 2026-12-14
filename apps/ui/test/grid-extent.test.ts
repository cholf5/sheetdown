import { describe, expect, it } from 'vitest';
import {
  appendCount,
  appendedColumns,
  appendRowsTransaction,
  DEFAULT_APPEND,
} from '../src/grid-extent';

describe('appendCount', () => {
  it('没带参数（菜单 / 右键入口）就是 1 行 / 1 列', () => {
    expect(appendCount(undefined)).toBe(DEFAULT_APPEND);
    expect(appendCount('   ')).toBe(1);
  });

  it('带了就按 ≥ 1 的整数解析', () => {
    expect(appendCount('3')).toBe(3);
    expect(appendCount(' 2 ')).toBe(2);
  });

  it('不是正整数就返回 null：不把 3.5 行四舍五入成一个没人要求过的数字', () => {
    for (const text of ['0', '-1', '1.5', 'abc', '1e3']) {
      expect(appendCount(text)).toBeNull();
    }
  });
});

describe('appendRowsTransaction', () => {
  it('一笔事务、一条 rows.append（不是 N 条 cells.set）', () => {
    expect(appendRowsTransaction('items', 3)).toEqual({
      ops: [{ op: 'rows.append', sheet: 'items', count: 3 }],
    });
  });
});

describe('appendedColumns', () => {
  it('列是累加的视图宽度：连点两次「加 2 列」= 拓出 4 列', () => {
    expect(appendedColumns(0, 2)).toBe(2);
    expect(appendedColumns(2, 2)).toBe(4);
  });
});
