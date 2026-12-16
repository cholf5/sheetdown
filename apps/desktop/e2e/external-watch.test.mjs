/**
 * 外部改动主动检测与行级 diff 的 e2e：测试里直接改磁盘上的 `items/data.tsv`。
 *
 * 五条验收各一条用例：
 * 1. 干净前台标签 + 外部改一格 → 自动重新加载，新值出现、dirty 仍为 0；
 * 2. 脏标签 + 外部改 → 不自动加载，标签标记出现，本地值还在；保存走现有冲突面板；
 * 3. 后台标签被外部改 → 不加载，标签带标记；切过去有横幅，点的「重新加载」才加载；
 * 4. 「查看差异」能看到变更行与上下各 3 行上下文，左右并排；关闭后不产生事务；
 * 5. 自己 Ctrl+S 保存 → 不弹任何“外部改动”提示。
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { launchApp } from './app.mjs';
import { createExternalWatchFixtureWorkbook } from './fixture.mjs';
import { typeOpensCellEditor, waitForGridFocus } from './focus.mjs';
import { pressShortcut } from './shortcuts.mjs';
import { waitForStatus, waitForWorkbookTitle } from './wait.mjs';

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

async function openItems(page) {
  await page.getByTestId('sheet-items').click();
  await page.waitForFunction(() => window.sheetdownProbe?.sheet() === 'items', null, {
    timeout: 15_000,
  });
}

async function waitCell(page, a1, expected) {
  await page.waitForFunction(
    ({ target, value }) => window.sheetdownProbe?.cell(target) === value,
    { target: a1, value: expected },
    { timeout: 15_000 },
  );
}

/** 选中一个格子并真的键入一段文字（走引擎的编辑流程，不直接改模型）。 */
async function typeInto(page, a1, text) {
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

test('干净前台标签 + 外部改一格 → 自动重新加载，新值出现、dirty 仍为 0', async (t) => {
  const fixture = await createExternalWatchFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launchApp(t);

  await openFirst(app, page, fixture.dir);
  await openItems(page);
  await waitCell(page, 'B2', 'slime-1');
  assert.equal(await page.evaluate(() => window.sheetdownProbe.select('C3')), true);

  const next = (await fixture.dataText()).replace('slime-1', 'slime-1-EXT');
  await fixture.writeDataText(next);

  await waitCell(page, 'B2', 'slime-1-EXT');
  await waitForStatus(page, '自动重新加载');
  assert.equal(await page.getByTestId('dirty-badge').count(), 0, '自动重新加载后仍然是干净的');
  assert.equal(await page.getByTestId('external-banner').count(), 0, '自动加载后不留标记');
  assert.equal(await page.getByTestId('tab-external-external-book').count(), 0);
  assert.equal(
    await page.evaluate(() => window.sheetdownProbe.selection()?.a1),
    'C3',
    '同形状的自动重新加载不丢选区',
  );
  assert.equal(await page.evaluate(() => window.sheetdownProbe.transactions()), 0);
  assert.deepEqual(pageErrors, []);
});

test('脏标签 + 外部改 → 不自动加载、标记出现、本地值还在；保存走现有冲突流程', async (t) => {
  const fixture = await createExternalWatchFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launchApp(t);

  await openFirst(app, page, fixture.dir);
  await openItems(page);
  await typeInto(page, 'B2', 'local-1');
  await page.getByTestId('dirty-badge').waitFor({ timeout: 15_000 });

  const next = (await fixture.dataText()).replace('slime-1', 'disk-1');
  await fixture.writeDataText(next);

  await page.getByTestId('tab-external-external-book').waitFor({ timeout: 15_000 });
  await page.getByTestId('external-banner').waitFor({ timeout: 15_000 });
  await waitForStatus(page, '磁盘内容也变了');
  assert.match(await page.getByTestId('external-banner-text').innerText(), /磁盘内容也变了/u);
  assert.equal(
    await page.evaluate(() => window.sheetdownProbe.cell('B2')),
    'local-1',
    '脏标签绝不自动加载：本地值必须还在',
  );
  assert.equal(await page.getByTestId('dirty-badge').innerText(), '未保存 1 处');

  // 保存仍走既有冲突三选：磁盘上的外部改动逻辑不变。
  await pressShortcut(page, 's');
  await page.getByTestId('conflict-panel').waitFor({ timeout: 15_000 });
  assert.equal(await page.locator('[data-unit="row:items:1"]').count(), 1);
  await page.getByTestId('conflict-dismiss').click();
  await page.getByTestId('conflict-panel').waitFor({ state: 'detached', timeout: 10_000 });
  await waitForGridFocus(page, '冲突面板暂不处理后焦点应回网格');
  assert.equal(await page.evaluate(() => window.sheetdownProbe.cell('B2')), 'local-1');
  assert.match(await fixture.dataText(), /disk-1/u, '冲突面板没有写盘');
  assert.deepEqual(pageErrors, []);
});

test('后台标签被外部改 → 不加载、标签带标记；切过去有横幅、点重新加载才加载', async (t) => {
  const a = await createExternalWatchFixtureWorkbook({ name: 'book-a' });
  const b = await createExternalWatchFixtureWorkbook({ name: 'book-b' });
  t.after(async () => {
    await a.cleanup();
    await b.cleanup();
  });
  const { app, page, pageErrors } = await launchApp(t);

  await openFirst(app, page, a.dir);
  await openAnother(app, page, b.dir);
  await page.waitForFunction(() => window.sheetdownProbe?.sheet() === 'items', null, {
    timeout: 15_000,
  });

  const next = (await a.dataText()).replace('slime-1', 'disk-a');
  await a.writeDataText(next);

  await page.getByTestId('tab-external-book-a').waitFor({ timeout: 15_000 });
  assert.equal(
    await page.getByTestId('external-banner').count(),
    0,
    '后台改动不该影响当前活动标签',
  );
  assert.equal(await page.getByTestId('tab-external-book-b').count(), 0);

  const tabs = await page.evaluate(() => window.sheetdown.getTabs());
  const tabA = tabs.tabs.find((tab) => tab.dir === a.dir);
  assert.ok(tabA !== undefined, '应该有 book-a 这个标签');
  assert.equal(tabA.externalChange, true);
  assert.equal(tabA.dirty, false);
  const snapA = await page.evaluate((id) => window.sheetdown.getSnapshot(id), tabA.id);
  assert.equal(snapA.externalChange, true);
  assert.equal(snapA.sheets.find((sheet) => sheet.dir === 'items').data[1][1].value, 'slime-1');

  // 切到 A：横幅出现，但旧值仍在（后台时的不自动加载在切过去后也不偷偷加载）
  await page.getByTestId('tab-book-a').click();
  await waitForWorkbookTitle(page, 'book-a', 15_000);
  await page.getByTestId('external-banner').waitFor({ timeout: 15_000 });
  await waitCell(page, 'B2', 'slime-1');

  await page.getByTestId('external-reload').click();
  await waitCell(page, 'B2', 'disk-a');
  await page.getByTestId('external-banner').waitFor({ state: 'detached', timeout: 15_000 });
  assert.equal(await page.getByTestId('tab-external-book-a').count(), 0);
  assert.equal(await page.evaluate(() => window.sheetdownProbe.transactions()), 0);
  assert.deepEqual(pageErrors, []);
});

test('「查看差异」看到变更行与上下文，左右并排；关闭后不产生事务', async (t) => {
  const fixture = await createExternalWatchFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launchApp(t);

  await openFirst(app, page, fixture.dir);
  await openItems(page);
  await typeInto(page, 'B2', 'local-1');
  await page.getByTestId('dirty-badge').waitFor({ timeout: 15_000 });

  // 外部改第 6 个物理行（第 5 行数据，slime-5）。
  const next = (await fixture.dataText()).replace('slime-5', 'slime-5-EXT');
  await fixture.writeDataText(next);
  await page.getByTestId('external-banner').waitFor({ timeout: 15_000 });

  const beforeTransactions = await page.evaluate(() => window.sheetdownProbe.transactions());
  const beforeSnapshot = await page.evaluate(() =>
    window.sheetdown.getSnapshot(window.sheetdownActiveTabId),
  );

  await page.getByTestId('external-view-diff').click();
  await page.getByTestId('external-diff-panel').waitFor({ timeout: 15_000 });
  assert.match(await page.getByTestId('external-diff-summary').innerText(), /共 1 处/u);

  const lines = page.getByTestId('external-diff-line');
  assert.equal(await lines.count(), 7, '1 行变更 + 上下各 3 行上下文');
  const rowNumbers = await lines.evaluateAll((elements) =>
    elements.map((element) => Number(element.getAttribute('data-row'))),
  );
  assert.deepEqual(rowNumbers, [2, 3, 4, 5, 6, 7, 8]);

  const changed = page.locator('[data-testid="external-diff-line"][data-changed="true"]');
  assert.equal(await changed.count(), 1);
  const oursText = await changed.locator('[data-side="ours"]').innerText();
  const theirsText = await changed.locator('[data-side="theirs"]').innerText();
  assert.match(oursText, /slime-5/u);
  assert.match(theirsText, /slime-5-EXT/u);
  assert.doesNotMatch(oursText, /slime-5-EXT/u, '左侧是当前内存快照');
  assert.equal(await changed.locator('[data-side="ours"]').getAttribute('data-present'), 'true');

  const bodyText = await page.getByTestId('external-diff-body').innerText();
  for (const name of ['slime-2', 'slime-3', 'slime-4', 'slime-6', 'slime-7', 'slime-8']) {
    assert.match(bodyText, new RegExp(name, 'u'), `上下文应包含 ${name}`);
  }
  assert.doesNotMatch(bodyText, /slime-1(?!-)/u, '距变更行超过 3 行的行不出现');
  assert.doesNotMatch(bodyText, /slime-9/u, '距变更行超过 3 行的行不出现');

  await page.getByTestId('external-diff-close').click();
  await page.getByTestId('external-diff-panel').waitFor({ state: 'detached', timeout: 15_000 });
  await waitForGridFocus(page, '外部改动差异关闭后焦点应回网格');
  await typeOpensCellEditor(page, 'x');
  assert.equal(
    await page.evaluate(() => window.sheetdownProbe.transactions()),
    beforeTransactions,
    '打开 / 关闭差异面板不产生事务',
  );
  const afterSnapshot = await page.evaluate(() =>
    window.sheetdown.getSnapshot(window.sheetdownActiveTabId),
  );
  assert.equal(afterSnapshot.revision, beforeSnapshot.revision);
  assert.deepEqual(afterSnapshot.dirty, beforeSnapshot.dirty);
  assert.equal(await page.evaluate(() => window.sheetdownProbe.cell('B2')), 'local-1');
  assert.deepEqual(pageErrors, []);
});

test('自己 Ctrl+S 保存 → 不弹任何“外部改动”提示', async (t) => {
  const fixture = await createExternalWatchFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launchApp(t);

  await openFirst(app, page, fixture.dir);
  await openItems(page);
  await typeInto(page, 'B2', 'saved-local');
  await page.getByTestId('dirty-badge').waitFor({ timeout: 15_000 });

  await pressShortcut(page, 's');
  await waitForStatus(page, '已保存');
  await page.getByTestId('dirty-badge').waitFor({ state: 'detached', timeout: 15_000 });

  // 等过 300ms 防抖窗 + 读盘判定：自己写盘触发的事件不能弹外部改动提示。
  await page.waitForTimeout(1000);
  const status = await page.getByTestId('status').innerText();
  assert.match(status, /已保存/u);
  assert.doesNotMatch(status, /外部改动|磁盘内容也变了|自动重新加载/u);
  assert.equal(await page.getByTestId('external-banner').count(), 0);
  assert.equal(await page.getByTestId('tab-external-external-book').count(), 0);
  const snapshot = await page.evaluate(() =>
    window.sheetdown.getSnapshot(window.sheetdownActiveTabId),
  );
  assert.equal(snapshot.externalChange, false);
  assert.deepEqual(snapshot.dirty, []);
  assert.match(await fixture.dataText(), /saved-local/u);
  assert.deepEqual(pageErrors, []);
});
