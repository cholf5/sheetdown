/**
 * `Dialogs` 端口：选一个 workbook 目录，以及"有未保存改动，确定丢掉吗"这一问。
 *
 * 只有这两个能力，所以它是一个接口 + 一个 Electron 实现，而不是"对话框管理器"。
 * 测试 / e2e 直接把 `dialog.showOpenDialog` / `dialog.showMessageBoxSync` 换掉即可，
 * 业务代码不需要为可测性长分支。
 *
 * 确认框用**同步**版本：关窗（`close` 事件）必须在同一个 tick 里决定要不要拦下来，
 * 异步框只能"先拦下、再销毁"，那会在中途留下一个已经关了窗却还活着的会话。
 */
import { type BrowserWindow, dialog, type OpenDialogOptions } from 'electron';

export interface Dialogs {
  /** 用户取消返回 `null`（不是空串，也不是异常）。 */
  pickWorkbookDir(parent: BrowserWindow | null): Promise<string | null>;
  /** `true` = 用户选择放弃改动继续；`false` = 取消。 */
  confirmDiscard(parent: BrowserWindow | null, message: string): boolean;
}

const OPTIONS: OpenDialogOptions = {
  title: '打开 workbook',
  buttonLabel: '打开',
  properties: ['openDirectory'],
};

export function createDialogs(): Dialogs {
  return {
    async pickWorkbookDir(parent: BrowserWindow | null): Promise<string | null> {
      const result =
        parent === null
          ? await dialog.showOpenDialog(OPTIONS)
          : await dialog.showOpenDialog(parent, OPTIONS);
      if (result.canceled) return null;
      return result.filePaths[0] ?? null;
    },

    confirmDiscard(parent: BrowserWindow | null, message: string): boolean {
      const options = {
        type: 'warning' as const,
        title: '有未保存的改动',
        message,
        buttons: ['取消', '放弃改动'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      };
      const response =
        parent === null
          ? dialog.showMessageBoxSync(options)
          : dialog.showMessageBoxSync(parent, options);
      return response === 1;
    },
  };
}
