/**
 * 命令注册表的**元数据**：id / title / shortcut。
 *
 * 这一份是唯一真相：主进程用它建原生菜单（label + accelerator），渲染层用它注册快捷键
 * （以及侧栏 / 空状态的按钮）。`enabled` 的判据 `isEnabled` 也放在这里，两侧都能用；
 * `run` 的**实现**按端分开（主进程跑原生动作，渲染层跑状态切换）——同一个 id 在一个进程里
 * 只注册一次，所以不存在"两套菜单各写一遍标题"的机会。
 *
 * 登记五个：打开、重新加载、保存、切换 sheet（选一张）、下一张 sheet。
 * "保存"只在有 workbook 且有未保存改动时可用——没有 diff 的保存是纯粹的噪音。
 */

export const COMMAND_ID = {
  open: 'workbook.open',
  reload: 'workbook.reload',
  save: 'workbook.save',
  selectSheet: 'sheet.select',
  nextSheet: 'sheet.next',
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
];

export function commandById(id: CommandId): CommandMeta {
  const found = COMMANDS.find((command) => command.id === id);
  if (found === undefined) throw new Error(`未知命令：${id}`);
  return found;
}
