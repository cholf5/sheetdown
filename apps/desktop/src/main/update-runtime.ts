/**
 * 更新的真实现：把 `updater.ts` 里的状态机接到 electron-updater / GitHub / Electron 上。
 *
 * 三条边界：
 * 1. **主进程是唯一的 updater 持有者**。渲染层没有 require 任何东西的入口，只通过 IPC 发命令；
 * 2. **只在两个平台启用 electron-updater**：Windows（NSIS）与 Linux（AppImage，且 `APPIMAGE` 存在）。
 *    macOS、开发态、未打包目录一律不启用（见 `updaterGate`）；
 * 3. **不自动检查、不自动下载、不自动重启**。每一步都由用户在侧栏点出来。
 */
import { app, BrowserWindow, ipcMain, net, shell } from 'electron';
import { autoUpdater } from 'electron-updater';
import { t } from '../shared/i18n/index.js';
import { IPC } from '../shared/ipc.js';
import type { UpdateState } from '../shared/updater.js';
import {
  createUpdateController,
  isNewerVersion,
  pickLatestRelease,
  type ReleaseCandidate,
  type UpdateBackend,
  type UpdateController,
  unsupportedState,
  updaterGate,
} from './updater.js';

/** 所有手动路都落到这一页；electron-builder 的 GitHub provider 会自己找 release 资产。 */
export const RELEASES_PAGE = 'https://github.com/cholf5/sheetdown/releases/latest';
const RELEASES_API = 'https://api.github.com/repos/cholf5/sheetdown/releases?per_page=30';

export interface UpdateRuntime {
  readonly controller: UpdateController;
}

function noopBackend(): UpdateBackend {
  return {
    check: async () => null,
    download: async () => {
      throw new Error(t('updateRuntime.errNoDownload'));
    },
    install: () => {
      throw new Error(t('updateRuntime.errNoInstall'));
    },
    onProgress: () => () => undefined,
    onDownloaded: () => () => undefined,
  };
}

/**
 * Windows / Linux 的自动更新后端。
 *
 * `autoDownload = false` 是硬性的：electron-updater 默认发现新版本就下载，那会把"检查"变成
 * "偷偷用掉用户流量"。`autoInstallOnAppQuit = false` 同理——下载完也得用户点"重启安装"。
 */
function electronUpdaterBackend(): UpdateBackend {
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  // 未签名版本不接受 NSIS 的 web installer：那层中间文件没有签名校验可依赖。
  autoUpdater.disableWebInstaller = true;

  const progressListeners = new Set<Parameters<UpdateBackend['onProgress']>[0]>();
  const downloadedListeners = new Set<Parameters<UpdateBackend['onDownloaded']>[0]>();

  autoUpdater.on('download-progress', (info) => {
    for (const listener of progressListeners) {
      listener({
        percent: info.percent,
        transferred: info.transferred,
        total: info.total,
        bytesPerSecond: info.bytesPerSecond,
      });
    }
  });
  autoUpdater.on('update-downloaded', (info) => {
    for (const listener of downloadedListeners) listener(info.version);
  });

  return {
    async check() {
      const result = await autoUpdater.checkForUpdates();
      if (result === null || !result.isUpdateAvailable) return null;
      return { version: result.updateInfo.version, releaseUrl: RELEASES_PAGE };
    },
    async download() {
      await autoUpdater.downloadUpdate();
    },
    install() {
      // isSilent=false：让用户看见安装器；isForceRunAfter=true：装完把应用拉起来。
      autoUpdater.quitAndInstall(false, true);
    },
    onProgress: (listener) => {
      progressListeners.add(listener);
      return () => {
        progressListeners.delete(listener);
      };
    },
    onDownloaded: (listener) => {
      downloadedListeners.add(listener);
      return () => {
        downloadedListeners.delete(listener);
      };
    },
  };
}

interface LatestRelease {
  readonly version: string;
  readonly url: string;
}

function releaseUrlOf(value: unknown): string {
  if (
    typeof value === 'string' &&
    value.startsWith('https://github.com/cholf5/sheetdown/releases/')
  ) {
    return value;
  }
  return RELEASES_PAGE;
}

/**
 * GitHub 的 releases 列表（**不是** `releases/latest`）。
 *
 * 当前版本是 `0.1.0-alpha.1`，预发布 Release 必须能被看到——`/releases/latest` 只给正式版，
 * alpha 用户会永远收不到更新。这里取最近 30 条，由 `pickLatestRelease` 按当前通道挑。
 */
async function fetchLatestRelease(currentVersion: string): Promise<LatestRelease | null> {
  const response = await net.fetch(RELEASES_API, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'Sheetdown',
    },
  });
  if (!response.ok) {
    throw new Error(
      t('updateRuntime.errApiStatus', {
        status: response.status,
        statusText: response.statusText,
      }),
    );
  }
  const body: unknown = await response.json();
  if (!Array.isArray(body)) {
    throw new Error(t('updateRuntime.errApiNotArray'));
  }

  const candidates: ReleaseCandidate[] = [];
  for (const item of body) {
    if (typeof item !== 'object' || item === null) continue;
    const record = item as {
      tag_name?: unknown;
      html_url?: unknown;
      prerelease?: unknown;
      draft?: unknown;
    };
    if (typeof record.tag_name !== 'string') continue;
    candidates.push({
      version: record.tag_name.replace(/^v/u, ''),
      releaseUrl: releaseUrlOf(record.html_url),
      prerelease: record.prerelease === true,
      draft: record.draft === true,
    });
  }

  const best = pickLatestRelease(candidates, currentVersion);
  return best === null ? null : { version: best.version, url: best.releaseUrl ?? RELEASES_PAGE };
}

/**
 * macOS 的手动路：**不下载、不安装**，只回答"有没有新版"。
 * 未签名的 app 交给 Squirrel.Mac 只会被拒；这里把用户送到 Release 页自己下载。
 */
function manualBackend(currentVersion: string): UpdateBackend {
  return {
    async check() {
      const latest = await fetchLatestRelease(currentVersion);
      if (latest === null || !isNewerVersion(latest.version, currentVersion)) return null;
      return { version: latest.version, releaseUrl: latest.url };
    },
    download: async () => {
      throw new Error(t('updateRuntime.errMacNoDownload'));
    },
    install: () => {
      throw new Error(t('updateRuntime.errMacNoInstall'));
    },
    onProgress: () => () => undefined,
    onDownloaded: () => () => undefined,
  };
}

function broadcast(state: UpdateState): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(IPC.updateStateChanged, state);
  }
}

async function openExternal(url: string): Promise<void> {
  if (!url.startsWith('https://')) throw new Error(t('updateRuntime.errNonHttps', { url }));
  await shell.openExternal(url);
}

/**
 * 建一次（`app.whenReady()` 之后）。状态从平台门开始：不支持就直接是 `unsupported`，
 * 连 backend 都不用碰。
 */
export function createUpdateRuntime(currentVersion: string): UpdateRuntime {
  const gate = updaterGate({
    platform: process.platform,
    isPackaged: app.isPackaged,
    appImagePath: process.env.APPIMAGE,
  });

  if (gate.kind === 'unsupported') {
    const controller = createUpdateController({
      mode: 'auto',
      backend: noopBackend(),
      openExternal,
      onState: broadcast,
      initialState: unsupportedState(gate.reason),
    });
    return { controller };
  }

  const backend = gate.mode === 'auto' ? electronUpdaterBackend() : manualBackend(currentVersion);
  const controller = createUpdateController({
    mode: gate.mode,
    backend,
    openExternal,
    onState: broadcast,
  });
  return { controller };
}

/** 五个 IPC 入口。命令都返回"做完之后的那个状态"，渲染层不需要自己拼。 */
export function registerUpdaterIpc(runtime: UpdateRuntime): void {
  const { controller } = runtime;
  ipcMain.handle(IPC.updateGetState, () => controller.state());
  ipcMain.handle(IPC.updateCheck, () => controller.check());
  ipcMain.handle(IPC.updateDownload, () => controller.download());
  ipcMain.handle(IPC.updateInstall, () => controller.install());
  ipcMain.handle(IPC.updateOpenReleasePage, () => controller.openReleasePage());
}
