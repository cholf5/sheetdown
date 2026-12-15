/**
 * 命令注册表的**元数据**：id / title / shortcut。
 *
 * 这一份是唯一真相：主进程用它建原生菜单（label + accelerator），渲染层用它注册快捷键
 * （以及侧栏 / 空状态的按钮）。`enabled` 的判据 `isEnabled` 也放在这里，两侧都能用；
 * `run` 的**实现**按端分开（主进程跑原生动作，渲染层跑状态切换）——同一个 id 在一个进程里
 * 只注册一次，所以不存在"两套菜单各写一遍标题"的机会。
 *
 * 登记二十四个：新建 workbook、打开、重新加载、保存、导入 xlsx、导出 xlsx、切换 sheet（选一张）、
 * 下一张 sheet，十个只走我们自己的样式命令（加粗 / 斜体 / 下划线 / 删除线 / 换行 / 字号 /
 * 字体色 / 背景色 / 水平对齐 / 垂直对齐），四个隐藏 / 取消隐藏行列，
 * 以及末尾加行 / 加列（只做末尾扩展，不做中间插入）。
 * “新建”与“打开”都不要求已有 workbook；“保存”只在有 workbook 且有未保存改动时可用——
 * 没有 diff 的保存是纯粹的噪音。“导出”只跟 workbook 走。
 */

export const COMMAND_ID = {
  newWorkbook: 'workbook.new',
  open: 'workbook.open',
  reload: 'workbook.reload',
  save: 'workbook.save',
  importXlsx: 'workbook.import',
  exportXlsx: 'workbook.export',
  selectSheet: 'sheet.select',
  nextSheet: 'sheet.next',
  styleBold: 'style.bold',
  styleItalic: 'style.italic',
  styleUnderline: 'style.underline',
  styleStrike: 'style.strike',
  styleWrap: 'style.wrap',
  styleSize: 'style.size',
  styleColor: 'style.color',
  styleBg: 'style.bg',
  styleAlign: 'style.align',
  styleValign: 'style.valign',
  hideRows: 'view.hide-rows',
  hideColumns: 'view.hide-columns',
  showRows: 'view.show-rows',
  showColumns: 'view.show-columns',
  appendRows: 'sheet.append-rows',
  appendColumns: 'sheet.append-columns',
} as const;

export type CommandId = (typeof COMMAND_ID)[keyof typeof COMMAND_ID];

/** 命令是否可用的上下文。主进程与渲染层都填全（主进程从 Document 读 dirty）。 */
export interface CommandContext {
  readonly hasWorkbook: boolean;
  readonly sheetCount: number;
  readonly sheetIndex: number;
  /** 有未保存改动（`dirtyUnits().length > 0`） */
  readonly dirty: boolean;
}

export interface CommandMeta {
  readonly id: CommandId;
  readonly title: string;
  /** Electron accelerator 写法；`null` = 没有快捷键 */
  readonly shortcut: string | null;
  isEnabled(context: CommandContext): boolean;
}

export const COMMANDS: readonly CommandMeta[] = [
  {
    // 新建不要求已有 workbook：空状态就是从零开始的入口（菜单与空状态按钮共用这一个 id）。
    id: COMMAND_ID.newWorkbook,
    title: '新建 workbook…',
    shortcut: 'CmdOrCtrl+N',
    isEnabled: () => true,
  },
  {
    id: COMMAND_ID.open,
    title: '打开 workbook…',
    shortcut: 'CmdOrCtrl+O',
    isEnabled: () => true,
  },
  {
    id: COMMAND_ID.reload,
    title: '重新加载',
    shortcut: 'CmdOrCtrl+R',
    isEnabled: (context) => context.hasWorkbook,
  },
  {
    id: COMMAND_ID.save,
    title: '保存',
    shortcut: 'CmdOrCtrl+S',
    isEnabled: (context) => context.hasWorkbook && context.dirty,
  },
  {
    // 导入永远开新窗口，所以空状态（还没打开 workbook）也能导入。
    id: COMMAND_ID.importXlsx,
    title: '导入 xlsx…',
    shortcut: null,
    isEnabled: () => true,
  },
  {
    id: COMMAND_ID.exportXlsx,
    title: '导出 xlsx…',
    shortcut: null,
    isEnabled: (context) => context.hasWorkbook,
  },
  {
    id: COMMAND_ID.selectSheet,
    title: '切换 sheet',
    shortcut: null,
    isEnabled: (context) => context.sheetCount > 0,
  },
  {
    id: COMMAND_ID.nextSheet,
    title: '下一张 sheet',
    shortcut: 'CmdOrCtrl+PageDown',
    isEnabled: (context) => context.sheetCount > 1,
  },
  {
    id: COMMAND_ID.styleBold,
    title: '加粗',
    shortcut: 'CmdOrCtrl+B',
    isEnabled: (context) => context.hasWorkbook,
  },
  {
    id: COMMAND_ID.styleItalic,
    title: '斜体',
    shortcut: 'CmdOrCtrl+I',
    isEnabled: (context) => context.hasWorkbook,
  },
  {
    id: COMMAND_ID.styleUnderline,
    title: '下划线',
    shortcut: 'CmdOrCtrl+U',
    isEnabled: (context) => context.hasWorkbook,
  },
  {
    id: COMMAND_ID.styleStrike,
    title: '删除线',
    shortcut: 'CmdOrCtrl+Shift+X',
    isEnabled: (context) => context.hasWorkbook,
  },
  {
    id: COMMAND_ID.styleWrap,
    title: '自动换行',
    shortcut: null,
    isEnabled: (context) => context.hasWorkbook,
  },
  {
    id: COMMAND_ID.styleSize,
    title: '字号',
    shortcut: null,
    isEnabled: (context) => context.hasWorkbook,
  },
  {
    id: COMMAND_ID.styleColor,
    title: '字体色',
    shortcut: null,
    isEnabled: (context) => context.hasWorkbook,
  },
  {
    id: COMMAND_ID.styleBg,
    title: '背景色',
    shortcut: null,
    isEnabled: (context) => context.hasWorkbook,
  },
  {
    id: COMMAND_ID.styleAlign,
    title: '水平对齐',
    shortcut: null,
    isEnabled: (context) => context.hasWorkbook,
  },
  {
    id: COMMAND_ID.styleValign,
    title: '垂直对齐',
    shortcut: null,
    isEnabled: (context) => context.hasWorkbook,
  },
  // 隐藏 / 取消隐藏：快捷键沿用 Excel 的那一套（Ctrl+9 / Ctrl+Shift+9 / Ctrl+0 / Ctrl+Shift+0）。
  // 只作用于整行 / 整列选区，走的是同一个 `style.set`——不是 Univer 自己的隐藏命令。
  {
    id: COMMAND_ID.hideRows,
    title: '隐藏行',
    shortcut: 'CmdOrCtrl+9',
    isEnabled: (context) => context.hasWorkbook,
  },
  {
    id: COMMAND_ID.hideColumns,
    title: '隐藏列',
    shortcut: 'CmdOrCtrl+0',
    isEnabled: (context) => context.hasWorkbook,
  },
  {
    id: COMMAND_ID.showRows,
    title: '取消隐藏行',
    shortcut: 'CmdOrCtrl+Shift+9',
    isEnabled: (context) => context.hasWorkbook,
  },
  {
    id: COMMAND_ID.showColumns,
    title: '取消隐藏列',
    shortcut: 'CmdOrCtrl+Shift+0',
    isEnabled: (context) => context.hasWorkbook,
  },
  // 末尾扩展（只做末尾，不做中间插入）：行是一行真的数据（写了就不丢），列只在有内容时才存在。
  {
    id: COMMAND_ID.appendRows,
    title: '在末尾加行',
    shortcut: null,
    isEnabled: (context) => context.hasWorkbook,
  },
  {
    id: COMMAND_ID.appendColumns,
    title: '在末尾加列',
    shortcut: null,
    isEnabled: (context) => context.hasWorkbook,
  },
];

export function commandById(id: CommandId): CommandMeta {
  const found = COMMANDS.find((command) => command.id === id);
  if (found === undefined) throw new Error(`未知命令：${id}`);
  return found;
}
