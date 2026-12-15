/**
 * 新建 workbook + sheet 管理（新建 / 重命名 / 删除）e2e：全部**直读磁盘**。
 *
 * 四条验收口径各一条用例：
 * 1. 空状态新建 workbook → 新建表 → 改两格 → 保存：磁盘上 `index.sd`、`Sheet1/data.tsv` 都对；
 * 2. 删除表 → 保存：原目录不存在、`.trash/` 下有它（文件名带时间戳，内容逐字节相同）；
 * 3. 重命名 → 保存：目录名变了、重开显示新名；`formula.tsv` 里的旧名只被警告、不被改写；
 * 4. 新建到非空目录 → 明确报错、零写入；有未保存改动时新建 → 开新标签，原标签原样留着。
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createFileSystemStorage, openWorkbook } from '@sheetdown/workbook';
import { _electron as electron } from 'playwright';
import { createFixtureWorkbook, createSheetManageFixtureWorkbook } from './fixture.mjs';
import { pressShortcut } from './shortcuts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(here, '..');
const require = createRequire(import.meta.url);

async function launch() {
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [desktopDir, ...(process.platform === 'linux' ? ['--no-sandbox'] : [])],
    cwd: desktopDir,
  });
  const page = await app.firstWindow();
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.getByTestId('welcome').waitFor({ timeout: 30_000 });
  return { app, page, pageErrors };
}

async function openFixture(app, page, dir) {
  await app.evaluate(({ dialog }, target) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
  }, dir);
  await page.getByTestId('welcome-open').click();
  await page.getByTestId('sheet-list').waitFor({ timeout: 30_000 });
}

/** 关窗前把"确定丢吗"一律答成"放弃改动"，否则有未保存改动的用例会被拦下。 */
async function closeApp(app) {
  await app
    .evaluate(({ dialog }) => {
      dialog.showMessageBoxSync = () => 1;
    })
    .catch(() => undefined);
  await app.close();
}

/** 选中一个格子并真的键入一段文字（走 Univer 的编辑流程，不直接改模型）。 */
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

/**
 * 等待保存落盘。
 *
 * 不盯状态栏的“已保存”：保存之后引擎可能紧接着重算并报一句“公式算不出值”（删掉 / 改名一张表后，
 * 引用它的公式就会这样），状态栏会被那句覆盖。唯一的干净判据是 `dirty` 归零。
 */
async function waitClean(page) {
  await page.waitForFunction(
    () => document.querySelector('[data-testid="dirty-badge"]') === null,
    null,
    { timeout: 15_000 },
  );
}

test('新建 workbook → 新建表 → 改两格 → 保存：磁盘上目录与 data.tsv 都对', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-new-book-e2e-'));
  const target = path.join(root, 'new-book');
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeApp(app);
  });

  const accelerator = await app.evaluate(({ Menu }) => {
    const item = Menu.getApplicationMenu()?.getMenuItemById('workbook.new');
    return item?.accelerator ?? null;
  });
  assert.equal(accelerator, 'CmdOrCtrl+N', '菜单里的新建项要带 CmdOrCtrl+N');

  await app.evaluate(({ dialog }, filePath) => {
    globalThis.__newDialogs = 0;
    dialog.showSaveDialog = async () => {
      globalThis.__newDialogs += 1;
      return { canceled: false, filePath };
    };
  }, target);

  await page.getByTestId('welcome-new').click();
  await page.getByTestId('no-sheets').waitFor({ timeout: 30_000 });
  assert.equal(await page.getByTestId('workbook-title').innerText(), 'new-book');
  assert.equal(await app.evaluate(() => globalThis.__newDialogs), 1, '应该弹过一次保存框');
  // 新建本身就是一次写盘：index.sd 已经在磁盘上，且和 sd init 的字节一致。
  assert.equal(await readFile(path.join(target, 'index.sd'), 'utf8'), 'version = 2\n');
  assert.equal(await page.getByTestId('welcome').count(), 0, '窗口已经换成新 workbook');

  // 新建表：默认名 Sheet1，焦点落到新表上；这是第一处未保存改动。
  await page.getByTestId('sheet-new').click();
  await page.getByTestId('sheet-Sheet1').waitFor({ timeout: 15_000 });
  await page.waitForFunction(() => window.sheetdownProbe?.sheet() === 'Sheet1', null, {
    timeout: 15_000,
  });
  assert.equal(await page.getByTestId('dirty-badge').innerText(), '未保存 1 处');

  // 空表只有一个可见格：先写 A1，B1（末尾草稿列）才会出现。
  await typeInto(page, 'A1', 'name');
  await page.getByTestId('dirty-badge').waitFor({ timeout: 15_000 });
  await typeInto(page, 'B1', 'hp');
  await page.waitForFunction(
    () => document.querySelector('[data-testid="dirty-badge"]')?.textContent === '未保存 3 处',
    null,
    { timeout: 15_000 },
  );

  await pressShortcut(page, 's');
  await waitClean(page);
  assert.equal(await page.getByTestId('dirty-badge').count(), 0, '保存后标记要消失');

  // 磁盘：目录名就是表名，data.tsv 的内容就是刚敲的两格。
  assert.deepEqual((await readdir(target)).sort(), ['Sheet1', 'index.sd']);
  assert.equal(await readFile(path.join(target, 'Sheet1', 'data.tsv'), 'utf8'), 'name\thp\n');
  const opened = await openWorkbook(createFileSystemStorage(), target);
  assert.deepEqual(
    opened.sheets.map((sheet) => sheet.dir),
    ['Sheet1'],
  );
  assert.equal(opened.sheets[0]?.data.length, 1, '保存后重开应该还是一行');

  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('删除表 → 保存：原目录不存在、.trash/ 下有它', async (t) => {
  const fixture = await createSheetManageFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });

  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeApp(app);
  });

  await openFixture(app, page, fixture.dir);
  await page.getByTestId('sheet-items').waitFor({ timeout: 30_000 });
  const original = await fixture.data();

  // 右键 → 删除 → 确认框（文案要说清 .trash/ 与保存后生效）
  await page.getByTestId('sheet-items').click({ button: 'right' });
  await page.getByTestId('sheet-context-menu').waitFor({ timeout: 10_000 });
  await page.getByTestId('menu-sheet-delete').click();
  const confirm = page.getByTestId('sheet-delete-confirm');
  await confirm.waitFor({ timeout: 10_000 });
  assert.match(await confirm.innerText(), /\.trash\//u);
  assert.match(await confirm.innerText(), /保存/u);

  await page.getByTestId('sheet-delete-submit').click();
  await page.getByTestId('sheet-items').waitFor({ state: 'detached', timeout: 15_000 });
  assert.equal(await page.getByTestId('dirty-badge').innerText(), '未保存 1 处');
  // 事务只改了内存：保存之前磁盘上的目录还在。
  assert.equal(existsSync(path.join(fixture.dir, 'items')), true, '保存前目录不能动');

  await pressShortcut(page, 's');
  await waitClean(page);

  assert.equal(existsSync(path.join(fixture.dir, 'items')), false, '保存后原目录应该不在了');
  const trash = await readdir(path.join(fixture.dir, '.trash'));
  assert.equal(trash.length, 1);
  const entry = trash[0];
  assert.match(entry, /^items-\d{8}T\d{6}Z$/u, `.trash 条目应该带时间戳：${entry}`);
  assert.deepEqual(
    await readFile(path.join(fixture.dir, '.trash', entry, 'data.tsv')),
    original,
    '.trash 里的 data.tsv 必须与删除前逐字节相同',
  );

  const opened = await openWorkbook(createFileSystemStorage(), fixture.dir);
  assert.deepEqual(
    opened.sheets.map((sheet) => sheet.dir),
    ['calc'],
    '.trash 靠点开头天然不是 sheet，不需要排除清单',
  );

  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('重命名 → 保存：目录名变了、重开显示新名，公式只警告不改', async (t) => {
  const fixture = await createSheetManageFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });

  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeApp(app);
  });

  await openFixture(app, page, fixture.dir);
  await page.getByTestId('sheet-items').waitFor({ timeout: 30_000 });
  const original = await fixture.data();
  const formulaBefore = await readFile(path.join(fixture.dir, 'calc', 'formula.tsv'), 'utf8');

  await page.getByTestId('sheet-items').click({ button: 'right' });
  await page.getByTestId('sheet-context-menu').waitFor({ timeout: 10_000 });
  await page.getByTestId('menu-sheet-rename').click();
  const input = page.getByTestId('sheet-rename-input');
  await input.waitFor({ timeout: 10_000 });
  assert.equal(await input.inputValue(), 'items', '行内输入框应该预填当前目录名');
  await input.fill('inventory');
  await page.getByTestId('sheet-rename-confirm').click();

  await page.getByTestId('sheet-inventory').waitFor({ timeout: 15_000 });
  assert.equal(await page.getByTestId('sheet-items').count(), 0, '旧名要从侧栏消失');
  // 改名 = 旧名字不存在 + 新名字存在，两处结构 dirty。
  assert.equal(await page.getByTestId('dirty-badge').innerText(), '未保存 2 处');
  assert.match(
    await page.getByTestId('status').innerText(),
    /公式可能引用了旧名/u,
    '改名 warnings 必须显示出来，不能吞',
  );

  await pressShortcut(page, 's');
  await waitClean(page);

  assert.equal(existsSync(path.join(fixture.dir, 'items')), false, '旧目录应该被改名，不是复制');
  assert.deepEqual(
    await readFile(path.join(fixture.dir, 'inventory', 'data.tsv')),
    original,
    '改名不许动内容字节',
  );
  assert.equal(
    await readFile(path.join(fixture.dir, 'calc', 'formula.tsv'), 'utf8'),
    formulaBefore,
    '公式里的旧名不自动改（spec 05 的改名护栏）',
  );

  // 重开：磁盘上是新名，重载之后侧栏也是新名。
  const opened = await openWorkbook(createFileSystemStorage(), fixture.dir);
  assert.deepEqual(opened.sheets.map((sheet) => sheet.dir).sort(), ['calc', 'inventory']);
  await pressShortcut(page, 'r');
  await page.getByTestId('sheet-inventory').waitFor({ timeout: 15_000 });
  assert.equal(await page.getByTestId('sheet-items').count(), 0);

  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('菜单项「新建 workbook…」与空状态按钮走同一条路', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-new-book-menu-e2e-'));
  const target = path.join(root, 'menu-book');
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeApp(app);
  });

  await app.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath });
  }, target);

  // 原生菜单项没有 DOM：直接调它的 `click`（与用户点菜单走同一个回调）。
  await app.evaluate(({ Menu, BrowserWindow }) => {
    const item = Menu.getApplicationMenu()?.getMenuItemById('workbook.new');
    if (item === undefined || item === null) throw new Error('菜单里没有 workbook.new');
    item.click(item, BrowserWindow.getAllWindows()[0], {});
  });

  await page.waitForFunction(
    () => document.querySelector('[data-testid="workbook-title"]')?.textContent === 'menu-book',
    null,
    { timeout: 30_000 },
  );
  await page.getByTestId('no-sheets').waitFor({ timeout: 15_000 });
  assert.match(await page.getByTestId('status').innerText(), /已新建 workbook/u);
  assert.equal(await readFile(path.join(target, 'index.sd'), 'utf8'), 'version = 2\n');

  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('新建到非空目录：明确报错、零写入', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-new-book-busy-e2e-'));
  const occupied = path.join(root, 'occupied');
  await mkdir(occupied);
  await writeFile(path.join(occupied, 'keep.txt'), 'keep', 'utf8');
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeApp(app);
  });

  await app.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath });
  }, occupied);

  await page.getByTestId('welcome-new').click();
  await page.getByTestId('error').waitFor({ timeout: 15_000 });
  const message = await page.getByTestId('error').innerText();
  assert.match(message, /target-not-empty/u);
  assert.match(message, /不会覆盖/u);

  assert.deepEqual(await readdir(occupied), ['keep.txt'], '非空目录一个字节都不许动');
  assert.equal(existsSync(path.join(occupied, 'index.sd')), false);
  assert.deepEqual(await readdir(root), ['occupied'], '失败时不留临时目录');
  assert.equal(await page.getByTestId('welcome').count(), 1, '失败之后还是空状态');

  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('有未保存改动时新建：开新标签，原标签与它的改动原样留着', async (t) => {
  const fixture = await createFixtureWorkbook();
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-new-book-dirty-e2e-'));
  const target = path.join(root, 'second-book');
  t.after(async () => {
    await fixture.cleanup();
    await rm(root, { recursive: true, force: true });
  });

  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeApp(app);
  });

  await openFixture(app, page, fixture.dir);
  await page.getByTestId('sheet-items').click();
  await page.waitForFunction(() => window.sheetdownProbe?.sheet() === 'items', null, {
    timeout: 15_000,
  });

  await typeInto(page, 'A2', 'goblin-X');
  await page.getByTestId('dirty-badge').waitFor({ timeout: 15_000 });
  const before = await fixture.data();

  await app.evaluate(({ dialog }, filePath) => {
    globalThis.__confirmCalls = 0;
    globalThis.__saveDialogs = 0;
    dialog.showMessageBoxSync = () => {
      globalThis.__confirmCalls += 1;
      return 0; // 取消
    };
    dialog.showSaveDialog = async () => {
      globalThis.__saveDialogs += 1;
      return { canceled: false, filePath };
    };
  }, target);

  // 快捷键走命令注册表；即便被原生菜单接走，也是同一个 newWorkbook 函数。
  await pressShortcut(page, 'n');
  await page.getByTestId('tab-second-book').waitFor({ timeout: 30_000 });
  await page.waitForFunction(
    () =>
      document
        .querySelector('[data-testid="workbook-title"]')
        ?.textContent?.includes('second-book'),
    null,
    { timeout: 15_000 },
  );

  // 新建开的是**标签**：不弹 dirty 确认框、原标签原样留着、原工作簿磁盘不动。
  assert.equal(await app.evaluate(() => globalThis.__confirmCalls), 0, '新建不再需要 dirty 确认框');
  assert.equal(await app.evaluate(() => globalThis.__saveDialogs), 1, '应该弹过一次保存框');
  assert.equal(await readFile(path.join(target, 'index.sd'), 'utf8'), 'version = 2\n');
  assert.equal(await page.getByTestId('tab-dirty-fixture-book').count(), 1, '原标签仍带脏标记');
  assert.deepEqual(await fixture.data(), before, '原工作簿磁盘必须没变');
  assert.equal(app.windows().length, 1, '新建开的是标签，不是窗口');

  // 切回原标签：未保存的值还在，脏标记也在。
  await page.getByTestId('tab-fixture-book').click();
  await page.waitForFunction(
    () =>
      document
        .querySelector('[data-testid="workbook-title"]')
        ?.textContent?.includes('fixture-book'),
    null,
    { timeout: 15_000 },
  );
  assert.equal(await page.evaluate(() => window.sheetdownProbe.cell('A2')), 'goblin-X');
  assert.equal(await page.getByTestId('dirty-badge').innerText(), '未保存 1 处');

  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});
