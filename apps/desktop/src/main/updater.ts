/**
 * 更新的状态机与平台门：**这一份不 import electron，也不发网络请求**。
 *
 * 真东西（electron-updater / GitHub API / shell.openExternal）在 `update-runtime.ts` 里注入，
 * 所以单测能在这里把检查、下载、进度、失败、重试全走一遍，不需要网络也不需要打包。
 */
import { gt, prerelease, valid } from 'semver';
import type {
  UnsupportedReason,
  UpdateMode,
  UpdateProgress,
  UpdateState,
} from '../shared/updater.js';

/** 平台门的输入。测试里直接给三个字段，不必伪造 electron 的 `app`。 */
export interface GateInput {
  readonly platform: NodeJS.Platform;
  readonly isPackaged: boolean;
  /** `process.env.APPIMAGE`：只有从 AppImage 启动才有 */
  readonly appImagePath: string | undefined;
}

export type GateResult =
  | { readonly kind: 'supported'; readonly mode: UpdateMode }
  | { readonly kind: 'unsupported'; readonly reason: UnsupportedReason };

/**
 * 哪些平台有更新入口。
 *
 * - Windows：NSIS 安装版。免安装 zip 也会被这条门放行（运行时分不出来），文档里写清"更新走 NSIS 安装器"。
 * - Linux：必须是 AppImage。`APPIMAGE` 是 AppImage 运行时自己设的，解开的目录、deb、rpm 都没有。
 * - macOS：**不启用 electron-updater**。未签名 → Squirrel.Mac 拒绝更新，这是平台事实。
 *   这一路只做"检查有没有新版 → 打开 Release 页"。
 * - 开发态 / 未打包：一律没有。
 */
export function updaterGate(input: GateInput): GateResult {
  if (!input.isPackaged) return { kind: 'unsupported', reason: 'not-packaged' };
  if (input.platform === 'win32') return { kind: 'supported', mode: 'auto' };
  if (input.platform === 'darwin') return { kind: 'supported', mode: 'manual' };
  if (input.platform === 'linux') {
    return input.appImagePath !== undefined && input.appImagePath !== ''
      ? { kind: 'supported', mode: 'auto' }
      : { kind: 'unsupported', reason: 'linux-not-appimage' };
  }
  return { kind: 'unsupported', reason: 'unsupported-platform' };
}

/** 版本比较只认 semver；解析不了就当作"不是更新"，不猜。 */
export function isNewerVersion(candidate: string, current: string): boolean {
  const next = valid(candidate);
  const now = valid(current);
  if (next === null || now === null) return false;
  return gt(next, now);
}

/** GitHub releases 列表里的一条（只留判定要用的字段）。 */
export interface ReleaseCandidate {
  readonly version: string;
  readonly releaseUrl: string | null;
  /** Release 正文；没有就是 `null` */
  readonly releaseNotes: string | null;
  readonly prerelease: boolean;
  readonly draft: boolean;
}

/**
 * 从 Release 列表里挑当前通道能看到的最新一条。
 *
 * 规则与 electron-updater 的 GitHub provider 对齐：当前版本带预发布段（alpha / beta）时，
 * 预发布 Release 也算；稳定版只认正式 Release。草稿永远不算——它还没发布。
 * 少了这条，alpha 用户永远收不到"有新版"。
 */
export function pickLatestRelease(
  candidates: readonly ReleaseCandidate[],
  currentVersion: string,
): ReleaseCandidate | null {
  const allowPrerelease = prerelease(currentVersion) !== null;
  let best: ReleaseCandidate | null = null;
  for (const candidate of candidates) {
    if (candidate.draft) continue;
    if (candidate.prerelease && !allowPrerelease) continue;
    if (valid(candidate.version) === null) continue;
    if (best === null || gt(candidate.version, best.version)) best = candidate;
  }
  return best;
}

/** 一次检查的结论。`null` = 没有新版本（不是失败）。 */
export interface UpdateCheck {
  readonly version: string;
  /** 发布页；没有就为 `null` */
  readonly releaseUrl: string | null;
  /** 更新源给的说明；没有就为 `null`（不编） */
  readonly releaseNotes: string | null;
}

/**
 * 控制器依赖的后端。两个实现：
 * - `auto`：electron-updater（下载、进度、安装都由它做）；
 * - `manual`：GitHub Releases API（只检查，不下载）。
 *
 * `download` / `install` 在 manual 路永远不会被调用（状态机不会走到 downloading / ready）。
 */
export interface UpdateBackend {
  check(): Promise<UpdateCheck | null>;
  download(): Promise<void>;
  install(): void;
  onProgress(listener: (progress: UpdateProgress) => void): () => void;
  onDownloaded(listener: (version: string, releaseNotes: string | null) => void): () => void;
}

/**
 * 安装前闸门（重启前脏闸）的结论：
 * - `proceed`：没有未保存改动，或用户选了保存（全部成功）/ 不保存直接重启 → 调 `install()`；
 * - `cancel`：用户取消 → 一个字节都不装、也不退出；
 * - `failed`：保存失败 → 中止安装并把原因给人看。
 */
export type InstallGateDecision =
  | { readonly kind: 'proceed' }
  | { readonly kind: 'cancel' }
  | { readonly kind: 'failed'; readonly message: string };

export interface UpdateControllerOptions {
  readonly mode: UpdateMode;
  readonly backend: UpdateBackend;
  /** 打开 Release 页。生产实现是 `shell.openExternal`，测试里是一支假函数。 */
  readonly openExternal: (url: string) => Promise<void>;
  /** 状态一变就推给窗口。 */
  readonly onState: (state: UpdateState) => void;
  /** 初始状态。平台门不通过时直接给 `unsupported`，默认是 `idle`。 */
  readonly initialState?: UpdateState;
  /** 注入时钟只为让 `none.checkedAt` 可断言。 */
  readonly now?: () => string;
  /**
   * 真正调 `backend.install()` 之前的闸门（检查所有标签的未保存改动）。
   * 不提供就等同于直接放行；只有 `ready` 状态才会问它。
   */
  readonly beforeInstall?: () => Promise<InstallGateDecision> | InstallGateDecision;
  /**
   * 仅 e2e：允许主进程测试钩子把假状态塞进同一个状态机（走同一条 `onState` 推送）。
   * 产品模式不传，控制器上也没有这个方法。
   */
  readonly allowStateInjection?: boolean;
}

export interface UpdateController {
  state(): UpdateState;
  check(): Promise<UpdateState>;
  download(): Promise<UpdateState>;
  install(): Promise<UpdateState>;
  openReleasePage(): Promise<UpdateState>;
  /** 仅当 `allowStateInjection` 为 true 时存在（e2e 注入假状态用） */
  setStateForTest?(state: UpdateState): UpdateState;
}

export function unsupportedState(reason: UnsupportedReason): UpdateState {
  return { kind: 'unsupported', reason };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function emptyProgress(): UpdateProgress {
  return { percent: 0, transferred: 0, total: 0, bytesPerSecond: 0 };
}

/**
 * 一次只做一件事：检查中 / 下载中再点一次不会发起第二个请求（按钮也会灰掉，但状态机不依赖按钮）。
 * 所有出口都返回**当前状态**，IPC 只转一次手，渲染层不会拿到"命令发出去了但不知道结果"。
 */
export function createUpdateController(options: UpdateControllerOptions): UpdateController {
  const { mode, backend } = options;
  const now = options.now ?? (() => new Date().toISOString());
  let current: UpdateState = options.initialState ?? { kind: 'idle', mode };

  const set = (next: UpdateState): UpdateState => {
    current = next;
    options.onState(next);
    return next;
  };
  // `set()` 在闭包里改 `current`，TS 的控制流看不见；出口统一从函数读，避免把状态窄化成旧值。
  const read = (): UpdateState => current;

  backend.onProgress((progress) => {
    if (current.kind !== 'downloading') return;
    set({
      kind: 'downloading',
      mode: 'auto',
      version: current.version,
      releaseNotes: current.releaseNotes,
      progress,
    });
  });

  backend.onDownloaded((version, releaseNotes) => {
    const previous =
      current.kind === 'downloading' && current.version === version ? current.releaseNotes : null;
    set({ kind: 'ready', mode: 'auto', version, releaseNotes: releaseNotes ?? previous });
  });

  const controller: UpdateController = {
    state: () => current,

    async check(): Promise<UpdateState> {
      const before = read();
      if (
        before.kind === 'unsupported' ||
        before.kind === 'checking' ||
        before.kind === 'downloading'
      ) {
        return before;
      }
      set({ kind: 'checking', mode });
      try {
        const found = await backend.check();
        // 检查期间窗口可能已经关掉；状态机不关心窗口，照常记结论。
        if (found === null) return set({ kind: 'none', mode, checkedAt: now() });
        return set({
          kind: 'available',
          mode,
          version: found.version,
          releaseUrl: found.releaseUrl,
          releaseNotes: found.releaseNotes,
        });
      } catch (error) {
        return set({ kind: 'error', mode, phase: 'check', message: messageOf(error) });
      }
    },

    async download(): Promise<UpdateState> {
      if (current.kind !== 'available' || current.mode !== 'auto') return current;
      const version = current.version;
      const releaseNotes = current.releaseNotes;
      set({
        kind: 'downloading',
        mode: 'auto',
        version,
        releaseNotes,
        progress: emptyProgress(),
      });
      try {
        await backend.download();
        // 正常情况下 `update-downloaded` 已经把状态推到 ready；这里兜住"事件没到"的实现。
        if (read().kind === 'downloading') {
          return set({ kind: 'ready', mode: 'auto', version, releaseNotes });
        }
        return current;
      } catch (error) {
        if (read().kind === 'ready') return current;
        return set({ kind: 'error', mode, phase: 'download', message: messageOf(error) });
      }
    },

    async install(): Promise<UpdateState> {
      if (current.kind !== 'ready') return current;
      if (options.beforeInstall !== undefined) {
        let decision: InstallGateDecision;
        try {
          decision = await options.beforeInstall();
        } catch (error) {
          return set({ kind: 'error', mode, phase: 'install', message: messageOf(error) });
        }
        // 闸门等待期间状态可能被别的命令改掉：不是 ready 就不再往下走。
        if (read().kind !== 'ready') return current;
        if (decision.kind === 'cancel') return current;
        if (decision.kind === 'failed') {
          return set({ kind: 'error', mode, phase: 'install', message: decision.message });
        }
      }
      try {
        backend.install();
        return current;
      } catch (error) {
        return set({ kind: 'error', mode, phase: 'install', message: messageOf(error) });
      }
    },

    async openReleasePage(): Promise<UpdateState> {
      if (current.kind !== 'available' || current.releaseUrl === null) return current;
      try {
        await options.openExternal(current.releaseUrl);
        return current;
      } catch (error) {
        return set({ kind: 'error', mode, phase: 'open', message: messageOf(error) });
      }
    },
  };

  if (options.allowStateInjection === true) {
    controller.setStateForTest = (next: UpdateState): UpdateState => set(next);
  }
  return controller;
}
