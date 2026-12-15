import {
  colName,
  MAX_FONT_SIZE_PT,
  type MergeSide,
  MIN_FONT_SIZE_PT,
  type SheetSnapshot,
  type Transaction,
} from '@sheetdown/model';
import { type JSX, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  COMMAND_ID,
  type CommandContext,
  type CommandId,
  commandById,
} from '../../desktop/src/shared/commands';
import type {
  ApplyOutcome,
  ImportRequest,
  ImportSummary,
  OpenOutcome,
  SaveConflict,
  SaveOutcome,
  WorkbookSnapshot,
} from '../../desktop/src/shared/ipc';
import { type ConflictConfirmation, ConflictDialog } from './ConflictDialog';
import { CommandRegistry } from './commands';
import {
  allSidesOf,
  type ConflictChoices,
  type ConflictPanel,
  chooseSide,
  completeOf,
  conflictPanelOf,
  mergeChoicesOf,
} from './conflict-panel';
import { appendCount, appendedColumns, appendRowsTransaction } from './grid-extent';
import { a1Of, recalculatedDirtyCells } from './grid-formula';
import { type Grid, sheetTitle, toGrid } from './grid-projection';
import { type ResizeRequest, resizeTransactionForCommand } from './grid-resize';
import { type SelectionKind, type StyleCommand, styleTransactionForCommand } from './grid-style';
import {
  type HiddenSpan,
  hiddenSpans,
  type VisibilityCommand,
  visibilityTransactionForCommand,
} from './grid-visibility';
import { UpdatePanel } from './UpdatePanel';
import { createGridAdapter, type GridAdapter, type SheetdownSelection } from './univer/adapter';

/** 失败结论的人读形态：有 code 就把 code 摆前面，让人能搜。 */
function codeText(code: string | null, message: string): string {
  return code === null ? message : `${code}：${message}`;
}

/** 丢弃报告的一行摘要：条数 / 处数 / 每种特性各多少处。完整列表留给“查看详情”。 */
function discardLine(report: ImportSummary): string {
  const { total, features, items } = report.discards;
  if (items.length === 0) return `已导入 ${report.sheets.length} 张表，没有丢弃任何东西。`;
  const parts = features.map((entry) => `${entry.feature} ${entry.count} 处`);
  return `导入丢弃 ${items.length} 条（合计 ${total} 处）：${parts.join('、')}`;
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
      return { ...span, label: span.count === 1 ? `列 ${from}` : `列 ${from}:${to}` };
    }
    const from = span.from + 1;
    const to = span.from + span.count;
    return { ...span, label: span.count === 1 ? `行 ${from}` : `行 ${from}–${to}` };
  });
}

/** 右键菜单里的四项：两个轴 × 隐藏 / 取消隐藏。 */
const VISIBILITY_ITEMS: readonly { command: VisibilityCommand; id: CommandId }[] = [
  { command: 'hide-rows', id: COMMAND_ID.hideRows },
  { command: 'show-rows', id: COMMAND_ID.showRows },
  { command: 'hide-columns', id: COMMAND_ID.hideColumns },
  { command: 'show-columns', id: COMMAND_ID.showColumns },
];

/** 右键菜单最上面两项：末尾加行 / 加列（不要求选区，所以永远可用）。 */
const EXTENT_ITEMS: readonly CommandId[] = [COMMAND_ID.appendRows, COMMAND_ID.appendColumns];

/**
 * 一个 workbook 的视图：左边 sheet 列表、中间网格、底下诊断与状态栏。
 *
 * 渲染层不认识格式：进来的是快照（纯 JSON），抓到的改动交给 `fromGrid` 折成一笔事务、
 * 再由主进程的 Document 校验与落账。这里**没有写文件的路径**——`save()` 是主进程的事。
 */
export function App(): JSX.Element {
  const [snapshot, setSnapshot] = useState<WorkbookSnapshot | null>(null);
  const [activeSheet, setActiveSheet] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  /** 待确认的导入计划（已选好文件与父目录，就差一个目录名） */
  const [importRequest, setImportRequest] = useState<ImportRequest | null>(null);
  const [importName, setImportName] = useState('');
  const [importError, setImportError] = useState<string | null>(null);
  /** 这个窗口是不是导入出来的：是就多一份丢弃报告（完整列表默认收起） */
  const [importReport, setImportReport] = useState<ImportSummary | null>(null);
  const [showDiscards, setShowDiscards] = useState(false);
  /** 网格上的右键菜单（我们自己的，Univer 的 contextMenu 关掉了）：坐标 + 打开时的选区类别 */
  const [gridMenu, setGridMenu] = useState<{
    readonly x: number;
    readonly y: number;
    readonly kind: SelectionKind | null;
  } | null>(null);
  /** 当前选区（公式栏要跟着它走）：只用来显示，不参与任何判定 */
  const [selection, setSelection] = useState<SheetdownSelection | null>(null);
  /**
   * 每张表"加列"拓出来的列数（key = sheet 目录名）。
   *
   * 这是一份**视图状态**，不是数据：空列在 `data.tsv` 里无法表达（列数 = 全表最大列数，
   * 行末空单元格写出时一律省略）。加列只是把可编辑范围往右拓，等真的写进内容才落盘。
   * 所以它不进快照、不进 dirty，重开窗口就回到默认的一格草稿列。
   */
  const [draftColumns, setDraftColumns] = useState<Record<string, number>>({});
  /** 冲突面板：`null` = 没打开。面板的条目由 `conflict-panel.ts` 投影，选边状态留在这里。 */
  const [conflictPanel, setConflictPanel] = useState<ConflictPanel | null>(null);
  const [conflictChoices, setConflictChoices] = useState<ConflictChoices>({});
  const [conflictConfirm, setConflictConfirm] = useState<ConflictConfirmation | null>(null);
  const [conflictError, setConflictError] = useState<string | null>(null);
  const [conflictBusy, setConflictBusy] = useState(false);
  const workbookDirRef = useRef<string | null>(null);

  // 命令的 `enabled` 与快捷键匹配要读"现在"的状态，所以状态同时留在 ref 里。
  const stateRef = useRef<{ snapshot: WorkbookSnapshot | null; activeSheet: string | null }>({
    snapshot: null,
    activeSheet: null,
  });
  stateRef.current = { snapshot, activeSheet };

  const containerRef = useRef<HTMLDivElement | null>(null);
  const adapterRef = useRef<GridAdapter | null>(null);
  /** 当前投影的网格（隐藏 / 取消隐藏要读它里面的 `hiddenRows` / `hiddenColumns`） */
  const gridRef = useRef<Grid | null>(null);
  const sizeInputRef = useRef<HTMLInputElement | null>(null);
  const colorInputRef = useRef<HTMLInputElement | null>(null);
  const bgInputRef = useRef<HTMLInputElement | null>(null);
  /** 键盘事件要读“面板开没开、是不是在二次确认”，而快捷键只在挂载时绑一次，所以留一份 ref。 */
  const conflictRef = useRef<{ readonly confirming: boolean } | null>(null);
  conflictRef.current = conflictPanel === null ? null : { confirming: conflictConfirm !== null };

  const applySnapshot = useCallback((next: WorkbookSnapshot | null) => {
    // 换了一个 workbook：加列拓出来的宽度不再属于新文档（D 列存不存在是每张表自己的事）。
    if ((next?.dir ?? null) !== workbookDirRef.current) {
      workbookDirRef.current = next?.dir ?? null;
      setDraftColumns({});
    }
    setSnapshot(next);
    setActiveSheet((current) => {
      if (next === null) return null;
      if (current !== null && next.sheets.some((sheet) => sheet.dir === current)) return current;
      return next.sheets[0]?.dir ?? null;
    });
  }, []);

  const context = useCallback((): CommandContext => {
    const current = stateRef.current;
    const sheets = current.snapshot?.sheets ?? [];
    return {
      hasWorkbook: current.snapshot !== null,
      sheetCount: sheets.length,
      sheetIndex: sheets.findIndex((sheet) => sheet.dir === current.activeSheet),
      dirty: (current.snapshot?.dirty.length ?? 0) > 0,
    };
  }, []);

  const registry = useMemo(() => new CommandRegistry(context), [context]);

  const saveStatus = useCallback((outcome: SaveOutcome): string => {
    if (outcome.status === 'ok') {
      const files = outcome.summary.written;
      const parts = [files.length === 0 ? '没有需要写的变化' : `已保存 ${files.join('、')}`];
      const absorbed = outcome.summary.absorbed.length;
      if (absorbed > 0) parts.push(`已吸收外部改动 ${absorbed} 处`);
      for (const issue of outcome.summary.issues) {
        if (issue.level === 'warn') parts.push(issue.message);
      }
      return parts.join('；');
    }
    return outcome.code === null ? outcome.message : `${outcome.code}：${outcome.message}`;
  }, []);

  const reportOutcome = useCallback(
    (outcome: OpenOutcome) => {
      if (outcome.status === 'ok') {
        applySnapshot(outcome.snapshot);
        setMessage(null);
        setStatus(null);
        return;
      }
      if (outcome.status === 'canceled') {
        if (outcome.reason === 'dirty') setStatus('重新加载已取消：还有未保存的改动。');
        return;
      }
      setMessage(outcome.message);
    },
    [applySnapshot],
  );

  const reportApply = useCallback(
    (outcome: ApplyOutcome): boolean => {
      if (outcome.status === 'ok') {
        applySnapshot(outcome.snapshot);
        setStatus(null);
        return true;
      }
      if (outcome.status === 'rejected') {
        const first = outcome.problems[0];
        setStatus(`这笔改动没通过校验：${first?.message ?? '未知原因'}`);
        return false;
      }
      setStatus(outcome.message);
      return false;
    },
    [applySnapshot],
  );

  /** 开面板：条目从单元三元投影出来，选边状态一律清空（**没有默认边**）。 */
  const openConflict = useCallback((conflict: SaveConflict, sheets: readonly SheetSnapshot[]) => {
    const panel = conflictPanelOf({ units: conflict.units, sheets });
    setConflictConfirm(null);
    setConflictError(null);
    setConflictBusy(false);
    setConflictChoices({});
    if (panel.items.length === 0) {
      setConflictPanel(null);
      setStatus('文件在保存前又被改过，但拿不到逐个单元的对比：重新加载或再存一次。');
      return;
    }
    setConflictPanel(panel);
  }, []);

  const closeConflict = useCallback(() => {
    setConflictPanel(null);
    setConflictChoices({});
    setConflictConfirm(null);
    setConflictError(null);
    setConflictBusy(false);
  }, []);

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
    if (panel === null || conflictBusy) return;
    if (!completeOf(panel, conflictChoices)) return;
    setConflictBusy(true);
    setConflictError(null);
    const outcome = await window.sheetdown.resolveMerge(mergeChoicesOf(panel, conflictChoices));
    if (outcome.snapshot !== null) applySnapshot(outcome.snapshot);
    if (outcome.status === 'ok') {
      setConflictBusy(false);
      closeConflict();
      const written = outcome.summary.written.length;
      const absorbed =
        outcome.merged.absorbed > 0 ? `，吸收外部改动 ${outcome.merged.absorbed} 处` : '';
      setStatus(
        `已按选择处理 ${outcome.merged.conflicts} 处冲突并保存` +
          (written === 0 ? '（没有需要写的变化）' : `（写入 ${written} 个文件）`) +
          absorbed,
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
  }, [conflictPanel, conflictChoices, conflictBusy, applySnapshot, closeConflict, openConflict]);

  /** 冲突面板的“重新加载（丢弃本地）”：走 Document 的 `resolveReload()`（不是重新打开）。 */
  const submitConflictReload = useCallback(async (): Promise<void> => {
    if (conflictBusy) return;
    setConflictBusy(true);
    setConflictError(null);
    const outcome = await window.sheetdown.resolveReload();
    setConflictBusy(false);
    if (outcome.status === 'ok') {
      applySnapshot(outcome.snapshot);
      closeConflict();
      setStatus('已重新加载：本地改动丢弃了，磁盘上的文件没有动过。');
      return;
    }
    setConflictError(codeText(outcome.code, outcome.message));
  }, [conflictBusy, applySnapshot, closeConflict]);

  /** 冲突面板的“保留本地（覆盖磁盘）”：同一条保存路径，只跳过冲突闸门。 */
  const submitConflictKeepMine = useCallback(async (): Promise<void> => {
    if (conflictBusy) return;
    setConflictBusy(true);
    setConflictError(null);
    const outcome = await window.sheetdown.resolveKeepMine();
    if (outcome.snapshot !== null) applySnapshot(outcome.snapshot);
    if (outcome.status === 'ok') {
      setConflictBusy(false);
      closeConflict();
      const files = outcome.summary.written.join('、');
      setStatus(`已用本地覆盖磁盘：${files === '' ? '没有需要写的文件' : files}`);
      return;
    }
    if (outcome.status === 'conflict') {
      setConflictBusy(false);
      openConflict(outcome.conflict, outcome.snapshot.sheets);
      return;
    }
    setConflictBusy(false);
    setConflictError(codeText(outcome.code, outcome.message));
  }, [conflictBusy, applySnapshot, closeConflict, openConflict]);

  const beginImport = useCallback(async (): Promise<void> => {
    const outcome = await window.sheetdown.importXlsx();
    if (outcome.status === 'ok') {
      setImportRequest(outcome.request);
      setImportName(outcome.request.name);
      setImportError(null);
      return;
    }
    if (outcome.status === 'error') setStatus(codeText(outcome.code, outcome.message));
  }, []);

  const cancelImport = useCallback((): void => {
    setImportRequest(null);
    setImportError(null);
  }, []);

  /**
   * 所有“交给主进程的事务”都走这一处：计数器只有一个，e2e 用它断言“一次拖拽 = 一笔”。
   * 事务的**内容**按端分开构造（值 / 样式 / 隐藏 / 宽高），这里的职责只是发出去与记账。
   */
  const applyTransaction = useCallback(async (transaction: Transaction): Promise<ApplyOutcome> => {
    adapterRef.current?.noteApply();
    return window.sheetdown.apply(transaction);
  }, []);

  /** 目录名由用户确认后才写盘；目标是新窗口，所以这里只报结果、不换当前快照。 */
  const submitImport = useCallback(async (): Promise<void> => {
    if (importRequest === null) return;
    const outcome = await window.sheetdown.importConfirm({ ...importRequest, name: importName });
    if (outcome.status === 'ok') {
      setImportRequest(null);
      setImportError(null);
      setStatus(`已导入到 ${outcome.summary.dir}（在新窗口打开）`);
      return;
    }
    // 目标非空 / 名字不合法：留在提示框里让用户改名字，不静默覆盖、不关窗。
    setImportError(codeText(outcome.code, outcome.message));
  }, [importRequest, importName]);

  const runExport = useCallback(async (): Promise<void> => {
    const outcome = await window.sheetdown.exportXlsx();
    if (outcome.status === 'ok') {
      setStatus(`已导出 ${outcome.sheets.length} 个 sheet 到 ${outcome.path}`);
      return;
    }
    if (outcome.status === 'canceled') {
      if (outcome.reason === 'dirty') setStatus('导出已取消：还没保存的改动没有落盘，不导出。');
      else if (outcome.reason === 'target-exists') {
        setStatus('导出已取消：目标文件已存在，没有覆盖。');
      } else setStatus('导出已取消。');
      return;
    }
    setStatus(codeText(outcome.code, outcome.message));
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
        setStatus(result.message);
        return;
      }
      const outcome = await applyTransaction(result.transaction);
      if (reportApply(outcome)) setStatus(`已更新 ${result.selector} 的样式`);
    },
    [applyTransaction, reportApply],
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
        setStatus(result.message);
        return;
      }
      const outcome = await applyTransaction(result.transaction);
      if (reportApply(outcome)) setStatus(result.message);
    },
    [applyTransaction, reportApply],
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
        setStatus(result.message);
        return;
      }
      const outcome = await applyTransaction(result.transaction);
      if (reportApply(outcome)) setStatus(result.message);
    },
    [applyTransaction, reportApply],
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
        setStatus('选不中这个范围，没能取消隐藏。');
        return;
      }
      await runVisibility(span.axis === 'columns' ? 'show-columns' : 'show-rows');
    },
    [runVisibility],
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
        setStatus('加几行要写一个 ≥ 1 的整数。');
        return;
      }
      const firstNewRow =
        stateRef.current.snapshot?.sheets.find((it) => it.dir === sheet)?.extent?.rows ?? 0;
      const outcome = await applyTransaction(appendRowsTransaction(sheet, count));
      if (reportApply(outcome)) {
        // 加行之后把光标送到第一行新增行上：接下来直接敲字就是录新数据，
        // 不用用户自己再在网格里找回那一行（形状变了会整份重建，选区会回 A1）。
        adapterRef.current?.selectCell(firstNewRow, 0);
        setStatus(`已在末尾加 ${count} 行（空行本身也会存盘：它就是 data.tsv 里的一行）`);
      }
    },
    [applyTransaction, reportApply],
  );

  /**
   * 末尾加列：只把可编辑范围往右拓（空列写不进 `data.tsv`，见 `grid-extent.ts`）。
   *
   * 说人话很重要：这一下**不产生未保存改动**。说成"已加两列"而不解释，用户会以为存盘之后还在。
   */
  const runAppendColumns = useCallback((argument?: string): void => {
    const sheet = stateRef.current.activeSheet;
    if (sheet === null) return;
    const count = appendCount(argument);
    if (count === null) {
      setStatus('加几列要写一个 ≥ 1 的整数。');
      return;
    }
    setDraftColumns((current) => ({
      ...current,
      [sheet]: appendedColumns(current[sheet] ?? 0, count),
    }));
    setStatus(
      `已在末尾加 ${count} 列（空列写不进 data.tsv：往新增的那几列里填内容，那几列才会随内容一起保存）`,
    );
  }, []);

  /** 右键菜单：Univer 的 contextMenu 是关着的，这里开自己的（不拦就什么都弹不出来）。 */
  const openGridMenu = useCallback((event: MouseEvent): void => {
    event.preventDefault();
    const kind = adapterRef.current?.selection()?.kind ?? null;
    setGridMenu({ x: event.clientX, y: event.clientY, kind });
  }, []);

  useEffect(() => {
    registry.register(COMMAND_ID.open, async () => {
      reportOutcome(await window.sheetdown.open());
    });
    registry.register(COMMAND_ID.reload, async () => {
      reportOutcome(await window.sheetdown.reload());
    });
    registry.register(COMMAND_ID.save, async () => {
      // 保存**前**先数一遍：这一笔里有多少处是“公式重算改出来的值”。只告知，不阻断。
      const recalculated = recalculatedDirtyCells(
        stateRef.current.snapshot ?? { sheets: [], dirty: [] },
      );
      const outcome = await window.sheetdown.save();
      if (outcome.snapshot !== null) applySnapshot(outcome.snapshot);
      // 冲突面板不在这里开：主进程统一推送（命令与菜单两条路径共用一处）。
      if (outcome.status === 'conflict') {
        setStatus(outcome.code === null ? outcome.message : `${outcome.code}：${outcome.message}`);
        return;
      }
      const verdict = saveStatus(outcome);
      setStatus(
        recalculated === 0 ? verdict : `${recalculated} 个公式格的值被重算改动；${verdict}`,
      );
    });
    registry.register(COMMAND_ID.importXlsx, beginImport);
    registry.register(COMMAND_ID.exportXlsx, runExport);
    registry.register(COMMAND_ID.selectSheet, (arg) => {
      if (arg !== undefined) setActiveSheet(arg);
    });
    registry.register(COMMAND_ID.nextSheet, () => {
      const current = stateRef.current;
      const sheets = current.snapshot?.sheets ?? [];
      if (sheets.length === 0) return;
      const index = sheets.findIndex((sheet) => sheet.dir === current.activeSheet);
      const next = sheets[(index + 1) % sheets.length];
      if (next !== undefined) setActiveSheet(next.dir);
    });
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
    registry.register(COMMAND_ID.appendRows, (arg) => runAppendRows(arg));
    registry.register(COMMAND_ID.appendColumns, (arg) => runAppendColumns(arg));
  }, [
    registry,
    reportOutcome,
    applySnapshot,
    saveStatus,
    runStyle,
    beginImport,
    runExport,
    runVisibility,
    runAppendRows,
    runAppendColumns,
  ]);

  // 挂载时拉一次 + 订阅推送：推送与拉取谁先到都不会把界面留空。
  useEffect(() => {
    let alive = true;
    const unsubscribe = window.sheetdown.onSnapshotChanged((next) => {
      if (alive) applySnapshot(next);
    });
    // 菜单触发的保存没有调用方接返回值，主进程把结论推过来。
    const unsubscribeNotice = window.sheetdown.onNotice((notice) => {
      if (alive) setStatus(notice.message);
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
    // 这个窗口是导入出来的：取一次丢弃报告（取完主进程就删，不会跟着目录长期留着）。
    void window.sheetdown.getImportReport().then((report) => {
      if (alive && report !== null) setImportReport(report);
    });
    void window.sheetdown.getSnapshot().then((next) => {
      if (alive) applySnapshot(next);
    });
    return () => {
      alive = false;
      unsubscribe();
      unsubscribeNotice();
      unsubscribePlan();
      unsubscribeConflict();
    };
  }, [applySnapshot, openConflict]);

  useEffect(() => {
    // **捕获阶段**拦下我们的快捷键：网格引擎自己也有一批同名的键位（Ctrl+R 是"向右填充"、
    // Ctrl+S 在某些编辑器里是保存），落在冒泡阶段就已经被它先吃掉了。应用级命令优先，
    // 命中就 stopPropagation，让网格看不到这个按键。
    const onKeyDown = (event: KeyboardEvent): void => {
      // Esc 在拖拽中 = “这次不算”：宽度 / 高度回到起始值，不发事务。
      // 不进命令表：它还有“取消编辑”等引擎语义，这里只标一旗，不吞键。
      if (event.key === 'Escape') adapterRef.current?.cancelPendingResize();
      // 冲突面板是模态的：Esc 先收二次确认，再收起面板（分歧还在，下次保存会再弹）。
      const conflict = conflictRef.current;
      if (conflict !== null && event.key === 'Escape') {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (conflict.confirming) setConflictConfirm(null);
        else setConflictPanel(null);
        return;
      }
      const id = registry.matchShortcut(event);
      if (id !== null) {
        event.preventDefault();
        event.stopImmediatePropagation();
        // 面板开着的时候，快捷键一律不跑：在冲突没有落定之前重存 / 重载只会把状态越绕越乱。
        if (conflictRef.current !== null) return;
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
  }, [registry]);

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
    adapter.onEdit(async (transaction) => reportApply(await applyTransaction(transaction)));
    // 拖拽松手才交上来一次：折成一笔、钳到下限、无变化不发。
    adapter.onResize((request) => {
      void runResize(request);
    });
    adapter.onNotice((text) => setStatus(text));
    // 重算收尾：只说“变了几个公式格”。它不落在盘上——保存时才写（值以 data.tsv 为准）。
    adapter.onRecalc((report) => {
      const parts: string[] = [];
      if (report.absorbed > 0) {
        parts.push(`已重算 ${report.absorbed} 个公式格（值变了，保存时才会写盘）`);
      }
      if (report.timedOut) parts.push('引擎重算没有静下来，按超时收尾');
      parts.push(...report.warnings);
      if (parts.length > 0) setStatus(parts.join('；'));
    });
    // 公式栏：选区一变就重读（只读的显示，不接编辑）。
    adapter.onSelectionChange(setSelection);
    adapterRef.current = adapter;
    return () => {
      adapter.dispose();
      adapterRef.current = null;
    };
  }, [hasWorkbook, reportApply, applyTransaction, runResize]);

  const draftOfActive = activeSheet === null ? 0 : (draftColumns[activeSheet] ?? 0);
  const grid = useMemo(
    () =>
      snapshot !== null && activeSheet !== null
        ? toGrid(snapshot, activeSheet, { columns: draftOfActive + 1 })
        : null,
    [snapshot, activeSheet, draftOfActive],
  );
  gridRef.current = grid;

  useEffect(() => {
    const adapter = adapterRef.current;
    if (adapter === null || grid === null) return;
    adapter.project(grid);
  }, [grid]);

  // 菜单开着的时候，点别处 / 按 Esc / 窗口变化都关掉它。
  useEffect(() => {
    if (gridMenu === null) return;
    const close = (): void => setGridMenu(null);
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
  }, [gridMenu]);

  const sheets = snapshot?.sheets ?? [];
  const issues = snapshot?.check.issues ?? [];
  const summary = snapshot?.check.summary ?? { errors: 0, warnings: 0 };
  const dirtyCount = snapshot?.dirty.length ?? 0;
  const hiddenLabels =
    grid === null
      ? []
      : labeled([
          ...hiddenSpans(grid.hiddenRows, 'rows'),
          ...hiddenSpans(grid.hiddenColumns, 'columns'),
        ]);

  // 公式栏：选中的那一格（只取矩形选区的左上格，整行 / 整列 / 整表不显示）。
  const activeCell =
    selection !== null && selection.kind === 'cells'
      ? { row: selection.row, col: selection.col }
      : null;
  const formulaSource =
    grid === null || activeCell === null
      ? null
      : (grid.formulas[`${activeCell.row}:${activeCell.col}`] ?? null);
  const cellText =
    grid === null || activeCell === null
      ? ''
      : (grid.rows[activeCell.row]?.[activeCell.col]?.[1] ?? '');
  const barText = formulaSource ?? cellText;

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
              未保存 {dirtyCount} 处
            </div>
          ) : (
            <div className="hint">已保存</div>
          )}
          <div className="sidebar-actions">
            <button
              type="button"
              className="ghost-btn"
              data-testid="import-xlsx"
              title="导入 xlsx（在新窗口打开，当前 workbook 不动）"
              onClick={() => void registry.run(COMMAND_ID.importXlsx)}
            >
              导入 xlsx…
            </button>
            <button
              type="button"
              className="ghost-btn"
              data-testid="export-xlsx"
              title="导出 xlsx（先从当前快照导出，必要时先保存）"
              disabled={snapshot === null}
              onClick={() => void registry.run(COMMAND_ID.exportXlsx)}
            >
              导出 xlsx…
            </button>
          </div>
          <UpdatePanel />
        </div>
        <nav className="sheets" data-testid="sheet-list" aria-label="sheets">
          {sheets.map((sheet) => (
            <button
              key={sheet.dir}
              type="button"
              className={sheet.dir === activeSheet ? 'sheet sheet-active' : 'sheet'}
              data-sheet-dir={sheet.dir}
              data-testid={`sheet-${sheet.dir}`}
              aria-current={sheet.dir === activeSheet ? 'true' : undefined}
              onClick={() => void registry.run(COMMAND_ID.selectSheet, sheet.dir)}
            >
              {sheetTitle(sheet)}
            </button>
          ))}
        </nav>
      </aside>

      <main className="main">
        {message !== null && (
          <div className="error" data-testid="error" role="alert">
            {message}
          </div>
        )}
        {snapshot !== null && (
          <div className="stylebar" data-testid="style-toolbar" role="toolbar" aria-label="样式">
            <button
              type="button"
              className="style-btn"
              data-testid="style-bold"
              title="加粗（Ctrl/Cmd+B）"
              aria-label="加粗"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => void registry.run(COMMAND_ID.styleBold)}
            >
              B
            </button>
            <button
              type="button"
              className="style-btn style-italic"
              data-testid="style-italic"
              title="斜体（Ctrl/Cmd+I）"
              aria-label="斜体"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => void registry.run(COMMAND_ID.styleItalic)}
            >
              I
            </button>
            <button
              type="button"
              className="style-btn style-underline"
              data-testid="style-underline"
              title="下划线（Ctrl/Cmd+U）"
              aria-label="下划线"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => void registry.run(COMMAND_ID.styleUnderline)}
            >
              U
            </button>
            <button
              type="button"
              className="style-btn style-strike"
              data-testid="style-strike"
              title="删除线（Ctrl/Cmd+Shift+X）"
              aria-label="删除线"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => void registry.run(COMMAND_ID.styleStrike)}
            >
              S
            </button>
            <button
              type="button"
              className="style-btn"
              data-testid="style-wrap"
              title="自动换行"
              aria-label="自动换行"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => void registry.run(COMMAND_ID.styleWrap)}
            >
              换行
            </button>
            <span className="style-sep" />
            <label className="style-field">
              <span>字号</span>
              <input
                ref={sizeInputRef}
                type="number"
                min={MIN_FONT_SIZE_PT}
                max={MAX_FONT_SIZE_PT}
                step={1}
                defaultValue={12}
                data-testid="style-size-input"
                aria-label="字号"
              />
            </label>
            <button
              type="button"
              className="style-btn"
              data-testid="style-size-apply"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() =>
                void registry.run(COMMAND_ID.styleSize, sizeInputRef.current?.value ?? '')
              }
            >
              应用字号
            </button>
            <span className="style-sep" />
            <label className="style-field">
              <span>字体色</span>
              <input
                ref={colorInputRef}
                type="color"
                defaultValue="#112233"
                data-testid="style-color-input"
                aria-label="字体色"
              />
            </label>
            <button
              type="button"
              className="style-btn"
              data-testid="style-color-apply"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() =>
                void registry.run(COMMAND_ID.styleColor, colorInputRef.current?.value ?? '')
              }
            >
              应用字体色
            </button>
            <label className="style-field">
              <span>背景色</span>
              <input
                ref={bgInputRef}
                type="color"
                defaultValue="#ffffff"
                data-testid="style-bg-input"
                aria-label="背景色"
              />
            </label>
            <button
              type="button"
              className="style-btn"
              data-testid="style-bg-apply"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => void registry.run(COMMAND_ID.styleBg, bgInputRef.current?.value ?? '')}
            >
              应用背景色
            </button>
            <span className="style-sep" />
            {(['left', 'center', 'right'] as const).map((align) => (
              <button
                key={align}
                type="button"
                className="style-btn"
                data-testid={`style-align-${align}`}
                title={`水平对齐：${align}`}
                aria-label={`水平对齐 ${align}`}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => void registry.run(COMMAND_ID.styleAlign, align)}
              >
                {align === 'left' ? '左' : align === 'center' ? '中' : '右'}
              </button>
            ))}
            {(['top', 'middle', 'bottom'] as const).map((valign) => (
              <button
                key={valign}
                type="button"
                className="style-btn"
                data-testid={`style-valign-${valign}`}
                title={`垂直对齐：${valign}`}
                aria-label={`垂直对齐 ${valign}`}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => void registry.run(COMMAND_ID.styleValign, valign)}
              >
                {valign === 'top' ? '上' : valign === 'middle' ? '中' : '下'}
              </button>
            ))}
          </div>
        )}
        {hiddenLabels.length > 0 && (
          <div className="hidden-bar" data-testid="hidden-indicator">
            <span className="hidden-bar-title">已隐藏</span>
            {hiddenLabels.map((span) => (
              <button
                key={`${span.axis}-${span.from}`}
                type="button"
                className="hidden-chip"
                data-testid={`hidden-${span.axis}-${span.from}`}
                title="选中这个范围，再取消隐藏"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => void revealHidden(span)}
              >
                {span.label} · 显示
              </button>
            ))}
          </div>
        )}
        {snapshot !== null && (
          <div className="formula-bar" data-testid="formula-bar">
            <span className="formula-bar-ref" data-testid="formula-bar-ref">
              {activeCell === null ? '' : a1Of(activeCell.row, activeCell.col)}
            </span>
            <input
              className="formula-bar-input"
              data-testid="formula-bar-input"
              aria-label="公式（只读）"
              readOnly
              value={barText}
              title={
                formulaSource === null
                  ? '当前格的值（只读）'
                  : '公式源原文（只读；改公式下一轮再做）'
              }
            />
          </div>
        )}
        <div className="grid-wrap" data-testid="grid-wrap">
          <div className="grid" ref={containerRef} data-testid="grid" />
          {snapshot === null && (
            <div className="welcome" data-testid="welcome">
              <h1>Sheetdown</h1>
              <p>还没有打开 workbook。</p>
              <button
                type="button"
                data-testid="welcome-open"
                onClick={() => void registry.run(COMMAND_ID.open)}
              >
                打开 workbook…
              </button>
              <p className="hint">快捷键 Ctrl/Cmd+O</p>
            </div>
          )}
        </div>
        <div className="statusbar" data-testid="statusbar" role="status">
          <span data-testid="status">
            {status ??
              (dirtyCount > 0 ? `未保存 ${dirtyCount} 处改动 · Ctrl/Cmd+S 保存` : '已保存')}
          </span>
        </div>
        <section className="diagnostics" data-testid="diagnostics" aria-label="诊断">
          <header>
            <span>诊断</span>
            <span data-testid="diagnostic-summary">
              {summary.errors} error · {summary.warnings} warn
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
                {showDiscards ? '收起详情' : '查看详情'}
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
                    {item.sheet} · {item.feature}
                  </span>
                  <span className="where">{item.location}</span>
                  <span>{item.detail}</span>
                </li>
              ))}
            </ul>
          )}
          <ul>
            {issues.map((issue) => (
              <li
                key={`${issue.code}|${issue.file}|${issue.sheet ?? ''}|${issue.row ?? ''}|${issue.col ?? ''}|${issue.message}`}
                data-code={issue.code}
                data-level={issue.level}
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
            ))}
            {issues.length === 0 && <li data-testid="no-issues">没有诊断问题。</li>}
          </ul>
        </section>
      </main>

      {gridMenu !== null && (
        <div
          className="grid-menu"
          data-testid="grid-context-menu"
          role="menu"
          aria-label="行 / 列"
          style={{ left: gridMenu.x, top: gridMenu.y }}
          onContextMenu={(event) => event.preventDefault()}
        >
          {EXTENT_ITEMS.map((id) => {
            const meta = commandById(id);
            return (
              <button
                key={id}
                type="button"
                role="menuitem"
                className="grid-menu-item"
                data-testid={`menu-${id}`}
                onMouseDown={(event) => {
                  event.preventDefault();
                  setGridMenu(null);
                  void registry.run(id);
                }}
              >
                <span>{meta.title}</span>
              </button>
            );
          })}
          <hr className="grid-menu-sep" />
          {VISIBILITY_ITEMS.map(({ command, id }) => {
            const meta = commandById(id);
            const axis = command.endsWith('columns') ? 'columns' : 'rows';
            const enabled = gridMenu.kind === axis;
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
                  event.preventDefault();
                  setGridMenu(null);
                  void registry.run(id);
                }}
              >
                <span>{meta.title}</span>
                {meta.shortcut !== null && (
                  <span className="grid-menu-key">
                    {meta.shortcut.replace('CmdOrCtrl', 'Ctrl')}
                  </span>
                )}
              </button>
            );
          })}
          <p className="grid-menu-hint" data-testid="grid-menu-hint">
            {gridMenu.kind === 'rows' || gridMenu.kind === 'columns'
              ? '隐藏 / 取消隐藏作用于当前选中的整行 / 整列'
              : '加行 / 加列不需要选区；隐藏与取消隐藏要先点列标或行号'}
          </p>
        </div>
      )}

      {conflictPanel !== null && (
        <ConflictDialog
          panel={conflictPanel}
          choices={conflictChoices}
          confirming={conflictConfirm}
          busy={conflictBusy}
          error={conflictError}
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
          aria-label="导入 xlsx"
        >
          <div className="modal-card">
            <h2>导入 xlsx</h2>
            <p className="modal-source" data-testid="import-source">
              {importRequest.sourceFile}
            </p>
            <label className="modal-field">
              <span>新目录名</span>
              <input
                data-testid="import-name"
                aria-label="新目录名"
                value={importName}
                onChange={(event) => setImportName(event.target.value)}
              />
            </label>
            <p className="hint">
              写入 {importRequest.parentDir} / {importName === '' ? '…' : importName}
              ，在新窗口打开（当前窗口不动）。 目标已存在且非空会拒写，不会覆盖。
            </p>
            {importError !== null && (
              <p className="modal-error" data-testid="import-error" role="alert">
                {importError}
              </p>
            )}
            <div className="modal-actions">
              <button type="button" data-testid="import-cancel" onClick={cancelImport}>
                取消
              </button>
              <button type="button" data-testid="import-submit" onClick={() => void submitImport()}>
                导入
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
