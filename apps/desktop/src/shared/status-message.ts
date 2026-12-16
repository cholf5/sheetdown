/**
 * 结构化状态消息：主进程推送（`Notice`）与渲染层状态栏共用同一种形状。
 *
 * - `{ kind, tone, text, at }` 是唯一形状；
 * - `kind` 是稳定机器码（例如 `save/ok`、`save/conflict`、`import/done`、`draft/restored`），
 *   不进 i18n 词表；文案或界面语言变了，`kind` 不变；
 * - `tone` 只决定样式（`info` / `success` / `warning` / `error`）；
 * - `text` 是给人看的一句话（调用方用现有词表 `t()` 生成，或直接给）；
 * - `at` 是事件发生时刻的 ISO 8601 字符串。
 */

export const STATUS_TONES = ['info', 'success', 'warning', 'error'] as const;
export type StatusTone = (typeof STATUS_TONES)[number];

export const STATUS_KINDS = {
  saveOk: 'save/ok',
  saveConflict: 'save/conflict',
  saveFailed: 'save/failed',
  saveBlocked: 'save/blocked',
  saveError: 'save/error',

  draftRestored: 'draft/restored',
  draftDiscarded: 'draft/discarded',
  draftRestoreFailed: 'draft/restore-failed',
  draftReviewFailed: 'draft/review-failed',
  draftDiscardFailed: 'draft/discard-failed',

  importDone: 'import/done',
  importFailed: 'import/error',
  importUpdateDone: 'import/update-done',
  importUpdateCanceled: 'import/update-canceled',
  exportDone: 'export/done',
  exportCanceled: 'export/canceled',
  exportFailed: 'export/error',
  workbookNewDone: 'workbook/new-done',
  workbookNewCanceled: 'workbook/new-canceled',
  workbookNewFailed: 'workbook/new-error',

  externalReloaded: 'external/reloaded',
  externalReloadFailed: 'external/reload-failed',
  externalDirty: 'external/dirty',
  externalDiffFailed: 'external/diff-failed',
  autosaveFailed: 'autosave/failed',

  historyUndo: 'history/undo',
  historyRedo: 'history/redo',
  historyEmpty: 'history/empty',
  historyFailed: 'history/error',

  conflictNoUnits: 'conflict/no-units',
  conflictMerged: 'conflict/merged',
  conflictReloaded: 'conflict/reloaded',
  conflictKeptMine: 'conflict/keep-mine',
  conflictFailed: 'conflict/error',

  reloadCanceled: 'reload/canceled',
  reloadFailed: 'reload/error',

  applyWarnings: 'apply/warnings',
  applyRejected: 'apply/rejected',
  applyFailed: 'apply/error',

  quickOpenNoWorkspace: 'quick-open/no-workspace',
  searchNoWorkspace: 'search/no-workspace',
  searchSheetMissing: 'search/sheet-missing',
  diagnosticsJumpMissing: 'diagnostics/jump-missing',

  dropOpened: 'drop/opened',
  dropRejected: 'drop/rejected',
  dropOpenFailed: 'drop/open-failed',
  recentMissing: 'recent/missing',
  recentCleared: 'recent/cleared',
  recentOpenFailed: 'recent/open-failed',
  workspaceOpenFailed: 'workspace/open-failed',
  settingsAutoSave: 'settings/auto-save',

  tabSwitchFailed: 'tab/switch-failed',
  tabCloseCanceled: 'tab/close-canceled',
  tabCloseFailed: 'tab/close-failed',
  tabBatchClosed: 'tab/batch-closed',
  tabBatchKeptDirty: 'tab/batch-kept-dirty',
  tabBatchNothing: 'tab/batch-nothing',

  formulaDraftDiscarded: 'formula/draft-discarded',
  formulaCommitUnavailable: 'formula/commit-unavailable',

  findNoMatches: 'find/no-matches',
  findNothingReplaced: 'find/nothing-replaced',
  findSkippedFormulas: 'find/skipped-formulas',
  findReplaced: 'find/replaced',

  filterApplied: 'filter/applied',
  filterCleared: 'filter/cleared',

  sortNoColumn: 'sort/no-column',
  sortFilterActive: 'sort/filter-active',
  sortNotEnoughRows: 'sort/not-enough-rows',
  sortDone: 'sort/done',
  sortCanceled: 'sort/canceled',

  freezeInvalid: 'freeze/invalid',
  freezeUnchanged: 'freeze/unchanged',
  freezeDone: 'freeze/done',

  resizeInvalid: 'resize/invalid',
  resizeDone: 'resize/done',
  visibilityUpdated: 'visibility/updated',
  visibilityUnchanged: 'visibility/unchanged',
  visibilityInvalid: 'visibility/invalid',
  visibilityRevealFailed: 'visibility/reveal-failed',
  styleUpdated: 'style/updated',
  styleInvalid: 'style/invalid',

  rowsAppended: 'rows/appended',
  rowsAppendInvalid: 'rows/append-invalid',
  colsAppended: 'cols/appended',
  colsAppendInvalid: 'cols/append-invalid',
  rowsInserted: 'rows/inserted',
  rowsDeleted: 'rows/deleted',
  colsInserted: 'cols/inserted',
  colsDeleted: 'cols/deleted',
  rowsInvalid: 'rows/invalid',
  colsInvalid: 'cols/invalid',

  sheetCreated: 'sheet/created',
  sheetRenamed: 'sheet/renamed',
  sheetDeleted: 'sheet/deleted',

  reviewFailed: 'review/failed',
  gridNotice: 'grid/notice',
  recalcChanged: 'recalc/changed',
  genericError: 'status/error',
} as const;

export type StatusKind = (typeof STATUS_KINDS)[keyof typeof STATUS_KINDS];

export interface StatusMessage {
  readonly kind: StatusKind;
  readonly tone: StatusTone;
  readonly text: string;
  readonly at: string;
}

/** 一条历史记录：消息本身 + 连续相同消息的归并次数（≥ 1）。 */
export interface StatusHistoryEntry {
  readonly message: StatusMessage;
  readonly count: number;
}

/** 历史只保留最近 50 条。 */
export const STATUS_HISTORY_LIMIT = 50;

/** tone → CSS 类名。纯映射，样式只在 CSS 里定义。 */
export const STATUS_TONE_CLASS: Readonly<Record<StatusTone, string>> = {
  info: 'status-tone-info',
  success: 'status-tone-success',
  warning: 'status-tone-warning',
  error: 'status-tone-error',
};

export function statusToneClass(tone: StatusTone): string {
  return STATUS_TONE_CLASS[tone];
}

export function createStatusMessage(
  kind: StatusKind,
  tone: StatusTone,
  text: string,
  at: string = new Date().toISOString(),
): StatusMessage {
  return { kind, tone, text, at };
}

const SAVE_STATUS_STYLE: Readonly<
  Record<'ok' | 'conflict' | 'blocked' | 'failed' | 'error', { kind: StatusKind; tone: StatusTone }>
> = {
  ok: { kind: STATUS_KINDS.saveOk, tone: 'success' },
  conflict: { kind: STATUS_KINDS.saveConflict, tone: 'error' },
  blocked: { kind: STATUS_KINDS.saveBlocked, tone: 'error' },
  failed: { kind: STATUS_KINDS.saveFailed, tone: 'error' },
  error: { kind: STATUS_KINDS.saveError, tone: 'error' },
};

/** 保存结论 → 稳定 kind / tone。只由结果种类决定，不随文案与界面语言变化。 */
export function saveStatusDescriptor(status: 'ok' | 'conflict' | 'blocked' | 'failed' | 'error'): {
  readonly kind: StatusKind;
  readonly tone: StatusTone;
} {
  return SAVE_STATUS_STYLE[status];
}

/** 撤销 / 重做结论 → 稳定 kind / tone。 */
export function historyStatusDescriptor(
  outcome: 'ok' | 'empty' | 'error',
  direction: 'undo' | 'redo',
): { readonly kind: StatusKind; readonly tone: StatusTone } {
  if (outcome === 'ok') {
    return {
      kind: direction === 'undo' ? STATUS_KINDS.historyUndo : STATUS_KINDS.historyRedo,
      tone: 'info',
    };
  }
  if (outcome === 'empty') {
    return { kind: STATUS_KINDS.historyEmpty, tone: 'info' };
  }
  return { kind: STATUS_KINDS.historyFailed, tone: 'error' };
}

/**
 * 把一条新消息记入历史（新 → 旧）：
 * - 与最新一条 **kind 相同且 text 相同** → 归并成一条，`count + 1`，时间更新为最新；
 * - 否则插到最前，超过上限（默认 50）时丢掉最旧的。
 */
export function appendStatusMessage(
  history: readonly StatusHistoryEntry[],
  message: StatusMessage,
  limit: number = STATUS_HISTORY_LIMIT,
): readonly StatusHistoryEntry[] {
  const latest = history[0];
  if (
    latest !== undefined &&
    latest.message.kind === message.kind &&
    latest.message.text === message.text
  ) {
    return [{ message, count: latest.count + 1 }, ...history.slice(1)];
  }
  return [{ message, count: 1 }, ...history].slice(0, Math.max(0, limit));
}

export function latestStatus(history: readonly StatusHistoryEntry[]): StatusHistoryEntry | null {
  return history[0] ?? null;
}

/** 历史里一条消息的本地时间（HH:MM:SS）；解析不了就原样返回，不抛。 */
export function statusClock(at: string): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return at;
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  const seconds = String(date.getSeconds()).padStart(2, '0');
  return `${hours}:${minutes}:${seconds}`;
}

/** 复制单条：`HH:MM:SS 文案`，归并过的消息带上 ` ×N`。 */
export function statusCopyText(entry: StatusHistoryEntry): string {
  const count = entry.count > 1 ? ` ×${entry.count}` : '';
  return `${statusClock(entry.message.at)} ${entry.message.text}${count}`;
}

/** 复制全部：每条一行，新 → 旧。 */
export function statusHistoryCopyText(history: readonly StatusHistoryEntry[]): string {
  return history.map(statusCopyText).join('\n');
}
