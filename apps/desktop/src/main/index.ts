/**
 * Electron 主进程：窗口、菜单、IPC、标签会话。
 *
 * 四条边界：
 * 1. **一个窗口一个标签栏**，每个标签是一份独立的 `WorkbookSession`。主进程持有
 *    `Map<tabId, WorkbookSession>`；任何碰工作簿的 IPC 都显式带 `tabId`，没有"当前会话"。
 *    菜单 / 快捷键作用于**活动标签**。
 * 2. 渲染层不碰 fs：打开 / 重载 / 事务 / 保存 / 导入 / 导出全在这里做，只把纯 JSON 快照与结论发过去。
 * 3. 菜单从共享的命令元数据生成，标题与快捷键没有第二份。
 * 4. **有未保存改动就不默默丢**：关标签、关窗口、重新加载、导出都先问一句，取消就什么都不做。
 *    关窗口时**所有**脏标签一起列出来，不是只看当前一个。
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { rename as renameFs, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ExternalReport, MergeSide, SaveResult, Transaction } from '@sheetdown/model';
import { XlsxExportError } from '@sheetdown/model';
import {
  checkWorkbook,
  createFileSystemStorage,
  DocumentOpenError,
  ReconcileChoiceError,
  unitKey,
} from '@sheetdown/workbook';
import {
  app,
  BrowserWindow,
  clipboard,
  ipcMain,
  Menu,
  type MenuItemConstructorOptions,
  nativeTheme,
} from 'electron';
import {
  COMMAND_ID,
  COMMANDS,
  type CommandContext,
  type CommandMeta,
  commandById,
} from '../shared/commands.js';
import {
  getLocale,
  isLocale,
  type Locale,
  resolveLocale,
  setLocale,
  t,
} from '../shared/i18n/index.js';
import {
  type ApplyOutcome,
  type CloseTabOutcome,
  type CloseTabsOutcome,
  type CloseTabsRequest,
  type DraftOutcome,
  type DroppedOpenOutcome,
  type ExportOutcome,
  type ExternalDiffOutcome,
  type HistoryOutcome,
  type ImportOutcome,
  type ImportPlanOutcome,
  type ImportRequest,
  type ImportSummary,
  type ImportUpdateConfirmRequest,
  type ImportUpdateOutcome,
  IPC,
  type KeptDirtyTab,
  type MergeOutcome,
  type NewWorkbookOutcome,
  type OpenOutcome,
  type RecentItem,
  type RecentOpenOutcome,
  type ResolveReloadOutcome,
  type ReviewOutcome,
  type SaveConflict,
  type SaveOutcome,
  type SaveSummary,
  type SettingsSnapshot,
  type TabId,
  type TabInfo,
  type TabList,
  type ViewState,
  type WorkbookSnapshot,
  type WorkspaceChildrenOutcome,
  type WorkspaceCreateOutcome,
  type WorkspaceIndexState,
  type WorkspaceIndexSummary,
  type WorkspaceOpenBookOutcome,
  type WorkspacePickOutcome,
  type WorkspaceRenameOutcome,
  type WorkspaceSearchRequest,
  type WorkspaceSearchResult,
  type WorkspaceState,
} from '../shared/ipc.js';
import {
  createStatusMessage,
  historyStatusDescriptor,
  STATUS_KINDS,
  type StatusKind,
  type StatusMessage,
  type StatusTone,
  saveStatusDescriptor,
} from '../shared/status-message.js';
import { isTabCloseScope, planTabClose, type TabCloseScope } from '../shared/tab-close.js';
import {
  DEFAULT_THEME,
  isThemePreference,
  normalizeThemePreference,
  type ThemePreference,
} from '../shared/theme.js';
import { AUTO_SAVE_DELAY_MS, AutoSave } from './autosave.js';
import { createDialogs, type Dialogs } from './dialogs.js';
import { createDraftService, DRAFT_DIR_NAME, type DraftFailure } from './drafts.js';
import {
  DROPPED_PATHS_LIMIT,
  droppedOpenedMessage,
  droppedRejection,
  inspectDroppedPaths,
  withDroppedNote,
} from './dropped-paths.js';
import { isE2E } from './e2e-mode.js';
import { checkBlockedMessage, exportBytesFromSnapshot, suggestedXlsxPath } from './export-xlsx.js';
import { createExternalWatchManager, externalBranchFor } from './external-watch.js';
import { confirmImportUpdate, previewImportUpdate, targetHasIndex } from './import-update.js';
import { defaultDirectoryName, directoryNameProblem, importXlsxToWorkbook } from './import-xlsx.js';
import { runInstallGate } from './install-gate.js';
import { CreateWorkbookError, createWorkbookDir, DEFAULT_WORKBOOK_NAME } from './new-workbook.js';
import {
  createRecentStore,
  directoryExists,
  probeRecent,
  RECENT_FILE_NAME,
  rebasePath,
  relativeUnder,
} from './recent.js';
import {
  applyTransaction,
  loadSession,
  markExternalChange,
  mergeSession,
  redoSession,
  refreshLiveDiagnostics,
  reloadSession,
  saveSession,
  undoSession,
  type WorkbookSession,
} from './session.js';
import { createSettingsStore, SETTINGS_FILE_NAME } from './settings.js';
import { createUpdateRuntime, registerUpdaterIpc } from './update-runtime.js';
import type { InstallGateDecision } from './updater.js';
import { createWorkspaceService, isWorkbookDir, workspaceKey } from './workspace.js';
import { createWorkspaceIndexService } from './workspace-index.js';
import {
  createWorkspaceFolder,
  createWorkspaceWorkbook,
  renameWorkspaceEntry,
  WorkspaceOpError,
} from './workspace-ops.js';
import { createWorkspaceSearchService } from './workspace-search.js';

const isMac = process.platform === 'darwin';
const dialogs: Dialogs = createDialogs();

/**
 * 应用名与 userData 路径必须在 `ready` 之前定下来：
 * 最近列表就住在 userData 下，而 e2e 需要把它指到临时目录（否则用例之间互相污染，
 * 也会往用户真实的列表里写夹具路径）。生产不设这个环境变量就走默认路径。
 */
app.setName('Sheetdown');
const userDataOverride = process.env.SHEETDOWN_USER_DATA_DIR?.trim();
if (userDataOverride !== undefined && userDataOverride !== '') {
  const target = path.resolve(userDataOverride);
  mkdirSync(target, { recursive: true });
  app.setPath('userData', target);
}
const recent = createRecentStore(path.join(app.getPath('userData'), RECENT_FILE_NAME));
/** 用户设置（界面语言）住在同一个 userData 下，与最近列表同级。 */
const settings = createSettingsStore(path.join(app.getPath('userData'), SETTINGS_FILE_NAME));
/**
 * 崩溃草稿：只写 `userData/drafts/`，按 workbook 路径分文件。
 * 写 / 读失败一律只记日志——草稿是旁路，不能把编辑本身拖下水。
 */
const drafts = createDraftService({
  root: path.join(app.getPath('userData'), DRAFT_DIR_NAME),
  log: (message) => console.error(message),
});
/** 自动保存的 2s 防抖与"失败不重试"；真正保存走 `runAutoSave`（同一条 `runSave` 路径）。 */
const autoSave = new AutoSave({ save: (tabId) => runAutoSave(tabId) }, AUTO_SAVE_DELAY_MS);

/**
 * 标签会话：`tabId → WorkbookSession`。**没有**"当前 session"——所有碰工作簿的入口先拿 tabId，
 * 找不到就报错，绝不落到某个隐式选择上。标签关掉，会话跟着消失。
 */
const sessions = new Map<TabId, WorkbookSession>();
/** 标签 → 它所在的窗口 id。 */
const tabWindow = new Map<TabId, number>();
/** 窗口 id → 标签顺序 + 活动标签。 */
const windowTabs = new Map<number, TabOrder>();
/** 绝对路径 → 标签：已经打开过的 workbook 再"打开"只激活，不重复加载。 */
const tabByDir = new Map<string, TabId>();
/** 标签 id → 渲染层同步来的视图状态（选区左上格 / 当前表冻结值）。 */
const viewStates = new Map<TabId, ViewState>();
const windows = new Set<BrowserWindow>();

/**
 * 快速打开（`Ctrl/Cmd+P`）的索引：工作区里所有 workbook 的相对路径。
 *
 * 后台建、建完缓存；换工作区 / `fs.watch` / 刷新按钮都让它失效重建。只读 readdir / stat。
 */
const workspaceIndex = createWorkspaceIndexService({
  onChanged: (summary) => broadcastWorkspaceIndex(summary),
});

/**
 * 工作区（一个目录）与它的目录树监听。只读：服务只 readdir / stat / watch，
 * 不写工作区里的任何文件。启动时由 `whenReady` 把设置里的上次工作区恢复进去。
 */
const workspace = createWorkspaceService({
  persist: (dir) => settings.setWorkspace(dir),
  onChanged: (state) => broadcastWorkspace(state),
});

/**
 * 跨 workbook 内容搜索：主进程读盘、异步跑；每次请求一个 `requestId`，新请求作废旧请求。
 * 只读 `data.tsv` / `formula.tsv`，不写任何文件。
 */
const workspaceSearch = createWorkspaceSearchService();

/**
 * 已打开 workbook 的外部改动主动检测：只读监听 + 300ms 防抖；判定交给
 * `Document.checkExternal()`（见 `checkExternalChange`）。写盘 / 重载路径用
 * `withExternalWatchSuspended` 暂停监听并在写完后刷新基线指纹。
 */
const externalWatch = createExternalWatchManager({
  check: (tabId) => checkExternalChange(tabId),
});

/** 工作区变了就推给所有窗口；树是懒加载的，界面收到后会重读已展开的那几层。 */
function broadcastWorkspace(state: WorkspaceState): void {
  // 换工作区 / fs.watch / 刷新都从这里过：索引跟着失效重建（同根时保留旧条目可用）。
  workspaceIndex.setRoot(state.path);
  for (const win of windows) {
    if (!win.isDestroyed()) win.webContents.send(IPC.workspaceChanged, state);
  }
}

/** 索引状态变了（开始建 / 建好 / 截断）：只推轻量摘要，条目由面板按需拉。 */
function broadcastWorkspaceIndex(summary: WorkspaceIndexSummary): void {
  for (const win of windows) {
    if (!win.isDestroyed()) win.webContents.send(IPC.workspaceIndexChanged, summary);
  }
}

interface TabOrder {
  readonly order: TabId[];
  active: TabId | null;
}

/**
 * 导入出来的 workbook 目录 → 那份丢弃报告。
 *
 * 放在目录上而不是标签 id 上：导入写盘成功时标签还没建，而报告那会儿就已经知道了。
 * 渲染层在标签激活后按会话目录取一次，取完即删（一次性结论，不是持久状态）。
 */
const importReports = new Map<string, ImportSummary>();

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 打开去重键：绝对路径 + 平台大小写策略（与最近列表同一条口径）。
 * Windows / macOS 上 `C:\Foo` 与 `c:\foo` 是同一个目录，不能各开一个标签。
 */
function dirKey(dir: string): string {
  return workspaceKey(dir);
}

/* ------------------------------------------------------------------ 标签 */

function orderOf(win: BrowserWindow): TabOrder {
  let order = windowTabs.get(win.id);
  if (order === undefined) {
    order = { order: [], active: null };
    windowTabs.set(win.id, order);
  }
  return order;
}

/** 窗口的活动标签；没有标签时是 `null`。 */
function activeTabId(win: BrowserWindow | null): TabId | null {
  if (win === null || win.isDestroyed()) return null;
  return windowTabs.get(win.id)?.active ?? null;
}

function sessionOfTab(tabId: TabId | null): WorkbookSession | null {
  return tabId === null ? null : (sessions.get(tabId) ?? null);
}

function windowOfTab(tabId: TabId): BrowserWindow | null {
  const id = tabWindow.get(tabId);
  if (id === undefined) return null;
  const win = BrowserWindow.fromId(id);
  return win !== null && !win.isDestroyed() ? win : null;
}

/** 渲染层看到的标签栏：顺序 + 每项标题 / 脏标记（都来自会话快照，不是渲染层猜的）。 */
function tabList(win: BrowserWindow): TabList {
  const order = windowTabs.get(win.id);
  if (order === undefined) return { tabs: [], activeId: null };
  const tabs: TabInfo[] = [];
  for (const id of order.order) {
    const session = sessions.get(id);
    if (session === undefined) continue;
    tabs.push({
      id,
      dir: session.dir,
      title: session.payload.title,
      dirty: session.payload.dirty.length > 0,
      externalChange: session.payload.externalChange,
    });
  }
  return { tabs, activeId: order.active };
}

/** 只有标签内容真的变了才推：编辑期间每次快照都可能触发 publish，别拿标签栏刷屏。 */
function tabSignature(list: TabList): string {
  return `${list.activeId ?? '-'}|${list.tabs
    .map(
      (tab) => `${tab.id}:${tab.title}:${tab.dirty ? '1' : '0'}:${tab.externalChange ? '1' : '0'}`,
    )
    .join(',')}`;
}

function sendTabs(win: BrowserWindow, force = false): void {
  if (win.isDestroyed()) return;
  const list = tabList(win);
  const signature = tabSignature(list);
  if (!force && tabSignatures.get(win.id) === signature) return;
  tabSignatures.set(win.id, signature);
  win.webContents.send(IPC.tabsChanged, list);
}

const tabSignatures = new Map<number, string>();

/** 窗口标题跟**活动标签**：`<目录名> • — Sheetdown`（`•` 是未保存标记）。 */
function updateWindowTitle(win: BrowserWindow): void {
  if (win.isDestroyed()) return;
  const session = sessionOfTab(activeTabId(win));
  const base =
    session === null
      ? 'Sheetdown'
      : `${session.payload.title}${session.payload.dirty.length > 0 ? ' •' : ''} — Sheetdown`;
  win.setTitle(base);
}

/**
 * 一份会话的内容变了：必要时更新活动标签的快照与标题，顺手刷标签栏 / 菜单。
 *
 * 后台标签只更新自己的 payload（`publish` 不发快照），切回来时发的是最新那份。
 */
function publish(tabId: TabId): void {
  const session = sessions.get(tabId);
  const win = windowOfTab(tabId);
  if (session === undefined || win === null) return;
  if (activeTabId(win) === tabId) {
    updateWindowTitle(win);
    win.webContents.send(IPC.snapshotChanged, { tabId, snapshot: session.payload });
  }
  sendTabs(win);
  refreshMenuState();
  // 自动保存只由"真的脏了"的发布排窗口；`tick` 不会解除失败闸，避免死循环。
  if (session.payload.dirty.length > 0) autoSave.tick(tabId);
}

/** 新建一个标签、绑定诊断、设为活动标签。 */
function addTab(win: BrowserWindow, session: WorkbookSession): TabId {
  const tabId = randomUUID();
  sessions.set(tabId, session);
  tabWindow.set(tabId, win.id);
  tabByDir.set(dirKey(session.dir), tabId);
  const order = orderOf(win);
  order.order.push(tabId);
  order.active = tabId;
  // 编辑期间的诊断：300ms 防抖后按当前快照重算，再走同一条 publish（标题 / 标签栏也一起更新）。
  session.live.bind({
    compute: () => refreshLiveDiagnostics(session),
    publish: () => publish(tabId),
  });
  // 只读监听这个 workbook 的受管文件；基线指纹在 `watch()` 内记下。
  void externalWatch.watch(tabId, session.dir);
  updateWindowTitle(win);
  sendTabs(win, true);
  publish(tabId);
  return tabId;
}

/* ------------------------------------------------------ 外部改动的主动检测 */

/** 置 / 清某个标签的外部改动标记，并把载荷 / 标签栏推出去（不触发自动保存计时）。 */
function setExternalMark(tabId: TabId, session: WorkbookSession, marked: boolean): boolean {
  if (!markExternalChange(session, marked)) return false;
  const win = windowOfTab(tabId);
  if (win === null) return true;
  if (activeTabId(win) === tabId) {
    win.webContents.send(IPC.snapshotChanged, { tabId, snapshot: session.payload });
  }
  sendTabs(win);
  return true;
}

/**
 * 写盘 / 重载前后成对调用：暂停监听 → 执行 → 按结果决定是否刷新基线指纹并恢复监听。
 *
 * `refreshOn` 返回 `true`（默认）表示这次操作让磁盘与 baseline 重新一致（写盘成功 / 重载成功），
 * 把当前指纹记为新的自写基线；返回 `false` 或抛错时保留旧基线，磁盘若偏离就补排一次比较。
 */
async function withExternalWatchSuspended<T>(
  tabId: TabId,
  run: () => Promise<T>,
  refreshOn: (result: T) => boolean = () => true,
): Promise<T> {
  externalWatch.suspend(tabId);
  let refresh = false;
  try {
    const result = await run();
    refresh = refreshOn(result);
    return result;
  } finally {
    await externalWatch.resume(tabId, { refresh });
  }
}

/**
 * 干净的前台标签遇到外部改动：整份重读磁盘并替换会话（与手动「重新加载」同一条路径，
 * 撤销栈一并换掉），然后给一条人话提示。读不回来（例如 index.sd 被删）就只打标记并报错。
 */
async function autoReloadTab(
  tabId: TabId,
  session: WorkbookSession,
  win: BrowserWindow,
): Promise<void> {
  externalWatch.suspend(tabId);
  try {
    let loaded: WorkbookSession;
    try {
      loaded = await loadSession(session.dir);
    } catch (error) {
      if (sessions.get(tabId) === session && !win.isDestroyed()) {
        setExternalMark(tabId, session, true);
        notice(
          win,
          STATUS_KINDS.externalReloadFailed,
          'error',
          t('external.reloadFailed', { detail: messageOf(error) }),
        );
      }
      return;
    }
    if (sessions.get(tabId) !== session || win.isDestroyed()) return;
    await drafts.attach(loaded);
    if (sessions.get(tabId) !== session || win.isDestroyed()) return;
    replaceSession(tabId, session, loaded);
    notice(win, STATUS_KINDS.externalReloaded, 'success', t('external.reloaded'));
  } finally {
    // 成功与失败都把当前磁盘记为基线：失败时标记已经打上，不能让它反复触发自动重载。
    await externalWatch.resume(tabId);
  }
}

/**
 * 防抖窗到了（或窗口聚焦补检）：只读判定磁盘是否与 baseline 语义不同，再按三种情况处置。
 *
 * - 干净前台 → 自动重新加载 + 提示；
 * - 干净后台 → 不加载，只打标签标记；
 * - 脏标签（前台后台都一样）→ 永不自动加载，打标记并提示「磁盘内容也变了」；
 *   保存仍走原来的冲突流程。
 * 语义没有变化（只是字节变了 / 改回基线）时只清掉旧标记。
 */
async function checkExternalChange(tabId: TabId): Promise<void> {
  const session = sessions.get(tabId);
  const win = windowOfTab(tabId);
  if (session === undefined || win === null || win.isDestroyed()) return;
  if (externalWatch.isSuspended(tabId)) return;
  let report: ExternalReport;
  try {
    report = await session.document.checkExternal();
  } catch (error) {
    console.error(`Failed to check external changes for ${session.dir}: ${messageOf(error)}`);
    return;
  }
  if (sessions.get(tabId) !== session || win.isDestroyed() || externalWatch.isSuspended(tabId)) {
    return;
  }
  if (report.changes.length === 0) {
    setExternalMark(tabId, session, false);
    return;
  }
  const active = activeTabId(win) === tabId;
  const dirty = session.payload.dirty.length > 0;
  const branch = externalBranchFor({ active, dirty });
  if (branch === 'auto-reload') {
    await autoReloadTab(tabId, session, win);
    return;
  }
  const changed = setExternalMark(tabId, session, true);
  // 已经标着"磁盘变了"就不再重复刷状态栏（例如保存冲突后的补检），只在第一次发现时提示。
  if (branch === 'mark-dirty' && changed) {
    notice(win, STATUS_KINDS.externalDirty, 'warning', t('external.dirtyNotice'));
  }
}

/** 切换活动标签（不重建会话、不动任何 Document）。 */
function activateTab(win: BrowserWindow, tabId: TabId): boolean {
  const order = orderOf(win);
  if (!order.order.includes(tabId)) return false;
  order.active = tabId;
  sendTabs(win);
  publish(tabId);
  return true;
}

/** 用一份新会话替换某个标签（重新加载）：撤销栈、诊断缓存都跟着换掉。 */
function replaceSession(tabId: TabId, session: WorkbookSession, next: WorkbookSession): void {
  session.live.unbind();
  drafts.retire(session);
  autoSave.cancel(tabId);
  sessions.set(tabId, next);
  tabByDir.set(dirKey(next.dir), tabId);
  next.live.bind({
    compute: () => refreshLiveDiagnostics(next),
    publish: () => publish(tabId),
  });
  const win = windowOfTab(tabId);
  if (win === null) return;
  updateWindowTitle(win);
  sendTabs(win, true);
  publish(tabId);
}

/**
 * 关掉一个标签。脏的话先问一句——问的是**这个标签**，别的标签不受影响。
 * 关掉活动标签就激活右邻，没有右邻取左邻；最后一个关掉就回到空状态。
 */
function closeTab(tabId: TabId): CloseTabOutcome {
  const session = sessions.get(tabId);
  const win = windowOfTab(tabId);
  if (session === undefined || win === null) {
    return { status: 'error', message: t('error.noWorkbook') };
  }
  if (session.payload.dirty.length > 0) {
    const discard = dialogs.confirmDiscard(
      win,
      t('dialog.dirtyTabClose', {
        title: session.payload.title,
        count: session.payload.dirty.length,
      }),
    );
    if (!discard) return { status: 'canceled', tabs: tabList(win) };
    // 用户明确放弃这些改动：草稿也一起删（只删草稿）。
    drafts.forget(session);
  }

  const order = orderOf(win);
  const index = order.order.indexOf(tabId);
  if (index >= 0) order.order.splice(index, 1);
  session.live.unbind();
  drafts.retire(session);
  autoSave.cancel(tabId);
  externalWatch.unwatch(tabId);
  sessions.delete(tabId);
  tabWindow.delete(tabId);
  viewStates.delete(tabId);
  if (tabByDir.get(dirKey(session.dir)) === tabId) tabByDir.delete(dirKey(session.dir));

  if (order.active === tabId) {
    order.active = order.order[index] ?? order.order[index - 1] ?? null;
  }
  updateWindowTitle(win);
  sendTabs(win, true);
  if (order.active !== null) publish(order.active);
  return { status: 'ok', tabs: tabList(win) };
}

/**
 * 批量关闭标签（关闭其他 / 右侧 / 已保存 / 全部）。**一次状态变更**：所有要关的标签在同一轮里
 * 清理完，最后只推一次 tabsChanged（以及必要时一次新活动标签的快照），不逐个刷。
 *
 * 脏标签口径：`others` / `right` / `saved` 只关干净的，脏标签保留并在结果里点名；
 * `all` 把全部脏标签列进**同一个**确认框（每项带各自的改动数），取消则一个都不关。
 */
function closeTabs(win: BrowserWindow, targetId: TabId, scope: TabCloseScope): CloseTabsOutcome {
  const order = orderOf(win);
  if (
    !order.order.includes(targetId) ||
    tabWindow.get(targetId) !== win.id ||
    sessions.get(targetId) === undefined
  ) {
    return { status: 'error', message: t('error.noWorkbook') };
  }
  const candidates = order.order.flatMap((id) => {
    const session = sessions.get(id);
    return session === undefined ? [] : [{ id, dirty: session.payload.dirty.length > 0 }];
  });
  const plan = planTabClose(candidates, targetId, scope);

  if (scope === 'all' && plan.confirmDirty.length > 0) {
    const dirtySessions = plan.confirmDirty
      .map((id) => sessions.get(id))
      .filter((session): session is WorkbookSession => session !== undefined);
    const list = dirtySessions
      .map((session) =>
        t('dialog.dirtyTabList', {
          title: session.payload.title,
          count: session.payload.dirty.length,
        }),
      )
      .join(t('common.listSep'));
    const discard = dialogs.confirmDiscard(win, t('dialog.dirtyCloseAll', { list }));
    if (!discard) return { status: 'canceled', tabs: tabList(win) };
    // 用户明确放弃这些改动：草稿也一起删（只删草稿）。
    for (const session of dirtySessions) drafts.forget(session);
  }

  const collectKeptDirty = (remaining: readonly TabId[]): KeptDirtyTab[] =>
    remaining.flatMap((id) => {
      const session = sessions.get(id);
      if (session === undefined || session.payload.dirty.length === 0) return [];
      return [{ id, title: session.payload.title, count: session.payload.dirty.length }];
    });

  const closeSet = new Set(plan.close);
  if (closeSet.size === 0) {
    return {
      status: 'ok',
      tabs: tabList(win),
      closed: 0,
      keptDirty: collectKeptDirty(order.order),
    };
  }

  const oldActive = order.active;
  const nextOrder = order.order.filter((id) => !closeSet.has(id));
  let nextActive = oldActive;
  if (oldActive !== null && closeSet.has(oldActive)) {
    const oldIndex = order.order.indexOf(oldActive);
    // 关掉活动标签：取右邻，没有右邻取左邻（与单独关标签同口径）。
    nextActive =
      order.order.slice(oldIndex + 1).find((id) => !closeSet.has(id)) ??
      order.order
        .slice(0, oldIndex)
        .reverse()
        .find((id) => !closeSet.has(id)) ??
      null;
  }

  for (const id of plan.close) {
    const session = sessions.get(id);
    if (session !== undefined) {
      session.live.unbind();
      drafts.retire(session);
      autoSave.cancel(id);
      externalWatch.unwatch(id);
      if (tabByDir.get(dirKey(session.dir)) === id) tabByDir.delete(dirKey(session.dir));
    }
    sessions.delete(id);
    tabWindow.delete(id);
    viewStates.delete(id);
  }
  order.order.splice(0, order.order.length, ...nextOrder);
  order.active = nextActive;
  updateWindowTitle(win);
  sendTabs(win, true);
  if (nextActive !== null && nextActive !== oldActive) publish(nextActive);
  else refreshMenuState();

  return {
    status: 'ok',
    tabs: tabList(win),
    closed: plan.close.length,
    keptDirty: collectKeptDirty(nextOrder),
  };
}

/* ------------------------------------------------------------ 最近打开的列表 */

/** 渲染层看到的形状：内存里的列表 + 每项此刻还在不在（最多 10 次 stat）。 */
function recentItems(): Promise<readonly RecentItem[]> {
  return probeRecent(recent.list());
}

/**
 * 一次成功载入就记一笔（打开 / 新建 / 导入都走这里）。写盘失败只记日志：
 * 最近列表坏了不该把"已经打开的工作簿"一起拖下水。
 */
async function rememberWorkbook(dir: string): Promise<void> {
  try {
    await recent.record(dir);
  } catch (error) {
    console.error(`Failed to record recent workbook: ${messageOf(error)}`);
  }
  await refreshRecentSurfaces();
}

/**
 * 列表变了就做两件事：重建应用菜单（"打开最近的"子菜单是动态的），并把新列表推给所有窗口。
 * 空状态只是其中一个窗口，菜单却是全应用共享的——两处都得跟着变，不能只建一次菜单。
 */
async function refreshRecentSurfaces(): Promise<void> {
  installApplicationMenu();
  const items = await recentItems();
  for (const win of windows) {
    if (!win.isDestroyed()) win.webContents.send(IPC.recentChanged, items);
  }
}

/**
 * 打开一个最近项：先确认目录还在，再走**与「打开」完全相同**的 `openDir`。
 *
 * 不在了就移除这条记录并给一句人话——不是静默删掉，也不是崩掉。
 */
async function openRecent(dir: string, win: BrowserWindow | null): Promise<RecentOpenOutcome> {
  if (!(await directoryExists(dir))) {
    await recent.remove(dir);
    await refreshRecentSurfaces();
    return { status: 'missing', message: t('notice.recentMissing', { dir }) };
  }
  if (win === null) return { status: 'error', message: t('error.noNewWindow') };
  const opened = await openDir(win, dir);
  // `openDir` 不会取消（取消只发生在选目录框里，这里没有框）；类型上收掉那一支。
  if (opened.outcome.status === 'canceled') {
    return { status: 'error', message: t('notice.openCanceled') };
  }
  return opened.outcome;
}

/** 菜单里的「清除列表」：只删记录，磁盘上的 workbook 一个字节都不动。 */
async function clearRecentList(): Promise<void> {
  await recent.clear();
  await refreshRecentSurfaces();
  const win = BrowserWindow.getFocusedWindow();
  if (win !== null) notice(win, STATUS_KINDS.recentCleared, 'info', t('notice.recentCleared'));
}

function contextOf(tabId: TabId | null): CommandContext {
  const session = sessionOfTab(tabId);
  const view = tabId === null ? undefined : viewStates.get(tabId);
  const matched = session !== null && view !== undefined && view.tabId === tabId ? view : undefined;
  return {
    hasWorkbook: session !== null,
    sheetCount: session?.payload.sheets.length ?? 0,
    sheetIndex: 0,
    dirty: (session?.payload.dirty.length ?? 0) > 0,
    canUndo: (session?.payload.history.undo ?? 0) > 0,
    canRedo: (session?.payload.history.redo ?? 0) > 0,
    selectionTopLeft:
      matched !== undefined && matched.selectionRow !== null && matched.selectionCol !== null
        ? { row: matched.selectionRow, col: matched.selectionCol }
        : null,
    freezeRows: matched?.freezeRows ?? null,
    freezeCols: matched?.freezeCols ?? null,
  };
}

function notice(win: BrowserWindow, kind: StatusKind, tone: StatusTone, text: string): void;
function notice(win: BrowserWindow, message: StatusMessage): void;
function notice(
  win: BrowserWindow,
  kindOrMessage: StatusKind | StatusMessage,
  tone?: StatusTone,
  text?: string,
): void {
  if (win.isDestroyed()) return;
  const message =
    typeof kindOrMessage === 'string'
      ? createStatusMessage(kindOrMessage, tone ?? 'info', text ?? '')
      : kindOrMessage;
  win.webContents.send(IPC.notice, message);
}

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 320,
    minHeight: 400,
    show: false,
    backgroundColor: '#ffffff',
    title: 'Sheetdown',
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  windows.add(win);
  win.once('ready-to-show', () => win.show());
  // 标题只由**活动标签**的快照决定（`workbook • — Sheetdown`）。不拦这一下的话，渲染层
  // `<title>` 会把刚设好的标题盖回“Sheetdown”——打开 / 导入 / 切标签时最明显。
  win.on('page-title-updated', (event) => event.preventDefault());
  win.on('focus', () => {
    refreshMenuState();
    // 窗口重新聚焦时补一次比较（与文件事件共用同一条 300ms 防抖入口）。
    for (const id of windowTabs.get(win.id)?.order ?? []) externalWatch.requestCheck(id);
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.on('close', (event) => {
    // e2e：不确认、直接退（脏不脏都一样）。原因见 `e2e-mode.ts`；产品模式不受影响。
    if (isE2E) return;
    // 关窗口 = 关掉这个窗口里的**所有**标签：脏标签一次列全，一次确认才放行。
    const order = windowTabs.get(win.id);
    if (order === undefined) return;
    const dirty = order.order
      .map((id) => sessions.get(id))
      .filter((session): session is WorkbookSession => session !== undefined)
      .filter((session) => session.payload.dirty.length > 0);
    if (dirty.length === 0) return;
    const list = dirty
      .map((session) =>
        t('dialog.dirtyTabList', {
          title: session.payload.title,
          count: session.payload.dirty.length,
        }),
      )
      .join(t('common.listSep'));
    const discard = dialogs.confirmDiscard(win, t('dialog.dirtyCloseWindow', { list }));
    if (!discard) {
      event.preventDefault();
      return;
    }
    // 用户明确放弃这些改动：草稿也一起删（只删草稿；同步删，别等进程退出）。
    for (const session of dirty) drafts.forget(session);
  });
  win.on('closed', () => {
    const order = windowTabs.get(win.id);
    if (order !== undefined) {
      for (const id of order.order) {
        const session = sessions.get(id);
        if (session !== undefined) {
          session.live.unbind();
          drafts.retire(session);
          autoSave.cancel(id);
          externalWatch.unwatch(id);
          if (tabByDir.get(dirKey(session.dir)) === id) tabByDir.delete(dirKey(session.dir));
        }
        sessions.delete(id);
        tabWindow.delete(id);
        viewStates.delete(id);
      }
    }
    windowTabs.delete(win.id);
    tabSignatures.delete(win.id);
    windows.delete(win);
    refreshMenuState();
  });

  const devUrl = process.env.ELECTRON_RENDERER_URL;
  if (devUrl !== undefined && devUrl !== '') {
    void win.loadURL(devUrl);
  } else {
    void win.loadFile(path.join(__dirname, '../renderer/index.html'));
  }
  return win;
}

/** 优先用"没有标签的窗口"：当前聚焦的窗口还空着就用它，否则新开一个。 */
function targetWindow(): BrowserWindow {
  const focused = BrowserWindow.getFocusedWindow();
  if (focused !== null && (windowTabs.get(focused.id)?.order.length ?? 0) === 0) return focused;
  for (const win of windows) {
    if ((windowTabs.get(win.id)?.order.length ?? 0) === 0) return win;
  }
  return createWindow();
}

interface OpenedTab {
  readonly outcome: OpenOutcome;
  /** 标签 id；`outcome` 不是 `ok` 时为 `null` */
  readonly tabId: TabId | null;
}

/**
 * 打开一个目录，在**指定窗口**里开成标签（或激活已经打开的那个标签）。
 *
 * 去重的判据是绝对路径：同一个目录永远只有一个标签。已经打开时不重新加载——
 * 那份会话（含未保存改动、撤销栈）原样保留，只是切过去。
 */
async function openDir(win: BrowserWindow, dir: string): Promise<OpenedTab> {
  const key = dirKey(dir);
  const existing = tabByDir.get(key);
  if (existing !== undefined) {
    const session = sessions.get(existing);
    const existingWin = windowOfTab(existing);
    if (session !== undefined && existingWin !== null) {
      if (existingWin.isMinimized()) existingWin.restore();
      existingWin.show();
      existingWin.focus();
      activateTab(existingWin, existing);
      // 再次打开同一个目录也算一次"打开"：更新时间并提到最近列表顶部。
      await rememberWorkbook(session.dir);
      return {
        outcome: { status: 'ok', tabId: existing, snapshot: session.payload },
        tabId: existing,
      };
    }
    tabByDir.delete(key);
  }

  let loaded: WorkbookSession;
  try {
    loaded = await loadSession(dir);
  } catch (error) {
    return { outcome: { status: 'error', message: messageOf(error) }, tabId: null };
  }
  // 打开之后再看一眼草稿：只挂横幅，**不注入**。挂上的信息会跟着 `loaded.payload` 一起交给界面。
  await drafts.attach(loaded);

  // 先落最近列表再建标签：界面看到 workbook 时，列表这件事已经写完了（e2e 直读磁盘不赌时序）。
  await rememberWorkbook(loaded.dir);
  if (win.isDestroyed()) {
    return { outcome: { status: 'error', message: t('error.newWindowClosed') }, tabId: null };
  }
  const tabId = addTab(win, loaded);
  return { outcome: { status: 'ok', tabId, snapshot: loaded.payload }, tabId };
}

async function openViaDialog(win: BrowserWindow | null): Promise<OpenOutcome> {
  if (win === null) return { status: 'error', message: t('error.noNewWindow') };
  const dir = await dialogs.pickWorkbookDir(win);
  if (dir === null) return { status: 'canceled' };
  return (await openDir(win, dir)).outcome;
}

/* ------------------------------------------------------------------ 拖放打开 */

/** 渲染层 / 测试钩子交上来的路径列表：只认字符串元素；形状不对当空列表。 */
function droppedPathsOf(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === 'string');
}

/**
 * 拖放打开的唯一主进程实现：渲染层的 drop 处理器（`IPC.dropOpen`，正常拖入）与 e2e 的
 * 测试钩子（`IPC.e2eDroppedPaths`，仅 `SHEETDOWN_E2E=1`）共用这一个函数。
 *
 * 分类在 `dropped-paths.ts`；选中之后走与「打开」完全相同的 `openDir`（按绝对路径去重、
 * 记最近列表、开标签），不写盘、不碰工作区以外的文件。结论同时推一条 `notice` 到状态栏。
 */
async function openDroppedPathsIn(
  win: BrowserWindow | null,
  paths: readonly string[],
): Promise<DroppedOpenOutcome> {
  if (win === null || win.isDestroyed()) {
    return { status: 'rejected', reason: 'open-failed', message: t('error.noNewWindow') };
  }
  try {
    const inspection = await inspectDroppedPaths(paths, {
      workspaceRoot: workspace.currentPath(),
    });
    if (inspection.chosen === null) {
      const rejected = droppedRejection(inspection);
      const outcome: DroppedOpenOutcome = { status: 'rejected', ...rejected };
      notice(win, STATUS_KINDS.dropRejected, 'error', outcome.message);
      return outcome;
    }
    const opened = await openDir(win, inspection.chosen.dir);
    if (opened.outcome.status !== 'ok') {
      const message = withDroppedNote(
        opened.outcome.status === 'canceled' ? t('notice.openCanceled') : opened.outcome.message,
        inspection.total,
        inspection.limit,
      );
      const outcome: DroppedOpenOutcome = { status: 'rejected', reason: 'open-failed', message };
      notice(win, STATUS_KINDS.dropOpenFailed, 'error', message);
      return outcome;
    }
    const message = droppedOpenedMessage(inspection.chosen.dir, inspection.total, inspection.limit);
    notice(win, STATUS_KINDS.dropOpened, 'info', message);
    return { status: 'ok', tabId: opened.outcome.tabId, message };
  } catch (error) {
    const message = withDroppedNote(messageOf(error), paths.length, DROPPED_PATHS_LIMIT);
    notice(win, STATUS_KINDS.dropOpenFailed, 'error', message);
    return { status: 'rejected', reason: 'open-failed', message };
  }
}

/* ------------------------------------------------------------------ 工作区 */

/**
 * 「打开工作区…」：选目录 → 校验 → 记住 → 换监听 → 把新状态推给所有窗口。
 *
 * 失败时**不动**当前工作区：坏路径只是这次打开失败，用户已经展开的树不该跟着塌掉。
 * 菜单发起时（没有调用方接返回值）顺带说一句人话；渲染层按钮发起的由它就地显示错误。
 */
async function openWorkspaceViaDialog(
  win: BrowserWindow | null,
  options: { readonly notify: boolean },
): Promise<WorkspacePickOutcome> {
  if (win === null || win.isDestroyed()) {
    return { status: 'error', message: t('error.noNewWindow') };
  }
  const dir = await dialogs.pickWorkspaceDir(win);
  if (dir === null) return { status: 'canceled' };
  if (win.isDestroyed()) {
    return { status: 'error', message: t('error.newWindowClosed') };
  }
  const opened = await workspace.open(dir);
  if (!opened.ok) {
    if (options.notify) notice(win, STATUS_KINDS.workspaceOpenFailed, 'error', opened.message);
    return { status: 'error', message: opened.message };
  }
  return { status: 'ok', state: opened.state };
}

/** 重读工作区根并推给所有窗口（刷新按钮 / 写操作完成共用这一条路径）。 */
async function broadcastWorkspaceRefresh(): Promise<WorkspaceState> {
  const state = await workspace.getState();
  broadcastWorkspace(state);
  return state;
}

/** 新建文件夹 / workbook 的统一入口：先校验并写盘，成功后刷新树、让索引重建。 */
async function runWorkspaceCreate(
  kind: 'folder' | 'workbook',
  parentDir: string,
  name: string,
): Promise<WorkspaceCreateOutcome> {
  try {
    const root = workspace.currentPath();
    const created =
      kind === 'folder'
        ? await createWorkspaceFolder(root, parentDir, name)
        : await createWorkspaceWorkbook(root, parentDir, name);
    const state = await broadcastWorkspaceRefresh();
    return { status: 'ok', state, path: created };
  } catch (error) {
    return {
      status: 'error',
      code: error instanceof WorkspaceOpError ? error.code : null,
      message: messageOf(error),
    };
  }
}

/** 目录改名回滚失败时把磁盘现状推回树上（此时已经没法假装什么都没发生）。 */
async function revertDirectoryRename(from: string, to: string): Promise<string | null> {
  try {
    await renameFs(to, from);
    return null;
  } catch (error) {
    return messageOf(error);
  }
}

/** 把导入丢弃报告表的键按目录改名重写（只动还开着的导入标签可见的那一份）。 */
function remapImportReports(from: string, to: string): void {
  for (const [key, summary] of [...importReports.entries()]) {
    const next = rebasePath(from, to, summary.dir);
    if (next === null) continue;
    importReports.delete(key);
    importReports.set(dirKey(next), summary);
  }
}

/**
 * 重命名工作区里的一个目录 / workbook。
 *
 * 顺序是「先校验 + 原子改名 → 准备打开会话的新路径 → 同步最近列表 → 一次性提交内存状态」：
 * 任何一步失败都把目录改回旧名，树 / 标签 / 列表都保持原样；提交阶段全是同步赋值，不会再半途失败。
 * 打开着的干净 workbook 换一份新路径的会话但保留同一个 tabId（不关标签）；脏的由 ops 直接拒。
 */
async function runWorkspaceRename(
  target: string,
  newName: string,
): Promise<WorkspaceRenameOutcome> {
  /** 改名窗口期里暂停了外部改动监听的标签；失败回滚后要把它们恢复回来。 */
  const suspended: TabId[] = [];
  const resumeSuspended = async (): Promise<void> => {
    for (const tabId of suspended) {
      try {
        await externalWatch.resume(tabId);
      } catch {
        // 恢复监听失败不该盖住改名本身的结论；下一次保存 / 聚焦仍会补检。
      }
    }
    suspended.length = 0;
  };
  let renamed: { readonly from: string; readonly to: string };
  try {
    renamed = await renameWorkspaceEntry(workspace.currentPath(), target, newName, {
      isOpenDirty: (dir) => {
        for (const session of sessions.values()) {
          if (relativeUnder(dir, session.dir) !== null && session.payload.dirty.length > 0) {
            return true;
          }
        }
        return false;
      },
      beforeRename: (from, to) => {
        for (const [tabId, session] of sessions) {
          if (rebasePath(from, to, session.dir) === null) continue;
          externalWatch.suspend(tabId);
          suspended.push(tabId);
        }
      },
    });
  } catch (error) {
    await resumeSuspended();
    return {
      status: 'error',
      code: error instanceof WorkspaceOpError ? error.code : null,
      message: messageOf(error),
    };
  }
  const { from, to } = renamed;

  const pending: {
    readonly tabId: TabId;
    readonly old: WorkbookSession;
    readonly next: WorkbookSession;
  }[] = [];
  for (const [tabId, session] of sessions) {
    const nextDir = rebasePath(from, to, session.dir);
    if (nextDir === null) continue;
    let loaded: WorkbookSession | null = null;
    try {
      loaded = await loadSession(nextDir);
      await drafts.attach(loaded);
    } catch (error) {
      if (loaded !== null) drafts.retire(loaded);
      for (const item of pending) drafts.retire(item.next);
      const rollback = await revertDirectoryRename(from, to);
      if (rollback !== null) void broadcastWorkspaceRefresh();
      await resumeSuspended();
      return {
        status: 'error',
        code: null,
        message:
          rollback === null
            ? messageOf(error)
            : t('workspace.renameRollbackFailed', { detail: messageOf(error), rollback }),
      };
    }
    pending.push({ tabId, old: session, next: loaded });
  }

  try {
    await recent.renamePath(from, to);
  } catch (error) {
    for (const item of pending) drafts.retire(item.next);
    const rollback = await revertDirectoryRename(from, to);
    if (rollback !== null) void broadcastWorkspaceRefresh();
    await resumeSuspended();
    return {
      status: 'error',
      code: null,
      message:
        rollback === null
          ? messageOf(error)
          : t('workspace.renameRollbackFailed', { detail: messageOf(error), rollback }),
    };
  }

  // 提交：下面全是同步状态更新，不会再失败。受影响标签先停旧监听再换新路径的监听。
  for (const item of pending) {
    externalWatch.unwatch(item.tabId);
    replaceSession(item.tabId, item.old, item.next);
    const oldKey = dirKey(item.old.dir);
    const newKey = dirKey(item.next.dir);
    if (oldKey !== newKey && tabByDir.get(oldKey) === item.tabId) tabByDir.delete(oldKey);
    void externalWatch.watch(item.tabId, item.next.dir);
  }
  suspended.length = 0;
  remapImportReports(from, to);
  workspaceIndex.renamePath(from, to);
  const state = await broadcastWorkspaceRefresh();
  try {
    await refreshRecentSurfaces();
  } catch (error) {
    console.error(`Failed to refresh recent surfaces: ${messageOf(error)}`);
  }
  return { status: 'ok', state, oldPath: from, newPath: to };
}

/**
 * 从目录树打开一个 workbook：与「打开」同一条 `openDir`（按绝对路径去重、记最近列表），
 * 只是入口不是文件框。点的时候目录已经被删掉是最常见的失败，给一句人话并把树刷新一遍。
 */
async function openWorkspaceWorkbook(
  win: BrowserWindow | null,
  target: string,
): Promise<WorkspaceOpenBookOutcome> {
  if (win === null || win.isDestroyed()) {
    return { status: 'error', message: t('error.noNewWindow') };
  }
  const dir = path.resolve(target);
  if (!(await directoryExists(dir))) {
    void workspace.getState().then(broadcastWorkspace);
    return { status: 'missing', message: t('workspace.workbookMissing', { dir }) };
  }
  if (!(await isWorkbookDir(dir))) {
    return { status: 'error', message: t('workspace.notWorkbook', { dir }) };
  }
  const opened = await openDir(win, dir);
  if (opened.outcome.status === 'ok') {
    return {
      status: 'ok',
      tabId: opened.outcome.tabId,
      snapshot: opened.outcome.snapshot,
    };
  }
  return {
    status: 'error',
    message:
      opened.outcome.status === 'canceled' ? t('notice.openCanceled') : opened.outcome.message,
  };
}

/** 新建时的默认位置：用户的文档目录下叫 `untitled`。真正的名字由保存框里的输入决定。 */
function defaultNewWorkbookPath(): string {
  return path.join(app.getPath('documents'), DEFAULT_WORKBOOK_NAME);
}

/**
 * 新建一个 workbook，并在**发起窗口**里开成新标签。
 *
 * 新建不是"换掉手上这份文档"：原来的标签（连同未保存改动）原样留着，所以这里**不需要**
 * dirty 守卫——一个字节都不会被覆盖。用户不想要那个标签，关掉它就行。
 *
 * 目录语义全部交给 `createWorkbookDir` / `writeWorkbook`：不存在就建、空目录允许、
 * 非空或是一个文件就拒且零写入。写完之后走同一条 `loadSession` / `addTab` / `publish`，
 * 标题、侧栏、诊断与普通打开完全一致。
 */
async function newWorkbookIn(win: BrowserWindow | null): Promise<NewWorkbookOutcome> {
  if (win === null || win.isDestroyed()) {
    return { status: 'error', code: null, message: t('error.noNewWindow') };
  }

  const target = await dialogs.pickNewWorkbookPath(win, defaultNewWorkbookPath());
  if (target === null) return { status: 'canceled', reason: 'path' };
  // 对话框期间窗口可能被关掉：不要再往一个死窗口上建标签。
  if (win.isDestroyed()) {
    return { status: 'error', code: null, message: t('error.newWindowClosed') };
  }

  let dir: string;
  try {
    dir = await createWorkbookDir(target);
  } catch (error) {
    return {
      status: 'error',
      code: error instanceof CreateWorkbookError ? error.code : null,
      message: messageOf(error),
    };
  }

  let loaded: WorkbookSession;
  try {
    loaded = await loadSession(dir);
  } catch (error) {
    return {
      status: 'error',
      code: null,
      message: t('error.createdCannotOpen', { dir, detail: messageOf(error) }),
    };
  }
  await drafts.attach(loaded);

  // 新建成功也是一次成功载入：与打开 / 导入一样进最近列表。
  await rememberWorkbook(loaded.dir);
  const tabId = addTab(win, loaded);
  return { status: 'ok', tabId, snapshot: loaded.payload };
}

/**
 * 重新加载**某个标签**。**有未保存改动就先问一句**：`reload` 是"整份重读磁盘"，
 * 等于把内存里的改动扔掉，那是用户最不希望默默发生的一件事。
 */
async function reloadTab(tabId: TabId): Promise<OpenOutcome> {
  const session = sessionOfTab(tabId);
  const win = windowOfTab(tabId);
  if (session === null || win === null) {
    return { status: 'error', message: t('error.noWorkbook') };
  }
  if (session.payload.dirty.length > 0) {
    const discard = dialogs.confirmDiscard(
      win,
      t('dialog.dirtyReload', {
        title: session.payload.title,
        count: session.payload.dirty.length,
      }),
    );
    if (!discard) return { status: 'canceled', reason: 'dirty' };
    // 明确丢弃本地改动：草稿（跟踪的就是这些改动）一起删。
    await drafts.discard(session);
  }

  return withExternalWatchSuspended(
    tabId,
    async (): Promise<OpenOutcome> => {
      let loaded: WorkbookSession;
      try {
        loaded = await loadSession(session.dir);
      } catch (error) {
        return { status: 'error', message: messageOf(error) };
      }
      await drafts.attach(loaded);
      replaceSession(tabId, session, loaded);
      return { status: 'ok', tabId, snapshot: loaded.payload };
    },
    (outcome) => outcome.status === 'ok',
  );
}

/**
 * `SaveResult` → 渲染层的 `SaveOutcome`。
 *
 * 冲突时把单元清单换成带 `key` 的那份（键只有一处产生：`unitKey()`），
 * 面板按这些键提交选边。
 */
function conflictPayload(conflict: NonNullable<SaveResult['conflict']>): SaveConflict {
  return {
    file: conflict.file,
    files: conflict.files,
    units: conflict.conflicts.map((change) => ({ key: unitKey(change.unit), change })),
  };
}

function saveOutcomeOf(
  session: WorkbookSession,
  detail: { readonly result: SaveResult; readonly summary: SaveSummary },
): SaveOutcome {
  const { result, summary } = detail;
  if (result.ok) return { status: 'ok', snapshot: session.payload, summary };
  if (result.conflict !== null) {
    const conflict = conflictPayload(result.conflict);
    const count = conflict.units.length;
    return {
      status: 'conflict',
      snapshot: session.payload,
      conflict,
      code: conflict.units[0]?.change.code ?? 'save/conflict',
      message: count === 0 ? t('save.conflictNoUnits') : t('save.conflictCount', { count }),
    };
  }
  if (result.failed !== null) {
    return {
      status: 'failed',
      snapshot: session.payload,
      code: result.failed.code ?? null,
      message: t('save.failedWrite', { file: result.failed.file, detail: result.failed.message }),
    };
  }
  const error = result.issues.find((issue) => issue.level === 'error');
  return {
    status: 'blocked',
    snapshot: session.payload,
    code: error?.code ?? 'save/notice',
    message: error?.message ?? t('save.blocked'),
  };
}

/**
 * 一次保存（作用于**指定的标签**）。
 *
 * 冲突时把单元清单推给渲染层（`IPC.saveConflict`）：不管保存是渲染层命令还是菜单快捷键
 * 发起的，面板都在同一个地方打开。导出路径不推（它会自己报“保存没成功，导出已中止”）。
 */
async function runSave(
  tabId: TabId,
  options: { readonly pushConflict?: boolean } = {},
): Promise<SaveOutcome> {
  const session = sessionOfTab(tabId);
  const win = windowOfTab(tabId);
  if (session === null || win === null) {
    return { status: 'error', snapshot: null, message: t('error.noWorkbook'), code: null };
  }
  // 手动 / 自动保存都从这里走：先取消待执行的自动保存窗口（保存本身马上会做同一件事）。
  autoSave.cancel(tabId);
  // 自己写盘期间暂停外部改动监听；写完后成功则刷新基线指纹，失败 / 冲突则保留旧基线补检。
  let detail: Awaited<ReturnType<typeof saveSession>>;
  try {
    detail = await withExternalWatchSuspended(
      tabId,
      () => saveSession(session),
      (saved) => saved.result.ok,
    );
  } catch (error) {
    return { status: 'error', snapshot: session.payload, message: messageOf(error), code: null };
  }
  // 保存成功 → 草稿的使命结束（删文件、收起横幅）。drafts.saved 会重建载荷，之后 publish 发出去。
  if (detail.result.ok) await drafts.saved(session);

  publish(tabId);
  const outcome = saveOutcomeOf(session, detail);
  if (outcome.status === 'conflict' && options.pushConflict === true) {
    win.webContents.send(IPC.saveConflict, outcome.conflict);
  }
  return outcome;
}

/**
 * 「立即重启安装」前的脏闸：**所有标签**（跨窗口）里的未保存改动 → 三选一。
 *
 * 选保存就逐个走 `runSave`（同一个保存闸门 / 冲突检测）；任一失败立即中止并把原因带回面板。
 * 选不保存直接重启只删掉这些标签的崩溃草稿（与关窗 / 关标签丢弃同口径），绝不写盘。
 */
async function beforeInstallGate(): Promise<InstallGateDecision> {
  const result = await runInstallGate({
    tabs: () =>
      [...sessions.entries()].map(([id, session]) => ({
        id,
        title: session.payload.title,
        dirtyCount: session.payload.dirty.length,
      })),
    confirm: (dirty) => {
      const list = dirty
        .map((tab) => t('dialog.dirtyTabList', { title: tab.title, count: tab.dirtyCount }))
        .join(t('common.listSep'));
      return dialogs.confirmRestartDirty(
        BrowserWindow.getFocusedWindow(),
        t('dialog.restartDirtyMessage', { list }),
      );
    },
    save: async (tab) => {
      const outcome = await runSave(tab.id);
      if (outcome.status === 'ok') return { ok: true };
      return { ok: false, message: outcome.message };
    },
    discard: (tab) => {
      const session = sessions.get(tab.id);
      if (session !== undefined) drafts.forget(session);
    },
  });
  if (result.status === 'canceled') return { kind: 'cancel' };
  if (result.status === 'failed') {
    return {
      kind: 'failed',
      message: t('update.installSaveFailed', {
        title: result.tab.title,
        detail: result.message,
      }),
    };
  }
  return { kind: 'proceed' };
}

/** 撤销 / 重做一步：主进程唯一栈 → Document 快照恢复 → 推新快照。 */
function runHistory(tabId: TabId, direction: 'undo' | 'redo'): HistoryOutcome {
  const session = sessionOfTab(tabId);
  if (session === null) {
    return {
      status: 'error',
      direction,
      snapshot: null,
      message: t('error.noWorkbook'),
    };
  }
  try {
    const snapshot = direction === 'undo' ? undoSession(session) : redoSession(session);
    if (snapshot === null) {
      return { status: 'empty', direction, snapshot: session.payload };
    }
    // 未保存状态变了：1s 后落草稿（干净了就删），自动保存重新计时。
    drafts.changed(session);
    autoSave.changed(tabId);
    publish(tabId);
    if (session.payload.dirty.length > 0) session.live.request();
    return { status: 'ok', direction, snapshot };
  } catch (error) {
    return {
      status: 'error',
      direction,
      snapshot: session.payload,
      message: messageOf(error),
    };
  }
}

/**
 * 自动保存真正执行的那一次：走与 `Ctrl/Cmd+S` 相同的 `runSave`（同样的冲突检测、check 闸门、
 * 保存后删草稿）。成功不打扰；失败推一句人话，并让 `AutoSave` 记住"本次改动期间不再重试"。
 *
 * **不自动弹冲突面板**：用户正在打字时被一个模态框拦住比"这次没自动存"更糟；冲突留到手动保存。
 */
async function runAutoSave(tabId: TabId): Promise<boolean> {
  const session = sessions.get(tabId);
  if (session === undefined || session.payload.dirty.length === 0) return true;
  const outcome = await runSave(tabId);
  if (outcome.status === 'ok') return true;
  const win = windowOfTab(tabId);
  if (win !== null) {
    notice(
      win,
      STATUS_KINDS.autosaveFailed,
      'error',
      t('autosave.failed', { message: outcome.message }),
    );
  }
  return false;
}

/** 草稿操作失败的原因翻成人话（主进程是唯一知道原因的地方）。 */
function draftFailureMessage(reason: DraftFailure): string {
  switch (reason) {
    case 'missing':
      return t('draft.failure.missing');
    case 'expired':
      return t('draft.failure.expired');
    case 'too-large':
      return t('draft.failure.tooLarge');
    case 'disk-changed':
      return t('draft.failure.diskChanged');
    case 'not-newer':
      return t('draft.failure.notNewer');
    case 'dirty-session':
      return t('draft.failure.dirtySession');
    case 'unreadable':
      return t('draft.failure.unreadable');
  }
}

/** 把草稿注入为未保存改动：只动内存，不写盘。 */
async function runRestoreDraft(tabId: TabId): Promise<DraftOutcome> {
  const session = sessionOfTab(tabId);
  if (session === null) return { status: 'error', message: t('error.noWorkbook') };
  const result = await drafts.restore(session);
  if (result.status !== 'ok') {
    // 草稿可能在点击前过期 / 被删：横幅要跟着快照一起更新。
    publish(tabId);
    return { status: 'error', message: draftFailureMessage(result.reason) };
  }
  // 草稿已经是文档本身：自动保存重新计时（如果开着），诊断按新快照重算。
  autoSave.changed(tabId);
  publish(tabId);
  if (session.payload.dirty.length > 0) session.live.request();
  return { status: 'ok', snapshot: session.payload };
}

/** 草稿 vs 磁盘的差异：临时注入取模型后立刻换回；不 publish（界面 / 选区不该因为"看了一眼"重投影）。 */
async function runReviewDraft(tabId: TabId): Promise<ReviewOutcome> {
  const session = sessionOfTab(tabId);
  if (session === null) return { status: 'error', message: t('error.noWorkbook') };
  const result = await drafts.review(session);
  if (result.status !== 'ok') {
    publish(tabId);
    return { status: 'error', message: draftFailureMessage(result.reason) };
  }
  return { status: 'ok', model: result.model };
}

/**
 * 丢弃草稿：删文件、收起横幅；会话干净时再整份重读磁盘（与「重新加载」同一条路径）。
 * 会话已经有未保存改动时**只删草稿、不重读**——不能顺手把用户现在的编辑也扔掉。
 */
async function runDiscardDraft(tabId: TabId): Promise<DraftOutcome> {
  const session = sessionOfTab(tabId);
  if (session === null) return { status: 'error', message: t('error.noWorkbook') };
  await drafts.discard(session);
  autoSave.cancel(tabId);
  if (session.payload.dirty.length === 0) {
    try {
      await withExternalWatchSuspended(tabId, () => reloadSession(session));
    } catch (error) {
      publish(tabId);
      return { status: 'error', message: messageOf(error) };
    }
  }
  publish(tabId);
  return { status: 'ok', snapshot: session.payload };
}

/** 菜单没有调用方接返回值时用：把一次撤销 / 重做翻成一条结构化状态消息。 */
function historyNotice(outcome: HistoryOutcome): StatusMessage {
  const { kind, tone } = historyStatusDescriptor(outcome.status, outcome.direction);
  if (outcome.status === 'ok') {
    return createStatusMessage(
      kind,
      tone,
      outcome.direction === 'undo' ? t('history.undone') : t('history.redone'),
    );
  }
  if (outcome.status === 'empty') {
    return createStatusMessage(
      kind,
      tone,
      outcome.direction === 'undo' ? t('history.nothingUndo') : t('history.nothingRedo'),
    );
  }
  return createStatusMessage(kind, tone, outcome.message);
}

/** “保留本地（覆盖磁盘）”：同一条保存路径，只跳过冲突闸门。 */
async function runKeepMine(tabId: TabId): Promise<SaveOutcome> {
  const session = sessionOfTab(tabId);
  if (session === null) {
    return { status: 'error', snapshot: null, message: t('error.noWorkbook'), code: null };
  }
  autoSave.cancel(tabId);
  let detail: Awaited<ReturnType<typeof saveSession>>;
  try {
    detail = await withExternalWatchSuspended(
      tabId,
      () => saveSession(session, { force: true }),
      (saved) => saved.result.ok,
    );
  } catch (error) {
    return { status: 'error', snapshot: session.payload, message: messageOf(error), code: null };
  }
  if (detail.result.ok) await drafts.saved(session);
  publish(tabId);
  return saveOutcomeOf(session, detail);
}

/**
 * 冲突面板的“确认”：按单元调和，然后**直接接着保存**（选过的边就是下一单要写的东西）。
 *
 * 漏选一个结果不等的单元 -> `ReconcileChoiceError`，没有任何状态变化、一个字节不写。
 */
async function runResolveMerge(
  tabId: TabId,
  choices: Readonly<Record<string, MergeSide>>,
): Promise<MergeOutcome> {
  const session = sessionOfTab(tabId);
  if (session === null) {
    return { status: 'error', snapshot: null, message: t('error.noWorkbook'), code: null };
  }
  autoSave.cancel(tabId);
  return withExternalWatchSuspended(
    tabId,
    async (): Promise<MergeOutcome> => {
      let merged: Awaited<ReturnType<typeof mergeSession>>;
      try {
        merged = await mergeSession(session, choices);
      } catch (error) {
        return {
          status: 'error',
          snapshot: session.payload,
          message: messageOf(error),
          code: error instanceof ReconcileChoiceError ? 'save/conflict' : null,
        };
      }
      // 调和结果同样是未保存状态：草稿跟着换（随后保存成功就会删掉）。
      drafts.changed(session);
      publish(tabId);

      let detail: Awaited<ReturnType<typeof saveSession>>;
      try {
        detail = await saveSession(session);
      } catch (error) {
        return {
          status: 'error',
          snapshot: session.payload,
          message: messageOf(error),
          code: null,
        };
      }
      if (detail.result.ok) await drafts.saved(session);
      publish(tabId);

      const saved = saveOutcomeOf(session, detail);
      if (saved.status === 'ok') {
        return {
          status: 'ok',
          snapshot: saved.snapshot,
          merged: {
            conflicts: merged.conflicts.length,
            absorbed: merged.absorbed.length,
            dirty: merged.dirty.length,
          },
          summary: saved.summary,
        };
      }
      if (saved.status === 'conflict') {
        return {
          status: 'conflict',
          snapshot: saved.snapshot,
          conflict: saved.conflict,
          message: saved.message,
          code: saved.code,
        };
      }
      return {
        status: saved.status,
        snapshot: saved.snapshot,
        message: saved.message,
        code: saved.code,
      };
    },
    (outcome) => outcome.status === 'ok',
  );
}

/** “重新加载（丢弃本地）”：整份重读磁盘 → Ready(clean)。 */
async function runResolveReload(tabId: TabId): Promise<ResolveReloadOutcome> {
  const session = sessionOfTab(tabId);
  if (session === null) {
    return { status: 'error', message: t('error.noWorkbook'), code: null };
  }
  // 本地改动被明确丢掉：跟踪它的草稿也一起删。
  await drafts.discard(session);
  autoSave.cancel(tabId);
  try {
    await withExternalWatchSuspended(tabId, () => reloadSession(session));
  } catch (error) {
    return {
      status: 'error',
      message: messageOf(error),
      code: error instanceof DocumentOpenError ? error.code : null,
    };
  }
  publish(tabId);
  return { status: 'ok', snapshot: session.payload };
}

function noticeOf(outcome: SaveOutcome): StatusMessage {
  const { kind, tone } = saveStatusDescriptor(outcome.status);
  if (outcome.status === 'ok') {
    const parts = [t('save.noticeSaved', { count: outcome.summary.written.length })];
    if (outcome.summary.absorbed.length > 0) {
      parts.push(t('save.noticeAbsorbed', { count: outcome.summary.absorbed.length }));
    }
    return createStatusMessage(kind, tone, parts.join(t('common.sentenceSep')));
  }
  return createStatusMessage(
    kind,
    tone,
    outcome.code === null
      ? outcome.message
      : t('common.codeMessage', { code: outcome.code, message: outcome.message }),
  );
}

/* ------------------------------------------------------------------ 导入 */

/**
 * 第一步：只选不写。挑 xlsx + 目标父目录，给出默认目录名（文件名去扩展名）。
 * 真正的写盘在 `runImport`；这样用户可以在两步之间改目录名。
 */
async function beginImport(win: BrowserWindow | null): Promise<ImportPlanOutcome> {
  if (win === null) {
    return { status: 'error', code: null, message: t('import.noWindow') };
  }
  const sourceFile = await dialogs.pickXlsxFile(win);
  if (sourceFile === null) return { status: 'canceled' };

  const parentDir = await dialogs.pickParentDir(win, path.dirname(sourceFile));
  if (parentDir === null) return { status: 'canceled' };

  return {
    status: 'ok',
    request: { sourceFile, parentDir, name: defaultDirectoryName(sourceFile) },
  };
}

/**
 * 第二步：写一棵新目录，然后在**发起窗口**里开成新标签并激活。
 *
 * 导入不碰其它标签：不 reload、不动它们的快照。写盘失败（目标非空 / 容量超限 / sheet 名非法）
 * 时一个字节也没写，把 code 与一句人话交回去。
 */
async function runImport(
  win: BrowserWindow | null,
  request: ImportRequest,
): Promise<ImportOutcome> {
  if (win === null || win.isDestroyed()) {
    return { status: 'error', code: null, message: t('import.noWindow') };
  }

  const problem = directoryNameProblem(request.name);
  if (problem !== null) return { status: 'error', code: 'invalid-name', message: problem };

  // 目标已经是 workbook：不写盘，只回一份差异预览；确认走 `importUpdateConfirm`。
  const targetDir = path.join(request.parentDir, request.name);
  if (await targetHasIndex(targetDir)) {
    const preview = await previewImportUpdate(request.sourceFile, targetDir);
    if (preview.status !== 'ok') return preview;
    return { status: 'update-preview', preview: preview.preview };
  }

  let written: Awaited<ReturnType<typeof importXlsxToWorkbook>>;
  try {
    written = await importXlsxToWorkbook(request);
  } catch (error) {
    return { status: 'error', code: null, message: messageOf(error) };
  }
  if (written.status !== 'ok') return written;

  importReports.set(dirKey(written.summary.dir), written.summary);
  const opened = await openDir(win, written.summary.dir);
  if (opened.outcome.status !== 'ok' || opened.tabId === null) {
    const detail =
      opened.outcome.status === 'error' ? opened.outcome.message : t('import.unknownReason');
    return {
      status: 'error',
      code: 'open-failed',
      message: t('import.openFailed', { dir: written.summary.dir, detail }),
    };
  }

  // 结论由渲染层拿到返回值后落状态栏 / 消息历史，这里不再重复推一条同文消息。
  return { status: 'ok', tabId: opened.tabId, summary: written.summary };
}

function isUpdateConfirmRequest(value: unknown): value is ImportUpdateConfirmRequest {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as { sourceFile?: unknown; targetDir?: unknown; fingerprint?: unknown };
  return (
    typeof record.sourceFile === 'string' &&
    typeof record.targetDir === 'string' &&
    typeof record.fingerprint === 'string' &&
    record.fingerprint.length > 0
  );
}

/**
 * 确认「更新已有 workbook」：脏标签三选一 → 指纹闸门 → 备份 → 全有或全无写 → 刷新标签。
 *
 * 脏标签在**写盘之前**处理：选保存失败 / 取消都直接返回，磁盘零变化。
 * 写成功后如果目标标签开着就换一份新会话（撤销历史清空）；没开就照常在新标签打开。
 */
async function runImportUpdate(
  win: BrowserWindow | null,
  request: ImportUpdateConfirmRequest,
): Promise<ImportUpdateOutcome> {
  if (win === null || win.isDestroyed()) {
    return { status: 'error', code: null, message: t('import.noWindow') };
  }

  const key = dirKey(request.targetDir);
  const existingId = tabByDir.get(key) ?? null;
  const existing = sessionOfTab(existingId);

  const execute = async (): Promise<ImportUpdateOutcome> => {
    if (existing !== null && existingId !== null && existing.payload.dirty.length > 0) {
      const choice = dialogs.confirmUpdateDirty(
        win,
        t('importUpdate.dirtyTab', {
          count: existing.payload.dirty.length,
        }),
      );
      if (choice === 'cancel') return { status: 'canceled', reason: 'dirty' };
      if (choice === 'save') {
        autoSave.cancel(existingId);
        let detail: Awaited<ReturnType<typeof saveSession>>;
        try {
          detail = await saveSession(existing);
        } catch (error) {
          return {
            status: 'error',
            code: null,
            message: t('importUpdate.saveFailed', { detail: messageOf(error) }),
          };
        }
        const saved = saveOutcomeOf(existing, detail);
        if (saved.status !== 'ok') {
          return {
            status: 'error',
            code: saved.code ?? 'save-failed',
            message: t('importUpdate.saveFailed', { detail: saved.message }),
          };
        }
        if (detail.result.ok) await drafts.saved(existing);
        publish(existingId);
      }
    }

    const written = await confirmImportUpdate(request);
    if (written.status !== 'ok') return written;
    // 整份内容被替换：草稿（不管来自本次会话还是上一次崩溃）都不再代表磁盘。
    await drafts.remove(request.targetDir);

    let tabId: TabId;
    if (existing !== null && existingId !== null) {
      let loaded: WorkbookSession;
      try {
        loaded = await loadSession(request.targetDir);
      } catch (error) {
        return {
          status: 'error',
          code: 'open-failed',
          message: t('import.openFailed', {
            dir: request.targetDir,
            detail: messageOf(error),
          }),
        };
      }
      await drafts.attach(loaded);
      replaceSession(existingId, existing, loaded);
      tabId = existingId;
    } else {
      const opened = await openDir(win, request.targetDir);
      if (opened.outcome.status !== 'ok' || opened.tabId === null) {
        const detail =
          opened.outcome.status === 'error' ? opened.outcome.message : t('import.unknownReason');
        return {
          status: 'error',
          code: 'open-failed',
          message: t('import.openFailed', { dir: request.targetDir, detail }),
        };
      }
      tabId = opened.tabId;
    }

    // 结论由渲染层拿到返回值后落状态栏 / 消息历史，这里不再重复推一条同文消息。
    return {
      status: 'ok',
      tabId,
      dir: request.targetDir,
      backupDir: written.backupDir,
      diff: written.diff,
    };
  };

  if (existingId === null) return execute();
  return withExternalWatchSuspended(existingId, execute, (outcome) => outcome.status === 'ok');
}

function isImportRequest(value: unknown): value is ImportRequest {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as { sourceFile?: unknown; parentDir?: unknown; name?: unknown };
  return (
    typeof record.sourceFile === 'string' &&
    typeof record.parentDir === 'string' &&
    typeof record.name === 'string'
  );
}

/* ------------------------------------------------------------------ 导出 */

function exportNotice(outcome: ExportOutcome): StatusMessage {
  if (outcome.status === 'ok') {
    return createStatusMessage(
      STATUS_KINDS.exportDone,
      'success',
      t('export.noticeDone', { count: outcome.sheets.length, path: outcome.path }),
    );
  }
  if (outcome.status === 'canceled') {
    const text =
      outcome.reason === 'dirty'
        ? t('export.canceledDirty')
        : outcome.reason === 'target-exists'
          ? t('export.canceledExists')
          : t('export.canceled');
    return createStatusMessage(STATUS_KINDS.exportCanceled, 'info', text);
  }
  return createStatusMessage(
    STATUS_KINDS.exportFailed,
    'error',
    outcome.code === null
      ? outcome.message
      : t('common.codeMessage', { code: outcome.code, message: outcome.message }),
  );
}

/**
 * 导出：脏就先存（可取消）→ 跑 check（有 error 不导）→ 选目标（已存在默认拒）→ 从**快照**导。
 *
 * 导出内容不读盘：`session.document.snapshot()` 才是"用户眼前这份"。存不下去就中止，
 * 绝不退回"导刚才盘上那份旧内容"——那是用户最看不见的一种数据错。
 */
async function runExport(tabId: TabId): Promise<ExportOutcome> {
  const session = sessionOfTab(tabId);
  const win = windowOfTab(tabId);
  if (win === null || session === null) {
    return { status: 'error', code: null, message: t('error.noWorkbook') };
  }

  if (session.payload.dirty.length > 0) {
    const count = session.payload.dirty.length;
    const proceed = dialogs.confirmSaveBeforeExport(
      win,
      t('dialog.dirtyExport', { title: session.payload.title, count }),
    );
    if (!proceed) return { status: 'canceled', reason: 'dirty' };

    const saved = await runSave(tabId);
    if (saved.status !== 'ok') {
      return {
        status: 'error',
        code: saved.code ?? 'save/failed',
        message: t('export.saveFailed', { detail: saved.message }),
      };
    }
  }

  // check 读的是磁盘；走到这里快照与磁盘一致（刚存过），所以它描述的就是要导出的内容。
  const check = await checkWorkbook(createFileSystemStorage(), session.dir);
  if (check.summary.errors > 0) {
    return {
      status: 'blocked',
      code: 'check/errors',
      message: checkBlockedMessage(check.issues),
      issues: check.issues,
    };
  }

  const target = await dialogs.pickXlsxTarget(win, suggestedXlsxPath(session.dir));
  if (target === null) return { status: 'canceled', reason: 'path' };

  // 与 `sd export` 一致：已存在默认拒绝，要覆盖得显式确认。
  if (existsSync(target) && !dialogs.confirmOverwrite(win, target)) {
    return { status: 'canceled', reason: 'target-exists' };
  }

  try {
    const { bytes, sheets } = await exportBytesFromSnapshot(session.document.snapshot());
    await writeFile(target, bytes);
    return { status: 'ok', path: target, sheets };
  } catch (error) {
    return {
      status: 'error',
      code: error instanceof XlsxExportError ? error.reason : null,
      message: messageOf(error),
    };
  }
}

/* ------------------------------------------------------------------ 菜单 */

/** 最近项在原生菜单里的 id：`recent-item-0` …（e2e 靠它找到动态项）。 */
function recentMenuItemId(index: number): string {
  return `recent-item-${index}`;
}

/**
 * 「打开最近的」子菜单。列表是动态的：菜单本身每次列表变化都重建（`installApplicationMenu`），
 * 不缓存旧项——否则刚打开的工作簿不会出现在菜单里。
 */
function recentSubmenu(): MenuItemConstructorOptions {
  const entries = recent.list();
  const items: MenuItemConstructorOptions[] =
    entries.length === 0
      ? [{ label: t('menu.recentEmpty'), enabled: false }]
      : entries.map((entry, index) => ({
          id: recentMenuItemId(index),
          label: entry.name,
          toolTip: entry.path,
          click: () => {
            const focused = BrowserWindow.getFocusedWindow();
            void openRecent(entry.path, focused).then((outcome) => {
              if (outcome.status === 'ok') return;
              const win = focused !== null && !focused.isDestroyed() ? focused : null;
              if (win !== null) {
                if (outcome.status === 'missing') {
                  notice(win, STATUS_KINDS.recentMissing, 'warning', outcome.message);
                } else {
                  notice(win, STATUS_KINDS.recentOpenFailed, 'error', outcome.message);
                }
              }
            });
          },
        }));
  items.push({ type: 'separator' });
  items.push({
    id: 'recent-clear',
    label: t('menu.recentClear'),
    enabled: entries.length > 0,
    click: () => void clearRecentList(),
  });
  return { label: t('menu.recent'), submenu: items };
}

/** 只依赖渲染层状态（选区等）的命令菜单项：点击把命令 id 交回渲染层的同一份注册表。 */
function rendererCommandItem(command: CommandMeta): MenuItemConstructorOptions {
  return {
    id: command.id,
    label: t(command.titleKey),
    ...(command.shortcut === null ? {} : { accelerator: command.shortcut }),
    enabled: false,
    click: (_item, window) => {
      const win =
        window instanceof BrowserWindow && !window.isDestroyed()
          ? window
          : BrowserWindow.getFocusedWindow();
      if (win === null || win.isDestroyed()) return;
      win.webContents.send(IPC.commandRun, command.id);
    },
  };
}

function menuTemplate(): MenuItemConstructorOptions[] {
  const newWorkbook = commandById(COMMAND_ID.newWorkbook);
  const open = commandById(COMMAND_ID.open);
  const reload = commandById(COMMAND_ID.reload);
  const save = commandById(COMMAND_ID.save);
  const review = commandById(COMMAND_ID.review);
  const importXlsx = commandById(COMMAND_ID.importXlsx);
  const exportXlsx = commandById(COMMAND_ID.exportXlsx);

  const saveItem: MenuItemConstructorOptions = {
    id: save.id,
    label: t(save.titleKey),
    ...(save.shortcut === null ? {} : { accelerator: save.shortcut }),
    enabled: false,
    click: () => {
      const win = BrowserWindow.getFocusedWindow();
      const tabId = activeTabId(win);
      if (win === null || tabId === null) return;
      void runSave(tabId, { pushConflict: true }).then((outcome) => notice(win, noticeOf(outcome)));
    },
  };

  const fileMenu: MenuItemConstructorOptions[] = [
    {
      id: newWorkbook.id,
      label: t(newWorkbook.titleKey),
      ...(newWorkbook.shortcut === null ? {} : { accelerator: newWorkbook.shortcut }),
      click: () => {
        const win = BrowserWindow.getFocusedWindow() ?? targetWindow();
        void newWorkbookIn(win).then((outcome) => {
          if (win.isDestroyed()) return;
          // 菜单（含快捷键）发起时没有调用方接返回值：失败 / 新建成功都说一句。
          if (outcome.status === 'error') {
            notice(
              win,
              STATUS_KINDS.workbookNewFailed,
              'error',
              outcome.code === null
                ? outcome.message
                : t('common.codeMessage', { code: outcome.code, message: outcome.message }),
            );
          }
          if (outcome.status === 'ok') {
            notice(
              win,
              STATUS_KINDS.workbookNewDone,
              'success',
              t('menu.newDone', { title: outcome.snapshot.title }),
            );
          }
        });
      },
    },
    {
      id: open.id,
      label: t(open.titleKey),
      ...(open.shortcut === null ? {} : { accelerator: open.shortcut }),
      click: () => void openViaDialog(BrowserWindow.getFocusedWindow() ?? targetWindow()),
    },
    {
      // 工作区是"看整个项目"的入口：与「打开 workbook」并列，但不抢它的快捷键。
      id: 'workspace-open',
      label: t('menu.openWorkspace'),
      click: () => {
        const win = BrowserWindow.getFocusedWindow() ?? targetWindow();
        void openWorkspaceViaDialog(win, { notify: true });
      },
    },
    recentSubmenu(),
    {
      id: importXlsx.id,
      label: t(importXlsx.titleKey),
      click: () => {
        const win = BrowserWindow.getFocusedWindow();
        void beginImport(win).then((outcome) => {
          if (win === null || outcome.status === 'canceled') return;
          if (outcome.status === 'error') {
            notice(
              win,
              STATUS_KINDS.importFailed,
              'error',
              outcome.code === null
                ? outcome.message
                : t('common.codeMessage', { code: outcome.code, message: outcome.message }),
            );
            return;
          }
          // 菜单没有调用方接返回值：把计划推给渲染层，让它弹"改目录名"那一步。
          win.webContents.send(IPC.importPlan, outcome.request);
        });
      },
    },
    {
      id: exportXlsx.id,
      label: t(exportXlsx.titleKey),
      enabled: false,
      click: () => {
        const win = BrowserWindow.getFocusedWindow();
        const tabId = activeTabId(win);
        if (win === null || tabId === null) return;
        void runExport(tabId).then((outcome) => {
          notice(win, exportNotice(outcome));
        });
      },
    },
    saveItem,
    // 审阅是单独的入口，不改保存的默认行为；菜单点击把命令交给渲染层同一份注册表。
    rendererCommandItem(review),
    {
      id: reload.id,
      label: t(reload.titleKey),
      ...(reload.shortcut === null ? {} : { accelerator: reload.shortcut }),
      enabled: false,
      click: () => {
        const win = BrowserWindow.getFocusedWindow();
        const tabId = activeTabId(win);
        if (win === null || tabId === null) return;
        // 菜单（含快捷键）发起时没有调用方接返回值，结论得推回渲染层；
        // 被“有未保存改动”拦下是正常路径，不是错误，只是要让用户看见。
        void reloadTab(tabId).then((outcome) => {
          if (outcome.status === 'error') {
            notice(win, STATUS_KINDS.reloadFailed, 'error', outcome.message);
          }
          if (outcome.status === 'canceled' && outcome.reason === 'dirty') {
            notice(win, STATUS_KINDS.reloadCanceled, 'info', t('menu.reloadCanceledDirty'));
          }
        });
      },
    },
    { type: 'separator' },
    { role: 'quit', label: t('menu.quit') },
  ];

  // 自动保存开关（设置页也改同一份）＋语言单选＋设置页入口。
  fileMenu.splice(
    fileMenu.length - 1,
    0,
    { type: 'separator' },
    {
      id: 'auto-save',
      label: t('menu.autoSave'),
      type: 'checkbox',
      checked: settings.current().autoSave === true,
      click: () => toggleAutoSave(),
    },
    { type: 'separator' },
    {
      label: t('menu.language'),
      submenu: [
        {
          id: 'language-zh-CN',
          label: t('menu.langZh'),
          type: 'radio',
          checked: getLocale() === 'zh-CN',
          click: () => switchLocale('zh-CN'),
        },
        {
          id: 'language-en',
          label: t('menu.langEn'),
          type: 'radio',
          checked: getLocale() === 'en',
          click: () => switchLocale('en'),
        },
      ],
    },
    {
      label: t('menu.theme'),
      submenu: [
        {
          id: 'theme-system',
          label: t('menu.themeSystem'),
          type: 'radio',
          checked: currentThemePreference() === 'system',
          click: () => switchTheme('system'),
        },
        {
          id: 'theme-light',
          label: t('menu.themeLight'),
          type: 'radio',
          checked: currentThemePreference() === 'light',
          click: () => switchTheme('light'),
        },
        {
          id: 'theme-dark',
          label: t('menu.themeDark'),
          type: 'radio',
          checked: currentThemePreference() === 'dark',
          click: () => switchTheme('dark'),
        },
      ],
    },
    { type: 'separator' },
    // 设置页是渲染层浮层：与视图菜单里的命令一样，把 id 交回同一份命令注册表。
    rendererCommandItem(commandById(COMMAND_ID.settings)),
  );
  const undo = commandById(COMMAND_ID.undo);
  const redo = commandById(COMMAND_ID.redo);
  const editMenu: MenuItemConstructorOptions[] = [
    {
      id: undo.id,
      label: t(undo.titleKey),
      enabled: false,
      click: () => {
        const win = BrowserWindow.getFocusedWindow();
        const tabId = activeTabId(win);
        if (win === null || tabId === null) return;
        const outcome = runHistory(tabId, 'undo');
        notice(win, historyNotice(outcome));
      },
    },
    {
      id: redo.id,
      label: t(redo.titleKey),
      enabled: false,
      click: () => {
        const win = BrowserWindow.getFocusedWindow();
        const tabId = activeTabId(win);
        if (win === null || tabId === null) return;
        const outcome = runHistory(tabId, 'redo');
        notice(win, historyNotice(outcome));
      },
    },
    { type: 'separator' },
    rendererCommandItem(commandById(COMMAND_ID.find)),
    rendererCommandItem(commandById(COMMAND_ID.replace)),
    { type: 'separator' },
    // 排序是文档动作（进 dirty、进撤销栈），入口放在「编辑」而不是「视图」。
    rendererCommandItem(commandById(COMMAND_ID.sortAscending)),
    rendererCommandItem(commandById(COMMAND_ID.sortDescending)),
  ];
  const viewMenu: MenuItemConstructorOptions[] = [
    // 快捷键一览从命令元数据生成，入口本身也登记成一个命令（F1）。
    rendererCommandItem(commandById(COMMAND_ID.shortcuts)),
    rendererCommandItem(commandById(COMMAND_ID.goTo)),
    { type: 'separator' },
    // 筛选是渲染层的视图动作（打开面板、按列值临时隐藏行），与冻结同属「视图」菜单。
    rendererCommandItem(commandById(COMMAND_ID.filter)),
    { type: 'separator' },
    ...[COMMAND_ID.freezePanes, COMMAND_ID.unfreezePanes].map((id) =>
      rendererCommandItem(commandById(id)),
    ),
  ];
  const template: MenuItemConstructorOptions[] = [
    { label: t('menu.file'), submenu: fileMenu },
    { label: t('menu.edit'), submenu: editMenu },
    { label: t('menu.view'), submenu: viewMenu },
  ];
  if (isMac) template.unshift({ role: 'appMenu' });
  return template;
}

/**
 * 自动保存开关的**唯一**入口：菜单勾选项与设置页都走这里。
 *
 * 当场生效、原子写 `settings.json`（失败只记日志）；先写内存再重建菜单，
 * 勾选状态永远由设置决定（不依赖 Electron 自己 toggle 出来的那一份）。
 * 开启时给所有**现在就是脏**的会话各排一个 2s 窗口，不用等到下一次编辑。
 */
function applyAutoSaveSetting(next: boolean): void {
  if (settings.current().autoSave === next) {
    // 设置页点了一下但值没变（例如双击）：不重排窗口、不重复提示。
    installApplicationMenu();
    return;
  }
  autoSave.setEnabled(next);
  // `setAutoSave` 在第一个 await 之前就更新内存，所以紧接着重建菜单读到的是新值。
  void settings.setAutoSave(next).catch((error: unknown) => {
    console.error(`Failed to persist settings: ${messageOf(error)}`);
  });
  installApplicationMenu();
  for (const [tabId, session] of sessions) {
    if (next && session.payload.dirty.length > 0) autoSave.changed(tabId);
  }
  const win = BrowserWindow.getFocusedWindow();
  if (win !== null && !win.isDestroyed()) {
    notice(
      win,
      STATUS_KINDS.settingsAutoSave,
      'info',
      t(next ? 'menu.autoSaveOn' : 'menu.autoSaveOff'),
    );
  }
}

/** 菜单里的「自动保存」勾选项：翻转当前值再走上面那条入口。 */
function toggleAutoSave(): void {
  applyAutoSaveSetting(settings.current().autoSave !== true);
}

/** 当前主题偏好（读坏 / 缺省都回落 `system`）。 */
function currentThemePreference(): ThemePreference {
  return normalizeThemePreference(settings.current().theme ?? DEFAULT_THEME);
}

/** 设置页的只读事实（也是三个写入口的返回值）。工作区路径由 `getWorkspace()` 提供。 */
function settingsSnapshot(): SettingsSnapshot {
  return {
    autoSave: settings.current().autoSave === true,
    theme: currentThemePreference(),
    locale: getLocale(),
    version: app.getVersion(),
  };
}

ipcMain.handle(IPC.settingsGet, (): SettingsSnapshot => settingsSnapshot());

ipcMain.handle(IPC.settingsSetAutoSave, (_event, value: unknown): SettingsSnapshot => {
  if (typeof value === 'boolean') applyAutoSaveSetting(value);
  return settingsSnapshot();
});

ipcMain.handle(IPC.settingsSetLocale, (_event, value: unknown): SettingsSnapshot => {
  // 只认词表里的两种语言；认不出来就当没点，界面保持原样。
  if (isLocale(value)) switchLocale(value);
  return settingsSnapshot();
});

ipcMain.handle(IPC.settingsSetTheme, (_event, value: unknown): SettingsSnapshot => {
  // 只认三种偏好；认不出来就当没点，界面保持原样。
  if (isThemePreference(value)) switchTheme(value);
  return settingsSnapshot();
});

/**
 * 切换主题偏好的**唯一**入口：菜单单选与设置页都走这里。
 *
 * 只改外壳：nativeTheme（系统原生菜单 / 窗口）与推给所有窗口的主题偏好；渲染层换
 * `<html data-theme>` 上的 CSS 变量，不重建网格、不碰选区 / dirty / 撤销栈。
 * 写入 userData/settings.json（失败只记日志，本次会话的切换仍然生效）。
 */
function switchTheme(next: ThemePreference): void {
  if (currentThemePreference() === next) return;
  // setTheme 在第一个 await 之前就更新内存，所以紧接着重建菜单读到的是新值。
  const persisted = settings.setTheme(next);
  nativeTheme.themeSource = next;
  installApplicationMenu();
  for (const win of windows) {
    if (!win.isDestroyed()) win.webContents.send(IPC.themeChanged, next);
  }
  void persisted.catch((error: unknown) => {
    console.error(`Failed to persist settings: ${messageOf(error)}`);
  });
}

/**
 * 菜单里切换界面语言：当场换词表、重建原生菜单，并把新语言推给所有窗口。
 *
 * 不重载页面、不重建会话——渲染层只按新语言就地重渲染，未保存的改动与 dirty 原样保留。
 * 写入 userData/settings.json（失败只记日志，本次会话的切换仍然生效）。
 */
function switchLocale(next: Locale): void {
  if (getLocale() === next) return;
  setLocale(next);
  installApplicationMenu();
  for (const win of windows) {
    if (!win.isDestroyed()) win.webContents.send(IPC.localeChanged, next);
  }
  void settings.setLocale(next).catch((error: unknown) => {
    console.error(`Failed to persist settings: ${messageOf(error)}`);
  });
}

/**
 * 重建应用菜单。
 *
 * 菜单是静态模板 + 动态的「打开最近的」子菜单：列表一变就必须重建（`Menu.setApplicationMenu`），
 * 不能只在启动时建一次。重建之后可用状态要按当前聚焦窗口再刷一遍。
 */
function installApplicationMenu(): void {
  Menu.setApplicationMenu(Menu.buildFromTemplate(menuTemplate()));
  refreshMenuState();
}

/** 菜单项的可用状态跟着"当前聚焦窗口有没有 workbook / 有没有未保存改动"走。 */
function refreshMenuState(): void {
  const menu = Menu.getApplicationMenu();
  if (menu === null) return;
  const focused = BrowserWindow.getFocusedWindow();
  const context = contextOf(activeTabId(focused));
  for (const command of COMMANDS) {
    const item = menu.getMenuItemById(command.id);
    if (item !== null) item.enabled = command.isEnabled(context);
  }
}

/** 事务来自渲染层：形状只做最小校验（真正的校验在 `Document.apply`，它才认识每一条 op）。 */
function isTransaction(value: unknown): value is Transaction {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as { ops?: unknown };
  return Array.isArray(record.ops);
}

/** 渲染层同步来的视图状态只做形状校验：不认识的值直接丢掉（菜单保持保守的不可用）。 */
function isViewState(value: unknown): value is ViewState {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  const nullableString = (input: unknown): boolean => input === null || typeof input === 'string';
  const nullableInteger = (input: unknown): boolean =>
    input === null || (typeof input === 'number' && Number.isInteger(input));
  const nullableCount = (input: unknown): boolean =>
    input === null || (typeof input === 'number' && Number.isInteger(input) && input >= 0);
  return (
    nullableString(record.tabId) &&
    nullableString(record.sheet) &&
    nullableInteger(record.selectionRow) &&
    nullableInteger(record.selectionCol) &&
    nullableCount(record.freezeRows) &&
    nullableCount(record.freezeCols)
  );
}

/** 来自渲染层的 tabId：只接受非空字符串；认不出来就是"没有这个标签"，不落到任何会话上。 */
function tabIdOf(value: unknown): TabId | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

ipcMain.on(IPC.viewState, (event, state: unknown) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (win === null || !isViewState(state)) return;
  if (state.tabId !== null) viewStates.set(state.tabId, state);
  refreshMenuState();
});

/* ------------------------------------------------------------------ 标签 */

ipcMain.handle(IPC.getTabs, (event): TabList => {
  const win = BrowserWindow.fromWebContents(event.sender);
  return win === null ? { tabs: [], activeId: null } : tabList(win);
});

ipcMain.handle(IPC.getSnapshot, (event, tab: unknown): WorkbookSnapshot | null => {
  const tabId = tabIdOf(tab);
  const win = BrowserWindow.fromWebContents(event.sender);
  // 只给这个窗口自己的标签：跨窗口的 id 等于"没有这个标签"。
  if (tabId === null || win === null || tabWindow.get(tabId) !== win.id) return null;
  return sessionOfTab(tabId)?.payload ?? null;
});

ipcMain.handle(IPC.switchTab, (event, tab: unknown): OpenOutcome => {
  const tabId = tabIdOf(tab);
  const win = BrowserWindow.fromWebContents(event.sender);
  if (tabId === null || win === null || tabWindow.get(tabId) !== win.id) {
    return { status: 'error', message: t('error.noWorkbook') };
  }
  if (!activateTab(win, tabId)) {
    return { status: 'error', message: t('error.noWorkbook') };
  }
  const session = sessionOfTab(tabId);
  if (session === null) return { status: 'error', message: t('error.noWorkbook') };
  return { status: 'ok', tabId, snapshot: session.payload };
});

ipcMain.handle(IPC.closeTab, (_event, tab: unknown): CloseTabOutcome => {
  const tabId = tabIdOf(tab);
  if (tabId === null) return { status: 'error', message: t('error.noWorkbook') };
  return closeTab(tabId);
});

function isCloseTabsRequest(value: unknown): value is CloseTabsRequest {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record.tabId === 'string' && record.tabId !== '' && isTabCloseScope(record.scope);
}

ipcMain.handle(IPC.closeTabs, (event, request: unknown): CloseTabsOutcome => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (win === null || !isCloseTabsRequest(request)) {
    return { status: 'error', message: t('error.noWorkbook') };
  }
  if (tabWindow.get(request.tabId) !== win.id) {
    return { status: 'error', message: t('error.noWorkbook') };
  }
  return closeTabs(win, request.tabId, request.scope);
});

/* ------------------------------------------------------------------ 工作簿 */

ipcMain.handle(
  IPC.newWorkbook,
  (event): Promise<NewWorkbookOutcome> =>
    newWorkbookIn(BrowserWindow.fromWebContents(event.sender)),
);

ipcMain.handle(IPC.open, (event) => openViaDialog(BrowserWindow.fromWebContents(event.sender)));

ipcMain.handle(
  IPC.dropOpen,
  (event, paths: unknown): Promise<DroppedOpenOutcome> =>
    openDroppedPathsIn(BrowserWindow.fromWebContents(event.sender), droppedPathsOf(paths)),
);

// 测试钩子（只给 e2e）：Playwright 造不出带本地路径的 File，没法走真实 drop；只在
// SHEETDOWN_E2E=1 时注册，与上面的产品通道共用同一个 `openDroppedPathsIn`。
if (isE2E) {
  ipcMain.handle(
    IPC.e2eDroppedPaths,
    (event, paths: unknown): Promise<DroppedOpenOutcome> =>
      openDroppedPathsIn(BrowserWindow.fromWebContents(event.sender), droppedPathsOf(paths)),
  );
}

ipcMain.handle(IPC.recentList, (): Promise<readonly RecentItem[]> => recentItems());

ipcMain.handle(IPC.recentOpen, (event, target: unknown): Promise<RecentOpenOutcome> => {
  if (typeof target !== 'string' || target.trim() === '') {
    return Promise.resolve({
      status: 'error',
      message: t('ipc.recentInvalid'),
    });
  }
  return openRecent(target, BrowserWindow.fromWebContents(event.sender));
});

ipcMain.handle(
  IPC.recentRemove,
  async (_event, target: unknown): Promise<readonly RecentItem[]> => {
    if (typeof target === 'string' && target.trim() !== '') {
      await recent.remove(target);
      await refreshRecentSurfaces();
    }
    return recentItems();
  },
);

/* ------------------------------------------------------------------ 工作区 */

ipcMain.handle(IPC.workspaceGet, (): Promise<WorkspaceState> => workspace.getState());

ipcMain.handle(
  IPC.workspacePick,
  (event): Promise<WorkspacePickOutcome> =>
    openWorkspaceViaDialog(BrowserWindow.fromWebContents(event.sender), { notify: false }),
);

ipcMain.handle(IPC.workspaceList, (_event, dir: unknown): Promise<WorkspaceChildrenOutcome> => {
  if (typeof dir !== 'string' || dir.trim() === '') {
    return Promise.resolve({
      status: 'error',
      code: 'outside',
      message: t('workspace.invalidPath'),
    });
  }
  return workspace.list(dir);
});

ipcMain.handle(
  IPC.workspaceOpenWorkbook,
  (event, target: unknown): Promise<WorkspaceOpenBookOutcome> => {
    if (typeof target !== 'string' || target.trim() === '') {
      return Promise.resolve({ status: 'error', message: t('workspace.invalidPath') });
    }
    return openWorkspaceWorkbook(BrowserWindow.fromWebContents(event.sender), target);
  },
);

ipcMain.handle(IPC.workspaceCopyPath, (_event, target: unknown): boolean => {
  if (typeof target !== 'string' || target === '') return false;
  try {
    clipboard.writeText(target);
    return true;
  } catch {
    return false;
  }
});

ipcMain.handle(IPC.copyText, (_event, text: unknown): boolean => {
  if (typeof text !== 'string' || text === '') return false;
  try {
    clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
});

ipcMain.handle(
  IPC.workspaceCreateFolder,
  (_event, parentDir: unknown, name: unknown): Promise<WorkspaceCreateOutcome> => {
    if (typeof parentDir !== 'string' || typeof name !== 'string') {
      return Promise.resolve({
        status: 'error',
        code: 'invalid-argument',
        message: t('workspace.invalidArgument'),
      });
    }
    return runWorkspaceCreate('folder', parentDir, name);
  },
);

ipcMain.handle(
  IPC.workspaceCreateWorkbook,
  (_event, parentDir: unknown, name: unknown): Promise<WorkspaceCreateOutcome> => {
    if (typeof parentDir !== 'string' || typeof name !== 'string') {
      return Promise.resolve({
        status: 'error',
        code: 'invalid-argument',
        message: t('workspace.invalidArgument'),
      });
    }
    return runWorkspaceCreate('workbook', parentDir, name);
  },
);

ipcMain.handle(
  IPC.workspaceRename,
  (_event, target: unknown, newName: unknown): Promise<WorkspaceRenameOutcome> => {
    if (typeof target !== 'string' || target === '' || typeof newName !== 'string') {
      return Promise.resolve({
        status: 'error',
        code: 'invalid-argument',
        message: t('workspace.invalidArgument'),
      });
    }
    return runWorkspaceRename(target, newName);
  },
);

/**
 * 刷新按钮：重读根目录并推给所有窗口（索引经 `broadcastWorkspace` 失效重建）。
 * 与树的自刷新共用一条路径，渲染层只需要一次调用。
 */
ipcMain.handle(IPC.workspaceRefresh, (): Promise<WorkspaceState> => broadcastWorkspaceRefresh());

ipcMain.handle(IPC.workspaceIndexGet, (): WorkspaceIndexState => workspaceIndex.getState());

/** 搜索参数只认纯值；渲染层传错形状时给一句人话，不把异常栈穿过 IPC。 */
function workspaceSearchRequestOf(value: unknown): WorkspaceSearchRequest | null {
  if (typeof value !== 'object' || value === null) return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.requestId !== 'string' || raw.requestId === '') return null;
  if (typeof raw.query !== 'string') return null;
  if (typeof raw.caseSensitive !== 'boolean' || typeof raw.wholeCell !== 'boolean') return null;
  return {
    requestId: raw.requestId,
    query: raw.query,
    caseSensitive: raw.caseSensitive,
    wholeCell: raw.wholeCell,
  };
}

ipcMain.handle(IPC.workspaceSearch, (event, payload: unknown): Promise<WorkspaceSearchResult> => {
  const request = workspaceSearchRequestOf(payload);
  if (request === null) {
    return Promise.resolve({
      requestId: '',
      status: 'error',
      hits: [],
      total: 0,
      truncated: false,
      limit: 0,
      scanTruncated: false,
      scanLimit: 0,
      scannedWorkbooks: 0,
      scannedFiles: 0,
      skipped: [],
      message: t('workspaceSearch.invalidRequest'),
    });
  }
  const sender = event.sender;
  return workspaceSearch.search(workspace.currentPath(), request, (progress) => {
    if (!sender.isDestroyed()) sender.send(IPC.workspaceSearchProgress, progress);
  });
});

ipcMain.handle(IPC.workspaceSearchCancel, (_event, requestId: unknown): void => {
  if (typeof requestId === 'string' && requestId !== '') workspaceSearch.cancel(requestId);
});

ipcMain.handle(IPC.reload, (_event, tab: unknown): Promise<OpenOutcome> => {
  const tabId = tabIdOf(tab);
  if (tabId === null) {
    return Promise.resolve({ status: 'error', message: t('error.noWorkbook') });
  }
  return reloadTab(tabId);
});

ipcMain.handle(IPC.importXlsx, (event) => beginImport(BrowserWindow.fromWebContents(event.sender)));

ipcMain.handle(IPC.importConfirm, (event, request: unknown): Promise<ImportOutcome> => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!isImportRequest(request)) {
    return Promise.resolve({
      status: 'error',
      code: 'invalid-request',
      message: t('ipc.importInvalid'),
    });
  }
  return runImport(win, request);
});

ipcMain.handle(IPC.importUpdateConfirm, (event, request: unknown): Promise<ImportUpdateOutcome> => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!isUpdateConfirmRequest(request)) {
    return Promise.resolve({
      status: 'error',
      code: 'invalid-request',
      message: t('ipc.importUpdateInvalid'),
    });
  }
  return runImportUpdate(win, request);
});

ipcMain.handle(IPC.importReport, (_event, tab: unknown): ImportSummary | null => {
  const tabId = tabIdOf(tab);
  const session = sessionOfTab(tabId);
  if (session === null) return null;
  const key = dirKey(session.dir);
  const summary = importReports.get(key);
  if (summary === undefined) return null;
  // 一次性结论：取走就删，避免"关掉再打开"时凭空冒出一份旧的丢弃报告。
  importReports.delete(key);
  return summary;
});

ipcMain.handle(IPC.exportXlsx, (_event, tab: unknown): Promise<ExportOutcome> => {
  const tabId = tabIdOf(tab);
  if (tabId === null) {
    return Promise.resolve({ status: 'error', code: null, message: t('error.noWorkbook') });
  }
  return runExport(tabId);
});

ipcMain.handle(IPC.apply, (_event, tab: unknown, transaction: unknown): ApplyOutcome => {
  const tabId = tabIdOf(tab);
  const session = sessionOfTab(tabId);
  if (tabId === null || session === null) {
    return { status: 'error', message: t('error.noWorkbook') };
  }
  if (!isTransaction(transaction)) {
    return { status: 'error', message: t('ipc.transactionInvalid') };
  }
  const result = applyTransaction(session, transaction);
  if (!result.ok) {
    return { status: 'rejected', problems: result.problems };
  }
  // 未保存状态变了：1s 后落草稿（干净了就删），自动保存重新计时。
  drafts.changed(session);
  autoSave.changed(tabId);
  publish(tabId);
  if (session.payload.dirty.length > 0) session.live.request();
  return { status: 'ok', snapshot: session.payload, warnings: result.warnings };
});

ipcMain.handle(IPC.undo, (_event, tab: unknown): HistoryOutcome => {
  const tabId = tabIdOf(tab);
  if (tabId === null) {
    return { status: 'error', direction: 'undo', snapshot: null, message: t('error.noWorkbook') };
  }
  return runHistory(tabId, 'undo');
});

ipcMain.handle(IPC.redo, (_event, tab: unknown): HistoryOutcome => {
  const tabId = tabIdOf(tab);
  if (tabId === null) {
    return { status: 'error', direction: 'redo', snapshot: null, message: t('error.noWorkbook') };
  }
  return runHistory(tabId, 'redo');
});

/** 冲突面板的选择表：只接受 `ours` / `theirs`（不认识的边直接拒，不猜）。 */
function isMergeChoices(value: unknown): value is Record<string, MergeSide> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  return Object.values(value as Record<string, unknown>).every(
    (side) => side === 'ours' || side === 'theirs',
  );
}

ipcMain.handle(IPC.save, (_event, tab: unknown): Promise<SaveOutcome> => {
  const tabId = tabIdOf(tab);
  if (tabId === null) {
    return Promise.resolve({
      status: 'error',
      snapshot: null,
      message: t('error.noWorkbook'),
      code: null,
    });
  }
  // 两种发起方式（渲染层命令 / 菜单快捷键）要拿到同一个面板：冲突一律推送，
  // 渲染层只在一个地方 `onSaveConflict()` 里开面板，不各写一遍。
  return runSave(tabId, { pushConflict: true });
});

/**
 * 保存前审阅：只比较内存里的快照与 baseline（`Document.review()`），
 * **不读盘、不写盘、不 publish 快照、不动 dirty / revision / 撤销栈**。
 */
ipcMain.handle(IPC.review, (_event, tab: unknown): ReviewOutcome => {
  const session = sessionOfTab(tabIdOf(tab));
  if (session === null) {
    return { status: 'error', message: t('error.noWorkbook') };
  }
  return { status: 'ok', model: session.document.review() };
});

/**
 * 磁盘外部改动的行级 diff（只读）：复用 `Document.externalDiff()`（与 `checkExternal()`
 * 同一份 `diffSnapshots` 结果 + 上下文），**不写盘、不改状态、不产生事务**。
 */
ipcMain.handle(IPC.externalDiff, async (_event, tab: unknown): Promise<ExternalDiffOutcome> => {
  const session = sessionOfTab(tabIdOf(tab));
  if (session === null) {
    return { status: 'error', message: t('error.noWorkbook') };
  }
  try {
    return { status: 'ok', model: await session.document.externalDiff() };
  } catch (error) {
    return { status: 'error', message: messageOf(error) };
  }
});

/* ------------------------------------------------------------------ 崩溃草稿 */

/** 恢复 / 查看差异 / 丢弃都只作用于**指定标签**；没有标签就是一句人话，不落到隐式会话上。 */
function draftTabOf(tab: unknown): TabId | null {
  const tabId = tabIdOf(tab);
  return sessionOfTab(tabId) === null ? null : tabId;
}

ipcMain.handle(IPC.draftRestore, async (_event, tab: unknown): Promise<DraftOutcome> => {
  const tabId = draftTabOf(tab);
  if (tabId === null) return { status: 'error', message: t('error.noWorkbook') };
  try {
    return await runRestoreDraft(tabId);
  } catch (error) {
    return { status: 'error', message: messageOf(error) };
  }
});

ipcMain.handle(IPC.draftReview, async (_event, tab: unknown): Promise<ReviewOutcome> => {
  const tabId = draftTabOf(tab);
  if (tabId === null) return { status: 'error', message: t('error.noWorkbook') };
  try {
    return await runReviewDraft(tabId);
  } catch (error) {
    return { status: 'error', message: messageOf(error) };
  }
});

ipcMain.handle(IPC.draftDiscard, async (_event, tab: unknown): Promise<DraftOutcome> => {
  const tabId = draftTabOf(tab);
  if (tabId === null) return { status: 'error', message: t('error.noWorkbook') };
  try {
    return await runDiscardDraft(tabId);
  } catch (error) {
    return { status: 'error', message: messageOf(error) };
  }
});

ipcMain.handle(
  IPC.resolveMerge,
  async (_event, tab: unknown, choices: unknown): Promise<MergeOutcome> => {
    const tabId = tabIdOf(tab);
    const session = sessionOfTab(tabId);
    if (tabId === null || session === null) {
      return { status: 'error', snapshot: null, message: t('error.noWorkbook'), code: null };
    }
    if (!isMergeChoices(choices)) {
      return {
        status: 'error',
        snapshot: session.payload,
        message: t('ipc.mergeChoicesInvalid'),
        code: 'save/conflict',
      };
    }
    return runResolveMerge(tabId, choices);
  },
);

ipcMain.handle(IPC.resolveReload, (_event, tab: unknown): Promise<ResolveReloadOutcome> => {
  const tabId = tabIdOf(tab);
  if (tabId === null) {
    return Promise.resolve({ status: 'error', message: t('error.noWorkbook'), code: null });
  }
  return runResolveReload(tabId);
});

ipcMain.handle(IPC.resolveKeepMine, (_event, tab: unknown): Promise<SaveOutcome> => {
  const tabId = tabIdOf(tab);
  if (tabId === null) {
    return Promise.resolve({
      status: 'error',
      snapshot: null,
      message: t('error.noWorkbook'),
      code: null,
    });
  }
  return runKeepMine(tabId);
});

void app.whenReady().then(async () => {
  // 先读最近列表与设置再定语言、建菜单：读坏了都当默认值（`load()` 自己兜底），不影响启动。
  await recent.load();
  await settings.load();
  // 自动保存默认关；只有设置里显式 true 才开。过期的草稿在后台清掉（失败只记日志）。
  autoSave.setEnabled(settings.current().autoSave === true);
  void drafts.prune();
  // 上次的工作区只恢复目录树，**不自动打开任何 workbook**：启动后仍然停在欢迎 / 空状态。
  workspace.restore(settings.current().workspace ?? null);
  // 索引在后台建：用户第一次按 Ctrl+P 时多半已经建好，没建好也有「正在索引…」。
  workspaceIndex.setRoot(settings.current().workspace ?? null);
  setLocale(
    resolveLocale({
      env: process.env.SHEETDOWN_LOCALE,
      setting: settings.current().locale,
      system: app.getLocale(),
    }),
  );
  nativeTheme.themeSource = currentThemePreference();
  ipcMain.on(IPC.localeGet, (event) => {
    event.returnValue = getLocale();
  });
  ipcMain.on(IPC.themeGet, (event) => {
    event.returnValue = currentThemePreference();
  });
  // preload 用它决定要不要挂 e2e 专用的拖放钩子；产品模式恒为 false。
  ipcMain.on(IPC.e2eMode, (event) => {
    event.returnValue = isE2E;
  });
  installApplicationMenu();
  // 更新是主进程独占的：渲染层只发命令、看状态，没有 require electron-updater 的入口。
  // 安装前的脏闸检查所有标签的未保存改动；取消 / 保存失败都不会调 quitAndInstall。
  registerUpdaterIpc(createUpdateRuntime(app.getVersion(), { beforeInstall: beforeInstallGate }));
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (!isMac) app.quit();
});

// 监听句柄要显式关掉：Windows 上不关会让进程多留一小会儿（测试里尤其明显）。
app.on('will-quit', () => {
  workspaceIndex.close();
  workspaceSearch.close();
  workspace.close();
  externalWatch.close();
});
