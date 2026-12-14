import { describe, expect, it } from 'vitest';
import { MAX_COLUMNS, MAX_ROWS, selectorForColumns, selectorForRows } from '../src/index.js';

describe('整行 / 整列选择器：只有一处拼字串', () => {
  it('行：0 起算进，1 起算出；单行也写显式两端', () => {
    expect(selectorForRows({ from: 0 })).toBe('1:1');
    expect(selectorForRows({ from: 1, count: 3 })).toBe('2:4');
    expect(selectorForRows({ from: 33, count: 1 })).toBe('34:34');
  });

  it('列：单列写 B:B（不写宽容读的 B），多列写 B:C', () => {
    expect(selectorForColumns({ from: 1 })).toBe('B:B');
    expect(selectorForColumns({ from: 1, count: 2 })).toBe('B:C');
    expect(selectorForColumns({ from: 25, count: 2 })).toBe('Z:AA');
    expect(selectorForColumns({ from: MAX_COLUMNS - 1 })).toBe('XFD:XFD');
  });

  it('上限用满可以，越一格抛 RangeError（超限是非法，不是裁剪）', () => {
    expect(selectorForRows({ from: MAX_ROWS - 1 })).toBe(`${MAX_ROWS}:${MAX_ROWS}`);
    expect(() => selectorForRows({ from: MAX_ROWS })).toThrow(RangeError);
    expect(() => selectorForColumns({ from: MAX_COLUMNS })).toThrow(RangeError);
    expect(() => selectorForColumns({ from: MAX_COLUMNS - 1, count: 2 })).toThrow(RangeError);
  });

  it('负数 / 非整数 / 空跨度都是调用方错了，直接抛', () => {
    expect(() => selectorForRows({ from: -1 })).toThrow(RangeError);
    expect(() => selectorForColumns({ from: 1.5 })).toThrow(RangeError);
    expect(() => selectorForRows({ from: 0, count: 0 })).toThrow(RangeError);
    expect(() => selectorForColumns({ from: 0, count: -2 })).toThrow(RangeError);
  });
});
