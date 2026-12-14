/**
 * 主进程 ⇄ 渲染层的最小 IPC 面。
 *
 * 这里只有**纯 JSON**能出现：没有类实例、没有 `Buffer`、没有 `Map`。渲染层不碰 fs，
 * 打开 / 重载都在主进程做完，渲染层只收一份快照。
 *
 * `SheetSnapshot` 直接沿用 `@sheetdown/model` 的快照类型（那份类型本来就是纯值）：
 * 渲染层因此**只认识快照**，不认识 codec，也不需要任何格式知识。
 */
import type { CheckReport, SheetSnapshot } from '@sheetdown/model';

/** IPC 频道名。主进程与 preload 共用，避免字符串各写一份。 */
export const IPC = {
  /** 渲染层拉当前快照（挂载时用，绕开推送时序） */
  getSnapshot: 'sheetdown:get-snapshot',
  /** 渲染层请求打开（弹目录选择框），返回 OpenOutcome */
  open: 'sheetdown:open',
  /** 渲染层请求重新加载当前 workbook，返回 OpenOutcome */
  reload: 'sheetdown:reload',
  /** 主进程推送快照（菜单 / 快捷键 / 打开完成之后） */
  snapshotChanged: 'sheetdown:snapshot-changed',
} as const;

/**
 * 一次打开的结果。
 *
 * `error` 带一句给人看的话（不抛异常穿过 IPC：抛出去的栈是主进程的，渲染层拿来没用）。
 */
export type OpenOutcome =
  | { readonly status: 'ok'; readonly snapshot: WorkbookSnapshot }
  | { readonly status: 'canceled' }
  | { readonly status: 'error'; readonly message: string };

/**
 * 渲染层能看到的全部内容。
 *
 * - `sheets` 已经按 spec 的显示顺序排好（`order` 升序在前、没 order 的在后、同值按目录名码元序）；
 * - `columnWidths` 是**数字**，按 `sheet` 目录名索引：主进程用 codec 的解析结果算好，
 *   渲染层不解析 `style.css`（样式渲染下一轮，这轮只给列宽）；
 * - `check` 就是 `checkWorkbook` 的原样输出，UI 只展示，不重新判断。
 */
export interface WorkbookSnapshot {
  readonly dir: string;
  /** 窗口标题与界面用的 workbook 名（目录名） */
  readonly title: string;
  readonly revision: number;
  readonly sheets: readonly SheetSnapshot[];
  readonly columnWidths: Readonly<Record<string, readonly (number | null)[]>>;
  readonly check: CheckReport;
}

/** preload 通过 `contextBridge` 暴露给渲染层的全部能力。 */
export interface SheetdownApi {
  getSnapshot(): Promise<WorkbookSnapshot | null>;
  open(): Promise<OpenOutcome>;
  reload(): Promise<OpenOutcome>;
  /** 返回取消订阅的函数 */
  onSnapshotChanged(listener: (snapshot: WorkbookSnapshot | null) => void): () => void;
}
