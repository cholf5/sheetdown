/**
 * `Ctrl/Cmd+P` 快速打开 e2e（工作区导航第二半）。
 *
 * 四条验收口径：
 * 1. 按快捷键 → 输片段 → 目标 workbook 在结果里 → Enter 开标签且内容对；
 * 2. 已经打开的 workbook 再从浮层打开 → 不重复开标签（按绝对路径去重）；
 * 3. `Esc` → 面板关、不改 dirty、焦点回到网格还能接着打字；
 * 4. 没有工作区时 → 人话提示，不弹空面板、不崩。
 *
 * 每个用例一个临时 userData：设置文件 / 最近列表互不污染。
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { closeApp, launchApp } from './app.mjs';
import { createRootWorkbookWorkspaceFixture, createWorkspaceFixture } from './fixture.mjs';
import { waitForGridFocus } from './focus.mjs';
import { pressShortcut } from './shortcuts.mjs';
import { waitForStatus, waitForWorkbookTitle } from './wait.mjs';

async function newUserData() {
  return mkdtemp(path.join(tmpdir(), 'sheetdown-quick-open-userdata-'));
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

async function openQuickOpen(page) {
  await pressShortcut(page, 'p');
  await page.getByTestId('quick-open').waitFor({ timeout: 15_000 });
  await page.getByTestId('quick-open-input').waitFor({ state: 'visible' });
}

async function search(page, text) {
  await page.getByTestId('quick-open-input').fill(text);
  await page.getByTestId('quick-open-item-0').waitFor({ timeout: 20_000 });
}

/** 选中一个格子并真的键入一段文字（与 edit-save 的同名辅助同口径）。 */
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

test('Ctrl+P → 输片段 → Enter 打开目标 workbook，标签内容正确', async (t) => {
  const fixture = await createWorkspaceFixture();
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

  await openQuickOpen(page);
  await search(page, 'beta');

  const beta = path.join(fixture.workspace, 'nested', 'beta');
  const first = page.getByTestId('quick-open-item-0');
  assert.equal(await first.getAttribute('data-quick-open-path'), beta);
  // 匹配字符要标亮（`beta` 落在基名上）。
  assert.ok((await first.locator('mark').count()) >= 4, '基名命中的字符应该被 mark 标出来');

  await page.keyboard.press('Enter');
  await page.getByTestId('tab-beta').waitFor({ timeout: 30_000 });
  await waitForWorkbookTitle(page, 'beta', 30_000);
  await page.getByTestId('sheet-beta-data').waitFor({ timeout: 15_000 });
  assert.equal(await page.getByTestId('quick-open').count(), 0, '打开之后浮层应该关掉');

  assert.deepEqual(pageErrors, []);
});

test('已经打开的 workbook 再从浮层打开：不重复开标签，激活原来那个', async (t) => {
  const fixture = await createWorkspaceFixture();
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
  await page.getByTestId('workspace-toggle-nested').click();
  await page.getByTestId('workspace-node-nested/beta').waitFor({ timeout: 15_000 });
  await page.getByTestId('workspace-open-nested/beta').click();
  await page.getByTestId('tab-beta').waitFor({ timeout: 30_000 });
  await waitForWorkbookTitle(page, 'beta', 30_000);
  const firstTabId = await page.evaluate(() => window.sheetdownActiveTabId);

  await openQuickOpen(page);
  await search(page, 'beta');
  await page.keyboard.press('Enter');
  await page.getByTestId('quick-open').waitFor({ state: 'detached', timeout: 15_000 });
  await waitForGridFocus(page, '快速打开选中已开 workbook 后焦点应回网格');

  assert.equal(await page.locator('[data-tab-dir]').count(), 1, '同一个目录只能有一个标签');
  assert.equal(
    await page.evaluate(() => window.sheetdownActiveTabId),
    firstTabId,
    '应该激活已经打开的那个标签',
  );
  await waitForWorkbookTitle(page, 'beta', 15_000);

  assert.deepEqual(pageErrors, []);
});

test('Esc 关面板：不改 dirty，焦点回到网格还能继续打字', async (t) => {
  const fixture = await createWorkspaceFixture();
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

  await openQuickOpen(page);
  await search(page, 'alpha');
  await page.keyboard.press('Enter');
  await page.getByTestId('tab-alpha').waitFor({ timeout: 30_000 });
  await page.getByTestId('sheet-alpha-data').waitFor({ timeout: 15_000 });

  // 先制造一处未保存改动，Esc 之后它必须原样还在。
  await typeInto(page, 'A2', 'changed');
  await page.getByTestId('dirty-badge').waitFor({ timeout: 15_000 });
  assert.equal(await page.getByTestId('dirty-badge').innerText(), '未保存 1 处');

  await openQuickOpen(page);
  await page.keyboard.press('Escape');
  await page.getByTestId('quick-open').waitFor({ state: 'detached', timeout: 15_000 });
  assert.equal(
    await page.getByTestId('dirty-badge').innerText(),
    '未保存 1 处',
    '关浮层不该动 dirty',
  );

  // 焦点回到网格：再敲一个字符应该打开格内编辑器（而不是被浮层吞掉）。
  await page.waitForFunction(
    () => document.activeElement?.closest('[data-testid="grid"]') !== null,
    null,
    { timeout: 10_000 },
  );
  await waitForGridFocus(page, '快速打开 Esc 关闭后焦点应回网格');
  await page.keyboard.type('x');
  await page.waitForFunction(() => window.sheetdownProbe.cellEditing() === true, null, {
    timeout: 10_000,
  });
  await page.keyboard.press('Escape');

  assert.deepEqual(pageErrors, []);
});

test('根目录本身是 workbook：Ctrl+P 能搜到它（显示根目录名不空白）并打开标签', async (t) => {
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

  await openQuickOpen(page);
  await search(page, 'showcase');

  const first = page.getByTestId('quick-open-item-0');
  assert.equal(await first.getAttribute('data-quick-open-path'), fixture.workspace);
  assert.equal((await first.innerText()).trim(), 'showcase', '根 workbook 的展示路径不能是空白');
  assert.ok((await first.locator('mark').count()) >= 4, '基名命中的字符应该被 mark 标出来');

  await page.keyboard.press('Enter');
  await page.getByTestId('tab-showcase').waitFor({ timeout: 30_000 });
  await waitForWorkbookTitle(page, 'showcase', 30_000);
  await page.getByTestId('sheet-items').waitFor({ timeout: 15_000 });
  assert.equal(await page.getByTestId('quick-open').count(), 0, '打开之后浮层应该关掉');

  assert.deepEqual(pageErrors, []);
});

test('没有工作区：Ctrl+P 只给一句提示，不弹空面板、不崩', async (t) => {
  const userData = await newUserData();
  const { app, page, pageErrors } = await launchApp(t, {
    env: { SHEETDOWN_USER_DATA_DIR: userData, SHEETDOWN_LOCALE: 'zh-CN' },
  });
  t.after(async () => {
    await closeApp(app).catch(() => undefined);
    await rm(userData, { recursive: true, force: true });
  });

  await pressShortcut(page, 'p');
  await waitForStatus(page, '工作区', 15_000);
  assert.equal(await page.getByTestId('quick-open').count(), 0, '没有工作区时不该弹面板');
  assert.deepEqual(pageErrors, []);
});
