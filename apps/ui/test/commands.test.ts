import { describe, expect, it } from 'vitest';
import { COMMAND_ID, COMMANDS, commandById } from '../../desktop/src/shared/commands';
import { CommandRegistry, ENGINE_OWNED_SHORTCUTS, matchesAccelerator } from '../src/commands';

function key(
  overrides: Partial<{
    key: string;
    ctrlKey: boolean;
    metaKey: boolean;
    altKey: boolean;
    shiftKey: boolean;
  }> = {},
) {
  return { key: 'o', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...overrides };
}

describe('命令注册表', () => {
  it('外壳命令 + 剪贴板 + sheet 结构 + 样式命令 + 隐藏行列 + 末尾扩展 + 撤销重做，id 唯一；保存的快捷键是 CmdOrCtrl+S', () => {
    expect(COMMANDS.map((command) => command.id)).toEqual([
      COMMAND_ID.newWorkbook,
      COMMAND_ID.open,
      COMMAND_ID.reload,
      COMMAND_ID.save,
      COMMAND_ID.review,
      COMMAND_ID.undo,
      COMMAND_ID.redo,
      COMMAND_ID.cut,
      COMMAND_ID.copy,
      COMMAND_ID.paste,
      COMMAND_ID.clear,
      COMMAND_ID.find,
      COMMAND_ID.replace,
      COMMAND_ID.importXlsx,
      COMMAND_ID.exportXlsx,
      COMMAND_ID.selectSheet,
      COMMAND_ID.nextSheet,
      COMMAND_ID.createSheet,
      COMMAND_ID.renameSheet,
      COMMAND_ID.deleteSheet,
      COMMAND_ID.styleBold,
      COMMAND_ID.styleItalic,
      COMMAND_ID.styleUnderline,
      COMMAND_ID.styleStrike,
      COMMAND_ID.styleWrap,
      COMMAND_ID.styleSize,
      COMMAND_ID.styleColor,
      COMMAND_ID.styleBg,
      COMMAND_ID.styleAlign,
      COMMAND_ID.styleValign,
      COMMAND_ID.hideRows,
      COMMAND_ID.hideColumns,
      COMMAND_ID.showRows,
      COMMAND_ID.showColumns,
      COMMAND_ID.filter,
      COMMAND_ID.sortAscending,
      COMMAND_ID.sortDescending,
      COMMAND_ID.appendRows,
      COMMAND_ID.appendColumns,
      COMMAND_ID.insertRowsAbove,
      COMMAND_ID.insertRowsBelow,
      COMMAND_ID.deleteRows,
      COMMAND_ID.insertColumnsLeft,
      COMMAND_ID.insertColumnsRight,
      COMMAND_ID.deleteColumns,
      COMMAND_ID.freezePanes,
      COMMAND_ID.unfreezePanes,
      COMMAND_ID.quickOpen,
      COMMAND_ID.goTo,
      COMMAND_ID.workspaceSearch,
      COMMAND_ID.settings,
      COMMAND_ID.shortcuts,
    ]);
    expect(new Set(COMMANDS.map((command) => command.id)).size).toBe(COMMANDS.length);
    expect(commandById(COMMAND_ID.newWorkbook).shortcut).toBe('CmdOrCtrl+N');
    expect(commandById(COMMAND_ID.save).shortcut).toBe('CmdOrCtrl+S');
    expect(commandById(COMMAND_ID.review).shortcut).toBe('CmdOrCtrl+Shift+S');
    expect(commandById(COMMAND_ID.undo).shortcut).toBe('CmdOrCtrl+Z');
    expect(commandById(COMMAND_ID.redo).shortcut).toBe('CmdOrCtrl+Shift+Z');
    // 清除内容的 Delete 归引擎所有（见 `ENGINE_OWNED_SHORTCUTS`），这里只登记给右键菜单显示提示。
    expect(commandById(COMMAND_ID.clear).shortcut).toBe('Delete');
    expect(commandById(COMMAND_ID.find).shortcut).toBe('CmdOrCtrl+F');
    expect(commandById(COMMAND_ID.replace).shortcut).toBe('CmdOrCtrl+H');
    expect(commandById(COMMAND_ID.styleBold).shortcut).toBe('CmdOrCtrl+B');
    expect(commandById(COMMAND_ID.styleStrike).shortcut).toBe('CmdOrCtrl+Shift+X');
    // 隐藏行列沿用 Excel 的键位（Ctrl+0 是隐藏列，缩放重置改用 Ctrl+Alt+0）；四个键位两两不同。
    expect(commandById(COMMAND_ID.hideRows).shortcut).toBe('CmdOrCtrl+9');
    expect(commandById(COMMAND_ID.showRows).shortcut).toBe('CmdOrCtrl+Shift+9');
    expect(commandById(COMMAND_ID.hideColumns).shortcut).toBe('CmdOrCtrl+0');
    expect(commandById(COMMAND_ID.showColumns).shortcut).toBe('CmdOrCtrl+Shift+0');
    // 冻结窗格没有合适的通用键位：不给快捷键，免得抢占常用键。
    expect(commandById(COMMAND_ID.sortAscending).shortcut).toBeNull();
    expect(commandById(COMMAND_ID.sortDescending).shortcut).toBeNull();
    expect(commandById(COMMAND_ID.freezePanes).shortcut).toBeNull();
    expect(commandById(COMMAND_ID.unfreezePanes).shortcut).toBeNull();
    // 应用级入口也登记在同一份元数据里，快捷键一览不会漏掉它们。
    expect(commandById(COMMAND_ID.quickOpen).shortcut).toBe('CmdOrCtrl+P');
    expect(commandById(COMMAND_ID.goTo).shortcut).toBe('CmdOrCtrl+G');
    expect(commandById(COMMAND_ID.workspaceSearch).shortcut).toBe('CmdOrCtrl+Shift+F');
    expect(commandById(COMMAND_ID.settings).shortcut).toBe('CmdOrCtrl+,');
    expect(commandById(COMMAND_ID.shortcuts).shortcut).toBe('F1');
    const shortcuts = COMMANDS.flatMap((command) =>
      command.shortcut === null ? [] : [command.shortcut],
    );
    expect(new Set(shortcuts).size).toBe(shortcuts.length);
  });

  it('删除与剪贴板键归引擎：应用层不把这些键抢走', () => {
    const ready = {
      hasWorkbook: true,
      sheetCount: 1,
      sheetIndex: 0,
      dirty: false,
      canUndo: false,
      canRedo: false,
      selectionTopLeft: { row: 1, col: 1 },
      freezeRows: null,
      freezeCols: null,
    };
    const registry = new CommandRegistry(() => ready);
    expect(ENGINE_OWNED_SHORTCUTS).toEqual(
      new Set([COMMAND_ID.cut, COMMAND_ID.copy, COMMAND_ID.paste, COMMAND_ID.clear]),
    );
    expect(registry.matchShortcut(key({ key: 'Delete' }))).toBeNull();
    expect(registry.matchShortcut(key({ key: 'x', ctrlKey: true }))).toBeNull();
    expect(registry.matchShortcut(key({ key: 'c', ctrlKey: true }))).toBeNull();
    expect(registry.matchShortcut(key({ key: 'v', ctrlKey: true }))).toBeNull();
    // 其它应用级快捷键照常命中（别把整个快捷键表都跳过了）。
    expect(registry.matchShortcut(key({ key: 'f', ctrlKey: true }))).toBe(COMMAND_ID.find);
  });

  it('新建 / 打开永远可用；重载要有 workbook；保存只在脏的时候可用；切表要有表', () => {
    const idle = {
      hasWorkbook: false,
      sheetCount: 0,
      sheetIndex: -1,
      dirty: false,
      canUndo: false,
      canRedo: false,
      selectionTopLeft: null,
      freezeRows: null,
      freezeCols: null,
    };
    const ready = {
      hasWorkbook: true,
      sheetCount: 2,
      sheetIndex: 0,
      dirty: false,
      canUndo: true,
      canRedo: true,
      selectionTopLeft: { row: 2, col: 1 },
      freezeRows: null,
      freezeCols: null,
    };
    expect(commandById(COMMAND_ID.newWorkbook).isEnabled(idle)).toBe(true);
    expect(commandById(COMMAND_ID.open).isEnabled(idle)).toBe(true);
    expect(commandById(COMMAND_ID.reload).isEnabled(idle)).toBe(false);
    expect(commandById(COMMAND_ID.reload).isEnabled(ready)).toBe(true);
    expect(commandById(COMMAND_ID.save).isEnabled(ready)).toBe(false);
    expect(commandById(COMMAND_ID.save).isEnabled({ ...ready, dirty: true })).toBe(true);
    expect(
      commandById(COMMAND_ID.save).isEnabled({ ...ready, dirty: true, hasWorkbook: false }),
    ).toBe(false);
    // 审阅是独立入口：干净文档也能打开（面板给空状态），没有 workbook 时不可用。
    expect(commandById(COMMAND_ID.review).isEnabled(ready)).toBe(true);
    expect(commandById(COMMAND_ID.review).isEnabled({ ...ready, dirty: true })).toBe(true);
    expect(commandById(COMMAND_ID.review).isEnabled(idle)).toBe(false);
    expect(commandById(COMMAND_ID.undo).isEnabled(ready)).toBe(true);
    expect(commandById(COMMAND_ID.undo).isEnabled({ ...ready, canUndo: false })).toBe(false);
    expect(commandById(COMMAND_ID.redo).isEnabled(ready)).toBe(true);
    expect(commandById(COMMAND_ID.redo).isEnabled({ ...ready, canRedo: false })).toBe(false);
    expect(commandById(COMMAND_ID.undo).isEnabled(idle)).toBe(false);
    expect(commandById(COMMAND_ID.find).isEnabled(idle)).toBe(false);
    expect(commandById(COMMAND_ID.find).isEnabled(ready)).toBe(true);
    expect(commandById(COMMAND_ID.goTo).isEnabled(ready)).toBe(true);
    expect(commandById(COMMAND_ID.goTo).isEnabled(idle)).toBe(false);
    expect(commandById(COMMAND_ID.replace).isEnabled(idle)).toBe(false);
    expect(commandById(COMMAND_ID.replace).isEnabled(ready)).toBe(true);
    expect(commandById(COMMAND_ID.selectSheet).isEnabled(idle)).toBe(false);
    // 导入永远可用（它开新窗口，空状态也能用）；导出跟 workbook 走。
    expect(commandById(COMMAND_ID.importXlsx).isEnabled(idle)).toBe(true);
    expect(commandById(COMMAND_ID.exportXlsx).isEnabled(idle)).toBe(false);
    expect(commandById(COMMAND_ID.exportXlsx).isEnabled(ready)).toBe(true);
    expect(commandById(COMMAND_ID.nextSheet).isEnabled({ ...ready, sheetCount: 1 })).toBe(false);
  });

  it('冻结窗格：无选区 / A1 时禁用；取消冻结只在当前表有显式冻结值时可用', () => {
    const base = {
      hasWorkbook: true,
      sheetCount: 1,
      sheetIndex: 0,
      dirty: false,
      canUndo: false,
      canRedo: false,
      selectionTopLeft: { row: 2, col: 1 },
      freezeRows: null,
      freezeCols: null,
    };
    expect(commandById(COMMAND_ID.freezePanes).isEnabled(base)).toBe(true);
    // B1 / A2 只有一个方向可冻，仍然可以冻结
    expect(
      commandById(COMMAND_ID.freezePanes).isEnabled({
        ...base,
        selectionTopLeft: { row: 0, col: 1 },
      }),
    ).toBe(true);
    expect(
      commandById(COMMAND_ID.freezePanes).isEnabled({
        ...base,
        selectionTopLeft: { row: 1, col: 0 },
      }),
    ).toBe(true);
    // A1 没有上方行 / 左侧列：禁用
    expect(
      commandById(COMMAND_ID.freezePanes).isEnabled({
        ...base,
        selectionTopLeft: { row: 0, col: 0 },
      }),
    ).toBe(false);
    // 无选区 / 没有 workbook：禁用
    expect(commandById(COMMAND_ID.freezePanes).isEnabled({ ...base, selectionTopLeft: null })).toBe(
      false,
    );
    expect(commandById(COMMAND_ID.freezePanes).isEnabled({ ...base, hasWorkbook: false })).toBe(
      false,
    );

    // 取消冻结：当前表没有显式冻结值就禁用；freeze_rows=0（手改文件）也算显式值（需要删键）
    expect(commandById(COMMAND_ID.unfreezePanes).isEnabled(base)).toBe(false);
    expect(commandById(COMMAND_ID.unfreezePanes).isEnabled({ ...base, freezeRows: 2 })).toBe(true);
    expect(commandById(COMMAND_ID.unfreezePanes).isEnabled({ ...base, freezeCols: 1 })).toBe(true);
    expect(commandById(COMMAND_ID.unfreezePanes).isEnabled({ ...base, freezeRows: 0 })).toBe(true);
    expect(
      commandById(COMMAND_ID.unfreezePanes).isEnabled({
        ...base,
        hasWorkbook: false,
        freezeRows: 2,
      }),
    ).toBe(false);
  });
});

describe('matchesAccelerator', () => {
  it('Ctrl/Cmd + O 命中打开', () => {
    // 非 macOS 上 CmdOrCtrl 就是 Ctrl；测试跑在 Node 里，没有 Mac 的 navigator。
    expect(matchesAccelerator('CmdOrCtrl+O', key({ ctrlKey: true }))).toBe(true);
    expect(matchesAccelerator('CmdOrCtrl+O', key())).toBe(false);
    expect(matchesAccelerator('CmdOrCtrl+O', key({ ctrlKey: true, shiftKey: true }))).toBe(false);
  });

  it('PageDown 这种键名按字面比，大小写不敏感', () => {
    expect(matchesAccelerator('CmdOrCtrl+PageDown', key({ key: 'PageDown', ctrlKey: true }))).toBe(
      true,
    );
    expect(matchesAccelerator('CmdOrCtrl+PageDown', key({ key: 'pagedown', ctrlKey: true }))).toBe(
      true,
    );
    expect(matchesAccelerator('CmdOrCtrl+PageDown', key({ key: 'PageUp', ctrlKey: true }))).toBe(
      false,
    );
  });

  it('认不出的修饰键一律不命中（宁可漏按，不要误触）', () => {
    expect(matchesAccelerator('Hyper+O', key({ key: 'o' }))).toBe(false);
  });

  it('隐藏行列的键位与 Excel 一致，且 Ctrl+9 不会误命中 Ctrl+Shift+9', () => {
    expect(matchesAccelerator('CmdOrCtrl+9', key({ key: '9', ctrlKey: true }))).toBe(true);
    expect(
      matchesAccelerator('CmdOrCtrl+9', key({ key: '9', ctrlKey: true, shiftKey: true })),
    ).toBe(false);
    expect(
      matchesAccelerator('CmdOrCtrl+Shift+0', key({ key: '0', ctrlKey: true, shiftKey: true })),
    ).toBe(true);
    expect(matchesAccelerator('CmdOrCtrl+Shift+0', key({ key: '0', ctrlKey: true }))).toBe(false);
  });
});
