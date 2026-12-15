/**
 * 网格投影的反方向：**一次用户动作 → 一个事务**。
 *
 * 与 `grid-projection.ts` 是两条对称的边，但方向不同：
 * 那边是"快照 → 网格"（只读），这边是"网格上刚发生的改动 → `Transaction`"。
 *
 * 三条约束：
 * 1. **不解析、不序列化**：这里只把字面量文本包成 `Cell`，不拼 `data.tsv` 的任何一个字节。
 * 2. **一次用户动作 = 一个 `Transaction`**（`apps/ui/README.md` 的粒度约定 1）。粘贴一块 2×3 是
 *    一笔事务，不是六笔；`Document.apply` 是原子的，整笔要么全过要么整笔拒。
 * 3. **单元格类型只有一个判据**：`@sheetdown/model` 的 `isNumberLiteral`（就是 `spec/02` 的那条
 *    数字模式，`NUMBER_LITERAL_PATTERN`）。这里不重写正则、也不"看起来像数字就猜"——`data.tsv` 里
 *    `1` 与 `"1"` 字节不同，第二条判据等于静默改数据。
 */
import {
  type Cell,
  isNumberLiteral,
  numberCell,
  type Transaction,
  textCell,
} from '@sheetdown/model';

/**
 * 一块被改动的区域：左上角 `(row, col)`（0 起算，与 `SheetData` 一致）+ 现在的字面量文本。
 *
 * `values` 是**用户填进去的样子**（粘贴板里的原文），不是格式化后的显示值：
 * `001` 进来还是 `001`，落成 `number` 后字面量逐字保留。
 * 空字符串 = 这个格子被清空了 → 走 `cells.clear`，不是"写入空文本"。
 */
export interface GridEdit {
  readonly row: number;
  readonly col: number;
  /** 行可以不等长；右下角由内容的形状决定 */
  readonly values: readonly (readonly string[])[];
}

/** 一个字面量 → `Cell`。空串不是 Cell（它表达"清空"，由调用方走 `cells.clear`）。 */
export function cellFromLiteral(text: string, forceText = false): Cell {
  // 前导 `'` 的键盘转义要求"原样存成文本"：`'123` / `'+1` 虽然是数字写法，也不能落成 number。
  return !forceText && isNumberLiteral(text) ? numberCell(text) : textCell(text);
}

/** `fromGrid` 的附加口径（不影响粘贴 / 填充 / 重算这些普通路径）。 */
export interface GridEditOptions {
  /** `row:col`（0 起算）→ 这一格来自前导 `'` 的强制文本，必须落成 `text`。 */
  readonly forcedText?: ReadonlySet<string>;
}

interface Placed {
  readonly row: number;
  readonly col: number;
  readonly text: string;
}

/** 一块矩形：`(row, col)` 起、`rows × cols`，内容要么全空（清空）要么全是文本（写入）。 */
interface Block {
  readonly row: number;
  readonly col: number;
  readonly rows: number;
  readonly cols: number;
  readonly empty: boolean;
}

/** 把若干块摊平成"每个格子最终写什么"；同一格被两块覆盖时，后到的那块赢。 */
function place(edits: readonly GridEdit[]): Placed[] {
  const cells = new Map<string, Placed>();
  for (const edit of edits) {
    edit.values.forEach((line, rowOffset) => {
      line.forEach((text, colOffset) => {
        const placed: Placed = { row: edit.row + rowOffset, col: edit.col + colOffset, text };
        cells.set(`${placed.row}:${placed.col}`, placed);
      });
    });
  }
  return [...cells.values()].sort((a, b) => a.row - b.row || a.col - b.col);
}

const isEmptyText = (cell: Placed): boolean => cell.text === '';

interface Run {
  readonly row: number;
  readonly col: number;
  readonly cols: number;
  readonly empty: boolean;
}

/** 同一行里连续、且"要不要清空"一致的格子 → 一段。 */
function runsOf(placed: readonly Placed[]): Run[] {
  const runs: Run[] = [];
  for (const cell of placed) {
    const last = runs[runs.length - 1];
    if (
      last !== undefined &&
      last.row === cell.row &&
      last.col + last.cols === cell.col &&
      last.empty === isEmptyText(cell)
    ) {
      runs[runs.length - 1] = { ...last, cols: last.cols + 1 };
      continue;
    }
    runs.push({ row: cell.row, col: cell.col, cols: 1, empty: isEmptyText(cell) });
  }
  return runs;
}

/**
 * 贪心拼矩形：按行扫描，同一列区间上的同种段向上合并。于是实心的 2×3 粘贴 = **一条** `cells.set`
 * （`rows` 是 2×3）；带空格子的区块按段拆成几条 op，但仍然在**同一笔事务**里。
 */
function blocksOf(placed: readonly Placed[]): Block[] {
  const blocks: Block[] = [];
  /** 上一次出现的、还能往上接的块：key 是列区间 + 清空与否。 */
  const open = new Map<string, { block: Block; index: number }>();

  for (const run of runsOf(placed)) {
    const key = `${run.col}:${run.cols}:${String(run.empty)}`;
    const extended = open.get(key);
    if (extended !== undefined && extended.block.row + extended.block.rows === run.row) {
      const grown: Block = { ...extended.block, rows: extended.block.rows + 1 };
      blocks[extended.index] = grown;
      open.set(key, { block: grown, index: extended.index });
      continue;
    }
    const block: Block = { row: run.row, col: run.col, rows: 1, cols: run.cols, empty: run.empty };
    blocks.push(block);
    open.set(key, { block, index: blocks.length - 1 });
  }

  return blocks.sort((a, b) => a.row - b.row || a.col - b.col);
}

/**
 * 一次用户动作 → **一个** `Transaction`。
 *
 * 每个矩形是一行（或一块）连续格子，op 的顺序按左上角 `(row, col)` 升序；同一格的重复覆盖以后到的
 * 为准。空矩形走 `cells.clear`（它连带删 `formula.tsv` 的条目，`cells.set` 写空文本不会），
 * 非空矩形走 `cells.set`，单元格类型由 `cellFromLiteral` 那一处判定。
 */
export function fromGrid(
  sheet: string,
  edits: readonly GridEdit[],
  options: GridEditOptions = {},
): Transaction {
  const placed = place(edits);
  const byCell = new Map<string, Placed>(placed.map((cell) => [`${cell.row}:${cell.col}`, cell]));
  const forcedText = options.forcedText;
  const ops: Transaction['ops'][number][] = [];

  for (const block of blocksOf(placed)) {
    if (block.empty) {
      ops.push({
        op: 'cells.clear',
        sheet,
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
        const key: string = `${block.row + offset}:${block.col + column}`;
        const cell = byCell.get(key);
        line.push(cellFromLiteral(cell?.text ?? '', forcedText?.has(key) === true));
      }
      rows.push(line);
    }
    ops.push({ op: 'cells.set', sheet, row: block.row, col: block.col, rows });
  }

  return { ops };
}
