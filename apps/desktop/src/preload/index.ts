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
  type CloseTabOutcome,
  type DraftOutcome,
  type ExportOutcome,
  type ExternalDiffOutcome,
  type HistoryOutcome,
  type ImportOutcome,
  type ImportPlanOutcome,
  type ImportRequest,
  type ImportSummary,
  type ImportUpdateConfirmRequest,
  type ImportUpdateOutcome,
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
  type SettingsSnapshot,
  type SheetdownApi,
  type TabId,
  type TabList,
  type WorkbookSnapshot,
  type WorkspaceChildrenOutcome,
  type WorkspaceCreateOutcome,
  type WorkspaceIndexState,
  type WorkspaceIndexSummary,
  type WorkspaceOpenBookOutcome,
  type WorkspacePickOutcome,
  type WorkspaceRenameOutcome,
  type WorkspaceSearchProgress,
  type WorkspaceSearchRequest,
  type WorkspaceSearchResult,
  type WorkspaceState,
} from '../shared/ipc.js';
import type { UpdateState } from '../shared/updater.js';

const api: SheetdownApi = {
  // 主进程在建窗口之前已经解析好启动语言（env > 设置 > app.getLocale()），这里同步取一次。
  locale: ipcRenderer.sendSync(IPC.localeGet) as Locale,
  getTabs: () => ipcRenderer.invoke(IPC.getTabs) as Promise<TabList>,
  switchTab: (tabId: TabId) => ipcRenderer.invoke(IPC.switchTab, tabId) as Promise<OpenOutcome>,
  closeTab: (tabId: TabId) => ipcRenderer.invoke(IPC.closeTab, tabId) as Promise<CloseTabOutcome>,
  getSnapshot: (tabId: TabId) =>
    ipcRenderer.invoke(IPC.getSnapshot, tabId) as Promise<WorkbookSnapshot | null>,
  newWorkbook: () => ipcRenderer.invoke(IPC.newWorkbook) as Promise<NewWorkbookOutcome>,
  open: () => ipcRenderer.invoke(IPC.open) as Promise<OpenOutcome>,
  listRecent: () => ipcRenderer.invoke(IPC.recentList) as Promise<readonly RecentItem[]>,
  openRecent: (path: string) =>
    ipcRenderer.invoke(IPC.recentOpen, path) as Promise<RecentOpenOutcome>,
  removeRecent: (path: string) =>
    ipcRenderer.invoke(IPC.recentRemove, path) as Promise<readonly RecentItem[]>,
  getWorkspace: () => ipcRenderer.invoke(IPC.workspaceGet) as Promise<WorkspaceState>,
  pickWorkspace: () => ipcRenderer.invoke(IPC.workspacePick) as Promise<WorkspacePickOutcome>,
  listWorkspaceChildren: (dir: string) =>
    ipcRenderer.invoke(IPC.workspaceList, dir) as Promise<WorkspaceChildrenOutcome>,
  openWorkspaceWorkbook: (dir: string) =>
    ipcRenderer.invoke(IPC.workspaceOpenWorkbook, dir) as Promise<WorkspaceOpenBookOutcome>,
  copyWorkspacePath: (target: string) =>
    ipcRenderer.invoke(IPC.workspaceCopyPath, target) as Promise<boolean>,
  createWorkspaceFolder: (parentDir: string, name: string) =>
    ipcRenderer.invoke(
      IPC.workspaceCreateFolder,
      parentDir,
      name,
    ) as Promise<WorkspaceCreateOutcome>,
  createWorkspaceWorkbook: (parentDir: string, name: string) =>
    ipcRenderer.invoke(
      IPC.workspaceCreateWorkbook,
      parentDir,
      name,
    ) as Promise<WorkspaceCreateOutcome>,
  renameWorkspaceEntry: (target: string, newName: string) =>
    ipcRenderer.invoke(IPC.workspaceRename, target, newName) as Promise<WorkspaceRenameOutcome>,
  refreshWorkspace: () => ipcRenderer.invoke(IPC.workspaceRefresh) as Promise<WorkspaceState>,
  getWorkspaceIndex: () =>
    ipcRenderer.invoke(IPC.workspaceIndexGet) as Promise<WorkspaceIndexState>,
  searchWorkspace: (request: WorkspaceSearchRequest) =>
    ipcRenderer.invoke(IPC.workspaceSearch, request) as Promise<WorkspaceSearchResult>,
  cancelWorkspaceSearch: (requestId: string) =>
    ipcRenderer.invoke(IPC.workspaceSearchCancel, requestId) as Promise<void>,
  onWorkspaceSearchProgress: (listener) => {
    const handler = (_event: unknown, progress: WorkspaceSearchProgress): void =>
      listener(progress);
    ipcRenderer.on(IPC.workspaceSearchProgress, handler);
    return () => {
      ipcRenderer.removeListener(IPC.workspaceSearchProgress, handler);
    };
  },
  reload: (tabId: TabId) => ipcRenderer.invoke(IPC.reload, tabId) as Promise<OpenOutcome>,
  apply: (tabId: TabId, transaction: Transaction) =>
    ipcRenderer.invoke(IPC.apply, tabId, transaction) as Promise<ApplyOutcome>,
  undo: (tabId: TabId) => ipcRenderer.invoke(IPC.undo, tabId) as Promise<HistoryOutcome>,
  redo: (tabId: TabId) => ipcRenderer.invoke(IPC.redo, tabId) as Promise<HistoryOutcome>,
  save: (tabId: TabId) => ipcRenderer.invoke(IPC.save, tabId) as Promise<SaveOutcome>,
  review: (tabId: TabId) => ipcRenderer.invoke(IPC.review, tabId) as Promise<ReviewOutcome>,
  externalDiff: (tabId: TabId) =>
    ipcRenderer.invoke(IPC.externalDiff, tabId) as Promise<ExternalDiffOutcome>,
  restoreDraft: (tabId: TabId) =>
    ipcRenderer.invoke(IPC.draftRestore, tabId) as Promise<DraftOutcome>,
  reviewDraft: (tabId: TabId) =>
    ipcRenderer.invoke(IPC.draftReview, tabId) as Promise<ReviewOutcome>,
  discardDraft: (tabId: TabId) =>
    ipcRenderer.invoke(IPC.draftDiscard, tabId) as Promise<DraftOutcome>,
  resolveMerge: (tabId: TabId, choices: Readonly<Record<string, MergeSide>>) =>
    ipcRenderer.invoke(IPC.resolveMerge, tabId, choices) as Promise<MergeOutcome>,
  resolveReload: (tabId: TabId) =>
    ipcRenderer.invoke(IPC.resolveReload, tabId) as Promise<ResolveReloadOutcome>,
  resolveKeepMine: (tabId: TabId) =>
    ipcRenderer.invoke(IPC.resolveKeepMine, tabId) as Promise<SaveOutcome>,
  importXlsx: () => ipcRenderer.invoke(IPC.importXlsx) as Promise<ImportPlanOutcome>,
  importConfirm: (request: ImportRequest) =>
    ipcRenderer.invoke(IPC.importConfirm, request) as Promise<ImportOutcome>,
  importUpdateConfirm: (request: ImportUpdateConfirmRequest) =>
    ipcRenderer.invoke(IPC.importUpdateConfirm, request) as Promise<ImportUpdateOutcome>,
  getImportReport: (tabId: TabId) =>
    ipcRenderer.invoke(IPC.importReport, tabId) as Promise<ImportSummary | null>,
  exportXlsx: (tabId: TabId) => ipcRenderer.invoke(IPC.exportXlsx, tabId) as Promise<ExportOutcome>,
  getUpdateState: () => ipcRenderer.invoke(IPC.updateGetState) as Promise<UpdateState>,
  checkForUpdates: () => ipcRenderer.invoke(IPC.updateCheck) as Promise<UpdateState>,
  downloadUpdate: () => ipcRenderer.invoke(IPC.updateDownload) as Promise<UpdateState>,
  installUpdate: () => ipcRenderer.invoke(IPC.updateInstall) as Promise<UpdateState>,
  openUpdateReleasePage: () =>
    ipcRenderer.invoke(IPC.updateOpenReleasePage) as Promise<UpdateState>,
  onSnapshotChanged: (listener) => {
    const handler = (
      _event: unknown,
      payload: { tabId: TabId; snapshot: WorkbookSnapshot },
    ): void => listener(payload);
    ipcRenderer.on(IPC.snapshotChanged, handler);
    return () => {
      ipcRenderer.removeListener(IPC.snapshotChanged, handler);
    };
  },
  onTabsChanged: (listener) => {
    const handler = (_event: unknown, tabs: TabList): void => listener(tabs);
    ipcRenderer.on(IPC.tabsChanged, handler);
    return () => {
      ipcRenderer.removeListener(IPC.tabsChanged, handler);
    };
  },
  onRecentChanged: (listener) => {
    const handler = (_event: unknown, items: readonly RecentItem[]): void => listener(items);
    ipcRenderer.on(IPC.recentChanged, handler);
    return () => {
      ipcRenderer.removeListener(IPC.recentChanged, handler);
    };
  },
  onWorkspaceChanged: (listener) => {
    const handler = (_event: unknown, state: WorkspaceState): void => listener(state);
    ipcRenderer.on(IPC.workspaceChanged, handler);
    return () => {
      ipcRenderer.removeListener(IPC.workspaceChanged, handler);
    };
  },
  onWorkspaceIndexChanged: (listener) => {
    const handler = (_event: unknown, summary: WorkspaceIndexSummary): void => listener(summary);
    ipcRenderer.on(IPC.workspaceIndexChanged, handler);
    return () => {
      ipcRenderer.removeListener(IPC.workspaceIndexChanged, handler);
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
  getSettings: () => ipcRenderer.invoke(IPC.settingsGet) as Promise<SettingsSnapshot>,
  setAutoSave: (enabled: boolean) =>
    ipcRenderer.invoke(IPC.settingsSetAutoSave, enabled) as Promise<SettingsSnapshot>,
  setLocale: (locale: Locale) =>
    ipcRenderer.invoke(IPC.settingsSetLocale, locale) as Promise<SettingsSnapshot>,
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
