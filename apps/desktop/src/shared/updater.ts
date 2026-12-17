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
 *
 * 更新说明（release notes）只来自更新源本身：auto 路是 electron-updater 的 `UpdateInfo.releaseNotes`，
 * manual 路是 GitHub Releases API 的 `body`。拿不到就是 `null`——**绝不编造**一句话冒充说明。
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
      /** 原始的更新说明；`null` = 这次更新没有提供说明 */
      readonly releaseNotes: string | null;
    }
  | {
      readonly kind: 'downloading';
      readonly mode: 'auto';
      readonly version: string;
      readonly releaseNotes: string | null;
      readonly progress: UpdateProgress;
    }
  | {
      readonly kind: 'ready';
      readonly mode: 'auto';
      readonly version: string;
      readonly releaseNotes: string | null;
    }
  | { readonly kind: 'none'; readonly mode: UpdateMode; readonly checkedAt: string }
  | {
      readonly kind: 'error';
      readonly mode: UpdateMode;
      readonly phase: 'check' | 'download' | 'install' | 'open';
      readonly message: string;
    };

/** 摘要口径：最多前 3 行、最多 2000 字符。 */
export const RELEASE_NOTES_SUMMARY_LINES = 3;
export const RELEASE_NOTES_SUMMARY_CHARS = 2000;

function normalizeNotes(text: string): string {
  return text.replace(/\r\n?/gu, '\n').trim();
}

function presentNotes(text: string): string | null {
  const normalized = normalizeNotes(text);
  if (normalized === '' || normalized === 'No content.') return null;
  return normalized;
}

/**
 * 把更新源给的 release notes 原样收成一段纯文本（或 `null`）。
 *
 * electron-updater 的 `UpdateInfo.releaseNotes` 有两种形状：普通模式是 `string | null`，
 * 打开 `fullChangelog` 时是 `{ version, note }[]`。两种都认；空串、全空白、`"No content."`
 * （GitHub 空 Release 的占位）都当"没有说明"，返回 `null`，不拿占位文本充数。
 */
export function extractReleaseNotes(raw: unknown): string | null {
  if (typeof raw === 'string') return presentNotes(raw);
  if (Array.isArray(raw)) {
    const parts: string[] = [];
    for (const entry of raw) {
      if (typeof entry !== 'object' || entry === null) continue;
      const note = (entry as { note?: unknown }).note;
      if (typeof note !== 'string') continue;
      const normalized = presentNotes(note);
      if (normalized !== null) parts.push(normalized);
    }
    if (parts.length === 0) return null;
    return parts.join('\n\n');
  }
  return null;
}

export interface ReleaseNotesSummary {
  /** 前 3 行、最多 2000 字符的纯文本 */
  readonly summary: string;
  /** 摘要没有包含完整说明（还有更多行，或超过 2000 字符） */
  readonly truncated: boolean;
}

/**
 * 更新面板里显示的摘要：先取前 `RELEASE_NOTES_SUMMARY_LINES` 行，再按
 * `RELEASE_NOTES_SUMMARY_CHARS` 截断（不会把代理对切成半个字符）。
 *
 * 截断只影响摘要；完整原文仍在状态里，给「查看全文」弹窗用。
 */
export function summarizeReleaseNotes(notes: string): ReleaseNotesSummary {
  const normalized = presentNotes(notes);
  if (normalized === null) return { summary: '', truncated: false };
  const lines = normalized.split('\n');
  let summary = lines.slice(0, RELEASE_NOTES_SUMMARY_LINES).join('\n');
  let truncated = lines.length > RELEASE_NOTES_SUMMARY_LINES;
  if (summary.length > RELEASE_NOTES_SUMMARY_CHARS) {
    let cut = summary.slice(0, RELEASE_NOTES_SUMMARY_CHARS);
    const last = cut.charCodeAt(cut.length - 1);
    // 不拆 UTF-16 代理对：宁可少一个字符，也不要留下半个 emoji。
    if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
    summary = cut;
    truncated = true;
  }
  return { summary, truncated };
}

/** e2e 注入钩子的浅校验：只认已知的 `kind`，其余状态字段由测试负责给全。 */
export function isUpdateState(value: unknown): value is UpdateState {
  if (typeof value !== 'object' || value === null) return false;
  const kind = (value as { kind?: unknown }).kind;
  return (
    kind === 'unsupported' ||
    kind === 'idle' ||
    kind === 'checking' ||
    kind === 'available' ||
    kind === 'downloading' ||
    kind === 'ready' ||
    kind === 'none' ||
    kind === 'error'
  );
}
