/**
 * 单元格区间 → 样式选择器字串的**唯一**构造函数。
 *
 * 为什么只能有一处：
 *
 * `style.set` / `style.clear` 收的是选择器字串。如果让每个调用方自己拼，同一个格子就会被写成
 * `B2`、`B2:B2`、甚至误写成整列 `B:B`——最后那种不是笔误，是**一次单元格级操作造成一列级后果**
 * （设计 §8.1 决定 1 要防的正是这个）。所以拼字串这件事只有这里一个实现，调用方只给行列区间。
 *
 * 形状约定：
 * - `row` / `col` 从 **0** 起算（与 `SheetData`、`cells.*` 一致），写出时 +1 变成 A1 记法；
 * - `rows` / `cols` 缺省 1；1×1 输出单格 `B2`，其余输出 `B2:C3`（左上 → 右下）；
 * - 永远是 `rect` 选择器，**永远不会**产出 `B:B` / `2:4` 这种行列级选择器。
 *
 * 输入不合法（负数、非整数、超出 Excel 上限、跨度 < 1）抛 `RangeError`：这是调用方构造错了值，
 * 不是格式问题——与仓库里其他"写不出来的值直接抛"的口径一致。
 */
import { colName } from './columns.js';
import { MAX_COLUMNS, MAX_ROWS } from './style.js';

export interface CellRange {
  /** 0 起算的行号 */
  readonly row: number;
  /** 0 起算的列号 */
  readonly col: number;
  /** 行跨度，缺省 1 */
  readonly rows?: number;
  /** 列跨度，缺省 1 */
  readonly cols?: number;
}

export function selectorForCells(range: CellRange): string {
  const rows = range.rows ?? 1;
  const cols = range.cols ?? 1;

  for (const [name, value] of [
    ['row', range.row],
    ['col', range.col],
  ] as const) {
    if (
      !Number.isInteger(value) ||
      value < 0 ||
      value >= (name === 'row' ? MAX_ROWS : MAX_COLUMNS)
    ) {
      throw new RangeError(
        `selectorForCells：${name} 越界（0 起算、整数、在 Excel 上限内）：${value}`,
      );
    }
  }
  if (!Number.isInteger(rows) || rows < 1 || !Number.isInteger(cols) || cols < 1) {
    throw new RangeError(`selectorForCells：rows / cols 必须是 ≥ 1 的整数：${rows} × ${cols}`);
  }
  if (range.row + rows > MAX_ROWS || range.col + cols > MAX_COLUMNS) {
    throw new RangeError('selectorForCells：区间超出 Excel 上限。');
  }

  // `colName` 是 1 起算的（A = 1），所以 0 起算的 `col` 要 +1。
  const from = `${colName(range.col + 1)}${range.row + 1}`;
  if (rows === 1 && cols === 1) return from;
  const to = `${colName(range.col + cols)}${range.row + rows}`;
  return `${from}:${to}`;
}
