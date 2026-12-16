/**
 * 命令注册表的**元数据**：id / title / shortcut。
 *
 * 这一份是唯一真相：主进程用它建原生菜单（label + accelerator），渲染层用它注册快捷键
 * （以及侧栏 / 空状态的按钮）。`enabled` 的判据 `isEnabled` 也放在这里，两侧都能用；
 * `run` 的**实现**按端分开（主进程跑原生动作，渲染层跑状态切换）——同一个 id 在一个进程里
 * 只注册一次，所以不存在"两套菜单各写一遍标题"的机会。
 *
 * 登记五十二个：新建 workbook、打开、重新加载、保存、审阅改动、导入 xlsx、导出 xlsx、切换 sheet（选一张）、
 * 下一张 sheet，新建 / 改名 / 删除 sheet，查找 / 替换，剪切 / 复制 / 粘贴（转给引擎命令，见
 * `apps/ui/src/commands.ts` 的说明），清除内容，十个只走我们自己的样式命令（加粗 / 斜体 / 下划线 /
 * 删除线 / 换行 / 字号 / 字体色 / 背景色 / 水平对齐 / 垂直对齐），四个隐藏 / 取消隐藏行列，
 * 筛选（视图层），末尾加行 / 加列，中间插行（上方 / 下方）与删除行，以及中间插列（左侧 / 右侧）
 * 与删除列，按列升序 / 降序排序，冻结窗格 / 取消冻结（视图菜单），以及五个应用级入口（快速打开、
 * 定位、工作区搜索、设置、快捷键一览）。
 * “新建”与“打开”都不要求已有 workbook；“保存”只在有 workbook 且有未保存改动时可用——
 * 没有 diff 的保存是纯粹的噪音。“导出”只跟 workbook 走。
 */

import { type MessageKey, t } from './i18n/index.js';

export const COMMAND_ID = {
  newWorkbook: 'workbook.new',
  open: 'workbook.open',
  reload: 'workbook.reload',
  save: 'workbook.save',
  review: 'workbook.review',
  undo: 'edit.undo',
  redo: 'edit.redo',
  cut: 'edit.cut',
  copy: 'edit.copy',
  paste: 'edit.paste',
  clear: 'edit.clear',
  find: 'edit.find',
  replace: 'edit.replace',
  importXlsx: 'workbook.import',
  exportXlsx: 'workbook.export',
  selectSheet: 'sheet.select',
  nextSheet: 'sheet.next',
  createSheet: 'sheet.create',
  renameSheet: 'sheet.rename',
  deleteSheet: 'sheet.delete',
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
  filter: 'view.filter',
  sortAscending: 'data.sort-ascending',
  sortDescending: 'data.sort-descending',
  appendRows: 'sheet.append-rows',
  appendColumns: 'sheet.append-columns',
  insertRowsAbove: 'sheet.insert-rows-above',
  insertRowsBelow: 'sheet.insert-rows-below',
  deleteRows: 'sheet.delete-rows',
  insertColumnsLeft: 'sheet.insert-columns-left',
  insertColumnsRight: 'sheet.insert-columns-right',
  deleteColumns: 'sheet.delete-columns',
  freezePanes: 'view.freeze-panes',
  unfreezePanes: 'view.unfreeze-panes',
  quickOpen: 'view.quick-open',
  goTo: 'view.go-to',
  workspaceSearch: 'view.workspace-search',
  settings: 'view.settings',
  shortcuts: 'view.shortcuts',
} as const;

export type CommandId = (typeof COMMAND_ID)[keyof typeof COMMAND_ID];

/** 命令是否可用的上下文。主进程与渲染层都填全（主进程从 Document 读 dirty）。 */
export interface CommandContext {
  readonly hasWorkbook: boolean;
  readonly sheetCount: number;
  readonly sheetIndex: number;
  /** 有未保存改动（`dirtyUnits().length > 0`） */
  readonly dirty: boolean;
  /** 主进程撤销栈里有没有可撤销的一步 */
  readonly canUndo: boolean;
  /** 主进程重做栈里有没有可重做的一步 */
  readonly canRedo: boolean;
  /** 当前选区左上格（0 起算）；没有选区 / 没有表时为 `null` */
  readonly selectionTopLeft: { readonly row: number; readonly col: number } | null;
  /** 当前表 `meta.toml` 里显式写着的冻结值（`null` = 没写这个键） */
  readonly freezeRows: number | null;
  readonly freezeCols: number | null;
}

export interface CommandMeta {
  readonly id: CommandId;
  /** 词表键：菜单与按钮各自用 `t(titleKey)` 解析，不在两处各写一份文案 */
  readonly titleKey: MessageKey;
  /** Electron accelerator 写法；`null` = 没有快捷键 */
  readonly shortcut: string | null;
  isEnabled(context: CommandContext): boolean;
}

export const COMMANDS: readonly CommandMeta[] = [
  {
    // 新建不要求已有 workbook：空状态就是从零开始的入口（菜单与空状态按钮共用这一个 id）。
    id: COMMAND_ID.newWorkbook,
    titleKey: 'cmd.newWorkbook',
    shortcut: 'CmdOrCtrl+N',
    isEnabled: () => true,
  },
  {
    id: COMMAND_ID.open,
    titleKey: 'cmd.open',
    shortcut: 'CmdOrCtrl+O',
    isEnabled: () => true,
  },
  {
    id: COMMAND_ID.reload,
    titleKey: 'cmd.reload',
    shortcut: 'CmdOrCtrl+R',
    isEnabled: (context) => context.hasWorkbook,
  },
  {
    id: COMMAND_ID.save,
    titleKey: 'cmd.save',
    shortcut: 'CmdOrCtrl+S',
    isEnabled: (context) => context.hasWorkbook && context.dirty,
  },
  {
    // 审阅是单独的入口，不改保存的默认行为；干净文档也能打开（面板给空状态）。
    id: COMMAND_ID.review,
    titleKey: 'cmd.review',
    shortcut: 'CmdOrCtrl+Shift+S',
    isEnabled: (context) => context.hasWorkbook,
  },
  {
    // 撤销 / 重做走主进程唯一的快照栈；引擎自带的 undo 栈始终为空。
    id: COMMAND_ID.undo,
    titleKey: 'cmd.undo',
    shortcut: 'CmdOrCtrl+Z',
    isEnabled: (context) => context.hasWorkbook && context.canUndo,
  },
  {
    id: COMMAND_ID.redo,
    titleKey: 'cmd.redo',
    shortcut: 'CmdOrCtrl+Shift+Z',
    isEnabled: (context) => context.hasWorkbook && context.canRedo,
  },
  // 剪切 / 复制 / 粘贴：实现都是**引擎自己的命令**（`univer.command.cut|copy|paste`），
  // 渲染层只负责转交，不接管系统剪贴板。三个键由引擎自己处理（编辑文字时也要用），
  // 登记 shortcut 只为右键菜单显示提示；`matchShortcut` 会跳过它们。
  //
  // 粘贴在引擎里落成 `sheet.mutation.set-range-values`，不经过 `set-range-values` 命令；
  // 公式闸门因此在 mutation 层也挂了一道（判据与命令路径相同），非法公式整笔取消。
  {
    id: COMMAND_ID.cut,
    titleKey: 'cmd.cut',
    shortcut: 'CmdOrCtrl+X',
    isEnabled: (context) => context.hasWorkbook && context.selectionTopLeft !== null,
  },
  {
    id: COMMAND_ID.copy,
    titleKey: 'cmd.copy',
    shortcut: 'CmdOrCtrl+C',
    isEnabled: (context) => context.hasWorkbook && context.selectionTopLeft !== null,
  },
  {
    id: COMMAND_ID.paste,
    titleKey: 'cmd.paste',
    shortcut: 'CmdOrCtrl+V',
    isEnabled: (context) => context.hasWorkbook && context.selectionTopLeft !== null,
  },
  // 清除内容：实现是**引擎自己的命令**（`sheet.command.clear-selection-content`），渲染层只负责
  // 转交。删除键由引擎占用，登记 shortcut 只为右键菜单显示提示；`matchShortcut` 会跳过它。
  {
    id: COMMAND_ID.clear,
    titleKey: 'cmd.clear',
    shortcut: 'Delete',
    isEnabled: (context) => context.hasWorkbook && context.selectionTopLeft !== null,
  },
  // 查找 / 替换：浮条只读快照、只发 set-range-values 那一笔事务；不接管引擎自带的查找 UI。
  {
    id: COMMAND_ID.find,
    titleKey: 'cmd.find',
    shortcut: 'CmdOrCtrl+F',
    isEnabled: (context) => context.hasWorkbook,
  },
  {
    id: COMMAND_ID.replace,
    titleKey: 'cmd.replace',
    shortcut: 'CmdOrCtrl+H',
    isEnabled: (context) => context.hasWorkbook,
  },
  {
    // 导入永远开新窗口，所以空状态（还没打开 workbook）也能导入。
    id: COMMAND_ID.importXlsx,
    titleKey: 'cmd.importXlsx',
    shortcut: null,
    isEnabled: () => true,
  },
  {
    id: COMMAND_ID.exportXlsx,
    titleKey: 'cmd.exportXlsx',
    shortcut: null,
    isEnabled: (context) => context.hasWorkbook,
  },
  {
    id: COMMAND_ID.selectSheet,
    titleKey: 'cmd.selectSheet',
    shortcut: null,
    isEnabled: (context) => context.sheetCount > 0,
  },
  {
    id: COMMAND_ID.nextSheet,
    titleKey: 'cmd.nextSheet',
    shortcut: 'CmdOrCtrl+PageDown',
    isEnabled: (context) => context.sheetCount > 1,
  },
  // sheet 结构操作：新建不要求选区；改名 / 删除带一个 sheet 目录名参数（不传就是当前表）。
  {
    id: COMMAND_ID.createSheet,
    titleKey: 'cmd.createSheet',
    shortcut: null,
    isEnabled: (context) => context.hasWorkbook,
  },
  {
    id: COMMAND_ID.renameSheet,
    titleKey: 'cmd.renameSheet',
    shortcut: null,
    isEnabled: (context) => context.hasWorkbook,
  },
  {
    id: COMMAND_ID.deleteSheet,
    titleKey: 'cmd.deleteSheet',
    shortcut: null,
    isEnabled: (context) => context.hasWorkbook,
  },
  {
    id: COMMAND_ID.styleBold,
    titleKey: 'cmd.styleBold',
    shortcut: 'CmdOrCtrl+B',
    isEnabled: (context) => context.hasWorkbook,
  },
  {
    id: COMMAND_ID.styleItalic,
    titleKey: 'cmd.styleItalic',
    shortcut: 'CmdOrCtrl+I',
    isEnabled: (context) => context.hasWorkbook,
  },
  {
    id: COMMAND_ID.styleUnderline,
    titleKey: 'cmd.styleUnderline',
    shortcut: 'CmdOrCtrl+U',
    isEnabled: (context) => context.hasWorkbook,
  },
  {
    id: COMMAND_ID.styleStrike,
    titleKey: 'cmd.styleStrike',
    shortcut: 'CmdOrCtrl+Shift+X',
    isEnabled: (context) => context.hasWorkbook,
  },
  {
    id: COMMAND_ID.styleWrap,
    titleKey: 'cmd.styleWrap',
    shortcut: null,
    isEnabled: (context) => context.hasWorkbook,
  },
  {
    id: COMMAND_ID.styleSize,
    titleKey: 'cmd.styleSize',
    shortcut: null,
    isEnabled: (context) => context.hasWorkbook,
  },
  {
    id: COMMAND_ID.styleColor,
    titleKey: 'cmd.styleColor',
    shortcut: null,
    isEnabled: (context) => context.hasWorkbook,
  },
  {
    id: COMMAND_ID.styleBg,
    titleKey: 'cmd.styleBg',
    shortcut: null,
    isEnabled: (context) => context.hasWorkbook,
  },
  {
    id: COMMAND_ID.styleAlign,
    titleKey: 'cmd.styleAlign',
    shortcut: null,
    isEnabled: (context) => context.hasWorkbook,
  },
  {
    id: COMMAND_ID.styleValign,
    titleKey: 'cmd.styleValign',
    shortcut: null,
    isEnabled: (context) => context.hasWorkbook,
  },
  // 隐藏 / 取消隐藏：快捷键沿用 Excel 的那一套（Ctrl+9 / Ctrl+Shift+9 / Ctrl+0 / Ctrl+Shift+0）。
  // `Ctrl+0` 留给隐藏列——从 Excel 过来的人手指上是它；缩放重置因此用 `Ctrl+Alt+0`
  // （见 `apps/ui/src/grid-zoom.ts`，那条键不在命令表里登记）。
  // 只作用于整行 / 整列选区，走的是同一个 `style.set`——不是 Univer 自己的隐藏命令。
  {
    id: COMMAND_ID.hideRows,
    titleKey: 'cmd.hideRows',
    shortcut: 'CmdOrCtrl+9',
    isEnabled: (context) => context.hasWorkbook,
  },
  {
    id: COMMAND_ID.hideColumns,
    titleKey: 'cmd.hideColumns',
    shortcut: 'CmdOrCtrl+0',
    isEnabled: (context) => context.hasWorkbook,
  },
  {
    id: COMMAND_ID.showRows,
    titleKey: 'cmd.showRows',
    shortcut: 'CmdOrCtrl+Shift+9',
    isEnabled: (context) => context.hasWorkbook,
  },
  {
    id: COMMAND_ID.showColumns,
    titleKey: 'cmd.showColumns',
    shortcut: 'CmdOrCtrl+Shift+0',
    isEnabled: (context) => context.hasWorkbook,
  },
  // 筛选是**视图层**动作：打开面板、按列值临时隐藏行，不产生事务、不写盘。
  // 快捷键沿用表格软件的 Ctrl+Shift+L。
  {
    id: COMMAND_ID.filter,
    titleKey: 'cmd.filter',
    shortcut: 'CmdOrCtrl+Shift+L',
    isEnabled: (context) => context.hasWorkbook,
  },
  // 按列排序：只排数据行（表头不动），整行随数据走；有筛选时禁用（先清除筛选）。
  // 排序会写盘、进撤销栈；不重写公式引用（范围外有引用时渲染层先弹确认框）。
  {
    id: COMMAND_ID.sortAscending,
    titleKey: 'cmd.sortAscending',
    shortcut: null,
    isEnabled: (context) => context.hasWorkbook && context.selectionTopLeft !== null,
  },
  {
    id: COMMAND_ID.sortDescending,
    titleKey: 'cmd.sortDescending',
    shortcut: null,
    isEnabled: (context) => context.hasWorkbook && context.selectionTopLeft !== null,
  },
  // 末尾扩展（只做末尾，不做中间插入）：行是一行真的数据（写了就不丢），列只在有内容时才存在。
  {
    id: COMMAND_ID.appendRows,
    titleKey: 'cmd.appendRows',
    shortcut: null,
    isEnabled: (context) => context.hasWorkbook,
  },
  {
    id: COMMAND_ID.appendColumns,
    titleKey: 'cmd.appendColumns',
    shortcut: null,
    isEnabled: (context) => context.hasWorkbook,
  },
  {
    id: COMMAND_ID.insertRowsAbove,
    titleKey: 'cmd.insertRowsAbove',
    shortcut: null,
    isEnabled: (context) => context.hasWorkbook,
  },
  {
    id: COMMAND_ID.insertRowsBelow,
    titleKey: 'cmd.insertRowsBelow',
    shortcut: null,
    isEnabled: (context) => context.hasWorkbook,
  },
  {
    id: COMMAND_ID.deleteRows,
    titleKey: 'cmd.deleteRows',
    shortcut: null,
    isEnabled: (context) => context.hasWorkbook,
  },
  {
    id: COMMAND_ID.insertColumnsLeft,
    titleKey: 'cmd.insertColumnsLeft',
    shortcut: null,
    isEnabled: (context) => context.hasWorkbook,
  },
  {
    id: COMMAND_ID.insertColumnsRight,
    titleKey: 'cmd.insertColumnsRight',
    shortcut: null,
    isEnabled: (context) => context.hasWorkbook,
  },
  {
    id: COMMAND_ID.deleteColumns,
    titleKey: 'cmd.deleteColumns',
    shortcut: null,
    isEnabled: (context) => context.hasWorkbook,
  },
  // 冻结窗格 / 取消冻结：冻结以当前选区左上格为界（上方行 + 左侧列）；A1 没有可冻结的内容。
  // 没有合适的通用快捷键（不抢占常用键），入口放在原生「视图」菜单与网格右键菜单。
  {
    id: COMMAND_ID.freezePanes,
    titleKey: 'cmd.freezePanes',
    shortcut: null,
    isEnabled: (context) =>
      context.hasWorkbook &&
      context.selectionTopLeft !== null &&
      (context.selectionTopLeft.row > 0 || context.selectionTopLeft.col > 0),
  },
  {
    id: COMMAND_ID.unfreezePanes,
    titleKey: 'cmd.unfreezePanes',
    shortcut: null,
    isEnabled: (context) =>
      context.hasWorkbook && (context.freezeRows !== null || context.freezeCols !== null),
  },
  // 应用级入口：快速打开、工作区搜索、设置、快捷键一览。四个都是渲染层浮层，不要求已有 workbook；
  // 快捷键照常登记在这里，所以「键盘快捷键」一览从同一份元数据生成，不会漏项。
  // 设置页与快捷键一览是纯视图状态（浮层开着时其它快捷键不跑，Esc 关闭并把焦点还给网格）。
  {
    id: COMMAND_ID.quickOpen,
    titleKey: 'cmd.quickOpen',
    shortcut: 'CmdOrCtrl+P',
    isEnabled: () => true,
  },
  // 定位要求已有 workbook（没有网格就没有可跳的地址）。
  {
    id: COMMAND_ID.goTo,
    titleKey: 'cmd.goTo',
    shortcut: 'CmdOrCtrl+G',
    isEnabled: (context) => context.hasWorkbook,
  },
  {
    id: COMMAND_ID.workspaceSearch,
    titleKey: 'cmd.workspaceSearch',
    shortcut: 'CmdOrCtrl+Shift+F',
    isEnabled: () => true,
  },
  {
    id: COMMAND_ID.settings,
    titleKey: 'cmd.settings',
    shortcut: 'CmdOrCtrl+,',
    isEnabled: () => true,
  },
  {
    id: COMMAND_ID.shortcuts,
    titleKey: 'cmd.shortcuts',
    shortcut: 'F1',
    isEnabled: () => true,
  },
];

export function commandById(id: CommandId): CommandMeta {
  const found = COMMANDS.find((command) => command.id === id);
  if (found === undefined) throw new Error(t('common.unknownCommand', { id }));
  return found;
}
