/**
 * 「键盘快捷键」一览的投影：**从命令元数据生成，不在界面里手写第二份表**。
 *
 * 数据源只有 `apps/desktop/src/shared/commands.ts` 的 `id / titleKey / shortcut`：
 * - `shortcut === null` 的命令不出现（没快捷键就不占一行）；
 * - 分组按 id 前缀决定（`workbook.*` → 文件，`edit.*` → 编辑，`view.*` → 视图，
 *   `style.*` → 格式，其余 `sheet.*` / `data.*` → 数据）；
 * - 加速器写法是 Electron 的 `CmdOrCtrl+X`，显示时按平台换成 `Ctrl+X` / `⌘+X`。
 *
 * 纯函数：单测直接拿命令表跑，不启动 Electron。
 */
import { COMMANDS, type CommandId, type CommandMeta } from '../../desktop/src/shared/commands';
import { type MessageKey, t } from '../../desktop/src/shared/i18n';
import { IS_MAC } from './commands';

export type ShortcutGroup = 'file' | 'edit' | 'view' | 'format' | 'data';

/** 一览里的分组顺序：与常见菜单顺序一致，空分组不出现。 */
export const SHORTCUT_GROUPS: readonly ShortcutGroup[] = ['file', 'edit', 'view', 'format', 'data'];

export const SHORTCUT_GROUP_KEYS: Readonly<Record<ShortcutGroup, MessageKey>> = {
  file: 'shortcuts.group.file',
  edit: 'shortcuts.group.edit',
  view: 'shortcuts.group.view',
  format: 'shortcuts.group.format',
  data: 'shortcuts.group.data',
};

/** 命令 id 前缀 → 分组。只认前缀，不维护第二份 id 清单。 */
export function groupOfCommand(id: string): ShortcutGroup {
  if (id.startsWith('workbook.')) return 'file';
  if (id.startsWith('edit.')) return 'edit';
  if (id.startsWith('view.')) return 'view';
  if (id.startsWith('style.')) return 'format';
  return 'data';
}

/** `CmdOrCtrl+Shift+Z` → `Ctrl+Shift+Z`（Windows/Linux）或 `⌘+Shift+Z`（macOS）。 */
export function formatShortcut(accelerator: string, isMac: boolean = IS_MAC): string {
  const parts = accelerator.split('+');
  const key = parts.pop() ?? '';
  const modifiers = parts.map((part) => {
    const lower = part.trim().toLowerCase();
    if (lower === 'cmdorctrl' || lower === 'commandorcontrol') return isMac ? '⌘' : 'Ctrl';
    if (lower === 'cmd' || lower === 'command' || lower === 'meta') return isMac ? '⌘' : 'Win';
    if (lower === 'ctrl' || lower === 'control') return 'Ctrl';
    if (lower === 'alt' || lower === 'option') return isMac ? '⌥' : 'Alt';
    if (lower === 'shift') return isMac ? '⇧' : 'Shift';
    return part;
  });
  return [...modifiers, key].join('+');
}

export interface ShortcutEntry {
  readonly id: CommandId;
  readonly titleKey: MessageKey;
  /** 原始 Electron 加速器（诊断 / 测试用） */
  readonly accelerator: string;
  /** 给人看的写法（`Ctrl+S` / `⌘+S`） */
  readonly display: string;
}

export interface ShortcutSection {
  readonly group: ShortcutGroup;
  readonly entries: readonly ShortcutEntry[];
}

/** 命令元数据 → 按组排好的快捷键条目；没有快捷键的命令不出现。 */
export function shortcutSections(
  commands: readonly CommandMeta[] = COMMANDS,
  isMac: boolean = IS_MAC,
): ShortcutSection[] {
  const buckets = new Map<ShortcutGroup, ShortcutEntry[]>();
  for (const command of commands) {
    if (command.shortcut === null) continue;
    const group = groupOfCommand(command.id);
    const entries = buckets.get(group) ?? [];
    entries.push({
      id: command.id,
      titleKey: command.titleKey,
      accelerator: command.shortcut,
      display: formatShortcut(command.shortcut, isMac),
    });
    buckets.set(group, entries);
  }
  return SHORTCUT_GROUPS.flatMap((group) => {
    const entries = buckets.get(group);
    return entries === undefined || entries.length === 0 ? [] : [{ group, entries }];
  });
}

/**
 * 搜索框过滤：标题（当前语言）、按键写法、命令 id 任一命中即保留；空分组去掉。
 * `labelOf` 只为单测注入；界面里默认用当前语言词表。
 */
export function filterShortcutSections(
  sections: readonly ShortcutSection[],
  query: string,
  labelOf: (key: MessageKey) => string = (key) => t(key),
): ShortcutSection[] {
  const needle = query.trim().toLowerCase();
  if (needle === '') return [...sections];
  return sections.flatMap((section) => {
    const entries = section.entries.filter((entry) => {
      return (
        labelOf(entry.titleKey).toLowerCase().includes(needle) ||
        entry.display.toLowerCase().includes(needle) ||
        entry.accelerator.toLowerCase().includes(needle) ||
        entry.id.toLowerCase().includes(needle)
      );
    });
    return entries.length === 0 ? [] : [{ group: section.group, entries }];
  });
}
