/**
 * 标签批量关闭 e2e：右键菜单的「关闭其他 / 右侧 / 已保存 / 全部」与脏标签保护。
 *
 * 验收口径：
 * 1. 开三个标签（其中一个脏）→ 右键「关闭其他」：干净的关掉，脏的保留并在提示里点名；
 * 2. 当前标签是脏的时右键「关闭其他」→ 只留当前，并在提示里点名保留的未保存标签；
 * 3. 带脏标签「关闭全部」→ 所有脏标签只弹**一次**总确认（每项带各自的改动数），
 *    取消则一个都不关；确认后一次关完回到空状态。
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { launchApp } from './app.mjs';
import { createFixtureWorkbook } from './fixture.mjs';
import { waitForApp, waitForStatus, waitForWindowTitle, waitForWorkbookTitle } from './wait.mjs';

async function openFirst(app, page, dir) {
  const title = path.basename(dir);
  await app.evaluate(({ dialog }, target) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
  }, dir);
  await page.getByTestId('welcome-open').click();
  await page.getByTestId(`tab-${title}`).waitFor({ timeout: 30_000 });
  await waitForWorkbookTitle(page, title, 30_000);
}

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

async function openItems(page) {
  await page.getByTestId('sheet-items').click();
  await page.waitForFunction(() => window.sheetdownProbe?.sheet() === 'items', null, {
    timeout: 15_000,
  });
  await page.waitForFunction(() => window.sheetdownProbe?.rendered() === true, null, {
    timeout: 30_000,
  });
}

/** 选中一个格子并键入文字（走引擎编辑流程，不直接改模型）。 */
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
  await waitCell(page, a1, text);
}

const tabDirs = (page) =>
  page
    .locator('[data-tab-dir]')
    .evaluateAll((elements) => elements.map((element) => element.getAttribute('data-tab-dir')));

async function openTabMenu(page, title) {
  await page.getByTestId(`tab-${title}`).click({ button: 'right' });
  await page.getByTestId('tab-context-menu').waitFor({ timeout: 10_000 });
}

test('关闭其他：脏的「其他」标签保留并在提示里点名，干净的关掉', async (t) => {
  const a = await createFixtureWorkbook({ name: 'book-a' });
  const b = await createFixtureWorkbook({ name: 'book-b' });
  const c = await createFixtureWorkbook({ name: 'book-c' });
  t.after(async () => {
    await a.cleanup();
    await b.cleanup();
    await c.cleanup();
  });

  const { app, page, pageErrors } = await launchApp(t);
  await openFirst(app, page, a.dir);
  await openAnother(app, page, b.dir);
  await openAnother(app, page, c.dir);

  // 让 B 变脏（1 处未保存改动），再切回 C 作为右键目标。
  await switchTo(page, 'book-b');
  await openItems(page);
  await typeInto(page, 'A2', 'beta-dirty');
  await page.getByTestId('tab-dirty-book-b').waitFor({ timeout: 15_000 });
  await switchTo(page, 'book-c');

  await openTabMenu(page, 'book-c');
  for (const testId of [
    'tab-menu-close-others',
    'tab-menu-close-right',
    'tab-menu-close-saved',
    'tab-menu-close-all',
  ]) {
    assert.equal(await page.getByTestId(testId).count(), 1, `${testId} 应该在标签右键菜单里`);
  }
  await page.getByTestId('tab-menu-close-others').click();

  await page.getByTestId('tab-book-a').waitFor({ state: 'detached', timeout: 15_000 });
  assert.deepEqual(await tabDirs(page), [b.dir, c.dir], '干净的 A 关掉；脏的 B 与目标 C 保留');
  assert.equal(await page.getByTestId('tab-dirty-book-b').count(), 1, 'B 的脏标记还在');
  await waitForStatus(page, '保留 1 个未保存的标签');
  await waitForStatus(page, 'book-b');

  // B 的未保存内容原样还在，磁盘没被碰。
  await switchTo(page, 'book-b');
  await waitCell(page, 'A2', 'beta-dirty');
  assert.match((await b.data()).toString('utf8'), /^1\t史莱姆\t30\t001$/mu, '磁盘原样');
  assert.deepEqual(pageErrors, []);
});

test('关闭其他：当前（右键目标）是脏标签时，只留当前并在提示里点名', async (t) => {
  const a = await createFixtureWorkbook({ name: 'book-a' });
  const b = await createFixtureWorkbook({ name: 'book-b' });
  const c = await createFixtureWorkbook({ name: 'book-c' });
  t.after(async () => {
    await a.cleanup();
    await b.cleanup();
    await c.cleanup();
  });

  const { app, page, pageErrors } = await launchApp(t);
  await openFirst(app, page, a.dir);
  await openAnother(app, page, b.dir);
  await openAnother(app, page, c.dir);

  await openItems(page);
  await typeInto(page, 'A2', 'gamma-dirty');
  await page.getByTestId('tab-dirty-book-c').waitFor({ timeout: 15_000 });

  await openTabMenu(page, 'book-c');
  await page.getByTestId('tab-menu-close-others').click();

  await page.getByTestId('tab-book-a').waitFor({ state: 'detached', timeout: 15_000 });
  await page.getByTestId('tab-book-b').waitFor({ state: 'detached', timeout: 15_000 });
  assert.deepEqual(await tabDirs(page), [c.dir], '只留当前（脏的）标签');
  assert.equal(await page.getByTestId('tab-dirty-book-c').count(), 1);
  await waitForStatus(page, '保留 1 个未保存的标签');
  await waitForStatus(page, 'book-c');
  await waitCell(page, 'A2', 'gamma-dirty');
  assert.deepEqual(pageErrors, []);
});

test('关闭全部带脏标签：所有脏标签只弹一次总确认；取消则一个都不关', async (t) => {
  const a = await createFixtureWorkbook({ name: 'book-a' });
  const b = await createFixtureWorkbook({ name: 'book-b' });
  const c = await createFixtureWorkbook({ name: 'book-c' });
  t.after(async () => {
    await a.cleanup();
    await b.cleanup();
    await c.cleanup();
  });

  // 断言真实的脏确认框：显式关掉 e2e 测试模式（产品行为）。
  const { app, page, pageErrors } = await launchApp(t, { env: { SHEETDOWN_E2E: '' } });
  await openFirst(app, page, a.dir);
  await openAnother(app, page, b.dir);
  await openAnother(app, page, c.dir);

  // A 脏 1 处；B 脏 2 处；C 干净。
  await switchTo(page, 'book-a');
  await openItems(page);
  await typeInto(page, 'A2', 'alpha-dirty');
  await page.getByTestId('tab-dirty-book-a').waitFor({ timeout: 15_000 });

  await switchTo(page, 'book-b');
  await openItems(page);
  await typeInto(page, 'A2', 'beta-1');
  await typeInto(page, 'B2', 'beta-2');
  await page.getByTestId('tab-dirty-book-b').waitFor({ timeout: 15_000 });
  await page.waitForFunction(
    () => document.querySelector('[data-testid="dirty-badge"]')?.textContent === '未保存 2 处',
    null,
    { timeout: 15_000 },
  );

  await switchTo(page, 'book-c');
  await page.getByTestId('dirty-badge').waitFor({ state: 'detached', timeout: 15_000 });

  const beforeA = await a.data();
  const beforeB = await b.data();

  await app.evaluate(({ dialog }) => {
    globalThis.__confirmCalls = 0;
    globalThis.__messages = [];
    dialog.showMessageBoxSync = (...args) => {
      globalThis.__confirmCalls += 1;
      const options = args.at(-1);
      globalThis.__messages.push(options.message);
      return 0; // 取消
    };
  });

  await openTabMenu(page, 'book-c');
  await page.getByTestId('tab-menu-close-all').click();
  await waitForApp(
    app,
    () => (globalThis.__confirmCalls ?? 0) >= 1,
    null,
    15_000,
    '关闭全部的确认框没有出现',
  );

  assert.equal(await app.evaluate(() => globalThis.__confirmCalls), 1, '所有脏标签只弹一次总确认');
  const message = (await app.evaluate(() => globalThis.__messages))[0];
  assert.match(message, /book-a（1 处）/u, `确认框要列出 A 的改动数：${message}`);
  assert.match(message, /book-b（2 处）/u, `确认框要列出 B 的改动数：${message}`);
  assert.doesNotMatch(message, /book-c/u, `干净的 C 不进脏确认：${message}`);

  await waitForStatus(page, '关闭已取消');
  await page.getByTestId('tab-book-a').waitFor({ timeout: 10_000 });
  await page.getByTestId('tab-book-b').waitFor({ timeout: 10_000 });
  await page.getByTestId('tab-book-c').waitFor({ timeout: 10_000 });
  assert.deepEqual(await tabDirs(page), [a.dir, b.dir, c.dir], '取消则一个都不关');
  assert.equal(await page.getByTestId('tab-dirty-book-a').count(), 1);
  assert.equal(await page.getByTestId('tab-dirty-book-b').count(), 1);
  assert.deepEqual(await a.data(), beforeA, '取消不写盘（A）');
  assert.deepEqual(await b.data(), beforeB, '取消不写盘（B）');

  // 确认之后一次关完：回到空状态。
  await app.evaluate(({ dialog }) => {
    dialog.showMessageBoxSync = () => 1;
  });
  await openTabMenu(page, 'book-c');
  await page.getByTestId('tab-menu-close-all').click();
  await page.getByTestId('welcome').waitFor({ timeout: 15_000 });
  assert.equal(await page.getByTestId('tab-bar').count(), 0, '全部关掉后不再画标签栏');
  await waitForWindowTitle(app, 'Sheetdown');
  assert.deepEqual(pageErrors, []);
});
