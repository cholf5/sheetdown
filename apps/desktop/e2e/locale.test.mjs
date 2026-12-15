/**
 * 界面语言（i18n）e2e：**SHEETDOWN_LOCALE=en 启动 → 英文 chrome → 菜单切中文当场生效**。
 *
 * 断言的重点：
 * 1. 英文下原生菜单 / 空状态 / 按钮 / 对话框（标题、按钮、过滤器名）都是英文；
 * 2. 打开 fixture 改一格（dirty）后从语言菜单切到中文：
 *    - 原生菜单与渲染层都换成中文，单选反映当前值；
 *    - 没有整页 reload、文档没重建（workbookId 不变）、未保存改动还在（dirty 与格值不变）；
 * 3. 对话框文字跟着当前语言走（切完中文再开一次「打开」是中文标题）；
 * 4. 用户设置落盘到 userData/settings.json。
 *
 * 业务状态（dirty / 文档身份 / 格值）一律读 `getSnapshot(window.sheetdownActiveTabId)` 或探针，不靠文案长相断言；
 * 文案断言只用来验 i18n 本身。
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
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

async function launch(userDataDir) {
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [desktopDir, ...(process.platform === 'linux' ? ['--no-sandbox'] : [])],
    cwd: desktopDir,
    env: {
      ...process.env,
      SHEETDOWN_USER_DATA_DIR: userDataDir,
      SHEETDOWN_LOCALE: 'en',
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

async function menuLabels(app) {
  return app.evaluate(({ Menu }) => {
    const menu = Menu.getApplicationMenu();
    let fileLabel = null;
    let languageLabel = null;
    for (const top of menu?.items ?? []) {
      if (top.submenu?.getMenuItemById('workbook.new') === undefined) continue;
      // Electron 的 getMenuItemById 找不到返回 null；submenu 存在即命中。
      for (const item of top.submenu.items) {
        if (item.submenu?.getMenuItemById('language-zh-CN')) languageLabel = item.label;
      }
      if (top.submenu.items.some((item) => item.id === 'workbook.new')) fileLabel = top.label;
    }
    return {
      fileLabel,
      languageLabel,
      newWorkbook: menu?.getMenuItemById('workbook.new')?.label ?? null,
      open: menu?.getMenuItemById('workbook.open')?.label ?? null,
      save: menu?.getMenuItemById('workbook.save')?.label ?? null,
      zhChecked: menu?.getMenuItemById('language-zh-CN')?.checked ?? null,
      enChecked: menu?.getMenuItemById('language-en')?.checked ?? null,
    };
  });
}

async function waitForMenu(app, predicate, timeout = 10_000) {
  const started = Date.now();
  for (;;) {
    const labels = await menuLabels(app);
    if (predicate(labels)) return labels;
    if (Date.now() - started > timeout) {
      throw new Error(`菜单没有在预期时间内变化：${JSON.stringify(labels)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** 等主进程里 stub 的 showOpenDialog 被调用并把 options 记下来（状态在主进程，不在页面里）。 */
async function waitForCapturedDialog(app, timeout = 10_000) {
  const started = Date.now();
  for (;;) {
    const count = await app.evaluate(() => globalThis.__capturedDialogOptions?.length ?? 0);
    if (count > 0) return;
    if (Date.now() - started > timeout) throw new Error('对话框没有被调用');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** 选中一个格子并真的键入一段文字（走 Univer 的编辑流程）。 */
async function typeInto(page, a1, text) {
  await page.getByTestId('grid').click({ position: { x: 40, y: 40 } });
  assert.equal(
    await page.evaluate((target) => window.sheetdownProbe.select(target), a1),
    true,
    `应该能选中 ${a1}`,
  );
  await page.waitForFunction(() => document.activeElement?.tagName === 'DIV', null, {
    timeout: 10_000,
  });
  await page.keyboard.type(text);
  await page.keyboard.press('Enter');
}

test('en 启动 → 英文 chrome → 菜单切中文当场生效且 dirty 不变', async (t) => {
  const fixture = await createFixtureWorkbook();
  const userData = await mkdtemp(path.join(tmpdir(), 'sheetdown-locale-e2e-'));
  const { app, page, pageErrors } = await launch(userData);
  t.after(async () => {
    // 先关 Electron 再删目录：Windows 上还开着的 userData 文件会锁住。
    await closeApp(app);
    await fixture.cleanup();
    await rm(userData, { recursive: true, force: true });
  });

  /* ---------------------------------------------------------- 1. 英文 chrome */
  const enMenu = await menuLabels(app);
  assert.equal(enMenu.fileLabel, 'File');
  assert.equal(enMenu.languageLabel, 'Language');
  assert.equal(enMenu.newWorkbook, 'New Workbook…');
  assert.equal(enMenu.open, 'Open Workbook…');
  assert.equal(enMenu.save, 'Save');
  assert.equal(enMenu.enChecked, true);
  assert.equal(enMenu.zhChecked, false);

  assert.match(await page.getByTestId('welcome').innerText(), /No workbook is open\./u);
  assert.equal(await page.getByTestId('welcome-new').innerText(), 'New Workbook…');
  assert.equal(await page.getByTestId('import-xlsx').innerText(), 'Import xlsx…');
  assert.equal(await page.getByTestId('sheet-new').innerText(), 'New Sheet');

  // 对话框文字（打开）：标题 / 按钮 / 过滤器名都跟当前语言走。
  await app.evaluate(({ dialog }) => {
    globalThis.__capturedDialogOptions = [];
    dialog.showOpenDialog = async (...args) => {
      globalThis.__capturedDialogOptions.push(args.at(-1));
      return { canceled: true, filePaths: [] };
    };
  });
  await page.getByTestId('welcome-open').click();
  await waitForCapturedDialog(app);
  const enOpenDialog = await app.evaluate(() => globalThis.__capturedDialogOptions.at(-1));
  assert.equal(enOpenDialog.title, 'Open Workbook');
  assert.equal(enOpenDialog.buttonLabel, 'Open');

  /* ------------------------------------------- 2. 打开 fixture 并制造 dirty */
  await app.evaluate(({ dialog }, target) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
  }, fixture.dir);
  await page.getByTestId('welcome-open').click();
  await page.getByTestId('sheet-items').waitFor({ timeout: 30_000 });
  await page.getByTestId('sheet-items').click();
  await page.waitForFunction(() => window.sheetdownProbe?.sheet() === 'items', null, {
    timeout: 15_000,
  });

  // 导出对话框（另存为式）的标题 / 按钮 / 过滤器名也是英文；返回取消，不写任何文件。
  await app.evaluate(({ dialog }) => {
    globalThis.__capturedDialogOptions = [];
    dialog.showSaveDialog = async (...args) => {
      globalThis.__capturedDialogOptions.push(args.at(-1));
      return { canceled: true };
    };
  });
  await page.getByTestId('export-xlsx').click();
  await waitForCapturedDialog(app);
  const enExportDialog = await app.evaluate(() => globalThis.__capturedDialogOptions.at(-1));
  assert.equal(enExportDialog.title, 'Export xlsx');
  assert.equal(enExportDialog.buttonLabel, 'Export');
  assert.equal(enExportDialog.filters?.[0]?.name, 'Excel Workbook');

  const beforeId = await page.evaluate(() => window.sheetdownProbe.workbookId());
  const beforeTransactions = await page.evaluate(() => window.sheetdownProbe.transactions());

  await typeInto(page, 'A2', 'goblin-LOCALE');
  await page.getByTestId('dirty-badge').waitFor({ timeout: 15_000 });
  // 轮询快照（Playwright 的 waitForFunction 不会等 async predicate 的 Promise）。
  let dirtyBefore = -1;
  const dirtyStarted = Date.now();
  while (Date.now() - dirtyStarted < 15_000) {
    dirtyBefore = await page.evaluate(async () => {
      const snapshot = await window.sheetdown.getSnapshot(window.sheetdownActiveTabId);
      return snapshot?.dirty.length ?? -1;
    });
    if (dirtyBefore === 1) break;
    await page.waitForTimeout(100);
  }
  assert.equal(dirtyBefore, 1, '改一格后应当有 1 处未保存改动');
  const transactionsBefore = await page.evaluate(() => window.sheetdownProbe.transactions());
  assert.ok(transactionsBefore > beforeTransactions);

  // 打一个页面级标记：整页 reload 会把它清掉。
  await page.evaluate(() => {
    window.__localeNoReloadMarker = 'kept';
  });

  /* --------------------------------------------- 3. 菜单里切到中文，当场生效 */
  await app.evaluate(({ Menu, BrowserWindow }) => {
    const item = Menu.getApplicationMenu()?.getMenuItemById('language-zh-CN');
    if (item === null || item === undefined) throw new Error('菜单里没有 language-zh-CN');
    item.click(item, BrowserWindow.getAllWindows()[0], {});
  });

  const zhMenu = await waitForMenu(app, (labels) => labels.fileLabel === '文件');
  assert.equal(zhMenu.languageLabel, '语言');
  assert.equal(zhMenu.newWorkbook, '新建 workbook…');
  assert.equal(zhMenu.save, '保存');
  assert.equal(zhMenu.zhChecked, true);
  assert.equal(zhMenu.enChecked, false);

  // 渲染层按钮跟着换成中文。
  await page.waitForFunction(
    () => document.querySelector('[data-testid="sheet-new"]')?.textContent === '新建表',
    null,
    { timeout: 10_000 },
  );
  assert.equal(await page.getByTestId('import-xlsx').innerText(), '导入 xlsx…');

  // 没有整页 reload、文档没有重建、未保存改动与 dirty 都还在。
  assert.equal(await page.evaluate(() => window.__localeNoReloadMarker), 'kept');
  assert.equal(await page.evaluate(() => window.sheetdownProbe.workbookId()), beforeId);
  assert.equal(
    await page.evaluate(() => window.sheetdownProbe.transactions()),
    transactionsBefore,
    '切换语言不能产生任何事务',
  );
  assert.equal(
    await page.evaluate(
      async () => (await window.sheetdown.getSnapshot(window.sheetdownActiveTabId))?.dirty.length,
    ),
    dirtyBefore,
    '切换语言不能改变 dirty',
  );
  assert.equal(await page.evaluate(() => window.sheetdownProbe.cell('A2')), 'goblin-LOCALE');
  assert.equal(await page.getByTestId('dirty-badge').innerText(), '未保存 1 处');

  // 切换后再开对话框：标题 / 按钮 / 过滤器名已经是中文。
  await app.evaluate(({ dialog }) => {
    globalThis.__capturedDialogOptions = [];
    dialog.showOpenDialog = async (...args) => {
      globalThis.__capturedDialogOptions.push(args.at(-1));
      return { canceled: true, filePaths: [] };
    };
  });
  await page.getByTestId('import-xlsx').click();
  await waitForCapturedDialog(app);
  const zhImportDialog = await app.evaluate(() => globalThis.__capturedDialogOptions.at(-1));
  assert.equal(zhImportDialog.title, '导入 xlsx');
  assert.equal(zhImportDialog.buttonLabel, '导入');
  assert.equal(zhImportDialog.filters?.[0]?.name, 'Excel 工作簿');

  await app.evaluate(({ dialog }) => {
    globalThis.__capturedDialogOptions = [];
    dialog.showOpenDialog = async (...args) => {
      globalThis.__capturedDialogOptions.push(args.at(-1));
      return { canceled: true, filePaths: [] };
    };
  });
  await app.evaluate(({ Menu, BrowserWindow }) => {
    const item = Menu.getApplicationMenu()?.getMenuItemById('workbook.open');
    if (item === null || item === undefined) throw new Error('菜单里没有 workbook.open');
    item.click(item, BrowserWindow.getAllWindows()[0], {});
  });
  await waitForCapturedDialog(app);
  const zhOpenDialog = await app.evaluate(() => globalThis.__capturedDialogOptions.at(-1));
  assert.equal(zhOpenDialog.title, '打开 workbook');
  assert.equal(zhOpenDialog.buttonLabel, '打开');

  /* ------------------------------------------------- 4. 设置落盘到 userData */
  const settingsFile = path.join(userData, 'settings.json');
  const started = Date.now();
  for (;;) {
    if (existsSync(settingsFile)) {
      const parsed = JSON.parse(await readFile(settingsFile, 'utf8'));
      if (parsed.locale === 'zh-CN') break;
    }
    if (Date.now() - started > 5_000) throw new Error('settings.json 没有在预期时间内写入 zh-CN');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});
