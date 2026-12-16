/**
 * 多标签页 e2e：一个窗口里同时开几份 workbook。
 *
 * 七条验收口径各一条用例，全部**直读磁盘**：
 * 1. 开 A、再开 B → 两个标签，窗口标题跟活动标签；切标签不产生事务、不进撤销栈；
 * 2. A 改一格、切到 B 再切回 A → A 的脏标记 / 未保存值 / 选区还在，B 不受影响；
 * 3. A、B 各自改一格并分别保存 → 各自磁盘只改那一行；
 * 4. A 改一格后撤消 → 只撤 A 的，B 不动；
 * 5. A 脏时关 A 的标签 → 确认框；取消则什么都不变（确认后才关，最后一个标签关掉回空状态）；
 * 6. A、B 都脏时关窗口 → 提示里两个工作簿都列出来；
 * 7. 重复"打开"同一个 workbook → 只有一个标签且被激活。
 *
 * 另加一条：筛选条件是每标签自己的（切走再切回来还在，别的标签看不到）。
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright';
import { createFixtureWorkbook } from './fixture.mjs';
import { pressShortcut } from './shortcuts.mjs';
import { waitForApp, waitForWindowTitle, waitForWorkbookTitle } from './wait.mjs';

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
  try {
    await page.getByTestId('welcome').waitFor({ timeout: 30_000 });
  } catch (error) {
    // 界面没就绪时先关掉 Electron 再抛：留下的进程会挂住 node --test 的 event loop，
    // 一条失败的用例就会把整轮 e2e 变成“永不退出”。
    await app.close().catch(() => undefined);
    throw error;
  }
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

/** 空窗口里打开一本（走空状态按钮，和用户点「打开」同一条路径）。 */
async function openFirst(app, page, dir) {
  const title = path.basename(dir);
  await app.evaluate(({ dialog }, target) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
  }, dir);
  await page.getByTestId('welcome-open').click();
  await page.getByTestId(`tab-${title}`).waitFor({ timeout: 30_000 });
  // 标签栏（tabsChanged）比活动快照（snapshotChanged）先到：标签出现只说明“开着了”，
  // 工作簿标题来自快照。等它，后面的标题断言才不是抢跑。
  await waitForWorkbookTitle(page, title, 30_000);
}

/** 已经有一本时再"打开"（渲染层的 open()，与 Ctrl+O / 菜单同一条主进程路径）。 */
async function openAnother(app, page, dir) {
  const title = path.basename(dir);
  await app.evaluate(({ dialog }, target) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
  }, dir);
  await page.evaluate(() => window.sheetdown.open());
  await page.getByTestId(`tab-${title}`).waitFor({ timeout: 30_000 });
  await waitForWorkbookTitle(page, title, 30_000);
}

async function switchTo(page, title) {
  await page.getByTestId(`tab-${title}`).click();
  await waitForWorkbookTitle(page, title, 15_000);
}

async function waitCell(page, a1, value) {
  await page.waitForFunction(
    ({ target, expected }) => window.sheetdownProbe?.cell(target) === expected,
    { target: a1, expected: value },
    { timeout: 15_000 },
  );
}

/** 选中一个格子并真的键入一段文字（走 Univer 的编辑流程，不直接改模型）。 */
async function typeInto(page, a1, text) {
  // 切标签会重建工作簿：画布还没挂上时点它拿不到焦点，键就落空。
  await page.waitForFunction(() => window.sheetdownProbe?.rendered() === true, null, {
    timeout: 30_000,
  });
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
  await waitCell(page, a1, text);
}

async function openItems(page) {
  await page.getByTestId('sheet-items').click();
  await page.waitForFunction(() => window.sheetdownProbe?.sheet() === 'items', null, {
    timeout: 15_000,
  });
}

const tabDirs = (page) =>
  page
    .locator('[data-tab-dir]')
    .evaluateAll((elements) => elements.map((element) => element.getAttribute('data-tab-dir')));

test('开 A 再开 B：两个标签，窗口标题跟活动标签；切标签不发事务', async (t) => {
  const a = await createFixtureWorkbook({ name: 'book-a' });
  const b = await createFixtureWorkbook({ name: 'book-b' });
  t.after(async () => {
    await a.cleanup();
    await b.cleanup();
  });

  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeApp(app);
  });

  await openFirst(app, page, a.dir);
  assert.equal(await page.getByTestId('workbook-title').innerText(), 'book-a');

  await openAnother(app, page, b.dir);
  await page.getByTestId('tab-book-b').waitFor({ timeout: 30_000 });
  assert.deepEqual(await tabDirs(page), [a.dir, b.dir], '两个标签，按打开顺序');
  await waitForWindowTitle(app, 'book-b — Sheetdown');
  assert.equal(await page.getByTestId('workbook-title').innerText(), 'book-b');

  // 切标签 = 纯视图动作：一笔事务都没有、主进程撤销栈仍是空的。
  await switchTo(page, 'book-a');
  await waitForWindowTitle(app, 'book-a — Sheetdown');
  assert.equal(await page.evaluate(() => window.sheetdownProbe.transactions()), 0);
  assert.equal(
    await page.evaluate(
      async () => (await window.sheetdown.getSnapshot(window.sheetdownActiveTabId)).history.undo,
    ),
    0,
  );
  assert.equal(await page.getByTestId('undo-button').isDisabled(), true);

  await switchTo(page, 'book-b');
  await waitForWindowTitle(app, 'book-b — Sheetdown');
  assert.equal(app.windows().length, 1, '标签都在同一个窗口里');
  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('A 改一格，切到 B 再切回：A 的脏标记 / 值 / 选区还在，B 不受影响', async (t) => {
  const a = await createFixtureWorkbook({ name: 'book-a' });
  const b = await createFixtureWorkbook({ name: 'book-b' });
  t.after(async () => {
    await a.cleanup();
    await b.cleanup();
  });

  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeApp(app);
  });

  await openFirst(app, page, a.dir);
  await openItems(page);
  await typeInto(page, 'A2', 'alpha');
  await page.getByTestId('dirty-badge').waitFor({ timeout: 15_000 });
  await page.getByTestId('tab-dirty-book-a').waitFor({ timeout: 15_000 });

  // 选区也记一下：C3。
  assert.equal(await page.evaluate(() => window.sheetdownProbe.select('C3')), true);

  await openAnother(app, page, b.dir);
  await page.getByTestId('tab-book-b').waitFor({ timeout: 30_000 });
  await openItems(page);
  await waitCell(page, 'A2', '1');
  assert.equal(await page.getByTestId('dirty-badge').count(), 0, 'B 是干净的');
  assert.equal(await page.getByTestId('tab-dirty-book-b').count(), 0);

  await switchTo(page, 'book-a');
  await waitCell(page, 'A2', 'alpha');
  assert.equal(await page.getByTestId('dirty-badge').innerText(), '未保存 1 处');
  assert.equal(await page.getByTestId('tab-dirty-book-a').count(), 1);
  // 切回来至少恢复到该标签的选区（左上格）。
  await page.waitForFunction(
    () => {
      const selection = window.sheetdownProbe.selection();
      return selection !== null && selection.row === 2 && selection.col === 2;
    },
    null,
    { timeout: 15_000 },
  );

  // 磁盘上一个字节都没动。
  assert.match((await a.data()).toString('utf8'), /^1\t史莱姆\t30\t001$/mu);
  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('两个标签各自改一格并分别保存：各自磁盘只改那一行', async (t) => {
  const a = await createFixtureWorkbook({ name: 'book-a' });
  const b = await createFixtureWorkbook({ name: 'book-b' });
  t.after(async () => {
    await a.cleanup();
    await b.cleanup();
  });

  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeApp(app);
  });

  await openFirst(app, page, a.dir);
  await openItems(page);
  await typeInto(page, 'A2', 'alpha');
  // 标签上的脏标记来自主进程快照（tabsChanged），不是引擎：等它出现，
  // 后面切走 / 保存 / 撤消读到的才是“A 真的脏了”。
  await page.getByTestId('tab-dirty-book-a').waitFor({ timeout: 15_000 });
  await openAnother(app, page, b.dir);
  await openItems(page);
  await typeInto(page, 'A3', 'beta');
  // Ctrl+S 的 enabled 判据读渲染层快照：等这一笔真的记进主进程再按，否则会跟 IPC 抢跑。
  await page.getByTestId('tab-dirty-book-b').waitFor({ timeout: 15_000 });

  // 在 B 上先存 B，再切回 A 存 A。
  await pressShortcut(page, 's');
  await page.waitForFunction(
    () => document.querySelector('[data-testid="tab-dirty-book-b"]') === null,
    null,
    { timeout: 15_000 },
  );
  await switchTo(page, 'book-a');
  await pressShortcut(page, 's');
  await page.waitForFunction(
    () => document.querySelector('[data-testid="tab-dirty-book-a"]') === null,
    null,
    { timeout: 15_000 },
  );

  const aText = (await a.data()).toString('utf8');
  const bText = await readFile(path.join(b.dir, 'items', 'data.tsv'), 'utf8');
  assert.match(aText, /^alpha\t史莱姆\t30\t001$/mu, `A 只改那一行：\n${aText}`);
  assert.match(aText, /^2\t哥布林\t50\t1\.50$/mu, 'A 的另一行原样');
  assert.doesNotMatch(aText, /beta/u);
  assert.match(bText, /^1\t史莱姆\t30\t001$/mu, 'B 的第一行原样');
  assert.match(bText, /^beta\t哥布林\t50\t1\.50$/mu, `B 只改那一行：\n${bText}`);
  assert.doesNotMatch(bText, /alpha/u);

  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('A 改一格后撤消：只撤 A 的，B 的改动原样留着', async (t) => {
  const a = await createFixtureWorkbook({ name: 'book-a' });
  const b = await createFixtureWorkbook({ name: 'book-b' });
  t.after(async () => {
    await a.cleanup();
    await b.cleanup();
  });

  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeApp(app);
  });

  await openFirst(app, page, a.dir);
  await openItems(page);
  await typeInto(page, 'A2', 'alpha');
  // 撤消走主进程唯一的撤销栈：A 的这一笔必须先在主进程落账（标签脏标记出现）。
  await page.getByTestId('tab-dirty-book-a').waitFor({ timeout: 15_000 });
  await openAnother(app, page, b.dir);
  await openItems(page);
  await typeInto(page, 'A2', 'beta');
  await page.getByTestId('tab-dirty-book-b').waitFor({ timeout: 15_000 });

  // 切回 A 撤消：A 的值回到 1、脏标记消失。
  await switchTo(page, 'book-a');
  await pressShortcut(page, 'z');
  await waitCell(page, 'A2', '1');
  await page.waitForFunction(
    () => document.querySelector('[data-testid="tab-dirty-book-a"]') === null,
    null,
    { timeout: 15_000 },
  );
  assert.equal(await page.getByTestId('dirty-badge').count(), 0, 'A 撤回到干净');

  // B 的编辑与脏标记一个都没被带走。
  await switchTo(page, 'book-b');
  await waitCell(page, 'A2', 'beta');
  assert.equal(await page.getByTestId('tab-dirty-book-b').count(), 1);
  assert.equal(await page.getByTestId('dirty-badge').innerText(), '未保存 1 处');
  assert.match((await b.data()).toString('utf8'), /^1\t史莱姆/mu, '磁盘还没动');

  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('A 脏时关 A 的标签：先确认；取消则什么都不变', async (t) => {
  const a = await createFixtureWorkbook({ name: 'book-a' });
  t.after(async () => {
    await a.cleanup();
  });

  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeApp(app);
  });

  await openFirst(app, page, a.dir);
  await openItems(page);
  await typeInto(page, 'A2', 'alpha');
  // 关标签先问主进程“脏不脏”：等这笔事务真的记进主进程（标签脏标记出现）再关。
  await page.getByTestId('tab-dirty-book-a').waitFor({ timeout: 15_000 });
  const before = await a.data();

  await app.evaluate(({ dialog }) => {
    globalThis.__confirmCalls = 0;
    dialog.showMessageBoxSync = () => {
      globalThis.__confirmCalls += 1;
      return 0; // 取消
    };
  });

  await page.getByTestId('tab-close-book-a').click();
  await page.waitForFunction(
    () => document.querySelector('[data-testid="status"]')?.textContent?.includes('关闭已取消'),
    null,
    { timeout: 15_000 },
  );
  assert.equal(await app.evaluate(() => globalThis.__confirmCalls), 1, '应该弹过一次确认框');
  assert.equal(await page.getByTestId('tab-book-a').count(), 1, '取消之后标签还在');
  assert.equal(await page.getByTestId('dirty-badge').innerText(), '未保存 1 处');
  await waitCell(page, 'A2', 'alpha');
  assert.deepEqual(await a.data(), before, '取消时磁盘不能变');

  // 确认之后才真的关；最后一个标签关掉回到空状态。
  await app.evaluate(({ dialog }) => {
    dialog.showMessageBoxSync = () => 1;
  });
  await page.getByTestId('tab-close-book-a').click();
  await page.getByTestId('welcome').waitFor({ timeout: 15_000 });
  assert.equal(await page.getByTestId('tab-bar').count(), 0, '没有标签就不画标签栏');
  await waitForWindowTitle(app, 'Sheetdown');

  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('A、B 都脏时关窗口：提示里两个工作簿都列出来', async (t) => {
  const a = await createFixtureWorkbook({ name: 'book-a' });
  const b = await createFixtureWorkbook({ name: 'book-b' });
  t.after(async () => {
    await a.cleanup();
    await b.cleanup();
  });

  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeApp(app);
  });

  await openFirst(app, page, a.dir);
  await openItems(page);
  await typeInto(page, 'A2', 'alpha');
  await page.getByTestId('tab-dirty-book-a').waitFor({ timeout: 15_000 });
  await openAnother(app, page, b.dir);
  await openItems(page);
  await typeInto(page, 'A2', 'beta');
  // 关窗口读的是**主进程**的 dirty：两个标签要**各自**在标签栏上出现脏标记，
  // 才算两笔事务都进了主进程。只看活动标签的徽标不够——A 可能还没落账，
  // 提示里就会少列一个工作簿（本用例要的正是“两个都列出来”）。
  await page.getByTestId('tab-dirty-book-a').waitFor({ timeout: 15_000 });
  await page.getByTestId('tab-dirty-book-b').waitFor({ timeout: 15_000 });
  await page.getByTestId('dirty-badge').waitFor({ timeout: 15_000 });

  await app.evaluate(({ dialog }) => {
    globalThis.__messages = [];
    dialog.showMessageBoxSync = (...args) => {
      const options = args.at(-1);
      globalThis.__messages.push(options.message);
      return 0; // 取消：窗口不该关
    };
  });

  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  // 等“确认框真的被问过一次”，而不是固定睡 500ms 赌它已经发生。
  await waitForApp(
    app,
    () => (globalThis.__messages?.length ?? 0) >= 1,
    null,
    15_000,
    '关窗口的确认框没有出现',
  );

  const messages = await app.evaluate(() => globalThis.__messages);
  assert.equal(messages.length, 1, '关窗口只弹一次确认框');
  assert.match(messages[0], /book-a/u, `提示里要列出 A：${messages[0]}`);
  assert.match(messages[0], /book-b/u, `提示里要列出 B：${messages[0]}`);
  assert.match(messages[0], /未保存|unsaved/u);
  assert.equal(app.windows().length, 1, '取消之后窗口还在');
  assert.equal(await page.getByTestId('tab-bar').count(), 1);

  // 两个标签的数字都还看得见（没有被"关窗口"顺手清掉）。
  await waitCell(page, 'A2', 'beta');
  await switchTo(page, 'book-a');
  await waitCell(page, 'A2', 'alpha');

  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('重复"打开"同一个 workbook：只有一个标签，并且被激活', async (t) => {
  const a = await createFixtureWorkbook({ name: 'book-a' });
  const b = await createFixtureWorkbook({ name: 'book-b' });
  t.after(async () => {
    await a.cleanup();
    await b.cleanup();
  });

  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeApp(app);
  });

  await openFirst(app, page, a.dir);
  await openAnother(app, page, b.dir);
  await page.getByTestId('tab-book-b').waitFor({ timeout: 30_000 });
  assert.equal((await tabDirs(page)).length, 2);

  // 再打开 A：激活已有标签，不重复加载。
  await openAnother(app, page, a.dir);
  await switchTo(page, 'book-a');
  assert.deepEqual(await tabDirs(page), [a.dir, b.dir], '仍然是两个标签');
  await waitForWindowTitle(app, 'book-a — Sheetdown');

  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('筛选条件是每标签自己的：切走再切回来还在，别的标签看不到', async (t) => {
  const a = await createFixtureWorkbook({ name: 'book-a' });
  const b = await createFixtureWorkbook({ name: 'book-b' });
  t.after(async () => {
    await a.cleanup();
    await b.cleanup();
  });

  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeApp(app);
  });

  await openFirst(app, page, a.dir);
  await openItems(page);
  // 在 A 上按 B 列（name）只留"史莱姆"。
  await page.getByTestId('filter-open').click();
  await page.getByTestId('filter-panel').waitFor({ timeout: 15_000 });
  await page.getByTestId('filter-column-1').click();
  const values = await page
    .locator('[data-testid="filter-value"]')
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-value')));
  for (const value of values) {
    if (value === '史莱姆') continue;
    await page.locator(`[data-testid="filter-value"][data-value="${value}"]`).click();
  }
  await page.getByTestId('filter-apply').click();
  await page.getByTestId('filter-indicator').waitFor({ timeout: 15_000 });

  await openAnother(app, page, b.dir);
  await page.getByTestId('tab-book-b').waitFor({ timeout: 30_000 });
  await openItems(page);
  assert.equal(await page.getByTestId('filter-indicator').count(), 0, 'B 没有筛选');

  await switchTo(page, 'book-a');
  await page.getByTestId('filter-indicator').waitFor({ timeout: 15_000 });

  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});
