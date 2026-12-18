/**
 * 主题 e2e：主题只换外壳 CSS 变量，网格画布保持文件真实颜色（屏幕色就是文件色）。
 *
 * 四条口径（与验收单一一对应）：
 * 1. 切到 dark：侧栏 / 状态栏背景变暗，设置页与原生菜单单选同步；
 * 2. 网格单元格背景与文字颜色不变：带 style.css 颜色的 B2 做样式 + 像素断言，
 *    且不重建网格（workbookId 不变）、选区 / dirty / 撤销栈不变；
 * 3. 重开应用主题保持（读 settings.json）；
 * 4. `system` 模式用 Playwright `colorScheme` 模拟系统深浅色切换：外壳实时跟随，网格仍不变。
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { closeApp, launchApp } from './app.mjs';
import { createStyleFixtureWorkbook } from './fixture.mjs';
import { pressShortcut } from './shortcuts.mjs';

const THEME_HINT = '深色模式不改表格颜色，屏幕色就是文件色。';

async function clickMenu(app, id) {
  await app.evaluate(({ Menu, BrowserWindow }, itemId) => {
    const item = Menu.getApplicationMenu()?.getMenuItemById(itemId);
    if (item === null || item === undefined) throw new Error(`菜单里没有 ${itemId}`);
    item.click(item, BrowserWindow.getAllWindows()[0], {});
  }, id);
}

function themeMenuState(app) {
  return app.evaluate(({ Menu }) => {
    const menu = Menu.getApplicationMenu();
    return {
      system: menu?.getMenuItemById('theme-system')?.checked ?? null,
      light: menu?.getMenuItemById('theme-light')?.checked ?? null,
      dark: menu?.getMenuItemById('theme-dark')?.checked ?? null,
    };
  });
}

async function waitForMenu(app, predicate, timeout = 10_000) {
  const started = Date.now();
  for (;;) {
    const state = await themeMenuState(app);
    if (predicate(state)) return state;
    if (Date.now() - started > timeout) {
      throw new Error(`菜单没有在预期时间内变化：${JSON.stringify(state)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function waitForSettingsFile(userData, predicate, timeout = 10_000) {
  const file = path.join(userData, 'settings.json');
  const started = Date.now();
  for (;;) {
    try {
      const parsed = JSON.parse(await readFile(file, 'utf8'));
      if (predicate(parsed)) return parsed;
    } catch {
      // 文件还没写出来：继续等。
    }
    if (Date.now() - started > timeout) throw new Error('settings.json 没有在预期时间内更新');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function waitForTheme(page, theme, timeout = 10_000) {
  await page.waitForFunction(
    (expected) => document.documentElement.dataset.theme === expected,
    theme,
    { timeout },
  );
}

function rgbBrightness(value) {
  const match = value.match(/rgba?\(([^)]+)\)/u);
  if (match === null) throw new Error(`不是 RGB 颜色：${value}`);
  const [r, g, b] = match[1]
    .split(/[,\s/]+/u)
    .filter(Boolean)
    .slice(0, 3)
    .map(Number);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

async function shellColors(page) {
  return page.evaluate(() => {
    const sidebar = getComputedStyle(document.querySelector('[data-testid="sidebar"]'));
    const statusbar = getComputedStyle(document.querySelector('[data-testid="statusbar"]'));
    return {
      sidebarBg: sidebar.backgroundColor,
      sidebarText: sidebar.color,
      statusbarBg: statusbar.backgroundColor,
      statusbarText: statusbar.color,
    };
  });
}

async function openStyledWorkbook(app, page, dir) {
  await app.evaluate(({ dialog }, target) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
  }, dir);
  await page.getByTestId('welcome-open').click();
  await page.getByTestId('sheet-styled').waitFor({ timeout: 20_000 });
  await page.getByTestId('sheet-styled').click();
  await page.waitForFunction(() => window.sheetdownProbe?.sheet() === 'styled', null, {
    timeout: 20_000,
  });
  await page.waitForFunction(() => window.sheetdownProbe?.recalc()?.pending === false, null, {
    timeout: 20_000,
  });
  await page.waitForFunction(() => window.sheetdownProbe?.rendered(), null, { timeout: 30_000 });
  await page.waitForTimeout(300);
  assert.equal(await page.evaluate(() => window.sheetdownProbe.select('B2')), true);
  await page.waitForFunction(() => window.sheetdownProbe?.selection()?.a1 === 'B2', null, {
    timeout: 10_000,
  });
  await page.waitForTimeout(150);
}

const probe = (page, method, ...args) =>
  page.evaluate(({ method: target, args: values }) => window.sheetdownProbe[target](...values), {
    method,
    args,
  });

/** 网格状态：重建判据、选区、事务 / 撤销栈、dirty，以及带 style.css 颜色的 B2。 */
async function gridState(page) {
  return page.evaluate(async () => {
    const snapshot = await window.sheetdown.getSnapshot(window.sheetdownActiveTabId);
    const grid = document.querySelector('[data-testid="grid"]');
    return {
      workbookId: window.sheetdownProbe.workbookId(),
      selection: window.sheetdownProbe.selection(),
      transactions: window.sheetdownProbe.transactions(),
      engineUndoDepth: window.sheetdownProbe.engineUndoDepth(),
      dirty: snapshot?.dirty ?? null,
      history: snapshot?.history ?? null,
      a1Style: window.sheetdownProbe.cellStyle('A1'),
      b2Style: window.sheetdownProbe.cellStyle('B2'),
      gridFilter: getComputedStyle(grid).filter,
    };
  });
}

/** B2 内部一块纯背景区域的像素（避开文字、网格线和选区边框）。 */
async function gridPixelClip(page) {
  const corner = await probe(page, 'cellCorner', 'B2');
  assert.ok(corner !== null, '应该能算出 B2 的角坐标');
  return page.screenshot({
    clip: {
      x: Math.round(corner.x - 90),
      y: Math.round(corner.y - 20),
      width: 30,
      height: 12,
    },
  });
}

test('切到 dark：侧栏 / 状态栏变暗，设置页与菜单单选同步', async (t) => {
  const userData = await mkdtemp(path.join(tmpdir(), 'sheetdown-theme-dark-e2e-'));
  let app = null;
  t.after(async () => {
    if (app !== null) await closeApp(app).catch(() => undefined);
    await rm(userData, { recursive: true, force: true });
  });
  const launched = await launchApp(t, {
    env: { SHEETDOWN_USER_DATA_DIR: userData, SHEETDOWN_LOCALE: 'zh-CN' },
  });
  app = launched.app;
  const { page, pageErrors } = launched;
  await page.emulateMedia({ colorScheme: 'light' });
  await waitForTheme(page, 'light');
  assert.deepEqual(await themeMenuState(app), { system: true, light: false, dark: false });

  const light = await shellColors(page);
  assert.ok(rgbBrightness(light.sidebarBg) > 200, `光色侧栏应该是浅色：${light.sidebarBg}`);
  assert.ok(rgbBrightness(light.statusbarBg) > 200, `光色状态栏应该是浅色：${light.statusbarBg}`);

  await pressShortcut(page, ',');
  await page.getByTestId('settings-dialog').waitFor({ timeout: 15_000 });
  assert.equal(await page.getByTestId('settings-theme-system').isChecked(), true);
  assert.equal(await page.getByTestId('settings-theme-hint').innerText(), THEME_HINT);

  // 设置页切到深色：外壳变暗、单选与菜单勾选同步、落盘 settings.json。
  await page.getByTestId('settings-theme-dark').click();
  await waitForTheme(page, 'dark');
  await page.waitForFunction(
    () => document.querySelector('[data-testid="settings-theme-dark"]')?.checked === true,
    null,
    { timeout: 10_000 },
  );
  assert.equal(await page.getByTestId('settings-theme-system').isChecked(), false);
  await waitForMenu(app, (menu) => menu.dark === true && menu.light === false);
  await waitForSettingsFile(userData, (parsed) => parsed.theme === 'dark');

  const dark = await shellColors(page);
  assert.ok(
    rgbBrightness(dark.sidebarBg) < rgbBrightness(light.sidebarBg) - 100,
    `深色侧栏应明显更暗：${light.sidebarBg} -> ${dark.sidebarBg}`,
  );
  assert.ok(
    rgbBrightness(dark.statusbarBg) < rgbBrightness(light.statusbarBg) - 100,
    `深色状态栏应明显更暗：${light.statusbarBg} -> ${dark.statusbarBg}`,
  );
  assert.ok(
    rgbBrightness(dark.sidebarText) > rgbBrightness(light.sidebarText),
    '深色外壳文字应换成浅色，保证对比度',
  );

  // 暗色对话框：深底浅字 + 可见边框（设置页此时还开着）。
  const dialogCard = await page.evaluate(() => {
    const card = document.querySelector('[data-testid="settings-dialog"] .modal-card');
    const style = getComputedStyle(card);
    return {
      bg: style.backgroundColor,
      color: style.color,
      border: style.borderTopColor,
      borderWidth: style.borderTopWidth,
    };
  });
  assert.ok(rgbBrightness(dialogCard.bg) < 80, `暗色对话框应是深底：${dialogCard.bg}`);
  assert.ok(rgbBrightness(dialogCard.color) > 180, `暗色对话框应是浅字：${dialogCard.color}`);
  assert.ok(
    Number.parseFloat(dialogCard.borderWidth) > 0,
    `暗色对话框应有可见边框：${dialogCard.borderWidth}`,
  );
  assert.notEqual(dialogCard.border, 'rgba(0, 0, 0, 0)');

  // 菜单切回浅色：设置页仍开着，单选跟着主进程事实变。
  await clickMenu(app, 'theme-light');
  await waitForTheme(page, 'light');
  await page.waitForFunction(
    () => document.querySelector('[data-testid="settings-theme-light"]')?.checked === true,
    null,
    { timeout: 10_000 },
  );
  await waitForMenu(app, (menu) => menu.light === true && menu.dark === false);
  await waitForSettingsFile(userData, (parsed) => parsed.theme === 'light');

  assert.deepEqual(pageErrors, []);
});

test('深色不改网格：B2 背景与文字颜色 / 像素不变，不重建、不丢选区、不改 dirty、不进撤销栈', async (t) => {
  const fixture = await createStyleFixtureWorkbook();
  const userData = await mkdtemp(path.join(tmpdir(), 'sheetdown-theme-grid-e2e-'));
  let app = null;
  t.after(async () => {
    if (app !== null) await closeApp(app).catch(() => undefined);
    await fixture.cleanup();
    await rm(userData, { recursive: true, force: true });
  });
  const launched = await launchApp(t, {
    env: { SHEETDOWN_USER_DATA_DIR: userData, SHEETDOWN_LOCALE: 'zh-CN' },
  });
  app = launched.app;
  const { page, pageErrors } = launched;
  await page.emulateMedia({ colorScheme: 'light' });
  await waitForTheme(page, 'light');
  await openStyledWorkbook(app, page, fixture.dir);

  const before = await gridState(page);
  assert.deepEqual(before.b2Style?.bg, { rgb: '#FFCC00' }, 'B2 应该是 style.css 给的黄色背景');
  assert.deepEqual(before.b2Style?.cl, { rgb: '#445566' }, 'B2 文字颜色来自 style.css');
  assert.deepEqual(before.a1Style?.bg, { rgb: '#EEEEEE' }, 'A1 矩形底色来自 style.css');
  assert.equal(before.gridFilter, 'none', '网格不能加 filter');
  assert.equal(before.selection?.a1, 'B2');
  const beforePixels = await gridPixelClip(page);
  const beforeShell = await shellColors(page);

  await clickMenu(app, 'theme-dark');
  await waitForTheme(page, 'dark');
  await page.waitForTimeout(200);

  const after = await gridState(page);
  const afterPixels = await gridPixelClip(page);
  const afterShell = await shellColors(page);

  // 外壳确实变暗了，证明主题切换真的发生。
  assert.ok(
    rgbBrightness(afterShell.sidebarBg) < rgbBrightness(beforeShell.sidebarBg) - 100,
    '外壳应该切到了暗色',
  );

  // 网格颜色 / 状态一律不变。
  assert.deepEqual(after.b2Style, before.b2Style, 'B2 的样式对象（背景 / 文字颜色）不能变');
  assert.deepEqual(after.a1Style, before.a1Style, 'A1 的样式对象不能变');
  assert.equal(after.gridFilter, 'none');
  assert.ok(beforePixels.equals(afterPixels), 'B2 区域像素必须逐字节一致（网格没被反色/过滤）');
  assert.equal(after.workbookId, before.workbookId, '切主题不能重建网格工作簿');
  assert.deepEqual(after.selection, before.selection, '选区不能丢');
  assert.deepEqual(after.transactions, before.transactions, '切主题不能产生事务');
  assert.deepEqual(after.dirty, before.dirty, '切主题不能改变 dirty');
  assert.deepEqual(after.history, before.history, '切主题不能进入撤销栈');
  assert.deepEqual(after.engineUndoDepth, before.engineUndoDepth);

  assert.deepEqual(pageErrors, []);
});

test('重开应用主题保持：settings.json 记住 dark，首屏就是深色', async (t) => {
  const userData = await mkdtemp(path.join(tmpdir(), 'sheetdown-theme-persist-e2e-'));
  let app = null;
  t.after(async () => {
    if (app !== null) await closeApp(app).catch(() => undefined);
    await rm(userData, { recursive: true, force: true });
  });

  let launched = await launchApp(t, {
    env: { SHEETDOWN_USER_DATA_DIR: userData, SHEETDOWN_LOCALE: 'zh-CN' },
  });
  app = launched.app;
  const page = launched.page;
  await page.emulateMedia({ colorScheme: 'light' });
  await waitForTheme(page, 'light');

  await clickMenu(app, 'theme-dark');
  await waitForTheme(page, 'dark');
  await waitForSettingsFile(userData, (parsed) => parsed.theme === 'dark');
  await waitForMenu(app, (menu) => menu.dark === true);

  await closeApp(app);
  app = null;

  launched = await launchApp(t, {
    env: { SHEETDOWN_USER_DATA_DIR: userData, SHEETDOWN_LOCALE: 'zh-CN' },
  });
  app = launched.app;
  const reopened = launched.page;
  // 系统是浅色，但用户明确选过 dark：重开后仍是深色。
  await reopened.emulateMedia({ colorScheme: 'light' });
  await waitForTheme(reopened, 'dark');

  const shell = await shellColors(reopened);
  assert.ok(rgbBrightness(shell.sidebarBg) < 80, `重开后侧栏应该保持深色：${shell.sidebarBg}`);
  await waitForMenu(app, (menu) => menu.dark === true && menu.system === false);

  await pressShortcut(reopened, ',');
  await reopened.getByTestId('settings-dialog').waitFor({ timeout: 15_000 });
  await reopened.waitForFunction(
    () => document.querySelector('[data-testid="settings-theme-dark"]')?.checked === true,
    null,
    { timeout: 10_000 },
  );

  assert.deepEqual(launched.pageErrors, []);
});

test('system 跟随系统：colorScheme 切换时外壳实时变，网格仍不变', async (t) => {
  const fixture = await createStyleFixtureWorkbook();
  const userData = await mkdtemp(path.join(tmpdir(), 'sheetdown-theme-system-e2e-'));
  let app = null;
  t.after(async () => {
    if (app !== null) await closeApp(app).catch(() => undefined);
    await fixture.cleanup();
    await rm(userData, { recursive: true, force: true });
  });
  const launched = await launchApp(t, {
    env: { SHEETDOWN_USER_DATA_DIR: userData, SHEETDOWN_LOCALE: 'zh-CN' },
  });
  app = launched.app;
  const { page, pageErrors } = launched;
  await page.emulateMedia({ colorScheme: 'light' });
  await waitForTheme(page, 'light');
  await openStyledWorkbook(app, page, fixture.dir);

  const before = await gridState(page);
  assert.deepEqual(before.b2Style?.bg, { rgb: '#FFCC00' }, 'B2 底色来自 style.css');
  const beforePixels = await gridPixelClip(page);
  const beforeShell = await shellColors(page);
  assert.ok(rgbBrightness(beforeShell.sidebarBg) > 200, 'system + 浅色时外壳是浅色');

  // 模拟系统切到深色：不重启、不重建网格，外壳实时跟随。
  await page.emulateMedia({ colorScheme: 'dark' });
  await waitForTheme(page, 'dark');
  await page.waitForTimeout(200);

  const afterShell = await shellColors(page);
  assert.ok(
    rgbBrightness(afterShell.sidebarBg) < rgbBrightness(beforeShell.sidebarBg) - 100,
    `system 深色时侧栏应跟着变暗：${beforeShell.sidebarBg} -> ${afterShell.sidebarBg}`,
  );
  assert.ok(
    rgbBrightness(afterShell.statusbarBg) < rgbBrightness(beforeShell.statusbarBg) - 100,
    `system 深色时状态栏应跟着变暗：${beforeShell.statusbarBg} -> ${afterShell.statusbarBg}`,
  );

  const after = await gridState(page);
  const afterPixels = await gridPixelClip(page);
  assert.deepEqual(after.b2Style, before.b2Style, '系统切深色不能改单元格样式');
  assert.equal(after.gridFilter, 'none');
  assert.ok(beforePixels.equals(afterPixels), '系统切深色不能改网格像素');
  assert.equal(after.workbookId, before.workbookId, '系统切深色不能重建网格');
  assert.deepEqual(after.selection, before.selection, '选区不能丢');
  assert.deepEqual(after.transactions, before.transactions);
  assert.deepEqual(after.dirty, before.dirty);
  assert.deepEqual(after.history, before.history);

  // 系统切回浅色：实时跟回去。
  await page.emulateMedia({ colorScheme: 'light' });
  await waitForTheme(page, 'light');
  assert.ok(rgbBrightness((await shellColors(page)).sidebarBg) > 200, '系统切回浅色，外壳也回去');

  assert.deepEqual(pageErrors, []);
});
