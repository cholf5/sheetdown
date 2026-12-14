/**
 * 网格投影：**快照 → 网格**，只做这一个方向。
 *
 * 三条约束（架构 §5.4）：
 * 1. 只吃快照类型，不认识 codec、不认识 `data.tsv` 的语法——这里没有一个字节的解析。
 * 2. 只有 `toGrid`；`fromGrid` 要等编辑回路，这轮没有。
 * 3. 单元格一律投影成**字符串**：数字取原始字面量（`001` 不会被吃成 `1`），
 *    数字类型 / 数字格式随"样式渲染下一轮"一起做。
 */
import { cellValue, type SheetSnapshot } from '@sheetdown/model';

export interface Grid {
  /** sheet 目录名（身份） */
  readonly sheet: string;
  /** 显示名：`meta.name`，缺省是目录名 */
  readonly title: string;
  /** 值矩阵；空单元格是 `''`，行可以不等长 */
  readonly rows: readonly (readonly string[])[];
  readonly rowCount: number;
  readonly columnCount: number;
  /** 每列宽度（像素）；`null` = 用默认列宽 */
  readonly columnWidths: readonly (number | null)[];
}

/** `toGrid` 需要的最小输入：快照 + 主进程算好的列宽。`WorkbookSnapshot` 天然满足它。 */
export interface GridSource {
  readonly sheets: readonly SheetSnapshot[];
  readonly columnWidths: Readonly<Record<string, readonly (number | null)[]>>;
}

/** 侧栏 / 标题用的显示名。 */
export function sheetTitle(sheet: SheetSnapshot): string {
  return sheet.meta?.name ?? sheet.dir;
}

export function toGrid(source: GridSource, sheet: string): Grid {
  const found = source.sheets.find((candidate) => candidate.dir === sheet);
  if (found === undefined) {
    throw new Error(`快照里没有 sheet：${sheet}`);
  }

  const rows = found.data.map((row) => row.map((cell) => cellValue(cell)));
  const widest = rows.reduce((max, row) => Math.max(max, row.length), 0);
  const columnCount = Math.max(found.extent.cols, widest);
  const declared = source.columnWidths[sheet] ?? [];
  const columnWidths = Array.from({ length: columnCount }, (_, index) => declared[index] ?? null);

  return {
    sheet: found.dir,
    title: sheetTitle(found),
    rows,
    rowCount: Math.max(found.extent.rows, rows.length),
    columnCount,
    columnWidths,
  };
}
