/**
 * 自动更新的状态（主进程持有，渲染层只看）。
 *
 * 两条路，由平台门决定：
 * - `auto`：Windows（NSIS 安装版）与 Linux（AppImage，且 `APPIMAGE` 环境变量存在）。
 *   下载与安装都由主进程的 electron-updater 做，渲染层只发命令、看进度。
 * - `manual`：macOS。**不启用 electron-updater**——未签名的 app 会被 Squirrel.Mac 拒绝，
 *   这是平台事实，不是"还没做"。这一路只检查 GitHub 上有没有新版本，有就打开 Release 页。
 *
 * `unsupported` 不是错误：开发态、未打包目录、非 AppImage 的 Linux 包本来就没有更新入口。
 */

export type UpdateMode = 'auto' | 'manual';

/** 为什么没有更新入口。渲染层据此说一句人话，不做任何网络请求。 */
export type UnsupportedReason = 'not-packaged' | 'linux-not-appimage' | 'unsupported-platform';

/** 下载进度。字段与 electron-updater 的 `download-progress` 一一对应。 */
export interface UpdateProgress {
  /** 0–100（electron-updater 已经算好，不在渲染层重复算） */
  readonly percent: number;
  readonly transferred: number;
  readonly total: number;
  readonly bytesPerSecond: number;
}

export type UpdateState =
  | { readonly kind: 'unsupported'; readonly reason: UnsupportedReason }
  | { readonly kind: 'idle'; readonly mode: UpdateMode }
  | { readonly kind: 'checking'; readonly mode: UpdateMode }
  | {
      readonly kind: 'available';
      readonly mode: UpdateMode;
      readonly version: string;
      /** macOS 手动路要打开的那一页；auto 路也有（给"查看发布说明"用） */
      readonly releaseUrl: string | null;
    }
  | {
      readonly kind: 'downloading';
      readonly mode: 'auto';
      readonly version: string;
      readonly progress: UpdateProgress;
    }
  | { readonly kind: 'ready'; readonly mode: 'auto'; readonly version: string }
  | { readonly kind: 'none'; readonly mode: UpdateMode; readonly checkedAt: string }
  | {
      readonly kind: 'error';
      readonly mode: UpdateMode;
      readonly phase: 'check' | 'download' | 'install' | 'open';
      readonly message: string;
    };
