import { describe, expect, it } from 'vitest';
import { COMMAND_ID, COMMANDS } from '../../desktop/src/shared/commands';
import {
  filterShortcutSections,
  formatShortcut,
  groupOfCommand,
  SHORTCUT_GROUPS,
  type ShortcutGroup,
  shortcutSections,
} from '../src/shortcuts';

function idsOf(group: ShortcutGroup): string[] {
  const section = shortcutSections(COMMANDS, false).find((entry) => entry.group === group);
  return section === undefined ? [] : section.entries.map((entry) => entry.id);
}

describe('键盘快捷键一览（从命令元数据生成）', () => {
  it('加速器显示：Windows 用 Ctrl，macOS 用 ⌘ / ⇧', () => {
    expect(formatShortcut('CmdOrCtrl+S', false)).toBe('Ctrl+S');
    expect(formatShortcut('CmdOrCtrl+Shift+Z', false)).toBe('Ctrl+Shift+Z');
    expect(formatShortcut('CmdOrCtrl+,', false)).toBe('Ctrl+,');
    expect(formatShortcut('F1', false)).toBe('F1');
    expect(formatShortcut('Delete', false)).toBe('Delete');
    expect(formatShortcut('CmdOrCtrl+Shift+Z', true)).toBe('⌘+⇧+Z');
  });

  it('分组按 id 前缀：workbook → 文件，edit → 编辑，view → 视图，style → 格式，sheet/data → 数据', () => {
    expect(groupOfCommand(COMMAND_ID.save)).toBe('file');
    expect(groupOfCommand(COMMAND_ID.find)).toBe('edit');
    expect(groupOfCommand(COMMAND_ID.quickOpen)).toBe('view');
    expect(groupOfCommand(COMMAND_ID.styleBold)).toBe('format');
    expect(groupOfCommand(COMMAND_ID.nextSheet)).toBe('data');
    expect(groupOfCommand(COMMAND_ID.sortAscending)).toBe('data');
  });

  it('只收有快捷键的命令，分组齐全且保持命令表顺序', () => {
    const sections = shortcutSections(COMMANDS, false);
    expect(sections.map((section) => section.group)).toEqual([...SHORTCUT_GROUPS]);

    const expectedCount = COMMANDS.filter((command) => command.shortcut !== null).length;
    expect(sections.reduce((count, section) => count + section.entries.length, 0)).toBe(
      expectedCount,
    );
    for (const section of sections) {
      for (const entry of section.entries) expect(entry.accelerator).not.toBe('');
    }

    expect(idsOf('file')).toContain(COMMAND_ID.save);
    expect(idsOf('file')).not.toContain(COMMAND_ID.importXlsx);
    expect(idsOf('edit')).toEqual([
      COMMAND_ID.undo,
      COMMAND_ID.redo,
      COMMAND_ID.cut,
      COMMAND_ID.copy,
      COMMAND_ID.paste,
      COMMAND_ID.clear,
      COMMAND_ID.find,
      COMMAND_ID.replace,
    ]);
    expect(idsOf('view')).toContain(COMMAND_ID.quickOpen);
    expect(idsOf('view')).toContain(COMMAND_ID.settings);
    expect(idsOf('format')).toContain(COMMAND_ID.styleBold);
    expect(idsOf('data')).toEqual([COMMAND_ID.nextSheet]);
  });

  it('搜索按标题 / 按键 / id 过滤，空分组自动去掉', () => {
    const sections = shortcutSections(COMMANDS, false);
    const labelOf = (key: string) => (key === 'cmd.save' ? '保存' : key);

    // 标题里的字（当前语言）
    const saved = filterShortcutSections(sections, '保存', labelOf);
    expect(saved.map((section) => section.group)).toEqual(['file']);
    expect(saved[0]?.entries.map((entry) => entry.id)).toEqual([COMMAND_ID.save]);

    // 按键写法（子串匹配：`ctrl+p` 也会带出 `Ctrl+PageDown`，这是有意的模糊搜索）
    const byKey = filterShortcutSections(sections, 'ctrl+p', (key) => key);
    const viewSection = byKey.find((section) => section.group === 'view');
    expect(viewSection?.entries.map((entry) => entry.id)).toEqual([COMMAND_ID.quickOpen]);
    expect(byKey.map((section) => section.group)).toContain('data');

    // 命令 id
    const byId = filterShortcutSections(sections, 'style.bold', (key) => key);
    expect(byId.map((section) => section.group)).toEqual(['format']);

    // 空结果
    expect(filterShortcutSections(sections, '绝不存在的命令', (key) => key)).toEqual([]);
  });
});
