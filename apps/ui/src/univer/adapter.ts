/**
 * Univer 适配器：**网格 ⇄ Univer 工作簿**。两个方向，一处实现。
 *
 * 这个文件是唯一 import `@univerjs/*` 的地方，也是"外部库换掉时不牵连别处"的边界。
 * 它只吃 `Grid`（`toGrid` 的输出），不知道 workbook、codec、数据格式的存在。
 *
 * 向下的方向（`showSheet` / `sync`）：快照是唯一真相，工作簿只是它的投影。
 * 每次只挂一张 sheet，切表就是换一份工作簿——没有"第二张表在后台被改"的可能。
 *
 * 向上的方向（`onEdit`）：**一次用户动作 = 一笔事务**。边界取在"命令栈退完"这一刻：
 * Univer 的值变事件（`SheetValueChanged`，一次粘贴 / 一次清空 / 一次撤销回灌都会触发）
 * 只负责把一个动作标成"有事发生"，真正的 diff 排到同一个宏任务末尾统一算一次。
 * 于是"粘贴一块 3×4"里 Univer 发几次事件都只换来一笔事务，而不是十二笔。
 *
 * 单元格类型不在这里判断：`fromGrid` 用 `@sheetdown/model` 的 `isNumberLiteral` 落成
 * `number` / `text`。这里只负责把"改前 / 改后"的字面量文本交出去。
 */

import {
  BooleanNumber,
  HorizontalAlign,
  ICommandService,
  type IStyleData,
  RANGE_TYPE,
  VerticalAlign,
  WrapStrategy,
} from '@univerjs/core';
import { UniverSheetsCorePreset } from '@univerjs/preset-sheets-core';
import UniverPresetSheetsCoreENUS from '@univerjs/preset-sheets-core/locales/en-US';
import {
  CellValueType,
  createUniver,
  defaultTheme,
  type IWorkbookData,
  LocaleType,
  mergeLocales,
} from '@univerjs/presets';
import '@univerjs/preset-sheets-core/lib/index.css';
import type { ResolvedCellStyle, Transaction } from '@sheetdown/model';
import { selectorForColumns, selectorForRows } from '@sheetdown/model';
import { fromGrid, type GridEdit } from '../grid-edit';
import type { Grid } from '../grid-projection';
import type { StyleSelection } from '../grid-style';

const SHEET_ID = 'sheetdown-sheet';
/** 直接执行 Univer 的 mutation（不进 undo 栈）——样式同步只替代“投影”，不把样式塞进值撤销。 */
const SET_RANGE_VALUES_MUTATION = 'sheet.mutation.set-range-values';
const SET_ROW_DATA_MUTATION = 'sheet.mutation.set-row-data';
const SET_COL_DATA_MUTATION = 'sheet.mutation.set-col-data';

/**
 * Univer 自带的隐藏 / 显示行列命令：**一律关掉**。
 *
 * 它们改的是 Univer 自己的模型，不产生我们的 `Transaction`，保存时会被静默丢掉（同上一轮样式快捷键的口径）。
 * 隐藏 / 取消隐藏只走命令注册表 → `style.set`。快捷键在 window 捕获阶段就被我们吃掉了，这里再拆掉命令本身，
 * 于是“列标上的取消隐藏小箭头”这类 UI 入口也不会漏出一条第二通道。
 */
const NATIVE_VISIBILITY_COMMANDS = [
  'sheet.command.set-rows-hidden',
  'sheet.command.set-col-hidden',
  'sheet.command.set-specific-rows-visible',
  'sheet.command.set-col-visible-on-cols',
  'sheet.command.set-selected-rows-visible',
  'sheet.command.set-selected-cols-visible',
  'sheet.command.hide-row-confirm',
  'sheet.command.hide-col-confirm',
] as const;

/** 一次动作折成事务之后交给上层的回调；返回 `false` = 主进程拒了，适配器负责把网格退回原值。 */
export type EditHandler = (transaction: Transaction) => boolean | Promise<boolean>;

/** e2e 用的探针：读值、定位光标（定位不动数据）。 */
export interface SheetdownProbe {
  /** A1 记法的单元格值（Univer 的 A1 解析）；取不到返回 `null` */
  cell(a1: string): string | number | boolean | null;
  /** 该格在**投影结果**里的类型（`'number' | 'text'`）；取不到返回 `null` */
  cellType(a1: string): 'number' | 'text' | null;
  /**
   * 该格在 Univer 上实际生效的样式（`FRange.getCellStyle()` → `TextStyleValue.getValue()`）。
   * 没有样式返回 `null`；显式取消的格子仍有样式对象（例如 `{ bl: 0 }`）。
   */
  cellStyle(a1: string): Record<string, unknown> | null;
  /** 列是否处于 Univer 的隐藏状态（`ColumnManager.getColVisible`，不是宽度为 0） */
  columnHidden(index: number): boolean;
  rowHidden(index: number): boolean;
  rowHeight(index: number): number;
  columnWidth(index: number): number;
  /** 当前挂着的 sheet 目录名 */
  sheet(): string | null;
  rowCount(): number;
  /** 实际生效的冻结（读的是 Univer 的状态，不是我们的意图） */
  freeze(): { rows: number; columns: number };
  /** 把光标放到某个格子上（等价于点它一下）；**不写任何值** */
  select(a1: string): boolean;
  /**
   * 选中整列 / 整行（0 起算），选中行 / 列类型的选区，不是矩形。
   *
   * 存在的原因只有一个：被隐藏的列宽为 0，鼠标点不到它，而“取消隐藏”作用于选区。
   */
  selectColumns(from: number, count: number): boolean;
  selectRows(from: number, count: number): boolean;
  /** 当前工作簿对象 id（e2e 用它断言“没有重建”） */
  workbookId(): string | null;
  /** 当前选区（读 Univer 的选择模型，含整行/整列/整表类型） */
  selection(): SheetdownSelection | null;
  /**
   * Univer 自带的隐藏 / 显示行列命令是否还在。e2e 靠它钉住“没有第二条通道”：
   * 那些命令只改 Univer 自己的模型，不产生我们的 Transaction。
   */
  hasNativeVisibilityCommands(): boolean;
  /** 到目前为止向主进程交过多少笔事务（e2e 靠它断言“一次动作 = 一笔”） */
  transactions(): number;
}

export interface SheetdownSelection extends StyleSelection {
  /** Univer 的 A1 记法，如 `B2` / `B2:C3` */
  readonly a1: string;
}

export interface GridAdapter {
  /**
   * 把一份网格投影到界面上。同一张表、同一份形状就就地同步值与样式（不重建工作簿，保住选区与
   * 正在编辑的格子）；换表 / 换 workbook / 形状变了才重建。
   */
  project(grid: Grid): void;
  /** 当前选区；没有选区或还没挂表返回 `null` */
  selection(): StyleSelection | null;
  /**
   * 选中整列 / 整行（0 起算），选成行 / 列类型的选区。
   *
   * 只为一个场景存在：隐藏的列宽为 0、点不到，而“取消隐藏”作用于选区——
   * “已隐藏”提示条就用这两个方法把隐藏范围重新选中。
   */
  selectColumns(from: number, count: number): boolean;
  selectRows(from: number, count: number): boolean;
  /** 注册"一次动作 → 一笔事务"的回调；重复注册替换旧的 */
  onEdit(handler: EditHandler): void;
  /** 公式编辑这轮不做：用户敲进来的 `=…` 不进事务，只用这句话告诉他为什么 */
  onNotice(listener: (message: string) => void): void;
  dispose(): void;
}

function toUniverStyle(style: ResolvedCellStyle): IStyleData {
  const out: IStyleData = {};
  // 布尔取消值写成 0 而不是省略：格子依然带着样式对象，读出来是“没有 bold”而不是“没读到样式”。
  if (style.bold !== undefined) {
    out.bl = style.bold === true ? BooleanNumber.TRUE : BooleanNumber.FALSE;
  }
  if (style.italic !== undefined) {
    out.it = style.italic === true ? BooleanNumber.TRUE : BooleanNumber.FALSE;
  }
  if (style.underline !== undefined) {
    out.ul = { s: style.underline === true ? BooleanNumber.TRUE : BooleanNumber.FALSE };
  }
  if (style.strike !== undefined) {
    out.st = { s: style.strike === true ? BooleanNumber.TRUE : BooleanNumber.FALSE };
  }
  if (style.wrap !== undefined) {
    out.tb = style.wrap === true ? WrapStrategy.WRAP : WrapStrategy.OVERFLOW;
  }
  if (style.size !== undefined && style.size !== null) {
    out.fs = style.size;
  }
  if (style.color !== undefined) {
    out.cl = style.color === null ? null : { rgb: style.color };
  }
  if (style.bg !== undefined) {
    out.bg = style.bg === null ? null : { rgb: style.bg };
  }
  if (style.align !== undefined) {
    out.ht =
      style.align === null
        ? HorizontalAlign.UNSPECIFIED
        : style.align === 'left'
          ? HorizontalAlign.LEFT
          : style.align === 'center'
            ? HorizontalAlign.CENTER
            : HorizontalAlign.RIGHT;
  }
  if (style.valign !== undefined) {
    out.vt =
      style.valign === null
        ? VerticalAlign.UNSPECIFIED
        : style.valign === 'top'
          ? VerticalAlign.TOP
          : style.valign === 'middle'
            ? VerticalAlign.MIDDLE
            : VerticalAlign.BOTTOM;
  }
  return out;
}

interface WritableCell {
  v?: string;
  t?: CellValueType;
  s?: string;
}

function toWorkbookData(grid: Grid, index: number): Partial<IWorkbookData> {
  const styles: Record<string, IStyleData> = {};
  const styleIds = new Map<string, string>();
  let styleCount = 0;
  const styleIdOf = (style: ResolvedCellStyle): string | undefined => {
    const data = toUniverStyle(style);
    if (Object.keys(data).length === 0) return undefined;
    const key = JSON.stringify(data);
    const existing = styleIds.get(key);
    if (existing !== undefined) return existing;
    const id = `sd-style-${++styleCount}`;
    styleIds.set(key, id);
    styles[id] = data;
    return id;
  };

  const rowCount = Math.max(grid.rowCount, 1);
  const columnCount = Math.max(grid.columnCount, 1);
  const cellData: Record<number, Record<number, WritableCell>> = {};
  grid.rows.forEach((row, rowIndex) => {
    const line: Record<number, WritableCell> = {};
    row.forEach(([, text], columnIndex) => {
      if (text === '') return;
      // 一律按字符串落格：显示与 `data.tsv` 的字面量逐字一致。类型字段留在 `GridCell` 里
      // 跟着走（`fromGrid` 要用），但不据此做数字格式。
      line[columnIndex] = { v: text, t: CellValueType.STRING };
    });
    if (Object.keys(line).length > 0) cellData[rowIndex] = line;
  });

  // 层叠结果直接按格写入；空格子有背景色 / 边框样式的也要建 cellData 条目。
  for (const [key, style] of Object.entries(grid.cellStyles)) {
    const [rowText = '-1', colText = '-1'] = key.split(':');
    const row = Number(rowText);
    const col = Number(colText);
    if (row < 0 || col < 0 || row >= rowCount || col >= columnCount) continue;
    const styleId = styleIdOf(style);
    if (styleId === undefined) continue;
    const line = cellData[row] ?? {};
    const existing = line[col];
    line[col] = existing === undefined ? { s: styleId } : { ...existing, s: styleId };
    cellData[row] = line;
  }

  const columnData: Record<number, { w?: number; hd?: BooleanNumber }> = {};
  grid.columnWidths.forEach((width, columnIndex) => {
    if (width === null) return;
    const entry = columnData[columnIndex] ?? {};
    entry.w = width;
    columnData[columnIndex] = entry;
  });
  grid.hiddenColumns.forEach((hidden, columnIndex) => {
    if (!hidden) return;
    const entry = columnData[columnIndex] ?? {};
    entry.hd = BooleanNumber.TRUE;
    columnData[columnIndex] = entry;
  });

  const rowData: Record<number, { h?: number; hd?: BooleanNumber }> = {};
  grid.rowHeights.forEach((height, rowIndex) => {
    if (height === null) return;
    const entry = rowData[rowIndex] ?? {};
    entry.h = height;
    rowData[rowIndex] = entry;
  });
  grid.hiddenRows.forEach((hidden, rowIndex) => {
    if (!hidden) return;
    const entry = rowData[rowIndex] ?? {};
    entry.hd = BooleanNumber.TRUE;
    rowData[rowIndex] = entry;
  });

  return {
    id: `sheetdown-${index}`,
    name: grid.title,
    sheetOrder: [SHEET_ID],
    styles,
    sheets: {
      [SHEET_ID]: {
        id: SHEET_ID,
        name: grid.title,
        rowCount,
        columnCount,
        cellData,
        rowData,
        columnData,
        freeze: {
          xSplit: grid.freeze.columns,
          ySplit: grid.freeze.rows,
          startColumn: grid.freeze.columns,
          startRow: grid.freeze.rows,
        },
        defaultColumnWidth: 96,
        defaultRowHeight: 26,
      },
    },
  };
}

/** Univer 的原始值 → 字面量文本。空 / `null` 一律是 `''`（= 这一格没有内容）。 */
function literalOf(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value);
}

function matrixOf(grid: Grid): string[][] {
  return grid.rows.map((row) => row.map(([, text]) => text));
}

/** 一张表按 `rows × cols` 铺开的文本矩阵（缺的补 `''`）。 */
function sized(
  rows: readonly (readonly string[])[],
  rowCount: number,
  colCount: number,
): string[][] {
  return Array.from({ length: rowCount }, (_, row) =>
    Array.from({ length: colCount }, (_, column) => rows[row]?.[column] ?? ''),
  );
}

/**
 * 改前 / 改后 → 若干块改动（每块是同一行里连续的一串格子）。
 *
 * 按"同一行里连续且都变了"切块，于是下面两件事同时成立：一次撤销回灌把十格改回原样是**一批块**，
 * 但它们进的是同一笔事务；而"没变的格子"永远不进块，不会把整张表当成改动写回去。
 */
function diffEdits(
  before: readonly (readonly string[])[],
  after: readonly (readonly string[])[],
): GridEdit[] {
  const edits: GridEdit[] = [];
  const rowCount = Math.max(before.length, after.length);
  for (let row = 0; row < rowCount; row += 1) {
    const oldLine = before[row] ?? [];
    const newLine = after[row] ?? [];
    const colCount = Math.max(oldLine.length, newLine.length);
    let col = 0;
    while (col < colCount) {
      const changed = (oldLine[col] ?? '') !== (newLine[col] ?? '');
      if (!changed) {
        col += 1;
        continue;
      }
      const start = col;
      const values: string[] = [];
      while (col < colCount && (oldLine[col] ?? '') !== (newLine[col] ?? '')) {
        values.push(newLine[col] ?? '');
        col += 1;
      }
      edits.push({ row, col: start, values: [values] });
    }
  }
  return edits;
}

export function createGridAdapter(container: HTMLElement): GridAdapter {
  const { univerAPI } = createUniver({
    locale: LocaleType.EN_US,
    locales: { [LocaleType.EN_US]: mergeLocales(UniverPresetSheetsCoreENUS) },
    theme: defaultTheme,
    presets: [
      UniverSheetsCorePreset({
        container,
        header: false,
        toolbar: false,
        footer: false,
        contextMenu: false,
        formulaBar: false,
      }),
    ],
  });

  let shown: Grid | null = null;
  /** 决定“重建还是就地同步”的那一半身份：只有换表 / 换形状 / 冻结变了才重建；样式与列宽都就地同步。 */
  let shownKey = '';
  /** 我们最后一次认可的文本矩阵（改前的样子）；每次动作结束后前进。 */
  let baseline: string[][] = [];
  let counter = 0;
  let transactionCount = 0;
  let muted = false;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let handler: EditHandler | null = null;
  let notice: ((message: string) => void) | null = null;
  const listeners: (() => void)[] = [];

  const probe: SheetdownProbe = {
    cell(a1) {
      const workbook = univerAPI.getActiveWorkbook();
      if (workbook === null) return null;
      const range = workbook.getActiveSheet()?.getRange(a1);
      return range?.getValue() ?? null;
    },
    cellType(a1) {
      const workbook = univerAPI.getActiveWorkbook();
      const range = workbook?.getActiveSheet()?.getRange(a1);
      if (shown === null || range === undefined) return null;
      const cell = shown.rows[range.getRow()]?.[range.getColumn()];
      return cell === undefined ? null : cell[0];
    },
    cellStyle(a1) {
      const range = univerAPI.getActiveWorkbook()?.getActiveSheet()?.getRange(a1);
      if (range === undefined) return null;
      const style = range.getCellStyle();
      return style === null ? null : (style.getValue() as Record<string, unknown>);
    },
    columnHidden(columnIndex) {
      const worksheet = univerAPI.getActiveWorkbook()?.getActiveSheet()?.getSheet();
      if (worksheet === undefined) return false;
      return !worksheet.getColumnManager().getColVisible(columnIndex);
    },
    rowHidden(rowIndex) {
      const worksheet = univerAPI.getActiveWorkbook()?.getActiveSheet()?.getSheet();
      if (worksheet === undefined) return false;
      return !worksheet.getRowRawVisible(rowIndex);
    },
    rowHeight(rowIndex) {
      const sheet = univerAPI.getActiveWorkbook()?.getActiveSheet();
      return sheet?.getRowHeight(rowIndex) ?? 0;
    },
    columnWidth(columnIndex) {
      const sheet = univerAPI.getActiveWorkbook()?.getActiveSheet();
      return sheet?.getColumnWidth(columnIndex) ?? 0;
    },
    sheet: () => shown?.sheet ?? null,
    rowCount() {
      const workbook = univerAPI.getActiveWorkbook();
      if (workbook === null) return 0;
      return workbook.getActiveSheet()?.getMaxRows() ?? 0;
    },
    freeze() {
      const workbook = univerAPI.getActiveWorkbook();
      const freeze = workbook?.getActiveSheet()?.getFreeze();
      return { rows: freeze?.ySplit ?? 0, columns: freeze?.xSplit ?? 0 };
    },
    select(a1) {
      const range = univerAPI.getActiveWorkbook()?.getActiveSheet()?.getRange(a1);
      if (range === undefined) return false;
      range.activate();
      return true;
    },
    selectColumns: (from, count) => selectLines('columns', from, count),
    selectRows: (from, count) => selectLines('rows', from, count),
    workbookId: () => univerAPI.getActiveWorkbook()?.getId() ?? null,
    selection: () => activeSelectionInfo(),
    hasNativeVisibilityCommands() {
      const fWorksheet = univerAPI.getActiveWorkbook()?.getActiveSheet();
      if (fWorksheet === undefined) return false;
      const commands = fWorksheet.getInject().get(ICommandService);
      return NATIVE_VISIBILITY_COMMANDS.some((id) => commands.hasCommand(id));
    },
    transactions: () => transactionCount,
  };
  window.sheetdownProbe = probe;

  /**
   * 选中整行 / 整列：`B:C` / `2:4` 本身就是行 / 列区间的 A1 写法，而且与 `style.set` 用的是同一个
   * 构造函数，所以“选中的东西”和“写进 style.css 的东西”不会对不上。
   */
  function selectLines(kind: 'rows' | 'columns', from: number, count: number): boolean {
    const sheet = univerAPI.getActiveWorkbook()?.getActiveSheet();
    if (sheet === undefined) return false;
    let notation: string;
    try {
      notation =
        kind === 'rows' ? selectorForRows({ from, count }) : selectorForColumns({ from, count });
    } catch {
      return false;
    }
    sheet.getRange(notation).activate();
    return true;
  }

  /** 读当前选区：整行 / 整列 / 整表由 rangeType 判定，不靠尺寸猜。 */
  function activeSelectionInfo(): SheetdownSelection | null {
    const worksheet = univerAPI.getActiveWorkbook()?.getActiveSheet();
    if (worksheet === undefined) return null;
    const selected = worksheet.getSelection()?.getActiveRange() ?? worksheet.getActiveRange();
    if (selected === null || selected === undefined) return null;
    const range = selected.getRange();
    const rangeType = range.rangeType ?? RANGE_TYPE.NORMAL;
    const kind: StyleSelection['kind'] =
      rangeType === RANGE_TYPE.ROW
        ? 'rows'
        : rangeType === RANGE_TYPE.COLUMN
          ? 'columns'
          : rangeType === RANGE_TYPE.ALL
            ? 'all'
            : 'cells';
    return {
      kind,
      row: range.startRow,
      col: range.startColumn,
      rows: range.endRow - range.startRow + 1,
      cols: range.endColumn - range.startColumn + 1,
      a1: selected.getA1Notation(),
    };
  }

  /** 直接执行 Univer mutation：走 onCommandExecuted（会重绘），但不进 undo 栈。 */
  function executeMutation(id: string, params: Record<string, unknown>): void {
    const fWorksheet = univerAPI.getActiveWorkbook()?.getActiveSheet();
    if (fWorksheet === undefined) return;
    const worksheet = fWorksheet.getSheet();
    const commands = fWorksheet.getInject().get(ICommandService);
    commands.syncExecuteCommand(id, {
      unitId: worksheet.getUnitId(),
      subUnitId: worksheet.getSheetId(),
      ...params,
    });
  }

  /** 拿掉 Univer 自带的隐藏 / 显示行列命令（建工作簿时一次，重复调用幂等）。 */
  function disableNativeVisibilityCommands(): void {
    const fWorksheet = univerAPI.getActiveWorkbook()?.getActiveSheet();
    if (fWorksheet === undefined) return;
    const commands = fWorksheet.getInject().get(ICommandService);
    for (const id of NATIVE_VISIBILITY_COMMANDS) commands.unregisterCommand(id);
  }

  type RowMutation = { h?: number | undefined; hd?: BooleanNumber | undefined };
  type ColumnMutation = { w?: number | undefined; hd?: BooleanNumber | undefined };

  /** 把样式 / 行高隐藏 / 列宽隐藏的差异就地推给 Univer（不 dispose、不重建）。 */
  function syncPresentation(previous: Grid, next: Grid): void {
    const cellValue: Record<number, Record<number, { s: IStyleData | null }>> = {};
    const keys = new Set([...Object.keys(previous.cellStyles), ...Object.keys(next.cellStyles)]);
    for (const key of keys) {
      const before = previous.cellStyles[key];
      const after = next.cellStyles[key];
      if (JSON.stringify(before ?? null) === JSON.stringify(after ?? null)) continue;
      const [rowText = '-1', colText = '-1'] = key.split(':');
      const row = Number(rowText);
      const col = Number(colText);
      if (row < 0 || col < 0) continue;
      const mapped = after === undefined ? {} : toUniverStyle(after);
      const style = Object.keys(mapped).length === 0 ? null : mapped;
      const line = cellValue[row] ?? {};
      line[col] = { s: style };
      cellValue[row] = line;
    }
    if (Object.keys(cellValue).length > 0) {
      executeMutation(SET_RANGE_VALUES_MUTATION, { cellValue, isOverrideStyle: true });
    }

    const rowData: Record<number, RowMutation | null> = {};
    const rowCount = Math.max(
      previous.rowHeights.length,
      next.rowHeights.length,
      previous.hiddenRows.length,
      next.hiddenRows.length,
    );
    for (let row = 0; row < rowCount; row += 1) {
      const oldHeight = previous.rowHeights[row] ?? null;
      const newHeight = next.rowHeights[row] ?? null;
      const oldHidden = previous.hiddenRows[row] ?? false;
      const newHidden = next.hiddenRows[row] ?? false;
      if (oldHeight === newHeight && oldHidden === newHidden) continue;
      rowData[row] =
        newHeight === null && !newHidden
          ? null
          : {
              h: newHeight === null ? undefined : newHeight,
              hd: newHidden ? BooleanNumber.TRUE : undefined,
            };
    }
    if (Object.keys(rowData).length > 0) {
      executeMutation(SET_ROW_DATA_MUTATION, { rowData });
    }

    const columnData: Record<number, ColumnMutation | null> = {};
    const columnCount = Math.max(
      previous.columnWidths.length,
      next.columnWidths.length,
      previous.hiddenColumns.length,
      next.hiddenColumns.length,
    );
    for (let col = 0; col < columnCount; col += 1) {
      const oldWidth = previous.columnWidths[col] ?? null;
      const newWidth = next.columnWidths[col] ?? null;
      const oldHidden = previous.hiddenColumns[col] ?? false;
      const newHidden = next.hiddenColumns[col] ?? false;
      if (oldWidth === newWidth && oldHidden === newHidden) continue;
      columnData[col] =
        newWidth === null && !newHidden
          ? null
          : {
              w: newWidth === null ? undefined : newWidth,
              hd: newHidden ? BooleanNumber.TRUE : undefined,
            };
    }
    if (Object.keys(columnData).length > 0) {
      executeMutation(SET_COL_DATA_MUTATION, { columnData });
    }
  }

  /** 把值写回网格（`muted` 期间不会反过来触发一次事务）。 */
  function writeValues(values: readonly (readonly string[])[]): void {
    const sheet = univerAPI.getActiveWorkbook()?.getActiveSheet();
    if (sheet === undefined) return;
    const rows = values.length;
    const cols = values.reduce((max, line) => Math.max(max, line.length), 0);
    if (rows === 0 || cols === 0) return;
    muted = true;
    try {
      sheet
        .getRange(0, 0, rows, cols)
        .setValues(values.map((line) => Array.from({ length: cols }, (_, i) => line[i] ?? '')));
    } finally {
      muted = false;
    }
  }

  /** 当前网格里的文本矩阵（按基线的形状读，超出的格子本来就不在投影里）。 */
  function readValues(): string[][] {
    const sheet = univerAPI.getActiveWorkbook()?.getActiveSheet();
    if (sheet === undefined) return baseline;
    const rows = Math.max(baseline.length, 1);
    const cols = Math.max(
      baseline.reduce((max, line) => Math.max(max, line.length), 0),
      1,
    );
    const values = sheet.getRange(0, 0, rows, cols).getValues();
    return sized(
      values.map((line) => line.map((value) => literalOf(value))),
      rows,
      cols,
    );
  }

  function flush(): void {
    flushTimer = null;
    if (muted || shown === null || handler === null) return;
    const current = readValues();
    const edits = diffEdits(baseline, current);
    if (edits.length === 0) return;

    // 公式编辑下一轮才做：`=…` 不进事务，值退回原样并说一句人话，绝不把公式写成文本存盘。
    const formula = edits.some((edit) =>
      (edit.values[0] ?? []).some((text) => text.trimStart().startsWith('=')),
    );
    if (formula) {
      notice?.('公式编辑下一轮再做；这一笔没有写入。');
      writeValues(baseline);
      return;
    }

    const transaction = fromGrid(shown.sheet, edits);
    transactionCount += 1;
    const previous = baseline;
    baseline = current;
    void Promise.resolve(handler(transaction)).then((accepted) => {
      // 主进程拒了这笔（校验没过）：快照没变，网格退回原值，别让界面显示一个不存在的事实。
      if (!accepted) {
        baseline = previous;
        writeValues(previous);
      }
    });
  }

  function schedule(): void {
    if (muted || flushTimer !== null) return;
    // 0ms 宏任务：Univer 一个动作可能发多次值变事件（撤销会回灌多块），排到栈退完之后统一算一次。
    flushTimer = setTimeout(flush, 0);
  }

  return {
    project(grid: Grid): void {
      const key = projectionKey(grid);
      if (shown === null || key !== shownKey) {
        rebuild(grid, key);
        return;
      }
      sync(grid);
    },
    selection(): StyleSelection | null {
      const info = activeSelectionInfo();
      if (info === null) return null;
      return {
        kind: info.kind,
        row: info.row,
        col: info.col,
        rows: info.rows,
        cols: info.cols,
      };
    },
    selectColumns(from: number, count: number): boolean {
      return selectLines('columns', from, count);
    },
    selectRows(from: number, count: number): boolean {
      return selectLines('rows', from, count);
    },
    onEdit(next: EditHandler): void {
      handler = next;
    },
    onNotice(listener: (message: string) => void): void {
      notice = listener;
    },
    dispose(): void {
      if (flushTimer !== null) clearTimeout(flushTimer);
      flushTimer = null;
      for (const dispose of listeners.splice(0)) dispose();
      univerAPI.getActiveWorkbook()?.dispose();
      shown = null;
      shownKey = '';
    },
  };

  function projectionKey(grid: Grid): string {
    // 样式、行高、隐藏、列宽都不参与重建判定：它们走 sync 就地增量推给 Univer。
    return [
      grid.sheet,
      grid.title,
      grid.freeze.rows,
      grid.freeze.columns,
      grid.rowCount,
      grid.columnCount,
    ].join('|');
  }

  /** 换表 / 换形状：整份重建。重建之后这一份网格就是基线。 */
  function rebuild(grid: Grid, key: string): void {
    univerAPI.getActiveWorkbook()?.dispose();
    const workbook = univerAPI.createWorkbook(toWorkbookData(grid, ++counter));
    workbook.setEditable(true);
    disableNativeVisibilityCommands();
    shown = grid;
    shownKey = key;
    baseline = sized(matrixOf(grid), Math.max(grid.rowCount, 1), Math.max(grid.columnCount, 1));
    for (const dispose of listeners.splice(0)) dispose();
    // 值变事件只负责“把这次动作标成有事发生”，真正的 diff 排到栈退完之后算一次。
    const subscription = univerAPI.addEvent(univerAPI.Event.SheetValueChanged, () => schedule());
    listeners.push(() => subscription.dispose());
  }

  /** 同一张表、同一形状：只推变了的值与样式（含隐藏 / 宽高），不 dispose 工作表。 */
  function sync(grid: Grid): void {
    const previous = shown;
    shown = grid;
    const next = sized(matrixOf(grid), Math.max(grid.rowCount, 1), Math.max(grid.columnCount, 1));
    const current = readValues();
    const changed = diffEdits(current, next).length > 0;
    baseline = next;
    if (changed) writeValues(next);
    if (previous !== null) {
      muted = true;
      try {
        syncPresentation(previous, grid);
      } finally {
        muted = false;
      }
    }
  }
}
