/**
 * 标签批量关闭的**纯选择逻辑**（无 I/O）：给定当前标签与右键目标，算出这一次要关哪些、
 * 哪些脏标签必须留下、以及「关闭全部」要一次确认的脏标签。
 *
 * 口径：
 * - `others`：除目标标签外的全部标签；
 * - `right`：目标标签右侧的全部标签；
 * - `saved`：全部干净（已保存）的标签；
 * - `all`：全部标签；脏标签不逐个弹框，汇总成一次总确认（`confirmDirty`）。
 *
 * `others` / `right` / `saved` 永远不关脏标签（`close` 里只有干净标签），被跳过的脏标签进
 * `skippedDirty` 由调用方在提示里点名——脏标签不会被静默丢掉。
 */

export type TabCloseScope = 'others' | 'right' | 'saved' | 'all';

export const TAB_CLOSE_SCOPES: readonly TabCloseScope[] = ['others', 'right', 'saved', 'all'];

export function isTabCloseScope(value: unknown): value is TabCloseScope {
  return value === 'others' || value === 'right' || value === 'saved' || value === 'all';
}

export interface TabCloseCandidate {
  readonly id: string;
  readonly dirty: boolean;
}

export interface TabClosePlan {
  /** 要关闭的标签 id（按原顺序；`all` 包含脏标签，确认后一次关掉） */
  readonly close: readonly string[];
  /** 本来在关闭范围内、但因有未保存改动而保留的标签 id（仅 others / right / saved） */
  readonly skippedDirty: readonly string[];
  /** 关闭前需要一次总确认的脏标签 id（仅 all） */
  readonly confirmDirty: readonly string[];
}

const EMPTY_PLAN: TabClosePlan = { close: [], skippedDirty: [], confirmDirty: [] };

export function planTabClose(
  tabs: readonly TabCloseCandidate[],
  targetId: string,
  scope: TabCloseScope,
): TabClosePlan {
  if (tabs.length === 0) return EMPTY_PLAN;

  if (scope === 'all') {
    return {
      close: tabs.map((tab) => tab.id),
      skippedDirty: [],
      confirmDirty: tabs.filter((tab) => tab.dirty).map((tab) => tab.id),
    };
  }

  const targetIndex = tabs.findIndex((tab) => tab.id === targetId);
  if ((scope === 'others' || scope === 'right') && targetIndex === -1) return EMPTY_PLAN;

  let candidates: readonly TabCloseCandidate[];
  if (scope === 'others') candidates = tabs.filter((tab) => tab.id !== targetId);
  else if (scope === 'right') candidates = tabs.slice(targetIndex + 1);
  else candidates = tabs;

  return {
    close: candidates.filter((tab) => !tab.dirty).map((tab) => tab.id),
    skippedDirty: candidates.filter((tab) => tab.dirty).map((tab) => tab.id),
    confirmDirty: [],
  };
}
