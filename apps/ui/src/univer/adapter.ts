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
  CommandType,
  CustomCommandExecutionError,
  Direction,
  DOCS_NORMAL_EDITOR_UNIT_ID_KEY,
  HorizontalAlign,
  ICommandService,
  type IStyleData,
  IUndoRedoService,
  RANGE_TYPE,
  VerticalAlign,
  WrapStrategy,
} from '@univerjs/core';
import {
  CalculationMode,
  IEditorBridgeService,
  IEditorService,
  LexerTreeBuilder,
  SheetsSelectionsService,
  serializeRange,
  serializeRangeWithSheet,
  UniverSheetsCorePreset,
} from '@univerjs/preset-sheets-core';
import UniverPresetSheetsCoreENUS from '@univerjs/preset-sheets-core/locales/en-US';
import {
  CellValueType,
  createUniver,
  defaultTheme,
  type IWorkbookData,
  type IWorksheetData,
  LocaleType,
  mergeLocales,
} from '@univerjs/presets';
import { t } from '../../../desktop/src/shared/i18n';
import '@univerjs/preset-sheets-core/lib/index.css';
import type { ResolvedCellStyle, Transaction } from '@sheetdown/model';
import { selectorForColumns, selectorForRows } from '@sheetdown/model';
import { fromGrid, type GridEdit } from '../grid-edit';
import { a1Of, type CellRect, type FillProblem, fillTransaction, planFill } from '../grid-fill';
import { isRowHidden } from '../grid-filter';
import {
  formulaEdits,
  isFormulaErrorValue,
  type RecalcResult,
  recalcResult,
} from '../grid-formula';
import {
  type FormulaInputProblem,
  formulaProblemMessage,
  inputProblemIn,
  isForcedTextInput,
} from '../grid-formula-input';
import { engineValueKind, type Grid, type GridCell } from '../grid-projection';
import type { ResizeAxis, ResizeRequest } from '../grid-resize';
import type { StyleSelection } from '../grid-style';
import { ZOOM_MAX_RATIO, ZOOM_MIN_RATIO } from '../grid-zoom';

const SHEET_ID = 'sheetdown-sheet';
/** 直接执行 Univer 的 mutation（不进 undo 栈）——样式同步只替代“投影”，不把样式塞进值撤销。 */
const SET_RANGE_VALUES_MUTATION = 'sheet.mutation.set-range-values';
/**
 * 编辑器提交值的**命令**（不是上面那个 mutation）。
 *
 * 用户按 Enter 之后引擎发的就是它：`value` 里带 `{f: '=A2*2'}`——也就是说"`=` 开头走公式命令"
 * 本来就是引擎的行为，我们要做的是**在它落地前把不合法的公式拦下**（`=`、`=A2*`），
 * 以及把 `'=…` 这种"我要的是文本"的输入退回普通值。
 */
const SET_RANGE_VALUES_COMMAND = 'sheet.command.set-range-values';
/** `Delete` / 清空走的命令：它没有 `value`，意图只能从 ranges 来。 */
const CLEAR_SELECTION_CONTENT_COMMAND = 'sheet.command.clear-selection-content';
/**
 * 拖拽填充落点命令：`{unitId, subUnitId, sourceRange, targetRange}`（targetRange 是拖拽覆盖的并集，含源）。
 * 在 beforeCommandExecuted 里接管：取消引擎自己的填充 / 序列推断 / 样式复制，改由我们提交一笔事务。
 */
const AUTO_FILL_COMMAND = 'sheet.command.auto-fill';
/** 引擎的插行 / 删行 / 插列 / 删列落点命令（所有入口最终都汇到这四条）。在 beforeCommandExecuted 里接管。 */
const INSERT_ROW_BY_RANGE_COMMAND = 'sheet.command.insert-row-by-range';
const REMOVE_ROW_BY_RANGE_COMMAND = 'sheet.command.remove-row-by-range';
const INSERT_COL_BY_RANGE_COMMAND = 'sheet.command.insert-col-by-range';
const REMOVE_COL_BY_RANGE_COMMAND = 'sheet.command.remove-col-by-range';
const LINE_COMMANDS: ReadonlySet<string> = new Set([
  INSERT_ROW_BY_RANGE_COMMAND,
  REMOVE_ROW_BY_RANGE_COMMAND,
  INSERT_COL_BY_RANGE_COMMAND,
  REMOVE_COL_BY_RANGE_COMMAND,
]);
/**
 * 引擎自带的冻结命令 / mutation：**接管掉**（与行列插删同一条形状）。
 *
 * 它们直接改 Univer 自己的冻结模型，不产生我们的 `Transaction`，保存时会被静默丢掉；
 * 而且 sheets-ui 的「冻结行 / 列 / 首行 / 首列」命令是绕过 `sheet.command.set-frozen`
 * 直接执行 mutation 的，所以 mutation 也要拦。接管后统一折成 `meta.set`（freezeRows / freezeCols）。
 */
const SET_FROZEN_COMMAND = 'sheet.command.set-frozen';
const CANCEL_FROZEN_COMMAND = 'sheet.command.cancel-frozen';
const SET_FROZEN_MUTATION = 'sheet.mutation.set-frozen';
const FREEZE_COMMANDS: ReadonlySet<string> = new Set([
  SET_FROZEN_COMMAND,
  CANCEL_FROZEN_COMMAND,
  SET_FROZEN_MUTATION,
]);
const UNDO_COMMAND = 'univer.command.undo';
const REDO_COMMAND = 'univer.command.redo';
/**
 * 引擎自己的剪贴板命令（右键菜单只转交，不另写剪贴板实现）。
 *
 * 复制 / 剪切读写系统剪贴板；粘贴由引擎的剪贴板管线落成 `sheet.mutation.set-range-values`，
 * 公式闸门在 mutation 层拦（见 `installFormulaGuard`）。
 */
const COPY_COMMAND = 'univer.command.copy';
const CUT_COMMAND = 'univer.command.cut';
const PASTE_COMMAND = 'univer.command.paste';
/**
 * 宽高 / 隐藏用引擎自己的 mutation，**不能用** `set-row-data` / `set-col-data`。
 *
 * 判据在 `COMMAND_LISTENER_SKELETON_CHANGE`（骨架重算）与 `COMMAND_LISTENER_VALUE_CHANGE`
 * （只重画值）两张表里：`set-*-data` 属于后者，骨架是脏的却不会重算——列宽在画布上不生效，
 * 连引擎的拉伸手柄都停在旧位置（下一笔拖拽抓不到）。宽高的数字与隐藏都在前一张表里。
 */
const SET_ROW_HEIGHT_MUTATION = 'sheet.mutation.set-worksheet-row-height';
const SET_COL_WIDTH_MUTATION = 'sheet.mutation.set-worksheet-col-width';
const SET_ROW_HIDDEN_MUTATION = 'sheet.mutation.set-row-hidden';
const SET_ROW_VISIBLE_MUTATION = 'sheet.mutation.set-row-visible';
const SET_COL_HIDDEN_MUTATION = 'sheet.mutation.set-col-hidden';
const SET_COL_VISIBLE_MUTATION = 'sheet.mutation.set-col-visible';
/** 默认列宽 / 行高（像素）。建表与“回到默认”共用，只写一处。 */
const DEFAULT_COLUMN_WIDTH = 96;
const DEFAULT_ROW_HEIGHT = 26;
/** 判定公式语法的那一个 lexer（引擎自己算的时候用的是同一个）。 */
const formulaSyntax = new LexerTreeBuilder();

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

/**
 * 引擎的拖拽落点命令：**接管掉**，它们撑到真实宽度/高度就完事了，而宽度 / 高度是 `style.css` 的事。
 *
 * 拖拽本身（手柄、幽灵线、Esc 前的预览）仍然由引擎画——它在 pointerup 时只丢出**一条**命令：
 * `DeltaColumnWidthCommand{deltaX, anchorCol}` / `DeltaRowHeightCommand{deltaY, anchorRow}`。
 * 接管这两条之后：拖拽期间 0 事务（引擎也没机会自己改一遍），松手才有我们那一笔 `style.set`。
 */
const RESIZE_COMMANDS = {
  columns: 'sheet.command.delta-column-width',
  rows: 'sheet.command.delta-row-height',
} as const;

/** 一次动作折成事务之后交给上层的回调；返回 `false` = 主进程拒了，适配器负责把网格退回原值。 */
export type EditHandler = (transaction: Transaction) => boolean | Promise<boolean>;

/** 松手那次拖拽：折成事务的活在上层（`grid-resize.ts` 是纯函数）。 */
export type ResizeHandler = (request: ResizeRequest) => void;

/** 一次引擎行列插入 / 删除命令（已换算成 0 起算的 at 与 count）。 */
export interface LineCommandRequest {
  readonly sheet: string;
  readonly axis: 'row' | 'col';
  readonly kind: 'insert' | 'delete';
  readonly at: number;
  readonly count: number;
}

export type RowCommandRequest = LineCommandRequest;

/** 行列命令交给上层折成 rows.* / cols.* 事务；返回 false = 主进程拒绝了。 */
export type LineCommandHandler = (request: LineCommandRequest) => boolean | Promise<boolean>;
export type RowCommandHandler = LineCommandHandler;

/** 一次引擎冻结命令（已折成冻结行 / 列数；`null` = 不冻结 / 删键）。 */
export interface FreezeCommandRequest {
  readonly rows: number | null;
  readonly cols: number | null;
}

/** 引擎冻结命令交给上层折成 meta.set 事务；返回 false = 主进程拒绝了。 */
export type FreezeCommandHandler = (request: FreezeCommandRequest) => boolean | Promise<boolean>;

/** 引擎里冒出来的撤销 / 重做（不是应用快捷键那条路）：统一转给主进程的栈。 */
export type HistoryHandler = (direction: 'undo' | 'redo') => void;

/**
 * 重算收尾的报告。
 *
 * `absorbed` 是**变了值**的公式格数（不是公式格总数）；`rounds` 是「结果已应用」事件数，
 * 用一个数证明“等到了静默”而不是随手取一个瞬间的值；`timedOut` = 引擎没静默，被兜底定时器收掉。
 */
export interface RecalcReport {
  readonly absorbed: number;
  readonly rounds: number;
  readonly warnings: readonly string[];
  readonly timedOut: boolean;
}

/** e2e 用的探针：读值、定位光标（定位不动数据）。 */
export interface SheetdownProbe {
  /** A1 记法的单元格值（Univer 的 A1 解析）；取不到返回 `null` */
  cell(a1: string): string | number | boolean | null;
  /** 该格在**投影结果**里的类型（`'number' | 'text'`）；取不到返回 `null` */
  cellType(a1: string): 'number' | 'text' | null;
  /**
   * 该格在**引擎**里的实际值类型（不是投影）。e2e 用它断言投影写进引擎的 `t`：
   * 数字格应当是 `number`（右对齐），文本格应当是 `text`（左对齐）。
   */
  engineType(a1: string): 'number' | 'text' | 'boolean' | 'force-string' | 'unknown' | null;
  /** 引擎格式化后真正画出来的文本（`FRange.getDisplayValue()`）；空 / 取不到返回 `null` */
  displayValue(a1: string): string | null;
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
  /** 网格当前**配的**列数（与 `rowCount` 对称；加列之后同样是异步换的） */
  columnCount(): number;
  /** 实际生效的冻结（读的是 Univer 的状态，不是我们的意图） */
  freeze(): { rows: number; columns: number };
  /** 把光标放到某个格子上（等价于点它一下）；**不写任何值** */
  select(a1: string): boolean;
  /** 选中一块矩形（`A2:B3`）；e2e 用它做"多选之后右键"的起点，不写任何值 */
  selectRange(a1: string): boolean;
  /** 走引擎插行命令（beforeCommandExecuted 接管成 rows.insert 事务）；0 起算 */
  insertRows(at: number, count: number): boolean;
  /** 走引擎删行命令（beforeCommandExecuted 接管成 rows.delete 事务）；0 起算 */
  deleteRows(at: number, count: number): boolean;
  /** 走引擎插列命令（beforeCommandExecuted 接管成 cols.insert 事务）；0 起算 */
  insertColumns(at: number, count: number): boolean;
  /** 走引擎删列命令（beforeCommandExecuted 接管成 cols.delete 事务）；0 起算 */
  deleteColumns(at: number, count: number): boolean;
  /**
   * 选中整列 / 整行（0 起算），选中行 / 列类型的选区，不是矩形。
   *
   * 存在的原因只有一个：被隐藏的列宽为 0，鼠标点不到它，而“取消隐藏”作用于选区。
   */
  selectColumns(from: number, count: number): boolean;
  selectRows(from: number, count: number): boolean;
  /** 当前工作簿对象 id（e2e 用它断言“没有重建”） */
  workbookId(): string | null;
  /** 该格的公式源原文（引擎模型里的 `f`）；不是公式格返回 `''`。e2e 靠它钉住“源被注进去了” */
  formula(a1: string): string | null;
  /** 引擎的格内编辑器是不是开着（公式栏提交之后不该留下一个开着的编辑器） */
  cellEditing(): boolean;
  /** 最近一次重算收尾的结果，以及现在是不是还在等引擎静默 */
  recalc(): RecalcReport & { readonly pending: boolean };
  /** 当前选区（读 Univer 的选择模型，含整行/整列/整表类型） */
  selection(): SheetdownSelection | null;
  /**
   * Univer 自带的隐藏 / 显示行列命令是否还在。e2e 靠它钉住“没有第二条通道”：
   * 那些命令只改 Univer 自己的模型，不产生我们的 Transaction。
   */
  hasNativeVisibilityCommands(): boolean;
  /** 走引擎原生冻结命令（beforeCommandExecuted 接管成 meta.set 事务）；0 = 不冻结 */
  nativeSetFrozen(rows: number, cols: number): boolean;
  /** 走引擎原生取消冻结命令（同样被接管） */
  nativeCancelFrozen(): boolean;
  /** 到目前为止向主进程交过多少笔事务（e2e 靠它断言“一次动作 = 一笔”） */
  transactions(): number;
  /** 到目前为止交给主进程的事务笔数（含样式 / 隐藏 / 宽高，不只是值编辑） */
  applies(): number;
  /**
   * 某列**右边界**的页面坐标（列头里那个拉伸手柄的圆心）。
   *
   * e2e 拖拽需要它：手柄挂在 canvas 上，除了算坐标没有别的口子。
   */
  columnBoundary(columnIndex: number): { x: number; y: number } | null;
  /** 某行**下边界**的页面坐标（行头里那个拉伸手柄的圆心） */
  rowBoundary(rowIndex: number): { x: number; y: number } | null;
  /** 某格（A1）右下角的页面坐标——e2e 拖拽填充手柄就抓在这里 */
  cellCorner(a1: string): { x: number; y: number } | null;
  /**
   * 网格是否**真的画出来了**（容器里有尺寸不为 0 的 canvas）。
   *
   * 模型先就绲：快照一到 `cell` / `columnWidth` 就能读，但渲染引擎要再过一会才挂 canvas。
   * 拖拽类 e2e 必须等这一条，否则指针打在一个还没挂上的 canvas 上。
   */
  rendered(): boolean;
  /** 引擎自带 undo 栈的深度（应当始终为 0：唯一栈在主进程） */
  engineUndoDepth(): number;
  /**
   * 引擎上实际生效的缩放比例（`1.5` = 150%）。
   *
   * 与 `columnBoundary` / `cellCorner` 一起构成缩放的证据：比例变了、坐标也按比例变了，
   * 才说明画面真的缩了，而不是只改了一个数字。
   */
  zoom(): number;
  /**
   * 主视口的滚动状态（`FWorksheet.getScrollState()`）。
   *
   * e2e 用它证明"缩放之后照样滚得动"：滚轮一滚 `offsetY` 就变大，而缩放比例不变。
   */
  scroll(): { readonly offsetX: number; readonly offsetY: number } | null;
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
  /**
   * 公式编辑中点侧栏切表：**不重建工作簿**，把目标表按需挂进当前 Univer 工作簿并原生切过去，
   * 让引擎保持公式编辑器打开；随后在新表上点选 / 拖选，由引擎原生插入 `Sheet2!A1` / `'My Sheet'!A1`。
   *
   * 只有"正在编辑公式"时返回 `true`（调用方因此不改自己的 activeSheet 状态，等提交 / Esc 后
   * 引擎自己切回原表）；其余情况返回 `false`，调用方照旧走整份重建的换表路径。
   */
  pickSheetForFormula(grid: Grid): boolean;
  /** 当前选区；没有选区或还没挂表返回 `null` */
  selection(): StyleSelection | null;
  /**
   * 视图缩放：交给**引擎自己的** `worksheet.zoom`（`SetZoomRatioCommand`），不叠 CSS transform。
   *
   * 只改画布的显示比例（值、样式、行宽列高、选区、冻结、命中判定都仍由引擎算），
   * 不产生 `Transaction`、不进 dirty、不进撤销栈、不写盘。比例在适配器里记一份，
   * 工作簿重建（换表 / 换形状）之后自己重新贴上去——否则一次重投影就把缩放丢回 100%。
   *
   * 调用方负责把值钳在 50%–200%（见 `grid-zoom.ts`）；引擎自己还会再钳到 0.1–4。
   * 返回 `false` = 还没挂工作簿（下一次重建时仍会带上这个比例）。
   */
  setZoom(ratio: number): boolean;
  /**
   * 引擎上**实际生效**的缩放比例（`1.5` = 150%）。状态栏显示的是我们的意图；
   * e2e 用这一条证明"网格真的变了"，而不是只改了一个 React state。
   */
  getZoom(): number;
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
  /**
   * 松手那次拖拽（列宽 / 行高）。适配器已经把引擎的两条 resize 命令接管掉，
   * 这里拿到的是**语义**（哪一行 / 列、从多少到多少），不产生任何事务。
   */
  /**
   * 把光标放到某个格子上（0 起算）。
   *
   * 存在的理由只有一个：**末尾加行之后要能马上开始录**。加行会让形状变化、投影整份重建，
   * 选区会回到 A1；不把人送回去，用户就得自己在网格里重新找那一行。
   * 形状重建是异步的（下一次 `project`），所以这里记一个"待生效的选区"，重建完再落。
   */
  selectCell(row: number, col: number): void;
  /** 选中矩形区域（0 起算）并把左上格滚到可见；`rows` / `cols` 从 1 起算 */
  selectRange(row: number, col: number, rows: number, cols: number): void;
  onResize(handler: ResizeHandler): void;
  /** 引擎插行 / 删行 / 插列 / 删列的接管回调（一次动作 = 一笔 Document 事务）。重复注册替换旧的 */
  onLineCommand(handler: LineCommandHandler): void;
  /** 引擎原生冻结命令的接管回调（同样折成一笔 meta.set 事务） */
  onFreezeCommand(handler: FreezeCommandHandler): void;
  /** 经引擎命令入口请求插行 / 删行 / 插列 / 删列（0 起算；由 beforeCommandExecuted 统一接管） */
  requestInsertRows(at: number, count: number): boolean;
  requestDeleteRows(at: number, count: number): boolean;
  requestInsertColumns(at: number, count: number): boolean;
  requestDeleteColumns(at: number, count: number): boolean;
  /**
   * 清除内容：只转交引擎自己的 `sheet.command.clear-selection-content`，渲染层不另写路径。
   * 清空落到引擎模型后照常经 `flush` 折成**一笔** `cells.clear` / `formula.set` 事务。
   */
  clearSelectionContents(): Promise<boolean>;
  /**
   * 剪切 / 复制 / 粘贴：同样只转交引擎自己的命令，不另写剪贴板实现。
   *
   * 粘贴落成 `sheet.mutation.set-range-values`（不经过 `set-range-values` 命令），
   * 公式闸门在 mutation 层拦；非法公式整笔取消、零事务、不改值。
   */
  copySelection(): Promise<boolean>;
  cutSelection(): Promise<boolean>;
  pasteClipboard(): Promise<boolean>;
  /** 形状重建之后才落的选区（与 selectCell 一样记待生效，但不抢在旧形状上落） */
  selectCellAfterRebuild(row: number, col: number): void;
  /** 形状重建之后才落的矩形选区（0 起算；`rows` / `cols` 从 1 起算） */
  selectRangeAfterRebuild(row: number, col: number, rows: number, cols: number): void;
  /**
   * 把键盘焦点还给网格（浮层 / 查找浮条关掉时用）。
   *
   * 不自绘一套焦点系统：网格已经挂好就优先放回最近一次获得焦点的合法目标；
   * 还没挂好时等它真的可聚焦再交回去（网格 rebuild 期间不能把焦点丢给 body）。
   */
  focusGrid(): void;
  /**
   * 公式栏提交：把栏里的**原文**交给引擎自己的格内提交。
   *
   * 不另开写路径——`startEditing()` → `replaceText(原文)` → `endEditingAsync(true)`，
   * 与在格子里按 Enter 走完全相同的 `sheet.command.set-range-values` → 公式闸门 → `flush`。
   * 前导 `'` 的 `FORCE_STRING` 标记、`=` 的语法闸门都由这条路径给出。
   *
   * 返回 `false` = 没能交给引擎（格内编辑器开着 / 表不对 / 引擎拒绝开编辑器），
   * 调用方负责把草稿还给用户并说一句。
   */
  commitFormulaBar(row: number, col: number, text: string): Promise<boolean>;
  /**
   * 公式栏编辑中点侧栏换表：只把引擎的活动表切过去（点选 / 拖选要用它），不重建工作簿、
   * 不改当前投影、不碰快照。提交 / `Esc` 时由 `endSheetPick()` 切回原表。
   */
  showSheetForPick(grid: Grid): boolean;
  /** 公式栏点选结束 / 提交 / 取消：引擎切回当前投影的那张表（幂等）。 */
  endSheetPick(): void;
  /**
   * 把引擎当前选区序列化成 A1 引用串（同表 `A2` / `A2:B3`，跨表 `Sheet2!A2`、
   * `'My Sheet'!A2:B3`）。只生成引用，不碰草稿。
   */
  pickReference(): string | null;
  /**
   * 下一笔宽度 / 高度变化**丢掉**（Esc）。只标一个旗，由下一次 pointerdown 清掉，
   * 所以“按了 Esc 但没在拖”不会误伤下一笔。
   */
  cancelPendingResize(): void;
  /** 记一笔“交给主进程的事务”（e2e 靠它断言拖拽期间 0 笔、松手 1 笔） */
  noteApply(): void;
  /** 重算收尾完成：吸收了几格 / 引擎有没有被超时收掉 / 有哪些警告 */
  onRecalc(handler: (report: RecalcReport) => void): void;
  /** 选区变了（公式栏要跟着走）；重复注册替换旧的 */
  onSelectionChange(handler: (selection: SheetdownSelection | null) => void): void;
  /** 公式编辑这轮不做：用户敲进来的 `=…` 不进事务，只用这句话告诉他为什么 */
  onNotice(listener: (message: string) => void): void;
  /** 引擎里的撤销 / 重做命令被接管时转给上层（应用快捷键走命令注册表，这里是兜底） */
  onHistory(handler: HistoryHandler): void;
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
  /** 公式原文（带 `=`）。注入之后引擎会重算它——重算结果只走收尾那一笔事务 */
  f?: string;
}

/**
 * 网格实际画出来的行 / 列数 = 数据范围 + 末尾的草稿区。
 *
 * 草稿区是"在最后一行的下面 / 最后一列的右边直接输入"的落点：引擎只会画到 rowCount，
 * 少画那一格，用户就永远点不到边界外（只能先点加行）。草稿区里没有内容、也不算 extent：
 * 一旦敲进去，值会以 extent 之外的 `cells.set` 交给主进程，Document 再把行扩出来。
 */
function renderedRows(grid: Grid): number {
  return Math.max(grid.rowCount + grid.draftRows, 1);
}

function renderedColumns(grid: Grid): number {
  return Math.max(grid.columnCount + grid.draftColumns, 1);
}

/** 数据范围的形状（不含草稿区）。写回与"变没变"都只在这个范围里算。 */
function dataRows(grid: Grid): number {
  return Math.max(grid.rowCount, 1);
}

function dataColumns(grid: Grid): number {
  return Math.max(grid.columnCount, 1);
}

/** 取左上角那块**数据范围**（丢掉草稿区那几行 / 列）。 */
function dataPart(grid: Grid, matrix: readonly (readonly string[])[]): string[][] {
  return Array.from({ length: dataRows(grid) }, (_, row) =>
    Array.from({ length: dataColumns(grid) }, (_, col) => matrix[row]?.[col] ?? ''),
  );
}

/**
 * 公式跨表点选时临时挂进当前 Univer 工作簿的另一张表：只要值 / 尺寸，不注公式（不触发重算），
 * 也不需要样式表——它的唯一职责是让用户能看见、点到那一格，引擎好把引用文本插进编辑器。
 *
 * 表名必须是 **sheet 目录名**（spec 05 的跨表引用按目录名匹配，`@sheetdown/check` 也按目录名归一）；
 * 带空格等字符时引擎自己会写成 `'My Sheet'!A1`。
 */
function toPickSheetData(grid: Grid, zoomRatio: number): Partial<IWorksheetData> {
  const rowCount = renderedRows(grid);
  const columnCount = renderedColumns(grid);
  const cellData: Record<number, Record<number, WritableCell>> = {};
  grid.rows.forEach((row, rowIndex) => {
    const line: Record<number, WritableCell> = {};
    row.forEach(([kind, text], columnIndex) => {
      if (text === '') return;
      line[columnIndex] = { v: text, t: engineTypeOf(kind, text) };
    });
    if (Object.keys(line).length > 0) cellData[rowIndex] = line;
  });
  const columnData: Record<number, { w?: number; hd?: BooleanNumber }> = {};
  grid.columnWidths.forEach((width, columnIndex) => {
    if (width === null) return;
    columnData[columnIndex] = { w: width };
  });
  grid.hiddenColumns.forEach((hidden, columnIndex) => {
    if (!hidden) return;
    const entry = columnData[columnIndex] ?? {};
    entry.hd = BooleanNumber.TRUE;
    columnData[columnIndex] = entry;
  });
  const rowData: Record<number, { h?: number; hd?: BooleanNumber }> = {};
  const rowTotal = Math.max(
    grid.rowHeights.length,
    grid.hiddenRows.length,
    grid.filterHiddenRows.length,
  );
  for (let rowIndex = 0; rowIndex < rowTotal; rowIndex += 1) {
    const height = grid.rowHeights[rowIndex] ?? null;
    // 手动隐藏（style.css）与筛选隐藏（视图）在这里汇合：引擎只需要"这一行看不见"。
    const hidden = isRowHidden(grid, rowIndex);
    if (height === null && !hidden) continue;
    const entry: { h?: number; hd?: BooleanNumber } = {};
    if (height !== null) entry.h = height;
    if (hidden) entry.hd = BooleanNumber.TRUE;
    rowData[rowIndex] = entry;
  }
  return {
    rowCount,
    columnCount,
    cellData,
    rowData,
    columnData,
    defaultColumnWidth: DEFAULT_COLUMN_WIDTH,
    defaultRowHeight: DEFAULT_ROW_HEIGHT,
    // 缩放是 worksheet 的视图配置：跟着表一起建出来，切过去的第一帧就是对的。
    zoomRatio,
  };
}

function toWorkbookData(grid: Grid, index: number, zoomRatio: number): Partial<IWorkbookData> {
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

  const rowCount = renderedRows(grid);
  const columnCount = renderedColumns(grid);
  const cellData: Record<number, Record<number, WritableCell>> = {};
  grid.rows.forEach((row, rowIndex) => {
    const line: Record<number, WritableCell> = {};
    row.forEach(([kind, text], columnIndex) => {
      if (text === '') return;
      // 类型跟着模型的判别式走，但只在字面量经引擎 NUMBER 一转仍逐字相同时才写 NUMBER
      // （`0012` / `+5` / `1.50` 这类写法必须留在文本里，见 `engineValueKind`）。
      line[columnIndex] = { v: text, t: engineTypeOf(kind, text) };
    });
    if (Object.keys(line).length > 0) cellData[rowIndex] = line;
  });

  // 公式源：`formula.tsv` 的原文（带 `=`）注到对应格上。
  //
  // 缓存值（`data.tsv` 里那份）一并带上：算出新值之前格子先显示它，不留一片空白。
  // 带 `v` 时引擎默认只算“有公式没值”的格（`CalculationMode.WHEN_EMPTY`），
  // 所以建工作簿时显式要 `FORCED`——否则“缓存值陈旧”的项目一打开就是不重算的。
  for (const [key, source] of Object.entries(grid.formulas)) {
    const [rowText = '-1', colText = '-1'] = key.split(':');
    const row = Number(rowText);
    const col = Number(colText);
    if (!Number.isInteger(row) || !Number.isInteger(col)) continue;
    if (row < 0 || col < 0 || row >= rowCount || col >= columnCount) continue;
    const line = cellData[row] ?? {};
    const cached = line[col]?.v;
    line[col] = cached === undefined ? { f: source } : { f: source, v: cached };
    cellData[row] = line;
  }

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
  const rowTotal = Math.max(
    grid.rowHeights.length,
    grid.hiddenRows.length,
    grid.filterHiddenRows.length,
  );
  for (let rowIndex = 0; rowIndex < rowTotal; rowIndex += 1) {
    const height = grid.rowHeights[rowIndex] ?? null;
    // 手动隐藏（style.css）与筛选隐藏（视图）在这里汇合：引擎只需要"这一行看不见"。
    const hidden = isRowHidden(grid, rowIndex);
    if (height === null && !hidden) continue;
    const entry: { h?: number; hd?: BooleanNumber } = {};
    if (height !== null) entry.h = height;
    if (hidden) entry.hd = BooleanNumber.TRUE;
    rowData[rowIndex] = entry;
  }

  return {
    id: `sheetdown-${index}`,
    name: grid.title,
    sheetOrder: [SHEET_ID],
    styles,
    sheets: {
      [SHEET_ID]: {
        id: SHEET_ID,
        // 跨表引用的表名是目录名（sheet 身份），不是 meta.name 显示名。
        name: grid.sheet,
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
        defaultColumnWidth: DEFAULT_COLUMN_WIDTH,
        defaultRowHeight: DEFAULT_ROW_HEIGHT,
        // 视图缩放在建工作簿时一次写对：重建之后不用再发一条缩放命令。
        zoomRatio,
      },
    },
  };
}

/** 网格判别式 + 字面量 → 引擎要的 `t`。规则见 `engineValueKind`（字面量不许被 NUMBER 改写）。 */
function engineTypeOf(kind: GridCell[0], text: string): CellValueType {
  return engineValueKind(kind, text) === 'number' ? CellValueType.NUMBER : CellValueType.STRING;
}

/** Univer 的原始值 → 字面量文本。空 / `null` 一律是 `''`（= 这一格没有内容）。 */
function literalOf(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value);
}

function matrixOf(grid: Grid): string[][] {
  return grid.rows.map((row) => row.map(([, text]) => text));
}

/** 一次写回网格的最小单位：要么给值（文本 + 模型判别式），要么给公式源（`null` = 清掉公式）。 */
interface WriteCell {
  readonly row: number;
  readonly col: number;
  readonly text?: string;
  /** 模型里的判别式；调用方知道就带上，不知道时按文本落（绝不自作聪明把 `"50"` 写成数字）。 */
  readonly kind?: 'text' | 'number';
  readonly formula?: string | null;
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

/**
 * 从"快照 → 网格"的值改动里剔掉**公式格**。
 *
 * 公式格的值只由引擎算出来再经 flush / 重算收尾吸收回快照，不能反着把快照里的旧值写回引擎：
 * 快照可能还是“源已落地、值还没吸收”的中间态（新公式第一笔只有 `formula.set`），
 * 或是重算前的旧缓存值；写回去会把引擎刚算出的结果盖掉，连公式注册一起抹掉。
 * 没变的行 / 连续的普通格仍然合成块，保持一次 `cells.set` 的边界不变。
 */
function withoutFormulaCells(
  edits: readonly GridEdit[],
  formulas: Readonly<Record<string, string>>,
): GridEdit[] {
  const kept: GridEdit[] = [];
  for (const edit of edits) {
    edit.values.forEach((line, rowOffset) => {
      const row = edit.row + rowOffset;
      let blockStart = -1;
      let block: string[] = [];
      const endBlock = (): void => {
        if (blockStart < 0) return;
        kept.push({ row, col: blockStart, values: [block] });
        blockStart = -1;
        block = [];
      };
      line.forEach((text, colOffset) => {
        const col = edit.col + colOffset;
        if (formulas[`${row}:${col}`] !== undefined) {
          endBlock();
          return;
        }
        if (blockStart < 0) blockStart = col;
        block.push(text);
      });
      endBlock();
    });
  }
  return kept;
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
        // 公式栏是我们自己的（`App.tsx` 里那条；提交也走引擎的格内提交），引擎那条不渲染。
        // **强制重算**：默认 `WHEN_EMPTY` 只算子“有公式但没缓存值”的格，正是“缓存值陈旧”那种
        // 项目最需要重算的情形（`data.tsv` 里有旧值，`formula.tsv` 才是真来源）。
        formula: { initialFormulaComputing: CalculationMode.FORCED },
      }),
    ],
  });

  let shown: Grid | null = null;
  /** 决定“重建还是就地同步”的那一半身份：只有换表 / 换形状 / 冻结变了才重建；样式与列宽都就地同步。 */
  let shownKey = '';
  /**
   * 公式编辑中临时挂进当前 Univer 工作簿的表：sheet 目录名 → Univer sheetId。
   *
   * 只在 `pickSheetForFormula` 这条路径上用到（切表不重建、保住引擎的公式编辑器）；
   * 正常换表仍然整份重建，重建时这个映射重置为当前表一张。
   */
  const pickSheetIds = new Map<string, string>();
  /** 我们最后一次认可的文本矩阵（改前的样子）；每次动作结束后前进。 */
  let baseline: string[][] = [];
  let counter = 0;
  /**
   * 视图缩放比例（`1.5` = 150%）。**不是数据**：只交给引擎的画布，不产生事务、不写盘。
   *
   * 记在适配器里是为了"重建之后还在"：换表 / 换形状会 dispose 整个工作簿，
   * 新工作簿的缩放要从这里重新贴回去，否则一次重投影就回到 100%。
   */
  let zoomRatio = 1;
  let transactionCount = 0;
  let applyCount = 0;
  let muted = false;
  /**
   * 正在执行**适配器自己发的** mutation（`executeMutation` 的同步窗口）。
   *
   * `sheet.mutation.set-range-values` 是所有写入的落点，用户的粘贴和我们的回写走同一个 id。
   * 两层可区分的判据各管一类：
   * - 适配器发的（投影同步 / 填充预写 / 撤销重放 / `healFormulas`）→ 这个计数器 > 0；
   * - 引擎算出来的结果回写 → mutation 参数里带 `sourceFormulaData`（`markEngineCalculated`）。
   * 两者以外的 `set-range-values` mutation 才是用户输入（Ctrl+V / 右键粘贴 / 引擎剪贴板管线）。
   */
  let adapterMutations = 0;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  /** 待生效的选区（形状重建 / 快照同步之后才落得上）：可以是单格，也可以是填充后的矩形。 */
  let pendingSelection: {
    row: number;
    col: number;
    rows: number;
    cols: number;
  } | null = null;
  /** 一次填充正在算值 / 交事务 / 等快照落地：期间引擎值变不折成任何其它事务。 */
  let fillInFlight = false;
  let fillAwaitingProject = false;
  let handler: EditHandler | null = null;
  let resizeHandler: ResizeHandler | null = null;
  let rowHandler: LineCommandHandler | null = null;
  let freezeHandler: FreezeCommandHandler | null = null;
  let historyHandler: HistoryHandler | null = null;
  /** Esc 过：下一笔宽度 / 高度变化丢掉；每个 pointerdown 清一次 */
  let cancelledResize = false;
  let notice: ((message: string) => void) | null = null;
  const listeners: (() => void)[] = [];
  const onPointerDown = (): void => {
    cancelledResize = false;
  };
  window.addEventListener('pointerdown', onPointerDown, { capture: true });
  /**
   * 网格里最近一次获得焦点的合法目标：浮层 / 查找浮条关掉时把键盘焦点还回去。
   *
   * 不是容器里任何获得焦点的元素都算：Univer 给每个文档渲染单元都挂一块
   * `data-u-comp="render-canvas"` 的画布，其中隐藏的格内编辑器画布（0×0、没有
   * `data-u-unit-id`）在 DOM 里排在真正的表画布前面；把它当"网格"只会触发引擎把焦点
   * 转给尚未就绪的内部编辑器，丢掉用户的第一个按键。
   */
  let lastFocusedInGrid: HTMLElement | null = null;
  const isGridFocusTarget = (element: EventTarget | null): element is HTMLElement => {
    if (!(element instanceof HTMLElement) || element === container) return false;
    if (!container.contains(element)) return false;
    return !element.matches('[data-u-comp="render-canvas"]:not([data-u-unit-id])');
  };
  const onFocusIn = (event: FocusEvent): void => {
    if (isGridFocusTarget(event.target)) lastFocusedInGrid = event.target;
  };
  container.addEventListener('focusin', onFocusIn);

  /**
   * 浮层 / 浮条关掉后把焦点还给网格的共享实现。
   *
   * 工作簿刚打开或刚重建时 Univer 还没把表的画布挂进 DOM；这时直接 focus 会落空或
   * 落到隐藏的文档画布上。按帧重试到真正的表画布挂好，再走引擎的焦点路径；一旦用户
   * 把焦点移去别处（公式栏 / 侧栏 / 另一个浮层）立即停手，不抢焦点。
   */
  let focusRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let focusRetryCount = 0;
  const FOCUS_RETRY_INTERVAL_MS = 16;
  const FOCUS_RETRY_LIMIT = 300;
  const cancelFocusRetry = (): void => {
    if (focusRetryTimer !== null) clearTimeout(focusRetryTimer);
    focusRetryTimer = null;
    focusRetryCount = 0;
  };
  const canStillRestoreGridFocus = (): boolean => {
    const active = document.activeElement;
    if (active === null || active === document.body) return true;
    return isGridFocusTarget(active);
  };
  const focusGridNow = (): boolean => {
    if (isGridFocusTarget(document.activeElement)) return true;
    // 表的画布带 `data-u-unit-id`；它不在 = Univer 还没把网格挂出来 / 正在重建，等下一轮。
    const sheetCanvas = container.querySelector<HTMLElement>(
      '[data-u-comp="render-canvas"][data-u-unit-id]',
    );
    if (sheetCanvas === null) return false;
    if (isGridFocusTarget(lastFocusedInGrid)) {
      lastFocusedInGrid.focus();
      if (isGridFocusTarget(document.activeElement)) return true;
    }
    // 聚焦表画布会走 Univer 的 focusin 官方路径（恢复 focusUnit 并聚焦隐藏的格内输入元素）；
    // 再直接聚焦内部的 contenteditable，保证紧跟着的那一下按键不会在微任务空档里丢掉。
    sheetCanvas.focus();
    container.querySelector<HTMLElement>('[data-u-comp="editor"]')?.focus();
    return isGridFocusTarget(document.activeElement);
  };
  const attemptGridFocus = (): void => {
    focusRetryTimer = null;
    if (!canStillRestoreGridFocus()) {
      focusRetryCount = 0;
      return;
    }
    if (focusGridNow() || focusRetryCount >= FOCUS_RETRY_LIMIT) {
      focusRetryCount = 0;
      return;
    }
    focusRetryCount += 1;
    focusRetryTimer = setTimeout(attemptGridFocus, FOCUS_RETRY_INTERVAL_MS);
  };
  /**
   * `Ctrl/Cmd + 滚轮` 不给任何人：引擎自带一条滚轮缩放（`scene.onMouseWheel$`），它只改引擎里的比例、
   * 不经过我们的状态，状态栏就会和画面打架；Chromium 还可能把整个界面（工具栏 / 公式栏 / 状态栏）一起缩了。
   *
   * 用**捕获阶段**并 `stopPropagation`：引擎的监听挂在画布上，冒泡阶段才拦就已经让它先缩过一轮了。
   * 缩放的入口只有状态栏控件与快捷键，比例只留一份。
   */
  const onWheel = (event: WheelEvent): void => {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    event.stopPropagation();
  };
  container.addEventListener('wheel', onWheel, { capture: true, passive: false });

  /* ---------------------------------------------------------------- 重算收尾 */

  /** 还在等引擎静默：这期间的值变事件一律不折成事务（否则每一轮重算都会写一笔）。 */
  let recalcPending = false;
  /** 收到过几次“结果已应用”：给 e2e 一个“真的等到静默”的证据 */
  let recalcRounds = 0;
  let recalcQuietTimer: ReturnType<typeof setTimeout> | null = null;
  let recalcDeadlineTimer: ReturnType<typeof setTimeout> | null = null;
  let recalcHandler: ((report: RecalcReport) => void) | null = null;
  let selectionHandler: ((selection: SheetdownSelection | null) => void) | null = null;
  let lastRecalc: RecalcReport = { absorbed: 0, rounds: 0, warnings: [], timedOut: false };
  /**
   * 引擎正在算：这期间的值变**全是中间态**（新公式刚落地时 `v` 还是 null），一律不折事务。
   *
   * 不加这道门，敲一个 `=A2*2` 会先交出一笔 `cells.clear`（读到 `v` 为空），
   * 而主进程推回快照之后我们又用 `setValues` 把那个 `''` 写回网格——**顺手把刚设好的 `f` 抹掉**，
   * 公式从此不再重算。算完之后 `calculationEnd` 会再排一次 flush，那时读到的是算完的值。
   */
  let calculating = false;
  /** 公式相关命令只包装一次（命令服务是全局的，重复包装会叠成一串） */
  let commandsWrapped = false;
  /**
   * 算不出值的公式格（`row:col` → 原因）。
   *
   * 这些格子我们**故意**不写值、也不把 `f` 注回引擎：注回去就会重算→又算错→又被拒绝，
   * 来回抖。用户在界面上动过它（值变了）或快照里的源变了，才把它从这张表里放出来。
   */
  const rejectedFormulas = new Map<string, string>();
  /**
   * 这一次 flush 之前，**引擎自己**写过值的格子（`row:col`）。
   *
   * 判据是 mutation 参数里带 `sourceFormulaData`——那是"公式算出来的结果回写"，
   * 里面有坐标就有它。这些格子**绝不能**被判成"用户把公式换成了值"，
   * 否则每重算一次就会把 `formula.tsv` 的条目删一遍。
   */
  const engineCalculated = new Set<string>();
  /**
   * 这一笔**用户**明确写了哪些格子、写的是值还是公式（`row:col`）。
   *
   * 删条目是"用户把公式换成了普通值"这个**意图**的直接后果，不能靠"引擎读不到 `f`"去推断：
   * 引擎的公式矩阵比写入晚一拍（敲 `5` 覆盖公式时它这一刻还认为那格是公式），
   * 靠推断会漏掉删除，最后留下一个没人管的 `=A2*2`。用完即清。
   */
  const userIntents = new Map<string, 'value' | 'formula'>();
  /**
   * 这一笔键盘输入里，引擎按前导 `'` 转义出来的强制文本格（`row:col`）。
   *
   * 引擎在 `getCellDataByInput` 里剥掉引号并给出 `t = FORCE_STRING`；值本身已经不带引号，
   * 所以需要在能拿到这个标记的命令层把坐标记下来，交给 `flush` 决定"落成 text 而不是 number"。
   * 与 `userIntents` 一样用完即清。粘贴的 mutation 参数也走同一个记录口，但引擎的粘贴管线
   * 不产生 `t = FORCE_STRING`（粘贴的 `'abc` 是字面值），所以这一组实际上只由键盘输入填。
   */
  const userForcedText = new Set<string>();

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
    engineType(a1) {
      const cell = univerAPI.getActiveWorkbook()?.getActiveSheet()?.getRange(a1).getCellData();
      if (cell === null || cell === undefined) return null;
      switch (cell.t) {
        case CellValueType.NUMBER:
          return 'number';
        case CellValueType.STRING:
          return 'text';
        case CellValueType.BOOLEAN:
          return 'boolean';
        case CellValueType.FORCE_STRING:
          return 'force-string';
        default:
          return 'unknown';
      }
    },
    displayValue(a1) {
      return (
        univerAPI.getActiveWorkbook()?.getActiveSheet()?.getRange(a1).getDisplayValue() ?? null
      );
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
    columnCount() {
      const workbook = univerAPI.getActiveWorkbook();
      if (workbook === null) return 0;
      return workbook.getActiveSheet()?.getMaxColumns() ?? 0;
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
    selectRange(a1) {
      const range = univerAPI.getActiveWorkbook()?.getActiveSheet()?.getRange(a1);
      if (range === undefined) return false;
      range.activate();
      return true;
    },
    insertRows: (at, count) => requestLineEngineCommand('row', 'insert', at, count),
    deleteRows: (at, count) => requestLineEngineCommand('row', 'delete', at, count),
    insertColumns: (at, count) => requestLineEngineCommand('col', 'insert', at, count),
    deleteColumns: (at, count) => requestLineEngineCommand('col', 'delete', at, count),
    selectColumns: (from, count) => selectLines('columns', from, count),
    selectRows: (from, count) => selectLines('rows', from, count),
    workbookId: () => univerAPI.getActiveWorkbook()?.getId() ?? null,
    formula(a1) {
      const range = univerAPI.getActiveWorkbook()?.getActiveSheet()?.getRange(a1);
      return range === undefined ? null : range.getFormula();
    },
    cellEditing: () => {
      const sheet = univerAPI.getActiveWorkbook()?.getActiveSheet();
      return sheet === undefined
        ? false
        : sheet.getInject().get(IEditorBridgeService).isVisible().visible;
    },
    recalc: () => ({ ...lastRecalc, pending: recalcPending }),
    selection: () => activeSelectionInfo(),
    applies: () => applyCount,
    columnBoundary: (columnIndex) => boundaryOf('columns', columnIndex),
    rowBoundary: (rowIndex) => boundaryOf('rows', rowIndex),
    cellCorner(a1) {
      const range = univerAPI.getActiveWorkbook()?.getActiveSheet()?.getRange(a1);
      if (range === undefined) return null;
      return cellCornerOf(range.getRow(), range.getColumn());
    },
    rendered() {
      // 引擎会在容器里放好几块 canvas（含一块 0×0 的离屏池）；真正画表的那块有尺寸。
      return [...container.querySelectorAll('canvas')].some((canvas) => {
        const rect = canvas.getBoundingClientRect();
        return canvas.width > 0 && rect.width > 0 && rect.height > 0;
      });
    },
    hasNativeVisibilityCommands() {
      const fWorksheet = univerAPI.getActiveWorkbook()?.getActiveSheet();
      if (fWorksheet === undefined) return false;
      const commands = fWorksheet.getInject().get(ICommandService);
      return NATIVE_VISIBILITY_COMMANDS.some((id) => commands.hasCommand(id));
    },
    nativeSetFrozen: (rows, cols) => requestNativeFreeze('set', rows, cols),
    nativeCancelFrozen: () => requestNativeFreeze('cancel'),
    transactions: () => transactionCount,
    engineUndoDepth: () => currentUndoCount(),
    zoom: () => univerAPI.getActiveWorkbook()?.getActiveSheet()?.getZoom() ?? 1,
    scroll() {
      const sheet = univerAPI.getActiveWorkbook()?.getActiveSheet();
      if (sheet === undefined) return null;
      const state = sheet.getScrollState();
      return { offsetX: state.offsetX, offsetY: state.offsetY };
    },
  };
  window.sheetdownProbe = probe;

  /** 静默判据：最后一次“结果已应用”之后这么久没有新事件，就认为这轮算完了。 */
  const RECALC_QUIET_MS = 120;
  /**
   * 兜底：引擎永远不静默（依赖链很长 / 异步函数 / 我们自己写错监听）时，到这个点也收尾。
   * 收尾时不静默也算一个可见事实：报告里 `timedOut = true`。
   */
  const RECALC_DEADLINE_MS = 2500;

  /** 订阅引擎自己的两个信号：“每份结果已应用”与“这轮算完了”。 */
  const formulaEngine = univerAPI.getFormula();
  const formulaSubscriptions = [
    formulaEngine.calculationResultApplied(() => {
      if (!recalcPending) return;
      recalcRounds += 1;
      scheduleSettle();
    }),
    formulaEngine.calculationStart(() => {
      calculating = true;
    }),
    formulaEngine.calculationEnd(() => {
      calculating = false;
      // 算完再收一次：中间态全跳过了，这里读到的才是最终值。
      if (recalcPending) scheduleSettle();
      else schedule();
    }),
  ];
  const reportSelection = (): void => {
    // 公式跨表点选期间活动表是临时挂进去的另一张，别把那张的坐标当成当前表的选区报给公式栏。
    if (!activeSheetIsShown()) return;
    selectionHandler?.(activeSelectionInfo());
  };
  const selectionSubscription = [
    univerAPI.addEvent(univerAPI.Event.SelectionChanged, reportSelection),
    // 点击 / 方向键走的是 `selectionMoveEnd$`（`SelectionChanged` 不一定发），两个都听。
    univerAPI.addEvent(univerAPI.Event.SelectionMoveEnd, reportSelection),
  ];
  /** 引擎自带的 undo 栈保持空：任何命令执行完都把它的历史清掉（唯一栈在主进程）。 */
  const commandSubscription = univerAPI.addEvent(univerAPI.Event.CommandExecuted, () => {
    setTimeout(() => clearEngineUndoStack(), 0);
  });
  /**
   * 选区轮询（池底）。
   *
   * 引擎的选区事件只覆盖它自己驱出来的交互：`activate()` 这种程序化选中、
   * 以及一部分画布点击路径不会发 `selectionChanged$`——公式栏于是停在上一格。
   * 轮询只读一个 range，比“猜哪些路径会发事件”便宜也可靠。
   */
  let lastSelectionKey = '';
  const selectionPoller = setInterval(() => {
    if (selectionHandler === null || !activeSheetIsShown()) return;
    const info = activeSelectionInfo();
    const key =
      info === null ? '' : `${info.kind}|${info.row}|${info.col}|${info.rows}|${info.cols}`;
    if (key === lastSelectionKey) return;
    lastSelectionKey = key;
    selectionHandler(info);
  }, 150);

  /* ------------------------------------------------------- 公式输入（命令层） */

  /**
   * 公式能不能算：**交给引擎自己的 lexer**。
   *
   * `=`、`=A2*`、`=(1+2` 这种写不对的公式不能进 `formula.tsv`（写下去就是"有源无值"）；
   * 语法只留一处判据：引擎一会儿要拿同一个语法去算它，我们自己再写一套正则必然分歧。
   */
  function isFormulaSourceValid(source: string): boolean {
    try {
      const tree = formulaSyntax.treeBuilder(source.trim());
      return tree !== undefined && typeof tree !== 'string';
    } catch {
      return false;
    }
  }

  /**
   * 落盘前的公式闸门：任何一条写不对的公式，整笔取消（零事务、不改值）。
   *
   * 两道入口，一个判据：
   * - `sheet.command.set-range-values`：格内提交 / 公式栏 / 清除；参数在 `value`。
   * - `sheet.mutation.set-range-values`：引擎的粘贴管线（Ctrl+V / 右键 / 剪贴板）直接写 mutation，
   *   **不经过**上面那条命令；参数在 `cellValue`。这里必须再挂一道，否则 `=A2*` 会写进 `formula.tsv`。
   *
   * 为什么在**写入命令层**拦而不是在 `flush` 里拦：`=` 开头的输入本来就不走"值"——
   * 编辑器提交的就是 `{f: '=A2*2'}`，引擎自己去算；等 `flush` 看到值时已经算完了，
   * 那时再"拦"就只剩一条路：把源写进 `formula.tsv` 却拿不到值。取消发生在 mutation 落模型之前，
   * 所以格子保持原值、`formula.tsv` 不增加条目，一笔事务都不产生。
   */
  function installFormulaGuard(): void {
    if (commandsWrapped) return;
    const fWorksheet = univerAPI.getActiveWorkbook()?.getActiveSheet();
    if (fWorksheet === undefined) return;
    const commands = fWorksheet.getInject().get(ICommandService);
    commands.beforeCommandExecuted((command) => {
      if (command.id === SET_RANGE_VALUES_MUTATION) {
        // ① 引擎算出来的结果回写：带 `sourceFormulaData`，不是用户输入。放行并记下这些格子。
        if (markEngineCalculated(command.params)) return;
        // ② 适配器自己的写回：所有我们发的 mutation 都走 `executeMutation`，这个窗口 > 0。
        //    投影同步、拖拽填充预写、撤销重放的快照落地、`healFormulas` 都在这里，绝不能拦。
        if (adapterMutations > 0) return;
        // ③ 剩下的 `set-range-values` mutation 就是用户的粘贴（Ctrl+V / 右键 / 引擎剪贴板管线）。
        //    它不经过 `sheet.command.set-range-values`，所以闸门必须在这里再挂一道——判据、提示、
        //    拒绝语义与命令路径完全相同（同一个 `cellInputProblem`、同一句 lexer 语法判据）。
        markUserIntent(command.params);
        const problem = formulaProblemOf(command.params, 'cellValue');
        if (problem !== null) rejectFormula(problem);
        return;
      }
      // 引擎的插行 / 删行：取消引擎自己的 mutation（避免它改模型再回流成 cells.set 双写），
      // 改由 Document 做唯一的事务重映射；非法事务由上层拒单，引擎模型与磁盘都不动。
      // 拖拽填充：取消引擎自己的 auto-fill（它会序列推断、复制样式、走引擎自己的写入与 undo），
      // 改由我们按「只复制值与公式、相对引用按偏移重写」提交一笔 Document 事务。
      if (command.id === AUTO_FILL_COMMAND) {
        const request = autoFillRequestOf(command);
        if (request === null) {
          notice?.(t('adapter.fillUnsupported'));
        } else {
          void runAutoFill(request.source, request.target);
        }
        throw new CustomCommandExecutionError('auto fill handled by sheetdown');
      }
      if (LINE_COMMANDS.has(command.id)) {
        const request = lineRequestOf(command);
        if (request !== null) {
          dispatchRowCommand(request);
        } else {
          notice?.(t('adapter.rowCommandRejected'));
        }
        throw new CustomCommandExecutionError('line command handled by sheetdown');
      }
      if (FREEZE_COMMANDS.has(command.id)) {
        const request = freezeRequestOf(command);
        if (request !== null) {
          dispatchFreezeCommand(request);
        } else {
          notice?.(t('adapter.freezeCommandRejected'));
        }
        throw new CustomCommandExecutionError('freeze command handled by sheetdown');
      }
      if (command.id === UNDO_COMMAND || command.id === REDO_COMMAND) {
        // 引擎自己的 undo 栈始终为空；任何走引擎命令入口的撤销 / 重做都转给主进程唯一的栈。
        historyHandler?.(command.id === UNDO_COMMAND ? 'undo' : 'redo');
        throw new CustomCommandExecutionError('history handled by sheetdown');
      }
      if (muted) return;
      if (command.id === CLEAR_SELECTION_CONTENT_COMMAND) {
        markUserClear(command.params);
        return;
      }
      if (command.id !== SET_RANGE_VALUES_COMMAND) return;
      markUserIntent(command.params);
      const problem = formulaProblemOf(command.params, 'value');
      if (problem !== null) rejectFormula(problem);
    });
    commandsWrapped = true;
  }

  /**
   * 公式闸门的**唯一拒绝语义**：提示一句，整笔取消。
   *
   * `CustomCommandExecutionError` 是引擎约定的"这条命令不执行"，会被静默吞成 `false`；
   * 取消发生在 mutation 之前，所以格子保持原值、`formula.tsv` 不加条目、一笔事务都不产生。
   */
  function rejectFormula(problem: FormulaInputProblem): never {
    notice?.(formulaProblemMessage(problem));
    throw new CustomCommandExecutionError('formula rejected by sheetdown');
  }

  /**
   * 记下"这次是引擎算出来的值"。参数形状是 `{ [row]: { [col]: cell } }`。
   *
   * 返回值 = 参数里有没有 `sourceFormulaData`（引擎的回写标记，不是用户输入）。
   * 证据：`@univerjs/sheets` 的 `CalculateResultApplyController` 在收到计算结果后组
   * `{cellValue, sourceFormulaData}` 再执行 `sheet.mutation.set-range-values`；
   * 用户粘贴的 mutation 参数只有 `{unitId, subUnitId, cellValue, isOverrideStyle}`。
   */
  function markEngineCalculated(params: unknown): boolean {
    if (params === null || typeof params !== 'object') return false;
    const looked = params as { cellValue?: unknown; sourceFormulaData?: unknown };
    if (looked.sourceFormulaData === undefined || looked.cellValue === undefined) return false;
    const cellValue = looked.cellValue as Record<string, Record<string, unknown>>;
    for (const [row, line] of Object.entries(cellValue)) {
      if (line === null || typeof line !== 'object') continue;
      for (const col of Object.keys(line)) engineCalculated.add(`${row}:${col}`);
    }
    return true;
  }

  function isCellLike(value: unknown): value is Record<string, unknown> {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
    return ['v', 'f', 't', 's', 'si', 'p', 'ft', 'fd'].some((key) => key in (value as object));
  }

  /** `{f: '=…'}` = 用户写的是公式；其余（含清空）都是普通值。 */
  function intentOf(cell: Record<string, unknown>): 'value' | 'formula' {
    return typeof cell.f === 'string' && cell.f.startsWith('=') ? 'formula' : 'value';
  }

  /** 记下这一格的用户意图；强制文本（前导 `'`）同时记进 `userForcedText`。 */
  function markIntent(key: string, cell: Record<string, unknown>): void {
    userIntents.set(key, intentOf(cell));
    if (isForcedTextInput(cell)) userForcedText.add(key);
    else userForcedText.delete(key);
  }

  function intentRange(range: Record<string, unknown> | undefined): void {
    if (range === undefined) return;
    const startRow = Number(range.startRow ?? 0);
    const endRow = Number(range.endRow ?? startRow);
    const startColumn = Number(range.startColumn ?? 0);
    const endColumn = Number(range.endColumn ?? startColumn);
    for (let row = startRow; row <= endRow; row += 1) {
      for (let col = startColumn; col <= endColumn; col += 1) {
        const key = `${row}:${col}`;
        userIntents.set(key, 'value');
        userForcedText.delete(key);
      }
    }
  }

  /**
   * 用户写入了哪些格子：命令层在 `value`，mutation 层（粘贴）在 `cellValue`。
   * 矩阵形状的坐标在键上，单格形状的坐标在 `range` 里。
   */
  function markUserIntent(params: unknown): void {
    if (params === null || typeof params !== 'object') return;
    const looked = params as {
      value?: unknown;
      cellValue?: unknown;
      range?: Record<string, unknown>;
    };
    const value = 'value' in looked ? looked.value : looked.cellValue;
    if (value === null || typeof value !== 'object') return;
    if (isCellLike(value)) {
      const range = looked.range;
      if (range === undefined) return;
      const startRow = Number(range.startRow ?? 0);
      const endRow = Number(range.endRow ?? startRow);
      const startColumn = Number(range.startColumn ?? 0);
      const endColumn = Number(range.endColumn ?? startColumn);
      for (let row = startRow; row <= endRow; row += 1) {
        for (let col = startColumn; col <= endColumn; col += 1) {
          markIntent(`${row}:${col}`, value);
        }
      }
      return;
    }
    for (const [row, line] of Object.entries(value as Record<string, unknown>)) {
      if (line === null || typeof line !== 'object' || Array.isArray(line)) continue;
      for (const [col, cell] of Object.entries(line as Record<string, unknown>)) {
        if (isCellLike(cell)) markIntent(`${row}:${col}`, cell);
      }
    }
  }

  /** `Delete` / 清空：ranges 里的每一格都算"写了一个普通值（空）"。 */
  function markUserClear(params: unknown): void {
    if (params === null || typeof params !== 'object') return;
    const ranges = (params as { ranges?: unknown }).ranges;
    if (!Array.isArray(ranges)) return;
    for (const range of ranges) {
      if (range !== null && typeof range === 'object') {
        intentRange(range as Record<string, unknown>);
      }
    }
  }

  /**
   * 让引擎的当前活动表按 `zoomRatio` 显示。
   *
   * 两条路径：
   * - **建表时**把 `zoomRatio` 写进 worksheet 数据（`toWorkbookData` / `toPickSheetData`），
   *   第一帧就是对的比例；换表 / 换形状的重建因此不需要额外命令，也不会撞上"渲染单元还没好"。
   * - **运行中改比例**才走引擎命令 `sheet.command.set-zoom-ratio`
   *   （`SetZoomRatioCommand` → `SetZoomRatioOperation` → `SheetsZoomRenderController.updateZoom`：
   *   改 worksheet 配置 + `scene.scale`，行列头、冻结、滚动条与命中判定一起按比例算）。
   *
   * 命令是异步的，靠渲染单元里的 controller 干活；还没注册的那一瞬 `catch` 掉就好——
   * 比例本身记在适配器上，下一次重建会按它建表。
   */
  function applyZoom(): boolean {
    const fWorksheet = univerAPI.getActiveWorkbook()?.getActiveSheet();
    if (fWorksheet === undefined) return false;
    // 已经是这个比例（新工作簿就是按它建的）就不再发命令：命令会让引擎重画一遍画布。
    if (Math.abs(fWorksheet.getZoom() - zoomRatio) < 1e-9) return true;
    const worksheet = fWorksheet.getSheet();
    const commands = fWorksheet.getInject().get(ICommandService);
    void commands
      .executeCommand('sheet.command.set-zoom-ratio', {
        unitId: worksheet.getUnitId(),
        subUnitId: worksheet.getSheetId(),
        zoomRatio,
      })
      .catch(() => false);
    return true;
  }

  /** 当前工作簿的引擎撤销栈深度（唯一栈在主进程，这里应当始终是 0）。 */
  function currentUndoCount(): number {
    const fWorksheet = univerAPI.getActiveWorkbook()?.getActiveSheet();
    if (fWorksheet === undefined) return 0;
    try {
      const worksheet = fWorksheet.getSheet();
      const undo = fWorksheet.getInject().get(IUndoRedoService);
      if (undo === undefined) return 0;
      return undo.getUndoRedoStatus(worksheet.getUnitId()).undos;
    } catch {
      return 0;
    }
  }

  /** 清空引擎自带 undo / redo 栈（禁用它的历史，只留主进程那一个）。 */
  function clearEngineUndoStack(): void {
    const fWorksheet = univerAPI.getActiveWorkbook()?.getActiveSheet();
    if (fWorksheet === undefined) return;
    try {
      const worksheet = fWorksheet.getSheet();
      const undo = fWorksheet.getInject().get(IUndoRedoService);
      undo?.clearUndoRedo(worksheet.getUnitId());
    } catch {
      // 引擎还没就绪或已销毁：没有栈可清。
    }
  }

  /** 引擎插行 / 删行 / 插列 / 删列命令参数 → 本表的 0 起算区间。 */
  function lineRequestOf(command: {
    readonly id: string;
    readonly params?: unknown;
  }): LineCommandRequest | null {
    const sheetDir = shown?.sheet ?? null;
    if (sheetDir === null) return null;
    const params = (command.params ?? {}) as {
      readonly range?: {
        readonly startRow?: unknown;
        readonly endRow?: unknown;
        readonly startColumn?: unknown;
        readonly endColumn?: unknown;
      };
    };
    const isColumn =
      command.id === INSERT_COL_BY_RANGE_COMMAND || command.id === REMOVE_COL_BY_RANGE_COMMAND;
    const start = Number(isColumn ? params.range?.startColumn : params.range?.startRow);
    const end = Number(isColumn ? params.range?.endColumn : params.range?.endRow);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start) {
      return null;
    }
    const kind =
      command.id === INSERT_ROW_BY_RANGE_COMMAND || command.id === INSERT_COL_BY_RANGE_COMMAND
        ? 'insert'
        : 'delete';
    return {
      sheet: sheetDir,
      axis: isColumn ? 'col' : 'row',
      kind,
      at: start,
      count: end - start + 1,
    };
  }

  /** 把行列命令交给上层的事务回调（唯一撤销栈在主进程，这里不再记任何撤销项）。 */
  function dispatchRowCommand(request: LineCommandRequest): void {
    const dispatch = rowHandler;
    if (dispatch === null) {
      notice?.(t('adapter.rowCommandRejected'));
      return;
    }
    void Promise.resolve(dispatch(request)).then(
      (accepted) => {
        if (accepted) clearEngineUndoStack();
      },
      () => undefined,
    );
  }

  /** 引擎冻结命令参数 → 冻结行 / 列数（`xSplit` / `ySplit`，0 折成 `null` 表示删键）。 */
  function freezeRequestOf(command: {
    readonly id: string;
    readonly params?: unknown;
  }): FreezeCommandRequest | null {
    if (command.id === CANCEL_FROZEN_COMMAND) return { rows: null, cols: null };
    if (command.params === null || typeof command.params !== 'object') return null;
    const params = command.params as { readonly xSplit?: unknown; readonly ySplit?: unknown };
    const xSplit = params.xSplit;
    const ySplit = params.ySplit;
    if (
      typeof xSplit !== 'number' ||
      typeof ySplit !== 'number' ||
      !Number.isInteger(xSplit) ||
      !Number.isInteger(ySplit) ||
      xSplit < 0 ||
      ySplit < 0
    ) {
      return null;
    }
    return { rows: ySplit === 0 ? null : ySplit, cols: xSplit === 0 ? null : xSplit };
  }

  /** 把引擎冻结命令折成的值交给上层（唯一写路径仍是 meta.set 事务）。 */
  function dispatchFreezeCommand(request: FreezeCommandRequest): void {
    const dispatch = freezeHandler;
    if (dispatch === null) {
      notice?.(t('adapter.freezeCommandRejected'));
      return;
    }
    void Promise.resolve(dispatch(request)).then(
      (accepted) => {
        if (accepted) clearEngineUndoStack();
      },
      () => undefined,
    );
  }

  /** 菜单 / 探针发起一次引擎冻结命令：走引擎命令入口，让 beforeCommandExecuted 统一接管。 */
  function requestNativeFreeze(kind: 'set' | 'cancel', rows?: number, cols?: number): boolean {
    if (shown === null) return false;
    const fWorksheet = univerAPI.getActiveWorkbook()?.getActiveSheet();
    if (fWorksheet === undefined) return false;
    const worksheet = fWorksheet.getSheet();
    const commands = fWorksheet.getInject().get(ICommandService);
    const base = { unitId: worksheet.getUnitId(), subUnitId: worksheet.getSheetId() };
    if (kind === 'cancel') {
      commands.syncExecuteCommand(CANCEL_FROZEN_COMMAND, base);
      return true;
    }
    if (
      rows === undefined ||
      cols === undefined ||
      !Number.isInteger(rows) ||
      !Number.isInteger(cols) ||
      rows < 0 ||
      cols < 0
    ) {
      return false;
    }
    commands.syncExecuteCommand(SET_FROZEN_COMMAND, {
      ...base,
      startRow: rows,
      startColumn: cols,
      ySplit: rows,
      xSplit: cols,
    });
    return true;
  }

  /** 菜单 / 探针发起一次行 / 列命令：走引擎命令入口，让 beforeCommandExecuted 统一接管。 */
  function requestLineEngineCommand(
    axis: 'row' | 'col',
    kind: 'insert' | 'delete',
    at: number,
    count: number,
  ): boolean {
    if (shown === null) return false;
    if (!Number.isInteger(at) || !Number.isInteger(count) || at < 0 || count < 1) return false;
    const fWorksheet = univerAPI.getActiveWorkbook()?.getActiveSheet();
    if (fWorksheet === undefined) return false;
    const worksheet = fWorksheet.getSheet();
    const commands = fWorksheet.getInject().get(ICommandService);
    const range =
      axis === 'row'
        ? {
            startRow: at,
            endRow: at + count - 1,
            startColumn: 0,
            endColumn: Math.max(0, worksheet.getColumnCount() - 1),
          }
        : {
            startRow: 0,
            endRow: 0,
            startColumn: at,
            endColumn: at + count - 1,
          };
    const params = {
      unitId: worksheet.getUnitId(),
      subUnitId: worksheet.getSheetId(),
      range,
      ...(kind === 'insert'
        ? { direction: axis === 'row' ? Direction.UP : Direction.LEFT, cellValue: {} }
        : {}),
    };
    const commandId =
      axis === 'row'
        ? kind === 'insert'
          ? INSERT_ROW_BY_RANGE_COMMAND
          : REMOVE_ROW_BY_RANGE_COMMAND
        : kind === 'insert'
          ? INSERT_COL_BY_RANGE_COMMAND
          : REMOVE_COL_BY_RANGE_COMMAND;
    // 监听器会抛 CustomCommandExecutionError 取消引擎 mutation，所以 syncExecuteCommand 返回 false；
    // 命令已经交给上层事务了，这里返回 true 表示"已请求"。
    commands.syncExecuteCommand(commandId, params);
    return true;
  }

  /* ------------------------------------------------------------ 公式拖拽填充 */

  interface AutoFillRequest {
    readonly source: CellRect;
    readonly target: CellRect;
  }

  function rectOf(value: unknown): CellRect | null {
    if (value === null || typeof value !== 'object') return null;
    const range = value as {
      readonly startRow?: unknown;
      readonly endRow?: unknown;
      readonly startColumn?: unknown;
      readonly endColumn?: unknown;
    };
    const startRow = Number(range.startRow);
    const endRow = Number(range.endRow);
    const startColumn = Number(range.startColumn);
    const endColumn = Number(range.endColumn);
    if (
      !Number.isInteger(startRow) ||
      !Number.isInteger(endRow) ||
      !Number.isInteger(startColumn) ||
      !Number.isInteger(endColumn)
    ) {
      return null;
    }
    if (startRow < 0 || startColumn < 0 || endRow < startRow || endColumn < startColumn) {
      return null;
    }
    return { startRow, endRow, startColumn, endColumn };
  }

  /** 引擎的 auto-fill 命令参数 → 本表上的源 / 目标矩形；不是当前表 / 形状不对返回 null。 */
  function autoFillRequestOf(command: {
    readonly id: string;
    readonly params?: unknown;
  }): AutoFillRequest | null {
    if (shown === null) return null;
    const fWorksheet = univerAPI.getActiveWorkbook()?.getActiveSheet();
    if (fWorksheet === undefined) return null;
    const worksheet = fWorksheet.getSheet();
    const params = (command.params ?? {}) as {
      readonly unitId?: unknown;
      readonly subUnitId?: unknown;
      readonly sourceRange?: unknown;
      readonly targetRange?: unknown;
    };
    if (params.unitId !== undefined && params.unitId !== worksheet.getUnitId()) return null;
    if (params.subUnitId !== undefined && params.subUnitId !== worksheet.getSheetId()) return null;
    const source = rectOf(params.sourceRange);
    const target = rectOf(params.targetRange);
    if (source === null || target === null) return null;
    return { source, target };
  }

  function fillProblemMessage(problem: FillProblem): string {
    switch (problem.code) {
      case 'out-of-rows':
        return t('adapter.fillOutOfRows');
      case 'out-of-cols':
        return t('adapter.fillOutOfCols');
      case 'shrink':
      case 'misaligned':
      case 'invalid-source':
      case 'invalid-target':
      case 'no-target':
        return t('adapter.fillUnsupported');
      case 'formula-unsupported':
        return t('adapter.fillFormulaUnsupported', {
          coord: problem.coord,
          reason: problem.reason,
        });
      case 'formula-out-of-range':
        return t('adapter.fillFormulaOutOfRange', {
          coord: problem.coord,
          reference: problem.reference,
        });
      case 'formula-syntax':
        return t('adapter.fillFormulaSyntax', { coord: problem.coord });
    }
  }

  /**
   * 等引擎这一轮重算静下来：最后一次「结果已应用 / 算完」之后 `RECALC_QUIET_MS` 没有新事件，
   * 或到了兜底期限（返回 false）。填充期间 `fillInFlight` 让所有值变事件都不折成事务。
   */
  function waitForFillCalculation(trigger: () => void): Promise<boolean> {
    return new Promise((resolve) => {
      let settled = false;
      let quietTimer: ReturnType<typeof setTimeout> | null = null;
      let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
      const disposables: { dispose(): void }[] = [];
      const finish = (timedOut: boolean): void => {
        if (settled) return;
        settled = true;
        if (quietTimer !== null) clearTimeout(quietTimer);
        if (deadlineTimer !== null) clearTimeout(deadlineTimer);
        for (const disposable of disposables) disposable.dispose();
        resolve(!timedOut);
      };
      const bump = (): void => {
        if (settled) return;
        if (quietTimer !== null) clearTimeout(quietTimer);
        quietTimer = setTimeout(() => finish(false), RECALC_QUIET_MS);
      };
      disposables.push(formulaEngine.calculationResultApplied(() => bump()));
      disposables.push(formulaEngine.calculationEnd(() => bump()));
      deadlineTimer = setTimeout(() => finish(true), RECALC_DEADLINE_MS);
      trigger();
    });
  }

  class FillNotWritten extends Error {}

  /** 把这次填充预写到目标格的引擎内容退回原样（主进程拒单 / 算不出值时）。 */
  function restoreEngineCells(
    cells: readonly {
      readonly row: number;
      readonly col: number;
      readonly formula: string;
      readonly value: string;
      readonly kind: 'text' | 'number';
    }[],
  ): void {
    if (cells.length === 0) return;
    // 先清掉原本不是公式的格子上被填充写进去的 f，再写回原值 / 原公式。
    const noFormula = cells.filter((cell) => cell.formula === '');
    if (noFormula.length > 0) {
      writeCells(noFormula.map((cell) => ({ row: cell.row, col: cell.col, formula: null })));
    }
    const values = cells
      .filter((cell) => cell.formula === '')
      .map((cell) => ({ row: cell.row, col: cell.col, text: cell.value, kind: cell.kind }));
    if (values.length > 0) writeCells(values);
    const formulas = cells
      .filter((cell) => cell.formula !== '')
      .map((cell) => ({ row: cell.row, col: cell.col, formula: cell.formula }));
    if (formulas.length > 0) writeCells(formulas);
  }

  /**
   * 一次拖拽填充：校验 → 把目标公式预写进引擎算出值 → 构建**一笔**事务交给 Document。
   *
   * 预写与算值期间 `fillInFlight` 压住所有值变事件（不产生第二笔事务、不触发收尾吸收）；
   * 事务被接受后继续压到下一份快照投影（`sync`）落地，随后选区落在源 ∪ 目标区。
   */
  async function runAutoFill(source: CellRect, commandTarget: CellRect): Promise<void> {
    const grid = shown;
    const fWorksheet = univerAPI.getActiveWorkbook()?.getActiveSheet();
    if (grid === null || fWorksheet === undefined) return;
    if (fillInFlight) {
      notice?.(t('adapter.fillBusy'));
      return;
    }
    if (recalcPending || calculating) {
      notice?.(t('adapter.fillBusy'));
      return;
    }
    const planned = planFill({
      grid: { sheet: grid.sheet, rows: grid.rows, formulas: grid.formulas },
      source,
      commandTarget,
      extent: { rows: dataRows(grid), columns: dataColumns(grid) },
      isValidFormula: isFormulaSourceValid,
    });
    if (!planned.ok) {
      notice?.(fillProblemMessage(planned.problem));
      return;
    }
    const plan = planned.plan;

    fillInFlight = true;
    const sheet = fWorksheet;
    const previousCells: {
      readonly row: number;
      readonly col: number;
      readonly formula: string;
      readonly value: string;
      readonly kind: 'text' | 'number';
    }[] = [];
    for (const cell of plan.cells) {
      const range = sheet.getRange(cell.row, cell.col, 1, 1);
      previousCells.push({
        row: cell.row,
        col: cell.col,
        formula: range.getFormula() ?? '',
        value: literalOf(range.getValue()),
        kind: grid.rows[cell.row]?.[cell.col]?.[0] ?? 'text',
      });
    }

    try {
      const cellValue: Record<number, Record<number, Record<string, unknown>>> = {};
      for (const cell of plan.cells) {
        const line = cellValue[cell.row] ?? {};
        if (cell.kind === 'formula') {
          line[cell.col] = { f: cell.formula };
        } else if (cell.kind === 'value') {
          line[cell.col] = {
            v: cell.text,
            t: engineTypeOf(cell.cellKind, cell.text),
            f: null,
          };
        } else {
          line[cell.col] = { v: '', t: CellValueType.STRING, f: null };
        }
        cellValue[cell.row] = line;
      }

      if (plan.hasFormulas) {
        await waitForFillCalculation(() => {
          executeMutation(SET_RANGE_VALUES_MUTATION, { cellValue });
        });
      } else {
        executeMutation(SET_RANGE_VALUES_MUTATION, { cellValue });
      }

      const computed = new Map<string, string>();
      for (const cell of plan.cells) {
        if (cell.kind !== 'formula') continue;
        const range = sheet.getRange(cell.row, cell.col, 1, 1);
        const text = literalOf(range.getValue());
        if (text.trim() === '' || text.trimStart().startsWith('=') || isFormulaErrorValue(text)) {
          throw new FillNotWritten(t('adapter.fillValuePending', { a1: a1Of(cell.row, cell.col) }));
        }
        computed.set(`${cell.row}:${cell.col}`, text);
      }

      const targetKeys = new Set(plan.cells.map((cell) => `${cell.row}:${cell.col}`));
      const recalculated: { readonly row: number; readonly col: number; readonly value: string }[] =
        [];
      if (plan.hasFormulas && Object.keys(grid.formulas).length > 0) {
        const matrix = readValues();
        for (const key of Object.keys(grid.formulas)) {
          if (targetKeys.has(key)) continue;
          const [rowText = '-1', colText = '-1'] = key.split(':');
          const row = Number(rowText);
          const col = Number(colText);
          if (!Number.isInteger(row) || !Number.isInteger(col) || row < 0 || col < 0) continue;
          const before = grid.rows[row]?.[col]?.[1] ?? '';
          const after = matrix[row]?.[col] ?? '';
          if (after === before) continue;
          if (
            after.trim() === '' ||
            after.trimStart().startsWith('=') ||
            isFormulaErrorValue(after)
          ) {
            continue;
          }
          recalculated.push({ row, col, value: after });
        }
      }

      const transaction = fillTransaction(plan, {
        computed,
        previousFormulas: grid.formulas,
        recalculated,
      });
      const submit = handler;
      if (submit === null) throw new FillNotWritten(t('adapter.fillRejectedGeneric'));

      pendingSelection = {
        row: plan.selection.startRow,
        col: plan.selection.startColumn,
        rows: plan.selection.endRow - plan.selection.startRow + 1,
        cols: plan.selection.endColumn - plan.selection.startColumn + 1,
      };
      transactionCount += 1;
      const accepted = await Promise.resolve(submit(transaction)).catch(() => false);
      if (!accepted) {
        pendingSelection = null;
        restoreEngineCells(previousCells);
        fillInFlight = false;
        return;
      }
      fillAwaitingProject = true;
    } catch (error) {
      pendingSelection = null;
      restoreEngineCells(previousCells);
      fillInFlight = false;
      notice?.(error instanceof FillNotWritten ? error.message : t('adapter.fillRejectedGeneric'));
    }
  }

  /**
   * 从引擎参数里取公式闸门的判定。
   *
   * 命令层把写入放在 `value`，mutation 层放在 `cellValue`；两层之后交给同一个
   * `inputProblemIn`（`cellInputProblem` + 引擎 lexer），不各判一套。
   */
  function formulaProblemOf(
    params: unknown,
    field: 'value' | 'cellValue',
  ): FormulaInputProblem | null {
    if (params === null || typeof params !== 'object') return null;
    return inputProblemIn((params as Record<string, unknown>)[field], isFormulaSourceValid);
  }

  /** 引擎现在的公式矩阵（`getFormulas()`，空串 = 不是公式格）。 */
  function engineFormulas(): string[][] {
    const sheet = univerAPI.getActiveWorkbook()?.getActiveSheet();
    if (sheet === undefined) return [];
    const rows = Math.max(baseline.length, 1);
    const cols = Math.max(
      baseline.reduce((max, line) => Math.max(max, line.length), 0),
      1,
    );
    return sheet.getRange(0, 0, rows, cols).getFormulas();
  }

  /**
   * 把快照里的 `f` 补回引擎（自愈）。
   *
   * 引擎自己的 undo 回灌、以及任何一次整块 `setValues` 都可能让某个格子的 `f` 丢掉；
   * 丢了之后"改 A2 重算 C2"就静默失效。`f` 的唯一来源是快照的 `formula.tsv`，所以每次快照落地后对一遍。
   * 补 `f` 会触发重算，所以走重算窗口（结果仍然只吸收公式格、算不出就保留原值）。
   */
  function healFormulas(): void {
    const grid = shown;
    const sheet = univerAPI.getActiveWorkbook()?.getActiveSheet();
    if (grid === null || sheet === undefined || recalcPending || calculating) return;
    const lost: { row: number; col: number; source: string }[] = [];
    for (const [key, source] of Object.entries(grid.formulas)) {
      if (rejectedFormulas.has(key) || userIntents.has(key)) continue;
      const [rowText = '-1', colText = '-1'] = key.split(':');
      const row = Number(rowText);
      const col = Number(colText);
      if (!Number.isInteger(row) || !Number.isInteger(col)) continue;
      const range = sheet.getRange(row, col, 1, 1);
      if (range.getFormula() === source) continue;
      // 值已经不是快照里的那份 = 用户正在改这一格（比如把公式换成一个普通值）：
      // 这时候补 `f` 等于把用户的编辑撤销掉，交给 `flush` 去处理。
      const projected = grid.rows[row]?.[col]?.[1] ?? '';
      const shownText = range.getValue();
      if (literalOf(shownText) !== projected) continue;
      lost.push({ row, col, source });
    }
    if (lost.length === 0) return;
    // 补 `f` 会触发重算：走重算窗口，结果仍按"只吸收公式格 / 算不出就保留原值"处理。
    beginRecalc(grid);
    writeCells(lost.map((cell) => ({ row: cell.row, col: cell.col, formula: cell.source })));
  }

  function clearRecalcTimers(): void {
    if (recalcQuietTimer !== null) clearTimeout(recalcQuietTimer);
    if (recalcDeadlineTimer !== null) clearTimeout(recalcDeadlineTimer);
    recalcQuietTimer = null;
    recalcDeadlineTimer = null;
  }

  /**
   * 打开一张带公式的表：从现在到引擎静默之前，值变事件都**不属于用户**。
   *
   * 这一窗口是必要的：引擎把重算结果“和用户编辑走同一条命令”写回单元格，
   * 但那不是第二条写盘路径——只靠这一段把两类事件分开，收尾只认窗口内那一笔。
   */
  function beginRecalc(grid: Grid): void {
    clearRecalcTimers();
    recalcRounds = 0;
    lastRecalc = { absorbed: 0, rounds: 0, warnings: [], timedOut: false };
    if (Object.keys(grid.formulas).length === 0) {
      recalcPending = false;
      return;
    }
    recalcPending = true;
    recalcDeadlineTimer = setTimeout(() => settleRecalc(true), RECALC_DEADLINE_MS);
  }

  function scheduleSettle(): void {
    if (!recalcPending) return;
    if (recalcQuietTimer !== null) clearTimeout(recalcQuietTimer);
    recalcQuietTimer = setTimeout(() => settleRecalc(false), RECALC_QUIET_MS);
  }

  /**
   * 收尾：把引擎算完之后的值与快照比一遍，**只把公式格的新值**吸收成一笔事务。
   *
   * 三件事一次做完：不接受的格子（非公式格 / 算不出值）还原成基线、网格写回收尾后的矩阵、
   * 被接受的格子发**一笔** `cells.set`。写成之后 baseline 就是这份矩阵——它真实反映了
   * “现在和磁盘不一样的那几格”，dirty 因此是诚实的（不把重算偷成 clean，理由见 `grid-formula.ts`）。
   */
  function settleRecalc(timedOut: boolean): void {
    clearRecalcTimers();
    if (!recalcPending) return;
    recalcPending = false;
    const target = shown;
    if (target === null) return;

    const values = readValues();
    const result: RecalcResult = recalcResult(target, values);
    const previous = baseline;
    baseline = result.display.map((line) => [...line]);

    // 用户在窗口内动过的格子是**他的**，不是引擎的：不要还原、也不要拒绝。
    // 这条窗口是给"引擎算出来的值"用的；把用户的编辑也当成引擎行为，就会出现
    // "刚改完 A2 又被悄悄改回去"这种事（实测踩过）。
    const owned = new Set(userIntents.keys());
    const ownedCell = (cell: { row: number; col: number }): boolean =>
      owned.has(`${cell.row}:${cell.col}`);

    // 只写回**不接受**的格子（被拒绝的公式值 / 被引擎改动的非公式格）。
    // 被接受的公式格留在引擎算出来的样子（连 `f` 一起），所以之后再改 A2 引擎仍然会重算 C2。
    const restore: { row: number; col: number; text: string }[] = [
      ...result.touched
        .filter((cell) => !ownedCell(cell))
        .map((cell) => ({
          row: cell.row,
          col: cell.col,
          text: cell.before,
        })),
      ...result.rejected
        .filter((cell) => !ownedCell(cell))
        .map((cell) => ({
          row: cell.row,
          col: cell.col,
          text: cell.before,
        })),
    ];
    if (restore.length > 0) restoreCells(restore);
    for (const cell of result.rejected) {
      if (!ownedCell(cell)) rejectedFormulas.set(`${cell.row}:${cell.col}`, cell.reason);
    }

    // 用户动过的格子不能算进新基线：保持旧基线，让紧随其后的 `flush` 把它当普通改动发出去。
    for (const key of owned) {
      const [rowText = '-1', colText = '-1'] = key.split(':');
      const row = Number(rowText);
      const col = Number(colText);
      const line = baseline[row];
      if (line === undefined || !Number.isInteger(col)) continue;
      line[col] = previous[row]?.[col] ?? '';
    }
    if (owned.size > 0) schedule();

    // 源的落地也要在收尾里做：撤消 / 清空这类"引擎走了、我们还没发事务"的路径，
    // 光吸收值会留下"值新、源旧"的半成品。
    const changedKeys = new Set(result.absorbed.map((cell) => `${cell.row}:${cell.col}`));
    const sourceOps = formulaEdits(target.sheet, engineFormulas(), target.formulas, {
      intents: new Map(),
      valueChanged: changedKeys,
    });

    const report: RecalcReport = {
      absorbed: result.absorbed.length,
      rounds: recalcRounds,
      warnings: result.warnings,
      timedOut,
    };
    lastRecalc = report;

    const transaction: Transaction | null =
      result.transaction === null && sourceOps.length === 0
        ? null
        : {
            ops: [...(result.transaction?.ops ?? []), ...sourceOps],
          };
    if (transaction === null || handler === null) {
      recalcHandler?.(report);
      healFormulas();
      return;
    }
    transactionCount += 1;
    void Promise.resolve(handler(transaction)).then((accepted) => {
      // 主进程拒了（校验没过）：网格与基线退回收尾之前，别让界面显示一个不存在的事实。
      if (!accepted) {
        baseline = previous;
        writeValues(previous);
      }
      // 报告放在事务落地**之后**：上层收到新快照时会把自己的状态行清空（`setStatus(null)`），
      // 先说话会被后到的清理盖掉——那样“已重算 N 个公式格”就永远看不见了。
      recalcHandler?.(report);
      // 引擎算完之后 `f` 可能已经不在格子上了（结果回写只带值），补回去。
      healFormulas();
    });
  }

  /**
   * 选中整行 / 整列：`B:C` / `2:4` 本身就是行 / 列区间的 A1 写法，而且与 `style.set` 用的是同一个
   * 构造函数，所以“选中的东西”和“写进 style.css 的东西”不会对不上。
   */
  /**
   * 把记下的选区落到网格上（重建之后调用；**落成功才清掉**）。
   *
   * 落不上是**正常**的：刚加完行时引擎那边还是旧形状（少一行），`getRange` 会越界。
   * 那就在下一份投影里再落——重建是异步的，这里不能把"待生效"丢了，也不能抛给上层
   * （抛出去就是一个没人接的异常，用户看到的只是"光标没过去"）。
   */
  function applyPendingSelection(): void {
    if (pendingSelection === null) return;
    const sheet = univerAPI.getActiveWorkbook()?.getActiveSheet();
    if (sheet === undefined) return;
    const target = pendingSelection;
    let range: { activate(): void } | undefined;
    try {
      range = sheet.getRange(target.row, target.col, target.rows, target.cols);
    } catch {
      return;
    }
    if (range === undefined) return;
    range.activate();
    // 选中之后把命中格滚到可见（在冻结区 / 窗口之外时也要能看到它）。
    // 刚重建的工作簿里滚动控制器可能还没挂好（applyPendingSelection 在 rebuild 里同步调用），
    // 这时跳过滚动即可——选区已经落上了，绝不能让一个视图动作把整棵界面带崩。
    try {
      sheet.scrollToCell(target.row, target.col);
    } catch {
      // 视图滚动失败不影响选区与数据。
    }
    pendingSelection = null;
  }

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

  /**
   * 直接执行 Univer mutation：走 onCommandExecuted（会重绘），但不进 undo 栈。
   *
   * 这是**适配器自己发**写入的唯一出口（`writeCells` / 填充预写 / 样式同步）；
   * 同步窗口里的 `sheet.mutation.set-range-values` 因此可以确定不是用户粘贴——公式闸门靠它区分。
   */
  function executeMutation(id: string, params: Record<string, unknown>): void {
    const fWorksheet = univerAPI.getActiveWorkbook()?.getActiveSheet();
    if (fWorksheet === undefined) return;
    const worksheet = fWorksheet.getSheet();
    const commands = fWorksheet.getInject().get(ICommandService);
    adapterMutations += 1;
    try {
      commands.syncExecuteCommand(id, {
        unitId: worksheet.getUnitId(),
        subUnitId: worksheet.getSheetId(),
        ...params,
      });
    } finally {
      adapterMutations -= 1;
    }
  }

  /**
   * 走引擎的**命令**入口（不是 mutation）：清除内容与剪切 / 复制 / 粘贴从这里发。
   *
   * 命令入口会经过 `beforeCommandExecuted`（清除的 ranges 在那里被记成用户意图），
   * 落进引擎模型之后由 `flush` 折成一笔 Document 事务。粘贴在更深一层落成
   * `sheet.mutation.set-range-values`，公式闸门在那一层拦。
   */
  function executeSheetCommand(id: string): Promise<boolean> {
    const fWorksheet = univerAPI.getActiveWorkbook()?.getActiveSheet();
    if (fWorksheet === undefined) return Promise.resolve(false);
    const worksheet = fWorksheet.getSheet();
    const commands = fWorksheet.getInject().get(ICommandService);
    return commands
      .executeCommand(id, {
        unitId: worksheet.getUnitId(),
        subUnitId: worksheet.getSheetId(),
      })
      .catch(() => false);
  }

  /** 拿掉 Univer 自带的隐藏 / 显示行列命令（建工作簿时一次，重复调用幂等）。 */
  function disableNativeVisibilityCommands(): void {
    const fWorksheet = univerAPI.getActiveWorkbook()?.getActiveSheet();
    if (fWorksheet === undefined) return;
    const commands = fWorksheet.getInject().get(ICommandService);
    for (const id of NATIVE_VISIBILITY_COMMANDS) commands.unregisterCommand(id);
  }

  /**
   * 接管引擎的两条 resize 落点命令：`DeltaColumnWidthCommand` / `DeltaRowHeightCommand`。
   *
   * 引擎的拖拽只有两件事碰模型：拖拽中画一根幽灵线（不碰模型），pointerup 时执行**一条**
   * delta 命令（`{deltaX, anchorCol}` / `{deltaY, anchorRow}`）。把这两条命令换成"只记一下"的
   * 自己的实现，拖拽就永远不产生第二笔写入：宽度/高度最终只由我们的 `style.set` 决定。
   * 重复调用幂等（先注销再注册）。
   */
  function takeOverResizeCommands(): void {
    const fWorksheet = univerAPI.getActiveWorkbook()?.getActiveSheet();
    if (fWorksheet === undefined) return;
    const commands = fWorksheet.getInject().get(ICommandService);
    for (const [axis, id] of Object.entries(RESIZE_COMMANDS) as [ResizeAxis, string][]) {
      commands.unregisterCommand(id);
      commands.registerCommand({
        id,
        type: CommandType.COMMAND,
        handler: (_accessor, params?: unknown) => handleResize(axis, params),
      });
    }
  }

  /** 引擎松手了：算出"从多少到多少"，交给上层折成一笔；事务在这里一笔都不产生。 */
  function handleResize(axis: ResizeAxis, params: unknown): boolean {
    if (cancelledResize) {
      cancelledResize = false;
      notice?.(t('adapter.resizeCanceled'));
      return true;
    }
    const fWorksheet = univerAPI.getActiveWorkbook()?.getActiveSheet();
    if (fWorksheet === undefined) return false;
    const looked = (params ?? {}) as {
      readonly deltaX?: unknown;
      readonly deltaY?: unknown;
      readonly anchorCol?: unknown;
      readonly anchorRow?: unknown;
    };
    const index = axis === 'columns' ? looked.anchorCol : looked.anchorRow;
    const delta = axis === 'columns' ? looked.deltaX : looked.deltaY;
    if (typeof index !== 'number' || typeof delta !== 'number') return false;
    const from =
      axis === 'columns' ? fWorksheet.getColumnWidth(index) : fWorksheet.getRowHeight(index);
    resizeHandler?.({ axis, index, from, to: from + delta });
    return true;
  }

  /**
   * 某行 / 某列边界的页面坐标——e2e 要用真实指针去抓那个拉伸手柄。
   *
   * 算的是引擎自己的布局：行的 `getOffsetByRow` 与列一样把行头 / 列头算进偏移，
   * 所以 `边界 = 容器原点 + 表头尺寸 + 前面各行/列的尺寸`。
   *
   * 缩放是整块画布的 `scene.scale`（表头一起缩），所以偏移整体乘 `getZoomRatio()`：
   * e2e 在 150% 下抓手柄，抓的才是屏幕上真正画出来的那根线。
   */
  function boundaryOf(kind: ResizeAxis, index: number): { x: number; y: number } | null {
    const fWorksheet = univerAPI.getActiveWorkbook()?.getActiveSheet();
    if (fWorksheet === undefined) return null;
    const worksheet = fWorksheet.getSheet();
    const config = worksheet.getConfig();
    const zoom = worksheet.getZoomRatio() || 1;
    // 与引擎一致：行头宽度至少放得下行号（`_dynamicallyUpdateRowHeaderWidth`）。
    const rowHeaderWidth = Math.max(
      config.rowHeader.width,
      `${worksheet.getRowCount()}`.length * 8,
    );
    const columnHeaderHeight = config.columnHeader.height;
    const rect = container.getBoundingClientRect();
    if (kind === 'columns') {
      let offset = rowHeaderWidth;
      // 右边界：把这一列自己也算进去（拖的是它的右边）。
      for (let column = 0; column <= index; column += 1) offset += worksheet.getColumnWidth(column);
      return {
        x: rect.left + offset * zoom,
        y: rect.top + (columnHeaderHeight / 2) * zoom,
      };
    }
    let offset = columnHeaderHeight;
    for (let row = 0; row <= index; row += 1) offset += worksheet.getRowHeight(row);
    return {
      x: rect.left + (rowHeaderWidth / 2) * zoom,
      y: rect.top + offset * zoom,
    };
  }

  /** 某格右下角的页面坐标（填充手柄就画在这个角上）。同样按引擎的缩放比例换算。 */
  function cellCornerOf(row: number, col: number): { x: number; y: number } | null {
    const fWorksheet = univerAPI.getActiveWorkbook()?.getActiveSheet();
    if (fWorksheet === undefined) return null;
    const worksheet = fWorksheet.getSheet();
    const config = worksheet.getConfig();
    const zoom = worksheet.getZoomRatio() || 1;
    const rowHeaderWidth = Math.max(
      config.rowHeader.width,
      `${worksheet.getRowCount()}`.length * 8,
    );
    const columnHeaderHeight = config.columnHeader.height;
    const rect = container.getBoundingClientRect();
    let offsetX = rowHeaderWidth;
    for (let column = 0; column <= col; column += 1) offsetX += worksheet.getColumnWidth(column);
    let offsetY = columnHeaderHeight;
    for (let index = 0; index <= row; index += 1) offsetY += worksheet.getRowHeight(index);
    return { x: rect.left + offsetX * zoom, y: rect.top + offsetY * zoom };
  }

  /** 一条行 / 列区间的 mutation 参数（宽高与隐藏都只认一个轴）。 */
  type LineRangeParam = {
    readonly startRow: number;
    readonly endRow: number;
    readonly startColumn: number;
    readonly endColumn: number;
  };

  const rowRange = (row: number): LineRangeParam => ({
    startRow: row,
    endRow: row,
    startColumn: 0,
    endColumn: 0,
  });

  const columnRange = (column: number): LineRangeParam => ({
    startRow: 0,
    endRow: 0,
    startColumn: column,
    endColumn: column,
  });

  /** 把同一目标值的行 / 列归成一条 mutation，值不同的分开写。 */
  function groupBy(targets: readonly { readonly index: number; readonly size: number }[]) {
    const groups = new Map<number, number[]>();
    for (const { index, size } of targets) {
      const list = groups.get(size) ?? [];
      list.push(index);
      groups.set(size, list);
    }
    return groups;
  }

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

    // 行高：变化的行按目标值分组；回到默认高度就写默认值（删除覆盖不会重算骨架）。
    const rowSizes: { index: number; size: number }[] = [];
    const hideRows: number[] = [];
    const showRows: number[] = [];
    const rowCount = Math.max(
      previous.rowHeights.length,
      next.rowHeights.length,
      previous.hiddenRows.length,
      next.hiddenRows.length,
      previous.filterHiddenRows.length,
      next.filterHiddenRows.length,
    );
    for (let row = 0; row < rowCount; row += 1) {
      const oldHeight = previous.rowHeights[row] ?? null;
      const newHeight = next.rowHeights[row] ?? null;
      if (oldHeight !== newHeight)
        rowSizes.push({ index: row, size: newHeight ?? DEFAULT_ROW_HEIGHT });
      // 可见性取"手动隐藏 ∪ 筛选隐藏"的**并集**：清除筛选时只把后一份翻回 false，
      // 手动隐藏的行在新网格里仍是 true，于是不会被顺带放出来。
      const oldHidden = isRowHidden(previous, row);
      const newHidden = isRowHidden(next, row);
      if (oldHidden !== newHidden) (newHidden ? hideRows : showRows).push(row);
    }
    for (const [height, rows] of groupBy(rowSizes)) {
      executeMutation(SET_ROW_HEIGHT_MUTATION, {
        rowHeight: height,
        ranges: rows.map(rowRange),
      });
    }
    if (hideRows.length > 0) {
      executeMutation(SET_ROW_HIDDEN_MUTATION, { ranges: hideRows.map(rowRange) });
    }
    if (showRows.length > 0) {
      executeMutation(SET_ROW_VISIBLE_MUTATION, { ranges: showRows.map(rowRange) });
    }

    // 列宽：同一条口径。
    const columnSizes: { index: number; size: number }[] = [];
    const hideColumns: number[] = [];
    const showColumns: number[] = [];
    const columnCount = Math.max(
      previous.columnWidths.length,
      next.columnWidths.length,
      previous.hiddenColumns.length,
      next.hiddenColumns.length,
    );
    for (let col = 0; col < columnCount; col += 1) {
      const oldWidth = previous.columnWidths[col] ?? null;
      const newWidth = next.columnWidths[col] ?? null;
      if (oldWidth !== newWidth) {
        columnSizes.push({ index: col, size: newWidth ?? DEFAULT_COLUMN_WIDTH });
      }
      const oldHidden = previous.hiddenColumns[col] ?? false;
      const newHidden = next.hiddenColumns[col] ?? false;
      if (oldHidden !== newHidden) (newHidden ? hideColumns : showColumns).push(col);
    }
    for (const [width, columns] of groupBy(columnSizes)) {
      executeMutation(SET_COL_WIDTH_MUTATION, {
        colWidth: width,
        ranges: columns.map(columnRange),
      });
    }
    if (hideColumns.length > 0) {
      executeMutation(SET_COL_HIDDEN_MUTATION, { ranges: hideColumns.map(columnRange) });
    }
    if (showColumns.length > 0) {
      executeMutation(SET_COL_VISIBLE_MUTATION, { ranges: showColumns.map(columnRange) });
    }
  }

  /** 把值写回网格（`muted` 期间不会反过来触发一次事务）。 */
  /**
   * 所有"我们把值/公式写回网格"的动作只有这一个出口。
   *
   * 三条硬要求，缺一条就会出事：
   *
   * 1. **走 mutation，不走 `setValues` / `setValue` 命令**：命令会进 Univer 的 undo 栈，
   *    于是用户按 Ctrl+Z 撤销的是我们自己的"投影同步"，不是他刚才那次编辑（实测：撤销把另一个
   *    公式格的 `f` 抹了，用户的改动纹丝不动）。
   * 2. **不碰 `f`**：`covertCellValues` 会把普通值规范化成 `{v, p:null, f:null, si:null}`，
   *    `f: null` 在 `overwriteCellPropertiesSet` 里就是"把这格不再是公式"——整块写值于是顺手
   *    抹掉了公式注册，之后改 A2 不再重算 C2。这里只写我们真正要改的属性。
   * 3. 写公式就只写 `{f}`（`v` 的类型自动保留），写值就只写 `{v, t}`，两边都不越界。
   */
  function writeCells(cells: readonly WriteCell[]): void {
    if (cells.length === 0) return;
    const cellValue: Record<number, Record<number, Record<string, unknown>>> = {};
    for (const cell of cells) {
      const line = cellValue[cell.row] ?? {};
      line[cell.col] =
        cell.formula === undefined
          ? { v: cell.text ?? '', t: engineTypeOf(cell.kind ?? 'text', cell.text ?? '') }
          : cell.formula === null
            ? { f: null }
            : { f: cell.formula };
      cellValue[cell.row] = line;
    }
    muted = true;
    try {
      executeMutation(SET_RANGE_VALUES_MUTATION, { cellValue });
    } finally {
      muted = false;
    }
  }

  function writeValues(values: readonly (readonly string[])[]): void {
    const cells: WriteCell[] = [];
    values.forEach((line, row) => {
      line.forEach((text, col) => {
        cells.push({ row, col, text, kind: kindAt(row, col) });
      });
    });
    writeCells(cells);
  }

  /** 当前投影里某一格的模型判别式；草稿区 / 表外按文本算（不会把未知的 `"50"` 当数字）。 */
  function kindAt(row: number, col: number): 'text' | 'number' {
    return shown?.rows[row]?.[col]?.[0] ?? 'text';
  }

  /**
   * 只写**真的变了**的那几块（`diffEdits` 的结果）。
   *
   * 为什么不整份写：整块 `setValues` 会把没变的格子也重写一遍，于是"用户刚敲进去的数字"
   * 会被我们自己的写回按另一套类型落格（界面上的对齐跟着变）——值没变就不该碰它。
   * 这条对公式格更重要（整块写会把格子上的 `f` 抹掉，只能靠 `healFormulas` 补）。
   */
  function writeEdits(edits: readonly GridEdit[]): void {
    const cells: WriteCell[] = [];
    for (const edit of edits) {
      edit.values.forEach((line, rowOffset) => {
        line.forEach((text, colOffset) => {
          const row = edit.row + rowOffset;
          const col = edit.col + colOffset;
          cells.push({ row, col, text, kind: kindAt(row, col) });
        });
      });
    }
    writeCells(cells);
  }

  function restoreCells(cells: readonly { row: number; col: number; text: string }[]): void {
    writeCells(
      cells.map((cell) => ({
        row: cell.row,
        col: cell.col,
        text: cell.text,
        kind: kindAt(cell.row, cell.col),
      })),
    );
  }

  /**
   * 当前网格里的文本矩阵。
   *
   * 默认只读**数据范围**（`shown` 的 extent）：草稿区不是数据，把它掺进只有引擎关心的路径
   * （重算收尾 / 变化判定 / 整块写回）里，等于凭空多出一行一列让引擎算——
   * 那正是"改完 A2、A2 却变成文本格"这类怪事最容易钻进来的地方。
   * 需要连草稿区一起读的只有一处：`flush`（用户可能正好敲在边界外的那一格上）。
   */
  function readValues(rows?: number, cols?: number): string[][] {
    const sheet = univerAPI.getActiveWorkbook()?.getActiveSheet();
    if (sheet === undefined) return baseline;
    const rowCount = rows ?? (shown === null ? Math.max(baseline.length, 1) : dataRows(shown));
    const colCount =
      cols ??
      (shown === null
        ? Math.max(
            baseline.reduce((max, line) => Math.max(max, line.length), 0),
            1,
          )
        : dataColumns(shown));
    const values = sheet.getRange(0, 0, rowCount, colCount).getValues();
    return sized(
      values.map((line) => line.map((value) => literalOf(value))),
      rowCount,
      colCount,
    );
  }

  /** 连**草稿区**一起读：只在 `flush` 里用（边界外那一格敲进去的值也得看得见）。 */
  function readRenderedValues(): string[][] {
    if (shown === null) return readValues();
    return readValues(renderedRows(shown), renderedColumns(shown));
  }

  function flush(): void {
    flushTimer = null;
    // 重算窗口 / 引擎正在算 / 填充进行中：这些期间的值变都来自引擎，不是用户。
    if (muted || fillInFlight || recalcPending || calculating || shown === null || handler === null)
      return;
    if (!activeSheetIsShown()) return;
    const engine = engineFormulas();
    const current = readRenderedValues();

    // 公式格读出来是空值，只可能是"还在算"（新公式刚落地、`v` 还没回来）。
    // 那不是"用户清空了这一格"：保留基线里的值，等算完那一次 flush 再来。
    current.forEach((line, row) => {
      line.forEach((text, col) => {
        if (text !== '' || (engine[row]?.[col] ?? '') === '') return;
        line[col] = baseline[row]?.[col] ?? '';
      });
    });

    const edits = diffEdits(baseline, current);
    // 强制文本可能和基线"看起来一样"但类型不同（`5` 数字 → `'5` 文本）：值没变也要交 cells.set，
    // 否则文档不会把 `5` 写成 `"5"`。类型看快照里的判别式，不看字面量。
    for (const key of userForcedText) {
      const [rowText = '', colText = ''] = key.split(':');
      const row = Number(rowText);
      const col = Number(colText);
      if (!Number.isInteger(row) || !Number.isInteger(col) || row < 0 || col < 0) continue;
      const text = current[row]?.[col] ?? '';
      if (text !== (baseline[row]?.[col] ?? '')) continue;
      const existing = shown.rows[row]?.[col];
      if (existing === undefined || existing[0] === 'text') continue;
      edits.push({ row, col, values: [[text]] });
    }

    // 值变了 → `cells.set` / `cells.clear`；源变了 → `formula.set`（同一条动作、同一笔事务）。
    // 两条分开算的理由见 `grid-formula.ts` 的 `formulaEdits`：值不等于源（spec 05 §3）。
    const changed = new Set<string>();
    for (const edit of edits) {
      edit.values.forEach((line, rowOffset) => {
        line.forEach((_, colOffset) => {
          changed.add(`${edit.row + rowOffset}:${edit.col + colOffset}`);
        });
      });
    }
    // 用户动过这个格子就不再“拒绝”：让他自己改值/再敲一次公式。
    for (const key of changed) rejectedFormulas.delete(key);
    // 删条目是**用户意图**，不是从"引擎读不到 f"推断出来的：引擎算出来的那几格没有这个资格。
    const deletable = new Set([...changed].filter((key) => !engineCalculated.has(key)));
    engineCalculated.clear();
    const formulaOps = formulaEdits(shown.sheet, engine, shown.formulas, {
      intents: userIntents,
      valueChanged: deletable,
    });
    const forcedText = new Set(userForcedText);
    userIntents.clear();
    userForcedText.clear();
    if (edits.length === 0 && formulaOps.length === 0) return;

    const transaction: Transaction = {
      ops: [
        ...(edits.length === 0 ? [] : fromGrid(shown.sheet, edits, { forcedText }).ops),
        ...formulaOps,
      ],
    };
    transactionCount += 1;
    const previous = baseline;
    baseline = current;
    void Promise.resolve(handler(transaction)).then((accepted) => {
      // 主进程拒了这笔（校验没过）：快照没变，网格退回原值，别让界面显示一个不存在的事实。
      if (!accepted) {
        baseline = previous;
        writeValues(previous);
        return;
      }
      // 新条目落地之后对一遍 `f`：引擎在结果回写时可能已经把 `f` 从格子上抹掉了，
      // 不补回去的话"下次改 A2 自动重算"就静默失效（要等下一次快照推送才自愈，中间是坏窗口）。
      healFormulas();
    });
  }

  function schedule(): void {
    if (muted || fillInFlight || calculating || flushTimer !== null) return;
    // 公式编辑中在别的表上点选引用：Univer 的活动表暂时不是 `shown` 那张，值变事件不是这次编辑的
    // 落点（而且按 `shown` 的形状去读活动表会越界）；等引擎提交 / 取消后切回原表再收。
    if (!activeSheetIsShown()) return;
    // 0ms 宏任务：Univer 一个动作可能发多次值变事件（撤销会回灌多块），排到栈退完之后统一算一次。
    flushTimer = setTimeout(flush, 0);
  }

  /** 当前活动表是不是 `shown`（公式跨表点选期间活动表会临时是另一张）。 */
  function activeSheetIsShown(): boolean {
    const sheet = univerAPI.getActiveWorkbook()?.getActiveSheet();
    return sheet !== undefined && sheet !== null && sheet.getSheetId() === SHEET_ID;
  }

  /**
   * 现在是不是正在格子里编辑一个**公式**（编辑器已打开，且正文以 `=` 开头）。
   *
   * 读的是引擎的编辑器状态（`IEditorBridgeService` / `IEditorService`），不猜 DOM、不看按键历史：
   * 引擎自己决定编辑器什么时候算打开，我们只问它。普通文本编辑（`abc`）返回 `false`，
   * 换表仍走原来的整份重建路径，不改变已有行为。
   */
  function isEditingFormula(): boolean {
    const workbook = univerAPI.getActiveWorkbook();
    if (workbook === null) return false;
    const sheet = workbook.getActiveSheet();
    if (sheet === undefined) return false;
    const injector = sheet.getInject();
    const bridge = injector.get(IEditorBridgeService);
    if (!bridge.isVisible()?.visible) return false;
    const location = bridge.getEditLocation();
    if (location === null || location === undefined) return false;
    const editor = injector.get(IEditorService).getEditor(location.editorUnitId);
    const stream = editor?.getDocumentDataModel()?.getBody()?.dataStream ?? '';
    return stream.trimStart().startsWith('=');
  }

  /**
   * 公式栏提交：把栏里的**原文**交给引擎自己的格内提交。
   *
   * 这三步就是"在格子里敲完按 Enter"本身：`startEditing()` 打开引擎的格内编辑器，
   * `replaceText(原文)` 把栏里的字放进去，`endEditingAsync(true)` 发 ENTER 收尾。
   * 收尾会走 `_handleEditorInvisible` → `getCellDataByInput`（前导 `'` 在这里得到
   * `t = FORCE_STRING`）→ `sheet.command.set-range-values`（我们的公式闸门挂在它前面）
   * → 值变事件 → `flush` 折成**一笔**事务。这里没有第二条写入路径。
   *
   * 编辑器只在同一个任务里开合一次：开始 → 写入 → 结束，画布没有机会把它画出来。
   * 返回 `false` 表示**没能**交给引擎（格内编辑器正开着 / 当前表不对 / 引擎拒绝开编辑器），
   * 调用方负责把草稿还给用户。
   */
  async function commitFormulaBar(row: number, col: number, text: string): Promise<boolean> {
    const workbook = univerAPI.getActiveWorkbook();
    if (workbook === null || shown === null) return false;
    // 跨表点选之后引擎的活动表是临时挂进来的那张：先切回当前投影的表，提交才落在原格上。
    endSheetPick();
    if (!activeSheetIsShown()) return false;
    const sheet = workbook.getActiveSheet();
    if (sheet === undefined) return false;
    const injector = sheet.getInject();
    const bridge = injector.get(IEditorBridgeService);
    // 格内编辑器开着时不能抢：那样会把用户正在写的格内草稿当成公式栏这次提交交出去。
    if (bridge.isVisible().visible) return false;
    // 提交目标必须是引擎的活动格；不一致就先选中它（只动选区，不写任何值）。
    const active = sheet.getSelection()?.getActiveRange()?.getRange();
    if (active === undefined || active.startRow !== row || active.startColumn !== col) {
      if (!sheet.getRange(row, col, 1, 1).activate()) return false;
    }
    if (!workbook.startEditing()) return false;
    const location = bridge.getEditLocation();
    const editor = injector
      .get(IEditorService)
      .getEditor(location?.editorUnitId ?? DOCS_NORMAL_EDITOR_UNIT_ID_KEY);
    if (editor === null || editor === undefined) {
      await workbook.abortEditingAsync();
      return false;
    }
    editor.replaceText(text);
    // true = 提交（与格内按 Enter 同一个 keycode），然后引擎自己把选区下移一格。
    await workbook.endEditingAsync(true);
    return true;
  }

  /**
   * 公式编辑中点侧栏换表：把目标表按需挂进当前工作簿并原生切过去，**不 dispose 工作簿**。
   *
   * 引擎的格内公式编辑器（`isSupportAcrossSheet: true`）会在当前工作簿的活动表上监听选区变化，
   * 于是用户在刚切过去的表上点选 / 拖选时，引用（`Sheet2!A1` / `'My Sheet'!A1:B2`）由引擎自己插进
   * 原表的公式编辑器；提交仍走同一条 `sheet.command.set-range-values` 闸门，Esc 原生取消并切回原表。
   * 这里不碰快照、不产生事务、不改 dirty、不进撤销栈；临时挂的表没有公式，不触发重算。
   */
  /**
   * 跨表点选：把目标表按需挂进当前工作簿（不 dispose、不碰快照），并切过去。
   * 返回挂好的 sheetId；`null` = 当前没有工作簿。
   */
  function mountPickSheet(grid: Grid): string | null {
    const workbook = univerAPI.getActiveWorkbook();
    if (workbook === null || shown === null) return null;
    let sheetId = pickSheetIds.get(grid.sheet);
    if (sheetId === undefined) {
      if (grid.sheet === shown.sheet) {
        sheetId = SHEET_ID;
      } else {
        const created = workbook.create(grid.sheet, renderedRows(grid), renderedColumns(grid), {
          // 缩放是"每个工作表一份"的引擎状态：临时挂的表也按当前比例建，否则公式点选时画面会跳回 100%。
          sheet: toPickSheetData(grid, zoomRatio),
        });
        sheetId = created.getSheetId();
        clearEngineUndoStack();
      }
      pickSheetIds.set(grid.sheet, sheetId);
    }
    return sheetId;
  }

  /** 切到挂好的点选表，并保证它有一个普通选区（引擎的权限判定要读它）。 */
  function activatePickSheet(sheetId: string): boolean {
    const workbook = univerAPI.getActiveWorkbook();
    const injector = workbook?.getActiveSheet()?.getInject();
    const target = workbook?.getSheetBySheetId(sheetId);
    if (workbook === null || injector === undefined || target === null || target === undefined) {
      return false;
    }
    workbook.setActiveSheet(target);
    // 新挂出来的表还没有“普通选区”（公式编辑时的点选走 RefSelectionsService），而引擎在
    // 往格内编辑器敲字时会拿普通选区做一次权限判定：没有选区就误判成“无权限编辑”弹窗。
    // 所以给目标表补一个 A1 普通选区（fromCurrentSelection 绕过 ref 模式；只写选区、不碰值）。
    const selections = injector.get(SheetsSelectionsService);
    if (
      selections.getCurrentLastSelection() === null ||
      selections.getCurrentLastSelection() === undefined
    ) {
      const range = target.getRange(0, 0, 1, 1).getRange();
      injector.get(ICommandService).syncExecuteCommand('sheet.operation.set-selections', {
        unitId: workbook.getId(),
        subUnitId: target.getSheetId(),
        fromCurrentSelection: true,
        selections: [
          {
            range,
            primary: {
              actualRow: 0,
              actualColumn: 0,
              isMerged: false,
              isMergedMainCell: false,
              startRow: 0,
              startColumn: 0,
              endRow: 0,
              endColumn: 0,
            },
            style: null,
          },
        ],
      });
    }
    clearEngineUndoStack();
    return true;
  }

  function pickSheetForFormula(grid: Grid): boolean {
    const workbook = univerAPI.getActiveWorkbook();
    if (workbook === null || shown === null || !isEditingFormula()) return false;
    const active = workbook.getActiveSheet();
    const injector = active?.getInject();
    const editing = injector?.get(IEditorBridgeService).getEditLocation();
    if (injector === undefined || editing === null || editing === undefined) return false;
    const sheetId = mountPickSheet(grid);
    if (sheetId === null || !activatePickSheet(sheetId)) return false;
    // 点侧栏按钮会把 DOM 焦点从格内编辑器带走；把编辑器的 DOM 焦点与焦点上下文都拿回来，
    // 否则接下来敲的键会被当成“在当前表新开一个单元格编辑”。
    const editors = injector.get(IEditorService);
    editors.getEditor(editing.editorUnitId)?.focus();
    editors.focus(editing.editorUnitId);
    return true;
  }

  /**
   * 公式栏编辑中点侧栏换表：只把引擎的活动表切过去（点选要用它），**不改 `shown`、不重建**。
   * 提交 / Esc 时 `endSheetPick()` 切回原表，原表一直在这个工作簿里。
   */
  function showSheetForPick(grid: Grid): boolean {
    const sheetId = mountPickSheet(grid);
    return sheetId !== null && activatePickSheet(sheetId);
  }

  /** 公式栏点选结束：引擎切回当前投影的那张表（幂等）。 */
  function endSheetPick(): void {
    const workbook = univerAPI.getActiveWorkbook();
    if (workbook === null) return;
    const active = workbook.getActiveSheet();
    if (active === undefined || active.getSheetId() === SHEET_ID) return;
    const original = workbook.getSheetBySheetId(SHEET_ID);
    if (original !== null && original !== undefined) workbook.setActiveSheet(original);
  }

  /**
   * 公式栏点选：把引擎当前选区序列化成 A1 引用串。
   *
   * 同表是 `A2` / `A2:B3`；跨表是 `Sheet2!A2`，需要引号时按引擎的 Excel 规则写成
   * `'My Sheet'!A2:B3`（`serializeRangeWithSheet` 里的 `needsQuoting`，不另写一套判定）。
   * 只生成引用，不改草稿——拼进草稿与光标位置由 `App`/`insertReference` 做。
   */
  function pickReference(): string | null {
    const workbook = univerAPI.getActiveWorkbook();
    const sheet = workbook?.getActiveSheet();
    if (workbook === null || sheet === undefined || shown === null) return null;
    const selected = sheet.getSelection()?.getActiveRange() ?? sheet.getActiveRange();
    const range = selected?.getRange();
    if (range === undefined) return null;
    const sheetName = sheet.getSheetName();
    return sheetName === shown.sheet
      ? serializeRange(range)
      : serializeRangeWithSheet(sheetName, range);
  }

  return {
    project(grid: Grid): void {
      if (fillAwaitingProject) {
        fillAwaitingProject = false;
        fillInFlight = false;
      }
      const key = projectionKey(grid);
      if (shown === null || key !== shownKey) {
        rebuild(grid, key);
        return;
      }
      // 公式编辑跨表点选期间，引擎的活动表是 `pickSheetForFormula` 临时挂出来的那张，
      // 而 `grid` 仍是原表。这时 sync 会拿原表去读写另一张活动表（顶掉编辑器 / 写错表），
      // 所以等引擎提交或 Esc 切回原表之后再投影。快照推送（包括"未保存内容"诊断的
      // 防抖刷新）因此在点选期间只是缓冲区里更新，不会碰引擎。
      if (!activeSheetIsShown()) return;
      sync(grid);
    },
    pickSheetForFormula,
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
    selectCell(row: number, col: number): void {
      pendingSelection = { row, col, rows: 1, cols: 1 };
      applyPendingSelection();
    },
    selectRange(row: number, col: number, rows: number, cols: number): void {
      pendingSelection = {
        row,
        col,
        rows: Math.max(1, Math.trunc(rows)),
        cols: Math.max(1, Math.trunc(cols)),
      };
      applyPendingSelection();
    },
    selectCellAfterRebuild(row: number, col: number): void {
      pendingSelection = { row, col, rows: 1, cols: 1 };
    },
    selectRangeAfterRebuild(row: number, col: number, rows: number, cols: number): void {
      pendingSelection = {
        row,
        col,
        rows: Math.max(1, Math.trunc(rows)),
        cols: Math.max(1, Math.trunc(cols)),
      };
    },
    clearSelectionContents: () => executeSheetCommand(CLEAR_SELECTION_CONTENT_COMMAND),
    copySelection: () => executeSheetCommand(COPY_COMMAND),
    cutSelection: () => executeSheetCommand(CUT_COMMAND),
    pasteClipboard: () => executeSheetCommand(PASTE_COMMAND),
    focusGrid(): void {
      cancelFocusRetry();
      attemptGridFocus();
    },
    commitFormulaBar,
    showSheetForPick,
    endSheetPick,
    pickReference,
    onLineCommand(next: LineCommandHandler): void {
      rowHandler = next;
    },
    onFreezeCommand(next: FreezeCommandHandler): void {
      freezeHandler = next;
    },
    onHistory(next: HistoryHandler): void {
      historyHandler = next;
    },
    requestInsertRows(at: number, count: number): boolean {
      return requestLineEngineCommand('row', 'insert', at, count);
    },
    requestDeleteRows(at: number, count: number): boolean {
      return requestLineEngineCommand('row', 'delete', at, count);
    },
    requestInsertColumns(at: number, count: number): boolean {
      return requestLineEngineCommand('col', 'insert', at, count);
    },
    requestDeleteColumns(at: number, count: number): boolean {
      return requestLineEngineCommand('col', 'delete', at, count);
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
    onResize(next: ResizeHandler): void {
      resizeHandler = next;
    },
    cancelPendingResize(): void {
      cancelledResize = true;
    },
    noteApply(): void {
      applyCount += 1;
    },
    onNotice(listener: (message: string) => void): void {
      notice = listener;
    },
    onRecalc(next: (report: RecalcReport) => void): void {
      recalcHandler = next;
    },
    onSelectionChange(next: (selection: SheetdownSelection | null) => void): void {
      selectionHandler = next;
      selectionHandler?.(activeSelectionInfo());
    },
    setZoom(ratio: number): boolean {
      // 调用方已经钳过 50%–200%；这里再钳一次，防止将来有别的调用方绕过 `grid-zoom.ts`。
      zoomRatio = Math.min(ZOOM_MAX_RATIO, Math.max(ZOOM_MIN_RATIO, ratio));
      return applyZoom();
    },
    getZoom(): number {
      const fWorksheet = univerAPI.getActiveWorkbook()?.getActiveSheet();
      if (fWorksheet === undefined) return zoomRatio;
      return fWorksheet.getZoom();
    },
    dispose(): void {
      cancelFocusRetry();
      if (flushTimer !== null) clearTimeout(flushTimer);
      flushTimer = null;
      clearRecalcTimers();
      recalcPending = false;
      for (const dispose of formulaSubscriptions) dispose.dispose();
      for (const dispose of selectionSubscription) dispose.dispose();
      commandSubscription.dispose();
      clearInterval(selectionPoller);
      window.removeEventListener('pointerdown', onPointerDown, { capture: true });
      container.removeEventListener('focusin', onFocusIn);
      container.removeEventListener('wheel', onWheel);
      for (const dispose of listeners.splice(0)) dispose();
      univerAPI.getActiveWorkbook()?.dispose();
      shown = null;
      shownKey = '';
      pickSheetIds.clear();
      rowHandler = null;
      freezeHandler = null;
      historyHandler = null;
    },
  };

  function projectionKey(grid: Grid): string {
    // 样式、行高、隐藏、列宽都不参与重建判定：它们走 sync 就地增量推给 Univer。
    return [
      grid.workbook,
      grid.sheet,
      grid.title,
      grid.freeze.rows,
      grid.freeze.columns,
      grid.rowCount,
      grid.columnCount,
      grid.draftRows,
      grid.draftColumns,
    ].join('|');
  }

  /** 换表 / 换形状：整份重建。重建之后这一份网格就是基线。 */
  function rebuild(grid: Grid, key: string): void {
    univerAPI.getActiveWorkbook()?.dispose();
    const workbook = univerAPI.createWorkbook(toWorkbookData(grid, ++counter, zoomRatio));
    workbook.setEditable(true);
    disableNativeVisibilityCommands();
    takeOverResizeCommands();
    installFormulaGuard();
    rejectedFormulas.clear();
    shown = grid;
    shownKey = key;
    pickSheetIds.clear();
    pickSheetIds.set(grid.sheet, SHEET_ID);
    baseline = sized(matrixOf(grid), renderedRows(grid), renderedColumns(grid));
    clearEngineUndoStack();
    // 缩放不用再贴一遍：`toWorkbookData` 已经按 `zoomRatio` 把新工作表建出来了。

    for (const dispose of listeners.splice(0)) dispose();
    // 值变事件只负责“把这次动作标成有事发生”，真正的 diff 排到栈退完之后算一次。
    const subscription = univerAPI.addEvent(univerAPI.Event.SheetValueChanged, () => schedule());
    listeners.push(() => subscription.dispose());
    // 公式注入之后立刻开重算窗口（没公式就什么也不做），窗口内不发事务。
    beginRecalc(grid);
    applyPendingSelection();
    selectionHandler?.(activeSelectionInfo());
  }

  /** 同一张表、同一形状：只推变了的值与样式（含隐藏 / 宽高），不 dispose 工作表。 */
  function sync(grid: Grid): void {
    const previous = shown;
    shown = grid;
    const next = sized(matrixOf(grid), renderedRows(grid), renderedColumns(grid));
    // 只对**数据范围**判变化、也只写**真的变了**的那几块：草稿区不是数据，
    // 没变的格子也不该被重写一遍（重写会改掉格子类型、抹掉 `f`，只为了写出同一份文本）。
    // 字面量相同、引擎类型不同时同样不补写：允许的差异只有「非规范数字写法按文本落」
    // （`0012` / `1.50` 这类，见 `engineValueKind`）。按类型补写会重写用户没改的格子，
    // 还会把类型抖动带进公式取数（SUM 忽略文本），得不偿失。
    // 公式格的值不回写：引擎算出的结果可能比这份快照新（源刚落地 / 重算结果还没吸收）。
    const edits = withoutFormulaCells(diffEdits(readValues(), dataPart(grid, next)), grid.formulas);
    baseline = next;
    if (edits.length > 0) writeEdits(edits);
    if (previous !== null) {
      // 公式源是快照的一部分：撤销 / 重做公式改动时形状可能没变（走 sync 不重建），
      // 必须在同形状路径上把增删改的 `f` 同步回引擎，否则引擎还挂着旧公式。
      const formulaCells: WriteCell[] = [];
      const formulaKeys = new Set([
        ...Object.keys(previous.formulas),
        ...Object.keys(grid.formulas),
      ]);
      for (const key of formulaKeys) {
        const before = previous.formulas[key] ?? null;
        const after = grid.formulas[key] ?? null;
        if (before === after) continue;
        const [rowText = '-1', colText = '-1'] = key.split(':');
        const row = Number(rowText);
        const col = Number(colText);
        if (!Number.isInteger(row) || !Number.isInteger(col) || row < 0 || col < 0) continue;
        // 快照里的公式源与引擎里已经完全一致时不要再写一遍 `{f}`：重写会让引擎清掉刚算好的
        // 缓存值再重算一轮，快照同步（例如刚敲完公式第一笔只带回源）正好落在这中间就会把
        // 算出的数值写坏成文本。
        if (after !== null) {
          const engineFormula =
            univerAPI
              .getActiveWorkbook()
              ?.getActiveSheet()
              ?.getRange(row, col, 1, 1)
              .getFormula() ?? '';
          if (engineFormula === after) continue;
        }
        formulaCells.push({ row, col, formula: after });
      }
      if (formulaCells.length > 0) writeCells(formulaCells);
      muted = true;
      try {
        syncPresentation(previous, grid);
      } finally {
        muted = false;
      }
    }
    applyPendingSelection();
    // 快照落地之后对一遍 `f`：引擎的 undo 回灌 / 整块 setValues 都可能把它丢掉。
    healFormulas();
  }
}
