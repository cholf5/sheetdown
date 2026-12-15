/**
 * preload：渲染层能看到的**全部**主进程能力。
 *
 * 这里只有下面这些事（读快照 / 打开 / 重载 / 提交事务 / 保存 / 冲突三选 / 导入两段 /
 * 取丢弃报告 / 导出 / 四个订阅），没有 `ipcRenderer` 本体、没有 `fs`、没有任意频道名
 * ——渲染层想干别的也没有入口。 `contextIsolation` + `sandbox` 都开着。
 */

import type { MergeSide, Transaction } from '@sheetdown/model';
import { contextBridge, ipcRenderer } from 'electron';
import type { CommandId } from '../shared/commands.js';
import type { Locale } from '../shared/i18n/index.js';
import {
  type ApplyOutcome,
  type ExportOutcome,
  type HistoryOutcome,
  type ImportOutcome,
  type ImportPlanOutcome,
  type ImportRequest,
  type ImportSummary,
  IPC,
  type MergeOutcome,
  type NewWorkbookOutcome,
  type Notice,
  type OpenOutcome,
  type RecentItem,
  type RecentOpenOutcome,
  type ResolveReloadOutcome,
  type ReviewOutcome,
  type SaveConflict,
  type SaveOutcome,
  type SheetdownApi,
  type WorkbookSnapshot,
} from '../shared/ipc.js';
import type { UpdateState } from '../shared/updater.js';

const api: SheetdownApi = {
  // 主进程在建窗口之前已经解析好启动语言（env > 设置 > app.getLocale()），这里同步取一次。
  locale: ipcRenderer.sendSync(IPC.localeGet) as Locale,
  getSnapshot: () => ipcRenderer.invoke(IPC.getSnapshot) as Promise<WorkbookSnapshot | null>,
  newWorkbook: () => ipcRenderer.invoke(IPC.newWorkbook) as Promise<NewWorkbookOutcome>,
  open: () => ipcRenderer.invoke(IPC.open) as Promise<OpenOutcome>,
  listRecent: () => ipcRenderer.invoke(IPC.recentList) as Promise<readonly RecentItem[]>,
  openRecent: (path: string) =>
    ipcRenderer.invoke(IPC.recentOpen, path) as Promise<RecentOpenOutcome>,
  removeRecent: (path: string) =>
    ipcRenderer.invoke(IPC.recentRemove, path) as Promise<readonly RecentItem[]>,
  reload: () => ipcRenderer.invoke(IPC.reload) as Promise<OpenOutcome>,
  apply: (transaction: Transaction) =>
    ipcRenderer.invoke(IPC.apply, transaction) as Promise<ApplyOutcome>,
  undo: () => ipcRenderer.invoke(IPC.undo) as Promise<HistoryOutcome>,
  redo: () => ipcRenderer.invoke(IPC.redo) as Promise<HistoryOutcome>,
  save: () => ipcRenderer.invoke(IPC.save) as Promise<SaveOutcome>,
  review: () => ipcRenderer.invoke(IPC.review) as Promise<ReviewOutcome>,
  resolveMerge: (choices: Readonly<Record<string, MergeSide>>) =>
    ipcRenderer.invoke(IPC.resolveMerge, choices) as Promise<MergeOutcome>,
  resolveReload: () => ipcRenderer.invoke(IPC.resolveReload) as Promise<ResolveReloadOutcome>,
  resolveKeepMine: () => ipcRenderer.invoke(IPC.resolveKeepMine) as Promise<SaveOutcome>,
  importXlsx: () => ipcRenderer.invoke(IPC.importXlsx) as Promise<ImportPlanOutcome>,
  importConfirm: (request: ImportRequest) =>
    ipcRenderer.invoke(IPC.importConfirm, request) as Promise<ImportOutcome>,
  getImportReport: () => ipcRenderer.invoke(IPC.importReport) as Promise<ImportSummary | null>,
  exportXlsx: () => ipcRenderer.invoke(IPC.exportXlsx) as Promise<ExportOutcome>,
  getUpdateState: () => ipcRenderer.invoke(IPC.updateGetState) as Promise<UpdateState>,
  checkForUpdates: () => ipcRenderer.invoke(IPC.updateCheck) as Promise<UpdateState>,
  downloadUpdate: () => ipcRenderer.invoke(IPC.updateDownload) as Promise<UpdateState>,
  installUpdate: () => ipcRenderer.invoke(IPC.updateInstall) as Promise<UpdateState>,
  openUpdateReleasePage: () =>
    ipcRenderer.invoke(IPC.updateOpenReleasePage) as Promise<UpdateState>,
  onSnapshotChanged: (listener) => {
    const handler = (_event: unknown, snapshot: WorkbookSnapshot | null): void =>
      listener(snapshot);
    ipcRenderer.on(IPC.snapshotChanged, handler);
    return () => {
      ipcRenderer.removeListener(IPC.snapshotChanged, handler);
    };
  },
  onRecentChanged: (listener) => {
    const handler = (_event: unknown, items: readonly RecentItem[]): void => listener(items);
    ipcRenderer.on(IPC.recentChanged, handler);
    return () => {
      ipcRenderer.removeListener(IPC.recentChanged, handler);
    };
  },
  onNotice: (listener) => {
    const handler = (_event: unknown, notice: Notice): void => listener(notice);
    ipcRenderer.on(IPC.notice, handler);
    return () => {
      ipcRenderer.removeListener(IPC.notice, handler);
    };
  },
  onImportPlan: (listener) => {
    const handler = (_event: unknown, request: ImportRequest): void => listener(request);
    ipcRenderer.on(IPC.importPlan, handler);
    return () => {
      ipcRenderer.removeListener(IPC.importPlan, handler);
    };
  },
  onSaveConflict: (listener) => {
    const handler = (_event: unknown, conflict: SaveConflict): void => listener(conflict);
    ipcRenderer.on(IPC.saveConflict, handler);
    return () => {
      ipcRenderer.removeListener(IPC.saveConflict, handler);
    };
  },
  onLocaleChanged: (listener) => {
    const handler = (_event: unknown, locale: Locale): void => listener(locale);
    ipcRenderer.on(IPC.localeChanged, handler);
    return () => {
      ipcRenderer.removeListener(IPC.localeChanged, handler);
    };
  },
  onUpdateStateChanged: (listener) => {
    const handler = (_event: unknown, state: UpdateState): void => listener(state);
    ipcRenderer.on(IPC.updateStateChanged, handler);
    return () => {
      ipcRenderer.removeListener(IPC.updateStateChanged, handler);
    };
  },
  setViewState: (state) => {
    ipcRenderer.send(IPC.viewState, state);
  },
  onCommand: (listener) => {
    const handler = (_event: unknown, id: CommandId): void => listener(id);
    ipcRenderer.on(IPC.commandRun, handler);
    return () => {
      ipcRenderer.removeListener(IPC.commandRun, handler);
    };
  },
};

contextBridge.exposeInMainWorld('sheetdown', api);
