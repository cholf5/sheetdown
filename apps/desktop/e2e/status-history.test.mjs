/**
 * 结构化状态消息 + 消息历史 e2e：
 *
 * 1. 保存成功 → 状态栏显示成功消息（success 色），点开历史有带时间的 `save/ok` 项；
 * 2. 连续两次同 kind 同文消息 → 归并成一条并带次数；
 * 3. 保存冲突（错误）用 error 色，历史里可复制单条与全部；
 * 4. 清空历史后状态栏不崩，下一条消息正常进入。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { launchApp } from './app.mjs';
import { createConflictFixtureWorkbook, createFixtureWorkbook } from './fixture.mjs';
import { pressShortcut } from './shortcuts.mjs';
import { waitForStatus } from './wait.mjs';

async function openFixture(app, page, dir, sheet = 'items') {
  await app.evaluate(({ dialog }, target) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
  }, dir);
  await page.getByTestId('welcome-open').click();
  await page.getByTestId('sheet-list').waitFor();
  await page.getByTestId(`sheet-${sheet}`).click();
  await page.waitForFunction((target) => window.sheetdownProbe?.sheet() === target, sheet, {
    timeout: 15_000,
  });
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

async function openHistory(page) {
  await page.getByTestId('status').click();
  await page.getByTestId('status-history').waitFor({ timeout: 5_000 });
}

/**
 * 内存剪贴板替身：系统剪贴板在文件会话里不可靠（与 context-menu.test.mjs 同一口径），
 * 只覆盖渲染层的 `navigator.clipboard`，验证复制按钮交出的完整文本。
 */
async function installClipboardSpy(page) {
  await page.evaluate(() => {
    let text = '';
    const clipboard = {
      writeText: async (value) => {
        text = String(value);
      },
      readText: async () => text,
    };
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: clipboard });
    window.__statusClipboard = () => text;
    window.__clearStatusClipboard = () => {
      text = '';
    };
  });
}

async function clearClipboard(page) {
  await page.evaluate(() => window.__clearStatusClipboard());
}

test('保存成功：状态栏 success 色，历史里有带时间的 save/ok 项', async (t) => {
  const fixture = await createFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launchApp(t);

  await openFixture(app, page, fixture.dir);
  await typeInto(page, 'A2', 'status-history-1');
  await page.getByTestId('dirty-badge').waitFor({ timeout: 15_000 });
  await pressShortcut(page, 's');

  await waitForStatus(page, 'items/data.tsv');
  const status = page.getByTestId('status');
  assert.equal(await status.getAttribute('data-tone'), 'success');
  assert.match(await status.getAttribute('class'), /status-tone-success/u);

  await openHistory(page);
  const items = page.getByTestId('status-history-item');
  assert.equal(await items.count(), 1, '一次保存只产生一条 save/ok 状态');
  const item = items.first();
  assert.equal(await item.getAttribute('data-kind'), 'save/ok');
  assert.equal(await item.getAttribute('data-tone'), 'success');
  assert.equal(await item.getAttribute('data-count'), '1');
  assert.match(await item.innerText(), /items\/data\.tsv/u);

  const time = item.getByTestId('status-history-time');
  assert.match(await time.innerText(), /^\d{2}:\d{2}:\d{2}$/u);
  const dateTime = await time.getAttribute('datetime');
  assert.ok(Number.isFinite(Date.parse(dateTime ?? '')), '历史项要带可解析的时间戳');
  assert.deepEqual(pageErrors, []);
});

test('连续两次同 kind 同文消息 → 只保留一条并带次数', async (t) => {
  const fixture = await createFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launchApp(t);

  await openFixture(app, page, fixture.dir);
  await typeInto(page, 'A2', 'repeat-1');
  await page.getByTestId('dirty-badge').waitFor({ timeout: 15_000 });
  await pressShortcut(page, 's');
  await waitForStatus(page, 'items/data.tsv');

  await typeInto(page, 'A2', 'repeat-2');
  await page.waitForFunction(
    () => document.querySelector('[data-testid="dirty-badge"]')?.textContent?.includes('未保存'),
    null,
    { timeout: 15_000 },
  );
  await pressShortcut(page, 's');
  await waitForStatus(page, '×2');

  await openHistory(page);
  const saveItems = page.locator(
    '[data-testid="status-history-item"][data-kind="save/ok"][data-count="2"]',
  );
  assert.equal(await saveItems.count(), 1, '同 kind 同文的连续保存只留一条');
  assert.equal(await saveItems.first().getAttribute('data-tone'), 'success');
  assert.match(await page.getByTestId('status').innerText(), /×2/u);
  assert.deepEqual(pageErrors, []);
});

test('保存冲突用 error 色；历史可复制单条与全部', async (t) => {
  const fixture = await createConflictFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launchApp(t);
  await installClipboardSpy(page);

  await openFixture(app, page, fixture.dir);
  await typeInto(page, 'B3', 'goblin-status');
  await page.getByTestId('dirty-badge').waitFor({ timeout: 15_000 });
  // 直接改磁盘造冲突：保存时一个字节都不写，状态栏给出 error 级 save/conflict。
  await fixture.writeDataText('id\tname\thp\n1\t史莱姆\t30\n2\tgoblin-EXT\t50\n3\t哥布林王\t70\n');
  await pressShortcut(page, 's');
  await page.getByTestId('conflict-panel').waitFor({ timeout: 15_000 });

  const status = page.getByTestId('status');
  assert.equal(await status.getAttribute('data-tone'), 'error');
  assert.match(await status.getAttribute('class'), /status-tone-error/u);
  const errorColor = await status.evaluate((element) => getComputedStyle(element).color);
  assert.notEqual(errorColor, 'rgb(55, 65, 81)', 'error 色不能是默认状态栏文字色');

  // 冲突面板是模态的，先点「稍后处理」收起，再从状态栏打开历史（状态消息仍保留）。
  await page.getByTestId('conflict-dismiss').click();
  await page.getByTestId('conflict-panel').waitFor({ state: 'detached', timeout: 10_000 });
  await openHistory(page);
  const errorItem = page.locator('[data-testid="status-history-item"][data-kind="save/conflict"]');
  assert.equal(await errorItem.count(), 1);
  assert.equal(await errorItem.getAttribute('data-tone'), 'error');
  assert.match(await errorItem.getAttribute('class'), /status-tone-error/u);

  const timeText = await errorItem.getByTestId('status-history-time').innerText();
  const messageText = (await errorItem.locator('.status-history-text').innerText()).trim();
  const expectedSingle = `${timeText} ${messageText}`;

  await clearClipboard(page);
  await errorItem.getByTestId('status-history-copy').click();
  await page.waitForFunction(
    (expected) => window.__statusClipboard() === expected,
    expectedSingle,
    { timeout: 10_000 },
  );

  await clearClipboard(page);
  await page.getByTestId('status-history-copy-all').click();
  await page.waitForFunction(
    (expected) => window.__statusClipboard().includes(expected),
    expectedSingle,
    { timeout: 10_000 },
  );
  assert.deepEqual(pageErrors, []);
});

test('清空历史后状态栏不崩，下一条消息正常进入', async (t) => {
  const fixture = await createFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launchApp(t);

  await openFixture(app, page, fixture.dir);
  await typeInto(page, 'A2', 'clear-1');
  await page.getByTestId('dirty-badge').waitFor({ timeout: 15_000 });
  await pressShortcut(page, 's');
  await waitForStatus(page, 'items/data.tsv');

  await openHistory(page);
  assert.equal(await page.getByTestId('status-history-item').count(), 1);
  await page.getByTestId('status-history-clear').click();
  await page.getByTestId('status-history-empty').waitFor({ timeout: 5_000 });
  assert.equal(await page.getByTestId('status-history-item').count(), 0);

  // 清空后状态栏回落到默认文案，没有异常。
  const afterClear = await page.getByTestId('status').innerText();
  assert.ok(afterClear.length > 0, '清空历史后状态栏仍要显示默认文案');
  assert.match(afterClear, /已保存|未保存/u);
  assert.equal(await page.getByTestId('status').getAttribute('data-tone'), null);
  assert.deepEqual(pageErrors, []);

  // 下一条消息正常进入状态栏与历史（仍然只有一条，不带旧历史）。
  await typeInto(page, 'A2', 'clear-2');
  await page.getByTestId('dirty-badge').waitFor({ timeout: 15_000 });
  await pressShortcut(page, 's');
  await waitForStatus(page, 'items/data.tsv');
  assert.equal(await page.getByTestId('status-history-item').count(), 1);
  const item = page.getByTestId('status-history-item').first();
  assert.equal(await item.getAttribute('data-kind'), 'save/ok');
  assert.equal(await item.getAttribute('data-count'), '1');
  assert.equal(await page.getByTestId('status').getAttribute('data-tone'), 'success');
  assert.deepEqual(pageErrors, []);
});
