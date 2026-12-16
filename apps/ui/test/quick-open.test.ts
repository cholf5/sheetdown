import { describe, expect, it } from 'vitest';
import {
  QUICK_OPEN_VISIBLE_LIMIT,
  type QuickOpenCandidate,
  rankQuickOpen,
  subsequencePositions,
} from '../../desktop/src/shared/quick-open';

function entry(relative: string): QuickOpenCandidate {
  const parts = relative.split('/');
  return {
    path: `/workspace/${relative}`,
    relative,
    name: parts[parts.length - 1] ?? relative,
  };
}

describe('子序列匹配', () => {
  it('命中：`itm` 能中 `items`，`bp` 能中 `battle/params`', () => {
    expect(subsequencePositions('itm', 'items')).toEqual([0, 1, 3]);
    expect(subsequencePositions('bp', 'battle/params')).toEqual([0, 7]);
    expect(subsequencePositions('', 'items')).toEqual([]);
  });

  it('不命中：字符顺序不对 / 缺字符 / 多字符都返回 null', () => {
    expect(subsequencePositions('mti', 'items')).toBeNull();
    expect(subsequencePositions('itemsx', 'items')).toBeNull();
    expect(subsequencePositions('zz', 'items')).toBeNull();
  });

  it('大小写不敏感，返回的是原文下标', () => {
    expect(subsequencePositions('ITEMS', 'Nested/Items')).toEqual([7, 8, 9, 10, 11]);
  });
});

describe('排序', () => {
  it('基名命中优先于路径中段命中（即使路径更长）', () => {
    const entries = [entry('items/archive'), entry('very/deep/nested/items')];
    const { hits } = rankQuickOpen(entries, 'items');
    expect(hits.map((hit) => hit.entry.relative)).toEqual([
      'very/deep/nested/items',
      'items/archive',
    ]);
  });

  it('同分时短路径优先', () => {
    const entries = [entry('loooong/params'), entry('b/pkg/params')];
    const { hits } = rankQuickOpen(entries, 'params');
    expect(hits.map((hit) => hit.entry.relative)).toEqual(['b/pkg/params', 'loooong/params']);
  });

  it('再同分按字母序（与大小写无关，结果稳定）', () => {
    const entries = [entry('b/x'), entry('A/x')];
    const { hits } = rankQuickOpen(entries, 'x');
    expect(hits.map((hit) => hit.entry.relative)).toEqual(['A/x', 'b/x']);
  });

  it('不匹配的条目不出现；总数只数命中', () => {
    const entries = [entry('items'), entry('orders'), entry('item-list')];
    const { hits, total } = rankQuickOpen(entries, 'itm');
    expect(total).toBe(2);
    expect(hits.map((hit) => hit.entry.name).sort()).toEqual(['item-list', 'items']);
  });

  it('最多返回 limit 条，但 total 是全部命中数', () => {
    const entries = Array.from({ length: 8 }, (_, index) => entry(`book-${index}`));
    const { hits, total } = rankQuickOpen(entries, 'book', 3);
    expect(hits).toHaveLength(3);
    expect(total).toBe(8);
    expect(QUICK_OPEN_VISIBLE_LIMIT).toBe(50);
  });
});

describe('高亮下标', () => {
  it('基名命中映射回整条相对路径的下标', () => {
    const { hits } = rankQuickOpen([entry('nested/items')], 'itm');
    expect(hits[0]?.positions).toEqual([7, 8, 10]);
    // 下标指向的字符确实是查询字符（大小写不敏感）
    const relative = hits[0]?.entry.relative ?? '';
    expect((hits[0]?.positions ?? []).map((position) => relative.charAt(position)).join('')).toBe(
      'itm',
    );
  });

  it('路径中段命中的下标落在前缀上', () => {
    const { hits } = rankQuickOpen([entry('battle/params')], 'bp');
    expect(hits[0]?.positions).toEqual([0, 7]);
  });
});
