/**
 * `Dialogs` 端口：选一个 workbook 目录。
 *
 * 只有这一个能力，所以它是一个接口 + 一个 Electron 实现，而不是"对话框管理器"。
 * 测试 / e2e 直接把 `dialog.showOpenDialog` 换掉即可，业务代码不需要为可测性长分支。
 */
import { type BrowserWindow, dialog, type OpenDialogOptions } from 'electron';

export interface Dialogs {
  /** 用户取消返回 `null`（不是空串，也不是异常）。 */
  pickWorkbookDir(parent: BrowserWindow | null): Promise<string | null>;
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
  };
}
