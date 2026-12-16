/**
 * 网格右键菜单的**结构与启用判据**（纯计算，不碰 Univer / DOM）。
 *
 * 菜单本身只做三件事：列出命令 id、按当前选区决定要不要置灰、点击时把 id 交回命令注册表。
 * 命令标题来自 `shared/commands.ts`（与原生菜单、工具栏同一份），这里不写第二套文案。
 *
 * 启用判据分三类：
 * - 剪切 / 复制 / 粘贴、清除内容：有选区就行（整行 / 整列 / 整表都可以）；
 * - 行 / 列插删：行操作要单元格或整行选区，列操作要单元格或整列选区（现行语义，见 README）；
 * - 隐藏 / 取消隐藏：只认对应轴的整行 / 整列选区；冻结以选区左上格为界，A1 不可冻结。
 */
import { COMMAND_ID, type CommandId } from '../../desktop/src/shared/commands';
import type { StyleSelection } from './grid-style';

export interface GridMenuContext {
  readonly hasWorkbook: boolean;
  readonly selection: StyleSelection | null;
  /** 当前表 `meta.toml` 的显式冻结值（`null` = 没写这个键） */
  readonly freezeRows: number | null;
  readonly freezeCols: number | null;
}

/**
 * 菜单分段：数组的每一项是一段，段与段之间画一条分隔线。
 * sheet 操作固定放在最后一段（与侧栏 sheet 菜单同一批命令）。
 */
export const GRID_MENU_SECTIONS: readonly (readonly CommandId[])[] = [
  [COMMAND_ID.cut, COMMAND_ID.copy, COMMAND_ID.paste],
  [COMMAND_ID.clear],
  [
    COMMAND_ID.insertRowsAbove,
    COMMAND_ID.insertRowsBelow,
    COMMAND_ID.deleteRows,
    COMMAND_ID.insertColumnsLeft,
    COMMAND_ID.insertColumnsRight,
    COMMAND_ID.deleteColumns,
  ],
  [COMMAND_ID.sortAscending, COMMAND_ID.sortDescending, COMMAND_ID.filter],
  [COMMAND_ID.hideRows, COMMAND_ID.showRows, COMMAND_ID.hideColumns, COMMAND_ID.showColumns],
  [COMMAND_ID.freezePanes, COMMAND_ID.unfreezePanes],
  [COMMAND_ID.appendRows, COMMAND_ID.appendColumns],
  [COMMAND_ID.createSheet, COMMAND_ID.renameSheet, COMMAND_ID.deleteSheet],
];

/** 这个菜单项在当前上下文中可不可点。不认识 / 不该出现在网格菜单里的命令一律 `false`。 */
export function gridMenuItemEnabled(id: CommandId, context: GridMenuContext): boolean {
  const selection = context.selection;
  const kind = selection?.kind ?? null;

  switch (id) {
    case COMMAND_ID.cut:
    case COMMAND_ID.copy:
    case COMMAND_ID.paste:
    case COMMAND_ID.clear:
      return selection !== null;

    case COMMAND_ID.insertRowsAbove:
    case COMMAND_ID.insertRowsBelow:
    case COMMAND_ID.deleteRows:
      return kind === 'cells' || kind === 'rows';

    case COMMAND_ID.insertColumnsLeft:
    case COMMAND_ID.insertColumnsRight:
    case COMMAND_ID.deleteColumns:
      return kind === 'cells' || kind === 'columns';

    case COMMAND_ID.sortAscending:
    case COMMAND_ID.sortDescending:
      return kind === 'cells' || kind === 'columns';

    case COMMAND_ID.filter:
      return context.hasWorkbook;

    case COMMAND_ID.hideRows:
    case COMMAND_ID.showRows:
      return kind === 'rows';

    case COMMAND_ID.hideColumns:
    case COMMAND_ID.showColumns:
      return kind === 'columns';

    case COMMAND_ID.freezePanes:
      return selection !== null && (selection.row > 0 || selection.col > 0);

    case COMMAND_ID.unfreezePanes:
      return context.freezeRows !== null || context.freezeCols !== null;

    case COMMAND_ID.appendRows:
    case COMMAND_ID.appendColumns:
    case COMMAND_ID.createSheet:
    case COMMAND_ID.renameSheet:
    case COMMAND_ID.deleteSheet:
      return context.hasWorkbook;

    default:
      return false;
  }
}
