/**
 * `Ctrl/Cmd+Shift+F` 跨 workbook 内容搜索 e2e。
 *
 * 四条验收口径：
 * 1. 两个 workbook 都含某词 → 搜出两条以上、点击能跳到正确的 workbook / sheet / 格子；
 * 2. 区分大小写开关影响命中数；
 * 3. 超过 500 条 → 截断文案出现，面板不卡死、还能关掉；
 * 4. 没有工作区 / 空工作区 / 无命中 → 都是人话提示，不崩。
 *
 * 每个用例一个临时 userData：设置文件 / 最近列表互不污染。
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { closeApp, launchApp } from './app.mjs';
import {
  createRootWorkbookWorkspaceFixture,
  createWorkspaceSearchBulkFixture,
  createWorkspaceSearchFixture,
} from './fixture.mjs';
import { waitForFocus, waitForGridFocus } from './focus.mjs';
import { pressShortcut } from './shortcuts.mjs';
import { waitForSelection, waitForStatus, waitForWorkbookTitle } from './wait.mjs';

async function newUserData() {
  return mkdtemp(path.join(tmpdir(), 'sheetdown-search-userdata-'));
}

async function openWorkspaceThroughMenu(app, page, target) {
  await app.evaluate(({ dialog }, fixed) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [fixed] });
  }, target);
  await app.evaluate(({ Menu }) => {
    Menu.getApplicationMenu()?.getMenuItemById('workspace-open')?.click();
  });
  await page.getByTestId('workspace-path').waitFor({ timeout: 30_000 });
}

async function openSearch(page) {
  await pressShortcut(page, 'Shift+F');
  await page.getByTestId('workspace-search').waitFor({ timeout: 15_000 });
  await page.getByTestId('workspace-search-input').waitFor({ state: 'visible' });
}

async function typeQuery(page, text) {
  await page.getByTestId('workspace-search-input').fill(text);
}

async function waitForHitCount(page, count, timeout = 20_000) {
  await page.waitForFunction(
    (expected) =>
      document.querySelectorAll('[data-testid^="workspace-search-hit-"]').length === expected,
    count,
    { timeout },
  );
}

async function waitForCountText(page, text, timeout = 20_000) {
  await page.waitForFunction(
    (expected) =>
      document
        .querySelector('[data-testid="workspace-search-count"]')
        ?.textContent?.includes(expected) === true,
    text,
    { timeout },
  );
}

test('搜索命中两个 workbook，点击跳到正确的 sheet / 格子', async (t) => {
  const fixture = await createWorkspaceSearchFixture();
  const userData = await newUserData();
  const { app, page, pageErrors } = await launchApp(t, {
    env: { SHEETDOWN_USER_DATA_DIR: userData, SHEETDOWN_LOCALE: 'zh-CN' },
  });
  t.after(async () => {
    await closeApp(app).catch(() => undefined);
    await fixture.cleanup();
    await rm(userData, { recursive: true, force: true });
  });

  await openWorkspaceThroughMenu(app, page, fixture.workspace);
  await page.getByTestId('workspace-node-alpha').waitFor({ timeout: 15_000 });

  await openSearch(page);
  await typeQuery(page, 'needle');
  await waitForHitCount(page, 3);
  await waitForCountText(page, '3');

  const first = page.getByTestId('workspace-search-hit-0');
  assert.equal(await first.getAttribute('data-search-sheet'), 'alpha-data');
  assert.equal(await first.getAttribute('data-search-coordinate'), 'B2');
  assert.equal(await first.getAttribute('data-search-kind'), 'value');
  assert.ok((await first.locator('mark').count()) >= 1, '命中片段里应该有高亮');

  await first.click();
  await page.getByTestId('workspace-search').waitFor({ state: 'detached', timeout: 15_000 });
  await page.getByTestId('tab-alpha').waitFor({ timeout: 30_000 });
  await waitForWorkbookTitle(page, 'alpha', 30_000);
  await page.getByTestId('sheet-alpha-data').waitFor({ timeout: 15_000 });
  await waitForSelection(page, 'B2');
  await waitForGridFocus(page, '内容搜索命中跳转后焦点应回网格');

  // 第二条 workbook 的命中：再开一次面板，点 beta 的 B3。
  await openSearch(page);
  await typeQuery(page, 'needle');
  await waitForHitCount(page, 3);
  const betaHit = page.getByTestId('workspace-search-hit-2');
  assert.equal(await betaHit.getAttribute('data-search-sheet'), 'beta-data');
  assert.equal(await betaHit.getAttribute('data-search-coordinate'), 'B3');

  await betaHit.click();
  await page.getByTestId('workspace-search').waitFor({ state: 'detached', timeout: 15_000 });
  await page.getByTestId('tab-beta').waitFor({ timeout: 30_000 });
  await waitForWorkbookTitle(page, 'beta', 30_000);
  await page.getByTestId('sheet-beta-data').waitFor({ timeout: 15_000 });
  await waitForSelection(page, 'B3');
  await waitForGridFocus(page, '内容搜索跨 workbook 跳转后焦点应回网格');

  // 目标标签已经是活动标签、快照也没变（只有跳转请求变化）：同样要落到命中格。
  // 回归：跳转 effect 必须依赖请求序号，否则 effect 不跑，选区停在旧格。
  assert.equal(await page.evaluate(() => window.sheetdownProbe.select('A1')), true);
  await waitForSelection(page, 'A1');
  await openSearch(page);
  await typeQuery(page, 'needle');
  await waitForHitCount(page, 3);
  const activeTabHit = page.getByTestId('workspace-search-hit-1');
  assert.equal(await activeTabHit.getAttribute('data-search-sheet'), 'beta-data');
  assert.equal(await activeTabHit.getAttribute('data-search-coordinate'), 'B2');
  await activeTabHit.click();
  await page.getByTestId('workspace-search').waitFor({ state: 'detached', timeout: 15_000 });
  await waitForSelection(page, 'B2');
  await waitForGridFocus(page, '当前活动标签内的搜索跳转后焦点应回网格');
  assert.equal(await page.getByTestId('tab-beta').count(), 1, '已经打开的 workbook 不重复开标签');

  assert.deepEqual(pageErrors, []);
});

test('区分大小写开关影响命中数；无命中给人话', async (t) => {
  const fixture = await createWorkspaceSearchFixture();
  const userData = await newUserData();
  const { app, page, pageErrors } = await launchApp(t, {
    env: { SHEETDOWN_USER_DATA_DIR: userData, SHEETDOWN_LOCALE: 'zh-CN' },
  });
  t.after(async () => {
    await closeApp(app).catch(() => undefined);
    await fixture.cleanup();
    await rm(userData, { recursive: true, force: true });
  });

  await openWorkspaceThroughMenu(app, page, fixture.workspace);
  await page.getByTestId('workspace-node-alpha').waitFor({ timeout: 15_000 });
  await openSearch(page);

  await typeQuery(page, 'needle');
  await waitForHitCount(page, 3);
  await waitForCountText(page, '3');

  await page.getByTestId('workspace-search-case').click();
  await waitForHitCount(page, 2);
  await waitForCountText(page, '2');
  for (let index = 0; index < 2; index += 1) {
    assert.equal(
      await page.getByTestId(`workspace-search-hit-${index}`).getAttribute('data-search-sheet'),
      'beta-data',
    );
  }

  await typeQuery(page, 'zzzz');
  await page.getByTestId('workspace-search-none').waitFor({ timeout: 20_000 });

  assert.deepEqual(pageErrors, []);
});

test('超过 500 条：显示截断文案，面板不卡死、能关掉', async (t) => {
  const fixture = await createWorkspaceSearchBulkFixture();
  const userData = await newUserData();
  const { app, page, pageErrors } = await launchApp(t, {
    env: { SHEETDOWN_USER_DATA_DIR: userData, SHEETDOWN_LOCALE: 'zh-CN' },
  });
  t.after(async () => {
    await closeApp(app).catch(() => undefined);
    await fixture.cleanup();
    await rm(userData, { recursive: true, force: true });
  });

  await openWorkspaceThroughMenu(app, page, fixture.workspace);
  await page.getByTestId('workspace-node-bulk').waitFor({ timeout: 15_000 });
  await openSearch(page);

  await typeQuery(page, 'bulk');
  await waitForHitCount(page, 500, 30_000);
  await page.getByTestId('workspace-search-truncated').waitFor({ timeout: 20_000 });
  const notice = await page.getByTestId('workspace-search-truncated').innerText();
  assert.ok(notice.includes('500'), `截断文案应写明 500：${notice}`);
  assert.ok(notice.includes('细化'), `截断文案应请用户细化关键字：${notice}`);
  assert.equal(await page.getByTestId('workspace-search-hit-500').count(), 0);

  // 不卡死：Esc 能关掉面板，应用还活着。
  await page.keyboard.press('Escape');
  await page.getByTestId('workspace-search').waitFor({ state: 'detached', timeout: 15_000 });
  await page.getByTestId('workspace-path').waitFor({ timeout: 10_000 });
  await waitForFocus(page, ['body'], '没有打开 workbook 时关闭内容搜索，允许停在明确允许的 body');

  assert.deepEqual(pageErrors, []);
});

test('根目录本身是 workbook：搜索能命中、路径展示可读、点击跳转正确', async (t) => {
  const fixture = await createRootWorkbookWorkspaceFixture();
  const userData = await newUserData();
  const { app, page, pageErrors } = await launchApp(t, {
    env: { SHEETDOWN_USER_DATA_DIR: userData, SHEETDOWN_LOCALE: 'zh-CN' },
  });
  t.after(async () => {
    await closeApp(app).catch(() => undefined);
    await fixture.cleanup();
    await rm(userData, { recursive: true, force: true });
  });

  await openWorkspaceThroughMenu(app, page, fixture.workspace);
  await page.getByTestId('workspace-node-showcase').waitFor({ timeout: 15_000 });
  await openSearch(page);
  await typeQuery(page, 'needle');
  await waitForHitCount(page, 1);
  await waitForCountText(page, '1');

  const hit = page.getByTestId('workspace-search-hit-0');
  assert.equal(await hit.getAttribute('data-search-path'), fixture.workspace);
  assert.equal(await hit.getAttribute('data-search-sheet'), 'items');
  assert.equal(await hit.getAttribute('data-search-coordinate'), 'B2');
  assert.equal(
    (await hit.locator('.workspace-search-path').innerText()).trim(),
    'showcase',
    '根 workbook 的路径展示应该是根目录名，不空白、不带开头的 /',
  );
  assert.equal(await hit.locator('.workspace-search-path').innerText(), 'showcase');
  assert.ok((await hit.locator('mark').count()) >= 1, '命中片段里应该有高亮');

  await hit.click();
  await page.getByTestId('workspace-search').waitFor({ state: 'detached', timeout: 15_000 });
  await page.getByTestId('tab-showcase').waitFor({ timeout: 30_000 });
  await waitForWorkbookTitle(page, 'showcase', 30_000);
  await page.getByTestId('sheet-items').waitFor({ timeout: 15_000 });
  await waitForSelection(page, 'B2');
  await waitForGridFocus(page, '根 workbook 搜索跳转后焦点应回网格');

  assert.deepEqual(pageErrors, []);
});

test('没有工作区 / 空工作区：都是人话提示，不弹空面板、不崩', async (t) => {
  const emptyRoot = await mkdtemp(path.join(tmpdir(), 'sheetdown-search-empty-workspace-'));
  const userData = await newUserData();
  const { app, page, pageErrors } = await launchApp(t, {
    env: { SHEETDOWN_USER_DATA_DIR: userData, SHEETDOWN_LOCALE: 'zh-CN' },
  });
  t.after(async () => {
    await closeApp(app).catch(() => undefined);
    await rm(emptyRoot, { recursive: true, force: true });
    await rm(userData, { recursive: true, force: true });
  });

  // 还没有工作区：快捷键只给状态栏一句人话。
  await pressShortcut(page, 'Shift+F');
  await waitForStatus(page, '工作区', 15_000);
  assert.equal(await page.getByTestId('workspace-search').count(), 0, '没有工作区时不该弹面板');

  // 空工作区：面板能开，搜完给"还没有 workbook"。
  await openWorkspaceThroughMenu(app, page, emptyRoot);
  await page.getByTestId('workspace-path').waitFor({ timeout: 15_000 });
  await openSearch(page);
  await typeQuery(page, 'anything');
  await page.getByTestId('workspace-search-empty-workspace').waitFor({ timeout: 20_000 });

  assert.deepEqual(pageErrors, []);
});
