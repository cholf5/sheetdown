import { describe, expect, it } from 'vitest';
import type { StyleSelection } from '../src/grid-style';
import {
  hiddenSpans,
  type VisibilityCommand,
  visibilityTransactionForCommand,
} from '../src/grid-visibility';

const flags = (length: number, hidden: readonly number[] = []): boolean[] =>
  Array.from({ length }, (_, index) => hidden.includes(index));

const columns = (from: number, count: number): StyleSelection => ({
  kind: 'columns',
  row: 0,
  col: from,
  rows: 3,
  cols: count,
});

const rows = (from: number, count: number): StyleSelection => ({
  kind: 'rows',
  row: from,
  col: 0,
  rows: count,
  cols: 3,
});

const run = (
  command: VisibilityCommand,
  selection: StyleSelection | null,
  options: {
    hiddenRows?: readonly boolean[];
    hiddenColumns?: readonly boolean[];
  } = {},
) =>
  visibilityTransactionForCommand({
    sheet: 'items',
    selection,
    command,
    hiddenRows: options.hiddenRows ?? flags(4),
    hiddenColumns: options.hiddenColumns ?? flags(3),
  });

describe('选区 → 选择器：整行 / 整列，永远不是矩形', () => {
  it('单列 B → `B:B`，连续两列 B:C → `B:C`', () => {
    const single = run('hide-columns', columns(1, 1));
    expect(single.ok).toBe(true);
    if (single.ok && single.changed) {
      expect(single.selector).toBe('B:B');
      expect(single.transaction).toEqual({
        ops: [
          {
            op: 'style.set',
            sheet: 'items',
            selector: 'B:B',
            decls: [{ key: 'hidden', value: true }],
          },
        ],
      });
    }

    const pair = run('hide-columns', columns(1, 2));
    if (pair.ok && pair.changed) {
      expect(pair.selector).toBe('B:C');
      // 形状永远是一个轴上的区间：`B:C` 而不是 `B1:C4`。
      expect(pair.selector).toMatch(/^[A-Z]+:[A-Z]+$/);
    }
  });

  it('单行 3 → `3:3`，连续三行 2:4 → `2:4`', () => {
    const single = run('hide-rows', rows(2, 1));
    if (single.ok && single.changed) expect(single.selector).toBe('3:3');

    const span = run('hide-rows', rows(1, 3));
    if (span.ok && span.changed) {
      expect(span.selector).toBe('2:4');
      expect(span.transaction.ops[0]).toEqual({
        op: 'style.set',
        sheet: 'items',
        selector: '2:4',
        decls: [{ key: 'hidden', value: true }],
      });
    }
  });
});

describe('取消隐藏写的是取消值，不是删规则', () => {
  it('show-columns → `hidden: false`', () => {
    const result = run('show-columns', columns(1, 1), { hiddenColumns: flags(3, [1]) });
    expect(result.ok).toBe(true);
    if (result.ok && result.changed) {
      expect(result.selector).toBe('B:B');
      expect(result.transaction.ops[0]).toMatchObject({ decls: [{ key: 'hidden', value: false }] });
    }
  });

  it('已经是隐藏 / 已经是显示 → 不产生事务（幂等）', () => {
    const hidden = flags(3, [1]);
    const again = run('hide-columns', columns(1, 1), { hiddenColumns: hidden });
    expect(again).toEqual({ ok: true, changed: false, message: expect.stringContaining('已经') });

    const shown = run('show-columns', columns(1, 1), { hiddenColumns: flags(3) });
    expect(shown.ok).toBe(true);
    if (shown.ok) expect(shown.changed).toBe(false);
  });

  it('区间里只要有一列还没隐藏，就照常写（不会因为“有的已经隐藏”就跳过）', () => {
    const result = run('hide-columns', columns(1, 2), { hiddenColumns: flags(3, [1]) });
    if (result.ok && result.changed) expect(result.selector).toBe('B:C');
    else throw new Error('B:C 应该产生事务');
  });
});

describe('不是整行 / 整列就拒绝，绝不降级成矩形', () => {
  it('单元格 / 矩形选区被拒，并说清要怎么做', () => {
    const cell: StyleSelection = { kind: 'cells', row: 1, col: 1, rows: 1, cols: 1 };
    for (const command of ['hide-columns', 'show-columns', 'hide-rows', 'show-rows'] as const) {
      const result = run(command, cell);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.message).toContain('整');
    }
  });

  it('整表选区也被拒（隐藏整表没有意义）', () => {
    const all: StyleSelection = { kind: 'all', row: 0, col: 0, rows: 4, cols: 3 };
    expect(run('hide-rows', all).ok).toBe(false);
    expect(run('hide-columns', all).ok).toBe(false);
  });

  it('没有选区 / 表外范围都被拒（不写一条 selector-out-of-range）', () => {
    expect(run('hide-columns', null).ok).toBe(false);
    const outside = run('hide-columns', columns(5, 1));
    expect(outside.ok).toBe(false);
    if (!outside.ok) expect(outside.message).toContain('范围');
  });
});

describe('“已隐藏”提示条：连续区间合并', () => {
  it('相邻的合并成一个区间，不连续的分开', () => {
    expect(hiddenSpans([false, true, true, false, true], 'columns')).toEqual([
      { axis: 'columns', from: 1, count: 2 },
      { axis: 'columns', from: 4, count: 1 },
    ]);
    expect(hiddenSpans([false, false], 'rows')).toEqual([]);
    expect(hiddenSpans([true], 'rows')).toEqual([{ axis: 'rows', from: 0, count: 1 }]);
  });
});
