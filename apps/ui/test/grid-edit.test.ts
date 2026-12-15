import { describe, expect, it } from 'vitest';
import { cellFromLiteral, fromGrid, type GridEdit } from '../src/grid-edit';

/** 一层薄壳：把"一个矩形"写成 `GridEdit`，省得每个用例都摆 `row` / `col`。 */
function edit(row: number, col: number, ...values: string[][]): GridEdit {
  return { row, col, values };
}

describe('cellFromLiteral', () => {
  it('数字模式只有 spec/02 那一条：001 / 1.50 / +1 / .5 是数字', () => {
    for (const literal of ['001', '1.50', '1', '+1', '-1', '.5', '1.']) {
      expect(cellFromLiteral(literal)).toEqual({ kind: 'number', literal });
    }
  });

  it('指数、十六进制、空串、普通文本都是文本', () => {
    for (const literal of ['1e5', '0x10', 'abc', '', ' 1', '1 2']) {
      expect(cellFromLiteral(literal)).toEqual({ kind: 'text', value: literal });
    }
  });
});

describe('fromGrid：一次动作一个事务', () => {
  it('粘贴一块 2×3 实心区块 = 一个事务、一条 cells.set', () => {
    const transaction = fromGrid('items', [edit(1, 0, ['a', 'b', 'c'], ['d', 'e', 'f'])]);

    expect(transaction.ops).toHaveLength(1);
    const [op] = transaction.ops;
    expect(op).toEqual({
      op: 'cells.set',
      sheet: 'items',
      row: 1,
      col: 0,
      rows: [
        [
          { kind: 'text', value: 'a' },
          { kind: 'text', value: 'b' },
          { kind: 'text', value: 'c' },
        ],
        [
          { kind: 'text', value: 'd' },
          { kind: 'text', value: 'e' },
          { kind: 'text', value: 'f' },
        ],
      ],
    });
  });

  it('每个 op 都带着 sheet 身份（目录名，不是显示名）', () => {
    const transaction = fromGrid('items', [edit(0, 0, ['x', '']), edit(2, 0, ['y'])]);
    expect(transaction.ops.every((op) => op.sheet === 'items')).toBe(true);
  });

  it('001 / 1.50 / abc 分别落成 number / number / text，字面量逐字保留', () => {
    const transaction = fromGrid('items', [edit(0, 0, ['001', '1.50', 'abc'])]);
    const [op] = transaction.ops;
    if (op?.op !== 'cells.set') throw new Error('应该是一条 cells.set');

    expect(op.rows[0]).toEqual([
      { kind: 'number', literal: '001' },
      { kind: 'number', literal: '1.50' },
      { kind: 'text', value: 'abc' },
    ]);
  });

  it('清空格子走 cells.clear，不是写入空文本', () => {
    const transaction = fromGrid('items', [edit(3, 1, [''])]);

    expect(transaction.ops).toEqual([
      { op: 'cells.clear', sheet: 'items', row: 3, col: 1, rows: 1, cols: 1 },
    ]);
  });

  it('清空一整块也是一个 cells.clear（不是一格一条）', () => {
    const transaction = fromGrid('items', [edit(1, 1, ['', ''], ['', ''])]);

    expect(transaction.ops).toEqual([
      { op: 'cells.clear', sheet: 'items', row: 1, col: 1, rows: 2, cols: 2 },
    ]);
  });

  it('带空格子的区块按段拆 op，但仍然是同一笔事务', () => {
    const transaction = fromGrid('items', [edit(0, 0, ['a', '', 'c'])]);

    expect(transaction.ops).toEqual([
      {
        op: 'cells.set',
        sheet: 'items',
        row: 0,
        col: 0,
        rows: [[{ kind: 'text', value: 'a' }]],
      },
      { op: 'cells.clear', sheet: 'items', row: 0, col: 1, rows: 1, cols: 1 },
      {
        op: 'cells.set',
        sheet: 'items',
        row: 0,
        col: 2,
        rows: [[{ kind: 'text', value: 'c' }]],
      },
    ]);
  });

  it('多块不连续区域仍然是一笔事务（粘贴 / 填充一次改多处）', () => {
    const transaction = fromGrid('items', [edit(0, 0, ['a']), edit(5, 5, ['6'])]);

    expect(transaction.ops).toHaveLength(2);
    expect(
      transaction.ops.map((op) => (op.op === 'cells.set' ? [op.row, op.col] : ['?', '?'])),
    ).toEqual([
      [0, 0],
      [5, 5],
    ]);
  });

  it('同一格被两块覆盖时后到的赢', () => {
    const transaction = fromGrid('items', [edit(0, 0, ['old']), edit(0, 0, ['new'])]);
    const [op] = transaction.ops;
    if (op?.op !== 'cells.set') throw new Error('应该是一条 cells.set');
    expect(op.rows[0]?.[0]).toEqual({ kind: 'text', value: 'new' });
  });

  it('没有改动就是一笔空事务（不产生 no-op 写）', () => {
    expect(fromGrid('items', [])).toEqual({ ops: [] });
  });

  it('前导 apostrophe 的强制文本：数字 / `=` 写法也落成 text，不是 number', () => {
    const transaction = fromGrid('items', [edit(0, 0, ['=A2*2', '123', '+1', "'abc"])], {
      forcedText: new Set(['0:0', '0:1', '0:2', '0:3']),
    });
    const [op] = transaction.ops;
    if (op?.op !== 'cells.set') throw new Error('应该是一条 cells.set');
    expect(op.rows[0]).toEqual([
      { kind: 'text', value: '=A2*2' },
      { kind: 'text', value: '123' },
      { kind: 'text', value: '+1' },
      { kind: 'text', value: "'abc" },
    ]);
  });
});
