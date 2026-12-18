import {
  type CheckIssue,
  colName,
  type DiscardFeature,
  type ExternalDiffModel,
  type MergeSide,
  type ReviewModel,
  type SheetSnapshot,
  type SortDirection,
  type Transaction,
  type UpdateSheetDiff,
} from '@sheetdown/model';
import { Fragment, type JSX, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  COMMAND_ID,
  type CommandContext,
  type CommandId,
  commandById,
} from '../../desktop/src/shared/commands';
import type { GoToSheet, GoToTarget } from '../../desktop/src/shared/go-to';
import {
  getLocale,
  type Locale,
  type MessageKey,
  type MessageParams,
  setLocale,
  t,
} from '../../desktop/src/shared/i18n';
import type {
  ApplyOutcome,
  ImportRequest,
  ImportSummary,
  ImportUpdatePreview,
  OpenOutcome,
  RecentItem,
  SaveConflict,
  SaveOutcome,
  TabId,
  TabInfo,
  TabList,
  WorkbookSnapshot,
  WorkspaceSearchHit,
} from '../../desktop/src/shared/ipc';
import {
  appendStatusMessage,
  createStatusMessage,
  historyStatusDescriptor,
  latestStatus,
  STATUS_KINDS,
  type StatusHistoryEntry,
  type StatusKind,
  type StatusMessage,
  type StatusTone,
  saveStatusDescriptor,
  statusClock,
  statusCopyText,
  statusHistoryCopyText,
  statusToneClass,
} from '../../desktop/src/shared/status-message';
import type { TabCloseScope } from '../../desktop/src/shared/tab-close';
import { type ConflictConfirmation, ConflictDialog } from './ConflictDialog';
import { CommandRegistry, matchesAccelerator } from './commands';
import {
  allSidesOf,
  type ConflictChoices,
  type ConflictPanel,
  chooseSide,
  completeOf,
  conflictPanelOf,
  mergeChoicesOf,
} from './conflict-panel';
import { diagnosticCellTarget, resolveSheetDir } from './diagnostic-target';
import { ExternalDiffDialog } from './ExternalDiffDialog';
import { FilterDialog } from './FilterDialog';
import {
  type FindDirection,
  type FindMatch,
  findMatches,
  planReplace,
  stepMatchIndex,
} from './find-replace';
import {
  beginEdit,
  cancelEdit,
  changeDraft,
  commitEdit,
  FORMULA_BAR_DISPLAY,
  type FormulaBarState,
  formulaBarCell,
  formulaBarInputText,
  formulaBarText,
  insertReference,
  isUnchangedCommit,
} from './formula-bar';
import { GoTo } from './GoTo';
import {
  columnCountArgument,
  columnTargetFromSelection,
  columnTransaction,
  selectionAfterColEdit,
} from './grid-columns';
import { appendCount, appendedColumns, appendRowsTransaction } from './grid-extent';
import {
  type ColumnFilter,
  filterHiddenRows,
  filterSummary,
  firstVisibleDataRow,
  normalizeFilters,
  remapColumnFilters,
  withFilterHidden,
} from './grid-filter';
import { a1Of, recalculatedDirtyCells } from './grid-formula';
import {
  type FreezeCommand,
  type FreezeOutcome,
  freezeTransactionForCommand,
  freezeTransactionForValues,
} from './grid-freeze';
import { GRID_MENU_SECTIONS, gridMenuItemEnabled } from './grid-menu';
import { type Grid, gridForActiveSheet, sheetTitle, toGrid } from './grid-projection';
import { type ResizeRequest, resizeTransactionForCommand } from './grid-resize';
import {
  rowCountArgument,
  rowTargetFromSelection,
  rowTransaction,
  selectionAfterRowEdit,
} from './grid-rows';
import {
  type SortReferenceReport,
  type SortTarget,
  sortReferenceReport,
  sortTargetFor,
  sortTransaction,
} from './grid-sort';
import { type StyleCommand, type StyleSelection, styleTransactionForCommand } from './grid-style';
import { toolbarStateOf } from './grid-toolbar';
import {
  type HiddenSpan,
  hiddenSpans,
  type VisibilityCommand,
  visibilityTransactionForCommand,
} from './grid-visibility';
import {
  applyZoomAction,
  canZoomIn,
  canZoomOut,
  pruneTabZooms,
  withTabZoom,
  ZOOM_SHORTCUT_TEXT,
  type ZoomAction,
  zoomActionForShortcut,
  zoomLabel,
  zoomPercentOfTab,
  zoomRatioOf,
} from './grid-zoom';
import { QuickOpen } from './QuickOpen';
import { ReviewDialog } from './ReviewDialog';
import { SettingsDialog } from './SettingsDialog';
import { ShortcutsDialog } from './ShortcutsDialog';
import { StyleToolbar } from './StyleToolbar';
import { nextSheetDir } from './sheet-names';
import { applyThemePreference, disposeTheme } from './theme';
import { UpdatePanel } from './UpdatePanel';
import {
  createGridAdapter,
  type FreezeCommandRequest,
  type GridAdapter,
  type LineCommandRequest,
  type SheetdownSelection,
} from './univer/adapter';
import { WorkspaceSearch } from './WorkspaceSearch';
import { WorkspaceTree } from './WorkspaceTree';

/**
 * 界面里的提示文案：存"词表键 + 参数"而不是当场拼好的字符串。
 * 这样切换语言之后，状态栏 / 错误框里我们自己产的消息会跟着重渲染成新语言。
 */
type UiText =
  | { readonly kind: 'key'; readonly key: MessageKey; readonly params?: MessageParams }
  | { readonly kind: 'raw'; readonly text: string }
  | { readonly kind: 'list'; readonly parts: readonly UiText[] };

function keyText(key: MessageKey, params?: MessageParams): UiText {
  return params === undefined ? { kind: 'key', key } : { kind: 'key', key, params };
}

function rawText(text: string): UiText {
  return { kind: 'raw', text };
}

function textOf(value: UiText): string {
  switch (value.kind) {
    case 'key':
      return t(value.key, value.params);
    case 'raw':
      return value.text;
    case 'list':
      return value.parts.map(textOf).join(t('common.sentenceSep'));
  }
}

function withWarnings(base: UiText, warnings: readonly string[]): UiText {
  return warnings.length === 0 ? base : { kind: 'list', parts: [base, ...warnings.map(rawText)] };
}

/** 失败结论的人读形态：有 code 就把 code 摆前面，让人能搜。 */
function codeText(code: string | null, message: string): UiText {
  return code === null ? rawText(message) : keyText('common.codeMessage', { code, message });
}

/** 更新预览里的一张表：一句话，数字来自主进程算好的差异。 */
function updateSheetText(sheet: UpdateSheetDiff): UiText {
  switch (sheet.status) {
    case 'added':
      return keyText('updatePreview.sheet.added', {
        name: sheet.name,
        rows: sheet.sourceRows,
        cols: sheet.sourceCols,
      });
    case 'removed':
      return keyText('updatePreview.sheet.removed', {
        name: sheet.name,
        rows: sheet.targetRows,
        styles: sheet.styleRulesKept,
      });
    case 'unchanged':
      return keyText('updatePreview.sheet.unchanged', {
        name: sheet.name,
        rows: sheet.targetRows,
      });
    case 'updated':
      return keyText('updatePreview.sheet.updated', {
        name: sheet.name,
        targetRows: sheet.targetRows,
        sourceRows: sheet.sourceRows,
        cells: sheet.cellsChanged,
        formulasAdded: sheet.formulasAdded,
        formulasChanged: sheet.formulasChanged,
        formulasRemoved: sheet.formulasRemoved,
        styles: sheet.styleRulesKept,
      });
  }
}

/** DiscardFeature 是库层词汇（原值是中文）：显示时映射成当前语言的标签，不改库层类型。 */
const DISCARD_FEATURE_KEYS: Readonly<Record<DiscardFeature, MessageKey>> = {
  合并单元格: 'discard.feature.mergedCells',
  条件格式: 'discard.feature.conditionalFormatting',
  数据验证: 'discard.feature.dataValidation',
  批注: 'discard.feature.comments',
  图片: 'discard.feature.images',
  图表: 'discard.feature.charts',
  '隐藏 sheet': 'discard.feature.hiddenSheets',
  样式: 'discard.feature.styles',
  布尔值: 'discard.feature.booleans',
  错误值: 'discard.feature.errors',
  超大数值: 'discard.feature.largeNumbers',
  共享公式: 'discard.feature.sharedFormulas',
  数组公式: 'discard.feature.arrayFormulas',
};

function discardFeatureLabel(feature: DiscardFeature): string {
  return t(DISCARD_FEATURE_KEYS[feature]);
}

/** 丢弃报告的一行摘要：条数 / 处数 / 每种特性各多少处。完整列表留给“查看详情”。 */
function discardLine(report: ImportSummary): string {
  const { total, features, items } = report.discards;
  if (items.length === 0) return t('discard.none', { sheets: report.sheets.length });
  const parts = features.map((entry) =>
    t('discard.featureItem', { feature: discardFeatureLabel(entry.feature), count: entry.count }),
  );
  return t('discard.summary', {
    items: items.length,
    total,
    features: parts.join(t('common.listSep')),
  });
}

/** Univer 自带的样式快捷键：不在我们的命令表里也要吞掉，否则会改 Univer 模型而不产生事务。 */
function isUniverStyleShortcut(event: KeyboardEvent): boolean {
  if (!(event.ctrlKey || event.metaKey) || event.altKey) return false;
  if (!event.shiftKey) return false;
  const key = event.key.toLowerCase();
  return key === '.' || key === '>' || key === ',' || key === '<';
}

/** “已隐藏”提示条上的一个区间：标签给人看（`列 B:C` / `行 5`）。 */
interface HiddenLabel extends HiddenSpan {
  readonly label: string;
}

function labeled(spans: readonly HiddenSpan[]): HiddenLabel[] {
  return spans.map((span) => {
    if (span.axis === 'columns') {
      const from = colName(span.from + 1);
      const to = colName(span.from + span.count);
      return {
        ...span,
        label:
          span.count === 1
            ? t('hidden.columnSingle', { from })
            : t('hidden.columnRange', { from, to }),
      };
    }
    const from = span.from + 1;
    const to = span.from + span.count;
    return {
      ...span,
      label:
        span.count === 1 ? t('hidden.rowSingle', { from }) : t('hidden.rowRange', { from, to }),
    };
  });
}

interface FindUiState {
  readonly open: boolean;
  readonly mode: 'find' | 'replace';
  readonly query: string;
  readonly replacement: string;
  readonly caseSensitive: boolean;
}

interface FindViewState {
  readonly matches: readonly FindMatch[];
  readonly cursor: number;
}

interface FindViewStore extends FindViewState {
  readonly sourceGrid: Grid | null;
  readonly query: string;
  readonly caseSensitive: boolean;
}

const CLOSED_FIND_VIEW: FindViewStore = {
  matches: [],
  cursor: -1,
  sourceGrid: null,
  query: '',
  caseSensitive: false,
};

/** 没有筛选条件时的稳定空数组：memo 的依赖不会每次换个新引用。 */
const NO_FILTERS: readonly ColumnFilter[] = [];

/**
 * 一个标签的视图状态（渲染层自己的，不是文档事实）：切走时存、切回来时恢复。
 *
 * 文档事实（快照、dirty、撤销栈、诊断）在主进程那一份会话里，这里只放"看哪一格 / 筛哪些行"。
 * 按 `tabId` 存，同名表在两张 workbook 里也不会串。
 */
interface TabConflictState {
  readonly panel: ConflictPanel;
  readonly choices: ConflictChoices;
  readonly source: {
    readonly units: SaveConflict['units'];
    readonly sheets: readonly SheetSnapshot[];
  } | null;
  readonly confirm: ConflictConfirmation | null;
  readonly error: UiText | null;
}

interface TabViewState {
  readonly sheet: string | null;
  readonly selection: { readonly row: number; readonly col: number } | null;
  readonly filters: Readonly<Record<string, readonly ColumnFilter[]>>;
  readonly draftColumns: Readonly<Record<string, number>>;
  readonly conflict: TabConflictState | null;
}

/**
 * 一个 workbook 的视图：左边 sheet 列表、中间网格、底下诊断与状态栏。
 *
 * 渲染层不认识格式：进来的是快照（纯 JSON），抓到的改动交给 `fromGrid` 折成一笔事务、
 * 再由主进程的 Document 校验与落账。这里**没有写文件的路径**——`save()` 是主进程的事。
 */
export function App(): JSX.Element {
  const [, setAppLocale] = useState<Locale>(getLocale);
  const [snapshot, setSnapshot] = useState<WorkbookSnapshot | null>(null);
  const [activeSheet, setActiveSheet] = useState<string | null>(null);
  const [message, setMessage] = useState<UiText | null>(null);
  /** 结构化消息历史（新 → 旧，最多 50 条；连续相同 kind + 文案已归并）。 */
  const [statusHistory, setStatusHistory] = useState<readonly StatusHistoryEntry[]>([]);
  /** 状态栏是否显示最新一条消息；false 时回落到未保存 / 已保存默认文案（历史仍保留）。 */
  const [statusCurrent, setStatusCurrent] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  /** 标签栏（主进程是唯一事实源；这里只画） */
  const [tabs, setTabs] = useState<readonly TabInfo[]>([]);
  const [activeTabId, setActiveTabId] = useState<TabId | null>(null);
  const activeTabIdRef = useRef<TabId | null>(null);
  /** 每个标签自己的视图状态：切走时存，切回来时恢复（选区 / 筛选 / 加列宽度 / 冲突面板）。 */
  const tabViewsRef = useRef(new Map<TabId, TabViewState>());
  /** 已经问过丢弃报告的标签（每个标签只问一次）。 */
  const importFetchedRef = useRef(new Set<TabId>());
  /** 切标签后要在下一轮投影里落下的选区（`rows` / `cols` 缺省为 1 = 单格）。 */
  const pendingSelectionRef = useRef<{
    readonly tabId: TabId;
    readonly row: number;
    readonly col: number;
    readonly rows?: number;
    readonly cols?: number;
  } | null>(null);
  /** 最近打开（空状态才显示；主进程已经 stat 过，`exists` 是这一刻的事实） */
  const [recentItems, setRecentItems] = useState<readonly RecentItem[]>([]);
  /** 待确认的导入计划（已选好文件与父目录，就差一个目录名） */
  const [importRequest, setImportRequest] = useState<ImportRequest | null>(null);
  const [importName, setImportName] = useState('');
  const [importError, setImportError] = useState<UiText | null>(null);
  /** 目标已是 workbook 时的差异预览：只读；确认后才写盘 */
  const [importUpdate, setImportUpdate] = useState<ImportUpdatePreview | null>(null);
  const [importUpdateError, setImportUpdateError] = useState<UiText | null>(null);
  /** 这个窗口是不是导入出来的：是就多一份丢弃报告（完整列表默认收起） */
  const [importReport, setImportReport] = useState<ImportSummary | null>(null);
  const [showDiscards, setShowDiscards] = useState(false);
  /**
   * 网格上的右键菜单（我们自己的，Univer 的 contextMenu 关掉了）：坐标 + 打开那一刻的选区。
   *
   * 选区在**右键按下时**已经由引擎定好（点在选区外 → 引擎把选区移到那一格；点在选区内 →
   * 保留原选区）。菜单把那一刻的选区存下来，启用态就不会被菜单打开后的其它事件改掉。
   */
  const [gridMenu, setGridMenu] = useState<{
    readonly x: number;
    readonly y: number;
    readonly selection: StyleSelection | null;
  } | null>(null);
  /** 侧栏 sheet 的右键菜单：重命名 / 删除（同样是我们自己的菜单） */
  const [sheetMenu, setSheetMenu] = useState<{
    readonly x: number;
    readonly y: number;
    readonly dir: string;
  } | null>(null);
  /** 标签的右键菜单：关闭其他 / 右侧 / 已保存 / 全部（同一套菜单样式；目标 = 右键点中的标签） */
  const [tabMenu, setTabMenu] = useState<{
    readonly x: number;
    readonly y: number;
    readonly tabId: TabId;
  } | null>(null);
  /** 行内重命名：只编辑一张表；`error` 来自 Document 的拒单（原样显示） */
  const [renaming, setRenaming] = useState<{
    readonly dir: string;
    readonly value: string;
    readonly error: UiText | null;
    readonly busy: boolean;
  } | null>(null);
  /** 待确认删除的 sheet 目录名；`null` = 没有确认框 */
  const [deleting, setDeleting] = useState<string | null>(null);
  /** 新建 / 删除正在进行：挡住连点（事务本身是原子的，这里只是别让界面叠两笔） */
  const [sheetBusy, setSheetBusy] = useState(false);
  /** 当前选区（公式栏要跟着它走）：只用来显示，不参与任何判定 */
  const [selection, setSelection] = useState<SheetdownSelection | null>(null);
  /**
   * 公式栏的编辑状态（显示 / 编辑）。**视图状态**：不进快照、不进 dirty、不进撤销栈。
   * 提交走引擎的格内提交路径，只有那一笔事务算改动（见 `formula-bar.ts`）。
   */
  const [bar, setBar] = useState<FormulaBarState>(FORMULA_BAR_DISPLAY);
  const barRef = useRef(bar);
  barRef.current = bar;
  /** 提交过程中的一次「焦点被引擎拿走」不算离开公式栏（别把正在提交的草稿判成放弃）。 */
  const barCommittingRef = useRef(false);
  const barInputRef = useRef<HTMLInputElement | null>(null);
  /**
   * 这一次按下是**点选**（点网格 / 点侧栏表），不是"离开公式栏"。
   *
   * 点网格：在 pointerup 之后把引擎选区的 A1 引用插到草稿光标处；点侧栏：切引擎的活动表给
   * 跨表点选用。两种情况都**不能**在失焦时把草稿丢掉。
   */
  const barPickRef = useRef<
    | { readonly kind: 'grid'; readonly start: number; readonly end: number }
    | { readonly kind: 'sheet' }
    | null
  >(null);
  /**
   * 每张表"加列"拓出来的列数（key = sheet 目录名）。
   *
   * 这是一份**视图状态**，不是数据：空列在 `data.tsv` 里无法表达（列数 = 全表最大列数，
   * 行末空单元格写出时一律省略）。加列只是把可编辑范围往右拓，等真的写进内容才落盘。
   * 所以它不进快照、不进 dirty，重开窗口就回到默认的一格草稿列。
   */
  const [draftColumns, setDraftColumns] = useState<Record<string, number>>({});
  const draftColumnsRef = useRef(draftColumns);
  draftColumnsRef.current = draftColumns;
  /**
   * 每个标签一份的视图缩放（整数百分比，50–200，步进 10）。
   *
   * **纯视图状态**：不进快照、不进 dirty、不进撤销栈、不写盘；重开窗口回到 100%。
   * 为什么按标签而不是按窗口：一个窗口里能开好几个 workbook，列宽与密度各不相同，
   * 缩放读的是"这一份文档有多挤"；同一标签里切 sheet 仍用同一个比例（缩放只缩网格，不缩工具栏）。
   */
  const [zoomByTab, setZoomByTab] = useState<Readonly<Record<string, number>>>({});
  /**
   * 每张表的筛选条件（key = sheet 目录名；每张表一份，切表不串）。
   *
   * **纯视图状态**：不进快照、不进 dirty、不进撤销栈、不写盘。它只被 `grid-filter.ts` 变成
   * `Grid.filterHiddenRows` 交给适配器；`style.css` 里的手动隐藏（`Grid.hiddenRows`）一个字节不动。
   */
  const [sheetFilters, setSheetFilters] = useState<Record<string, readonly ColumnFilter[]>>({});
  const sheetFiltersRef = useRef(sheetFilters);
  sheetFiltersRef.current = sheetFilters;
  /** 筛选面板开着没有（模态浮层：Esc 关闭，开着时其它快捷键不跑）。 */
  const [filterOpen, setFilterOpen] = useState(false);
  const filterRef = useRef<{ readonly open: true } | null>(null);
  filterRef.current = filterOpen ? { open: true } : null;
  /** 待确认的排序：范围外有公式引用了被排序的行时，先把事实摊开，确认后才发事务。 */
  const [pendingSort, setPendingSort] = useState<{
    readonly target: SortTarget;
    readonly report: SortReferenceReport;
  } | null>(null);
  const sortRef = useRef<{ readonly open: true } | null>(null);
  sortRef.current = pendingSort === null ? null : { open: true };
  /** 冲突面板：`null` = 没打开。面板的条目由 `conflict-panel.ts` 投影，选边状态留在这里。 */
  const [conflictPanel, setConflictPanel] = useState<ConflictPanel | null>(null);
  const [conflictChoices, setConflictChoices] = useState<ConflictChoices>({});
  const [conflictConfirm, setConflictConfirm] = useState<ConflictConfirmation | null>(null);
  const [conflictError, setConflictError] = useState<UiText | null>(null);
  const [conflictBusy, setConflictBusy] = useState(false);
  /** 审阅面板：`null` = 没打开。模型来自主进程对内存快照 vs baseline 的比较，是一面镜子 */
  const [reviewModel, setReviewModel] = useState<ReviewModel | null>(null);
  const [reviewBusy, setReviewBusy] = useState(false);
  /** 同一份面板的两种用途：保存前审阅，或"草稿 vs 磁盘"（底部按钮变成恢复草稿）。 */
  const [reviewMode, setReviewMode] = useState<'review' | 'draft'>('review');
  /** 磁盘外部改动的行级 diff：`null` = 没打开。只读展示，关掉不产生任何事务。 */
  const [externalDiffModel, setExternalDiffModel] = useState<ExternalDiffModel | null>(null);
  /**
   * 快速打开浮层（`Ctrl/Cmd+P`）：纯视图状态，不写盘、不动 dirty。
   * `true` = 浮层开着；组件自己拉索引、匹配、打开（与目录树点击同一条 IPC）。
   */
  const [quickOpen, setQuickOpen] = useState(false);
  /** 定位浮层（`Ctrl/Cmd+G`）：纯视图状态，不产生事务、不改 dirty、不进撤销栈。 */
  const [goToOpen, setGoToOpen] = useState(false);
  /** 跨 workbook 内容搜索（`Ctrl/Cmd+Shift+F`）：纯视图状态，搜索在主进程。
   * `true` = 面板开着；关面板 / 换关键字由面板自己取消还在跑的搜索。
   */
  const [searchOpen, setSearchOpen] = useState(false);
  /** 设置页（`Ctrl/Cmd+,`）：纯视图浮层；两个可改项写主进程的设置文件。 */
  const [settingsOpen, setSettingsOpen] = useState(false);
  /** 键盘快捷键一览（`F1`）：条目从命令元数据生成，不在这里手写表。 */
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  /** 外部文件拖到窗口上：显示"松开打开"覆盖层（离开 / 放下即收起；不挡操作） */
  const [dropOverlay, setDropOverlay] = useState(false);
  const dropDepthRef = useRef(0);
  /** 搜索命中之后要落的那一格：等目标标签与快照都就位再切表、选格。 */
  const pendingSearchJumpRef = useRef<{
    readonly tabId: TabId;
    readonly dir: string;
    readonly sheet: string;
    readonly row: number;
    readonly col: number;
  } | null>(null);
  /**
   * 搜索跳转计数器：目标 sheet 已经是当前表时 `setActiveSheet` 不会变、投影 effect 不会重跑，
   * 用它强制下一轮投影把 `pendingSelectionRef` 落到网格上。
   */
  const [searchJumpNonce, setSearchJumpNonce] = useState(0);
  /** 冲突面板的原始投影输入：语言切换时按同一份单元重投影，选边状态不丢。 */
  const conflictSourceRef = useRef<{
    readonly units: SaveConflict['units'];
    readonly sheets: readonly SheetSnapshot[];
  } | null>(null);
  /**
   * 这一刻的完整冲突面板状态：切标签时整个存进 `TabViewState`，切回来时原样恢复。
   * 只读镜像，所有写仍然走上面那组 setState。
   */
  const conflictLiveRef = useRef<TabConflictState | null>(null);
  conflictLiveRef.current =
    conflictPanel === null
      ? null
      : {
          panel: conflictPanel,
          choices: conflictChoices,
          source: conflictSourceRef.current,
          confirm: conflictConfirm,
          error: conflictError,
        };

  /** 把渲染层自己产生的一条提示记入状态栏 / 消息历史（kind 为稳定机器码，text 现取词表）。 */
  const pushStatus = useCallback((kind: StatusKind, tone: StatusTone, value: UiText): void => {
    const next = createStatusMessage(kind, tone, textOf(value));
    setStatusHistory((current) => appendStatusMessage(current, next));
    setStatusCurrent(true);
  }, []);

  /** 清掉状态栏上当前那条提示（回落到未保存 / 已保存默认文案）；历史保留。 */
  const clearCurrentStatus = useCallback((): void => {
    setStatusCurrent(false);
  }, []);

  /** 主进程推来的结构化消息：原样进历史（已是统一形状，不再二次翻译）。 */
  const receiveStatus = useCallback((incoming: StatusMessage): void => {
    setStatusHistory((current) => appendStatusMessage(current, incoming));
    setStatusCurrent(true);
  }, []);

  const clearStatusHistory = useCallback((): void => {
    setStatusHistory([]);
    setStatusCurrent(false);
  }, []);

  const copyStatusText = useCallback((text: string): void => {
    void (async () => {
      try {
        if (navigator.clipboard?.writeText !== undefined) {
          await navigator.clipboard.writeText(text);
          return;
        }
      } catch {
        // 渲染层的 Clipboard API 在部分环境（如 file://）不可用：回落到主进程剪贴板。
      }
      await window.sheetdown.copyText(text);
    })();
  }, []);

  useEffect(() => {
    const unsubscribe = window.sheetdown.onLocaleChanged((next) => {
      setLocale(next);
      // 触发整棵界面重渲染；已打开的冲突面板按新语言重投影（保留选边状态）。
      setAppLocale(next);
      const source = conflictSourceRef.current;
      if (source !== null) {
        setConflictPanel(conflictPanelOf({ units: source.units, sheets: source.sheets }));
      }
    });
    return unsubscribe;
  }, []);

  // 主题只换 <html data-theme> 上的外壳 CSS 变量：不触发网格重建、不碰选区 / dirty / 撤销栈。
  useEffect(() => {
    applyThemePreference(window.sheetdown.theme);
    const unsubscribe = window.sheetdown.onThemeChanged((next) => {
      applyThemePreference(next);
    });
    return () => {
      unsubscribe();
      disposeTheme();
    };
  }, []);

  // 拖放打开：只接管"从外部拖文件进来"（dataTransfer 带 Files）。树内 / 网格内的拖拽
  // 不带 Files，这里一概不碰。dragover 必须 preventDefault 才允许 drop，也顺手挡掉
  // Electron 默认"把文件拖进来就导航到 file://"的行为。
  useEffect(() => {
    const carriesFiles = (event: DragEvent): boolean => {
      const transfer = event.dataTransfer;
      if (transfer === null) return false;
      if (Array.from(transfer.types).includes('Files')) return true;
      if (transfer.files.length > 0) return true;
      return Array.from(transfer.items ?? []).some((item) => item.kind === 'file');
    };
    const onDragEnter = (event: DragEvent): void => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      event.stopPropagation();
      dropDepthRef.current += 1;
      setDropOverlay(true);
    };
    const onDragOver = (event: DragEvent): void => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      event.stopPropagation();
      const transfer = event.dataTransfer;
      if (transfer !== null) {
        try {
          transfer.dropEffect = 'copy';
        } catch {
          // 合成事件里 DataTransfer 可能是只读的；dropEffect 只是光标提示，不影响打开。
        }
      }
      setDropOverlay(true);
    };
    const onDragLeave = (event: DragEvent): void => {
      if (!carriesFiles(event)) return;
      dropDepthRef.current = Math.max(0, dropDepthRef.current - 1);
      if (dropDepthRef.current === 0) setDropOverlay(false);
    };
    const onDrop = (event: DragEvent): void => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      event.stopPropagation();
      dropDepthRef.current = 0;
      setDropOverlay(false);
      const files = Array.from(event.dataTransfer?.files ?? []);
      const paths: string[] = [];
      for (const file of files) {
        let resolved = '';
        try {
          resolved = window.sheetdown.pathForFile(file);
        } catch {
          resolved = '';
        }
        if (resolved !== '') paths.push(resolved);
      }
      // 主进程分类后走同一条 openDir；结论由主进程推 notice 到状态栏。
      void window.sheetdown.openDropped(paths);
    };
    window.addEventListener('dragenter', onDragEnter, { capture: true });
    window.addEventListener('dragover', onDragOver, { capture: true });
    window.addEventListener('dragleave', onDragLeave, { capture: true });
    window.addEventListener('drop', onDrop, { capture: true });
    return () => {
      window.removeEventListener('dragenter', onDragEnter, { capture: true });
      window.removeEventListener('dragover', onDragOver, { capture: true });
      window.removeEventListener('dragleave', onDragLeave, { capture: true });
      window.removeEventListener('drop', onDrop, { capture: true });
    };
  }, []);

  // 命令的 `enabled` 与快捷键匹配要读"现在"的状态，所以状态同时留在 ref 里。
  const stateRef = useRef<{
    snapshot: WorkbookSnapshot | null;
    activeSheet: string | null;
    selection: SheetdownSelection | null;
  }>({
    snapshot: null,
    activeSheet: null,
    selection: null,
  });
  stateRef.current = { snapshot, activeSheet, selection };

  const containerRef = useRef<HTMLDivElement | null>(null);
  const adapterRef = useRef<GridAdapter | null>(null);
  /** 当前投影的网格（隐藏 / 取消隐藏要读它里面的 `hiddenRows` / `hiddenColumns`） */
  const gridRef = useRef<Grid | null>(null);
  /** 行内重命名的输入框：出现时聚焦（用户刚点了「重命名」，不是页面自己抢焦点）。 */
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  /** 键盘事件要读“面板开没开、是不是在二次确认”，而快捷键只在挂载时绑一次，所以留一份 ref。 */
  const conflictRef = useRef<{ readonly confirming: boolean } | null>(null);
  conflictRef.current = conflictPanel === null ? null : { confirming: conflictConfirm !== null };
  /** 审阅面板开着时快捷键一律不跑（Esc 关面板除外），同冲突面板的模态口径。 */
  const reviewRef = useRef<{ readonly busy: boolean } | null>(null);
  reviewRef.current = reviewModel === null ? null : { busy: reviewBusy };
  /** 外部改动差异面板开着时快捷键一律不跑（Esc 关闭），与审阅面板同口径。 */
  const externalDiffRef = useRef<{ readonly open: true } | null>(null);
  externalDiffRef.current = externalDiffModel === null ? null : { open: true };
  /** 快速打开浮层开没开：键盘处理器只在挂载时绑一次，得留一份 ref 同步读。 */
  const quickOpenRef = useRef(false);
  quickOpenRef.current = quickOpen;
  const goToRef = useRef(false);
  goToRef.current = goToOpen;
  /** 内容搜索面板开没开：同上，键盘处理器要同步读。 */
  const searchOpenRef = useRef(false);
  searchOpenRef.current = searchOpen;
  /** 设置页 / 快捷键一览开没开：键盘处理器只在挂载时绑一次，得留一份 ref 同步读。 */
  const settingsOpenRef = useRef(false);
  settingsOpenRef.current = settingsOpen;
  const shortcutsOpenRef = useRef(false);
  shortcutsOpenRef.current = shortcutsOpen;

  /** 归还网格焦点的请求序号：每次关浮层 +1，由下面那条 effect 在 React 提交之后执行。 */
  const [focusRestoreNonce, setFocusRestoreNonce] = useState(0);

  /**
   * 关掉网格浮层后把键盘焦点还给网格：所有浮层共用这一条归还路径。
   *
   * 不在这里直接聚焦，而是记一次请求、交给 `useEffect` 在**这次关闭的 React 提交之后**执行：
   * 否则焦点还停在马上要移除的输入框 / 按钮上，卸掉时浏览器会把它丢给 body。以前用
   * `setTimeout 0` 赌提交比定时器先跑——慢机器上定时器偶尔先醒，看见“模态还在 DOM 里”
   * 就提前放弃，随后对话框卸掉时焦点落到 body（macOS CI 上冲突调和关面板后偶发）。
   * 下一轮若已经弹出另一个模态（例如审阅里点保存撞上冲突），提交时 DOM 里仍有模态，不抢焦点。
   * 网格还在挂载 / 重建时由适配器按帧等到真正的表画布出现；没有网格（欢迎页）时什么都不做
   * （body 是允许的落点）。
   */
  const restoreGridFocus = useCallback((): void => {
    setFocusRestoreNonce((current) => current + 1);
  }, []);

  useEffect(() => {
    if (focusRestoreNonce === 0) return;
    if (document.querySelector('[role="dialog"][aria-modal="true"]') !== null) return;
    adapterRef.current?.focusGrid();
  }, [focusRestoreNonce]);

  /**
   * 打开快速打开浮层。没有工作区时**不弹空面板**：在状态栏说一句"先打开工作区"。
   * 工作区路径在按下那一刻才算（而不是挂载时缓存），换了工作区也不会看错。
   */
  const openQuickOpen = useCallback(async (): Promise<void> => {
    const state = await window.sheetdown.getWorkspace();
    if (state.path === null) {
      pushStatus(STATUS_KINDS.quickOpenNoWorkspace, 'warning', keyText('quickOpen.noWorkspace'));
      return;
    }
    setQuickOpen(true);
  }, [pushStatus]);

  /** 关浮层并把焦点还给网格。等到下一轮再聚焦：打开另一个 workbook 时网格还在重建。 */
  const closeQuickOpen = useCallback((): void => {
    setQuickOpen(false);
    restoreGridFocus();
  }, [restoreGridFocus]);

  /** 打开定位浮层：没有 doc 时什么都不做（命令本身也要求已有 workbook）。 */
  const openGoTo = useCallback((): void => {
    if (stateRef.current.snapshot === null) return;
    setGoToOpen(true);
  }, []);

  /** 关定位浮层并把焦点还给网格（Esc / 跳转完成都走这里）。 */
  const closeGoTo = useCallback((): void => {
    setGoToOpen(false);
    restoreGridFocus();
  }, [restoreGridFocus]);

  /**
   * 落一次定位跳转：只改视图（切表 / 选区 / 滚动），不产生事务、不改 dirty、不进撤销栈。
   * 换表时等投影重建完再落选区（与搜索跳转同一条 pendingSelection 路径）。
   */
  const applyGoTo = useCallback((target: GoToTarget): void => {
    const current = stateRef.current;
    const snapshot = current.snapshot;
    if (snapshot === null) return;
    if (target.kind === 'sheet') {
      if (snapshot.sheets.some((sheet) => sheet.dir === target.sheet)) setActiveSheet(target.sheet);
      return;
    }
    const tabId = activeTabIdRef.current;
    if (tabId === null) return;
    const sheetDir = target.sheet ?? current.activeSheet;
    if (sheetDir === null) return;
    if (!snapshot.sheets.some((sheet) => sheet.dir === sheetDir)) return;
    if (sheetDir === current.activeSheet) {
      adapterRef.current?.selectRange(target.row, target.col, target.rows, target.cols);
      return;
    }
    setActiveSheet(sheetDir);
    pendingSelectionRef.current = {
      tabId,
      row: target.row,
      col: target.col,
      rows: target.rows,
      cols: target.cols,
    };
  }, []);

  /**
   * 打开内容搜索面板。没有工作区时不弹空面板，只在状态栏说一句"先打开工作区"。
   * 与快速打开同一条口径：工作区在按下那一刻才算。
   */
  const openWorkspaceSearch = useCallback(async (): Promise<void> => {
    const state = await window.sheetdown.getWorkspace();
    if (state.path === null) {
      pushStatus(
        STATUS_KINDS.searchNoWorkspace,
        'warning',
        keyText('workspaceSearch.noWorkspaceStatus'),
      );
      return;
    }
    setSearchOpen(true);
  }, [pushStatus]);

  /** 关面板并把焦点还给网格；搜索由面板自己按 requestId 取消。 */
  const closeWorkspaceSearch = useCallback((): void => {
    setSearchOpen(false);
    restoreGridFocus();
  }, [restoreGridFocus]);

  /* ------------------------------------------------------------ 设置 / 快捷键一览 */

  /**
   * 设置页与快捷键一览都是模态浮层：打开时让浮层自己收键盘焦点，
   * 关闭（Esc / 关闭按钮）后把焦点还给网格——弹窗不能抢了焦点不还。
   */
  const closeSettings = useCallback((): void => {
    setSettingsOpen(false);
    restoreGridFocus();
  }, [restoreGridFocus]);

  const openSettings = useCallback((): void => {
    setShortcutsOpen(false);
    setSettingsOpen(true);
  }, []);

  const closeShortcuts = useCallback((): void => {
    setShortcutsOpen(false);
    restoreGridFocus();
  }, [restoreGridFocus]);

  const openShortcuts = useCallback((): void => {
    setSettingsOpen(false);
    setShortcutsOpen(true);
  }, []);

  /** 设置页里的链接：收起设置、打开快捷键一览（不经过"先还焦点给网格"那一步）。 */
  const openShortcutsFromSettings = useCallback((): void => {
    setSettingsOpen(false);
    setShortcutsOpen(true);
  }, []);

  /**
   * 把一条搜索命中落到界面上：切到目标 sheet、选中那一格。
   *
   * 目标标签与快照可能还没到位（新开的标签要走 tabsChanged → snapshotChanged 两跳）：
   * 那就先记在 `pendingSearchJumpRef` 里，等 activeTabId / 快照对上再落；已经对上就当场落。
   */
  const applySearchJump = useCallback(
    (jump: {
      readonly tabId: TabId;
      readonly dir: string;
      readonly sheet: string;
      readonly row: number;
      readonly col: number;
    }): boolean => {
      const snapshot = stateRef.current.snapshot;
      if (snapshot === null || snapshot.dir !== jump.dir) return false;
      pendingSearchJumpRef.current = null;
      if (!snapshot.sheets.some((sheet) => sheet.dir === jump.sheet)) {
        pushStatus(
          STATUS_KINDS.searchSheetMissing,
          'warning',
          keyText('workspaceSearch.sheetMissing', { sheet: jump.sheet }),
        );
        return true;
      }
      setActiveSheet(jump.sheet);
      pendingSelectionRef.current = { tabId: jump.tabId, row: jump.row, col: jump.col };
      restoreGridFocus();
      return true;
    },
    [pushStatus, restoreGridFocus],
  );

  /** 点一条搜索结果：打开 / 激活 workbook（与目录树同一条去重路径），然后跳格。 */
  const openSearchHit = useCallback(
    async (hit: WorkspaceSearchHit): Promise<string | null> => {
      const outcome = await window.sheetdown.openWorkspaceWorkbook(hit.workbookPath);
      if (outcome.status !== 'ok') return outcome.message;
      if (!outcome.snapshot.sheets.some((sheet) => sheet.dir === hit.sheet)) {
        return t('workspaceSearch.sheetMissing', { sheet: hit.sheet });
      }
      const jump = {
        tabId: outcome.tabId,
        dir: outcome.snapshot.dir,
        sheet: hit.sheet,
        row: hit.row,
        col: hit.column,
      };
      pendingSearchJumpRef.current = jump;
      // 不用在 await 之后直接落：目标标签 / 快照可能还在两跳 IPC 之间。交给下面的 effect，
      // 由它等 activeTabId 与快照都对上再切表选格；nonce 保证"已经是当前标签"时也会再跑一次。
      setSearchJumpNonce((current) => current + 1);
      closeWorkspaceSearch();
      return null;
    },
    [closeWorkspaceSearch],
  );

  // 新开 / 切到目标标签之后落跳转；`applySearchJump` 在快照没对上前什么都不做。
  // 依赖里必须带 `searchJumpNonce`：目标标签已经是当前标签、快照也没变时（或者推送先于
  // invoke 回包到达时），只有请求序号会变——漏了它这条 effect 不跑，选区会停在旧格。
  useEffect(() => {
    // 序号只用来让“目标就是当前标签、快照也没变”时这条 effect 也再跑一次。
    void searchJumpNonce;
    const jump = pendingSearchJumpRef.current;
    if (jump === null || activeTabId !== jump.tabId) return;
    if (snapshot === null || snapshot.dir !== jump.dir) return;
    applySearchJump(jump);
  }, [activeTabId, snapshot, searchJumpNonce, applySearchJump]);

  /** 查找 / 替换浮条：纯视图状态，不进快照、不动 dirty、不写盘 */
  const [findUi, setFindUi] = useState<FindUiState>({
    open: false,
    mode: 'find',
    query: '',
    replacement: '',
    caseSensitive: false,
  });
  const findUiRef = useRef<FindUiState>(findUi);
  const [findView, setFindView] = useState<FindViewState>({ matches: [], cursor: -1 });
  const findViewRef = useRef<FindViewStore>(CLOSED_FIND_VIEW);
  const findBarRef = useRef<HTMLDivElement | null>(null);
  /** 打开浮条前网格里获得焦点的元素；Esc 关闭时把键盘焦点还回去。 */
  const findReturnFocusRef = useRef<HTMLElement | null>(null);

  /** 把一份快照落到界面上；`tabId` 与当前活动标签对不上就丢掉（旧请求的结果）。 */
  const applyTabSnapshot = useCallback((tabId: TabId, next: WorkbookSnapshot) => {
    if (tabId !== activeTabIdRef.current) return;
    setSnapshot(next);
    setActiveSheet((current) => {
      if (current !== null && next.sheets.some((sheet) => sheet.dir === current)) return current;
      return next.sheets[0]?.dir ?? null;
    });
  }, []);

  /** 存下这一刻的视图状态（切走之前）。 */
  const captureTabView = useCallback((): TabViewState => {
    const selection = adapterRef.current?.selection() ?? null;
    return {
      sheet: stateRef.current.activeSheet,
      selection: selection === null ? null : { row: selection.row, col: selection.col },
      filters: sheetFiltersRef.current,
      draftColumns: draftColumnsRef.current,
      conflict: conflictLiveRef.current,
    };
  }, []);

  /**
   * 恢复一个标签自己的视图：筛选 / 加列宽度 / 冲突面板，并把选区记成"下一轮投影落下去"。
   *
   * 公式栏草稿不跨文档带走（切走即放弃，不提交）；冲突面板只恢复条目、选边与错误，
   * 二次确认框与忙碌状态不恢复——复活一个"确认"框只会让人误以为刚才那一下还算数。
   */
  const restoreTabView = useCallback((tabId: TabId, saved: TabViewState | undefined) => {
    if (barRef.current.target !== null) {
      barRef.current = FORMULA_BAR_DISPLAY;
      setBar(FORMULA_BAR_DISPLAY);
      adapterRef.current?.endSheetPick();
    }
    setFilterOpen(false);
    setSheetFilters(saved?.filters ?? {});
    setDraftColumns(saved?.draftColumns ?? {});
    setActiveSheet(saved?.sheet ?? null);

    const conflict = saved?.conflict ?? null;
    conflictSourceRef.current = conflict?.source ?? null;
    setConflictPanel(conflict?.panel ?? null);
    setConflictChoices(conflict?.choices ?? {});
    setConflictConfirm(null);
    setConflictError(conflict?.error ?? null);
    setConflictBusy(false);

    pendingSelectionRef.current =
      saved?.selection === null || saved?.selection === undefined
        ? null
        : { tabId, row: saved.selection.row, col: saved.selection.col };
  }, []);

  /**
   * 标签栏变了：主进程是唯一事实源，这里只做三件事——
   * 存走旧标签的视图、恢复新标签的视图、把属于已关标签的那份视图丢掉。
   */
  const applyTabs = useCallback(
    (next: TabList) => {
      const previous = activeTabIdRef.current;
      const nextActive = next.activeId;
      if (previous !== null && previous !== nextActive) {
        tabViewsRef.current.set(previous, captureTabView());
      }
      const alive = new Set(next.tabs.map((tab) => tab.id));
      for (const id of [...tabViewsRef.current.keys()]) {
        if (!alive.has(id)) tabViewsRef.current.delete(id);
      }
      // 缩放也按标签存，已关标签那份一起丢掉；没有要丢的会原样返回（不触发重渲染）。
      setZoomByTab((current) => pruneTabZooms(current, alive));

      activeTabIdRef.current = nextActive;
      setActiveTabId(nextActive);
      setTabs(next.tabs);

      if (nextActive === null) {
        // 最后一个标签关掉：回到空状态（欢迎面板 / 最近列表）。
        setSnapshot(null);
        setActiveSheet(null);
        setSheetFilters({});
        setDraftColumns({});
        setFilterOpen(false);
        conflictSourceRef.current = null;
        setConflictPanel(null);
        setConflictChoices({});
        setConflictConfirm(null);
        setConflictError(null);
        setConflictBusy(false);
        pendingSelectionRef.current = null;
        setImportReport(null);
        setMessage(null);
        setExternalDiffModel(null);
        return;
      }
      if (nextActive !== previous) {
        restoreTabView(nextActive, tabViewsRef.current.get(nextActive));
        setImportReport(null);
        setExternalDiffModel(null);
      }
    },
    [captureTabView, restoreTabView],
  );

  /**
   * 缩放：**只改这一份视图状态**。不产生事务、不动 dirty、不进撤销栈；
   * 真正的画面变化由 `project` 那一轮把比例交给引擎（见那里的说明）。
   * 到边界（50% / 200%）时状态不变，按钮与快捷键都什么也不做。
   */
  const runZoom = useCallback((action: ZoomAction): void => {
    const tabId = activeTabIdRef.current;
    if (tabId === null) return;
    setZoomByTab((current) => {
      const after = applyZoomAction(zoomPercentOfTab(current, tabId), action);
      return withTabZoom(current, tabId, after);
    });
  }, []);

  // e2e 需要拿活动标签 id 去调 `getSnapshot(tabId)`（主进程不接受省略 tabId）。
  // 业务代码不读它；与 `sheetdownProbe` 同属只读测试面。
  useEffect(() => {
    window.sheetdownActiveTabId = activeTabId;
  }, [activeTabId]);

  /** 点标签：切过去（主进程换活动标签并推送快照；结果回来时再兜一次底）。 */
  const selectTab = useCallback(
    async (tabId: TabId): Promise<void> => {
      if (tabId === activeTabIdRef.current) return;
      const outcome = await window.sheetdown.switchTab(tabId);
      if (outcome.status === 'ok') applyTabSnapshot(outcome.tabId, outcome.snapshot);
      else if (outcome.status === 'error') {
        pushStatus(STATUS_KINDS.tabSwitchFailed, 'error', rawText(outcome.message));
      }
    },
    [applyTabSnapshot, pushStatus],
  );

  /**
   * 关标签：脏守卫在主进程（问的是**这个标签**）。取消就什么都不变；
   * 关掉活动标签时主进程会把邻接的那个设成活动标签，快照由推送发过来。
   */
  const closeTab = useCallback(
    async (tabId: TabId): Promise<void> => {
      const outcome = await window.sheetdown.closeTab(tabId);
      if (outcome.status === 'ok' || outcome.status === 'canceled') applyTabs(outcome.tabs);
      if (outcome.status === 'canceled') {
        pushStatus(STATUS_KINDS.tabCloseCanceled, 'info', keyText('tab.closeCanceled'));
      } else if (outcome.status === 'error') {
        pushStatus(STATUS_KINDS.tabCloseFailed, 'error', rawText(outcome.message));
      }
    },
    [applyTabs, pushStatus],
  );

  /**
   * 批量关闭标签：主进程一次处理完（一次状态变更）；脏标签不静默丢——`others`/`right`/`saved`
   * 只关干净的并在状态栏点名保留的未保存标签，`all` 由主进程弹一次总确认。
   */
  const closeTabs = useCallback(
    async (tabId: TabId, scope: TabCloseScope): Promise<void> => {
      setTabMenu(null);
      const outcome = await window.sheetdown.closeTabs({ tabId, scope });
      if (outcome.status === 'ok' || outcome.status === 'canceled') applyTabs(outcome.tabs);
      if (outcome.status === 'canceled') {
        pushStatus(STATUS_KINDS.tabCloseCanceled, 'info', keyText('tab.closeCanceled'));
        return;
      }
      if (outcome.status === 'error') {
        pushStatus(STATUS_KINDS.tabCloseFailed, 'error', rawText(outcome.message));
        return;
      }
      const kept = outcome.keptDirty;
      if (kept.length > 0) {
        const titles = kept.map((tab) => tab.title).join(t('common.listSep'));
        pushStatus(
          STATUS_KINDS.tabBatchKeptDirty,
          'warning',
          outcome.closed > 0
            ? keyText('tab.batchClosedKeptDirty', {
                closed: outcome.closed,
                count: kept.length,
                titles,
              })
            : keyText('tab.batchKeptDirty', { count: kept.length, titles }),
        );
        return;
      }
      pushStatus(
        outcome.closed > 0 ? STATUS_KINDS.tabBatchClosed : STATUS_KINDS.tabBatchNothing,
        'info',
        outcome.closed > 0
          ? keyText('tab.batchClosed', { count: outcome.closed })
          : keyText('tab.batchNothing'),
      );
    },
    [applyTabs, pushStatus],
  );

  /**
   * 从诊断条目跳到目标格：只切表 / 选区（视图动作），不产生事务、不改 dirty、不进撤销栈。
   * 目标表不存在时明确说清楚、不跳。
   */
  const jumpToDiagnostic = useCallback(
    (issue: CheckIssue): void => {
      const target = diagnosticCellTarget(issue);
      if (target === null) return;
      const sheets = stateRef.current.snapshot?.sheets ?? [];
      const sheetDir = resolveSheetDir(sheets, target.sheet);
      if (sheetDir === null) {
        pushStatus(
          STATUS_KINDS.diagnosticsJumpMissing,
          'warning',
          keyText('diagnostics.jumpMissingSheet', { sheet: target.sheet }),
        );
        return;
      }
      const row = target.row - 1;
      const col = target.col - 1;
      if (stateRef.current.activeSheet === sheetDir) {
        adapterRef.current?.selectCell(row, col);
      } else {
        // 换表会让网格整份重建；选区等重建完再落，不能落在旧表上。
        setActiveSheet(sheetDir);
        adapterRef.current?.selectCellAfterRebuild(row, col);
      }
    },
    [pushStatus],
  );

  /* ------------------------------------------------------------ 查找 / 替换 */

  const updateFindUi = useCallback((patch: Partial<FindUiState>): void => {
    const next: FindUiState = { ...findUiRef.current, ...patch };
    findUiRef.current = next;
    setFindUi(next);
  }, []);

  const publishFindView = useCallback((next: FindViewStore): void => {
    findViewRef.current = next;
    setFindView({ matches: next.matches, cursor: next.cursor });
  }, []);

  /**
   * 重算命中（读快照投影出来的 `grid`，不发 IPC、不读盘）。
   * `direction` 给了就按「上一个 / 下一个」移动当前命中并把命中的格选中、滚到可见；
   * 没给就只刷新计数与命中表（查询 / 选项 / 数据变了时把当前下标复位）。
   */
  const syncFind = useCallback(
    (direction?: FindDirection): void => {
      const ui = findUiRef.current;
      const grid = gridRef.current;
      if (!ui.open || grid === null) {
        publishFindView({ ...CLOSED_FIND_VIEW, query: ui.query, caseSensitive: ui.caseSensitive });
        return;
      }
      const prev = findViewRef.current;
      const criteriaChanged =
        prev.query !== ui.query ||
        prev.caseSensitive !== ui.caseSensitive ||
        prev.sourceGrid !== grid;
      const matches = criteriaChanged
        ? findMatches(grid, ui.query, { caseSensitive: ui.caseSensitive })
        : prev.matches;
      let cursor = criteriaChanged ? -1 : prev.cursor;
      if (direction !== undefined) {
        cursor = stepMatchIndex(cursor, matches.length, direction);
        const match = cursor >= 0 ? matches[cursor] : undefined;
        publishFindView({
          matches,
          cursor,
          sourceGrid: grid,
          query: ui.query,
          caseSensitive: ui.caseSensitive,
        });
        if (match !== undefined) adapterRef.current?.selectCell(match.row, match.col);
        return;
      }
      if (cursor >= matches.length) cursor = -1;
      publishFindView({
        matches,
        cursor,
        sourceGrid: grid,
        query: ui.query,
        caseSensitive: ui.caseSensitive,
      });
    },
    [publishFindView],
  );

  const openFind = useCallback(
    (mode: 'find' | 'replace'): void => {
      const current = stateRef.current;
      const sheets = current.snapshot?.sheets ?? [];
      if (current.snapshot === null || sheets.length === 0) return;
      if (!findUiRef.current.open) {
        const active = document.activeElement;
        if (active instanceof HTMLElement && containerRef.current?.contains(active)) {
          findReturnFocusRef.current = active;
        } else {
          // 焦点不在网格里（例如在侧栏按钮上）：关闭时交给共享的 focusGrid 归还，
          // 不去查通用 [data-u-comp="render-canvas"]（会先匹配到隐藏的文档编辑器画布）。
          findReturnFocusRef.current = null;
        }
      }
      // 不把键盘焦点从网格抢到输入框：打开后直接打字由 window 捕获阶段的路由写进查询框，
      // 用户也可以自己点输入框（那时按普通输入框工作）。
      updateFindUi({ open: true, mode });
      syncFind();
    },
    [syncFind, updateFindUi],
  );

  const closeFind = useCallback((): void => {
    if (!findUiRef.current.open) return;
    updateFindUi({ open: false });
    publishFindView({
      ...CLOSED_FIND_VIEW,
      query: findUiRef.current.query,
      caseSensitive: findUiRef.current.caseSensitive,
    });
    const returnTo = findReturnFocusRef.current;
    findReturnFocusRef.current = null;
    if (returnTo?.isConnected) returnTo.focus();
    else adapterRef.current?.focusGrid();
  }, [publishFindView, updateFindUi]);

  const navigateFind = useCallback(
    (direction: FindDirection): void => {
      syncFind(direction);
    },
    [syncFind],
  );

  const context = useCallback((): CommandContext => {
    const current = stateRef.current;
    const sheets = current.snapshot?.sheets ?? [];
    const active = sheets.find((sheet) => sheet.dir === current.activeSheet);
    const selection = current.selection;
    return {
      hasWorkbook: current.snapshot !== null,
      sheetCount: sheets.length,
      sheetIndex: sheets.findIndex((sheet) => sheet.dir === current.activeSheet),
      dirty: (current.snapshot?.dirty.length ?? 0) > 0,
      canUndo: (current.snapshot?.history.undo ?? 0) > 0,
      canRedo: (current.snapshot?.history.redo ?? 0) > 0,
      selectionTopLeft: selection === null ? null : { row: selection.row, col: selection.col },
      freezeRows: active?.meta?.freezeRows ?? null,
      freezeCols: active?.meta?.freezeCols ?? null,
    };
  }, []);

  const registry = useMemo(() => new CommandRegistry(context), [context]);

  /**
   * 工具栏按钮的统一入口：**按钮只是命令的另一种按法**，这里不实现任何格式逻辑。
   *
   * 两个细节：
   * - 点完把焦点还给网格。按钮自己用 `mousedown.preventDefault()` 不拿焦点，这里再兜一次，
   *   让"从公式栏 / 其它控件点过来"也能接着用键盘在原格上输入；
   * - 筛选 / 排序会开浮层或确认框，那两种情况下焦点属于浮层，不能半路被网格抢走。
   */
  const runToolbarCommand = useCallback(
    (id: CommandId, argument?: string): void => {
      void (async () => {
        await registry.run(id, argument);
        if (
          id === COMMAND_ID.filter ||
          id === COMMAND_ID.sortAscending ||
          id === COMMAND_ID.sortDescending
        ) {
          return;
        }
        if (
          conflictRef.current === null &&
          reviewRef.current === null &&
          externalDiffRef.current === null
        ) {
          adapterRef.current?.focusGrid();
        }
      })();
    },
    [registry],
  );

  const saveStatus = useCallback((outcome: SaveOutcome): UiText => {
    if (outcome.status === 'ok') {
      const files = outcome.summary.written;
      const parts: UiText[] = [
        files.length === 0
          ? keyText('save.noChanges')
          : keyText('save.savedFiles', { files: files.join(t('common.listSep')) }),
      ];
      const absorbed = outcome.summary.absorbed.length;
      if (absorbed > 0) parts.push(keyText('save.absorbed', { count: absorbed }));
      for (const issue of outcome.summary.issues) {
        if (issue.level === 'warn') parts.push(rawText(issue.message));
      }
      return { kind: 'list', parts };
    }
    return codeText(outcome.code, outcome.message);
  }, []);

  const reportOutcome = useCallback(
    (outcome: OpenOutcome) => {
      if (outcome.status === 'ok') {
        applyTabSnapshot(outcome.tabId, outcome.snapshot);
        setMessage(null);
        clearCurrentStatus();
        return;
      }
      if (outcome.status === 'canceled') {
        if (outcome.reason === 'dirty') {
          pushStatus(STATUS_KINDS.reloadCanceled, 'info', keyText('reload.canceledDirty'));
        }
        return;
      }
      setMessage(rawText(outcome.message));
    },
    [applyTabSnapshot, clearCurrentStatus, pushStatus],
  );

  /**
   * 事务结果落地。成功时返回这笔事务的 warnings（可能是空数组），拒单 / 出错返回 `null`。
   *
   * 返回值这样分是因为 `sheet.rename` 会带 warnings（旧目录名仍被公式引用）：调用方要能把它
   * 拼进自己那句结论里，而不是被覆盖掉。`null` 同时就是"没成功"。
   */
  const reportApply = useCallback(
    (outcome: ApplyOutcome): readonly string[] | null => {
      if (outcome.status === 'ok') {
        // 快照不从这里落：主进程已经把**活动标签**的新快照推过来了（带 tabId），
        // 这里只处理"这一笔的结论"。免得用户中途切走时把旧标签的结果画到新标签上。
        if (outcome.warnings.length > 0) {
          pushStatus(
            STATUS_KINDS.applyWarnings,
            'warning',
            rawText(outcome.warnings.join(t('common.sentenceSep'))),
          );
        } else clearCurrentStatus();
        return outcome.warnings;
      }
      if (outcome.status === 'rejected') {
        const first = outcome.problems[0];
        pushStatus(
          STATUS_KINDS.applyRejected,
          'error',
          keyText('apply.rejected', {
            reason: first?.message ?? t('common.unknownReason'),
          }),
        );
        return null;
      }
      pushStatus(STATUS_KINDS.applyFailed, 'error', rawText(outcome.message));
      return null;
    },
    [pushStatus, clearCurrentStatus],
  );

  /**
   * 撤销 / 重做一步：都交给主进程唯一的快照栈；引擎自带的 undo 栈始终为空。
   * 结果回来按新快照重投影（形状变了整份重建，同形状就地同步值与样式 / 公式）。
   */
  const runHistory = useCallback(
    async (direction: 'undo' | 'redo'): Promise<void> => {
      const tabId = activeTabIdRef.current;
      if (tabId === null) return;
      const outcome =
        direction === 'undo'
          ? await window.sheetdown.undo(tabId)
          : await window.sheetdown.redo(tabId);
      const { kind, tone } = historyStatusDescriptor(outcome.status, direction);
      if (outcome.status === 'ok') {
        pushStatus(kind, tone, keyText(direction === 'undo' ? 'history.undone' : 'history.redone'));
        return;
      }
      if (outcome.status === 'empty') {
        pushStatus(
          kind,
          tone,
          keyText(direction === 'undo' ? 'history.nothingUndo' : 'history.nothingRedo'),
        );
        return;
      }
      pushStatus(kind, tone, rawText(outcome.message));
    },
    [pushStatus],
  );

  /** 开面板：条目从单元三元投影出来，选边状态一律清空（**没有默认边**）。 */
  const openConflict = useCallback(
    (conflict: SaveConflict, sheets: readonly SheetSnapshot[]) => {
      const panel = conflictPanelOf({ units: conflict.units, sheets });
      setConflictConfirm(null);
      setConflictError(null);
      setConflictBusy(false);
      setConflictChoices({});
      if (panel.items.length === 0) {
        conflictSourceRef.current = null;
        setConflictPanel(null);
        pushStatus(STATUS_KINDS.conflictNoUnits, 'warning', keyText('conflict.noUnitsStatus'));
        return;
      }
      conflictSourceRef.current = { units: conflict.units, sheets };
      setConflictPanel(panel);
    },
    [pushStatus],
  );

  const closeConflict = useCallback(() => {
    conflictSourceRef.current = null;
    setConflictPanel(null);
    setConflictChoices({});
    setConflictConfirm(null);
    setConflictError(null);
    setConflictBusy(false);
    restoreGridFocus();
  }, [restoreGridFocus]);

  const chooseConflictSide = useCallback((key: string, side: MergeSide) => {
    setConflictChoices((current) => chooseSide(current, key, side));
  }, []);

  /** 快捷项：把每一项**显式**写成一个边，不是“其余按默认算”。 */
  const chooseAllConflictSides = useCallback(
    (side: MergeSide) => {
      if (conflictPanel === null) return;
      setConflictChoices(allSidesOf(conflictPanel, side));
    },
    [conflictPanel],
  );

  /** 确认：调和 → 回到保存。漏选不会走到这里（按钮是灰的），到了也会被 `ReconcileChoiceError` 挡住。 */
  const submitConflictMerge = useCallback(async (): Promise<void> => {
    const panel = conflictPanel;
    const tabId = activeTabIdRef.current;
    if (panel === null || conflictBusy || tabId === null) return;
    if (!completeOf(panel, conflictChoices)) return;
    setConflictBusy(true);
    setConflictError(null);
    const outcome = await window.sheetdown.resolveMerge(
      tabId,
      mergeChoicesOf(panel, conflictChoices),
    );
    // 中途切走了：这份结果属于另一个标签，不画到当前界面上（新标签的快照由推送负责）。
    if (tabId !== activeTabIdRef.current) return;
    if (outcome.status === 'ok') {
      setConflictBusy(false);
      closeConflict();
      const written = outcome.summary.written.length;
      pushStatus(
        STATUS_KINDS.conflictMerged,
        'success',
        keyText('merge.doneSummary', {
          conflicts: outcome.merged.conflicts,
          written:
            written === 0 ? t('merge.doneNoChanges') : t('merge.doneWritten', { files: written }),
          absorbed:
            outcome.merged.absorbed > 0
              ? t('merge.doneAbsorbed', { count: outcome.merged.absorbed })
              : '',
        }),
      );
      return;
    }
    if (outcome.status === 'conflict') {
      // 调和之后又一次撞上冲突：重新开面板，不把用户刚做的选择静默当成没发生。
      setConflictBusy(false);
      openConflict(outcome.conflict, outcome.snapshot.sheets);
      return;
    }
    setConflictBusy(false);
    setConflictError(codeText(outcome.code, outcome.message));
  }, [conflictPanel, conflictChoices, conflictBusy, closeConflict, openConflict, pushStatus]);

  /** 冲突面板的“重新加载（丢弃本地）”：走 Document 的 `resolveReload()`（不是重新打开）。 */
  const submitConflictReload = useCallback(async (): Promise<void> => {
    const tabId = activeTabIdRef.current;
    if (conflictBusy || tabId === null) return;
    setConflictBusy(true);
    setConflictError(null);
    const outcome = await window.sheetdown.resolveReload(tabId);
    if (tabId !== activeTabIdRef.current) return;
    setConflictBusy(false);
    if (outcome.status === 'ok') {
      closeConflict();
      pushStatus(STATUS_KINDS.conflictReloaded, 'success', keyText('conflict.reloadDone'));
      return;
    }
    setConflictError(codeText(outcome.code, outcome.message));
  }, [conflictBusy, closeConflict, pushStatus]);

  /** 冲突面板的“保留本地（覆盖磁盘）”：同一条保存路径，只跳过冲突闸门。 */
  const submitConflictKeepMine = useCallback(async (): Promise<void> => {
    const tabId = activeTabIdRef.current;
    if (conflictBusy || tabId === null) return;
    setConflictBusy(true);
    setConflictError(null);
    const outcome = await window.sheetdown.resolveKeepMine(tabId);
    if (tabId !== activeTabIdRef.current) return;
    if (outcome.status === 'ok') {
      setConflictBusy(false);
      closeConflict();
      const files = outcome.summary.written.join(t('common.listSep'));
      pushStatus(
        STATUS_KINDS.conflictKeptMine,
        'success',
        keyText('conflict.keepMineDone', {
          files: files === '' ? t('conflict.keepMineNoFiles') : files,
        }),
      );
      return;
    }
    if (outcome.status === 'conflict') {
      setConflictBusy(false);
      openConflict(outcome.conflict, outcome.snapshot.sheets);
      return;
    }
    setConflictBusy(false);
    setConflictError(codeText(outcome.code, outcome.message));
  }, [conflictBusy, closeConflict, openConflict, pushStatus]);

  const beginImport = useCallback(async (): Promise<void> => {
    const outcome = await window.sheetdown.importXlsx();
    if (outcome.status === 'ok') {
      setImportRequest(outcome.request);
      setImportName(outcome.request.name);
      setImportError(null);
      return;
    }
    if (outcome.status === 'error') {
      pushStatus(STATUS_KINDS.importFailed, 'error', codeText(outcome.code, outcome.message));
    }
  }, [pushStatus]);

  const cancelImport = useCallback((): void => {
    setImportRequest(null);
    setImportError(null);
    restoreGridFocus();
  }, [restoreGridFocus]);

  /**
   * 所有“交给主进程的事务”都走这一处：计数器只有一个，e2e 用它断言“一次拖拽 = 一笔”。
   * 事务的**内容**按端分开构造（值 / 样式 / 隐藏 / 宽高），这里的职责只是发出去与记账。
   */
  const applyTransaction = useCallback(async (transaction: Transaction): Promise<ApplyOutcome> => {
    const tabId = activeTabIdRef.current;
    if (tabId === null) return { status: 'error', message: t('error.noWorkbook') };
    adapterRef.current?.noteApply();
    return window.sheetdown.apply(tabId, transaction);
  }, []);

  /**
   * 放弃公式栏里未提交的草稿。
   *
   * 只有 `Enter` 会提交；`Esc`、选区变化、离开输入框一律只是放弃——不自动提交、不偷偷写入。
   * 放弃是纯视图动作：不改 dirty、不产生事务、不进撤销栈。
   */
  const discardFormulaBarDraft = useCallback((): void => {
    if (barRef.current.target === null) return;
    barRef.current = FORMULA_BAR_DISPLAY;
    setBar(FORMULA_BAR_DISPLAY);
    // 跨表点选可能把引擎的活动表切到了临时挂进来的那张：放弃草稿时一起切回来。
    adapterRef.current?.endSheetPick();
    pushStatus(STATUS_KINDS.formulaDraftDiscarded, 'info', keyText('formula.draftDiscarded'));
  }, [pushStatus]);

  /**
   * 公式栏提交：把**原文**交给引擎自己的格内提交（`startEditing` → 写入 → `endEditingAsync`），
   * 于是分析与落盘都走 `set-range-values` → 公式闸门 → `flush` 这一条，与格内输入完全相同。
   */
  const submitFormulaBar = useCallback((): void => {
    const state = barRef.current;
    const request = commitEdit(state);
    if (request === null) return;
    // 空回车（草稿 == 显示文本）不交给引擎：栏里显示的是值，而引擎的输入解析会剥前导 `'`、
    // 把 `=` 开头当公式——一次空回车就会把文本 `'abc` / `=A2*2` 静默改成别的数据。
    const grid = gridRef.current;
    const source = grid?.formulas[`${request.row}:${request.col}`] ?? null;
    const value = grid?.rows[request.row]?.[request.col]?.[1] ?? '';
    if (isUnchangedCommit(state, formulaBarText(source, value))) {
      barRef.current = FORMULA_BAR_DISPLAY;
      setBar(FORMULA_BAR_DISPLAY);
      barInputRef.current?.blur();
      adapterRef.current?.focusGrid();
      return;
    }
    barCommittingRef.current = true;
    barRef.current = FORMULA_BAR_DISPLAY;
    setBar(FORMULA_BAR_DISPLAY);
    const adapter = adapterRef.current;
    if (adapter === null) {
      barCommittingRef.current = false;
      return;
    }
    /** 提交结束（`accepted` 或抛错）都走这里：焦点交还网格，没成功就把草稿还给用户。 */
    const finish = (accepted: boolean): void => {
      barCommittingRef.current = false;
      const current = adapterRef.current;
      if (current !== null) {
        // 提交完把焦点还给网格：留在输入框里的话，Ctrl+S / Ctrl+Z 这类快捷键会被
        // "栏里聚焦时不进网格命令"那条规则挡掉（用户会以为保存坏了）。
        // 只在焦点仍停在公式栏 / 已经落回 body / 网格时才动，别打断用户已经点到的别处。
        const focus = document.activeElement;
        if (
          focus === null ||
          focus === barInputRef.current ||
          focus === document.body ||
          containerRef.current?.contains(focus) === true
        ) {
          barInputRef.current?.blur();
          current.focusGrid();
        }
      }
      if (accepted) return;
      // 没交给引擎（例如格内编辑器还开着）：把草稿还给用户，别悄悄吞掉。
      const restored: FormulaBarState = {
        target: { sheet: request.sheet, row: request.row, col: request.col },
        draft: request.text,
      };
      barRef.current = restored;
      setBar(restored);
      pushStatus(
        STATUS_KINDS.formulaCommitUnavailable,
        'warning',
        keyText('formula.commitUnavailable'),
      );
    };
    void adapter
      .commitFormulaBar(request.row, request.col, request.text)
      .then(finish, () => finish(false));
  }, [pushStatus]);

  const replaceOne = useCallback(async (): Promise<void> => {
    const ui = findUiRef.current;
    const grid = gridRef.current;
    if (!ui.open || grid === null || ui.query === '') return;
    const matches = findMatches(grid, ui.query, { caseSensitive: ui.caseSensitive });
    const prev = findViewRef.current;
    const same =
      prev.query === ui.query &&
      prev.caseSensitive === ui.caseSensitive &&
      prev.sourceGrid === grid;
    const cursor = same && prev.cursor >= 0 && prev.cursor < matches.length ? prev.cursor : 0;
    const target = matches[cursor];
    publishFindView({
      matches,
      cursor: target === undefined ? -1 : cursor,
      sourceGrid: grid,
      query: ui.query,
      caseSensitive: ui.caseSensitive,
    });
    if (target === undefined) {
      pushStatus(STATUS_KINDS.findNoMatches, 'info', keyText('find.noMatches'));
      return;
    }
    const plan = planReplace(
      grid,
      ui.query,
      ui.replacement,
      {
        caseSensitive: ui.caseSensitive,
      },
      target,
    );
    if (plan.transaction === null) {
      const skipped = plan.skippedFormulas > 0;
      pushStatus(
        skipped ? STATUS_KINDS.findSkippedFormulas : STATUS_KINDS.findNothingReplaced,
        skipped ? 'warning' : 'info',
        skipped
          ? keyText('find.skippedFormulas', { count: plan.skippedFormulas })
          : keyText('find.nothingReplaced'),
      );
      return;
    }
    const outcome = await applyTransaction(plan.transaction);
    const warnings = reportApply(outcome);
    if (warnings !== null) {
      const parts: UiText[] = [keyText('find.replacedOne')];
      if (plan.skippedFormulas > 0) {
        parts.push(keyText('find.skippedFormulas', { count: plan.skippedFormulas }));
      }
      pushStatus(
        STATUS_KINDS.findReplaced,
        warnings.length > 0 ? 'warning' : 'success',
        withWarnings({ kind: 'list', parts }, warnings),
      );
    }
  }, [applyTransaction, publishFindView, reportApply, pushStatus]);

  const replaceAll = useCallback(async (): Promise<void> => {
    const ui = findUiRef.current;
    const grid = gridRef.current;
    if (!ui.open || grid === null || ui.query === '') return;
    const plan = planReplace(grid, ui.query, ui.replacement, {
      caseSensitive: ui.caseSensitive,
    });
    if (plan.transaction === null) {
      const skipped = plan.skippedFormulas > 0;
      pushStatus(
        skipped ? STATUS_KINDS.findSkippedFormulas : STATUS_KINDS.findNothingReplaced,
        skipped ? 'warning' : 'info',
        skipped
          ? keyText('find.skippedFormulas', { count: plan.skippedFormulas })
          : keyText('find.nothingReplaced'),
      );
      return;
    }
    const outcome = await applyTransaction(plan.transaction);
    const warnings = reportApply(outcome);
    if (warnings !== null) {
      const parts: UiText[] = [
        keyText(plan.replaced === 1 ? 'find.replacedOne' : 'find.replacedMany', {
          count: plan.replaced,
        }),
      ];
      if (plan.skippedFormulas > 0) {
        parts.push(keyText('find.skippedFormulas', { count: plan.skippedFormulas }));
      }
      pushStatus(
        STATUS_KINDS.findReplaced,
        warnings.length > 0 ? 'warning' : 'success',
        withWarnings({ kind: 'list', parts }, warnings),
      );
    }
  }, [applyTransaction, reportApply, pushStatus]);

  /** 目录名由用户确认后才写盘；目标是新标签，所以这里只报结果、不动别的标签。 */
  const submitImport = useCallback(async (): Promise<void> => {
    if (importRequest === null) return;
    const outcome = await window.sheetdown.importConfirm({ ...importRequest, name: importName });
    if (outcome.status === 'ok') {
      setImportRequest(null);
      setImportError(null);
      restoreGridFocus();
      pushStatus(
        STATUS_KINDS.importDone,
        'success',
        keyText('import.done', { dir: outcome.summary.dir }),
      );
      return;
    }
    // 目标已经是 workbook：不写盘，切到差异预览。预览取消后回到原提示框即可。
    if (outcome.status === 'update-preview') {
      setImportRequest(null);
      setImportError(null);
      setImportUpdate(outcome.preview);
      setImportUpdateError(null);
      return;
    }
    // 目标非空 / 名字不合法：留在提示框里让用户改名字，不静默覆盖、不关窗。
    setImportError(codeText(outcome.code, outcome.message));
  }, [importRequest, importName, pushStatus, restoreGridFocus]);

  /** 预览确认：主进程重算指纹、处理脏标签、备份并用副本换入；失败时留在预览里。 */
  const submitImportUpdate = useCallback(async (): Promise<void> => {
    if (importUpdate === null) return;
    const outcome = await window.sheetdown.importUpdateConfirm({
      sourceFile: importUpdate.sourceFile,
      targetDir: importUpdate.targetDir,
      fingerprint: importUpdate.fingerprint,
    });
    if (outcome.status === 'ok') {
      setImportUpdate(null);
      setImportUpdateError(null);
      restoreGridFocus();
      pushStatus(
        STATUS_KINDS.importUpdateDone,
        'success',
        keyText('importUpdate.done', { dir: outcome.dir, backup: outcome.backupDir }),
      );
      return;
    }
    if (outcome.status === 'canceled') {
      pushStatus(STATUS_KINDS.importUpdateCanceled, 'info', keyText('importUpdate.canceledDirty'));
      return;
    }
    setImportUpdateError(codeText(outcome.code, outcome.message));
  }, [importUpdate, pushStatus, restoreGridFocus]);

  const cancelImportUpdate = useCallback((): void => {
    setImportUpdate(null);
    setImportUpdateError(null);
    restoreGridFocus();
  }, [restoreGridFocus]);

  const runExport = useCallback(async (): Promise<void> => {
    const tabId = activeTabIdRef.current;
    if (tabId === null) return;
    const outcome = await window.sheetdown.exportXlsx(tabId);
    if (outcome.status === 'ok') {
      pushStatus(
        STATUS_KINDS.exportDone,
        'success',
        keyText('export.noticeDone', { count: outcome.sheets.length, path: outcome.path }),
      );
      return;
    }
    if (outcome.status === 'canceled') {
      const text =
        outcome.reason === 'dirty'
          ? keyText('export.canceledDirty')
          : outcome.reason === 'target-exists'
            ? keyText('export.canceledExists')
            : keyText('export.canceled');
      pushStatus(STATUS_KINDS.exportCanceled, 'info', text);
      return;
    }
    pushStatus(STATUS_KINDS.exportFailed, 'error', codeText(outcome.code, outcome.message));
  }, [pushStatus]);

  /**
   * 新建 workbook：主进程选位置、写 `index.sd`、在**这个窗口**开成新标签。
   *
   * 新建不再替换当前文档，所以没有 dirty 守卫：原来的标签（连同未保存改动）原样留着。
   * 新建出来的 workbook **没有表**（`sd init` 的口径），所以状态栏要接着说下一步。
   */
  const runNewWorkbook = useCallback(async (): Promise<void> => {
    const outcome = await window.sheetdown.newWorkbook();
    if (outcome.status === 'ok') {
      applyTabSnapshot(outcome.tabId, outcome.snapshot);
      setMessage(null);
      pushStatus(
        STATUS_KINDS.workbookNewDone,
        'success',
        keyText('newWorkbook.doneUi', { title: outcome.snapshot.title }),
      );
      return;
    }
    if (outcome.status === 'canceled') {
      pushStatus(STATUS_KINDS.workbookNewCanceled, 'info', keyText('newWorkbook.canceled'));
      return;
    }
    setMessage(codeText(outcome.code, outcome.message));
  }, [applyTabSnapshot, pushStatus]);

  /**
   * 点一个最近项：主进程走**与「打开」完全相同**的 `openDir`（失败 / 目录不在时它自己会说人话）。
   * 目录不在了就只提示并等主进程把列表推过来——这里不自己删记录，列表的真相在主进程。
   */
  const runRecent = useCallback(
    async (target: string): Promise<void> => {
      const outcome = await window.sheetdown.openRecent(target);
      if (outcome.status === 'ok') {
        applyTabSnapshot(outcome.tabId, outcome.snapshot);
        setMessage(null);
        clearCurrentStatus();
        return;
      }
      if (outcome.status === 'missing') {
        pushStatus(STATUS_KINDS.recentMissing, 'warning', rawText(outcome.message));
        return;
      }
      setMessage(rawText(outcome.message));
    },
    [applyTabSnapshot, pushStatus, clearCurrentStatus],
  );

  /** 从最近列表移除一项：只删记录，磁盘上的目录一个字节都不动。 */
  const removeRecent = useCallback(async (target: string): Promise<void> => {
    setRecentItems(await window.sheetdown.removeRecent(target));
  }, []);

  const runStyle = useCallback(
    async (command: StyleCommand, argument?: string): Promise<void> => {
      const current = stateRef.current;
      const adapter = adapterRef.current;
      const snapshot = current.snapshot;
      const sheet = current.activeSheet;
      if (snapshot === null || sheet === null || adapter === null) return;
      const selection = adapter.selection();
      const resolvedStyle =
        selection !== null && selection.kind === 'cells'
          ? (snapshot.styles[sheet]?.cells[`${selection.row}:${selection.col}`] ?? {})
          : {};
      const result = styleTransactionForCommand({
        sheet,
        selection,
        current: resolvedStyle,
        command,
        ...(argument === undefined ? {} : { argument }),
      });
      if (!result.ok) {
        pushStatus(STATUS_KINDS.styleInvalid, 'error', rawText(result.message));
        return;
      }
      const outcome = await applyTransaction(result.transaction);
      const warnings = reportApply(outcome);
      if (warnings !== null) {
        pushStatus(
          STATUS_KINDS.styleUpdated,
          warnings.length > 0 ? 'warning' : 'success',
          withWarnings(keyText('style.updated', { selector: result.selector }), warnings),
        );
      }
    },
    [applyTransaction, reportApply, pushStatus],
  );

  /**
   * 隐藏 / 取消隐藏：只看**当前选区覆盖的行 / 列**，写一笔 `style.set`（`B:C { hidden }`）。
   * 目标状态已经成立就不发事务（幂等），并且把结果说人话放在状态栏里。
   */
  const runVisibility = useCallback(
    async (command: VisibilityCommand): Promise<void> => {
      const current = stateRef.current;
      const adapter = adapterRef.current;
      const grid = gridRef.current;
      const sheet = current.activeSheet;
      if (sheet === null || adapter === null || grid === null) return;
      const result = visibilityTransactionForCommand({
        sheet,
        selection: adapter.selection(),
        command,
        hiddenRows: grid.hiddenRows,
        hiddenColumns: grid.hiddenColumns,
      });
      if (!result.ok || !result.changed) {
        pushStatus(
          result.ok ? STATUS_KINDS.visibilityUnchanged : STATUS_KINDS.visibilityInvalid,
          result.ok ? 'info' : 'warning',
          rawText(result.message),
        );
        return;
      }
      const outcome = await applyTransaction(result.transaction);
      const warnings = reportApply(outcome);
      if (warnings !== null) {
        pushStatus(
          STATUS_KINDS.visibilityUpdated,
          warnings.length > 0 ? 'warning' : 'success',
          withWarnings(rawText(result.message), warnings),
        );
      }
    },
    [applyTransaction, reportApply, pushStatus],
  );

  /* ------------------------------------------------------------ 筛选（视图层） */

  /**
   * 关筛选面板并把焦点还给网格；确定 / 清除 / 取消都走这一条。
   */
  const closeFilter = useCallback((): void => {
    setFilterOpen(false);
    restoreGridFocus();
  }, [restoreGridFocus]);

  /**
   * 打开筛选面板：**纯视图动作**，不读盘、不发事务、不改 dirty、不进撤销栈。
   */
  const openFilter = useCallback((): void => {
    if (gridRef.current === null || stateRef.current.activeSheet === null) return;
    setFilterOpen(true);
  }, []);

  /**
   * 确定筛选：只把条件记进这张表，由投影算出被隐藏的行。
   *
   * 这里没有 `applyTransaction`、没有 `style.set`：筛选永远只是 `Grid.filterHiddenRows`，
   * `hiddenRows`（手动隐藏）原样保留，所以清除筛选只放回被筛掉的行。
   */
  const applyFilters = useCallback(
    (filters: readonly ColumnFilter[]): void => {
      const sheet = stateRef.current.activeSheet;
      const grid = gridRef.current;
      if (sheet === null || grid === null) return;
      const normalized = normalizeFilters(grid, filters);
      setSheetFilters((current) => {
        const next = { ...current };
        if (normalized.length === 0) delete next[sheet];
        else next[sheet] = normalized;
        return next;
      });
      closeFilter();
      pushStatus(
        normalized.length === 0 ? STATUS_KINDS.filterCleared : STATUS_KINDS.filterApplied,
        'info',
        normalized.length === 0
          ? keyText('filter.cleared')
          : keyText('filter.applied', { columns: normalized.length }),
      );
    },
    [pushStatus, closeFilter],
  );

  /** 清除筛选：只清这张表的条件；手动隐藏的行（`style.css`）不受影响。 */
  const clearFilters = useCallback((): void => {
    const sheet = stateRef.current.activeSheet;
    if (sheet === null) return;
    setSheetFilters((current) => {
      if (!(sheet in current)) return current;
      const next = { ...current };
      delete next[sheet];
      return next;
    });
    closeFilter();
    pushStatus(STATUS_KINDS.filterCleared, 'info', keyText('filter.cleared'));
  }, [pushStatus, closeFilter]);

  /* ------------------------------------------------------------ 按列排序（文档动作） */

  /**
   * 真正发事务：一笔 `rows.sort`。比较依据与实际顺序都在 op 里，Document 会重算核对。
   *
   * 排序之后把选区落到排序列的**第一个数据行**（第 1 行；表头第 0 行永远不动）：
   * 不悬空、也不停在用户原来点的那一格（那里现在是另一条数据）。
   */
  const performSort = useCallback(
    async (target: SortTarget): Promise<void> => {
      const outcome = await applyTransaction(sortTransaction(target));
      const warnings = reportApply(outcome);
      if (warnings === null) return;
      adapterRef.current?.selectCellAfterRebuild(1, target.col);
      pushStatus(
        STATUS_KINDS.sortDone,
        warnings.length > 0 ? 'warning' : 'success',
        withWarnings(
          keyText('sort.done', {
            letter: colName(target.col + 1),
            direction: t(target.direction === 'asc' ? 'sort.directionAsc' : 'sort.directionDesc'),
            rows: target.count,
          }),
          warnings,
        ),
      );
    },
    [applyTransaction, reportApply, pushStatus],
  );

  /**
   * 按当前列排序。四条闸门按顺序：
   * 1. 要有能确定"哪一列"的选区（整行 / 整表选区没有列）；
   * 2. **有筛选时禁用**：筛选是视图层隐藏，排序 + 隐藏行混在一起会对不上；先清除筛选；
   * 3. 至少两行数据（表头不参与排序）；
   * 4. 范围外有公式引用被排序的行 → 先弹确认框，列出数量与例子；确认后才执行。
   *
   * 全部前置判断都在发事务之前：取消时磁盘与快照零变化。
   */
  const runSort = useCallback(
    async (direction: SortDirection): Promise<void> => {
      const current = stateRef.current;
      const sheetDir = current.activeSheet;
      const adapter = adapterRef.current;
      if (sheetDir === null || adapter === null) return;
      const selection = adapter.selection();
      if (selection === null || selection.kind === 'rows' || selection.kind === 'all') {
        pushStatus(STATUS_KINDS.sortNoColumn, 'warning', keyText('sort.noColumn'));
        return;
      }
      const sheet = current.snapshot?.sheets.find((candidate) => candidate.dir === sheetDir);
      if (sheet === undefined) return;

      const grid = gridRef.current;
      const filters = sheetFiltersRef.current[sheetDir] ?? NO_FILTERS;
      if (grid !== null && normalizeFilters(grid, filters).length > 0) {
        pushStatus(STATUS_KINDS.sortFilterActive, 'warning', keyText('sort.filterActive'));
        return;
      }

      const result = sortTargetFor(sheet, selection, direction);
      if (!result.ok) {
        const noSelection = result.reason === 'no-selection';
        pushStatus(
          noSelection ? STATUS_KINDS.sortNoColumn : STATUS_KINDS.sortNotEnoughRows,
          'warning',
          keyText(noSelection ? 'sort.noColumn' : 'sort.notEnoughRows'),
        );
        return;
      }

      const report = sortReferenceReport(current.snapshot?.sheets ?? [], result.target);
      if (report.count > 0 || report.unparsedCount > 0) {
        setPendingSort({ target: result.target, report });
        return;
      }
      await performSort(result.target);
    },
    [performSort, pushStatus],
  );

  const cancelSort = useCallback((): void => {
    setPendingSort(null);
    restoreGridFocus();
    pushStatus(STATUS_KINDS.sortCanceled, 'info', keyText('sort.canceled'));
  }, [pushStatus, restoreGridFocus]);

  const confirmSort = useCallback(async (): Promise<void> => {
    const pending = pendingSort;
    if (pending === null) return;
    setPendingSort(null);
    restoreGridFocus();
    await performSort(pending.target);
  }, [pendingSort, performSort, restoreGridFocus]);

  /** 冻结 / 取消冻结的结果落到界面：复用 `applyTransaction` 与 `reportApply` 的同一条路径。 */
  const applyFreezeOutcome = useCallback(
    async (result: FreezeOutcome): Promise<boolean> => {
      if (!result.ok) {
        pushStatus(STATUS_KINDS.freezeInvalid, 'error', rawText(result.message));
        return false;
      }
      if (!result.changed) {
        pushStatus(STATUS_KINDS.freezeUnchanged, 'info', rawText(result.message));
        return true;
      }
      const outcome = await applyTransaction(result.transaction);
      const warnings = reportApply(outcome);
      if (warnings !== null) {
        pushStatus(
          STATUS_KINDS.freezeDone,
          warnings.length > 0 ? 'warning' : 'success',
          withWarnings(rawText(result.message), warnings),
        );
      }
      return outcome.status === 'ok';
    },
    [applyTransaction, reportApply, pushStatus],
  );

  /**
   * 冻结窗格 / 取消冻结：一笔 `meta.set` 事务（冻结值 / 删键），进 dirty、进撤销栈，
   * `Ctrl/Cmd+S` 才落盘。当前表的冻结值只从这张表自己的 `meta.toml` 来。
   */
  const runFreeze = useCallback(
    async (command: FreezeCommand): Promise<void> => {
      const current = stateRef.current;
      const sheet = current.activeSheet;
      if (sheet === null) return;
      const active = current.snapshot?.sheets.find((candidate) => candidate.dir === sheet);
      const selection = adapterRef.current?.selection() ?? null;
      const result = freezeTransactionForCommand({
        sheet,
        command,
        selection: selection === null ? null : { row: selection.row, col: selection.col },
        freezeRows: active?.meta?.freezeRows ?? null,
        freezeCols: active?.meta?.freezeCols ?? null,
      });
      await applyFreezeOutcome(result);
    },
    [applyFreezeOutcome],
  );

  /** 引擎原生冻结命令（已接管）→ 同样走一笔 `meta.set`。 */
  const runFreezeValues = useCallback(
    async (request: FreezeCommandRequest): Promise<boolean> => {
      const current = stateRef.current;
      const sheet = current.activeSheet;
      if (sheet === null) return false;
      const active = current.snapshot?.sheets.find((candidate) => candidate.dir === sheet);
      const result = freezeTransactionForValues({
        sheet,
        rows: request.rows,
        cols: request.cols,
        currentRows: active?.meta?.freezeRows ?? null,
        currentCols: active?.meta?.freezeCols ?? null,
      });
      return applyFreezeOutcome(result);
    },
    [applyFreezeOutcome],
  );

  /**
   * 拖拽松手：把“起始 → 最终”折成**一笔** `style.set`。
   *
   * 拖拽期间一笔都不发（钳位、取整、无变化判定都在这里与 `grid-resize.ts`）；
   * 列宽低于下限时钳到 12px 并说一句话，绝不写出一个存不进的值再让 `sd check` 报错。
   */
  const runResize = useCallback(
    async (request: ResizeRequest): Promise<void> => {
      const sheet = stateRef.current.activeSheet;
      if (sheet === null) return;
      const result = resizeTransactionForCommand({ sheet, request });
      if (!result.ok || !result.changed) {
        pushStatus(STATUS_KINDS.resizeInvalid, 'warning', rawText(result.message));
        return;
      }
      const outcome = await applyTransaction(result.transaction);
      const warnings = reportApply(outcome);
      if (warnings !== null) {
        pushStatus(
          STATUS_KINDS.resizeDone,
          warnings.length > 0 ? 'warning' : 'success',
          withWarnings(rawText(result.message), warnings),
        );
      }
    },
    [applyTransaction, reportApply, pushStatus],
  );

  /**
   * “已隐藏”提示条上的一个区间：**先选中它，再跑取消隐藏**。
   *
   * 被隐藏的列宽为 0，鼠标点不到它；不先选中，隐藏之后就再也点不到了。
   */
  const revealHidden = useCallback(
    async (span: HiddenSpan): Promise<void> => {
      const adapter = adapterRef.current;
      if (adapter === null) return;
      const selected =
        span.axis === 'columns'
          ? adapter.selectColumns(span.from, span.count)
          : adapter.selectRows(span.from, span.count);
      if (!selected) {
        pushStatus(
          STATUS_KINDS.visibilityRevealFailed,
          'error',
          keyText('visibility.revealFailed'),
        );
        return;
      }
      await runVisibility(span.axis === 'columns' ? 'show-columns' : 'show-rows');
    },
    [runVisibility, pushStatus],
  );

  /**
   * 末尾加行：真的改数据（空行 = 文件里的一个行终符，spec 02 §3）。
   *
   * 不弹输入框、不问加几行以外的任何事：加完就是 dirty，`Ctrl/Cmd+S` 落盘，重开还在。
   */
  const runAppendRows = useCallback(
    async (argument?: string): Promise<void> => {
      const sheet = stateRef.current.activeSheet;
      if (sheet === null) return;
      const count = appendCount(argument);
      if (count === null) {
        pushStatus(STATUS_KINDS.rowsAppendInvalid, 'warning', keyText('append.rowsInvalid'));
        return;
      }
      const firstNewRow =
        stateRef.current.snapshot?.sheets.find((it) => it.dir === sheet)?.extent?.rows ?? 0;
      const outcome = await applyTransaction(appendRowsTransaction(sheet, count));
      const warnings = reportApply(outcome);
      if (warnings !== null) {
        // 加行之后把光标送到第一行新增行上：接下来直接敲字就是录新数据，
        // 不用用户自己再在网格里找回那一行（形状变了会整份重建，选区会回 A1）。
        adapterRef.current?.selectCell(firstNewRow, 0);
        pushStatus(
          STATUS_KINDS.rowsAppended,
          warnings.length > 0 ? 'warning' : 'success',
          withWarnings(keyText('append.rowsDone', { count }), warnings),
        );
      }
    },
    [applyTransaction, reportApply, pushStatus],
  );

  /**
   * 引擎插行 / 删行 / 插列 / 删列命令的落点：折成**一笔** rows.* / cols.* 事务交给 Document。
   *
   * 引擎自己的 mutation 已被 beforeCommandExecuted 取消，所以不存在"Document 认了、引擎也改一遍"
   * 或值回流再折成 cells.set 的双写。主进程拒单（删除被公式引用的行 / 列、表尾插空列等）时
   * 返回 false，网格留在原样、状态栏原样显示拒绝原因。
   */
  const handleLineCommand = useCallback(
    async (request: LineCommandRequest): Promise<boolean> => {
      const adapter = adapterRef.current;
      const selection = adapter?.selection() ?? null;
      const beforeSnapshot = stateRef.current.snapshot;
      const transaction = (
        request.axis === 'row'
          ? rowTransaction(request.sheet, request.kind, request.at, request.count)
          : columnTransaction(request.sheet, request.kind, request.at, request.count)
      ) as Transaction;
      const outcome = await applyTransaction(transaction);
      const warnings = reportApply(outcome);
      if (warnings === null) return false;
      // 列插入 / 删除之后挪一挪筛选条件的列号：不挪，条件会悄悄指向相邻的另一列。
      if (request.axis === 'col' && outcome.status === 'ok') {
        setSheetFilters((current) => {
          const filters = current[request.sheet];
          if (filters === undefined) return current;
          const remapped = remapColumnFilters(filters, request.kind, request.at, request.count);
          const next = { ...current };
          if (remapped.length === 0) delete next[request.sheet];
          else next[request.sheet] = remapped;
          return next;
        });
      }
      const sheetSnapshot =
        outcome.status === 'ok'
          ? outcome.snapshot.sheets.find((sheet) => sheet.dir === request.sheet)
          : beforeSnapshot?.sheets.find((sheet) => sheet.dir === request.sheet);
      const extent =
        sheetSnapshot?.extent ??
        (request.axis === 'row'
          ? {
              rows: Math.max(
                0,
                request.kind === 'insert' ? request.at + request.count : request.at,
              ),
              cols: 1,
            }
          : {
              rows:
                stateRef.current.snapshot?.sheets.find((sheet) => sheet.dir === request.sheet)
                  ?.extent.rows ?? 1,
              cols: Math.max(
                0,
                request.kind === 'insert' ? request.at + request.count : request.at,
              ),
            });
      const target =
        request.axis === 'row'
          ? selectionAfterRowEdit(selection, request.kind, request.at, request.count, extent)
          : selectionAfterColEdit(selection, request.kind, request.at, request.count, extent);
      adapterRef.current?.selectCellAfterRebuild(target.row, target.col);
      const statusKey =
        request.axis === 'row'
          ? request.kind === 'insert'
            ? 'rows.inserted'
            : 'rows.deleted'
          : request.kind === 'insert'
            ? 'cols.inserted'
            : 'cols.deleted';
      const statusKind =
        request.axis === 'row'
          ? request.kind === 'insert'
            ? STATUS_KINDS.rowsInserted
            : STATUS_KINDS.rowsDeleted
          : request.kind === 'insert'
            ? STATUS_KINDS.colsInserted
            : STATUS_KINDS.colsDeleted;
      pushStatus(
        statusKind,
        warnings.length > 0 ? 'warning' : 'success',
        withWarnings(keyText(statusKey, { count: request.count }), warnings),
      );
      return true;
    },
    [applyTransaction, reportApply, pushStatus],
  );

  /** 右键菜单 / 命令：按当前选区发一次引擎行命令（经 beforeCommandExecuted 接管）。 */
  const runRowOp = useCallback(
    (action: 'insert-above' | 'insert-below' | 'delete', argument?: string): void => {
      const adapter = adapterRef.current;
      if (adapter === null) return;
      const override = rowCountArgument(argument);
      if (override === null) {
        pushStatus(STATUS_KINDS.rowsInvalid, 'warning', keyText('rows.invalidCount'));
        return;
      }
      const target = rowTargetFromSelection(
        adapter.selection(),
        action,
        override === undefined ? undefined : override,
      );
      if (target === null) {
        pushStatus(STATUS_KINDS.rowsInvalid, 'warning', keyText('rows.invalidSelection'));
        return;
      }
      if (target.kind === 'insert') adapter.requestInsertRows(target.at, target.count);
      else adapter.requestDeleteRows(target.at, target.count);
    },
    [pushStatus],
  );

  /** 右键菜单 / 命令：按当前选区发一次引擎列命令（经 beforeCommandExecuted 接管）。 */
  const runColumnOp = useCallback(
    (action: 'insert-left' | 'insert-right' | 'delete', argument?: string): void => {
      const adapter = adapterRef.current;
      if (adapter === null) return;
      const override = columnCountArgument(argument);
      if (override === null) {
        pushStatus(STATUS_KINDS.colsInvalid, 'warning', keyText('cols.invalidCount'));
        return;
      }
      const target = columnTargetFromSelection(
        adapter.selection(),
        action,
        override === undefined ? undefined : override,
      );
      if (target === null) {
        pushStatus(STATUS_KINDS.colsInvalid, 'warning', keyText('cols.invalidSelection'));
        return;
      }
      if (target.kind === 'insert') adapter.requestInsertColumns(target.at, target.count);
      else adapter.requestDeleteColumns(target.at, target.count);
    },
    [pushStatus],
  );

  /**
   * 末尾加列：只把可编辑范围往右拓（空列写不进 `data.tsv`，见 `grid-extent.ts`）。
   *
   * 说人话很重要：这一下**不产生未保存改动**。说成"已加两列"而不解释，用户会以为存盘之后还在。
   */
  const runAppendColumns = useCallback(
    (argument?: string): void => {
      const sheet = stateRef.current.activeSheet;
      if (sheet === null) return;
      const count = appendCount(argument);
      if (count === null) {
        pushStatus(STATUS_KINDS.colsAppendInvalid, 'warning', keyText('append.columnsInvalid'));
        return;
      }
      setDraftColumns((current) => ({
        ...current,
        [sheet]: appendedColumns(current[sheet] ?? 0, count),
      }));
      pushStatus(STATUS_KINDS.colsAppended, 'info', keyText('append.columnsDone', { count }));
    },
    [pushStatus],
  );

  /**
   * 新建表：默认名 `Sheet1` / `Sheet2` …，跳过快照里与磁盘上还占着的名字。
   *
   * 一笔 `sheet.create` 事务，不直接动磁盘：进 dirty，`Ctrl/Cmd+S` 才落盘。新建 / 删除会改变
   * 形状，快照推送之后网格整份重建；这里再把焦点切到新表。
   */
  const createSheet = useCallback(async (): Promise<void> => {
    const snapshot = stateRef.current.snapshot;
    if (snapshot === null || sheetBusy) return;
    const name = nextSheetDir(snapshot.reservedSheetDirs);
    setSheetBusy(true);
    const outcome = await applyTransaction({ ops: [{ op: 'sheet.create', sheet: name }] });
    setSheetBusy(false);
    const warnings = reportApply(outcome);
    if (warnings === null) return;
    setActiveSheet(name);
    pushStatus(
      STATUS_KINDS.sheetCreated,
      warnings.length > 0 ? 'warning' : 'success',
      withWarnings(keyText('sheet.created', { name }), warnings),
    );
  }, [applyTransaction, reportApply, sheetBusy, pushStatus]);

  const beginRename = useCallback((dir: string): void => {
    const sheet = stateRef.current.snapshot?.sheets.find((candidate) => candidate.dir === dir);
    if (sheet === undefined) return;
    setSheetMenu(null);
    setDeleting(null);
    // 预填**目录名**而不是显示名：`sheet.rename` 改的是目录（身份），`meta.name` 只是跟着同步。
    // 显示名叫"道具"、目录叫 items 的表，如果预填显示名，"直接点确定"就会顺手改掉目录名。
    setRenaming({ dir, value: dir, error: null, busy: false });
  }, []);

  /**
   * 提交重命名。`sheet.rename` 改的是**目录名**（sheet 身份），有 `meta.name` 时一并同步。
   *
   * 重名先在这里挡一次：快照 + 磁盘上还没腾出来的旧名（`reservedSheetDirs`），不分大小写。
   * 名字字符 / 保留名的判据不在渲染层复制——拒单里带着 `sheetNameProblem` 的原话，原样显示。
   */
  const submitRename = useCallback(async (): Promise<void> => {
    const current = renaming;
    if (current === null || current.busy) return;
    if (current.value === current.dir) {
      setRenaming(null);
      return;
    }

    const taken = new Set(stateRef.current.snapshot?.reservedSheetDirs ?? []);
    taken.delete(current.dir);
    const clash = [...taken].find((name) => name.toLowerCase() === current.value.toLowerCase());
    if (clash !== undefined) {
      setRenaming({ ...current, error: keyText('sheet.renameTaken', { name: clash }) });
      return;
    }

    setRenaming({ ...current, busy: true, error: null });
    const outcome = await applyTransaction({
      ops: [{ op: 'sheet.rename', sheet: current.dir, to: current.value }],
    });
    if (outcome.status === 'ok') {
      setRenaming(null);
      setActiveSheet(current.value);
      // 筛选条件跟着 sheet 身份走：改名不丢筛选，也不留给旧目录名。
      setSheetFilters((known) => {
        if (!(current.dir in known)) return known;
        const next = { ...known };
        next[current.value] = next[current.dir] ?? [];
        delete next[current.dir];
        return next;
      });
      pushStatus(
        STATUS_KINDS.sheetRenamed,
        outcome.warnings.length > 0 ? 'warning' : 'success',
        withWarnings(keyText('sheet.renamed', { name: current.value }), outcome.warnings),
      );
      return;
    }
    const problem =
      outcome.status === 'rejected' ? (outcome.problems[0]?.message ?? null) : outcome.message;
    setRenaming({
      ...current,
      busy: false,
      error: rawText(problem ?? t('sheet.renameFailed')),
    });
  }, [renaming, applyTransaction, pushStatus]);

  const beginDelete = useCallback((dir: string): void => {
    setSheetMenu(null);
    setRenaming(null);
    setDeleting(dir);
  }, []);

  /** 关删除确认框并把焦点还给网格（取消 / Esc / 确认后都走这里）。 */
  const closeDeleteConfirm = useCallback((): void => {
    setDeleting(null);
    restoreGridFocus();
  }, [restoreGridFocus]);

  /** 删除：只提交事务（目录在保存时才移进 `.trash/`）。确认框在这一步之前由界面弹。 */
  const submitDelete = useCallback(async (): Promise<void> => {
    const dir = deleting;
    if (dir === null || sheetBusy) return;
    const sheet = stateRef.current.snapshot?.sheets.find((candidate) => candidate.dir === dir);
    const title = sheet === undefined ? dir : sheetTitle(sheet);
    setSheetBusy(true);
    const outcome = await applyTransaction({ ops: [{ op: 'sheet.delete', sheet: dir }] });
    setSheetBusy(false);
    closeDeleteConfirm();
    const warnings = reportApply(outcome);
    if (warnings === null) return;
    if (outcome.status === 'ok') {
      // 表没了，它那份筛选条件也一起收掉（留着只会是一份没人认领的视图状态）。
      setSheetFilters((known) => {
        if (!(dir in known)) return known;
        const next = { ...known };
        delete next[dir];
        return next;
      });
    }
    pushStatus(
      STATUS_KINDS.sheetDeleted,
      warnings.length > 0 ? 'warning' : 'success',
      withWarnings(keyText('sheet.deleted', { title }), warnings),
    );
  }, [deleting, applyTransaction, reportApply, sheetBusy, pushStatus, closeDeleteConfirm]);

  /** 侧栏 sheet 的右键菜单：拦截默认菜单，失败时由调用方收起来。 */
  const openSheetMenu = useCallback(
    (
      event: { clientX: number; clientY: number; preventDefault(): void; stopPropagation(): void },
      dir: string,
    ): void => {
      event.preventDefault();
      event.stopPropagation();
      setGridMenu(null);
      setRenaming(null);
      setSheetMenu({ x: event.clientX, y: event.clientY, dir });
    },
    [],
  );

  /** 标签的右键菜单：与 sheet 菜单同一套关闭 / 拦截口径。 */
  const openTabMenu = useCallback(
    (
      event: { clientX: number; clientY: number; preventDefault(): void; stopPropagation(): void },
      tabId: TabId,
    ): void => {
      event.preventDefault();
      event.stopPropagation();
      setGridMenu(null);
      setSheetMenu(null);
      setTabMenu({ x: event.clientX, y: event.clientY, tabId });
    },
    [],
  );

  /** 右键菜单：Univer 的 contextMenu 是关着的，这里开自己的（不拦就什么都弹不出来）。 */
  const openGridMenu = useCallback((event: MouseEvent): void => {
    event.preventDefault();
    // 选区取**现在**这一刻的：右键按在选区外时，引擎已经在 pointerdown 里把选区移过去了；
    // 按在选区内时引擎不动它（多选之后还能接着复制）。
    const selection = adapterRef.current?.selection() ?? null;
    setGridMenu({ x: event.clientX, y: event.clientY, selection });
  }, []);

  /** 保存的共用实现：`Ctrl/Cmd+S`、菜单与审阅面板里的「保存」都走这一条。 */
  const runSaveNow = useCallback(async (): Promise<void> => {
    // 保存**前**先数一遍：这一笔里有多少处是“公式重算改出来的值”。只告知，不阻断。
    const recalculated = recalculatedDirtyCells(
      stateRef.current.snapshot ?? { sheets: [], dirty: [] },
    );
    const tabId = activeTabIdRef.current;
    if (tabId === null) return;
    const outcome = await window.sheetdown.save(tabId);
    // 中途切走了：结论属于另一个标签，不覆盖当前状态栏。
    if (tabId !== activeTabIdRef.current) return;
    // 冲突面板不在这里开：主进程统一推送（命令与菜单两条路径共用一处）。
    if (outcome.status === 'conflict') {
      const { kind, tone } = saveStatusDescriptor(outcome.status);
      pushStatus(kind, tone, codeText(outcome.code, outcome.message));
      return;
    }
    const { kind, tone } = saveStatusDescriptor(outcome.status);
    const verdict = saveStatus(outcome);
    pushStatus(
      kind,
      tone,
      recalculated === 0
        ? verdict
        : {
            kind: 'list',
            parts: [keyText('save.recalculatedPrefix', { count: recalculated }), verdict],
          },
    );
  }, [saveStatus, pushStatus]);

  /** 打开审阅面板：只向主进程要一份内存比较模型，不动快照 / dirty / 撤销栈，也不写盘。 */
  const openReview = useCallback(async (): Promise<void> => {
    const tabId = activeTabIdRef.current;
    if (tabId === null) return;
    const outcome = await window.sheetdown.review(tabId);
    if (tabId !== activeTabIdRef.current) return;
    if (outcome.status !== 'ok') {
      pushStatus(STATUS_KINDS.reviewFailed, 'error', rawText(outcome.message));
      return;
    }
    setReviewBusy(false);
    setReviewMode('review');
    setReviewModel(outcome.model);
  }, [pushStatus]);

  const closeReview = useCallback((): void => {
    setReviewModel(null);
    setReviewBusy(false);
    setReviewMode('review');
    restoreGridFocus();
  }, [restoreGridFocus]);

  /** 横幅「恢复草稿」：把草稿注入为未保存改动（不写盘，dirty 自然 > 0）。 */
  const restoreDraftNow = useCallback(async (): Promise<void> => {
    const tabId = activeTabIdRef.current;
    if (tabId === null) return;
    const outcome = await window.sheetdown.restoreDraft(tabId);
    if (tabId !== activeTabIdRef.current) return;
    if (outcome.status !== 'ok') {
      pushStatus(STATUS_KINDS.draftRestoreFailed, 'error', rawText(outcome.message));
      return;
    }
    applyTabSnapshot(tabId, outcome.snapshot);
    pushStatus(
      STATUS_KINDS.draftRestored,
      'success',
      keyText('draft.restored', { count: outcome.snapshot.dirty.length }),
    );
  }, [applyTabSnapshot, pushStatus]);

  /** 横幅「查看差异」：只取模型；主进程临时注入草稿后立刻换回，关掉面板什么都不会变。 */
  const openDraftDiff = useCallback(async (): Promise<void> => {
    const tabId = activeTabIdRef.current;
    if (tabId === null) return;
    const outcome = await window.sheetdown.reviewDraft(tabId);
    if (tabId !== activeTabIdRef.current) return;
    if (outcome.status !== 'ok') {
      pushStatus(STATUS_KINDS.draftReviewFailed, 'error', rawText(outcome.message));
      return;
    }
    setReviewBusy(false);
    setReviewMode('draft');
    setReviewModel(outcome.model);
  }, [pushStatus]);

  /**
   * 外部改动横幅 / 标签提示里的「查看差异」：只向主进程要一份行级 diff 模型
   * （与冲突 / `checkExternal()` 同源）。不写盘、不改状态、不产生事务。
   */
  const openExternalDiff = useCallback(async (): Promise<void> => {
    const tabId = activeTabIdRef.current;
    if (tabId === null) return;
    const outcome = await window.sheetdown.externalDiff(tabId);
    if (tabId !== activeTabIdRef.current) return;
    if (outcome.status !== 'ok') {
      pushStatus(STATUS_KINDS.externalDiffFailed, 'error', rawText(outcome.message));
      return;
    }
    setExternalDiffModel(outcome.model);
  }, [pushStatus]);

  const closeExternalDiff = useCallback((): void => {
    setExternalDiffModel(null);
    restoreGridFocus();
  }, [restoreGridFocus]);

  /** 横幅「丢弃」：删草稿；会话干净时主进程会整份重读磁盘。 */
  const discardDraftNow = useCallback(async (): Promise<void> => {
    const tabId = activeTabIdRef.current;
    if (tabId === null) return;
    const outcome = await window.sheetdown.discardDraft(tabId);
    if (tabId !== activeTabIdRef.current) return;
    if (outcome.status !== 'ok') {
      pushStatus(STATUS_KINDS.draftDiscardFailed, 'error', rawText(outcome.message));
      return;
    }
    applyTabSnapshot(tabId, outcome.snapshot);
    pushStatus(STATUS_KINDS.draftDiscarded, 'success', keyText('draft.discarded'));
  }, [applyTabSnapshot, pushStatus]);

  /** 审阅面板里的「保存」：走与 `Ctrl/Cmd+S` 完全相同的保存路径，完成后收起面板。 */
  const saveFromReview = useCallback(async (): Promise<void> => {
    if (reviewBusy) return;
    // 草稿模式：底部按钮是「恢复这份草稿」，动作是注入而不是保存。
    if (reviewMode === 'draft') {
      closeReview();
      await restoreDraftNow();
      return;
    }
    setReviewBusy(true);
    try {
      await runSaveNow();
    } finally {
      closeReview();
    }
  }, [reviewBusy, reviewMode, restoreDraftNow, closeReview, runSaveNow]);

  useEffect(() => {
    registry.register(COMMAND_ID.newWorkbook, runNewWorkbook);
    registry.register(COMMAND_ID.open, async () => {
      reportOutcome(await window.sheetdown.open());
    });
    registry.register(COMMAND_ID.reload, async () => {
      const tabId = activeTabIdRef.current;
      if (tabId === null) return;
      reportOutcome(await window.sheetdown.reload(tabId));
    });
    registry.register(COMMAND_ID.save, runSaveNow);
    registry.register(COMMAND_ID.review, openReview);
    registry.register(COMMAND_ID.importXlsx, beginImport);
    registry.register(COMMAND_ID.exportXlsx, runExport);
    const selectSheetDir = (dir: string): void => {
      // 公式编辑中点侧栏换表：不重建工作簿（否则引擎的公式编辑器连同草稿一起没了），
      // 由适配器把目标表原生切过去，让用户在目标表上点选 / 拖选插入跨表引用。
      // 切表本身不产生事务、不改 activeSheet 状态；提交 / Esc 后引擎自己切回原表。
      const snapshot = stateRef.current.snapshot;
      const target = snapshot?.sheets.find((sheet) => sheet.dir === dir);
      if (snapshot !== null && snapshot !== undefined && target !== undefined) {
        // 公式栏编辑中：同样不重建——只把引擎的活动表切过去给点选用。
        const barTarget = barRef.current.target;
        if (barTarget !== null) {
          if (dir === barTarget.sheet) {
            adapterRef.current?.endSheetPick();
          } else {
            const targetGrid = toGrid(snapshot, dir, {
              columns: (draftColumnsRef.current[dir] ?? 0) + 1,
            });
            adapterRef.current?.showSheetForPick(targetGrid);
          }
          // 点侧栏把焦点带走了：还回公式栏（草稿与光标都在，接着点格 / 打字）。
          barInputRef.current?.focus();
          return;
        }
        const targetGrid = toGrid(snapshot, dir, {
          columns: (draftColumnsRef.current[dir] ?? 0) + 1,
        });
        if (adapterRef.current?.pickSheetForFormula(targetGrid)) return;
      }
      setActiveSheet(dir);
    };
    registry.register(COMMAND_ID.selectSheet, (arg) => {
      if (arg !== undefined) selectSheetDir(arg);
    });
    registry.register(COMMAND_ID.nextSheet, () => {
      const current = stateRef.current;
      const sheets = current.snapshot?.sheets ?? [];
      if (sheets.length === 0) return;
      const index = sheets.findIndex((sheet) => sheet.dir === current.activeSheet);
      const next = sheets[(index + 1) % sheets.length];
      if (next !== undefined) selectSheetDir(next.dir);
    });
    registry.register(COMMAND_ID.undo, () => runHistory('undo'));
    registry.register(COMMAND_ID.redo, () => runHistory('redo'));
    // 清除内容只转交引擎命令：与 Delete 键完全同一条（`sheet.command.clear-selection-content`）。
    registry.register(COMMAND_ID.clear, () => {
      const adapter = adapterRef.current;
      if (adapter === null) return;
      adapter.focusGrid();
      void adapter.clearSelectionContents();
    });
    // 剪切 / 复制 / 粘贴也只转交引擎命令（系统剪贴板由引擎读写）。粘贴落成 mutation，
    // 公式闸门在适配器的 mutation 监听器上；渲染层不另写一条剪贴板路径。
    registry.register(COMMAND_ID.cut, () => {
      const adapter = adapterRef.current;
      if (adapter === null) return;
      adapter.focusGrid();
      void adapter.cutSelection();
    });
    registry.register(COMMAND_ID.copy, () => {
      const adapter = adapterRef.current;
      if (adapter === null) return;
      adapter.focusGrid();
      void adapter.copySelection();
    });
    registry.register(COMMAND_ID.paste, () => {
      const adapter = adapterRef.current;
      if (adapter === null) return;
      adapter.focusGrid();
      void adapter.pasteClipboard();
    });
    registry.register(COMMAND_ID.find, () => openFind('find'));
    registry.register(COMMAND_ID.replace, () => openFind('replace'));
    registry.register(COMMAND_ID.createSheet, () => void createSheet());
    registry.register(COMMAND_ID.renameSheet, (arg) =>
      beginRename(arg ?? stateRef.current.activeSheet ?? ''),
    );
    registry.register(COMMAND_ID.deleteSheet, (arg) =>
      beginDelete(arg ?? stateRef.current.activeSheet ?? ''),
    );
    registry.register(COMMAND_ID.styleBold, () => runStyle('bold'));
    registry.register(COMMAND_ID.styleItalic, () => runStyle('italic'));
    registry.register(COMMAND_ID.styleUnderline, () => runStyle('underline'));
    registry.register(COMMAND_ID.styleStrike, () => runStyle('strike'));
    registry.register(COMMAND_ID.styleWrap, () => runStyle('wrap'));
    registry.register(COMMAND_ID.styleSize, (arg) => runStyle('size', arg ?? ''));
    registry.register(COMMAND_ID.styleColor, (arg) => runStyle('color', arg ?? ''));
    registry.register(COMMAND_ID.styleBg, (arg) => runStyle('bg', arg ?? ''));
    registry.register(COMMAND_ID.styleAlign, (arg) => runStyle('align', arg ?? ''));
    registry.register(COMMAND_ID.styleValign, (arg) => runStyle('valign', arg ?? ''));
    registry.register(COMMAND_ID.hideRows, () => runVisibility('hide-rows'));
    registry.register(COMMAND_ID.hideColumns, () => runVisibility('hide-columns'));
    registry.register(COMMAND_ID.showRows, () => runVisibility('show-rows'));
    registry.register(COMMAND_ID.showColumns, () => runVisibility('show-columns'));
    registry.register(COMMAND_ID.filter, openFilter);
    registry.register(COMMAND_ID.sortAscending, () => runSort('asc'));
    registry.register(COMMAND_ID.sortDescending, () => runSort('desc'));
    registry.register(COMMAND_ID.appendRows, (arg) => runAppendRows(arg));
    registry.register(COMMAND_ID.appendColumns, (arg) => runAppendColumns(arg));
    registry.register(COMMAND_ID.insertRowsAbove, (arg) => runRowOp('insert-above', arg));
    registry.register(COMMAND_ID.insertRowsBelow, (arg) => runRowOp('insert-below', arg));
    registry.register(COMMAND_ID.deleteRows, (arg) => runRowOp('delete', arg));
    registry.register(COMMAND_ID.insertColumnsLeft, (arg) => runColumnOp('insert-left', arg));
    registry.register(COMMAND_ID.insertColumnsRight, (arg) => runColumnOp('insert-right', arg));
    registry.register(COMMAND_ID.deleteColumns, (arg) => runColumnOp('delete', arg));
    registry.register(COMMAND_ID.freezePanes, () => runFreeze('freeze'));
    registry.register(COMMAND_ID.unfreezePanes, () => runFreeze('unfreeze'));
    // 应用级入口：快捷键与菜单项都只是命令的另一种按法。
    registry.register(COMMAND_ID.quickOpen, () => void openQuickOpen());
    registry.register(COMMAND_ID.goTo, openGoTo);
    registry.register(COMMAND_ID.workspaceSearch, () => void openWorkspaceSearch());
    registry.register(COMMAND_ID.settings, openSettings);
    registry.register(COMMAND_ID.shortcuts, openShortcuts);
  }, [
    registry,
    reportOutcome,
    runSaveNow,
    openReview,
    runHistory,
    runNewWorkbook,
    runStyle,
    beginImport,
    runExport,
    runVisibility,
    openFilter,
    runSort,
    runFreeze,
    runAppendRows,
    runAppendColumns,
    runRowOp,
    runColumnOp,
    createSheet,
    beginRename,
    beginDelete,
    openFind,
    openQuickOpen,
    openGoTo,
    openWorkspaceSearch,
    openSettings,
    openShortcuts,
  ]);

  // 挂载时拉一次 + 订阅推送：推送与拉取谁先到都不会把界面留空。
  useEffect(() => {
    let alive = true;
    const unsubscribeTabs = window.sheetdown.onTabsChanged((next) => {
      if (alive) applyTabs(next);
    });
    const unsubscribeSnapshot = window.sheetdown.onSnapshotChanged((payload) => {
      if (alive) applyTabSnapshot(payload.tabId, payload.snapshot);
    });
    // 最近列表随打开 / 新建 / 导入 / 移除而变：推送到达就更新空状态，不靠重新挂载。
    const unsubscribeRecent = window.sheetdown.onRecentChanged((items) => {
      if (alive) setRecentItems(items);
    });
    // 菜单触发的保存没有调用方接返回值，主进程把结论推过来。
    const unsubscribeNotice = window.sheetdown.onNotice((notice) => {
      if (alive) receiveStatus(notice);
    });
    // 菜单发起的导入：主进程已经把文件和父目录选好了，这里只负责弹改名字那一步。
    const unsubscribePlan = window.sheetdown.onImportPlan((request) => {
      if (!alive) return;
      setImportRequest(request);
      setImportName(request.name);
      setImportError(null);
    });
    // 菜单发起的保存撞上冲突：那条路径没有调用方接返回值，面板由推送打开。
    const unsubscribeConflict = window.sheetdown.onSaveConflict((conflict) => {
      if (!alive) return;
      openConflict(conflict, stateRef.current.snapshot?.sheets ?? []);
    });
    // 原生「视图」菜单里的命令：走渲染层同一份注册表（同一套 enabled / 事务路径）。
    const unsubscribeCommand = window.sheetdown.onCommand((id) => {
      if (
        !alive ||
        conflictRef.current !== null ||
        reviewRef.current !== null ||
        externalDiffRef.current !== null
      ) {
        return;
      }
      // 筛选面板开着时，原生菜单发来的命令也不跑（模态口径，与审阅面板一致）。
      if (filterRef.current !== null) return;
      // 定位浮层开着时同理：键盘与菜单命令都先归浮层。
      if (goToRef.current) return;
      // 公式栏聚焦时，原生菜单的快捷键（Ctrl+F / Ctrl+H 等）也不进网格命令：
      // 键盘归输入框自己，正在敲的草稿不能被一条查找 / 冻结命令打断。
      if (barInputRef.current !== null && document.activeElement === barInputRef.current) return;
      void registry.run(id);
    });
    // 先拿标签栏，再按活动标签取一次快照：推送与拉取谁先到都不会把界面留空。
    void window.sheetdown.getTabs().then(async (list) => {
      if (!alive) return;
      applyTabs(list);
      if (list.activeId === null) return;
      const active = list.activeId;
      const snapshot = await window.sheetdown.getSnapshot(active);
      if (alive && snapshot !== null) applyTabSnapshot(active, snapshot);
    });
    void window.sheetdown.listRecent().then((items) => {
      if (alive) setRecentItems(items);
    });
    return () => {
      alive = false;
      unsubscribeTabs();
      unsubscribeSnapshot();
      unsubscribeRecent();
      unsubscribeNotice();
      unsubscribePlan();
      unsubscribeConflict();
      unsubscribeCommand();
    };
  }, [applyTabs, applyTabSnapshot, openConflict, registry, receiveStatus]);

  useEffect(() => {
    // **捕获阶段**拦下我们的快捷键：网格引擎自己也有一批同名的键位（Ctrl+R 是"向右填充"、
    // Ctrl+S 在某些编辑器里是保存），落在冒泡阶段就已经被它先吃掉了。应用级命令优先，
    // 命中就 stopPropagation，让网格看不到这个按键。
    const onKeyDown = (event: KeyboardEvent): void => {
      // 缩放键不算"输入"：公式栏聚焦时也要接住——否则它会落到引擎自己的缩放快捷键上，
      // 引擎的比例被改掉、状态栏却还写着旧数字。`Ctrl+=` / `Ctrl+-` / `Ctrl+Alt+0` 都不是可输入字符。
      const zoomAction = zoomActionForShortcut(event);
      // 公式栏聚焦时，键盘归输入框自己：Enter / Esc 由它处理，Ctrl+Z / Ctrl+F 等不进网格命令
      // （否则在栏里按 Ctrl+Z 撤销的是网格上的上一笔，而不是输入框里的字）。
      if (
        barInputRef.current !== null &&
        event.target === barInputRef.current &&
        zoomAction === null
      ) {
        return;
      }
      // 快速打开浮层开着时，键盘归浮层（输入、↑↓、Enter）：这里只接 Esc，
      // 其它键让事件继续冒泡到浮层的处理器，应用级快捷键一个都不跑。
      if (quickOpenRef.current) {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopImmediatePropagation();
          closeQuickOpen();
        }
        return;
      }
      // 定位浮层开着时同理：键盘归输入框（Enter / Esc 由它处理），这里只兜 Esc 关闭。
      if (goToRef.current) {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopImmediatePropagation();
          closeGoTo();
        }
        return;
      }
      // 内容搜索面板开着时同理：键盘归面板，这里只接 Esc。
      if (searchOpenRef.current) {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopImmediatePropagation();
          closeWorkspaceSearch();
        }
        return;
      }
      // 设置页 / 快捷键一览是模态浮层：这里只接 Esc，其它键留给浮层自己的输入框与控件
      // （不吞键，也不让应用级快捷键在浮层背后偷偷跑）。
      if (settingsOpenRef.current) {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopImmediatePropagation();
          closeSettings();
        }
        return;
      }
      if (shortcutsOpenRef.current) {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopImmediatePropagation();
          closeShortcuts();
        }
        return;
      }
      // Esc 在拖拽中 = “这次不算”：宽度 / 高度回到起始值，不发事务。
      // 不进命令表：它还有“取消编辑”等引擎语义，这里只标一旗，不吞键。
      if (event.key === 'Escape') adapterRef.current?.cancelPendingResize();
      // 冲突面板是模态的：Esc 先收二次确认，再收起面板（分歧还在，下次保存会再弹）。
      const conflict = conflictRef.current;
      if (conflict !== null && event.key === 'Escape') {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (conflict.confirming) setConflictConfirm(null);
        else closeConflict();
        return;
      }
      // 审阅面板也是模态的：Esc 收起；开面板时其它快捷键一律不跑（与冲突面板同口径）。
      const review = reviewRef.current;
      if (review !== null) {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopImmediatePropagation();
          if (!review.busy) closeReview();
        }
        return;
      }
      // 外部改动差异面板同样是模态的：Esc 关闭（只关面板，不产生事务），其它快捷键不跑。
      if (externalDiffRef.current !== null) {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopImmediatePropagation();
          closeExternalDiff();
        }
        return;
      }
      // 筛选面板是模态的：Esc 收起；开着时其它快捷键一律不跑（它只是一份视图条件）。
      // 搜索框里的普通输入不受影响——这里只吞 Esc，其余键盘照常落到输入框。
      if (filterRef.current !== null) {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopImmediatePropagation();
          closeFilter();
        }
        return;
      }
      // 排序确认框同样是模态的：Esc = 取消排序（一个字节都不写）；其它快捷键一律不跑。
      if (sortRef.current !== null) {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopImmediatePropagation();
          cancelSort();
        }
        return;
      }
      // 查找 / 替换浮条开着时：Esc 关闭并把焦点还回网格；焦点不在浮条里时把可打印键、
      // Backspace 与 Enter 直接路由给查找（网格保持自己的焦点，不弹格内编辑器）。
      const find = findUiRef.current;
      if (find.open) {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopImmediatePropagation();
          closeFind();
          return;
        }
        const printable =
          !event.ctrlKey && !event.metaKey && !event.altKey && event.key.length === 1;
        const inBar =
          event.target instanceof Node && findBarRef.current?.contains(event.target) === true;
        if (!inBar && !event.ctrlKey && !event.metaKey && !event.altKey) {
          if (event.key === 'Enter') {
            event.preventDefault();
            event.stopImmediatePropagation();
            navigateFind(event.shiftKey ? 'previous' : 'next');
            return;
          }
          if (event.key === 'Backspace') {
            event.preventDefault();
            event.stopImmediatePropagation();
            if (!event.isComposing) {
              const trimmed = Array.from(findUiRef.current.query).slice(0, -1).join('');
              updateFindUi({ query: trimmed });
            }
            return;
          }
          if (printable && !event.isComposing) {
            event.preventDefault();
            event.stopImmediatePropagation();
            updateFindUi({ query: findUiRef.current.query + event.key });
            return;
          }
        }
      }
      // 撤销 / 重做：不论栈是否为空都先吞掉按键，绝不交给引擎自己的 undo 栈。
      const historyDirection: 'undo' | 'redo' | null = matchesAccelerator('CmdOrCtrl+Z', event)
        ? 'undo'
        : matchesAccelerator('CmdOrCtrl+Shift+Z', event) || matchesAccelerator('CmdOrCtrl+Y', event)
          ? 'redo'
          : null;
      if (historyDirection !== null) {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (conflictRef.current !== null) return;
        void runHistory(historyDirection);
        return;
      }
      // 视图缩放：`Ctrl/Cmd` + `=` / `+` 放大、`-` 缩小（`Alt` 写法同样可用）、`Alt+0` 回到 100%。
      // 先于命令表判断：`Ctrl+=` / `Ctrl+-` 引擎自己也绑着（同义，只是步进 20%），我们接过来把步进
      // 统一成 10%；`Ctrl+0`（不带 Alt）不是缩放，留给命令表里的「隐藏列」。
      // 面板开着时与其它快捷键同口径：吞掉键，但不动缩放。
      if (zoomAction !== null) {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (
          conflictRef.current !== null ||
          reviewRef.current !== null ||
          externalDiffRef.current !== null
        ) {
          return;
        }
        runZoom(zoomAction);
        return;
      }
      const id = registry.matchShortcut(event);
      if (id !== null) {
        event.preventDefault();
        event.stopImmediatePropagation();
        // 面板开着的时候，快捷键一律不跑：在冲突没有落定之前重存 / 重载只会把状态越绕越乱。
        if (
          conflictRef.current !== null ||
          reviewRef.current !== null ||
          externalDiffRef.current !== null
        ) {
          return;
        }
        void registry.run(id);
        return;
      }
      // 没登记但被 Univer 绑成样式键的组合（如 Ctrl+Shift+. / ,）：一律不给它。
      if (isUniverStyleShortcut(event)) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };
    window.addEventListener('keydown', onKeyDown, { capture: true });
    return () => window.removeEventListener('keydown', onKeyDown, { capture: true });
  }, [
    registry,
    runHistory,
    closeFind,
    navigateFind,
    updateFindUi,
    cancelSort,
    runZoom,
    closeQuickOpen,
    closeGoTo,
    closeWorkspaceSearch,
    closeSettings,
    closeShortcuts,
    closeConflict,
    closeReview,
    closeExternalDiff,
    closeFilter,
  ]);

  // Univer 只在"真的有事要画"的时候初始化：空状态不该先付一遍网格引擎的启动成本，
  // 也不该让它的骨架屏盖在欢迎面板上抢点击。
  const hasWorkbook = snapshot !== null;

  // 右键菜单挂在 **window 的捕获阶段**：网格引擎也会听 contextmenu（即便菜单被关了），
  // 落在冒泡阶段就可能已经被它挡下。命中网格区域才开菜单，别的地方不管。
  useEffect(() => {
    if (!hasWorkbook) return;
    const onContextMenu = (event: MouseEvent): void => {
      const container = containerRef.current;
      if (container === null) return;
      const target = event.target;
      if (!(target instanceof Node) || !container.contains(target)) return;
      openGridMenu(event);
    };
    window.addEventListener('contextmenu', onContextMenu, { capture: true });
    return () => window.removeEventListener('contextmenu', onContextMenu, { capture: true });
  }, [hasWorkbook, openGridMenu]);

  useEffect(() => {
    if (!hasWorkbook) return;
    const container = containerRef.current;
    if (container === null) return;
    const adapter = createGridAdapter(container);
    // 一次用户动作 → 一笔事务：事务由适配器折好，这里只负责交给主进程。
    adapter.onEdit(
      async (transaction) => reportApply(await applyTransaction(transaction)) !== null,
    );
    // 拖拽松手才交上来一次：折成一笔、钳到下限、无变化不发。
    adapter.onResize((request) => {
      void runResize(request);
    });
    adapter.onLineCommand((request) => handleLineCommand(request));
    adapter.onFreezeCommand((request) => runFreezeValues(request));
    adapter.onHistory((direction) => void runHistory(direction));
    adapter.onNotice((text) => pushStatus(STATUS_KINDS.gridNotice, 'warning', rawText(text)));
    // 重算收尾：只说“变了几个公式格”。它不落在盘上——保存时才写（值以 data.tsv 为准）。
    adapter.onRecalc((report) => {
      const parts: UiText[] = [];
      if (report.absorbed > 0) {
        parts.push(keyText('recalc.absorbed', { count: report.absorbed }));
      }
      if (report.timedOut) parts.push(keyText('recalc.timedOut'));
      parts.push(...report.warnings.map(rawText));
      if (parts.length > 0) {
        pushStatus(STATUS_KINDS.recalcChanged, 'warning', { kind: 'list', parts });
      }
    });
    // 公式栏：选区一变就重读（编辑中的草稿不受影响，见 `formula-bar.ts`）。
    adapter.onSelectionChange(setSelection);
    adapterRef.current = adapter;
    return () => {
      adapter.dispose();
      adapterRef.current = null;
    };
  }, [
    hasWorkbook,
    reportApply,
    applyTransaction,
    runResize,
    handleLineCommand,
    runFreezeValues,
    runHistory,
    pushStatus,
  ]);

  const draftOfActive = activeSheet === null ? 0 : (draftColumns[activeSheet] ?? 0);
  /** 当前标签的缩放百分比（缺省 100%）；切标签就是换一份自己的比例。 */
  const activeZoom = zoomPercentOfTab(zoomByTab, activeTabId);
  // 投影只吃 sheets / styles：诊断刷新（`check` / `checkSource` 变了）复用这两份引用，
  // 所以不会重算 toGrid、也不会对引擎 `project` 一次。5000 行的表上这是必须的。
  // 先取成局部变量，memo 的依赖就是它真正读的那两份引用，不是整个 snapshot 对象。
  const sheetList = snapshot?.sheets ?? null;
  const styleMap = snapshot?.styles ?? null;
  const workbookDir = snapshot?.dir ?? null;
  const gridSource = useMemo(
    () =>
      sheetList === null || styleMap === null
        ? null
        : { dir: workbookDir ?? '', sheets: sheetList, styles: styleMap },
    [sheetList, styleMap, workbookDir],
  );
  // 切标签时 tabsChanged 先于 snapshotChanged 到达：中间帧里 activeSheet 可能属于新标签、
  // 快照还是旧的（旧快照里未必有这张表）。缺表时给 null，不把渲染抛崩（见 gridForActiveSheet）。
  const grid = useMemo(
    () =>
      gridSource !== null
        ? gridForActiveSheet(gridSource, activeSheet, { columns: draftOfActive + 1 })
        : null,
    [gridSource, activeSheet, draftOfActive],
  );
  gridRef.current = grid;

  /**
   * 工具栏的状态反射：选区 + 层叠样式 → 每个按钮的按下 / 未按下 / 混合。
   *
   * 复用现成的 150ms 选区轮询（`adapter.onSelectionChange` 更新 `selection`），不新增轮询；
   * 样式变化时 `grid` 会随快照换引用，这份计算跟着重算。
   */
  const toolbarState = useMemo(
    () => toolbarStateOf(grid?.cellStyles ?? {}, selection),
    [grid, selection],
  );

  /** 当前这张表的筛选条件（每张表自己一份，切表不串）。 */
  const activeFilters =
    activeSheet === null ? NO_FILTERS : (sheetFilters[activeSheet] ?? NO_FILTERS);
  /**
   * 真正生效的条件：表头为空 / 不存在的列不能作为筛选依据（与 `header/empty-column` 同口径），
   * 这类条件被剔掉并在状态条里报出"被忽略的列数"，不静默按空值匹配。
   */
  const effectiveFilters = useMemo(
    () => (grid === null ? NO_FILTERS : normalizeFilters(grid, activeFilters)),
    [grid, activeFilters],
  );
  /**
   * 筛选只改**视图**：单独算一份"被筛掉的行"，叠到网格上交给适配器。
   *
   * `Grid.hiddenRows`（`style.css` 的手动隐藏）与它互不覆盖——适配器只在出可见性时取并集，
   * 所以清除筛选（这里回到全 false）只放回被筛掉的行，手动隐藏的行仍是隐藏的。
   * 表头行（第 0 行）恒为 false：它不参与匹配。
   */
  const filterHidden = useMemo(
    () => (grid === null ? null : filterHiddenRows(grid, effectiveFilters)),
    [grid, effectiveFilters],
  );
  const projectGrid = useMemo(
    () => (grid === null || filterHidden === null ? grid : withFilterHidden(grid, filterHidden)),
    [grid, filterHidden],
  );
  /**
   * 状态条上的「筛选：N 列 · 显示 M / 共 K 行（数据行，不含表头）」；
   * 没有筛选条件时为 `null`（不画那一行）。`ignored` 是被表头口径丢掉的条件数。
   */
  const filterBar = useMemo(() => {
    if (grid === null || filterHidden === null || activeFilters.length === 0) return null;
    return {
      ...filterSummary(grid, effectiveFilters, filterHidden),
      ignored: activeFilters.length - effectiveFilters.length,
    };
  }, [grid, activeFilters, effectiveFilters, filterHidden]);

  useEffect(() => {
    // 搜索跳转的 nonce 只用来强制这一轮再跑一次（目标 sheet 本来就是当前表时 activeSheet 不变）。
    void searchJumpNonce;
    const adapter = adapterRef.current;
    if (adapter === null || projectGrid === null) return;
    // 缩放**先**交给适配器，再投影：这一轮若重建工作簿，重建内部用的就是刚贴过去的比例；
    // 同形状的同步路径则当场把比例贴到现有画布上。缩放变了也走这个 effect（`activeZoom` 是依赖）。
    adapter.setZoom(zoomRatioOf(activeZoom));
    // 切标签之后要落的那一格：**先**交给适配器，再投影——重建 / 同步路径会在收尾时应用它。
    // 放在投影之后调用的话，这一轮投影已经用旧的待生效选区跑完了，得等下一次推送才落。
    const pending = pendingSelectionRef.current;
    if (
      pending !== null &&
      pending.tabId === activeTabIdRef.current &&
      projectGrid.sheet === activeSheet
    ) {
      pendingSelectionRef.current = null;
      adapter.selectRangeAfterRebuild(
        pending.row,
        pending.col,
        pending.rows ?? 1,
        pending.cols ?? 1,
      );
    }
    adapter.project(projectGrid);
    // 当前选中行被筛选藏起来时，选区落到第一个可见的**数据行**，不能悬空
    // （表头永远可见，但不拿它当落点）。只处理筛选藏起来的行：手动隐藏的既有行为不变。
    const current = adapter.selection();
    if (current === null) return;
    if (projectGrid.filterHiddenRows[current.row] !== true) return;
    const first = firstVisibleDataRow(projectGrid);
    if (first === null) return;
    adapter.selectCell(first, Math.min(current.col, Math.max(projectGrid.columnCount - 1, 0)));
  }, [projectGrid, activeSheet, activeZoom, searchJumpNonce]);

  // 查找防抖：输入停顿 120ms 后再重算命中，5000 行的表不会每敲一个字符就扫一遍。
  // Enter / Shift+Enter / 替换动作会同步重算一次（见 syncFind / replaceOne / replaceAll），不依赖这个定时器。
  useEffect(() => {
    if (!findUi.open) return;
    if (grid === null) return;
    const pendingQuery = findUi.query;
    const pendingCase = findUi.caseSensitive;
    const timer = setTimeout(() => {
      // 真正重算时从 ref 读最新值；引用闭包变量是为了在它们变化时重置防抖计时。
      void pendingQuery;
      void pendingCase;
      syncFind();
    }, 120);
    return () => clearTimeout(timer);
  }, [findUi.open, findUi.query, findUi.caseSensitive, grid, syncFind]);

  /**
   * 导入出来的标签：激活后取一次丢弃报告（主进程取完即删，不会跟着目录长期留着）。
   * 每个标签只问一次；不是导入出来的标签得到 null。
   */
  useEffect(() => {
    const tabId = activeTabId;
    if (tabId === null) {
      setImportReport(null);
      return;
    }
    if (importFetchedRef.current.has(tabId)) return;
    importFetchedRef.current.add(tabId);
    void window.sheetdown.getImportReport(tabId).then((report) => {
      if (activeTabIdRef.current === tabId) setImportReport(report);
    });
  }, [activeTabId]);

  // 没有 workbook / 没表时浮条不再显示：同步收起，避免键盘还被一条看不见的浮条截走。
  useEffect(() => {
    if (findUi.open && (snapshot === null || snapshot.sheets.length === 0)) closeFind();
  }, [snapshot, findUi.open, closeFind]);

  // 把选区左上格 / 当前表冻结值同步给主进程：原生「视图」菜单的 enabled 判据要用它。
  // 当前表的冻结值只读这张表自己的 meta（`snapshot` 里那张），换表自然换成另一张的值。
  useEffect(() => {
    const active = snapshot?.sheets.find((sheet) => sheet.dir === activeSheet);
    window.sheetdown.setViewState({
      tabId: activeTabId,
      sheet: activeSheet,
      selectionRow: selection?.row ?? null,
      selectionCol: selection?.col ?? null,
      freezeRows: active?.meta?.freezeRows ?? null,
      freezeCols: active?.meta?.freezeCols ?? null,
    });
  }, [snapshot, activeSheet, selection, activeTabId]);

  // 菜单开着的时候，点别处 / 按 Esc / 窗口变化都关掉它。
  useEffect(() => {
    if (gridMenu === null) return;
    const close = (): void => setGridMenu(null);
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      close();
      // Esc 关闭之后焦点还给网格：菜单本身从不拿焦点，这里兜住"从别处右键 / Tab 进了菜单"的情况。
      adapterRef.current?.focusGrid();
    };
    window.addEventListener('mousedown', close);
    window.addEventListener('resize', close);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('resize', close);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [gridMenu]);

  // 侧栏 sheet 菜单：同样的关闭方式（点别处 / Esc / 窗口变化）。
  useEffect(() => {
    if (sheetMenu === null) return;
    const close = (): void => setSheetMenu(null);
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') close();
    };
    window.addEventListener('mousedown', close);
    window.addEventListener('resize', close);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('resize', close);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [sheetMenu]);

  // 标签菜单：与 sheet 菜单同样在点别处 / Esc / 窗口变化时收起。
  useEffect(() => {
    if (tabMenu === null) return;
    const close = (): void => setTabMenu(null);
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') close();
    };
    window.addEventListener('mousedown', close);
    window.addEventListener('resize', close);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('resize', close);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [tabMenu]);

  // 行内重命名：输入框一出现就聚焦。用 effect 而不是 `autoFocus`——焦点是"用户刚点了重命名"
  // 的直接后果，不是页面加载时自己抢的。
  useEffect(() => {
    if (renaming !== null) renameInputRef.current?.focus();
  }, [renaming]);

  // 删除确认框：Esc = 取消（与右键菜单的关闭方式一致），焦点同样还给网格。
  useEffect(() => {
    if (deleting === null) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') closeDeleteConfirm();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [deleting, closeDeleteConfirm]);

  const sheets = snapshot?.sheets ?? [];
  const goToSheets: readonly GoToSheet[] = sheets.map((sheet) => ({
    dir: sheet.dir,
    title: sheetTitle(sheet),
  }));
  const menuActiveSheet = sheets.find((sheet) => sheet.dir === activeSheet);
  const gridMenuContext = {
    hasWorkbook: snapshot !== null,
    selection: gridMenu?.selection ?? null,
    freezeRows: menuActiveSheet?.meta?.freezeRows ?? null,
    freezeCols: menuActiveSheet?.meta?.freezeCols ?? null,
  };
  const issues = snapshot?.check.issues ?? [];
  const summary = snapshot?.check.summary ?? { errors: 0, warnings: 0 };
  /** `memory` = 面板按当前（未保存）编辑内容算的；保存成功 / 撤销回干净状态后变回 `disk`。 */
  const checkSource = snapshot?.checkSource ?? 'disk';
  const dirtyCount = snapshot?.dirty.length ?? 0;
  const hiddenLabels =
    grid === null
      ? []
      : labeled([
          ...hiddenSpans(grid.hiddenRows, 'rows'),
          ...hiddenSpans(grid.hiddenColumns, 'columns'),
        ]);

  // 公式栏：选中的那一格（只取矩形选区的左上格，整行 / 整列 / 整表不显示）。
  const activeCell = formulaBarCell(activeSheet, selection);
  const formulaSource =
    grid === null || activeCell === null
      ? null
      : (grid.formulas[`${activeCell.row}:${activeCell.col}`] ?? null);
  const cellText =
    grid === null || activeCell === null
      ? ''
      : (grid.rows[activeCell.row]?.[activeCell.col]?.[1] ?? '');
  const barDisplayText = formulaBarText(formulaSource, cellText);
  // 编辑中永远显示草稿：跟随选区的 150ms 轮询与快照推送不能盖掉用户正在敲的字。
  const barText = formulaBarInputText(bar, barDisplayText);
  const barEditing = bar.target !== null;
  // 点选期间网格选区会移到被点的格上；坐标仍显示**正在编辑**的那一格（Excel 同口径）。
  const barRefCell = barEditing ? bar.target : activeCell;
  // 点选：编辑中点网格 = 在光标处插入引用；点侧栏 = 切到那张表接着点（跨表引用）。
  // 这里只标记"这一下是点选"：失焦因此不放弃草稿；插入在 pointerup 之后做。
  useEffect(() => {
    const onPointerDown = (event: PointerEvent): void => {
      if (event.button !== 0 || barRef.current.target === null) return;
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (containerRef.current?.contains(target) === true) {
        const input = barInputRef.current;
        const draft = barRef.current.draft;
        barPickRef.current = {
          kind: 'grid',
          start: input?.selectionStart ?? draft.length,
          end: input?.selectionEnd ?? draft.length,
        };
        return;
      }
      if (target instanceof Element && target.closest('[data-testid="sheet-list"]') !== null) {
        barPickRef.current = { kind: 'sheet' };
      }
    };
    const onPointerUp = (): void => {
      const pick = barPickRef.current;
      if (pick === null) return;
      // 到下一个宏任务再清：blur 可能排在 pointerup 之后，窗口里都算"还在点选"。
      const clear = (): void => {
        if (barPickRef.current === pick) barPickRef.current = null;
      };
      if (pick.kind !== 'grid') {
        window.setTimeout(clear, 0);
        return;
      }
      // 让引擎的 pointerup / click 把选区落定之后再读（同一宏任务里可能还是拖动中的矩形）。
      window.setTimeout(() => {
        clear();
        const adapter = adapterRef.current;
        const state = barRef.current;
        if (adapter === null || state.target === null) return;
        const input = barInputRef.current;
        const reference = adapter.pickReference();
        if (reference === null) {
          // 没有可插入的选区（例如点到了表头）：草稿一个字不动，焦点与光标还给输入框。
          input?.focus();
          if (input !== null) input.setSelectionRange(pick.start, pick.end);
          return;
        }
        const inserted = insertReference(state.draft, pick.start, pick.end, reference);
        const next: FormulaBarState = { target: state.target, draft: inserted.text };
        barRef.current = next;
        setBar(next);
        // 下一个宏任务里 React 已经把这版草稿画进输入框：把焦点与光标放回去。
        window.setTimeout(() => {
          const focused = barInputRef.current;
          if (focused === null) return;
          focused.focus();
          focused.setSelectionRange(inserted.caret, inserted.caret);
        }, 0);
      }, 0);
    };
    window.addEventListener('pointerdown', onPointerDown, { capture: true });
    window.addEventListener('pointerup', onPointerUp, { capture: true });
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, { capture: true });
      window.removeEventListener('pointerup', onPointerUp, { capture: true });
    };
  }, []);

  const deletingSheet =
    deleting === null ? undefined : sheets.find((sheet) => sheet.dir === deleting);
  const deletingTitle = deletingSheet === undefined ? (deleting ?? '') : sheetTitle(deletingSheet);
  /** 崩溃草稿横幅：只有"草稿比磁盘新"时主进程才会把它放进快照。 */
  const draft = snapshot?.draft ?? null;
  const draftTime = draft === null ? '' : new Date(draft.savedAt).toLocaleString();
  const visibleStatus = statusCurrent ? latestStatus(statusHistory) : null;

  return (
    <div className="app">
      <aside className="sidebar" data-testid="sidebar">
        <div className="sidebar-head">
          <div className="workbook" data-testid="workbook-title">
            {snapshot?.title ?? 'Sheetdown'}
            {dirtyCount > 0 && <span className="dirty-dot"> •</span>}
          </div>
          {dirtyCount > 0 ? (
            <div className="dirty" data-testid="dirty-badge">
              {t('sidebar.dirty', { count: dirtyCount })}
            </div>
          ) : (
            <div className="hint">{t('status.saved')}</div>
          )}
          <div className="sidebar-actions">
            <button
              type="button"
              className="ghost-btn"
              data-testid="undo-button"
              title={t('history.undoTitle')}
              disabled={snapshot === null || snapshot.history.undo === 0}
              onClick={() => void registry.run(COMMAND_ID.undo)}
            >
              {t('cmd.undo')}
            </button>
            <button
              type="button"
              className="ghost-btn"
              data-testid="redo-button"
              title={t('history.redoTitle')}
              disabled={snapshot === null || snapshot.history.redo === 0}
              onClick={() => void registry.run(COMMAND_ID.redo)}
            >
              {t('cmd.redo')}
            </button>
            <button
              type="button"
              className="ghost-btn"
              data-testid="import-xlsx"
              title={t('action.importTitle')}
              onClick={() => void registry.run(COMMAND_ID.importXlsx)}
            >
              {t('cmd.importXlsx')}
            </button>
            <button
              type="button"
              className="ghost-btn"
              data-testid="export-xlsx"
              title={t('action.exportTitle')}
              disabled={snapshot === null}
              onClick={() => void registry.run(COMMAND_ID.exportXlsx)}
            >
              {t('cmd.exportXlsx')}
            </button>
          </div>
          <UpdatePanel />
        </div>
        <div className="sheets-head">
          <span className="sheets-title">{t('sidebar.sheets')}</span>
          <button
            type="button"
            className="ghost-btn"
            data-testid="sheet-new"
            title={t('action.sheetNewTitle')}
            disabled={snapshot === null || sheetBusy}
            onClick={() => void createSheet()}
          >
            {t('action.sheetNew')}
          </button>
        </div>
        <nav className="sheets" data-testid="sheet-list" aria-label={t('sidebar.sheetListAria')}>
          {sheets.map((sheet) =>
            renaming !== null && renaming.dir === sheet.dir ? (
              <div key={sheet.dir} className="sheet-rename" data-testid="sheet-rename">
                <input
                  ref={renameInputRef}
                  className="sheet-rename-input"
                  data-testid="sheet-rename-input"
                  aria-label={t('sheet.renameAria')}
                  value={renaming.value}
                  disabled={renaming.busy}
                  onChange={(event) =>
                    setRenaming({ ...renaming, value: event.target.value, error: null })
                  }
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      void submitRename();
                    }
                    if (event.key === 'Escape') {
                      event.preventDefault();
                      setRenaming(null);
                    }
                  }}
                />
                <div className="sheet-rename-actions">
                  <button
                    type="button"
                    className="ghost-btn"
                    data-testid="sheet-rename-confirm"
                    disabled={renaming.busy}
                    onClick={() => void submitRename()}
                  >
                    {t('common.confirm')}
                  </button>
                  <button
                    type="button"
                    className="ghost-btn"
                    data-testid="sheet-rename-cancel"
                    onClick={() => setRenaming(null)}
                  >
                    {t('common.cancel')}
                  </button>
                </div>
                {renaming.error !== null && (
                  <p className="sheet-rename-error" data-testid="sheet-rename-error" role="alert">
                    {textOf(renaming.error)}
                  </p>
                )}
                <p className="sheet-rename-hint">{t('sheet.renameHint')}</p>
              </div>
            ) : (
              <button
                key={sheet.dir}
                type="button"
                className={sheet.dir === activeSheet ? 'sheet sheet-active' : 'sheet'}
                data-sheet-dir={sheet.dir}
                data-testid={`sheet-${sheet.dir}`}
                aria-current={sheet.dir === activeSheet ? 'true' : undefined}
                onClick={() => void registry.run(COMMAND_ID.selectSheet, sheet.dir)}
                onContextMenu={(event) => openSheetMenu(event, sheet.dir)}
              >
                {sheetTitle(sheet)}
              </button>
            ),
          )}
        </nav>
        <WorkspaceTree />
      </aside>

      <main className="main">
        {tabs.length > 0 && (
          <div className="tabs" data-testid="tab-bar" role="tablist" aria-label={t('tab.barAria')}>
            {tabs.map((tab) => (
              <div
                key={tab.id}
                className={tab.id === activeTabId ? 'tab tab-active' : 'tab'}
                data-tab-dir={tab.dir}
                data-tab-id={tab.id}
                data-external={tab.externalChange ? 'true' : undefined}
              >
                <button
                  type="button"
                  className="tab-label"
                  data-testid={`tab-${tab.title}`}
                  title={t('tab.switchTitle', { title: tab.title })}
                  aria-current={tab.id === activeTabId ? 'page' : undefined}
                  onClick={() => void selectTab(tab.id)}
                  onContextMenu={(event) => openTabMenu(event, tab.id)}
                >
                  <span className="tab-title">{tab.title}</span>
                  {tab.externalChange && (
                    <span
                      className="tab-external"
                      data-testid={`tab-external-${tab.title}`}
                      title={t('external.tabMarkTitle')}
                    >
                      {' '}
                      !
                    </span>
                  )}
                  {tab.dirty && (
                    <span className="tab-dirty" data-testid={`tab-dirty-${tab.title}`}>
                      {' '}
                      •
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  className="tab-close"
                  data-testid={`tab-close-${tab.title}`}
                  title={t('tab.closeTitle', { title: tab.title })}
                  aria-label={t('tab.closeAria')}
                  onClick={() => void closeTab(tab.id)}
                >
                  ×
                </button>
              </div>
            ))}
          </div>
        )}
        {message !== null && (
          <div className="error" data-testid="error" role="alert">
            {textOf(message)}
          </div>
        )}
        {draft !== null && (
          <div className="draft-banner" data-testid="draft-banner" role="alert">
            <span className="draft-banner-text" data-testid="draft-banner-text">
              {draft.tooLarge
                ? t('draft.banner.tooLarge', { time: draftTime })
                : draft.diskChanged
                  ? t('draft.banner.diskChanged', { time: draftTime })
                  : t('draft.banner.available', { time: draftTime, count: draft.dirtyUnits })}
            </span>
            {!draft.tooLarge && !draft.diskChanged && (
              <>
                <button
                  type="button"
                  className="draft-btn"
                  data-testid="draft-restore"
                  onClick={() => void restoreDraftNow()}
                >
                  {t('draft.restore')}
                </button>
                <button
                  type="button"
                  className="draft-btn"
                  data-testid="draft-view"
                  onClick={() => void openDraftDiff()}
                >
                  {t('draft.viewDiff')}
                </button>
              </>
            )}
            <button
              type="button"
              className="draft-btn draft-btn-quiet"
              data-testid="draft-discard"
              onClick={() => void discardDraftNow()}
            >
              {t('draft.discard')}
            </button>
          </div>
        )}
        {snapshot?.externalChange === true && (
          <div className="external-banner" data-testid="external-banner" role="alert">
            <span className="external-banner-text" data-testid="external-banner-text">
              {dirtyCount > 0 ? t('external.bannerDirty') : t('external.bannerClean')}
            </span>
            <button
              type="button"
              className="external-btn"
              data-testid="external-view-diff"
              onClick={() => void openExternalDiff()}
            >
              {t('external.viewDiff')}
            </button>
            <button
              type="button"
              className="external-btn"
              data-testid="external-reload"
              onClick={() => void registry.run(COMMAND_ID.reload)}
            >
              {t('external.reload')}
            </button>
          </div>
        )}
        {snapshot !== null && sheets.length > 0 && (
          <StyleToolbar
            state={toolbarState}
            selectionKind={selection?.kind ?? null}
            frozen={registry.isEnabled(COMMAND_ID.unfreezePanes)}
            isEnabled={(id) => registry.isEnabled(id)}
            onRun={runToolbarCommand}
          />
        )}
        {filterBar !== null && (
          <div className="filter-bar" data-testid="filter-indicator">
            <span className="filter-bar-title">{t('filter.title')}</span>
            <span data-testid="filter-summary">
              {t('filter.summary', {
                columns: filterBar.columns,
                visible: filterBar.visible,
                total: filterBar.total,
              })}
            </span>
            {filterBar.ignored > 0 && (
              <span className="filter-ignored" data-testid="filter-ignored">
                {t('filter.ignored', { count: filterBar.ignored })}
              </span>
            )}
            <button
              type="button"
              className="filter-clear"
              data-testid="filter-clear"
              onMouseDown={(event) => event.preventDefault()}
              onClick={clearFilters}
            >
              {t('filter.clear')}
            </button>
          </div>
        )}
        {hiddenLabels.length > 0 && (
          <div className="hidden-bar" data-testid="hidden-indicator">
            <span className="hidden-bar-title">{t('hidden.title')}</span>
            {hiddenLabels.map((span) => (
              <button
                key={`${span.axis}-${span.from}`}
                type="button"
                className="hidden-chip"
                data-testid={`hidden-${span.axis}-${span.from}`}
                title={t('hidden.chipTitle')}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => void revealHidden(span)}
              >
                {span.label}
                {t('hidden.showSuffix')}
              </button>
            ))}
          </div>
        )}
        {snapshot !== null && sheets.length > 0 && (
          <div className="formula-bar" data-testid="formula-bar">
            <span className="formula-bar-ref" data-testid="formula-bar-ref">
              {barRefCell === null ? '' : a1Of(barRefCell.row, barRefCell.col)}
            </span>
            <input
              ref={barInputRef}
              className="formula-bar-input"
              data-testid="formula-bar-input"
              aria-label={t('formula.aria')}
              readOnly={activeCell === null && !barEditing}
              value={barText}
              title={formulaSource === null ? t('formula.valueTitle') : t('formula.sourceTitle')}
              onFocus={() => {
                if (barRef.current.target !== null || activeCell === null) return;
                const next = beginEdit(barRef.current, activeCell, barDisplayText);
                barRef.current = next;
                setBar(next);
              }}
              onChange={(event) => {
                const next = changeDraft(barRef.current, event.target.value);
                barRef.current = next;
                setBar(next);
              }}
              onKeyDown={(event) => {
                // 组合输入期间 Enter 是选词，不是提交（部分 IME 只在 keyCode 229 上给信号）。
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                if (event.key === 'Enter') {
                  event.preventDefault();
                  event.stopPropagation();
                  submitFormulaBar();
                  return;
                }
                if (event.key !== 'Escape') return;
                event.preventDefault();
                event.stopPropagation();
                if (barRef.current.target === null) return;
                barRef.current = cancelEdit();
                setBar(FORMULA_BAR_DISPLAY);
                // 跨表点选可能把引擎的活动表切走了：取消时一起切回来。
                adapterRef.current?.endSheetPick();
                adapterRef.current?.focusGrid();
              }}
              onBlur={() => {
                // 提交期间引擎的格内编辑器会短暂拿走焦点：那不是"离开公式栏"。
                if (barCommittingRef.current) return;
                // 点网格 / 点侧栏是**点选**，焦点一会儿就还回来，草稿不能丢。
                if (barPickRef.current !== null) return;
                const state = barRef.current;
                if (state.target === null) return;
                // 没改过（草稿 == 显示文本）：悄悄回到显示，不打扰用户。
                if (state.draft !== barDisplayText) {
                  discardFormulaBarDraft();
                  return;
                }
                barRef.current = FORMULA_BAR_DISPLAY;
                setBar(FORMULA_BAR_DISPLAY);
              }}
            />
            <span className="formula-bar-hint" data-testid="formula-bar-hint">
              {t('formula.escapeHint')}
            </span>
          </div>
        )}
        <div className="grid-wrap" data-testid="grid-wrap">
          <div className="grid" ref={containerRef} data-testid="grid" />
          {findUi.open && snapshot !== null && sheets.length > 0 && (
            <search
              ref={findBarRef}
              className="find-bar"
              data-testid="find-bar"
              aria-label={t('find.aria')}
            >
              <div className="find-row">
                <input
                  className="find-input"
                  data-testid="find-input"
                  aria-label={t('find.inputAria')}
                  placeholder={t('find.placeholder')}
                  value={findUi.query}
                  onChange={(event) => updateFindUi({ query: event.target.value })}
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing) return;
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      event.stopPropagation();
                      navigateFind(event.shiftKey ? 'previous' : 'next');
                    } else if (event.key === 'Escape') {
                      event.preventDefault();
                      event.stopPropagation();
                      closeFind();
                    }
                  }}
                />
                <span className="find-count" data-testid="find-count">
                  {`${findView.cursor >= 0 && findView.matches.length > 0 ? findView.cursor + 1 : 0}/${findView.matches.length}`}
                </span>
                <button
                  type="button"
                  className="style-btn"
                  data-testid="find-prev"
                  title={t('find.prev')}
                  aria-label={t('find.prev')}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => navigateFind('previous')}
                >
                  ↑
                </button>
                <button
                  type="button"
                  className="style-btn"
                  data-testid="find-next"
                  title={t('find.next')}
                  aria-label={t('find.next')}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => navigateFind('next')}
                >
                  ↓
                </button>
                <label className="find-case">
                  <input
                    type="checkbox"
                    data-testid="find-case"
                    checked={findUi.caseSensitive}
                    onMouseDown={(event) => event.preventDefault()}
                    onChange={(event) => updateFindUi({ caseSensitive: event.target.checked })}
                  />
                  <span>{t('find.case')}</span>
                </label>
                <button
                  type="button"
                  className="style-btn"
                  data-testid="find-close"
                  title={t('find.close')}
                  aria-label={t('find.close')}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={closeFind}
                >
                  ×
                </button>
              </div>
              {findUi.mode === 'replace' && (
                <div className="find-row">
                  <input
                    className="find-input"
                    data-testid="replace-input"
                    aria-label={t('find.replacePlaceholder')}
                    placeholder={t('find.replacePlaceholder')}
                    value={findUi.replacement}
                    onChange={(event) => updateFindUi({ replacement: event.target.value })}
                    onKeyDown={(event) => {
                      if (event.nativeEvent.isComposing) return;
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        event.stopPropagation();
                        void replaceOne();
                      } else if (event.key === 'Escape') {
                        event.preventDefault();
                        event.stopPropagation();
                        closeFind();
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="style-btn"
                    data-testid="replace-one"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => void replaceOne()}
                  >
                    {t('find.replaceOne')}
                  </button>
                  <button
                    type="button"
                    className="style-btn"
                    data-testid="replace-all"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => void replaceAll()}
                  >
                    {t('find.replaceAll')}
                  </button>
                </div>
              )}
            </search>
          )}
          {snapshot === null && (
            <div className="welcome" data-testid="welcome">
              <h1>Sheetdown</h1>
              <p>{t('welcome.empty')}</p>
              <button
                type="button"
                data-testid="welcome-new"
                onClick={() => void registry.run(COMMAND_ID.newWorkbook)}
              >
                {t('cmd.newWorkbook')}
              </button>
              <button
                type="button"
                data-testid="welcome-open"
                onClick={() => void registry.run(COMMAND_ID.open)}
              >
                {t('cmd.open')}
              </button>
              {recentItems.length > 0 && (
                <section className="recent" data-testid="recent-list" aria-label={t('recent.aria')}>
                  <p className="recent-title">{t('recent.title')}</p>
                  <ul className="recent-items">
                    {recentItems.map((item, index) => (
                      <li
                        key={item.path}
                        className={item.exists ? 'recent-row' : 'recent-row recent-row-missing'}
                      >
                        <button
                          type="button"
                          className="recent-open"
                          data-testid={`recent-item-${index}`}
                          title={
                            item.exists ? item.path : t('recent.missingTitle', { path: item.path })
                          }
                          onClick={() => void runRecent(item.path)}
                        >
                          <span className="recent-name">
                            {item.name}
                            {!item.exists && (
                              <span
                                className="recent-badge"
                                data-testid={`recent-missing-${index}`}
                              >
                                {t('recent.missingBadge')}
                              </span>
                            )}
                          </span>
                          <span className="recent-path">{item.path}</span>
                        </button>
                        <button
                          type="button"
                          className="recent-remove"
                          data-testid={`recent-remove-${index}`}
                          title={t('recent.removeTitle')}
                          onClick={() => void removeRecent(item.path)}
                        >
                          {t('recent.remove')}
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              <p className="hint">{t('welcome.shortcutHint')}</p>
            </div>
          )}
          {snapshot !== null && sheets.length === 0 && (
            <div className="welcome" data-testid="no-sheets">
              <h1>{snapshot.title}</h1>
              <p>{t('welcome.noSheets')}</p>
              <button
                type="button"
                data-testid="no-sheets-create"
                disabled={sheetBusy}
                onClick={() => void createSheet()}
              >
                {t('action.sheetNew')}
              </button>
              <p className="hint">{t('welcome.noSheetsHint')}</p>
            </div>
          )}
        </div>
        {historyOpen && (
          <div
            className="status-history"
            data-testid="status-history"
            role="dialog"
            aria-label={t('statusHistory.title')}
          >
            <header className="status-history-head">
              <span className="status-history-title">{t('statusHistory.title')}</span>
              <div className="status-history-actions">
                <button
                  type="button"
                  className="ghost-btn"
                  data-testid="status-history-copy-all"
                  disabled={statusHistory.length === 0}
                  onClick={() => copyStatusText(statusHistoryCopyText(statusHistory))}
                >
                  {t('statusHistory.copyAll')}
                </button>
                <button
                  type="button"
                  className="ghost-btn"
                  data-testid="status-history-clear"
                  disabled={statusHistory.length === 0}
                  onClick={clearStatusHistory}
                >
                  {t('statusHistory.clear')}
                </button>
                <button
                  type="button"
                  className="ghost-btn"
                  data-testid="status-history-close"
                  onClick={() => setHistoryOpen(false)}
                >
                  {t('statusHistory.close')}
                </button>
              </div>
            </header>
            {statusHistory.length === 0 ? (
              <p className="status-history-empty" data-testid="status-history-empty">
                {t('statusHistory.empty')}
              </p>
            ) : (
              <ul className="status-history-list">
                {statusHistory.map((entry) => (
                  <li
                    key={`${entry.message.kind}|${entry.message.at}|${entry.message.text}`}
                    className={`status-history-item ${statusToneClass(entry.message.tone)}`}
                    data-testid="status-history-item"
                    data-kind={entry.message.kind}
                    data-tone={entry.message.tone}
                    data-count={entry.count}
                  >
                    <time
                      className="status-history-time"
                      data-testid="status-history-time"
                      dateTime={entry.message.at}
                    >
                      {statusClock(entry.message.at)}
                    </time>
                    <span className="status-history-line">
                      <span className="status-history-text">{entry.message.text}</span>
                      {entry.count > 1 && (
                        <span className="status-history-count" data-testid="status-history-count">
                          {t('statusHistory.repeat', { count: entry.count })}
                        </span>
                      )}
                    </span>
                    <button
                      type="button"
                      className="ghost-btn status-history-copy"
                      data-testid="status-history-copy"
                      title={t('statusHistory.copyTitle')}
                      onClick={() => copyStatusText(statusCopyText(entry))}
                    >
                      {t('statusHistory.copy')}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
        <div className="statusbar" data-testid="statusbar" role="status">
          <button
            type="button"
            className={`statusbar-text statusbar-trigger${
              visibleStatus !== null ? ` ${statusToneClass(visibleStatus.message.tone)}` : ''
            }`}
            data-testid="status"
            data-tone={visibleStatus?.message.tone}
            title={t('statusHistory.openTitle')}
            aria-haspopup="dialog"
            aria-expanded={historyOpen}
            onClick={() => setHistoryOpen((open) => !open)}
          >
            {visibleStatus !== null
              ? `${visibleStatus.message.text}${
                  visibleStatus.count > 1
                    ? ` ${t('statusHistory.repeat', { count: visibleStatus.count })}`
                    : ''
                }`
              : dirtyCount > 0
                ? t('status.dirtyBar', { count: dirtyCount })
                : t('status.saved')}
          </button>
          {grid !== null && (
            <div
              className="zoom-control"
              data-testid="zoom-control"
              role="toolbar"
              aria-label={t('zoom.aria')}
            >
              <button
                type="button"
                className="zoom-btn"
                data-testid="zoom-out"
                title={t('zoom.outTitle', { shortcut: ZOOM_SHORTCUT_TEXT.out })}
                aria-label={t('zoom.out')}
                disabled={!canZoomOut(activeZoom)}
                // 不拿焦点：点完缩放还要接着用键盘在网格里走（与工具栏按钮同口径）。
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => runZoom('out')}
              >
                −
              </button>
              <button
                type="button"
                className="zoom-value"
                data-testid="zoom-value"
                title={t('zoom.resetTitle', { shortcut: ZOOM_SHORTCUT_TEXT.reset })}
                aria-label={t('zoom.reset')}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => runZoom('reset')}
              >
                {zoomLabel(activeZoom)}
              </button>
              <button
                type="button"
                className="zoom-btn"
                data-testid="zoom-in"
                title={t('zoom.inTitle', { shortcut: ZOOM_SHORTCUT_TEXT.in })}
                aria-label={t('zoom.in')}
                disabled={!canZoomIn(activeZoom)}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => runZoom('in')}
              >
                +
              </button>
            </div>
          )}
        </div>
        <section
          className="diagnostics"
          data-testid="diagnostics"
          aria-label={t('diagnostics.aria')}
        >
          <header>
            <span className="diag-title">
              {t('diagnostics.title')}
              {checkSource === 'memory' && (
                <span
                  className="diag-source"
                  data-testid="diagnostic-source"
                  data-source="memory"
                  title={t('diagnostics.unsavedHint')}
                >
                  {t('diagnostics.unsavedSource')}
                </span>
              )}
            </span>
            <span data-testid="diagnostic-summary">
              {t('diagnostics.summary', {
                errors: summary.errors,
                warnings: summary.warnings,
              })}
            </span>
          </header>
          {importReport !== null && (
            <div className="discard" data-testid="discard-summary">
              <span className="discard-line" data-testid="discard-line">
                {discardLine(importReport)}
              </span>
              <button
                type="button"
                className="ghost-btn"
                data-testid="discard-details"
                onClick={() => setShowDiscards((shown) => !shown)}
              >
                {showDiscards ? t('discard.hideDetails') : t('discard.showDetails')}
              </button>
            </div>
          )}
          {importReport !== null && showDiscards && (
            <ul className="discard-items" data-testid="discard-items">
              {importReport.discards.items.map((item) => (
                <li
                  key={`${item.sheet}|${item.feature}|${item.location}`}
                  data-feature={item.feature}
                >
                  <span className="message">
                    {item.sheet} · {discardFeatureLabel(item.feature)}
                  </span>
                  <span className="where">{item.location}</span>
                  <span>{item.detail}</span>
                </li>
              ))}
            </ul>
          )}
          <ul>
            {issues.map((issue) => {
              const target = diagnosticCellTarget(issue);
              const jumpable = target !== null;
              return (
                <li
                  key={`${issue.code}|${issue.file}|${issue.sheet ?? ''}|${issue.row ?? ''}|${issue.col ?? ''}|${issue.message}`}
                  data-code={issue.code}
                  data-level={issue.level}
                  data-jump-sheet={target?.sheet}
                  data-jump-row={target?.row}
                  data-jump-col={target?.col}
                  className={jumpable ? 'diagnostic-jumpable' : undefined}
                  role={jumpable ? 'button' : undefined}
                  tabIndex={jumpable ? 0 : undefined}
                  onClick={jumpable ? () => jumpToDiagnostic(issue) : undefined}
                  onKeyDown={
                    jumpable
                      ? (event) => {
                          if (event.key !== 'Enter' && event.key !== ' ') return;
                          event.preventDefault();
                          jumpToDiagnostic(issue);
                        }
                      : undefined
                  }
                >
                  <span className={`level level-${issue.level}`}>{issue.level}</span>
                  <code>{issue.code}</code>
                  <span className="where">
                    {[issue.file, issue.sheet, issue.row, issue.col]
                      .filter((part) => part !== undefined && part !== '')
                      .join(':')}
                  </span>
                  <span className="message">{issue.message}</span>
                </li>
              );
            })}
            {issues.length === 0 && <li data-testid="no-issues">{t('diagnostics.noIssues')}</li>}
          </ul>
        </section>
      </main>

      {gridMenu !== null && (
        <div
          className="grid-menu"
          data-testid="grid-context-menu"
          role="menu"
          aria-label={t('gridMenu.aria')}
          style={{
            left: gridMenu.x,
            top: gridMenu.y,
            // 菜单比剩下的视口高时自己滚动：右键点靠下也不会把底部的 sheet 操作挤出窗口。
            maxHeight: `calc(100vh - ${gridMenu.y + 8}px)`,
            maxWidth: `calc(100vw - ${gridMenu.x + 8}px)`,
          }}
          onContextMenu={(event) => event.preventDefault()}
        >
          {GRID_MENU_SECTIONS.map((section, index) => (
            <Fragment key={section.join('|')}>
              {index > 0 && <hr className="grid-menu-sep" />}
              {section.map((id) => {
                const meta = commandById(id);
                const enabled = gridMenuItemEnabled(id, gridMenuContext);
                const argument =
                  id === COMMAND_ID.renameSheet || id === COMMAND_ID.deleteSheet
                    ? (activeSheet ?? undefined)
                    : undefined;
                return (
                  <button
                    key={id}
                    type="button"
                    role="menuitem"
                    className="grid-menu-item"
                    data-testid={`menu-${id}`}
                    disabled={!enabled}
                    onMouseDown={(event) => {
                      // 菜单自己监听 window 的 mousedown 会先关掉它，所以动作就挂在 mousedown 上。
                      // preventDefault 也保证按钮不抢焦点（焦点留在网格上，菜单关掉就能接着用键盘）。
                      event.preventDefault();
                      setGridMenu(null);
                      void registry.run(id, argument);
                    }}
                  >
                    <span>{t(meta.titleKey)}</span>
                    {meta.shortcut !== null && (
                      <span className="grid-menu-key">
                        {meta.shortcut.replace('CmdOrCtrl', 'Ctrl')}
                      </span>
                    )}
                  </button>
                );
              })}
            </Fragment>
          ))}
          <p className="grid-menu-hint" data-testid="grid-menu-hint">
            {gridMenu.selection !== null &&
            (gridMenu.selection.kind === 'rows' || gridMenu.selection.kind === 'columns')
              ? t('gridMenu.hintSelected')
              : t('gridMenu.hintDefault')}
          </p>
        </div>
      )}

      {sheetMenu !== null && (
        <div
          className="grid-menu"
          data-testid="sheet-context-menu"
          role="menu"
          aria-label={t('sheetMenu.aria')}
          style={{ left: sheetMenu.x, top: sheetMenu.y }}
          onContextMenu={(event) => event.preventDefault()}
        >
          <button
            type="button"
            role="menuitem"
            className="grid-menu-item"
            data-testid="menu-sheet-rename"
            onMouseDown={(event) => {
              event.preventDefault();
              void registry.run(COMMAND_ID.renameSheet, sheetMenu.dir);
            }}
          >
            <span>{t('sheetMenu.rename')}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="grid-menu-item"
            data-testid="menu-sheet-delete"
            onMouseDown={(event) => {
              event.preventDefault();
              void registry.run(COMMAND_ID.deleteSheet, sheetMenu.dir);
            }}
          >
            <span>{t('sheetMenu.delete')}</span>
          </button>
          <p className="grid-menu-hint">{t('sheetMenu.hint')}</p>
        </div>
      )}

      {tabMenu !== null && (
        <div
          className="grid-menu"
          data-testid="tab-context-menu"
          role="menu"
          aria-label={t('tabMenu.aria')}
          style={{ left: tabMenu.x, top: tabMenu.y }}
          onContextMenu={(event) => event.preventDefault()}
        >
          <button
            type="button"
            role="menuitem"
            className="grid-menu-item"
            data-testid="tab-menu-close-others"
            onMouseDown={(event) => {
              event.preventDefault();
              void closeTabs(tabMenu.tabId, 'others');
            }}
          >
            <span>{t('tabMenu.closeOthers')}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="grid-menu-item"
            data-testid="tab-menu-close-right"
            onMouseDown={(event) => {
              event.preventDefault();
              void closeTabs(tabMenu.tabId, 'right');
            }}
          >
            <span>{t('tabMenu.closeRight')}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="grid-menu-item"
            data-testid="tab-menu-close-saved"
            onMouseDown={(event) => {
              event.preventDefault();
              void closeTabs(tabMenu.tabId, 'saved');
            }}
          >
            <span>{t('tabMenu.closeSaved')}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="grid-menu-item"
            data-testid="tab-menu-close-all"
            onMouseDown={(event) => {
              event.preventDefault();
              void closeTabs(tabMenu.tabId, 'all');
            }}
          >
            <span>{t('tabMenu.closeAll')}</span>
          </button>
          <p className="grid-menu-hint">{t('tabMenu.hint')}</p>
        </div>
      )}

      {pendingSort !== null && (
        <div
          className="modal"
          data-testid="sort-confirm"
          role="dialog"
          aria-modal="true"
          aria-label={t('sort.confirmTitle')}
        >
          <div className="modal-card">
            <h2>{t('sort.confirmTitle')}</h2>
            {pendingSort.report.count > 0 && (
              <p data-testid="sort-confirm-summary">
                {t('sort.confirmBody', { count: pendingSort.report.count })}
              </p>
            )}
            {pendingSort.report.examples.length > 0 && (
              <>
                <p className="hint">{t('sort.confirmExamples')}</p>
                <ul className="sort-confirm-examples" data-testid="sort-confirm-examples">
                  {pendingSort.report.examples.map((example) => (
                    <li key={example.where}>
                      <code>{example.where}</code> <span>{example.source}</span>{' '}
                      <small>{example.reference}</small>
                    </li>
                  ))}
                </ul>
              </>
            )}
            {pendingSort.report.unparsedCount > 0 && (
              <p className="hint" data-testid="sort-confirm-unparsed">
                {t('sort.confirmUnparsed', { count: pendingSort.report.unparsedCount })}
              </p>
            )}
            <p className="hint">{t('sort.confirmHint')}</p>
            <div className="modal-actions">
              <button type="button" data-testid="sort-confirm-cancel" onClick={cancelSort}>
                {t('sort.confirmCancel')}
              </button>
              <button
                type="button"
                data-testid="sort-confirm-proceed"
                onClick={() => void confirmSort()}
              >
                {t('sort.confirmProceed')}
              </button>
            </div>
          </div>
        </div>
      )}

      {deleting !== null && (
        <div
          className="modal"
          data-testid="sheet-delete-confirm"
          role="dialog"
          aria-modal="true"
          aria-label={t('sheetDelete.aria')}
        >
          <div className="modal-card">
            <h2>{t('sheetDelete.title', { title: deletingTitle })}</h2>
            <p>
              {t('sheetDelete.bodyBefore')}
              <code>.trash/</code>
              {t('sheetDelete.bodyAfter')}
            </p>
            <p className="hint">
              {t('sheetDelete.hintBefore')}
              <code>.trash/</code>
              {t('sheetDelete.hintAfter')}
            </p>
            <div className="modal-actions">
              <button type="button" data-testid="sheet-delete-cancel" onClick={closeDeleteConfirm}>
                {t('common.cancel')}
              </button>
              <button
                type="button"
                data-testid="sheet-delete-submit"
                disabled={sheetBusy}
                onClick={() => void submitDelete()}
              >
                {t('sheetDelete.submit')}
              </button>
            </div>
          </div>
        </div>
      )}

      {filterOpen && grid !== null && (
        <FilterDialog
          grid={grid}
          applied={effectiveFilters}
          onApply={applyFilters}
          onClear={clearFilters}
          onClose={closeFilter}
        />
      )}

      {reviewModel !== null && (
        <ReviewDialog
          model={reviewModel}
          busy={reviewBusy}
          mode={reviewMode}
          onSave={() => void saveFromReview()}
          onClose={closeReview}
        />
      )}

      {externalDiffModel !== null && (
        <ExternalDiffDialog model={externalDiffModel} onClose={closeExternalDiff} />
      )}

      {conflictPanel !== null && (
        <ConflictDialog
          panel={conflictPanel}
          choices={conflictChoices}
          confirming={conflictConfirm}
          busy={conflictBusy}
          error={conflictError === null ? null : textOf(conflictError)}
          onChoose={chooseConflictSide}
          onAll={chooseAllConflictSides}
          onConfirmMerge={() => void submitConflictMerge()}
          onAskConfirm={(kind) => {
            setConflictError(null);
            setConflictConfirm(kind);
          }}
          onCancelConfirm={() => setConflictConfirm(null)}
          onResolveReload={() => void submitConflictReload()}
          onResolveKeepMine={() => void submitConflictKeepMine()}
          onDismiss={closeConflict}
        />
      )}

      {importRequest !== null && (
        <div
          className="modal"
          data-testid="import-prompt"
          role="dialog"
          aria-modal="true"
          aria-label={t('importModal.aria')}
        >
          <div className="modal-card">
            <h2>{t('importModal.title')}</h2>
            <p className="modal-source" data-testid="import-source">
              {importRequest.sourceFile}
            </p>
            <label className="modal-field">
              <span>{t('importModal.nameLabel')}</span>
              <input
                data-testid="import-name"
                aria-label={t('importModal.nameLabel')}
                value={importName}
                onChange={(event) => setImportName(event.target.value)}
              />
            </label>
            <p className="hint">
              {t('importModal.hint', {
                path: `${importRequest.parentDir} / ${importName === '' ? t('common.ellipsis') : importName}`,
              })}
            </p>
            {importError !== null && (
              <p className="modal-error" data-testid="import-error" role="alert">
                {textOf(importError)}
              </p>
            )}
            <div className="modal-actions">
              <button type="button" data-testid="import-cancel" onClick={cancelImport}>
                {t('common.cancel')}
              </button>
              <button type="button" data-testid="import-submit" onClick={() => void submitImport()}>
                {t('importModal.submit')}
              </button>
            </div>
          </div>
        </div>
      )}

      {importUpdate !== null && (
        <div
          className="modal"
          data-testid="import-update-preview"
          role="dialog"
          aria-modal="true"
          aria-label={t('updatePreview.aria')}
        >
          <div className="modal-card modal-card-wide">
            <h2>{t('updatePreview.title')}</h2>
            <p className="modal-source" data-testid="update-preview-source">
              {t('updatePreview.source', { file: importUpdate.sourceFile })}
            </p>
            <p className="modal-source" data-testid="update-preview-target">
              {t('updatePreview.target', { dir: importUpdate.targetDir })}
            </p>
            <p data-testid="update-preview-summary">
              {t('updatePreview.summary', {
                added: importUpdate.diff.added,
                removed: importUpdate.diff.removed,
                updated: importUpdate.diff.updated,
                unchanged: importUpdate.diff.unchanged,
              })}
            </p>
            <ul className="update-preview-sheets" data-testid="update-preview-sheets">
              {importUpdate.diff.sheets.map((sheet) => (
                <li key={sheet.name} data-update-status={sheet.status}>
                  {textOf(updateSheetText(sheet))}
                </li>
              ))}
            </ul>
            <p data-testid="update-preview-totals">
              {t('updatePreview.totals', {
                cells: importUpdate.diff.cellsChanged,
                formulasAdded: importUpdate.diff.formulasAdded,
                formulasChanged: importUpdate.diff.formulasChanged,
                formulasRemoved: importUpdate.diff.formulasRemoved,
                styles: importUpdate.diff.styleRulesKept,
              })}
            </p>
            <p data-testid="update-preview-meta">
              {t('updatePreview.metaKept', {
                names: importUpdate.diff.displayNamesKept,
                orders: importUpdate.diff.ordersKept,
                keys: importUpdate.diff.unknownKeysKept,
                freeze: importUpdate.diff.freezeKept,
              })}
            </p>
            {importUpdate.diff.indexUnknownKeysKept > 0 && (
              <p data-testid="update-preview-index">
                {t('updatePreview.indexKeys', { count: importUpdate.diff.indexUnknownKeysKept })}
              </p>
            )}
            {importUpdate.diff.freezeReplaced > 0 && (
              <p data-testid="update-preview-freeze-replaced">
                {t('updatePreview.freezeReplaced', { count: importUpdate.diff.freezeReplaced })}
              </p>
            )}
            {importUpdate.diff.staleSheets.length > 0 && (
              <p className="hint" data-testid="update-preview-stale">
                {t('updatePreview.stale', {
                  list: importUpdate.diff.staleSheets.join(t('common.listSep')),
                })}
              </p>
            )}
            {importUpdate.discards.total > 0 && (
              <p className="hint" data-testid="update-preview-discards">
                {t('updatePreview.discards', {
                  count: importUpdate.discards.total,
                  features: importUpdate.discards.features
                    .map((entry) => t(DISCARD_FEATURE_KEYS[entry.feature]))
                    .join(t('common.listSep')),
                })}
              </p>
            )}
            <p className="hint" data-testid="update-preview-backup">
              {t('updatePreview.backup')}
            </p>
            {importUpdateError !== null && (
              <p className="modal-error" data-testid="import-update-error" role="alert">
                {textOf(importUpdateError)}
              </p>
            )}
            <div className="modal-actions">
              <button
                type="button"
                data-testid="update-preview-cancel"
                onClick={cancelImportUpdate}
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                data-testid="update-preview-submit"
                onClick={() => void submitImportUpdate()}
              >
                {t('updatePreview.confirm')}
              </button>
            </div>
          </div>
        </div>
      )}

      {quickOpen && <QuickOpen onClose={closeQuickOpen} />}
      {goToOpen && <GoTo sheets={goToSheets} onJump={applyGoTo} onClose={closeGoTo} />}
      {searchOpen && <WorkspaceSearch onClose={closeWorkspaceSearch} onOpenHit={openSearchHit} />}
      {settingsOpen && (
        <SettingsDialog onClose={closeSettings} onOpenShortcuts={openShortcutsFromSettings} />
      )}
      {shortcutsOpen && <ShortcutsDialog onClose={closeShortcuts} />}
      {dropOverlay && (
        <div className="drop-overlay" data-testid="drop-overlay" aria-hidden="true">
          <span className="drop-overlay-label">{t('drop.overlay')}</span>
        </div>
      )}
    </div>
  );
}
