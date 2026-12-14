import { describe, expect, it } from 'vitest';
import { formulaEdits } from '../src/grid-formula';
import {
  formulaInputProblem,
  formulaProblemMessage,
  isFormulaInput,
} from '../src/grid-formula-input';

/** 引擎的公式矩阵（`''` = 不是公式格）。 */
function engine(rows: readonly (readonly string[])[]): string[][] {
  return rows.map((line) => [...line]);
}

describe('formulaEdits', () => {
  it('引擎说是公式、快照里没有 → 记下源', () => {
    expect(
      formulaEdits(
        'calc',
        engine([['', '=A2*2']]),
        {},
        {
          intents: new Map(),
          valueChanged: new Set(),
        },
      ),
    ).toEqual([{ op: 'formula.set', sheet: 'calc', coord: 'B1', source: '=A2*2' }]);
  });

  it('源变了 → 改成新源（`=A2*2` → `=A2*3` 与新敲一条同路径）', () => {
    expect(
      formulaEdits(
        'calc',
        engine([['=A2*3']]),
        { '0:0': '=A2*2' },
        {
          intents: new Map([['0:0', 'formula']]),
          valueChanged: new Set(['0:0']),
        },
      ),
    ).toEqual([{ op: 'formula.set', sheet: 'calc', coord: 'A1', source: '=A2*3' }]);
  });

  it('源没变 → 一个字都不动（重算吸收值不会重写条目）', () => {
    expect(
      formulaEdits(
        'calc',
        engine([['=A2*2']]),
        { '0:0': '=A2*2' },
        {
          intents: new Map(),
          valueChanged: new Set(['0:0']),
        },
      ),
    ).toEqual([]);
  });

  it('引擎说不是公式了、值确实变了 → 删条目（Delete / 清空）', () => {
    expect(
      formulaEdits(
        'calc',
        engine([['']]),
        { '0:0': '=A2*2' },
        {
          intents: new Map(),
          valueChanged: new Set(['0:0']),
        },
      ),
    ).toEqual([{ op: 'formula.set', sheet: 'calc', coord: 'A1', source: null }]);
  });

  it('值没变就别删：读不到 `f` 的过渡态不许把条目清空', () => {
    expect(
      formulaEdits(
        'calc',
        engine([['']]),
        { '0:0': '=A2*2' },
        {
          intents: new Map(),
          valueChanged: new Set(),
        },
      ),
    ).toEqual([]);
  });

  it('用户写了普通值 → 即便引擎这一刻还认为它是公式，也删条目', () => {
    // 这就是"把 C2 改成 5"：引擎的公式矩阵比写入晚一拍，靠它判断会漏掉删除。
    expect(
      formulaEdits(
        'calc',
        engine([['=A2*2']]),
        { '0:0': '=A2*2' },
        {
          intents: new Map([['0:0', 'value']]),
          valueChanged: new Set(['0:0']),
        },
      ),
    ).toEqual([{ op: 'formula.set', sheet: 'calc', coord: 'A1', source: null }]);
  });

  it('用户写了普通值、但本来就没有条目 → 不发空 op', () => {
    expect(
      formulaEdits(
        'calc',
        engine([['']]),
        {},
        {
          intents: new Map([['0:0', 'value']]),
          valueChanged: new Set(['0:0']),
        },
      ),
    ).toEqual([]);
  });

  it('用户写了公式、引擎还没读出来源 → 等下一次 flush，不瞎猜', () => {
    expect(
      formulaEdits(
        'calc',
        engine([['']]),
        {},
        {
          intents: new Map([['0:0', 'formula']]),
          valueChanged: new Set(['0:0']),
        },
      ),
    ).toEqual([]);
  });

  it('坐标按 A1 写出：第 3 行第 3 列是 C3', () => {
    expect(
      formulaEdits(
        'calc',
        engine([[''], [''], ['', '', '=A1']]),
        {},
        {
          intents: new Map(),
          valueChanged: new Set(),
        },
      ),
    ).toEqual([{ op: 'formula.set', sheet: 'calc', coord: 'C3', source: '=A1' }]);
  });
});

describe('isFormulaInput / formulaInputProblem', () => {
  const valid = (source: string): boolean => source === '=A2*2' || source === '=SUM(A1:A3)';

  it('只有 `=` 开头才是公式', () => {
    expect(isFormulaInput('=A2*2')).toBe(true);
    expect(isFormulaInput('A2*2')).toBe(false);
    expect(isFormulaInput('"=A2*2"')).toBe(false);
  });

  it('空公式（`=` / `=   `）拒绝，理由说人话', () => {
    expect(formulaInputProblem('=', valid)).toEqual({ kind: 'empty' });
    expect(formulaInputProblem('=   ', valid)).toEqual({ kind: 'empty' });
    expect(formulaProblemMessage({ kind: 'empty' })).toContain('没有内容');
  });

  it('语法不成立（`=A2*`）拒绝', () => {
    expect(formulaInputProblem('=A2*', valid)).toEqual({ kind: 'syntax' });
    expect(formulaProblemMessage({ kind: 'syntax' })).toContain('算不了');
  });

  it('能算的公式放行', () => {
    expect(formulaInputProblem('=A2*2', valid)).toBeNull();
    expect(formulaInputProblem('=SUM(A1:A3)', valid)).toBeNull();
  });
});
