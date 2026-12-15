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

export interface Dialogs {
  /** 用户取消返回 `null`（不是空串，也不是异常）。 */
  pickWorkbookDir(parent: BrowserWindow | null): Promise<string | null>;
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
}

const WORKBOOK_OPTIONS: OpenDialogOptions = {
  title: '打开 workbook',
  buttonLabel: '打开',
  properties: ['openDirectory'],
};

const XLSX_OPTIONS: OpenDialogOptions = {
  title: '导入 xlsx',
  buttonLabel: '导入',
  properties: ['openFile'],
  filters: [{ name: 'Excel 工作簿', extensions: ['xlsx'] }],
};

const NEW_WORKBOOK_OPTIONS = (defaultPath: string): SaveDialogOptions => ({
  title: '新建 workbook',
  buttonLabel: '新建',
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
      const result =
        parent === null
          ? await dialog.showOpenDialog(WORKBOOK_OPTIONS)
          : await dialog.showOpenDialog(parent, WORKBOOK_OPTIONS);
      if (result.canceled) return null;
      return result.filePaths[0] ?? null;
    },

    async pickNewWorkbookPath(
      parent: BrowserWindow | null,
      defaultPath: string,
    ): Promise<string | null> {
      const options = NEW_WORKBOOK_OPTIONS(defaultPath);
      const result =
        parent === null
          ? await dialog.showSaveDialog(options)
          : await dialog.showSaveDialog(parent, options);
      if (result.canceled) return null;
      return result.filePath ?? null;
    },

    async pickXlsxFile(parent: BrowserWindow | null): Promise<string | null> {
      const result =
        parent === null
          ? await dialog.showOpenDialog(XLSX_OPTIONS)
          : await dialog.showOpenDialog(parent, XLSX_OPTIONS);
      if (result.canceled) return null;
      return result.filePaths[0] ?? null;
    },

    async pickParentDir(
      parent: BrowserWindow | null,
      defaultPath: string | null,
    ): Promise<string | null> {
      const options: OpenDialogOptions = {
        title: '导入到哪个目录（会在这里新建一棵 workbook 目录）',
        buttonLabel: '选这里',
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
        title: '导出 xlsx',
        buttonLabel: '导出',
        defaultPath,
        filters: [{ name: 'Excel 工作簿', extensions: ['xlsx'] }],
      };
      const result =
        parent === null
          ? await dialog.showSaveDialog(options)
          : await dialog.showSaveDialog(parent, options);
      if (result.canceled) return null;
      return result.filePath ?? null;
    },

    confirmDiscard(parent: BrowserWindow | null, message: string): boolean {
      return (
        ask(parent, {
          type: 'warning',
          title: '有未保存的改动',
          message,
          buttons: ['取消', '放弃改动'],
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
          title: '导出前需要先保存',
          message,
          detail: '导出的内容只来自当前这份快照；没有保存的改动必须落盘，才谈得上"导出的是什么"。',
          buttons: ['取消', '保存并导出'],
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
          title: '目标文件已存在',
          message: `目标文件已存在：${file}`,
          detail: '默认不覆盖（与 sd export 一致）。要覆盖就点"覆盖"。',
          buttons: ['取消', '覆盖'],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        }) === 1
      );
    },
  };
}
