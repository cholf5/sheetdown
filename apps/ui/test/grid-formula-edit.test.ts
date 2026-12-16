import { describe, expect, it } from 'vitest';
import { formulaEdits } from '../src/grid-formula';
import {
  cellInputProblem,
  formulaInputProblem,
  formulaProblemMessage,
  inputProblemIn,
  isForcedTextInput,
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

describe('前导 apostrophe 的键盘转义（Excel 口径）', () => {
  // 下面四组 payload 是引擎 `sheet.command.set-range-values` 实际交来的形状：
  // `getCellDataByInput` 先剥掉前导 `'`，再把 `t` 标成 CellValueType.FORCE_STRING（4）。
  it("'=x：剥掉引号标 FORCE_STRING → 文本；即使 `=` 后语法不成立也不当公式拒", () => {
    const forced = { t: 4, v: '=x', f: null };
    expect(isForcedTextInput(forced)).toBe(true);
    expect(cellInputProblem(forced, () => false)).toBeNull();
    // `=A2*` 这种"手误公式"带了转义前缀就只是文本，不该被公式闸门拦下
    expect(cellInputProblem({ t: 4, v: '=A2*', f: null }, () => false)).toBeNull();
    // 目标格没有公式意图 → 不产生 formula.set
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

  it("''x：引擎留下一个字面引号 → 存成 'x，不是公式", () => {
    const forced = { t: 4, v: "'x", f: null };
    expect(isForcedTextInput(forced)).toBe(true);
    expect(cellInputProblem(forced, () => false)).toBeNull();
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

  it("单个 '：引擎给出空串（空文本），不是字面引号", () => {
    const forced = { t: 4, v: '', f: null };
    expect(isForcedTextInput(forced)).toBe(true);
    expect(cellInputProblem(forced, () => false)).toBeNull();
    expect(forced.v).toBe('');
    expect(forced.v).not.toBe("'");
  });

  it('不加引号的 =x 仍是公式：有 formula.set 条目；单独的 = 仍拒绝', () => {
    const formula = { f: '=x', v: null };
    expect(isForcedTextInput(formula)).toBe(false);
    expect(cellInputProblem(formula, (s) => s === '=x')).toBeNull();
    expect(
      formulaEdits(
        'calc',
        engine([['=x']]),
        {},
        {
          intents: new Map([['0:0', 'formula']]),
          valueChanged: new Set(['0:0']),
        },
      ),
    ).toEqual([{ op: 'formula.set', sheet: 'calc', coord: 'A1', source: '=x' }]);
    expect(cellInputProblem({ f: '=', v: null }, (s) => s === '=x')).toEqual({
      kind: 'empty',
    });
  });

  it('转义文本覆盖原有公式格：删条目不写新条目', () => {
    expect(
      formulaEdits(
        'calc',
        engine([['']]),
        { '0:0': '=A2*2' },
        {
          intents: new Map([['0:0', 'value']]),
          valueChanged: new Set(['0:0']),
        },
      ),
    ).toEqual([{ op: 'formula.set', sheet: 'calc', coord: 'A1', source: null }]);
  });
});

describe('命令路径与 mutation 路径共用同一个公式判据', () => {
  // 两条路径交来的形状相同，字段名不同：命令在 `value`，mutation 在 `cellValue`。
  // 这里逐项对照：两种参数形状必须给出**同一个**结果，而不是各判一套。
  const valid = (source: string): boolean => source === '=A2*2';
  const cellAt = (cell: Record<string, unknown>): Record<string, Record<string, unknown>> => ({
    1: { 2: cell },
  });
  const gate = (params: Record<string, unknown>, field: 'value' | 'cellValue') =>
    inputProblemIn(params[field], valid);

  const cases: readonly {
    readonly name: string;
    readonly cell: Record<string, unknown>;
    readonly expected: ReturnType<typeof inputProblemIn>;
  }[] = [
    {
      name: '非法公式 `=A2*`（缺操作数）',
      cell: { f: '=A2*', v: null },
      expected: { kind: 'syntax' },
    },
    {
      name: '空公式 `=`',
      cell: { f: '=', v: null },
      expected: { kind: 'empty' },
    },
    {
      name: '合语法公式 `=A2*2`',
      cell: { f: '=A2*2', v: null },
      expected: null,
    },
    {
      name: '普通文本',
      cell: { v: 'hello', f: null },
      expected: null,
    },
    {
      name: "前导 `'` 的强制文本（引擎已剥引号、`t = 4`）",
      cell: { t: 4, v: '=A2*', f: null },
      expected: null,
    },
  ];

  for (const item of cases) {
    it(`${item.name}：两条路径结果相同`, () => {
      const fromCommand = gate({ value: cellAt(item.cell) }, 'value');
      const fromMutation = gate({ cellValue: cellAt(item.cell) }, 'cellValue');
      expect(fromCommand).toEqual(item.expected);
      expect(fromMutation).toEqual(fromCommand);
    });
  }

  it('矩阵里任意一格出问题都拒绝整块（不是只看第一格）', () => {
    const matrix = {
      0: { 0: { v: 'ok', f: null }, 1: { f: '=A2*', v: null } },
      1: { 0: { f: '=A2*2', v: null } },
    };
    expect(inputProblemIn(matrix, valid)).toEqual({ kind: 'syntax' });
  });
});
