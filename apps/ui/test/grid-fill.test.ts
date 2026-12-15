import { describe, expect, it } from 'vitest';
import {
  type CellRect,
  type FillGridView,
  fillTransaction,
  planFill,
  sourceCellFor,
} from '../src/grid-fill';

const valid = (source: string): boolean =>
  source.startsWith('=') && source.length > 1 && !source.endsWith('*');

function grid(
  rows: readonly (readonly [string, string])[][],
  formulas: Record<string, string> = {},
  sheet = 'calc',
): FillGridView {
  return {
    sheet,
    rows: rows.map((row) => row.map(([kind, text]) => [kind as 'text' | 'number', text] as const)),
    formulas,
  };
}

function rect(startRow: number, startColumn: number, endRow: number, endColumn: number): CellRect {
  return { startRow, endRow, startColumn, endColumn };
}

function plan(input: Parameters<typeof planFill>[0]) {
  const result = planFill(input);
  if (!result.ok) throw new Error(`expected plan, got ${result.problem.code}`);
  return result.plan;
}

describe('拖拽填充：平铺取源', () => {
  it('源矩形比目标小：按行 / 列循环平铺取源', () => {
    const source = rect(0, 0, 1, 1); // A1:B2
    expect(sourceCellFor(source, 2, 0)).toEqual({ row: 0, col: 0 });
    expect(sourceCellFor(source, 3, 1)).toEqual({ row: 1, col: 1 });
    expect(sourceCellFor(source, 2, 2)).toEqual({ row: 0, col: 0 });
    // 向上 / 向左取模是正的
    expect(sourceCellFor(source, 0, 0)).toEqual({ row: 0, col: 0 });
    expect(sourceCellFor(rect(2, 0, 3, 0), 1, 0)).toEqual({ row: 3, col: 0 });
    expect(sourceCellFor(rect(2, 0, 3, 0), 0, 0)).toEqual({ row: 2, col: 0 });
  });

  it('向下填充值：逐格复制、不做序列推断，源比目标小就循环', () => {
    const g = grid([
      [
        ['number', '1'],
        ['text', 'a'],
      ],
      [
        ['number', '2'],
        ['text', 'b'],
      ],
      [
        ['text', ''],
        ['text', ''],
      ],
      [
        ['text', ''],
        ['text', ''],
      ],
      [
        ['text', ''],
        ['text', ''],
      ],
    ]);
    const p = plan({
      grid: g,
      source: rect(0, 0, 1, 1),
      commandTarget: rect(0, 0, 4, 1),
      extent: { rows: 5, columns: 2 },
      isValidFormula: valid,
    });
    expect(p.target).toEqual(rect(2, 0, 4, 1));
    expect(p.selection).toEqual(rect(0, 0, 4, 1));
    expect(p.cells).toEqual([
      { row: 2, col: 0, kind: 'value', cellKind: 'number', text: '1' },
      { row: 2, col: 1, kind: 'value', cellKind: 'text', text: 'a' },
      { row: 3, col: 0, kind: 'value', cellKind: 'number', text: '2' },
      { row: 3, col: 1, kind: 'value', cellKind: 'text', text: 'b' },
      { row: 4, col: 0, kind: 'value', cellKind: 'number', text: '1' },
      { row: 4, col: 1, kind: 'value', cellKind: 'text', text: 'a' },
    ]);
  });

  it('向右填充：一列往右拖，公式按列偏移', () => {
    const g = grid(
      [
        [
          ['number', '10'],
          ['text', ''],
          ['text', ''],
        ],
        [
          ['number', '20'],
          ['text', ''],
          ['text', ''],
        ],
      ],
      { '0:0': '=$B$1*2' },
    );
    const p = plan({
      grid: g,
      source: rect(0, 0, 1, 0),
      commandTarget: rect(0, 0, 1, 2),
      extent: { rows: 2, columns: 3 },
      isValidFormula: valid,
    });
    expect(p.target).toEqual(rect(0, 1, 1, 2));
    expect(p.cells).toEqual([
      { row: 0, col: 1, kind: 'formula', formula: '=$B$1*2' },
      { row: 0, col: 2, kind: 'formula', formula: '=$B$1*2' },
      { row: 1, col: 1, kind: 'value', cellKind: 'number', text: '20' },
      { row: 1, col: 2, kind: 'value', cellKind: 'number', text: '20' },
    ]);
  });

  it('向上 / 向左填充也支持（源在上方或右侧时按循环平铺）', () => {
    const up = plan({
      grid: grid([
        [
          ['text', ''],
          ['text', ''],
        ],
        [
          ['text', ''],
          ['text', ''],
        ],
        [
          ['number', '5'],
          ['text', ''],
        ],
        [
          ['number', '6'],
          ['text', ''],
        ],
      ]),
      source: rect(2, 0, 3, 0),
      commandTarget: rect(0, 0, 3, 0),
      extent: { rows: 4, columns: 2 },
      isValidFormula: valid,
    });
    expect(up.target).toEqual(rect(0, 0, 1, 0));
    expect(up.cells).toEqual([
      { row: 0, col: 0, kind: 'value', cellKind: 'number', text: '5' },
      { row: 1, col: 0, kind: 'value', cellKind: 'number', text: '6' },
    ]);

    const left = plan({
      grid: grid([
        [
          ['text', ''],
          ['text', 'x'],
          ['number', '7'],
        ],
        [
          ['text', ''],
          ['text', 'y'],
          ['number', '8'],
        ],
      ]),
      source: rect(0, 1, 1, 2),
      commandTarget: rect(0, 0, 1, 2),
      extent: { rows: 2, columns: 3 },
      isValidFormula: valid,
    });
    expect(left.target).toEqual(rect(0, 0, 1, 0));
    // 源是 2 列，往左填 1 列：紧邻源的循环位置是 C 列（col 2），偏移 -2
    expect(left.cells).toEqual([
      { row: 0, col: 0, kind: 'value', cellKind: 'number', text: '7' },
      { row: 1, col: 0, kind: 'value', cellKind: 'number', text: '8' },
    ]);
  });
});

describe('拖拽填充：越界与保守拒绝', () => {
  it('目标超出当前行数 → out-of-rows；超出列数 → out-of-cols', () => {
    const g = grid([[['number', '1']], [['number', '2']]]);
    const overRows = planFill({
      grid: g,
      source: rect(1, 0, 1, 0),
      commandTarget: rect(1, 0, 2, 0),
      extent: { rows: 2, columns: 1 },
      isValidFormula: valid,
    });
    expect(overRows.ok).toBe(false);
    if (!overRows.ok) expect(overRows.problem.code).toBe('out-of-rows');

    const overCols = planFill({
      grid: g,
      source: rect(0, 0, 0, 0),
      commandTarget: rect(0, 0, 0, 1),
      extent: { rows: 2, columns: 1 },
      isValidFormula: valid,
    });
    expect(overCols.ok).toBe(false);
    if (!overCols.ok) expect(overCols.problem.code).toBe('out-of-cols');
  });

  it('向内拖拽缩小 / 斜向拖动 / 认不出的公式 → 整笔拒绝', () => {
    const g = grid(
      [
        [
          ['number', '1'],
          ['text', 'a'],
        ],
        [
          ['number', '2'],
          ['text', 'b'],
        ],
      ],
      { '0:0': '=INDIRECT("A1")' },
    );
    const shrink = planFill({
      grid: grid([[['number', '1']], [['number', '2']], [['number', '3']]]),
      source: rect(0, 0, 2, 0),
      commandTarget: rect(0, 0, 1, 0),
      extent: { rows: 3, columns: 1 },
      isValidFormula: valid,
    });
    expect(shrink.ok).toBe(false);
    if (!shrink.ok) expect(shrink.problem.code).toBe('shrink');

    const diagonal = planFill({
      grid: g,
      source: rect(0, 0, 0, 0),
      commandTarget: rect(0, 0, 1, 1),
      extent: { rows: 2, columns: 2 },
      isValidFormula: valid,
    });
    expect(diagonal.ok).toBe(false);
    if (!diagonal.ok) expect(diagonal.problem.code).toBe('invalid-target');

    const unsupported = planFill({
      grid: g,
      source: rect(0, 0, 0, 0),
      commandTarget: rect(0, 0, 1, 0),
      extent: { rows: 2, columns: 2 },
      isValidFormula: valid,
    });
    expect(unsupported.ok).toBe(false);
    if (!unsupported.ok) expect(unsupported.problem.code).toBe('formula-unsupported');
  });

  it('偏移后的公式过不了引擎语法闸门 → formula-syntax', () => {
    const g = grid([[['text', '']]], { '0:0': '=A2*' });
    const result = planFill({
      grid: g,
      source: rect(0, 0, 0, 0),
      commandTarget: rect(0, 0, 0, 0),
      extent: { rows: 2, columns: 2 },
      isValidFormula: valid,
    });
    // 同矩形 = 没有目标
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.problem.code).toBe('no-target');

    const shifted = planFill({
      grid: grid([[['text', '']], [['text', '']]], { '0:0': '=A1*' }),
      source: rect(0, 0, 0, 0),
      commandTarget: rect(0, 0, 1, 0),
      extent: { rows: 2, columns: 1 },
      isValidFormula: valid,
    });
    expect(shifted.ok).toBe(false);
    if (!shifted.ok) expect(shifted.problem.code).toBe('formula-syntax');
  });
});

describe('拖拽填充：一笔事务的内容', () => {
  it('目标格原有公式被清掉：值覆盖发 formula.set null + cells.set；空覆盖发 cells.clear', () => {
    const g = grid(
      [
        [
          ['number', '5'],
          ['text', ''],
        ],
        [
          ['text', ''],
          ['number', '1'],
        ],
      ],
      {
        '0:1': '=A1*2', // B1 原有公式，被值覆盖
        '1:0': '=A1+1', // A2 原有公式，被空覆盖
      },
    );
    const p = plan({
      grid: g,
      source: rect(0, 0, 0, 0), // A1 = 5
      commandTarget: rect(0, 0, 1, 0),
      extent: { rows: 2, columns: 2 },
      isValidFormula: valid,
    });
    expect(p.cells).toEqual([{ row: 1, col: 0, kind: 'value', cellKind: 'number', text: '5' }]);
    const tx = fillTransaction(p, {
      computed: new Map(),
      previousFormulas: g.formulas,
    });
    expect(tx.ops).toEqual([
      { op: 'formula.set', sheet: 'calc', coord: 'A2', source: null },
      {
        op: 'cells.set',
        sheet: 'calc',
        row: 1,
        col: 0,
        rows: [[{ kind: 'number', literal: '5' }]],
      },
    ]);

    // 空源覆盖公式格：清公式 + 清值
    const emptySource = grid([[['text', '']], [['number', '9']]], { '1:0': '=A1' });
    const p2 = plan({
      grid: emptySource,
      source: rect(0, 0, 0, 0),
      commandTarget: rect(0, 0, 1, 0),
      extent: { rows: 2, columns: 1 },
      isValidFormula: valid,
    });
    expect(p2.cells).toEqual([{ row: 1, col: 0, kind: 'clear' }]);
    const tx2 = fillTransaction(p2, {
      computed: new Map(),
      previousFormulas: emptySource.formulas,
    });
    expect(tx2.ops).toEqual([
      { op: 'formula.set', sheet: 'calc', coord: 'A2', source: null },
      { op: 'cells.clear', sheet: 'calc', row: 1, col: 0, rows: 1, cols: 1 },
    ]);
  });

  it('公式填充：先 formula.set 源落地，再 cells.set 算出来的值', () => {
    const g = grid(
      [
        [
          ['number', '10'],
          ['number', '20'],
        ],
        [
          ['number', '30'],
          ['number', '40'],
        ],
        [
          ['text', ''],
          ['number', '50'],
        ],
        [
          ['text', ''],
          ['number', '60'],
        ],
      ],
      { '0:0': '=B1*2' },
    );
    const p = plan({
      grid: g,
      source: rect(0, 0, 0, 0),
      commandTarget: rect(0, 0, 3, 0),
      extent: { rows: 4, columns: 2 },
      isValidFormula: valid,
    });
    const computed = new Map([
      ['1:0', '60'],
      ['2:0', '90'],
      ['3:0', '120'],
    ]);
    const tx = fillTransaction(p, {
      computed,
      previousFormulas: g.formulas,
      recalculated: [{ row: 0, col: 1, value: '99' }],
    });
    expect(tx.ops.slice(0, 3)).toEqual([
      { op: 'formula.set', sheet: 'calc', coord: 'A2', source: '=B2*2' },
      { op: 'formula.set', sheet: 'calc', coord: 'A3', source: '=B3*2' },
      { op: 'formula.set', sheet: 'calc', coord: 'A4', source: '=B4*2' },
    ]);
    expect(tx.ops).toContainEqual({
      op: 'cells.set',
      sheet: 'calc',
      row: 0,
      col: 1,
      rows: [[{ kind: 'number', literal: '99' }]],
    });
    expect(tx.ops).toContainEqual({
      op: 'cells.set',
      sheet: 'calc',
      row: 1,
      col: 0,
      rows: [
        [{ kind: 'number', literal: '60' }],
        [{ kind: 'number', literal: '90' }],
        [{ kind: 'number', literal: '120' }],
      ],
    });
  });
});
