import { type FormulaCell, numberCell, textCell } from '@sheetdown/model';
import { describe, expect, it } from 'vitest';
import {
  a1Of,
  isFormulaErrorValue,
  recalcResult,
  recalculatedDirtyCells,
} from '../src/grid-formula';
import type { Grid, GridCell } from '../src/grid-projection';

/** 一张只有值 + 公式的小表；`formulas` 用 `row:col`（0 起算）给。 */
function gridOf(
  rows: readonly (readonly GridCell[])[],
  formulas: Record<string, string> = {},
): Grid {
  return {
    workbook: 'test-book',
    sheet: 'calc',
    title: 'calc',
    rows,
    rowCount: rows.length,
    columnCount: Math.max(1, ...rows.map((row) => row.length)),
    draftRows: 1,
    draftColumns: 1,
    columnWidths: [],
    rowHeights: [],
    hiddenColumns: [],
    hiddenRows: [],
    filterHiddenRows: [],
    cellStyles: {},
    formulas,
    freeze: { rows: 0, columns: 0 },
  };
}

/** `grid.rows` 的字面量形态：收尾比较的就是这个。 */
function textsOf(grid: Grid): string[][] {
  return grid.rows.map((row) => row.map(([, text]) => text));
}

/** A2 = 100，C2 = 缓存值 5 + 公式 `=A2*2`（磁盘上的缓存值是**过期**的）。 */
const calc = gridOf(
  [
    [
      ['text', 'v'],
      ['text', 'w'],
      ['text', 'doubled'],
    ],
    [
      ['number', '100'],
      ['text', 'keep'],
      ['number', '5'],
    ],
  ],
  { '1:2': '=A2*2' },
);

describe('a1Of / isFormulaErrorValue', () => {
  it('行列 0 起算 → A1 记法', () => {
    expect(a1Of(1, 2)).toBe('C2');
    expect(a1Of(0, 0)).toBe('A1');
    expect(a1Of(9, 25)).toBe('Z10');
  });

  it('引擎的错误值一律以 # 开头', () => {
    expect(isFormulaErrorValue('#DIV/0!')).toBe(true);
    expect(isFormulaErrorValue('  #N/A')).toBe(true);
    expect(isFormulaErrorValue('200')).toBe(false);
    expect(isFormulaErrorValue('')).toBe(false);
  });
});

describe('recalcResult', () => {
  it('只吸收公式格：C2 从 5 → 200，非公式格一格都不碰', () => {
    const values = textsOf(calc);
    values[1] = ['100', 'keep', '200'];

    const result = recalcResult(calc, values);

    expect(result.absorbed).toEqual([
      { row: 1, col: 2, a1: 'C2', source: '=A2*2', before: '5', after: '200' },
    ]);
    expect(result.rejected).toEqual([]);
    expect(result.touched).toEqual([]);
    expect(result.warnings).toEqual([]);
    // 收尾后网格应当显示的就是吸收后的矩阵（B2 仍是基线里的 keep）
    expect(result.display[1]).toEqual(['100', 'keep', '200']);
    expect(result.transaction?.ops).toEqual([
      { op: 'cells.set', sheet: 'calc', row: 1, col: 2, rows: [[numberCell('200')]] },
    ]);
  });

  it('非公式格被引擎改动 → 还原 + 警告，绝不静默接受', () => {
    const values = textsOf(calc);
    // 引擎把非公式格 B2 也改了（区域引用边上会发生这种事），公式格反而没变。
    values[1] = ['100', 'clobbered', '5'];

    const result = recalcResult(calc, values);

    expect(result.absorbed).toEqual([]);
    expect(result.touched).toEqual([
      { row: 1, col: 1, a1: 'B2', before: 'keep', after: 'clobbered' },
    ]);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toMatch(/引擎改动了 1 个非公式格（B2），已还原/u);
    // 还原的意思是：网格该显示的还是基线那份值
    expect(result.display[1]).toEqual(['100', 'keep', '5']);
    expect(result.transaction).toBeNull();
  });

  it('算成空值 → 不写，保留磁盘原值并报一句人话', () => {
    const values = textsOf(calc);
    values[1] = ['100', 'keep', ''];

    const result = recalcResult(calc, values);

    expect(result.absorbed).toEqual([]);
    expect(result.rejected).toEqual([
      {
        row: 1,
        col: 2,
        a1: 'C2',
        source: '=A2*2',
        before: '5',
        value: '',
        reason: 'empty',
      },
    ]);
    expect(result.warnings[0]).toMatch(/公式 C2 没有算出值，保留磁盘原值 5/u);
    expect(result.display[1]).toEqual(['100', 'keep', '5']);
    expect(result.transaction).toBeNull();
  });

  it('算成错误值 → 不写，保留磁盘原值', () => {
    const values = textsOf(calc);
    values[1] = ['100', 'keep', '#DIV/0!'];

    const result = recalcResult(calc, values);

    expect(result.rejected[0]?.reason).toBe('error');
    expect(result.warnings[0]).toMatch(/#DIV\/0!/u);
    expect(result.transaction).toBeNull();
    expect(result.display[1]?.[2]).toBe('5');
  });

  it('引擎没算（格子还是公式原文）→ 不当作值写进快照', () => {
    const values = textsOf(calc);
    values[1] = ['100', 'keep', '=A2*2'];

    const result = recalcResult(calc, values);

    expect(result.rejected[0]?.reason).toBe('uncomputed');
    expect(result.transaction).toBeNull();
    expect(result.display[1]?.[2]).toBe('5');
  });

  it('多处公式格一起变 → 仍然只有一笔事务（不是每格一笔）', () => {
    const many = gridOf(
      [
        [
          ['text', 'a'],
          ['text', 'b'],
        ],
        [
          ['number', '1'],
          ['number', '2'],
        ],
        [
          ['number', '3'],
          ['number', '4'],
        ],
      ],
      { '1:0': '=1+1', '1:1': '=2+2', '2:0': '=3+3', '2:1': '=4+4' },
    );
    const values = textsOf(many);
    values[1] = ['11', '22'];
    values[2] = ['33', '44'];

    const result = recalcResult(many, values);

    expect(result.absorbed).toHaveLength(4);
    // 一笔 Transaction；`fromGrid` 把 2×2 的连通块贪心拼成一个矩形，所以就一条 op
    expect(result.transaction?.ops).toHaveLength(1);
    expect(result.transaction?.ops.every((op) => op.op === 'cells.set')).toBe(true);
  });

  it('什么都没变 → 不产生空事务、也不废话', () => {
    const result = recalcResult(calc, textsOf(calc));
    expect(result.transaction).toBeNull();
    expect(result.warnings).toEqual([]);
    expect(result.absorbed).toEqual([]);
  });

  it('公式格的源不因重算而变：吸收的只是值', () => {
    const values = textsOf(calc);
    values[1] = ['100', 'keep', '200'];
    const result = recalcResult(calc, values);
    expect(result.transaction?.ops).toHaveLength(1);
    // 事务里只有值，没有 formula.set —— 源在 formula.tsv，重算不动它
    expect(result.transaction?.ops.some((op) => op.op === 'formula.set')).toBe(false);
    expect(calc.formulas['1:2']).toBe('=A2*2');
  });
});

describe('recalculatedDirtyCells', () => {
  const formulas: FormulaCell[] = [{ coordinate: { row: 2, col: 3 }, source: '=A2*2' }];

  it('只数公式格的脏，不把 B2 那种普通格子算进来', () => {
    expect(
      recalculatedDirtyCells({
        sheets: [{ dir: 'calc', formulas }],
        dirty: ['cell:calc:1:2', 'cell:calc:1:1'],
      }),
    ).toBe(1);
  });

  it('没有脏 → 0', () => {
    expect(recalculatedDirtyCells({ sheets: [{ dir: 'calc', formulas }], dirty: [] })).toBe(0);
  });

  it('别的表同坐标不算', () => {
    expect(
      recalculatedDirtyCells({
        sheets: [{ dir: 'calc', formulas }],
        dirty: ['cell:other:1:2'],
      }),
    ).toBe(0);
  });
});

describe('grid 里没有公式时', () => {
  it('引擎改任何格都是“非公式格被改”', () => {
    const plain = gridOf([
      [
        ['number', '1'],
        ['text', 'x'],
      ],
      [
        ['number', '2'],
        ['text', 'y'],
      ],
    ]);
    const values = textsOf(plain);
    values[0] = ['9', 'x'];
    const result = recalcResult(plain, values);
    expect(result.absorbed).toEqual([]);
    expect(result.touched[0]?.a1).toBe('A1');
    expect(result.transaction).toBeNull();
  });

  it('保留单元格类型判别式那条判据：数字字面量落成 number', () => {
    const values = textsOf(calc);
    values[1] = ['100', 'keep', '200'];
    const op = recalcResult(calc, values).transaction?.ops[0];
    expect(op?.op).toBe('cells.set');
    if (op?.op !== 'cells.set') throw new Error('应该是 cells.set');
    expect(op.rows).toEqual([[numberCell('200')]]);
    expect(textCell('200')).not.toEqual(op.rows[0]?.[0]);
  });
});
