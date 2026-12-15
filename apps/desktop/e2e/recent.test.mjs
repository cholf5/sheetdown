/**
 * 最近打开列表 e2e：三条口径都**直读磁盘**（`userData/recent-workbooks.json`），不信界面自述。
 *
 * 1. 打开 A 再打开 B：文件里 B 在前、A 在后，菜单子项同步重建；
 * 2. 关掉应用重开：列表还在——持久化真的生效，不是只在内存里；
 * 3. 目录被删掉：空状态标「找不到」，点一下会提示并真的从文件里少一条；
 *    「从列表移除」只删记录，磁盘上的 workbook 一个字节都不动。
 *
 * userData 每个用例一个临时目录：既测"重开还在"，也绝不碰开发机真实的最近列表。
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
import { pressShortcut } from './shortcuts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(here, '..');
const require = createRequire(import.meta.url);

async function launch(userDataDir) {
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [desktopDir, ...(process.platform === 'linux' ? ['--no-sandbox'] : [])],
    cwd: desktopDir,
    env: { ...process.env, SHEETDOWN_USER_DATA_DIR: userDataDir },
  });
  const page = await app.firstWindow();
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.getByTestId('welcome').waitFor({ timeout: 30_000 });
  return { app, page, pageErrors };
}

/** 把原生选目录框换掉，再点空状态的「打开」。 */
async function openThroughDialog(app, page, dir) {
  await app.evaluate(({ dialog }, target) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
  }, dir);
  await page.getByTestId('welcome-open').click();
  await page.getByTestId('sheet-items').waitFor({ timeout: 30_000 });
}

/**
 * 当前窗口已经有 workbook 时用 Ctrl/Cmd+O：与菜单「打开」是同一条路径。
 * 第二个 workbook 进**同一个窗口的新标签**（不再另开窗口）。
 */
async function openSecond(app, page, dir) {
  await app.evaluate(({ dialog }, target) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
  }, dir);
  const before = await page.locator('[data-tab-dir]').count();
  await pressShortcut(page, 'o');
  await page.waitForFunction(
    (expected) => document.querySelectorAll('[data-tab-dir]').length === expected,
    before + 1,
    { timeout: 30_000 },
  );
  await page.getByTestId('sheet-items').waitFor({ timeout: 30_000 });
  return page;
}

async function closeApp(app) {
  await app
    .evaluate(({ dialog }) => {
      dialog.showMessageBoxSync = () => 1;
    })
    .catch(() => undefined);
  await app.close();
}

/** 直读磁盘上的最近列表；文件还没出现时返回空数组。 */
async function readRecent(userDataDir) {
  const file = path.join(userDataDir, 'recent-workbooks.json');
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'));
    return Array.isArray(parsed.entries) ? parsed.entries : [];
  } catch {
    return [];
  }
}

function samePath(left, right) {
  return path.resolve(left) === path.resolve(right);
}

/** 等磁盘上的最近列表满足条件（主进程写盘是异步的，菜单点击没有调用方可 await）。 */
async function waitForRecent(userDataDir, predicate, timeout = 10_000) {
  const started = Date.now();
  for (;;) {
    const entries = await readRecent(userDataDir);
    if (predicate(entries)) return entries;
    if (Date.now() - started > timeout) throw new Error('最近列表没有在预期时间内变化');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

test('打开 A 再打开 B：磁盘上 B 在前、A 在后，菜单同步重建', async (t) => {
  const bookA = await createFixtureWorkbook({ name: 'book-a' });
  const bookB = await createFixtureWorkbook({ name: 'book-b' });
  const userData = await mkdtemp(path.join(tmpdir(), 'sheetdown-recent-e2e-'));
  t.after(async () => {
    await bookA.cleanup();
    await bookB.cleanup();
  });

  const { app, page, pageErrors } = await launch(userData);
  // 先关应用再删 userData：Electron 还开着时目录里有被锁住的 db 文件。
  t.after(async () => {
    await closeApp(app);
    await rm(userData, { recursive: true, force: true });
  });

  await openThroughDialog(app, page, bookA.dir);
  assert.equal(await page.getByTestId('workbook-title').innerText(), 'book-a');
  assert.equal((await readRecent(userData)).length, 1, '打开 A 之后列表里应该有一条');

  await openSecond(app, page, bookB.dir);

  const entries = await readRecent(userData);
  assert.equal(entries.length, 2, '两次打开应该有两条记录');
  assert.equal(samePath(entries[0].path, bookB.dir), true, 'B 是最后打开的，应该排第一');
  assert.equal(entries[0].name, 'book-b');
  assert.equal(samePath(entries[1].path, bookA.dir), true, 'A 应该退到第二');
  assert.equal(entries[1].name, 'book-a');
  assert.ok(
    Date.parse(entries[0].openedAt) >= Date.parse(entries[1].openedAt),
    '最新的打开时间不能早于旧的',
  );

  // 菜单是重建过的：动态子项能按 id 取到，顺序与磁盘一致。
  const menu = await app.evaluate(({ Menu }) => {
    const current = Menu.getApplicationMenu();
    return {
      first: current?.getMenuItemById('recent-item-0')?.label ?? null,
      second: current?.getMenuItemById('recent-item-1')?.label ?? null,
      clear: Boolean(current?.getMenuItemById('recent-clear')),
    };
  });
  assert.equal(menu.first, 'book-b');
  assert.equal(menu.second, 'book-a');
  assert.equal(menu.clear, true, '「清除列表」应该始终在子菜单里');

  // 菜单项点下去也走同一条打开路径：A 已经有窗口，点它会聚焦并把 A 提回顶部（不是新增）。
  await app.evaluate(({ Menu, BrowserWindow }) => {
    const item = Menu.getApplicationMenu()?.getMenuItemById('recent-item-1');
    if (item === undefined || item === null) throw new Error('菜单里没有 recent-item-1');
    item.click(item, BrowserWindow.getAllWindows()[0], {});
  });
  const reordered = await waitForRecent(userData, (list) => list[0]?.name === 'book-a');
  assert.equal(reordered.length, 2, '重复打开同一个不该新增一条');

  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('关掉应用重开：列表还在，点一下就能打开', async (t) => {
  const book = await createFixtureWorkbook({ name: 'persist-book' });
  const userData = await mkdtemp(path.join(tmpdir(), 'sheetdown-recent-persist-e2e-'));
  t.after(async () => {
    await book.cleanup();
  });

  const first = await launch(userData);
  await openThroughDialog(first.app, first.page, book.dir);
  await closeApp(first.app);

  const saved = await readRecent(userData);
  assert.equal(saved.length, 1, '关之前应该已经落盘');
  assert.equal(saved[0].name, 'persist-book');

  // 第二次启动：同一份 userData，列表从磁盘读回来。
  const second = await launch(userData);
  t.after(async () => {
    await closeApp(second.app);
    await rm(userData, { recursive: true, force: true });
  });

  await second.page.getByTestId('recent-list').waitFor({ timeout: 30_000 });
  const item = second.page.getByTestId('recent-item-0');
  assert.match(await item.innerText(), /persist-book/u);

  await item.click();
  await second.page.getByTestId('sheet-items').waitFor({ timeout: 30_000 });
  assert.equal(await second.page.getByTestId('workbook-title').innerText(), 'persist-book');
  assert.equal(await second.page.getByTestId('welcome').count(), 0, '打开之后空状态应该消失');

  assert.deepEqual(second.pageErrors, [], '渲染层不应该有未捕获异常');
});

test('目录被删：标「找不到」，点击后提示并从列表移除，文件真的少一条', async (t) => {
  const keep = await createFixtureWorkbook({ name: 'keep-book' });
  const gone = await createFixtureWorkbook({ name: 'gone-book' });
  const userData = await mkdtemp(path.join(tmpdir(), 'sheetdown-recent-missing-e2e-'));
  t.after(async () => {
    await keep.cleanup();
    await gone.cleanup();
  });

  const first = await launch(userData);
  await openThroughDialog(first.app, first.page, keep.dir);
  await openSecond(first.app, first.page, gone.dir);
  await closeApp(first.app);

  // gone-book 是最后打开的，排第一；把它从磁盘上删掉，模拟用户挪走了目录。
  await rm(gone.dir, { recursive: true, force: true });

  const second = await launch(userData);
  t.after(async () => {
    await closeApp(second.app);
    await rm(userData, { recursive: true, force: true });
  });

  const page = second.page;
  await page.getByTestId('recent-list').waitFor({ timeout: 30_000 });
  assert.equal(await page.getByTestId('recent-missing-0').count(), 1, '不存在的项要标「找不到」');
  assert.match(await page.getByTestId('recent-missing-0').innerText(), /找不到/u);

  // 点这一项：一句人话 + 真的从列表与文件里移除。
  await page.getByTestId('recent-item-0').click();
  await page.waitForFunction(
    () => document.querySelector('[data-testid="status"]')?.textContent?.includes('找不到'),
    null,
    { timeout: 15_000 },
  );
  await page.waitForFunction(
    () => document.querySelectorAll('[data-testid^="recent-item-"]').length === 1,
    null,
    { timeout: 15_000 },
  );

  let entries = await readRecent(userData);
  assert.equal(entries.length, 1, '失效的那一条应该从文件里删掉，不是只从界面消失');
  assert.equal(samePath(entries[0].path, keep.dir), true);

  // 「从列表移除」也只删记录，磁盘上的 keep-book 还在。
  await page.getByTestId('recent-remove-0').click();
  await page.waitForFunction(
    () => document.querySelector('[data-testid="recent-list"]') === null,
    null,
    { timeout: 15_000 },
  );
  entries = await readRecent(userData);
  assert.deepEqual(entries, [], '文件里的列表也要空');
  assert.equal(await page.getByTestId('welcome-open').count(), 1);
  assert.equal(await page.getByTestId('recent-list').count(), 0);

  assert.deepEqual(second.pageErrors, [], '渲染层不应该有未捕获异常');
});
