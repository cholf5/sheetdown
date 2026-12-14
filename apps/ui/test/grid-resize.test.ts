import { MIN_COLUMN_WIDTH_PX } from '@sheetdown/model';
import { describe, expect, it } from 'vitest';
import { type ResizeRequest, resizeTransactionForCommand, toPixels } from '../src/grid-resize';

const columns = (from: number, to: number, index = 1): ResizeRequest => ({
  axis: 'columns',
  index,
  from,
  to,
});

const rows = (from: number, to: number, index = 2): ResizeRequest => ({
  axis: 'rows',
  index,
  from,
  to,
});

const run = (request: ResizeRequest) => resizeTransactionForCommand({ sheet: 'items', request });

describe('拖拽 → Transaction：只有松手才算一笔', () => {
  it('列宽 120 → 160：一笔 style.set，选择器是单列', () => {
    const result = run(columns(120, 160));
    expect(result.ok).toBe(true);
    if (result.ok && result.changed) {
      expect(result.selector).toBe('B:B');
      expect(result.clamped).toBe(false);
      expect(result.transaction).toEqual({
        ops: [
          {
            op: 'style.set',
            sheet: 'items',
            selector: 'B:B',
            decls: [{ key: 'width', value: 160 }],
          },
        ],
      });
    }
  });

  it('行高 26 → 40：写 height，选择器是单行', () => {
    const result = run(rows(26, 40));
    if (result.ok && result.changed) {
      expect(result.selector).toBe('3:3');
      expect(result.transaction.ops[0]).toEqual({
        op: 'style.set',
        sheet: 'items',
        selector: '3:3',
        decls: [{ key: 'height', value: 40 }],
      });
    } else {
      throw new Error('26 → 40 应该产生事务');
    }
  });

  it('拖了又拖回原位：没有事务，也没有脏标记', () => {
    const same = run(columns(120, 120));
    expect(same.ok).toBe(true);
    if (same.ok) {
      expect(same.changed).toBe(false);
      expect(same.message).toContain('没有变化');
    }
    // 亚像素抖动 / 取整到同一个像素，同样算“没变”。
    const jitter = run(columns(120.4, 120.3));
    expect(jitter.ok).toBe(true);
    if (jitter.ok) expect(jitter.changed).toBe(false);
    const rowSame = run(rows(26, 26));
    if (rowSame.ok) expect(rowSame.changed).toBe(false);
  });
});

describe('下限与取整', () => {
  it('列宽钳到 12px：11 / 5 / 0 都是一个值，并且如实说明钳过', () => {
    for (const target of [11, 5, 0, -30]) {
      const result = run(columns(160, target));
      expect(result.ok).toBe(true);
      if (result.ok && result.changed) {
        expect(result.clamped).toBe(true);
        expect(result.transaction.ops[0]).toMatchObject({
          decls: [{ key: 'width', value: MIN_COLUMN_WIDTH_PX }],
        });
        expect(result.message).toContain(String(MIN_COLUMN_WIDTH_PX));
      } else {
        throw new Error(`${target}px 应该钳到 12px 并产生事务`);
      }
    }
  });

  it('12 与 13 是边界内：不被钳、值原样', () => {
    const atMin = run(columns(160, 12));
    if (atMin.ok && atMin.changed) {
      expect(atMin.clamped).toBe(false);
      expect(atMin.transaction.ops[0]).toMatchObject({ decls: [{ key: 'width', value: 12 }] });
    } else {
      throw new Error('160 → 12 应该产生事务');
    }
    const above = run(columns(160, 13));
    if (above.ok && above.changed) {
      expect(above.clamped).toBe(false);
      expect(above.transaction.ops[0]).toMatchObject({ decls: [{ key: 'width', value: 13 }] });
    } else {
      throw new Error('160 → 13 应该产生事务');
    }
  });

  it('已经在 12px 还要往下拖：不产生事务，但仍说清下限', () => {
    const result = run(columns(12, 4));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.changed).toBe(false);
      expect(result.message).toContain('12');
    }
  });

  it('行高没有下限但 <= 0 被拒（行高也没有“很小”这种说法）', () => {
    for (const target of [0, -1]) {
      const result = run(rows(26, target));
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.message).toContain('行高');
    }
    const tiny = run(rows(26, 1));
    if (tiny.ok && tiny.changed) {
      expect(tiny.transaction.ops[0]).toMatchObject({ decls: [{ key: 'height', value: 1 }] });
    } else {
      throw new Error('行高 1px 是合法值');
    }
  });

  it('小数取整到整数像素（存进 style.css 的只能是整数）', () => {
    expect(toPixels(140.6)).toBe(141);
    expect(toPixels(140.4)).toBe(140);
    const result = run(columns(120, 140.6));
    if (result.ok && result.changed) {
      expect(result.transaction.ops[0]).toMatchObject({ decls: [{ key: 'width', value: 141 }] });
    } else {
      throw new Error('120 → 140.6 应该产生事务');
    }
  });
});

describe('选择器与非法输入', () => {
  it('列 / 行号从 0 起算，写出去是 A1 记法', () => {
    const b = run(columns(100, 130, 1));
    if (b.ok && b.changed) expect(b.selector).toBe('B:B');
    const z = run(columns(100, 130, 25));
    if (z.ok && z.changed) expect(z.selector).toBe('Z:Z');
    const third = run(rows(26, 40, 2));
    if (third.ok && third.changed) expect(third.selector).toBe('3:3');
  });

  it('越界 / 非整数的行列号被拒（不是裁剪）', () => {
    expect(run(columns(100, 130, -1)).ok).toBe(false);
    expect(run(columns(100, 130, 1.5)).ok).toBe(false);
    const beyond = run(columns(100, 130, 20000));
    expect(beyond.ok).toBe(false);
  });
});
