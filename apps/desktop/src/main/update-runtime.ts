/**
 * 更新的真实现：把 `updater.ts` 里的状态机接到 electron-updater / GitHub / Electron 上。
 *
 * 三条边界：
 * 1. **主进程是唯一的 updater 持有者**。渲染层没有 require 任何东西的入口，只通过 IPC 发命令；
 * 2. **只在两个平台启用 electron-updater**：Windows（NSIS）与 Linux（AppImage，且 `APPIMAGE` 存在）。
 *    macOS、开发态、未打包目录一律不启用（见 `updaterGate`）；
 * 3. **不自动检查、不自动下载、不自动重启**。每一步都由用户在侧栏点出来；安装前还有一道
 *    主进程的脏闸（`beforeInstall`），检查所有标签的未保存改动，不会偷偷重启。
 */
import { app, BrowserWindow, ipcMain, net, shell } from 'electron';
import { autoUpdater } from 'electron-updater';
import { t } from '../shared/i18n/index.js';
import { IPC } from '../shared/ipc.js';
import { extractReleaseNotes, isUpdateState, type UpdateState } from '../shared/updater.js';
import { isE2E } from './e2e-mode.js';
import {
  createUpdateController,
  type InstallGateDecision,
  isNewerVersion,
  pickLatestRelease,
  type ReleaseCandidate,
  type UpdateBackend,
  type UpdateController,
  unsupportedState,
  updaterGate,
} from './updater.js';

/** 所有手动路都落到这一页；electron-builder 的 GitHub provider 会自己找 release 资产。 */
export const RELEASES_PAGE = 'https://github.com/sheetdown/sheetdown/releases/latest';
const RELEASES_API = 'https://api.github.com/repos/sheetdown/sheetdown/releases?per_page=30';

export interface UpdateRuntime {
  readonly controller: UpdateController;
}

export interface UpdateRuntimeOptions {
  /**
   * 点击「立即重启安装」后、真正调安装之前的闸门。
   * 主进程在 `index.ts` 里注入「收集所有标签的未保存改动 → 三选一 → 按选择保存」。
   */
  readonly beforeInstall?: () => Promise<InstallGateDecision> | InstallGateDecision;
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
 * e2e 的假更新后端：不碰网络、不真安装，只在主进程探针上记一笔。
 *
 * 与真实后端共用同一个 `createUpdateController` 与 `onState` 推送，UI 走的还是同一条
 * `update-state-changed` 渲染路径；只有 `SHEETDOWN_E2E=1` 时才会被创建。
 */
function e2eUpdateBackend(): UpdateBackend {
  return {
    check: async () => null,
    download: async () => undefined,
    install: () => {
      const probe = globalThis as { __sheetdownUpdateProbe?: { quitAndInstallCalls: number } };
      probe.__sheetdownUpdateProbe ??= { quitAndInstallCalls: 0 };
      probe.__sheetdownUpdateProbe.quitAndInstallCalls += 1;
    },
    onProgress: () => () => undefined,
    onDownloaded: () => () => undefined,
  };
}

/**
 * Windows / Linux 的自动更新后端。
 *
 * `autoDownload = false` 是硬性的：electron-updater 默认发现新版本就下载，那会把"检查"变成
 * "偷偷用掉用户流量"。`autoInstallOnAppQuit = false` 同理——下载完也得用户点"立即重启安装"，
 * 退出应用时也绝不自动安装。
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
    // notes 来自 electron-updater 的 UpdateInfo（latest.yml / Release 正文）；拿不到就是 null。
    const releaseNotes = extractReleaseNotes(info.releaseNotes);
    for (const listener of downloadedListeners) listener(info.version, releaseNotes);
  });

  return {
    async check() {
      const result = await autoUpdater.checkForUpdates();
      if (result === null || !result.isUpdateAvailable) return null;
      return {
        version: result.updateInfo.version,
        releaseUrl: RELEASES_PAGE,
        releaseNotes: extractReleaseNotes(result.updateInfo.releaseNotes),
      };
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
  readonly releaseNotes: string | null;
}

function releaseUrlOf(value: unknown): string {
  if (
    typeof value === 'string' &&
    value.startsWith('https://github.com/sheetdown/sheetdown/releases/')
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
      body?: unknown;
      prerelease?: unknown;
      draft?: unknown;
    };
    if (typeof record.tag_name !== 'string') continue;
    candidates.push({
      version: record.tag_name.replace(/^v/u, ''),
      releaseUrl: releaseUrlOf(record.html_url),
      releaseNotes: extractReleaseNotes(record.body),
      prerelease: record.prerelease === true,
      draft: record.draft === true,
    });
  }

  const best = pickLatestRelease(candidates, currentVersion);
  return best === null
    ? null
    : {
        version: best.version,
        url: best.releaseUrl ?? RELEASES_PAGE,
        releaseNotes: best.releaseNotes,
      };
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
      return {
        version: latest.version,
        releaseUrl: latest.url,
        releaseNotes: latest.releaseNotes,
      };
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
 *
 * `SHEETDOWN_E2E=1` 时改用假后端（不联网、安装只记探针）并允许测试钩子注入状态；
 * 产品模式没有这条分支。
 */
export function createUpdateRuntime(
  currentVersion: string,
  options: UpdateRuntimeOptions = {},
): UpdateRuntime {
  if (isE2E) {
    const controller = createUpdateController({
      mode: 'auto',
      backend: e2eUpdateBackend(),
      openExternal,
      onState: broadcast,
      allowStateInjection: true,
      ...(options.beforeInstall === undefined ? {} : { beforeInstall: options.beforeInstall }),
    });
    return { controller };
  }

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
    ...(options.beforeInstall === undefined ? {} : { beforeInstall: options.beforeInstall }),
  });
  return { controller };
}

/** 五个产品 IPC 入口；命令都返回"做完之后的那个状态"，渲染层不需要自己拼。 */
export function registerUpdaterIpc(runtime: UpdateRuntime): void {
  const { controller } = runtime;
  ipcMain.handle(IPC.updateGetState, () => controller.state());
  ipcMain.handle(IPC.updateCheck, () => controller.check());
  ipcMain.handle(IPC.updateDownload, () => controller.download());
  ipcMain.handle(IPC.updateInstall, () => controller.install());
  ipcMain.handle(IPC.updateOpenReleasePage, () => controller.openReleasePage());

  // 只给 e2e：注入假的更新状态。与产品状态走同一个 controller 的 onState 推送，
  // 窗口挂载时拉到的 getUpdateState 也是这一份。产品模式既不暴露 preload 钩子，也不注册这个通道。
  if (isE2E && controller.setStateForTest !== undefined) {
    ipcMain.handle(IPC.e2eSetUpdateState, (_event, state: unknown): UpdateState => {
      if (!isUpdateState(state)) return controller.state();
      return controller.setStateForTest?.(state) ?? controller.state();
    });
  }
}
