/**
 * Electron 主进程：窗口、菜单、IPC、会话。
 *
 * 四条边界：
 * 1. **一个窗口一个 workbook**，不做标签页；同一个目录再打开一次就聚焦已有窗口。
 * 2. 渲染层不碰 fs：打开 / 重载 / 事务 / 保存全在这里做，只把纯 JSON 快照与一句结论发过去。
 * 3. 菜单从共享的命令元数据生成，标题与快捷键没有第二份。
 * 4. **有未保存改动就不默默丢**：关窗与重新加载都先问一句，取消就什么都不做。
 */
import path from 'node:path';
import type { Transaction } from '@sheetdown/model';
import { app, BrowserWindow, ipcMain, Menu, type MenuItemConstructorOptions } from 'electron';
import { COMMAND_ID, COMMANDS, type CommandContext, commandById } from '../shared/commands.js';
import {
  type ApplyOutcome,
  IPC,
  type Notice,
  type OpenOutcome,
  type SaveOutcome,
  type WorkbookSnapshot,
} from '../shared/ipc.js';
import { createDialogs, type Dialogs } from './dialogs.js';
import { applyTransaction, loadSession, saveSession, type WorkbookSession } from './session.js';

const isMac = process.platform === 'darwin';
const dialogs: Dialogs = createDialogs();

/** 窗口 id → 会话。窗口关掉就随之消失（没有全局"当前 workbook"）。 */
const sessions = new Map<number, WorkbookSession>();
const windowByDir = new Map<string, BrowserWindow>();
const windows = new Set<BrowserWindow>();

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

function contextOf(session: WorkbookSession | null): CommandContext {
  return {
    hasWorkbook: session !== null,
    sheetCount: session?.payload.sheets.length ?? 0,
    sheetIndex: 0,
    dirty: (session?.payload.dirty.length ?? 0) > 0,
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
  win.on('focus', refreshMenuState);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.on('close', (event) => {
    const session = sessionOf(win);
    if (session === null || session.payload.dirty.length === 0) return;
    const count = session.payload.dirty.length;
    const discard = dialogs.confirmDiscard(
      win,
      `${session.payload.title} 还有 ${count} 处未保存的改动。关掉窗口会丢掉它们。`,
    );
    if (!discard) event.preventDefault();
  });
  win.on('closed', () => {
    const session = sessions.get(win.id);
    if (session !== undefined) windowByDir.delete(dirKey(session.dir));
    sessions.delete(win.id);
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
  if (previous !== undefined && dirKey(previous.dir) !== dirKey(session.dir)) {
    windowByDir.delete(dirKey(previous.dir));
  }
  sessions.set(win.id, session);
  windowByDir.set(dirKey(session.dir), win);
  publish(win, session);
}

async function openDir(dir: string): Promise<OpenOutcome> {
  const key = dirKey(dir);
  const existing = windowByDir.get(key);
  if (existing !== undefined && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore();
    existing.show();
    existing.focus();
    const session = sessionOf(existing);
    if (session !== null) {
      sendSnapshot(existing, session);
      return { status: 'ok', snapshot: session.payload };
    }
  }

  let loaded: WorkbookSession;
  try {
    loaded = await loadSession(dir);
  } catch (error) {
    return { status: 'error', message: messageOf(error) };
  }

  const win = targetWindow();
  bind(win, loaded);
  return { status: 'ok', snapshot: loaded.payload };
}

async function openViaDialog(parent: BrowserWindow | null): Promise<OpenOutcome> {
  const dir = await dialogs.pickWorkbookDir(parent);
  if (dir === null) return { status: 'canceled' };
  return openDir(dir);
}

/**
 * 重新加载。**有未保存改动就先问一句**：`reload` 是"整份重读磁盘"，等于把内存里的改动扔掉，
 * 那是用户最不希望默默发生的一件事。
 */
async function reloadWindow(win: BrowserWindow | null): Promise<OpenOutcome> {
  const session = sessionOf(win);
  if (win === null || session === null) {
    return { status: 'error', message: '还没有打开 workbook。' };
  }
  if (session.payload.dirty.length > 0) {
    const count = session.payload.dirty.length;
    const discard = dialogs.confirmDiscard(
      win,
      `${session.payload.title} 还有 ${count} 处未保存的改动。重新加载会丢掉它们。`,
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

/** 一次保存，把 `SaveResult` 翻成"一句人话 + 一个 code"。冲突阶段不做三选 UI。 */
async function runSave(win: BrowserWindow, session: WorkbookSession): Promise<SaveOutcome> {
  let detail: Awaited<ReturnType<typeof saveSession>>;
  try {
    detail = await saveSession(session);
  } catch (error) {
    return { status: 'error', snapshot: session.payload, message: messageOf(error), code: null };
  }

  publish(win, session);
  const { result, summary } = detail;

  if (result.ok) {
    return { status: 'ok', snapshot: session.payload, summary };
  }
  if (result.conflict !== null) {
    return {
      status: 'conflict',
      snapshot: session.payload,
      code: result.conflict.conflicts[0]?.code ?? 'save/conflict',
      message: '文件被外部修改，请重新打开或稍后处理。',
    };
  }
  if (result.failed !== null) {
    return {
      status: 'failed',
      snapshot: session.payload,
      code: result.failed.code ?? null,
      message: `写入 ${result.failed.file} 失败：${result.failed.message}`,
    };
  }
  const error = result.issues.find((issue) => issue.level === 'error');
  return {
    status: 'blocked',
    snapshot: session.payload,
    code: error?.code ?? 'save/notice',
    message: error?.message ?? '保存被诊断拦下了：有一处 error 没有解决。',
  };
}

function noticeOf(outcome: SaveOutcome): Notice {
  if (outcome.status === 'ok') {
    const parts = [`已保存 ${outcome.summary.written.length} 个文件`];
    if (outcome.summary.absorbed.length > 0) {
      parts.push(`已吸收外部改动 ${outcome.summary.absorbed.length} 处`);
    }
    return { level: 'info', message: parts.join('；') };
  }
  return {
    level: 'error',
    message: outcome.code === null ? outcome.message : `${outcome.code}：${outcome.message}`,
  };
}

function menuTemplate(): MenuItemConstructorOptions[] {
  const open = commandById(COMMAND_ID.open);
  const reload = commandById(COMMAND_ID.reload);
  const save = commandById(COMMAND_ID.save);

  const saveItem: MenuItemConstructorOptions = {
    id: save.id,
    label: save.title,
    ...(save.shortcut === null ? {} : { accelerator: save.shortcut }),
    enabled: false,
    click: () => {
      const win = BrowserWindow.getFocusedWindow();
      const session = sessionOf(win);
      if (win === null || session === null) return;
      void runSave(win, session).then((outcome) => notice(win, ...noticePair(outcome)));
    },
  };

  const fileMenu: MenuItemConstructorOptions[] = [
    {
      id: open.id,
      label: open.title,
      ...(open.shortcut === null ? {} : { accelerator: open.shortcut }),
      click: () => void openViaDialog(BrowserWindow.getFocusedWindow()),
    },
    saveItem,
    {
      id: reload.id,
      label: reload.title,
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
            notice(win, 'info', '重新加载已取消：还有未保存的改动。');
          }
        });
      },
    },
    { type: 'separator' },
    { role: 'quit', label: '退出' },
  ];

  const template: MenuItemConstructorOptions[] = [{ label: '文件', submenu: fileMenu }];
  if (isMac) template.unshift({ role: 'appMenu' });
  return template;
}

/** `notice(win, level, message)` 的三个参数摊成一对自己——用起来比嵌套数组清楚。 */
function noticePair(outcome: SaveOutcome): [Notice['level'], string] {
  const { level, message } = noticeOf(outcome);
  return [level, message];
}

/** 菜单项的可用状态跟着"当前聚焦窗口有没有 workbook / 有没有未保存改动"走。 */
function refreshMenuState(): void {
  const menu = Menu.getApplicationMenu();
  if (menu === null) return;
  const context = contextOf(sessionOf(BrowserWindow.getFocusedWindow()));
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

ipcMain.handle(IPC.getSnapshot, (event) => {
  const session = sessionOf(BrowserWindow.fromWebContents(event.sender));
  return session === null ? null : session.payload;
});

ipcMain.handle(IPC.open, (event) => openViaDialog(BrowserWindow.fromWebContents(event.sender)));

ipcMain.handle(IPC.reload, (event) => reloadWindow(BrowserWindow.fromWebContents(event.sender)));

ipcMain.handle(IPC.apply, (event, transaction: unknown): ApplyOutcome => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const session = sessionOf(win);
  if (win === null || session === null) {
    return { status: 'error', message: '还没有打开 workbook。' };
  }
  if (!isTransaction(transaction)) {
    return { status: 'error', message: '事务形状不合法：应当是一个 { ops: [...] } 对象。' };
  }
  const result = applyTransaction(session, transaction);
  if (!result.ok) {
    return { status: 'rejected', problems: result.problems };
  }
  publish(win, session);
  return { status: 'ok', snapshot: session.payload };
});

ipcMain.handle(IPC.save, async (event): Promise<SaveOutcome> => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const session = sessionOf(win);
  if (win === null || session === null) {
    return { status: 'error', snapshot: null, message: '还没有打开 workbook。', code: null };
  }
  return runSave(win, session);
});

app.setName('Sheetdown');

void app.whenReady().then(() => {
  Menu.setApplicationMenu(Menu.buildFromTemplate(menuTemplate()));
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (!isMac) app.quit();
});
