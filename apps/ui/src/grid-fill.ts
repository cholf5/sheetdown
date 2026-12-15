/**
 * 公式拖拽填充：选区右下角的小方块往四个方向拖，**逐格复制值与公式**。
 *
 * 语义只有两条（其余一律保守拒绝）：
 * - **值**逐格复制，不做序列推断（`1,2` 拖下去还是 `1,2`，日期不递增）；目标比源大就按
 *   源矩形循环平铺取源；源比目标大（向内拖）不支持、整笔拒绝。
 * - **公式**复制源原文，并把相对引用按「源格 → 目标格」的偏移重写（`$` 绝对部分不动）；
 *   重写与解析只用 `@sheetdown/codec` 的 `rewriteFormulaForFill`，语法由调用方注入的引擎 lexer 判。
 * - 目标格原有的公式条目会被清掉：`cells.set` 自己**不**删 `formula.tsv` 条目（只改值保留条目），
 *   所以这里对「目标格以前是公式、这次不是」显式发 `formula.set null`。
 * - 目标超出当前数据范围（行 / 列）→ 整笔拒绝，提示先「末尾加行 / 加列」；不自动扩行 / 扩列。
 * - 不复制样式：只带值与公式。
 *
 * 纯函数：不碰 Univer、不碰磁盘；一笔事务的构建全部在这里，适配器只负责把事务交给 Document。
 */
import { rewriteFormulaForFill } from '@sheetdown/codec';
import { type Cell, colName, numberCell, type Transaction, textCell } from '@sheetdown/model';
import { cellFromLiteral } from './grid-edit';

export interface CellRect {
  readonly startRow: number;
  readonly endRow: number;
  readonly startColumn: number;
  readonly endColumn: number;
}

export type FillDirection = 'up' | 'down' | 'left' | 'right';

/** 填充需要的当前网格视图（直接吃 `Grid` 的最小子集）。 */
export interface FillGridView {
  readonly sheet: string;
  readonly rows: readonly (readonly (readonly ['text' | 'number', string])[])[];
  readonly formulas: Readonly<Record<string, string>>;
}

export interface FillPlanInput {
  readonly grid: FillGridView;
  /** 源选区（0 起算、闭区间） */
  readonly source: CellRect;
  /** 引擎 `sheet.command.auto-fill` 给的 targetRange（拖拽覆盖的并集矩形，通常含源） */
  readonly commandTarget: CellRect;
  readonly extent: { readonly rows: number; readonly columns: number };
  /** 引擎的 `LexerTreeBuilder`（与公式输入闸门同一个语法） */
  readonly isValidFormula: (source: string) => boolean;
}

export type FillProblem =
  | { readonly code: 'invalid-source' }
  | { readonly code: 'invalid-target' }
  | { readonly code: 'no-target' }
  | { readonly code: 'shrink' }
  | { readonly code: 'misaligned'; readonly direction: FillDirection }
  | { readonly code: 'out-of-rows' }
  | { readonly code: 'out-of-cols' }
  | {
      readonly code: 'formula-unsupported';
      readonly coord: string;
      readonly reason: string;
    }
  | {
      readonly code: 'formula-out-of-range';
      readonly coord: string;
      readonly reference: string;
    }
  | { readonly code: 'formula-syntax'; readonly coord: string };

export type PlannedFillCell =
  | {
      readonly row: number;
      readonly col: number;
      readonly kind: 'formula';
      readonly formula: string;
    }
  | {
      readonly row: number;
      readonly col: number;
      readonly kind: 'value';
      readonly cellKind: 'text' | 'number';
      readonly text: string;
    }
  | { readonly row: number; readonly col: number; readonly kind: 'clear' };

export interface FillPlan {
  readonly sheet: string;
  readonly source: CellRect;
  readonly target: CellRect;
  /** 填充后应选中的范围：源 ∪ 目标（与引擎自身的填充后选区口径一致） */
  readonly selection: CellRect;
  readonly cells: readonly PlannedFillCell[];
  readonly hasFormulas: boolean;
}

export type FillPlanResult =
  | { readonly ok: true; readonly plan: FillPlan }
  | { readonly ok: false; readonly problem: FillProblem };

export function a1Of(row: number, col: number): string {
  return `${colName(col + 1)}${row + 1}`;
}

function isRect(rect: CellRect): boolean {
  return (
    Number.isInteger(rect.startRow) &&
    Number.isInteger(rect.endRow) &&
    Number.isInteger(rect.startColumn) &&
    Number.isInteger(rect.endColumn) &&
    rect.startRow >= 0 &&
    rect.startColumn >= 0 &&
    rect.endRow >= rect.startRow &&
    rect.endColumn >= rect.startColumn
  );
}

function sameRect(a: CellRect, b: CellRect): boolean {
  return (
    a.startRow === b.startRow &&
    a.endRow === b.endRow &&
    a.startColumn === b.startColumn &&
    a.endColumn === b.endColumn
  );
}

function unionRect(a: CellRect, b: CellRect): CellRect {
  return {
    startRow: Math.min(a.startRow, b.startRow),
    endRow: Math.max(a.endRow, b.endRow),
    startColumn: Math.min(a.startColumn, b.startColumn),
    endColumn: Math.max(a.endColumn, b.endColumn),
  };
}

/**
 * 从引擎传来的 `sourceRange` / `targetRange` 推「真正要写入的目标区」与方向。
 *
 * 引擎的 targetRange 是拖拽覆盖的并集（含源）：往上 / 往左拖时 `start < source.start`，
 * 往下 / 往右拖时 `end > source.end`。向内拖（缩小）不支持；两个轴同时越界的斜拖也不猜。
 */
function fillTargetOf(
  source: CellRect,
  commandTarget: CellRect,
  extent: { readonly rows: number; readonly columns: number },
):
  | { readonly ok: true; readonly direction: FillDirection; readonly target: CellRect }
  | { readonly ok: false; readonly problem: FillProblem } {
  if (sameRect(source, commandTarget)) {
    // 指针拖到表格可见区外面时引擎把行列号钳回最后一行 / 列，命令的 targetRange 会与源相同。
    // 源正好贴着当前 extent 的末行 / 末列时按「超出范围」拒绝并提示先加行 / 加列。
    if (extent.rows > 0 && source.endRow >= extent.rows - 1) {
      return { ok: false, problem: { code: 'out-of-rows' } };
    }
    if (extent.columns > 0 && source.endColumn >= extent.columns - 1) {
      return { ok: false, problem: { code: 'out-of-cols' } };
    }
    return { ok: false, problem: { code: 'no-target' } };
  }
  if (
    commandTarget.startRow > source.startRow ||
    commandTarget.startColumn > source.startColumn ||
    commandTarget.endRow < source.endRow ||
    commandTarget.endColumn < source.endColumn
  ) {
    if (commandTarget.endRow < source.endRow || commandTarget.endColumn < source.endColumn) {
      return { ok: false, problem: { code: 'shrink' } };
    }
    return { ok: false, problem: { code: 'invalid-target' } };
  }
  const up = commandTarget.startRow < source.startRow;
  const down = commandTarget.endRow > source.endRow;
  const left = commandTarget.startColumn < source.startColumn;
  const right = commandTarget.endColumn > source.endColumn;
  if ((up || down) && (left || right)) {
    return { ok: false, problem: { code: 'invalid-target' } };
  }
  if (up) {
    if (
      commandTarget.startColumn !== source.startColumn ||
      commandTarget.endColumn !== source.endColumn
    ) {
      return { ok: false, problem: { code: 'misaligned', direction: 'up' } };
    }
    return {
      ok: true,
      direction: 'up',
      target: {
        startRow: commandTarget.startRow,
        endRow: source.startRow - 1,
        startColumn: source.startColumn,
        endColumn: source.endColumn,
      },
    };
  }
  if (down) {
    if (
      commandTarget.startColumn !== source.startColumn ||
      commandTarget.endColumn !== source.endColumn
    ) {
      return { ok: false, problem: { code: 'misaligned', direction: 'down' } };
    }
    return {
      ok: true,
      direction: 'down',
      target: {
        startRow: source.endRow + 1,
        endRow: commandTarget.endRow,
        startColumn: source.startColumn,
        endColumn: source.endColumn,
      },
    };
  }
  if (left) {
    if (commandTarget.startRow !== source.startRow || commandTarget.endRow !== source.endRow) {
      return { ok: false, problem: { code: 'misaligned', direction: 'left' } };
    }
    return {
      ok: true,
      direction: 'left',
      target: {
        startRow: source.startRow,
        endRow: source.endRow,
        startColumn: commandTarget.startColumn,
        endColumn: source.startColumn - 1,
      },
    };
  }
  if (right) {
    if (commandTarget.startRow !== source.startRow || commandTarget.endRow !== source.endRow) {
      return { ok: false, problem: { code: 'misaligned', direction: 'right' } };
    }
    return {
      ok: true,
      direction: 'right',
      target: {
        startRow: source.startRow,
        endRow: source.endRow,
        startColumn: source.endColumn + 1,
        endColumn: commandTarget.endColumn,
      },
    };
  }
  return { ok: false, problem: { code: 'no-target' } };
}

function positiveMod(value: number, modulus: number): number {
  return ((value % modulus) + modulus) % modulus;
}

/** 目标格 (row, col) 按源矩形循环平铺对应到哪一个源格。 */
export function sourceCellFor(
  source: CellRect,
  row: number,
  col: number,
): { readonly row: number; readonly col: number } {
  const sourceRows = source.endRow - source.startRow + 1;
  const sourceCols = source.endColumn - source.startColumn + 1;
  return {
    row: source.startRow + positiveMod(row - source.startRow, sourceRows),
    col: source.startColumn + positiveMod(col - source.startColumn, sourceCols),
  };
}

/** 校验 + 算计划：不合法 / 越界 / 公式认不出都返回结构化问题，由适配器提示并整笔拒绝。 */
export function planFill(input: FillPlanInput): FillPlanResult {
  const { grid, source, commandTarget, extent, isValidFormula } = input;
  if (!isRect(source)) return { ok: false, problem: { code: 'invalid-source' } };
  if (!isRect(commandTarget)) return { ok: false, problem: { code: 'invalid-target' } };
  const computed = fillTargetOf(source, commandTarget, extent);
  if (!computed.ok) return computed;
  const target = computed.target;
  if (target.startRow < 0 || target.startColumn < 0) {
    return { ok: false, problem: { code: 'invalid-target' } };
  }
  if (target.endRow >= extent.rows) return { ok: false, problem: { code: 'out-of-rows' } };
  if (target.endColumn >= extent.columns) return { ok: false, problem: { code: 'out-of-cols' } };

  const cells: PlannedFillCell[] = [];
  let hasFormulas = false;
  for (let row = target.startRow; row <= target.endRow; row += 1) {
    for (let col = target.startColumn; col <= target.endColumn; col += 1) {
      const src = sourceCellFor(source, row, col);
      const srcKey = `${src.row}:${src.col}`;
      const formula = grid.formulas[srcKey];
      if (formula !== undefined) {
        const rewritten = rewriteFormulaForFill(formula, {
          rowOffset: row - src.row,
          colOffset: col - src.col,
        });
        const coord = a1Of(row, col);
        if (!rewritten.ok) {
          return {
            ok: false,
            problem:
              rewritten.code === 'out-of-range'
                ? {
                    code: 'formula-out-of-range',
                    coord,
                    reference: rewritten.reference ?? formula,
                  }
                : { code: 'formula-unsupported', coord, reason: rewritten.message },
          };
        }
        if (!isValidFormula(rewritten.source)) {
          return { ok: false, problem: { code: 'formula-syntax', coord } };
        }
        hasFormulas = true;
        cells.push({ row, col, kind: 'formula', formula: rewritten.source });
        continue;
      }
      const sourceCell = grid.rows[src.row]?.[src.col];
      const text = sourceCell?.[1] ?? '';
      if (text === '') {
        cells.push({ row, col, kind: 'clear' });
        continue;
      }
      cells.push({
        row,
        col,
        kind: 'value',
        cellKind: sourceCell?.[0] ?? 'text',
        text,
      });
    }
  }

  return {
    ok: true,
    plan: {
      sheet: grid.sheet,
      source,
      target,
      selection: unionRect(source, target),
      cells,
      hasFormulas,
    },
  };
}

interface PlacedValue {
  readonly row: number;
  readonly col: number;
  readonly empty: boolean;
  readonly cell: Cell | null;
}

interface ValueBlock {
  readonly row: number;
  readonly col: number;
  readonly rows: number;
  readonly cols: number;
  readonly empty: boolean;
}

function valueRuns(placed: readonly PlacedValue[]) {
  const runs: { row: number; col: number; cols: number; empty: boolean }[] = [];
  for (const cell of placed) {
    const last = runs[runs.length - 1];
    if (
      last !== undefined &&
      last.row === cell.row &&
      last.col + last.cols === cell.col &&
      last.empty === cell.empty
    ) {
      runs[runs.length - 1] = { ...last, cols: last.cols + 1 };
      continue;
    }
    runs.push({ row: cell.row, col: cell.col, cols: 1, empty: cell.empty });
  }
  return runs;
}

function valueBlocksOf(placed: readonly PlacedValue[]): ValueBlock[] {
  const blocks: ValueBlock[] = [];
  const open = new Map<string, { block: ValueBlock; index: number }>();
  for (const run of valueRuns(placed)) {
    const key = `${run.col}:${run.cols}:${String(run.empty)}`;
    const extended = open.get(key);
    if (extended !== undefined && extended.block.row + extended.block.rows === run.row) {
      const grown: ValueBlock = { ...extended.block, rows: extended.block.rows + 1 };
      blocks[extended.index] = grown;
      open.set(key, { block: grown, index: extended.index });
      continue;
    }
    const block: ValueBlock = {
      row: run.row,
      col: run.col,
      rows: 1,
      cols: run.cols,
      empty: run.empty,
    };
    blocks.push(block);
    open.set(key, { block, index: blocks.length - 1 });
  }
  return blocks.sort((a, b) => a.row - b.row || a.col - b.col);
}

export interface FillTransactionOptions {
  /** 目标公式格算出来的值（key `row:col`，字面量文本） */
  readonly computed: ReadonlyMap<string, string>;
  /** 填充前快照里的公式表（用于判断目标格原来有没有公式条目要清） */
  readonly previousFormulas: Readonly<Record<string, string>>;
  /** 填充前已存在的其它公式格因这次填充重算而变化的值 */
  readonly recalculated?: readonly {
    readonly row: number;
    readonly col: number;
    readonly value: string;
  }[];
}

/**
 * 计划 + 引擎算出来的值 → **一笔** `Transaction`。
 *
 * op 顺序按「源先落地、值后回流」：先 `formula.set`（新增 / 改源 / 清旧条目），
 * 再 `cells.set` / `cells.clear`（目标值 + 因填充重算的其它公式格）。
 */
export function fillTransaction(plan: FillPlan, options: FillTransactionOptions): Transaction {
  const ops: Transaction['ops'][number][] = [];

  for (const cell of plan.cells) {
    const key = `${cell.row}:${cell.col}`;
    if (cell.kind === 'formula') {
      ops.push({
        op: 'formula.set',
        sheet: plan.sheet,
        coord: a1Of(cell.row, cell.col),
        source: cell.formula,
      });
    } else if (options.previousFormulas[key] !== undefined) {
      ops.push({
        op: 'formula.set',
        sheet: plan.sheet,
        coord: a1Of(cell.row, cell.col),
        source: null,
      });
    }
  }

  const placed = new Map<string, PlacedValue>();
  for (const cell of plan.cells) {
    const key = `${cell.row}:${cell.col}`;
    if (cell.kind === 'formula') {
      const value = options.computed.get(key) ?? '';
      placed.set(
        key,
        value === ''
          ? { row: cell.row, col: cell.col, empty: true, cell: null }
          : {
              row: cell.row,
              col: cell.col,
              empty: false,
              cell: cellFromLiteral(value),
            },
      );
      continue;
    }
    if (cell.kind === 'clear') {
      placed.set(key, { row: cell.row, col: cell.col, empty: true, cell: null });
      continue;
    }
    placed.set(key, {
      row: cell.row,
      col: cell.col,
      empty: false,
      cell: cell.cellKind === 'number' ? numberCell(cell.text) : textCell(cell.text),
    });
  }
  for (const extra of options.recalculated ?? []) {
    const key = `${extra.row}:${extra.col}`;
    if (placed.has(key)) continue;
    placed.set(
      key,
      extra.value === ''
        ? { row: extra.row, col: extra.col, empty: true, cell: null }
        : {
            row: extra.row,
            col: extra.col,
            empty: false,
            cell: cellFromLiteral(extra.value),
          },
    );
  }

  const ordered = [...placed.values()].sort((a, b) => a.row - b.row || a.col - b.col);
  for (const block of valueBlocksOf(ordered)) {
    if (block.empty) {
      ops.push({
        op: 'cells.clear',
        sheet: plan.sheet,
        row: block.row,
        col: block.col,
        rows: block.rows,
        cols: block.cols,
      });
      continue;
    }
    const rows: Cell[][] = [];
    for (let offset = 0; offset < block.rows; offset += 1) {
      const line: Cell[] = [];
      for (let column = 0; column < block.cols; column += 1) {
        const cell = placed.get(`${block.row + offset}:${block.col + column}`);
        line.push(cell?.cell ?? textCell(''));
      }
      rows.push(line);
    }
    ops.push({
      op: 'cells.set',
      sheet: plan.sheet,
      row: block.row,
      col: block.col,
      rows,
    });
  }

  return { ops };
}
