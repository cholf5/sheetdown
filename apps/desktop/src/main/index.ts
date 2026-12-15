/**
 * Electron 主进程：窗口、菜单、IPC、会话。
 *
 * 四条边界：
 * 1. **一个窗口一个 workbook**，不做标签页；同一个目录再打开一次就聚焦已有窗口。
 *    唯一例外是**导入**：它永远开新窗口，当前窗口的 workbook 不动（导入不能盖住谁）。
 * 2. 渲染层不碰 fs：打开 / 重载 / 事务 / 保存 / 导入 / 导出全在这里做，只把纯 JSON 快照与结论发过去。
 * 3. 菜单从共享的命令元数据生成，标题与快捷键没有第二份。
 * 4. **有未保存改动就不默默丢**：关窗、重新加载、导出都先问一句，取消就什么都不做。
 *    导出还要求"先存再导"——导出的是当前快照，不是盘上那份旧内容。
 */
import { existsSync, mkdirSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { MergeSide, SaveResult, Transaction } from '@sheetdown/model';
import { XlsxExportError } from '@sheetdown/model';
import {
  checkWorkbook,
  createFileSystemStorage,
  DocumentOpenError,
  ReconcileChoiceError,
  unitKey,
} from '@sheetdown/workbook';
import { app, BrowserWindow, ipcMain, Menu, type MenuItemConstructorOptions } from 'electron';
import {
  COMMAND_ID,
  COMMANDS,
  type CommandContext,
  type CommandMeta,
  commandById,
} from '../shared/commands.js';
import { getLocale, type Locale, resolveLocale, setLocale, t } from '../shared/i18n/index.js';
import {
  type ApplyOutcome,
  type ExportOutcome,
  type HistoryOutcome,
  type ImportOutcome,
  type ImportPlanOutcome,
  type ImportRequest,
  type ImportSummary,
  IPC,
  type MergeOutcome,
  type NewWorkbookOutcome,
  type Notice,
  type OpenOutcome,
  type RecentItem,
  type RecentOpenOutcome,
  type ResolveReloadOutcome,
  type ReviewOutcome,
  type SaveConflict,
  type SaveOutcome,
  type SaveSummary,
  type ViewState,
  type WorkbookSnapshot,
} from '../shared/ipc.js';
import { createDialogs, type Dialogs } from './dialogs.js';
import { checkBlockedMessage, exportBytesFromSnapshot, suggestedXlsxPath } from './export-xlsx.js';
import { defaultDirectoryName, importXlsxToWorkbook } from './import-xlsx.js';
import { CreateWorkbookError, createWorkbookDir, DEFAULT_WORKBOOK_NAME } from './new-workbook.js';
import { createRecentStore, directoryExists, probeRecent, RECENT_FILE_NAME } from './recent.js';
import {
  applyTransaction,
  loadSession,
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

/** 窗口 id → 会话。窗口关掉就随之消失（没有全局"当前 workbook"）。 */
const sessions = new Map<number, WorkbookSession>();
/** 窗口 id → 渲染层同步来的视图状态（选区左上格 / 当前表冻结值）。 */
const viewStates = new Map<number, ViewState>();
const windowByDir = new Map<string, BrowserWindow>();
const windows = new Set<BrowserWindow>();

/**
 * 导入出来的窗口 → 那份丢弃报告（key 是 workbook 目录）。
 *
 * 放在目录上而不是窗口 id 上：新窗口的 id 在 `createWindow()` 之后才有，而报告在写盘成功时
 * 就已经知道了。渲染层挂载时按自己会话的目录取一次，取完即删（一次性结论，不是持久状态）。
 */
const importReports = new Map<string, ImportSummary>();

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sessionOf(win: BrowserWindow | null): WorkbookSession | null {
  if (win === null) return null;
  return sessions.get(win.id) ?? null;
}

function dirKey(dir: string): string {
  return path.resolve(dir);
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
async function openRecent(dir: string): Promise<RecentOpenOutcome> {
  if (!(await directoryExists(dir))) {
    await recent.remove(dir);
    await refreshRecentSurfaces();
    return { status: 'missing', message: t('notice.recentMissing', { dir }) };
  }
  const opened = await openDir(dir);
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
  if (win !== null) notice(win, 'info', t('notice.recentCleared'));
}

function contextOf(session: WorkbookSession | null, view?: ViewState): CommandContext {
  const matched =
    session !== null && view !== undefined && view.dir === session.dir ? view : undefined;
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

/** 标题带未保存标记：`fixture-book • — Sheetdown`。标记只有一个来源——`dirtyUnits()`。 */
function windowTitle(payload: WorkbookSnapshot): string {
  return `${payload.title}${payload.dirty.length > 0 ? ' •' : ''} — Sheetdown`;
}

function sendSnapshot(win: BrowserWindow, session: WorkbookSession): void {
  if (win.isDestroyed()) return;
  win.webContents.send(IPC.snapshotChanged, session.payload);
}

/** 快照变了之后要一起更新的三样：标题、渲染层、菜单可用状态。 */
function publish(win: BrowserWindow, session: WorkbookSession): void {
  if (win.isDestroyed()) return;
  win.setTitle(windowTitle(session.payload));
  sendSnapshot(win, session);
  refreshMenuState();
}

function notice(win: BrowserWindow, level: Notice['level'], message: string): void {
  if (win.isDestroyed()) return;
  win.webContents.send(IPC.notice, { level, message });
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
  // 标题只由会话快照决定（`workbook • — Sheetdown`）。不拦这一下的话，渲染层
  // `<title>` 会把刚设好的标题盖回“Sheetdown”——导入开新窗口时最明显。
  win.on('page-title-updated', (event) => event.preventDefault());
  win.on('focus', refreshMenuState);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.on('close', (event) => {
    const session = sessionOf(win);
    if (session === null || session.payload.dirty.length === 0) return;
    const count = session.payload.dirty.length;
    const discard = dialogs.confirmDiscard(
      win,
      t('dialog.dirtyClose', { title: session.payload.title, count }),
    );
    if (!discard) event.preventDefault();
  });
  win.on('closed', () => {
    const session = sessions.get(win.id);
    if (session !== undefined) {
      session.live.unbind();
      windowByDir.delete(dirKey(session.dir));
    }
    sessions.delete(win.id);
    viewStates.delete(win.id);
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

/** 优先用"空窗口"：当前聚焦的窗口还没打开东西就用它，否则新开一个。 */
function targetWindow(): BrowserWindow {
  const focused = BrowserWindow.getFocusedWindow();
  if (focused !== null && !sessions.has(focused.id)) return focused;
  for (const win of windows) {
    if (!sessions.has(win.id)) return win;
  }
  return createWindow();
}

function bind(win: BrowserWindow, session: WorkbookSession): void {
  const previous = sessions.get(win.id);
  if (previous !== undefined) {
    previous.live.unbind();
    if (dirKey(previous.dir) !== dirKey(session.dir)) {
      windowByDir.delete(dirKey(previous.dir));
    }
  }
  sessions.set(win.id, session);
  // 编辑期间的诊断：300ms 防抖后按当前快照重算，再走同一条 publish（标题 / 菜单也一起更新）。
  session.live.bind({
    compute: () => refreshLiveDiagnostics(session),
    publish: () => publish(win, session),
  });
  windowByDir.set(dirKey(session.dir), win);
  publish(win, session);
}

interface OpenedAt {
  readonly outcome: OpenOutcome;
  /** 拿到工作簿的窗口；`outcome` 不是 `ok` 时为 `null` */
  readonly win: BrowserWindow | null;
}

/**
 * 打开一个目录。`alwaysNewWindow` 只有导入用：它必须**另开一个窗口**，当前窗口的 workbook 不动。
 * 新窗口与普通打开走同一条路径（同一个 `loadSession` / `bind` / `publish`），标题、侧栏、诊断都一样。
 */
async function openDir(
  dir: string,
  options: { alwaysNewWindow?: boolean } = {},
): Promise<OpenedAt> {
  const key = dirKey(dir);
  const existing = windowByDir.get(key);
  if (existing !== undefined && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore();
    existing.show();
    existing.focus();
    const session = sessionOf(existing);
    if (session !== null) {
      // 再次打开同一个目录也算一次"打开"：更新时间并提到最近列表顶部。
      await rememberWorkbook(session.dir);
      sendSnapshot(existing, session);
      return { outcome: { status: 'ok', snapshot: session.payload }, win: existing };
    }
  }

  let loaded: WorkbookSession;
  try {
    loaded = await loadSession(dir);
  } catch (error) {
    return { outcome: { status: 'error', message: messageOf(error) }, win: null };
  }

  const win = options.alwaysNewWindow === true ? createWindow() : targetWindow();
  // 先落最近列表再 bind：界面看到 workbook 时，列表这件事已经写完了（e2e 直读磁盘不赌时序）。
  await rememberWorkbook(loaded.dir);
  bind(win, loaded);
  return { outcome: { status: 'ok', snapshot: loaded.payload }, win };
}

async function openViaDialog(parent: BrowserWindow | null): Promise<OpenOutcome> {
  const dir = await dialogs.pickWorkbookDir(parent);
  if (dir === null) return { status: 'canceled' };
  return (await openDir(dir)).outcome;
}

/** 新建时的默认位置：用户的文档目录下叫 `untitled`。真正的名字由保存框里的输入决定。 */
function defaultNewWorkbookPath(): string {
  return path.join(app.getPath('documents'), DEFAULT_WORKBOOK_NAME);
}

/**
 * 新建一个 workbook，并在**发起窗口**里打开它。
 *
 * 与"打开"的差别只有一条：打开另一个目录会另开窗口（当前窗口的 workbook 不动），
 * 而新建是"换掉手上这份文档"——所以有未保存改动时先问一句，取消就一个目录都不建。
 *
 * 目录语义全部交给 `createWorkbookDir` / `writeWorkbook`：不存在就建、空目录允许、
 * 非空或是一个文件就拒且零写入。写完之后走同一条 `loadSession` / `bind` / `publish`，
 * 标题、侧栏、诊断与普通打开完全一致。
 */
async function newWorkbookIn(win: BrowserWindow | null): Promise<NewWorkbookOutcome> {
  if (win === null || win.isDestroyed()) {
    return { status: 'error', code: null, message: t('error.noNewWindow') };
  }

  const session = sessionOf(win);
  if (session !== null && session.payload.dirty.length > 0) {
    const count = session.payload.dirty.length;
    const discard = dialogs.confirmDiscard(
      win,
      t('dialog.dirtyNew', { title: session.payload.title, count }),
    );
    if (!discard) return { status: 'canceled', reason: 'dirty' };
  }

  const target = await dialogs.pickNewWorkbookPath(win, defaultNewWorkbookPath());
  if (target === null) return { status: 'canceled', reason: 'path' };
  // 对话框期间窗口可能被关掉：不要再往一个死窗口上 bind。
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

  // 新建成功也是一次成功载入：与打开 / 导入一样进最近列表。
  await rememberWorkbook(loaded.dir);
  bind(win, loaded);
  return { status: 'ok', snapshot: loaded.payload };
}

/**
 * 重新加载。**有未保存改动就先问一句**：`reload` 是"整份重读磁盘"，等于把内存里的改动扔掉，
 * 那是用户最不希望默默发生的一件事。
 */
async function reloadWindow(win: BrowserWindow | null): Promise<OpenOutcome> {
  const session = sessionOf(win);
  if (win === null || session === null) {
    return { status: 'error', message: t('error.noWorkbook') };
  }
  if (session.payload.dirty.length > 0) {
    const count = session.payload.dirty.length;
    const discard = dialogs.confirmDiscard(
      win,
      t('dialog.dirtyReload', { title: session.payload.title, count }),
    );
    if (!discard) return { status: 'canceled', reason: 'dirty' };
  }

  let loaded: WorkbookSession;
  try {
    loaded = await loadSession(session.dir);
  } catch (error) {
    return { status: 'error', message: messageOf(error) };
  }
  bind(win, loaded);
  return { status: 'ok', snapshot: loaded.payload };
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
 * 一次保存。
 *
 * 冲突时把单元清单推给渲染层（`IPC.saveConflict`）：不管保存是渲染层命令还是菜单快捷键
 * 发起的，面板都在同一个地方打开。导出路径不推（它会自己报“保存没成功，导出已中止”）。
 */
async function runSave(
  win: BrowserWindow,
  session: WorkbookSession,
  options: { readonly pushConflict?: boolean } = {},
): Promise<SaveOutcome> {
  let detail: Awaited<ReturnType<typeof saveSession>>;
  try {
    detail = await saveSession(session);
  } catch (error) {
    return { status: 'error', snapshot: session.payload, message: messageOf(error), code: null };
  }

  publish(win, session);
  const outcome = saveOutcomeOf(session, detail);
  if (outcome.status === 'conflict' && options.pushConflict === true) {
    win.webContents.send(IPC.saveConflict, outcome.conflict);
  }
  return outcome;
}

/** 撤销 / 重做一步：主进程唯一栈 → Document 快照恢复 → 推新快照。 */
function runHistory(
  win: BrowserWindow,
  session: WorkbookSession,
  direction: 'undo' | 'redo',
): HistoryOutcome {
  try {
    const snapshot = direction === 'undo' ? undoSession(session) : redoSession(session);
    if (snapshot === null) {
      return { status: 'empty', direction, snapshot: session.payload };
    }
    publish(win, session);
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

/** 菜单（没有调用方接返回值）发起撤销 / 重做时补一句人话。 */
function historyNotice(outcome: HistoryOutcome): Notice {
  if (outcome.status === 'ok') {
    return {
      level: 'info',
      message: outcome.direction === 'undo' ? t('history.undone') : t('history.redone'),
    };
  }
  if (outcome.status === 'empty') {
    return {
      level: 'info',
      message: outcome.direction === 'undo' ? t('history.nothingUndo') : t('history.nothingRedo'),
    };
  }
  return { level: 'error', message: outcome.message };
}

/** “保留本地（覆盖磁盘）”：同一条保存路径，只跳过冲突闸门。 */
async function runKeepMine(win: BrowserWindow, session: WorkbookSession): Promise<SaveOutcome> {
  let detail: Awaited<ReturnType<typeof saveSession>>;
  try {
    detail = await saveSession(session, { force: true });
  } catch (error) {
    return { status: 'error', snapshot: session.payload, message: messageOf(error), code: null };
  }
  publish(win, session);
  return saveOutcomeOf(session, detail);
}

/**
 * 冲突面板的“确认”：按单元调和，然后**直接接着保存**（选过的边就是下一单要写的东西）。
 *
 * 漏选一个结果不等的单元 -> `ReconcileChoiceError`，没有任何状态变化、一个字节不写。
 */
async function runResolveMerge(
  win: BrowserWindow,
  session: WorkbookSession,
  choices: Readonly<Record<string, MergeSide>>,
): Promise<MergeOutcome> {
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
  publish(win, session);

  let detail: Awaited<ReturnType<typeof saveSession>>;
  try {
    detail = await saveSession(session);
  } catch (error) {
    return { status: 'error', snapshot: session.payload, message: messageOf(error), code: null };
  }
  publish(win, session);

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
}

/** “重新加载（丢弃本地）”：整份重读磁盘 → Ready(clean)。 */
async function runResolveReload(
  win: BrowserWindow,
  session: WorkbookSession,
): Promise<ResolveReloadOutcome> {
  try {
    await reloadSession(session);
  } catch (error) {
    return {
      status: 'error',
      message: messageOf(error),
      code: error instanceof DocumentOpenError ? error.code : null,
    };
  }
  publish(win, session);
  return { status: 'ok', snapshot: session.payload };
}

function noticeOf(outcome: SaveOutcome): Notice {
  if (outcome.status === 'ok') {
    const parts = [t('save.noticeSaved', { count: outcome.summary.written.length })];
    if (outcome.summary.absorbed.length > 0) {
      parts.push(t('save.noticeAbsorbed', { count: outcome.summary.absorbed.length }));
    }
    return { level: 'info', message: parts.join(t('common.sentenceSep')) };
  }
  return {
    level: 'error',
    message:
      outcome.code === null
        ? outcome.message
        : t('common.codeMessage', { code: outcome.code, message: outcome.message }),
  };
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
 * 第二步：写一棵新目录，然后在**新窗口**里用普通打开路径打开它。
 *
 * 当前窗口不 bind、不 reload、不动快照——导入不可能盖住谁的 workbook。
 * 写盘失败（目标非空 / 容量超限 / sheet 名非法）时一个字节也没写，把 code 与一句人话交回去。
 */
async function runImport(
  win: BrowserWindow | null,
  request: ImportRequest,
): Promise<ImportOutcome> {
  if (win === null) {
    return { status: 'error', code: null, message: t('import.noWindow') };
  }

  let outcome: ImportOutcome;
  try {
    outcome = await importXlsxToWorkbook(request);
  } catch (error) {
    return { status: 'error', code: null, message: messageOf(error) };
  }
  if (outcome.status !== 'ok') return outcome;

  importReports.set(dirKey(outcome.summary.dir), outcome.summary);
  const opened = await openDir(outcome.summary.dir, { alwaysNewWindow: true });
  if (opened.outcome.status !== 'ok' || opened.win === null) {
    const detail =
      opened.outcome.status === 'error' ? opened.outcome.message : t('import.unknownReason');
    return {
      status: 'error',
      code: 'open-failed',
      message: t('import.openFailed', { dir: outcome.summary.dir, detail }),
    };
  }

  notice(win, 'info', t('import.done', { dir: outcome.summary.dir }));
  return outcome;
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

function exportNotice(outcome: ExportOutcome): Notice {
  if (outcome.status === 'ok') {
    return {
      level: 'info',
      message: t('export.noticeDone', { count: outcome.sheets.length, path: outcome.path }),
    };
  }
  if (outcome.status === 'canceled') {
    if (outcome.reason === 'dirty') return { level: 'info', message: t('export.canceledDirty') };
    if (outcome.reason === 'target-exists') {
      return { level: 'info', message: t('export.canceledExists') };
    }
    return { level: 'info', message: t('export.canceled') };
  }
  return {
    level: 'error',
    message:
      outcome.code === null
        ? outcome.message
        : t('common.codeMessage', { code: outcome.code, message: outcome.message }),
  };
}

/**
 * 导出：脏就先存（可取消）→ 跑 check（有 error 不导）→ 选目标（已存在默认拒）→ 从**快照**导。
 *
 * 导出内容不读盘：`session.document.snapshot()` 才是"用户眼前这份"。存不下去就中止，
 * 绝不退回"导刚才盘上那份旧内容"——那是用户最看不见的一种数据错。
 */
async function runExport(
  win: BrowserWindow | null,
  session: WorkbookSession | null,
): Promise<ExportOutcome> {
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

    const saved = await runSave(win, session);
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
            void openRecent(entry.path).then((outcome) => {
              if (outcome.status === 'ok') return;
              const win = focused !== null && !focused.isDestroyed() ? focused : null;
              if (win !== null) {
                notice(win, outcome.status === 'missing' ? 'info' : 'error', outcome.message);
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
      const session = sessionOf(win);
      if (win === null || session === null) return;
      void runSave(win, session, { pushConflict: true }).then((outcome) =>
        notice(win, ...noticePair(outcome)),
      );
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
          // 菜单（含快捷键）发起时没有调用方接返回值：被拦下 / 失败都要说一句。
          if (outcome.status === 'canceled' && outcome.reason === 'dirty') {
            notice(win, 'info', t('menu.newCanceledDirty'));
          }
          if (outcome.status === 'error') {
            notice(
              win,
              'error',
              outcome.code === null
                ? outcome.message
                : t('common.codeMessage', { code: outcome.code, message: outcome.message }),
            );
          }
          if (outcome.status === 'ok') {
            notice(win, 'info', t('menu.newDone', { title: outcome.snapshot.title }));
          }
        });
      },
    },
    {
      id: open.id,
      label: t(open.titleKey),
      ...(open.shortcut === null ? {} : { accelerator: open.shortcut }),
      click: () => void openViaDialog(BrowserWindow.getFocusedWindow()),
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
        void runExport(win, sessionOf(win)).then((outcome) => {
          if (win !== null) notice(win, ...exportNoticePair(outcome));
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
        if (win === null) return;
        // 菜单（含快捷键）发起时没有调用方接返回值，结论得推回渲染层；
        // 被“有未保存改动”拦下是正常路径，不是错误，只是要让用户看见。
        void reloadWindow(win).then((outcome) => {
          if (outcome.status === 'error') notice(win, 'error', outcome.message);
          if (outcome.status === 'canceled' && outcome.reason === 'dirty') {
            notice(win, 'info', t('menu.reloadCanceledDirty'));
          }
        });
      },
    },
    { type: 'separator' },
    { role: 'quit', label: t('menu.quit') },
  ];

  // 语言单选：反映当前值，点了立刻切换（重建菜单 + 通知渲染层，不重载页面）。
  fileMenu.splice(
    fileMenu.length - 1,
    0,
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
        const session = sessionOf(win);
        if (win === null || session === null) return;
        const outcome = runHistory(win, session, 'undo');
        notice(win, ...([historyNotice(outcome).level, historyNotice(outcome).message] as const));
      },
    },
    {
      id: redo.id,
      label: t(redo.titleKey),
      enabled: false,
      click: () => {
        const win = BrowserWindow.getFocusedWindow();
        const session = sessionOf(win);
        if (win === null || session === null) return;
        const outcome = runHistory(win, session, 'redo');
        notice(win, ...([historyNotice(outcome).level, historyNotice(outcome).message] as const));
      },
    },
    { type: 'separator' },
    rendererCommandItem(commandById(COMMAND_ID.find)),
    rendererCommandItem(commandById(COMMAND_ID.replace)),
  ];
  const viewMenu: MenuItemConstructorOptions[] = [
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

/** `notice(win, level, message)` 的三个参数摊成一对自己——用起来比嵌套数组清楚。 */
function noticePair(outcome: SaveOutcome): [Notice['level'], string] {
  const { level, message } = noticeOf(outcome);
  return [level, message];
}

function exportNoticePair(outcome: ExportOutcome): [Notice['level'], string] {
  const { level, message } = exportNotice(outcome);
  return [level, message];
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
  const context = contextOf(
    sessionOf(focused),
    focused === null ? undefined : viewStates.get(focused.id),
  );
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
    nullableString(record.dir) &&
    nullableString(record.sheet) &&
    nullableInteger(record.selectionRow) &&
    nullableInteger(record.selectionCol) &&
    nullableCount(record.freezeRows) &&
    nullableCount(record.freezeCols)
  );
}

ipcMain.on(IPC.viewState, (event, state: unknown) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (win === null || !isViewState(state)) return;
  viewStates.set(win.id, state);
  refreshMenuState();
});

ipcMain.handle(IPC.getSnapshot, (event) => {
  const session = sessionOf(BrowserWindow.fromWebContents(event.sender));
  return session === null ? null : session.payload;
});

ipcMain.handle(
  IPC.newWorkbook,
  (event): Promise<NewWorkbookOutcome> =>
    newWorkbookIn(BrowserWindow.fromWebContents(event.sender)),
);

ipcMain.handle(IPC.open, (event) => openViaDialog(BrowserWindow.fromWebContents(event.sender)));

ipcMain.handle(IPC.recentList, (): Promise<readonly RecentItem[]> => recentItems());

ipcMain.handle(IPC.recentOpen, (_event, target: unknown): Promise<RecentOpenOutcome> => {
  if (typeof target !== 'string' || target.trim() === '') {
    return Promise.resolve({
      status: 'error',
      message: t('ipc.recentInvalid'),
    });
  }
  return openRecent(target);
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

ipcMain.handle(IPC.reload, (event) => reloadWindow(BrowserWindow.fromWebContents(event.sender)));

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

ipcMain.handle(IPC.importReport, (event): ImportSummary | null => {
  const session = sessionOf(BrowserWindow.fromWebContents(event.sender));
  if (session === null) return null;
  const key = dirKey(session.dir);
  const summary = importReports.get(key);
  if (summary === undefined) return null;
  // 一次性结论：取走就删，避免"关掉再打开"时凭空冒出一份旧的丢弃报告。
  importReports.delete(key);
  return summary;
});

ipcMain.handle(IPC.exportXlsx, async (event): Promise<ExportOutcome> => {
  const win = BrowserWindow.fromWebContents(event.sender);
  return runExport(win, sessionOf(win));
});

ipcMain.handle(IPC.apply, (event, transaction: unknown): ApplyOutcome => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const session = sessionOf(win);
  if (win === null || session === null) {
    return { status: 'error', message: t('error.noWorkbook') };
  }
  if (!isTransaction(transaction)) {
    return { status: 'error', message: t('ipc.transactionInvalid') };
  }
  const result = applyTransaction(session, transaction);
  if (!result.ok) {
    return { status: 'rejected', problems: result.problems };
  }
  publish(win, session);
  if (session.payload.dirty.length > 0) session.live.request();
  return { status: 'ok', snapshot: session.payload, warnings: result.warnings };
});

ipcMain.handle(IPC.undo, (event): HistoryOutcome => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const session = sessionOf(win);
  if (win === null || session === null) {
    return { status: 'error', direction: 'undo', snapshot: null, message: t('error.noWorkbook') };
  }
  return runHistory(win, session, 'undo');
});

ipcMain.handle(IPC.redo, (event): HistoryOutcome => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const session = sessionOf(win);
  if (win === null || session === null) {
    return { status: 'error', direction: 'redo', snapshot: null, message: t('error.noWorkbook') };
  }
  return runHistory(win, session, 'redo');
});

/** 冲突面板的选择表：只接受 `ours` / `theirs`（不认识的边直接拒，不猜）。 */
function isMergeChoices(value: unknown): value is Record<string, MergeSide> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  return Object.values(value as Record<string, unknown>).every(
    (side) => side === 'ours' || side === 'theirs',
  );
}

ipcMain.handle(IPC.save, async (event): Promise<SaveOutcome> => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const session = sessionOf(win);
  if (win === null || session === null) {
    return { status: 'error', snapshot: null, message: t('error.noWorkbook'), code: null };
  }
  // 两种发起方式（渲染层命令 / 菜单快捷键）要拿到同一个面板：冲突一律推送，
  // 渲染层只在一个地方 `onSaveConflict()` 里开面板，不各写一遍。
  return runSave(win, session, { pushConflict: true });
});

/**
 * 保存前审阅：只比较内存里的快照与 baseline（`Document.review()`），
 * **不读盘、不写盘、不 publish 快照、不动 dirty / revision / 撤销栈**。
 */
ipcMain.handle(IPC.review, (event): ReviewOutcome => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const session = sessionOf(win);
  if (win === null || session === null) {
    return { status: 'error', message: t('error.noWorkbook') };
  }
  return { status: 'ok', model: session.document.review() };
});

ipcMain.handle(IPC.resolveMerge, async (event, choices: unknown): Promise<MergeOutcome> => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const session = sessionOf(win);
  if (win === null || session === null) {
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
  return runResolveMerge(win, session, choices);
});

ipcMain.handle(IPC.resolveReload, (event): Promise<ResolveReloadOutcome> => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const session = sessionOf(win);
  if (win === null || session === null) {
    return Promise.resolve({ status: 'error', message: t('error.noWorkbook'), code: null });
  }
  return runResolveReload(win, session);
});

ipcMain.handle(IPC.resolveKeepMine, (event): Promise<SaveOutcome> => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const session = sessionOf(win);
  if (win === null || session === null) {
    return Promise.resolve({
      status: 'error',
      snapshot: null,
      message: t('error.noWorkbook'),
      code: null,
    });
  }
  return runKeepMine(win, session);
});

void app.whenReady().then(async () => {
  // 先读最近列表与设置再定语言、建菜单：读坏了都当默认值（`load()` 自己兜底），不影响启动。
  await recent.load();
  await settings.load();
  setLocale(
    resolveLocale({
      env: process.env.SHEETDOWN_LOCALE,
      setting: settings.current().locale,
      system: app.getLocale(),
    }),
  );
  ipcMain.on(IPC.localeGet, (event) => {
    event.returnValue = getLocale();
  });
  installApplicationMenu();
  // 更新是主进程独占的：渲染层只发命令、看状态，没有 require electron-updater 的入口。
  registerUpdaterIpc(createUpdateRuntime(app.getVersion()));
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (!isMac) app.quit();
});
