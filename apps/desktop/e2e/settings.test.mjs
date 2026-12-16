/**
 * 设置页 + 键盘快捷键一览的 e2e。
 *
 * 四条口径（与验收单一一对应）：
 * 1. 打开设置 → 切自动保存 → `settings.json` 里值变了、重开应用仍保持；
 * 2. 设置页里切换语言 → 界面文案立即变，原生菜单与设置页的选中项是同一份状态；
 * 3. 快捷键一览列出 `Ctrl+S` / `Ctrl+F` / `Ctrl+P` 等已知项，分组正确，没快捷键的命令不出现；
 * 4. `Esc` 关掉两个浮层 → 焦点回到网格，能直接继续打字。
 *
 * 业务事实（settings.json / 菜单勾选 / 网格编辑态）一律读主进程或探针，不靠文案长相猜。
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright';
import { createFixtureWorkbook } from './fixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(here, '..');
const require = createRequire(import.meta.url);
const PRIMARY = process.platform === 'darwin' ? '⌘' : 'Ctrl';
const desktopVersion = JSON.parse(
  await readFile(path.join(desktopDir, 'package.json'), 'utf8'),
).version;

async function launch(userDataDir) {
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [desktopDir, ...(process.platform === 'linux' ? ['--no-sandbox'] : [])],
    cwd: desktopDir,
    env: {
      ...process.env,
      SHEETDOWN_USER_DATA_DIR: userDataDir,
      SHEETDOWN_LOCALE: 'zh-CN',
    },
  });
  const page = await app.firstWindow();
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.getByTestId('welcome').waitFor({ timeout: 30_000 });
  return { app, page, pageErrors };
}

async function closeApp(app) {
  await app
    .evaluate(({ dialog }) => {
      dialog.showMessageBoxSync = () => 1;
    })
    .catch(() => undefined);
  await app.close();
}

/** 点一个原生菜单项（与用户点菜单同一条点击路径）。 */
async function clickMenu(app, id) {
  await app.evaluate(({ Menu, BrowserWindow }, itemId) => {
    const item = Menu.getApplicationMenu()?.getMenuItemById(itemId);
    if (item === null || item === undefined) throw new Error(`菜单里没有 ${itemId}`);
    item.click(item, BrowserWindow.getAllWindows()[0], {});
  }, id);
}

/** 读原生菜单里某个 id 的勾选状态 / 标题（语言切换后两边要一致）。 */
function menuState(app) {
  return app.evaluate(({ Menu }) => {
    const menu = Menu.getApplicationMenu();
    return {
      language: menu?.getMenuItemById('language-en')?.label ?? null,
      zhChecked: menu?.getMenuItemById('language-zh-CN')?.checked ?? null,
      enChecked: menu?.getMenuItemById('language-en')?.checked ?? null,
      settings: menu?.getMenuItemById('view.settings')?.label ?? null,
      shortcuts: menu?.getMenuItemById('view.shortcuts')?.label ?? null,
    };
  });
}

async function waitForMenu(app, predicate, timeout = 10_000) {
  const started = Date.now();
  for (;;) {
    const state = await menuState(app);
    if (predicate(state)) return state;
    if (Date.now() - started > timeout) {
      throw new Error(`菜单没有在预期时间内变化：${JSON.stringify(state)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** 轮询 settings.json，直到它满足判据（写盘是异步的）。 */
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

async function openSettingsFromMenu(app, page) {
  await clickMenu(app, 'view.settings');
  await page.getByTestId('settings-dialog').waitFor({ timeout: 15_000 });
}

async function openWorkbook(app, page, dir) {
  await app.evaluate(({ dialog }, target) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
  }, dir);
  await page.getByTestId('welcome-open').click();
  await page.getByTestId('sheet-items').waitFor({ timeout: 30_000 });
  await page.getByTestId('sheet-items').click();
  await page.waitForFunction(() => window.sheetdownProbe?.sheet() === 'items', null, {
    timeout: 30_000,
  });
}

test('设置页：切自动保存写 settings.json，重开应用仍保持', async (t) => {
  const userData = await mkdtemp(path.join(tmpdir(), 'sheetdown-settings-e2e-'));
  let app = null;
  t.after(async () => {
    if (app !== null) await closeApp(app).catch(() => undefined);
    await rm(userData, { recursive: true, force: true });
  });

  let launched = await launch(userData);
  app = launched.app;
  const page = launched.page;

  // 菜单入口存在，标题来自命令词表。
  assert.equal((await menuState(app)).settings, '设置…');
  await openSettingsFromMenu(app, page);

  assert.equal(await page.getByTestId('settings-version').innerText(), desktopVersion);
  assert.equal(await page.getByTestId('settings-workspace').innerText(), '（还没有打开工作区）');
  assert.equal(await page.getByTestId('settings-auto-save').isChecked(), false);

  // 翻转开关：立即生效（受控 checkbox 跟着主进程返回值变）+ 原子写 settings.json。
  await page.getByTestId('settings-auto-save').click();
  await waitForSettingsFile(userData, (parsed) => parsed.autoSave === true);
  await page.waitForFunction(
    () => document.querySelector('[data-testid="settings-auto-save"]')?.checked === true,
    null,
    { timeout: 10_000 },
  );

  // 关闭按钮关掉设置页。
  await page.getByTestId('settings-close').click();
  await page.getByTestId('settings-dialog').waitFor({ state: 'detached', timeout: 10_000 });

  // 重开应用：设置从 settings.json 读回来，设置页显示同一个值。
  await closeApp(app);
  app = null;
  launched = await launch(userData);
  app = launched.app;
  const reopened = launched.page;
  await reopened.keyboard.press('Control+Comma');
  await reopened.getByTestId('settings-dialog').waitFor({ timeout: 15_000 });
  await reopened.waitForFunction(
    () => document.querySelector('[data-testid="settings-auto-save"]')?.checked === true,
    null,
    { timeout: 10_000 },
  );

  assert.deepEqual(launched.pageErrors, []);
});

test('设置页切换语言：界面 / 菜单立即变，且只有一份状态', async (t) => {
  const userData = await mkdtemp(path.join(tmpdir(), 'sheetdown-settings-locale-e2e-'));
  const { app, page, pageErrors } = await launch(userData);
  t.after(async () => {
    await closeApp(app);
    await rm(userData, { recursive: true, force: true });
  });

  await openSettingsFromMenu(app, page);
  assert.equal(await page.getByTestId('settings-locale-zh-CN').isChecked(), true);
  assert.equal(await page.getByTestId('settings-locale-en').isChecked(), false);

  // 设置页里点 English。
  await page.getByTestId('settings-locale-en').click();

  // 浮层标题、侧栏按钮立即换成英文（不重载页面）。
  await page.waitForFunction(
    () => document.querySelector('[data-testid="settings-dialog"] h2')?.textContent === 'Settings',
    null,
    { timeout: 10_000 },
  );
  await page.waitForFunction(
    () => document.querySelector('[data-testid="sheet-new"]')?.textContent === 'New Sheet',
    null,
    { timeout: 10_000 },
  );

  // 设置页与原生菜单是同一份状态：不允许"页面英文、菜单中文"。
  assert.equal(await page.getByTestId('settings-locale-en').isChecked(), true);
  assert.equal(await page.getByTestId('settings-locale-zh-CN').isChecked(), false);
  const state = await waitForMenu(app, (menu) => menu.enChecked === true);
  assert.equal(state.zhChecked, false);
  assert.equal(state.settings, 'Settings…');
  assert.equal(state.shortcuts, 'Keyboard Shortcuts');

  // 落盘到同一份 settings.json。
  await waitForSettingsFile(userData, (parsed) => parsed.locale === 'en');

  // Esc 关闭。
  await page.keyboard.press('Escape');
  await page.getByTestId('settings-dialog').waitFor({ state: 'detached', timeout: 10_000 });

  assert.deepEqual(pageErrors, []);
});

test('快捷键一览：从命令元数据生成，Ctrl+S / Ctrl+F / Ctrl+P 在正确分组', async (t) => {
  const userData = await mkdtemp(path.join(tmpdir(), 'sheetdown-shortcuts-e2e-'));
  const { app, page, pageErrors } = await launch(userData);
  t.after(async () => {
    await closeApp(app);
    await rm(userData, { recursive: true, force: true });
  });

  await page.keyboard.press('F1');
  await page.getByTestId('shortcuts-dialog').waitFor({ timeout: 15_000 });

  const file = await page.getByTestId('shortcuts-group-file').innerText();
  const edit = await page.getByTestId('shortcuts-group-edit').innerText();
  const view = await page.getByTestId('shortcuts-group-view').innerText();
  const format = await page.getByTestId('shortcuts-group-format').innerText();
  const data = await page.getByTestId('shortcuts-group-data').innerText();

  assert.match(file, /保存/u);
  assert.match(file, new RegExp(`${PRIMARY}\\+S`, 'u'));
  assert.match(edit, /查找/u);
  assert.match(edit, new RegExp(`${PRIMARY}\\+F`, 'u'));
  assert.match(view, /快速打开/u);
  assert.match(view, new RegExp(`${PRIMARY}\\+P`, 'u'));
  assert.match(format, /加粗/u);
  assert.match(format, new RegExp(`${PRIMARY}\\+B`, 'u'));
  assert.match(data, /下一张 sheet/u);
  assert.match(data, new RegExp(`${PRIMARY}\\+PageDown`, 'u'));

  // 没有快捷键的命令不占一行（导入 xlsx 没有快捷键）。
  assert.equal(await page.getByTestId('shortcut-workbook.import').count(), 0);

  // 搜索框过滤：只剩「查找」所在的编辑分组。
  await page.getByTestId('shortcuts-search').fill('查找');
  await page.getByTestId('shortcut-edit.find').waitFor({ timeout: 10_000 });
  assert.equal(await page.getByTestId('shortcuts-group-file').count(), 0);
  assert.equal(await page.getByTestId('shortcut-workbook.save').count(), 0);

  await page.keyboard.press('Escape');
  await page.getByTestId('shortcuts-dialog').waitFor({ state: 'detached', timeout: 10_000 });

  assert.deepEqual(pageErrors, []);
});

test('Esc 关掉设置 / 快捷键浮层后，焦点回网格可以继续打字', async (t) => {
  const fixture = await createFixtureWorkbook();
  const userData = await mkdtemp(path.join(tmpdir(), 'sheetdown-settings-focus-e2e-'));
  const { app, page, pageErrors } = await launch(userData);
  t.after(async () => {
    await closeApp(app);
    await fixture.cleanup();
    await rm(userData, { recursive: true, force: true });
  });

  await openWorkbook(app, page, fixture.dir);

  // 快捷键一览：打开 → Esc → 焦点回网格 → 敲一个字符能打开格内编辑器。
  await page.keyboard.press('F1');
  await page.getByTestId('shortcuts-dialog').waitFor({ timeout: 15_000 });
  await page.keyboard.press('Escape');
  await page.getByTestId('shortcuts-dialog').waitFor({ state: 'detached', timeout: 10_000 });
  await page.waitForFunction(
    () => document.activeElement?.closest('[data-testid="grid"]') !== null,
    null,
    { timeout: 10_000 },
  );
  await page.keyboard.type('x');
  await page.waitForFunction(() => window.sheetdownProbe.cellEditing() === true, null, {
    timeout: 10_000,
  });
  await page.keyboard.press('Escape');

  // 设置页：Ctrl+, 打开 → Esc → 同样能接着打字。
  await page.keyboard.press('Control+Comma');
  await page.getByTestId('settings-dialog').waitFor({ timeout: 15_000 });
  await page.keyboard.press('Escape');
  await page.getByTestId('settings-dialog').waitFor({ state: 'detached', timeout: 10_000 });
  await page.waitForFunction(
    () => document.activeElement?.closest('[data-testid="grid"]') !== null,
    null,
    { timeout: 10_000 },
  );
  await page.keyboard.type('y');
  await page.waitForFunction(() => window.sheetdownProbe.cellEditing() === true, null, {
    timeout: 10_000,
  });
  await page.keyboard.press('Escape');

  assert.deepEqual(pageErrors, []);
});
