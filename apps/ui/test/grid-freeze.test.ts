import { describe, expect, it } from 'vitest';
import {
  freezeCountsOf,
  freezeTransactionForCommand,
  freezeTransactionForValues,
} from '../src/grid-freeze';

describe('冻结窗格渲染层纯函数', () => {
  it('边界换算：选区左上格 B3（0 起算 row=2 / col=1）→ 冻结 2 行 1 列', () => {
    expect(freezeCountsOf({ row: 2, col: 1 })).toEqual({ rows: 2, cols: 1 });
    const outcome = freezeTransactionForCommand({
      sheet: 'grid',
      selection: { row: 2, col: 1 },
      command: 'freeze',
      freezeRows: null,
      freezeCols: null,
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok || !outcome.changed) throw new Error('应当产生一笔事务');
    expect(outcome.transaction).toEqual({
      ops: [{ op: 'meta.set', sheet: 'grid', freezeRows: 2, freezeCols: 1 }],
    });
  });

  it('只有单方向可冻时另一方向写 null（删键），不写 0', () => {
    const atA3 = freezeTransactionForCommand({
      sheet: 'grid',
      selection: { row: 2, col: 0 },
      command: 'freeze',
      freezeRows: null,
      freezeCols: 1,
    });
    expect(atA3.ok).toBe(true);
    if (!atA3.ok || !atA3.changed) throw new Error('应当产生一笔事务');
    expect(atA3.transaction.ops).toEqual([
      { op: 'meta.set', sheet: 'grid', freezeRows: 2, freezeCols: null },
    ]);
    const atB1 = freezeTransactionForCommand({
      sheet: 'grid',
      selection: { row: 0, col: 1 },
      command: 'freeze',
      freezeRows: 1,
      freezeCols: null,
    });
    expect(atB1.ok).toBe(true);
    if (!atB1.ok || !atB1.changed) throw new Error('应当产生一笔事务');
    expect(atB1.transaction.ops).toEqual([
      { op: 'meta.set', sheet: 'grid', freezeRows: null, freezeCols: 1 },
    ]);
  });

  it('取消冻结：两个值都回到缺省（null 删键），绝不写成 0', () => {
    const outcome = freezeTransactionForCommand({
      sheet: 'grid',
      selection: { row: 2, col: 1 },
      command: 'unfreeze',
      freezeRows: 2,
      freezeCols: 1,
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok || !outcome.changed) throw new Error('应当产生一笔事务');
    expect(outcome.transaction).toEqual({
      ops: [{ op: 'meta.set', sheet: 'grid', freezeRows: null, freezeCols: null }],
    });
    const op = outcome.transaction.ops[0];
    expect(op?.op).toBe('meta.set');
    if (op?.op !== 'meta.set') return;
    expect(op.freezeRows).toBeNull();
    expect(op.freezeCols).toBeNull();
    expect(JSON.stringify(outcome.transaction)).not.toMatch(/freeze(?:Rows|Cols)":0/u);
  });

  it('取消冻结时只有一个键是显式值（含手改的 0）也能删干净；已经是缺省时是幂等的', () => {
    const onlyRows = freezeTransactionForCommand({
      sheet: 'grid',
      selection: null,
      command: 'unfreeze',
      freezeRows: 0,
      freezeCols: null,
    });
    expect(onlyRows.ok).toBe(true);
    if (!onlyRows.ok || !onlyRows.changed) throw new Error('显式 0 也要删键');
    expect(onlyRows.transaction.ops).toEqual([
      { op: 'meta.set', sheet: 'grid', freezeRows: null, freezeCols: null },
    ]);

    const noop = freezeTransactionForCommand({
      sheet: 'grid',
      selection: null,
      command: 'unfreeze',
      freezeRows: null,
      freezeCols: null,
    });
    expect(noop.ok).toBe(true);
    if (!noop.ok) return;
    expect(noop.changed).toBe(false);
  });

  it('无选区 / A1 拒绝冻结（命令不可用，不产生事务）', () => {
    const noSelection = freezeTransactionForCommand({
      sheet: 'grid',
      selection: null,
      command: 'freeze',
      freezeRows: null,
      freezeCols: null,
    });
    expect(noSelection.ok).toBe(false);
    if (!noSelection.ok) expect(noSelection.message).toContain('没有选区');

    const atA1 = freezeTransactionForCommand({
      sheet: 'grid',
      selection: { row: 0, col: 0 },
      command: 'freeze',
      freezeRows: null,
      freezeCols: null,
    });
    expect(atA1.ok).toBe(false);
    if (!atA1.ok) expect(atA1.message).toContain('A1');
  });

  it('已经冻在同一位置是幂等的：不产生第二笔事务', () => {
    const outcome = freezeTransactionForCommand({
      sheet: 'grid',
      selection: { row: 2, col: 1 },
      command: 'freeze',
      freezeRows: 2,
      freezeCols: 1,
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.changed).toBe(false);
  });

  it('引擎原生冻结命令折成的值走同一条路径（0 / null 都是删键）', () => {
    const freeze = freezeTransactionForValues({
      sheet: 'grid',
      rows: 3,
      cols: 0,
      currentRows: null,
      currentCols: null,
    });
    expect(freeze.ok).toBe(true);
    if (!freeze.ok || !freeze.changed) throw new Error('应当产生一笔事务');
    expect(freeze.transaction.ops).toEqual([
      { op: 'meta.set', sheet: 'grid', freezeRows: 3, freezeCols: null },
    ]);

    const cancel = freezeTransactionForValues({
      sheet: 'grid',
      rows: null,
      cols: null,
      currentRows: 3,
      currentCols: null,
    });
    expect(cancel.ok).toBe(true);
    if (!cancel.ok || !cancel.changed) throw new Error('应当产生一笔事务');
    expect(cancel.transaction.ops).toEqual([
      { op: 'meta.set', sheet: 'grid', freezeRows: null, freezeCols: null },
    ]);

    expect(
      freezeTransactionForValues({
        sheet: 'grid',
        rows: -1,
        cols: 0,
        currentRows: null,
        currentCols: null,
      }).ok,
    ).toBe(false);
  });
});
