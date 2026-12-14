/**
 * Electron 主进程：窗口、菜单、IPC、会话。
 *
 * 三条边界：
 * 1. **一个窗口一个 workbook**，不做标签页；同一个目录再打开一次就聚焦已有窗口。
 * 2. 渲染层不碰 fs：打开 / 重载全在这里做，只把纯 JSON 快照发过去。
 * 3. 菜单从共享的命令元数据生成，标题与快捷键没有第二份。
 */
import path from 'node:path';
import { app, BrowserWindow, ipcMain, Menu, type MenuItemConstructorOptions } from 'electron';
import { COMMAND_ID, COMMANDS, type CommandContext, commandById } from '../shared/commands.js';
import { IPC, type OpenOutcome } from '../shared/ipc.js';
import { createDialogs, type Dialogs } from './dialogs.js';
import { loadSession, type WorkbookSession } from './session.js';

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
  };
}

function sendSnapshot(win: BrowserWindow, session: WorkbookSession): void {
  if (win.isDestroyed()) return;
  win.webContents.send(IPC.snapshotChanged, session.payload);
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
  win.setTitle(`${session.payload.title} — Sheetdown`);
  sendSnapshot(win, session);
  refreshMenuState();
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

async function reloadWindow(win: BrowserWindow | null): Promise<OpenOutcome> {
  const session = sessionOf(win);
  if (win === null || session === null) {
    return { status: 'error', message: '还没有打开 workbook。' };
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

function menuTemplate(): MenuItemConstructorOptions[] {
  const open = commandById(COMMAND_ID.open);
  const reload = commandById(COMMAND_ID.reload);

  const fileMenu: MenuItemConstructorOptions[] = [
    {
      id: open.id,
      label: open.title,
      ...(open.shortcut === null ? {} : { accelerator: open.shortcut }),
      click: () => void openViaDialog(BrowserWindow.getFocusedWindow()),
    },
    {
      id: reload.id,
      label: reload.title,
      ...(reload.shortcut === null ? {} : { accelerator: reload.shortcut }),
      enabled: false,
      click: () => void reloadWindow(BrowserWindow.getFocusedWindow()),
    },
    { type: 'separator' },
    { role: 'quit', label: '退出' },
  ];

  const template: MenuItemConstructorOptions[] = [{ label: '文件', submenu: fileMenu }];
  if (isMac) template.unshift({ role: 'appMenu' });
  return template;
}

/** 菜单项的可用状态跟着"当前聚焦窗口有没有 workbook"走。 */
function refreshMenuState(): void {
  const menu = Menu.getApplicationMenu();
  if (menu === null) return;
  const context = contextOf(sessionOf(BrowserWindow.getFocusedWindow()));
  for (const command of COMMANDS) {
    const item = menu.getMenuItemById(command.id);
    if (item !== null) item.enabled = command.isEnabled(context);
  }
}

ipcMain.handle(IPC.getSnapshot, (event) => {
  const session = sessionOf(BrowserWindow.fromWebContents(event.sender));
  return session === null ? null : session.payload;
});

ipcMain.handle(IPC.open, (event) => openViaDialog(BrowserWindow.fromWebContents(event.sender)));

ipcMain.handle(IPC.reload, (event) => reloadWindow(BrowserWindow.fromWebContents(event.sender)));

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
