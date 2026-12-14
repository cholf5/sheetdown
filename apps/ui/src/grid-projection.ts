/**
 * 网格投影：**快照 → 网格**，只做这一个方向。
 *
 * 三条约束（架构 §5.4）：
 * 1. 只吃快照类型，不认识 codec、不认识 `data.tsv` 的语法——这里没有一个字节的解析。
 * 2. 只有 `toGrid`；`fromGrid` 要等编辑回路，这轮没有。
 * 3. 单元格带**判别式**：`['number', '001']` 与 `['text', '123']` 是两种东西，哪怕显示出来
 *    一个是 `001`、一个是 `123`。类型这轮不参与渲染，但必须跟着走过投影——否则下一轮的
 *    `fromGrid` 只能靠"看起来像不像数字"去猜，那是第二条序列化路径（`data.tsv` 里
 *    `1` 与 `"1"` 字节不同，猜错就静默改数据）。
 */
import {
  type Cell,
  cellValue,
  type ResolvedCellStyle,
  type ResolvedSheetStyle,
  type SheetSnapshot,
} from '@sheetdown/model';

/** `[类型, 字面量文本]`。文本取 `value`，数字取原始字面量（`001` / `1.50` 逐字保留）。 */
export type GridCell = readonly [kind: Cell['kind'], text: string];

/** 冻结的前 N 行 / N 列；`0` 表示不冻结。 */
export interface GridFreeze {
  readonly rows: number;
  readonly columns: number;
}

export interface Grid {
  /** sheet 目录名（身份） */
  readonly sheet: string;
  /** 显示名：`meta.name`，缺省是目录名 */
  readonly title: string;
  /** 值矩阵；空单元格是 `['text', '']`，行可以不等长 */
  readonly rows: readonly (readonly GridCell[])[];
  readonly rowCount: number;
  readonly columnCount: number;
  /** 每列宽度（像素）；`null` = 用默认列宽 */
  readonly columnWidths: readonly (number | null)[];
  /** 每行高度（像素）；`null` = 用默认行高 */
  readonly rowHeights: readonly (number | null)[];
  /** 列是否隐藏（来自隐藏列规则；不是把宽度设成 0） */
  readonly hiddenColumns: readonly boolean[];
  readonly hiddenRows: readonly boolean[];
  /** 稀疏的单元格最终属性（key `row:col`，0 起算；含显式取消 `null`） */
  readonly cellStyles: Readonly<Record<string, ResolvedCellStyle>>;
  /**
   * 公式源原文（key `row:col`，0 起算；没有公式的格子不在表里）。
   *
   * 只用于**显示**（公式栏）与**注入引擎**（`formula.tsv` 是源、`data.tsv` 是值，spec 05 §1）。
   * 它不参与脏判定：脏是值的比较，公式条目自己的脏由主进程的 `dirtyUnits()` 报。
   */
  readonly formulas: Readonly<Record<string, string>>;
  readonly freeze: GridFreeze;
}

/** `toGrid` 需要的最小输入：快照 + 主进程算好的层叠样式。`WorkbookSnapshot` 天然满足它。 */
export interface GridSource {
  readonly sheets: readonly SheetSnapshot[];
  readonly styles: Readonly<Record<string, ResolvedSheetStyle>>;
}

/** 侧栏 / 标题用的显示名。 */
export function sheetTitle(sheet: SheetSnapshot): string {
  return sheet.meta?.name ?? sheet.dir;
}

/** `formula.tsv` 的坐标是 1 起算，网格的 key 是 0 起算：换算只在这一处做。 */
export function formulasOf(sheet: SheetSnapshot): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const formula of sheet.formulas) {
    out[`${formula.coordinate.row - 1}:${formula.coordinate.col - 1}`] = formula.source;
  }
  return out;
}

export function toGrid(source: GridSource, sheet: string): Grid {
  const found = source.sheets.find((candidate) => candidate.dir === sheet);
  if (found === undefined) {
    throw new Error(`快照里没有 sheet：${sheet}`);
  }

  const rows = found.data.map((row) => row.map((cell): GridCell => [cell.kind, cellValue(cell)]));
  const widest = rows.reduce((max, row) => Math.max(max, row.length), 0);
  const columnCount = Math.max(found.extent.cols, widest);
  const rowCount = Math.max(found.extent.rows, rows.length);
  const resolved = source.styles[sheet];
  const declaredColumns = resolved?.columnStyles ?? [];
  const declaredRows = resolved?.rowStyles ?? [];
  const columnWidths = Array.from(
    { length: columnCount },
    (_, index) => declaredColumns[index]?.width ?? null,
  );
  const hiddenColumns = Array.from(
    { length: columnCount },
    (_, index) => declaredColumns[index]?.hidden === true,
  );
  const rowHeights = Array.from(
    { length: rowCount },
    (_, index) => declaredRows[index]?.height ?? null,
  );
  const hiddenRows = Array.from(
    { length: rowCount },
    (_, index) => declaredRows[index]?.hidden === true,
  );

  return {
    sheet: found.dir,
    title: sheetTitle(found),
    rows,
    rowCount,
    columnCount,
    columnWidths,
    rowHeights,
    hiddenColumns,
    hiddenRows,
    cellStyles: resolved?.cells ?? {},
    formulas: formulasOf(found),
    freeze: {
      rows: found.meta?.freezeRows ?? 0,
      columns: found.meta?.freezeCols ?? 0,
    },
  };
}
