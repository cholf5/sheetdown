/**
 * `Dialogs` 端口：所有"要用户点一下"的壳能力，集中在一个接口里。
 *
 * 选目录（打开 workbook / 导入的目标父目录）、选 xlsx 文件、选导出目标、以及三个确认框
 * （丢弃改动 / 先保存再导出 / 覆盖已存在文件）。e2e 直接把 `dialog.*` 换掉即可，
 * 业务代码不需要为可测性长分支。
 *
 * 确认框用**同步**版本：关窗（`close` 事件）必须在同一个 tick 里决定要不要拦下来，
 * 异步框只能"先拦下、再销毁"，那会在中途留下一个已经关了窗却还活着的会话。
 */
import {
  type BrowserWindow,
  dialog,
  type OpenDialogOptions,
  type SaveDialogOptions,
} from 'electron';
import { t } from '../shared/i18n/index.js';
import { isE2E } from './e2e-mode.js';

export interface Dialogs {
  /** 用户取消返回 `null`（不是空串，也不是异常）。 */
  pickWorkbookDir(parent: BrowserWindow | null): Promise<string | null>;
  /** 选一个目录当作工作区（里面可以直接或间接放多个 workbook）。 */
  pickWorkspaceDir(parent: BrowserWindow | null): Promise<string | null>;
  /**
   * 新建 workbook 的位置：用"另存为"式对话框让用户选父目录并输入目录名。
   *
   * **不设 filters**：workbook 是目录，不是文件；筛选器只会让对话框看起来像在选一个文件。
   * 返回值就是 workbook 目录本身（不存在 / 空目录 / 非空都交给 `createWorkbookDir` 判）。
   */
  pickNewWorkbookPath(parent: BrowserWindow | null, defaultPath: string): Promise<string | null>;
  /** 选要导入的 `.xlsx` 文件。 */
  pickXlsxFile(parent: BrowserWindow | null): Promise<string | null>;
  /** 选导入目标的**父目录**（默认从 xlsx 所在目录开始）。 */
  pickParentDir(parent: BrowserWindow | null, defaultPath: string | null): Promise<string | null>;
  /** 选导出目标文件（默认 `目录名.xlsx`）。 */
  pickXlsxTarget(parent: BrowserWindow | null, defaultPath: string): Promise<string | null>;
  /** `true` = 用户选择放弃改动继续；`false` = 取消。 */
  confirmDiscard(parent: BrowserWindow | null, message: string): boolean;
  /** 有未保存改动时导出：`true` = 先保存再导出；`false` = 取消导出（一个文件都不生成）。 */
  confirmSaveBeforeExport(parent: BrowserWindow | null, message: string): boolean;
  /** 目标文件已存在：`true` = 用户显式确认覆盖；`false` = 默认拒绝。 */
  confirmOverwrite(parent: BrowserWindow | null, file: string): boolean;
  /**
   * 导入更新时目标标签脏着：三选一。
   *
   * `save` = 先存再更新；`discard` = 丢弃未保存改动继续；`cancel` = 什么都不做。
   */
  confirmUpdateDirty(parent: BrowserWindow | null, message: string): 'save' | 'discard' | 'cancel';
  /**
   * 点「立即重启安装」时还有标签脏着：三选一。
   *
   * `save` = 保存并重启；`discard` = 不保存直接重启；`cancel` = 取消安装。
   */
  confirmRestartDirty(parent: BrowserWindow | null, message: string): 'save' | 'discard' | 'cancel';
}

// 对话框的文字在每次弹出时按当前界面语言现取：菜单里切了语言，下一次弹框就是新语言。
const workbookOptions = (): OpenDialogOptions => ({
  title: t('dialog.workbook.openTitle'),
  buttonLabel: t('dialog.btnOpen'),
  properties: ['openDirectory'],
});

const workspaceOptions = (): OpenDialogOptions => ({
  title: t('dialog.workspace.openTitle'),
  buttonLabel: t('dialog.btnOpen'),
  properties: ['openDirectory'],
});

const xlsxOptions = (): OpenDialogOptions => ({
  title: t('dialog.xlsxImportTitle'),
  buttonLabel: t('dialog.btnImport'),
  properties: ['openFile'],
  filters: [{ name: t('dialog.filterXlsx'), extensions: ['xlsx'] }],
});

const newWorkbookOptions = (defaultPath: string): SaveDialogOptions => ({
  title: t('dialog.workbook.newTitle'),
  buttonLabel: t('dialog.btnNew'),
  defaultPath,
  // 不设 filters：这里选的是**目录**。用户输入的名字就是目录名，见 `createWorkbookDir`。
});

type MessageBoxOptions = Parameters<typeof dialog.showMessageBoxSync>[0];

function ask(parent: BrowserWindow | null, options: MessageBoxOptions): number {
  return parent === null
    ? dialog.showMessageBoxSync(options)
    : dialog.showMessageBoxSync(parent, options);
}

export function createDialogs(): Dialogs {
  return {
    async pickWorkbookDir(parent: BrowserWindow | null): Promise<string | null> {
      const options = workbookOptions();
      const result =
        parent === null
          ? await dialog.showOpenDialog(options)
          : await dialog.showOpenDialog(parent, options);
      if (result.canceled) return null;
      return result.filePaths[0] ?? null;
    },

    async pickWorkspaceDir(parent: BrowserWindow | null): Promise<string | null> {
      const options = workspaceOptions();
      const result =
        parent === null
          ? await dialog.showOpenDialog(options)
          : await dialog.showOpenDialog(parent, options);
      if (result.canceled) return null;
      return result.filePaths[0] ?? null;
    },

    async pickNewWorkbookPath(
      parent: BrowserWindow | null,
      defaultPath: string,
    ): Promise<string | null> {
      const options = newWorkbookOptions(defaultPath);
      const result =
        parent === null
          ? await dialog.showSaveDialog(options)
          : await dialog.showSaveDialog(parent, options);
      if (result.canceled) return null;
      return result.filePath ?? null;
    },

    async pickXlsxFile(parent: BrowserWindow | null): Promise<string | null> {
      const options = xlsxOptions();
      const result =
        parent === null
          ? await dialog.showOpenDialog(options)
          : await dialog.showOpenDialog(parent, options);
      if (result.canceled) return null;
      return result.filePaths[0] ?? null;
    },

    async pickParentDir(
      parent: BrowserWindow | null,
      defaultPath: string | null,
    ): Promise<string | null> {
      const options: OpenDialogOptions = {
        title: t('dialog.parentDirTitle'),
        buttonLabel: t('dialog.btnChooseHere'),
        properties: ['openDirectory', 'createDirectory'],
        ...(defaultPath === null ? {} : { defaultPath }),
      };
      const result =
        parent === null
          ? await dialog.showOpenDialog(options)
          : await dialog.showOpenDialog(parent, options);
      if (result.canceled) return null;
      return result.filePaths[0] ?? null;
    },

    async pickXlsxTarget(
      parent: BrowserWindow | null,
      defaultPath: string,
    ): Promise<string | null> {
      const options = {
        title: t('dialog.xlsxExportTitle'),
        buttonLabel: t('dialog.btnExport'),
        defaultPath,
        filters: [{ name: t('dialog.filterXlsx'), extensions: ['xlsx'] }],
      };
      const result =
        parent === null
          ? await dialog.showSaveDialog(options)
          : await dialog.showSaveDialog(parent, options);
      if (result.canceled) return null;
      return result.filePath ?? null;
    },

    confirmDiscard(parent: BrowserWindow | null, message: string): boolean {
      // e2e：关窗 / 关标签 / 重新加载的守卫一律当作"用户已放弃改动"。模态框会把测试进程
      // 永远拦在退出前（见 `e2e-mode.ts`）；产品模式（没有 `SHEETDOWN_E2E`）行为不变。
      if (isE2E) return true;
      return (
        ask(parent, {
          type: 'warning',
          title: t('dialog.discardTitle'),
          message,
          buttons: [t('common.cancel'), t('dialog.discardButton')],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        }) === 1
      );
    },

    confirmSaveBeforeExport(parent: BrowserWindow | null, message: string): boolean {
      return (
        ask(parent, {
          type: 'warning',
          title: t('dialog.saveBeforeExportTitle'),
          message,
          detail: t('dialog.saveBeforeExportDetail'),
          buttons: [t('common.cancel'), t('dialog.saveBeforeExportButton')],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        }) === 1
      );
    },

    confirmOverwrite(parent: BrowserWindow | null, file: string): boolean {
      return (
        ask(parent, {
          type: 'warning',
          title: t('dialog.overwriteTitle'),
          message: t('dialog.overwriteMessage', { file }),
          detail: t('dialog.overwriteDetail'),
          buttons: [t('common.cancel'), t('dialog.overwriteButton')],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        }) === 1
      );
    },

    confirmUpdateDirty(
      parent: BrowserWindow | null,
      message: string,
    ): 'save' | 'discard' | 'cancel' {
      // 按钮顺序固定：取消 / 丢弃 / 保存。保存摆在最后并做默认按钮，误点回车不会丢改动。
      const choice = ask(parent, {
        type: 'warning',
        title: t('dialog.updateDirtyTitle'),
        message,
        detail: t('dialog.updateDirtyDetail'),
        buttons: [
          t('common.cancel'),
          t('dialog.updateDiscardButton'),
          t('dialog.updateSaveButton'),
        ],
        defaultId: 2,
        cancelId: 0,
        noLink: true,
      });
      if (choice === 2) return 'save';
      if (choice === 1) return 'discard';
      return 'cancel';
    },

    confirmRestartDirty(
      parent: BrowserWindow | null,
      message: string,
    ): 'save' | 'discard' | 'cancel' {
      // 按钮顺序固定：取消 / 不保存直接重启 / 保存并重启。默认落在保存，误按回车不丢改动。
      const choice = ask(parent, {
        type: 'warning',
        title: t('dialog.restartDirtyTitle'),
        message,
        detail: t('dialog.restartDirtyDetail'),
        buttons: [
          t('common.cancel'),
          t('dialog.restartDiscardButton'),
          t('dialog.restartSaveButton'),
        ],
        defaultId: 2,
        cancelId: 0,
        noLink: true,
      });
      if (choice === 2) return 'save';
      if (choice === 1) return 'discard';
      return 'cancel';
    },
  };
}
