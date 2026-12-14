/**
 * preload：渲染层能看到的**全部**主进程能力。
 *
 * 这里只有六个方法（读快照 / 打开 / 重载 / 提交事务 / 保存 / 两个订阅），没有 `ipcRenderer` 本体、
 * 没有 `fs`、没有任意频道名——渲染层想干别的也没有入口。`contextIsolation` + `sandbox` 都开着。
 */

import type { Transaction } from '@sheetdown/model';
import { contextBridge, ipcRenderer } from 'electron';
import {
  type ApplyOutcome,
  IPC,
  type Notice,
  type OpenOutcome,
  type SaveOutcome,
  type SheetdownApi,
  type WorkbookSnapshot,
} from '../shared/ipc.js';

const api: SheetdownApi = {
  getSnapshot: () => ipcRenderer.invoke(IPC.getSnapshot) as Promise<WorkbookSnapshot | null>,
  open: () => ipcRenderer.invoke(IPC.open) as Promise<OpenOutcome>,
  reload: () => ipcRenderer.invoke(IPC.reload) as Promise<OpenOutcome>,
  apply: (transaction: Transaction) =>
    ipcRenderer.invoke(IPC.apply, transaction) as Promise<ApplyOutcome>,
  save: () => ipcRenderer.invoke(IPC.save) as Promise<SaveOutcome>,
  onSnapshotChanged: (listener) => {
    const handler = (_event: unknown, snapshot: WorkbookSnapshot | null): void =>
      listener(snapshot);
    ipcRenderer.on(IPC.snapshotChanged, handler);
    return () => {
      ipcRenderer.removeListener(IPC.snapshotChanged, handler);
    };
  },
  onNotice: (listener) => {
    const handler = (_event: unknown, notice: Notice): void => listener(notice);
    ipcRenderer.on(IPC.notice, handler);
    return () => {
      ipcRenderer.removeListener(IPC.notice, handler);
    };
  },
};

contextBridge.exposeInMainWorld('sheetdown', api);
