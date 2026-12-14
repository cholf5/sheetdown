/**
 * 公式重算的**收尾**：引擎算完之后，"网格上现在是什么" → "收尾要交给谁"。
 *
 * 这是纯函数，不认识 Univer、不认识文件。三条口径：
 *
 * 1. **值以 `data.tsv` 为准**（spec 05 §1/§3）。重算只产出一笔**候选**事务，
 *    真正落盘仍然只有 `save()` 那一条路——这里不写文件、也不知道文件的存在。
 * 2. **只吸收公式格**。非公式格被引擎改动是缺陷（区域引用、边界格），一律还原并报一条警告，
 *    绝不静默接受：那是"引擎自己成了第二个写者"。
 * 3. **算不出值就保留磁盘原值**。空值、错误值（`#DIV/0!` 这种）、以及引擎把公式原文当值吐回来，
 *    都不许写进快照——静默写一个错值比不写更坏，因为 `data.tsv` 是下游导表的唯一输入。
 *
 * 为什么不是"重算即基线"（打开就 clean）：`Document` 的 baseline 是**磁盘字节**，保存时
 * `checkExternal()` 拿 baseline 当 `base` 判冲突。把 baseline 提前挪到重算值、磁盘却还是旧值，
 * 第一次保存就会把公式格判成"只对方改了"进而把**磁盘上的旧值吸收回来**，把刚算好的值洗回旧值
 * （`packages/workbook/src/document.ts` 的 `diffSnapshots({ base: baselineSheets, ... })`）。
 * 所以重算结果必须**算脏**：它真的和磁盘不一样，用户要看得见、要自己决定保存。
 */
import { colName, type FormulaCell, type Transaction } from '@sheetdown/model';
import { fromGrid, type GridEdit } from './grid-edit';
import type { Grid, GridCell } from './grid-projection';

type RecalcGrid = Pick<Grid, 'sheet' | 'rows' | 'formulas'>;

/** A1 记法：`C2`。列字母与行号各自只有一处实现（`colName` + 1 起始行）。 */
export function a1Of(row: number, col: number): string {
  return `${colName(col + 1)}${row + 1}`;
}

/** 引擎的错误值：`#DIV/0!` / `#NAME?` / `#REF!` / `#VALUE!` / `#N/A` … */
export function isFormulaErrorValue(text: string): boolean {
  return text.trimStart().startsWith('#');
}

/** 一个被吸收的公式格：源原文、改前（磁盘缓存值）、改后（引擎算出来的新值）。 */
export interface RecalcAbsorbed {
  readonly row: number;
  readonly col: number;
  readonly a1: string;
  readonly source: string;
  readonly before: string;
  readonly after: string;
}

/** 一个**不接受**的重算结果：宁可保留磁盘原值，也不写一个说不清的值。 */
export interface RecalcRejected {
  readonly row: number;
  readonly col: number;
  readonly a1: string;
  readonly source: string;
  /** 改前（`data.tsv` 里的缓存值）：拒绝重算结果时要告诉人“保留了哪个值” */
  readonly before: string;
  /** 引擎吐出来的那个值（可能是空串） */
  readonly value: string;
  readonly reason: 'empty' | 'error' | 'uncomputed';
}

/** 引擎改了**非公式格**：还原 + 警告，不接受。 */
export interface RecalcTouched {
  readonly row: number;
  readonly col: number;
  readonly a1: string;
  readonly before: string;
  readonly after: string;
}

export interface RecalcResult {
  readonly absorbed: readonly RecalcAbsorbed[];
  readonly rejected: readonly RecalcRejected[];
  readonly touched: readonly RecalcTouched[];
  /** 收尾后网格应当显示的矩阵：基线上叠加被吸收的公式值，非公式格一律回到基线 */
  readonly display: readonly (readonly string[])[];
  /** 一笔事务，只含被吸收的公式格；没有新值就是 `null`（不产生空事务） */
  readonly transaction: Transaction | null;
  /** 给人看的警告（非公式格被改 / 算不出值）。空数组 = 一切正常 */
  readonly warnings: readonly string[];
}

const cellAt = (row: readonly GridCell[] | undefined, col: number): string => row?.[col]?.[1] ?? '';

function widthOf(rows: readonly (readonly string[])[]): number {
  return rows.reduce((max, row) => Math.max(max, row.length), 0);
}

/** 一条给人看的警告：最多举三个坐标，剩下的说"等"。 */
function whereOf(cells: readonly { readonly a1: string }[]): string {
  const names = cells.slice(0, 3).map((cell) => cell.a1);
  return cells.length > names.length
    ? `${names.join('、')} 等 ${cells.length} 格`
    : names.join('、');
}

/**
 * 重算收尾：把引擎算完之后的网格与快照比一遍，分成"吸收 / 拒绝 / 还原"三类。
 *
 * `values` 是**从引擎上读回来的**当前文本矩阵（`getValues()` 的字面量形态）。
 * 与快照一样的位置相比，只关心**变了**的格子：没变的一律不进 `display` 的改动。
 */
export function recalcResult(
  grid: RecalcGrid,
  values: readonly (readonly string[])[],
): RecalcResult {
  const rowCount = Math.max(grid.rows.length, values.length);
  const columnCount = Math.max(
    widthOf(grid.rows.map((row) => row.map(([, text]) => text))),
    widthOf(values),
  );

  const display: string[][] = Array.from({ length: rowCount }, (_, row) =>
    Array.from({ length: columnCount }, (_, col) => cellAt(grid.rows[row], col)),
  );

  const absorbed: RecalcAbsorbed[] = [];
  const rejected: RecalcRejected[] = [];
  const touched: RecalcTouched[] = [];

  for (let row = 0; row < rowCount; row += 1) {
    for (let col = 0; col < columnCount; col += 1) {
      const before = display[row]?.[col] ?? '';
      const after = values[row]?.[col] ?? '';
      if (before === after) continue;

      const a1 = a1Of(row, col);
      const source = grid.formulas[`${row}:${col}`];
      if (source === undefined) {
        // 非公式格：引擎不该碰它。`display` 保持基线，等于还原。
        touched.push({ row, col, a1, before, after });
        continue;
      }
      if (after.trim() === '') {
        rejected.push({ row, col, a1, source, before, value: after, reason: 'empty' });
        continue;
      }
      if (isFormulaErrorValue(after)) {
        rejected.push({ row, col, a1, source, before, value: after, reason: 'error' });
        continue;
      }
      if (after.trimStart().startsWith('=')) {
        // 引擎没算（把公式原文当值吐回来了）：那不是值，写下去就是把公式存进 data.tsv。
        rejected.push({ row, col, a1, source, before, value: after, reason: 'uncomputed' });
        continue;
      }
      absorbed.push({ row, col, a1, source, before, after });
      const line = display[row];
      if (line !== undefined) line[col] = after;
    }
  }

  const warnings: string[] = [];
  if (touched.length > 0) {
    warnings.push(`引擎改动了 ${touched.length} 个非公式格（${whereOf(touched)}），已还原`);
  }
  for (const cell of rejected) {
    const why =
      cell.reason === 'empty'
        ? '没有算出值'
        : cell.reason === 'error'
          ? `算出了错误值 ${cell.value}`
          : '没有被引擎计算';
    warnings.push(
      `公式 ${cell.a1} ${why}，保留磁盘原值${cell.before === '' ? '（空）' : ` ${cell.before}`}`,
    );
  }

  const transaction = absorbed.length === 0 ? null : fromGrid(grid.sheet, absorbed.map(editOf));
  return { absorbed, rejected, touched, display, transaction, warnings };
}

function editOf(cell: RecalcAbsorbed): GridEdit {
  return { row: cell.row, col: cell.col, values: [[cell.after]] };
}

export interface FormulaDirtySource {
  readonly sheets: readonly {
    readonly dir: string;
    readonly formulas: readonly FormulaCell[];
  }[];
  readonly dirty: readonly string[];
}

/**
 * 未保存标记里有多少处是**公式格的值**（保存前那句"N 个公式格的值被重算改动"）。
 *
 * `dirty` 是主进程 `dirtyUnits()` 的原样输出（`cell:items:1:2`，行列 0 起算），
 * 与 `formulas` 的 1 起始坐标对齐只在这一处做——界面上没有第二处换算。
 */
export function recalculatedDirtyCells(snapshot: FormulaDirtySource): number {
  const formulaCells = new Set<string>();
  for (const sheet of snapshot.sheets) {
    for (const formula of sheet.formulas) {
      formulaCells.add(
        `cell:${sheet.dir}:${formula.coordinate.row - 1}:${formula.coordinate.col - 1}`,
      );
    }
  }
  return snapshot.dirty.filter((unit) => formulaCells.has(unit)).length;
}
