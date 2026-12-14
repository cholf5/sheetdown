/**
 * preload：渲染层能看到的**全部**主进程能力。
 *
 * 这里只有四个方法（读快照 / 打开 / 重载 / 订阅变化），没有 `ipcRenderer` 本体、没有 `fs`、
 * 没有任意频道名——渲染层想干别的也没有入口。`contextIsolation` + `sandbox` 都开着。
 */
import { contextBridge, ipcRenderer } from 'electron';
import { IPC, type OpenOutcome, type SheetdownApi, type WorkbookSnapshot } from '../shared/ipc.js';

const api: SheetdownApi = {
  getSnapshot: () => ipcRenderer.invoke(IPC.getSnapshot) as Promise<WorkbookSnapshot | null>,
  open: () => ipcRenderer.invoke(IPC.open) as Promise<OpenOutcome>,
  reload: () => ipcRenderer.invoke(IPC.reload) as Promise<OpenOutcome>,
  onSnapshotChanged: (listener) => {
    const handler = (_event: unknown, snapshot: WorkbookSnapshot | null): void =>
      listener(snapshot);
    ipcRenderer.on(IPC.snapshotChanged, handler);
    return () => {
      ipcRenderer.removeListener(IPC.snapshotChanged, handler);
    };
  },
};

contextBridge.exposeInMainWorld('sheetdown', api);
