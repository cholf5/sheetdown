/**
 * 视图缩放：渲染层这一半的纯函数——状态栏控件 / 快捷键 → 一个百分比。
 *
 * 口径：
 * - **纯视图状态**：不进快照、不进 dirty、不进撤销栈、不写盘。缩放只告诉引擎"这块画布按多少比例画"，
 *   值、样式、行宽列高与磁盘上的字节都不动。
 * - 范围 50%–200%，步进 10 个百分点；到边界就停（按钮置灰，快捷键按了也不动）。
 * - 百分比取整存在渲染层：0.1 的浮点累加会漂（`1.1 + 0.1 = 1.2000000000000002`），
 *   所以状态是整数百分比，交给引擎时才除以 100。
 * - 每个标签一份（见 `App` 的说明）：切标签切回来仍是自己的比例。
 */
import { IS_MAC } from './commands';

export const ZOOM_DEFAULT_PERCENT = 100;
export const ZOOM_MIN_PERCENT = 50;
export const ZOOM_MAX_PERCENT = 200;
export const ZOOM_STEP_PERCENT = 10;

/** 引擎（Univer）要的是比例而不是百分数：`1.5` = 150%。 */
export const ZOOM_MIN_RATIO = ZOOM_MIN_PERCENT / 100;
export const ZOOM_MAX_RATIO = ZOOM_MAX_PERCENT / 100;

export type ZoomAction = 'in' | 'out' | 'reset';

/** 百分比归一：非数字回默认，越界钳到范围，小数取整。 */
export function normalizeZoomPercent(percent: number): number {
  if (!Number.isFinite(percent)) return ZOOM_DEFAULT_PERCENT;
  return Math.min(ZOOM_MAX_PERCENT, Math.max(ZOOM_MIN_PERCENT, Math.round(percent)));
}

/** 一次缩放动作后的百分比。到边界时返回原值（调用方据此判"没有变化"）。 */
export function applyZoomAction(percent: number, action: ZoomAction): number {
  const current = normalizeZoomPercent(percent);
  if (action === 'reset') return ZOOM_DEFAULT_PERCENT;
  const next = action === 'in' ? current + ZOOM_STEP_PERCENT : current - ZOOM_STEP_PERCENT;
  return normalizeZoomPercent(next);
}

export function canZoomIn(percent: number): boolean {
  return normalizeZoomPercent(percent) < ZOOM_MAX_PERCENT;
}

export function canZoomOut(percent: number): boolean {
  return normalizeZoomPercent(percent) > ZOOM_MIN_PERCENT;
}

/** 状态栏上的文字：`100%` / `150%`（不本地化，百分号两边一样）。 */
export function zoomLabel(percent: number): string {
  return `${normalizeZoomPercent(percent)}%`;
}

export function zoomRatioOf(percent: number): number {
  return normalizeZoomPercent(percent) / 100;
}

/** 引擎给的百分比 → 整数百分比（用于把"引擎上的真相"和界面上的数字对齐）。 */
export function zoomPercentOf(ratio: number): number {
  if (!Number.isFinite(ratio)) return ZOOM_DEFAULT_PERCENT;
  return normalizeZoomPercent(ratio * 100);
}

/**
 * 快捷键 → 动作。`Ctrl/Cmd` + `=` / `+` 放大，`Ctrl/Cmd` + `-` 缩小，`Ctrl/Cmd` + `0` 回到 100%。
 *
 * `+` 本身要按 Shift，所以这里**放行 Shift**；`Alt` 与另一侧的主修饰键一律不认，
 * 免得和 `Ctrl+Alt+0` 这类组合打架。
 */
export function zoomActionForShortcut(event: {
  readonly key: string;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
}): ZoomAction | null {
  if (!IS_MAC && !event.ctrlKey) return null;
  if (IS_MAC && !event.metaKey) return null;
  if (event.altKey) return null;
  if (IS_MAC ? event.ctrlKey : event.metaKey) return null;
  switch (event.key) {
    case '=':
    case '+':
      return 'in';
    case '-':
    case '_':
      return 'out';
    case '0':
      return 'reset';
    default:
      return null;
  }
}

/** 状态栏按钮 title 里的键位写法（键位本身不本地化，只按平台换主修饰键）。 */
export const ZOOM_SHORTCUT_TEXT = {
  in: IS_MAC ? 'Cmd+=' : 'Ctrl+=',
  out: IS_MAC ? 'Cmd+-' : 'Ctrl+-',
  reset: IS_MAC ? 'Cmd+0' : 'Ctrl+0',
} as const;

/** 每个标签一份的缩放表；键是标签 id。缺省 = 100%。 */
export type ZoomStore = Readonly<Record<string, number>>;

export function zoomPercentOfTab(store: ZoomStore, tabId: string | null): number {
  if (tabId === null) return ZOOM_DEFAULT_PERCENT;
  return normalizeZoomPercent(store[tabId] ?? ZOOM_DEFAULT_PERCENT);
}

/** 写一份新的表（不改旧表）；值没变时原样返回，别让界面白重渲染。 */
export function withTabZoom(store: ZoomStore, tabId: string, percent: number): ZoomStore {
  const next = normalizeZoomPercent(percent);
  if (zoomPercentOfTab(store, tabId) === next) return store;
  return { ...store, [tabId]: next };
}

/** 丢掉已关闭标签的那几份；没有要丢的就原样返回。 */
export function pruneTabZooms(store: ZoomStore, aliveTabIds: Iterable<string>): ZoomStore {
  const alive = new Set(aliveTabIds);
  const kept = Object.keys(store).filter((id) => alive.has(id));
  if (kept.length === Object.keys(store).length) return store;
  const next: Record<string, number> = {};
  for (const id of kept) next[id] = store[id] as number;
  return next;
}
