/**
 * 公共回归：浮层关掉后的焦点落点。
 *
 * 口径见 `docs/design/focus.md`：
 * - 网格浮层（快捷键、设置、定位、快速打开、内容搜索、审阅、冲突、筛选…）关闭后，
 *   `document.activeElement` 必须回到真正的网格键盘目标（带 data-u-unit-id 的表画布或
 *   `data-u-comp="editor"`），不能是 body、对话框内部、或 Univer 那个 0×0 隐藏文档画布；
 * - 没有网格时（欢迎页），`body` 是明确允许的落点；
 * - 回到网格后直接敲字符应能打开格内编辑器（不是只回到了一个不能输入的容器）。
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { closeApp, launchApp } from './app.mjs';
import { createWorkspaceFixture } from './fixture.mjs';
import { focusState, typeOpensCellEditor, waitForFocus, waitForGridFocus } from './focus.mjs';
import { pressShortcut } from './shortcuts.mjs';

async function openWorkspaceThroughMenu(app, page, target) {
  await app.evaluate(({ dialog }, fixed) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [fixed] });
  }, target);
  await app.evaluate(({ Menu }) => {
    Menu.getApplicationMenu()?.getMenuItemById('workspace-open')?.click();
  });
  await page.getByTestId('workspace-path').waitFor({ timeout: 30_000 });
}

async function openAlphaFromTree(app, page, workspaceDir) {
  await openWorkspaceThroughMenu(app, page, workspaceDir);
  await page.getByTestId('workspace-node-alpha').waitFor({ timeout: 15_000 });
  await page.getByTestId('workspace-open-alpha').click();
  await page.getByTestId('tab-alpha').waitFor({ timeout: 30_000 });
  await page.getByTestId('sheet-alpha-data').waitFor({ timeout: 15_000 });
  await page.waitForFunction(() => window.sheetdownProbe?.sheet() === 'alpha-data', null, {
    timeout: 30_000,
  });
  await page.waitForFunction(() => window.sheetdownProbe?.rendered() === true, null, {
    timeout: 30_000,
  });
}

test('公共回归：网格浮层关闭后焦点回到网格（或明确允许的元素）', async (t) => {
  const fixture = await createWorkspaceFixture();
  const userData = await mkdtemp(path.join(tmpdir(), 'sheetdown-overlay-focus-'));
  const launched = await launchApp(t, {
    env: { SHEETDOWN_USER_DATA_DIR: userData, SHEETDOWN_LOCALE: 'zh-CN' },
  });
  const { app, page, pageErrors } = launched;
  t.after(async () => {
    await closeApp(app).catch(() => undefined);
    await fixture.cleanup();
    await rm(userData, { recursive: true, force: true });
  });

  await openAlphaFromTree(app, page, fixture.workspace);

  // 快捷键一览：F1 → Esc。
  await page.keyboard.press('F1');
  await page.getByTestId('shortcuts-dialog').waitFor({ timeout: 15_000 });
  await page.keyboard.press('Escape');
  await page.getByTestId('shortcuts-dialog').waitFor({ state: 'detached', timeout: 10_000 });
  await waitForGridFocus(page, '快捷键一览 Esc 关闭后焦点应回网格');
  await typeOpensCellEditor(page, 'x');

  // 设置页：Esc 与关闭按钮；以及设置页 → 快捷键一览的跳转。
  await pressShortcut(page, ',');
  await page.getByTestId('settings-dialog').waitFor({ timeout: 15_000 });
  await page.keyboard.press('Escape');
  await page.getByTestId('settings-dialog').waitFor({ state: 'detached', timeout: 10_000 });
  await waitForGridFocus(page, '设置页 Esc 关闭后焦点应回网格');

  await pressShortcut(page, ',');
  await page.getByTestId('settings-dialog').waitFor({ timeout: 15_000 });
  await page.getByTestId('settings-close').click();
  await page.getByTestId('settings-dialog').waitFor({ state: 'detached', timeout: 10_000 });
  await waitForGridFocus(page, '设置页关闭按钮后焦点应回网格');

  await pressShortcut(page, ',');
  await page.getByTestId('settings-dialog').waitFor({ timeout: 15_000 });
  await page.getByTestId('settings-shortcuts').click();
  await page.getByTestId('shortcuts-dialog').waitFor({ timeout: 15_000 });
  await page.keyboard.press('Escape');
  await page.getByTestId('shortcuts-dialog').waitFor({ state: 'detached', timeout: 10_000 });
  await waitForGridFocus(page, '设置页跳到快捷键一览再 Esc 后焦点应回网格');

  // 定位：Ctrl+G → Esc。
  await pressShortcut(page, 'g');
  await page.getByTestId('go-to').waitFor({ timeout: 15_000 });
  await page.keyboard.press('Escape');
  await page.getByTestId('go-to').waitFor({ state: 'detached', timeout: 10_000 });
  await waitForGridFocus(page, '定位 Esc 关闭后焦点应回网格');

  // 快速打开：Ctrl+P → Esc。
  await pressShortcut(page, 'p');
  await page.getByTestId('quick-open').waitFor({ timeout: 15_000 });
  await page.keyboard.press('Escape');
  await page.getByTestId('quick-open').waitFor({ state: 'detached', timeout: 10_000 });
  await waitForGridFocus(page, '快速打开 Esc 关闭后焦点应回网格');

  // 内容搜索：Ctrl+Shift+F → Esc。
  await pressShortcut(page, 'Shift+F');
  await page.getByTestId('workspace-search').waitFor({ timeout: 15_000 });
  await page.keyboard.press('Escape');
  await page.getByTestId('workspace-search').waitFor({ state: 'detached', timeout: 10_000 });
  await waitForGridFocus(page, '内容搜索 Esc 关闭后焦点应回网格');

  // 审阅：Ctrl+Shift+S → Esc；再打开用关闭按钮。
  await pressShortcut(page, 'Shift+s');
  await page.getByTestId('review-panel').waitFor({ timeout: 15_000 });
  await page.keyboard.press('Escape');
  await page.getByTestId('review-panel').waitFor({ state: 'detached', timeout: 10_000 });
  await waitForGridFocus(page, '审阅 Esc 关闭后焦点应回网格');

  await pressShortcut(page, 'Shift+s');
  await page.getByTestId('review-panel').waitFor({ timeout: 15_000 });
  await page.getByTestId('review-close').click();
  await page.getByTestId('review-panel').waitFor({ state: 'detached', timeout: 10_000 });
  await waitForGridFocus(page, '审阅关闭按钮后焦点应回网格');

  // 筛选面板：工具栏打开 → Esc；再打开 → 取消。
  await page.getByTestId('filter-open').click();
  await page.getByTestId('filter-panel').waitFor({ timeout: 15_000 });
  await page.keyboard.press('Escape');
  await page.getByTestId('filter-panel').waitFor({ state: 'detached', timeout: 10_000 });
  await waitForGridFocus(page, '筛选面板 Esc 关闭后焦点应回网格');

  await page.getByTestId('filter-open').click();
  await page.getByTestId('filter-panel').waitFor({ timeout: 15_000 });
  await page.getByTestId('filter-cancel').click();
  await page.getByTestId('filter-panel').waitFor({ state: 'detached', timeout: 10_000 });
  await waitForGridFocus(page, '筛选面板取消后焦点应回网格');

  // 冲突面板：本地改一格 + 外部改同一行 → 保存撞冲突 → Esc 关闭 → 再开 → 暂不处理。
  await page.evaluate(() => window.sheetdownProbe.select('B2'));
  await waitForGridFocus(page, '选中 B2 后焦点应在网格');
  await page.keyboard.type('local');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.sheetdownProbe?.cell('B2') === 'local', null, {
    timeout: 15_000,
  });
  await page.getByTestId('dirty-badge').waitFor({ timeout: 15_000 });

  const dataFile = path.join(fixture.workspace, 'alpha', 'alpha-data', 'data.tsv');
  await writeFile(dataFile, 'kind\tvalue\nfixture\tdisk-EXT\n', 'utf8');

  await pressShortcut(page, 's');
  await page.getByTestId('conflict-panel').waitFor({ timeout: 15_000 });
  await page.keyboard.press('Escape');
  await page.getByTestId('conflict-panel').waitFor({ state: 'detached', timeout: 15_000 });
  await waitForGridFocus(page, '冲突面板 Esc 关闭后焦点应回网格');

  await pressShortcut(page, 's');
  await page.getByTestId('conflict-panel').waitFor({ timeout: 15_000 });
  await page.getByTestId('conflict-dismiss').click();
  await page.getByTestId('conflict-panel').waitFor({ state: 'detached', timeout: 15_000 });
  await waitForGridFocus(page, '冲突面板「暂不处理」后焦点应回网格');
  await typeOpensCellEditor(page, 'y');

  assert.deepEqual(pageErrors, []);
});

test('公共回归：没有网格时（欢迎页）关闭设置允许停在 body', async (t) => {
  const userData = await mkdtemp(path.join(tmpdir(), 'sheetdown-overlay-focus-welcome-'));
  const { app, page, pageErrors } = await launchApp(t, {
    env: { SHEETDOWN_USER_DATA_DIR: userData, SHEETDOWN_LOCALE: 'zh-CN' },
  });
  t.after(async () => {
    await closeApp(app).catch(() => undefined);
    await rm(userData, { recursive: true, force: true });
  });

  await pressShortcut(page, ',');
  await page.getByTestId('settings-dialog').waitFor({ timeout: 15_000 });
  await page.keyboard.press('Escape');
  await page.getByTestId('settings-dialog').waitFor({ state: 'detached', timeout: 10_000 });
  const state = await waitForFocus(
    page,
    ['body'],
    '欢迎页没有网格，关闭设置后焦点应停在明确允许的 body',
  );
  assert.equal(state.inGrid, false);
  assert.equal(state.modalOpen, false);

  await page.keyboard.press('F1');
  await page.getByTestId('shortcuts-dialog').waitFor({ timeout: 15_000 });
  await page.keyboard.press('Escape');
  await page.getByTestId('shortcuts-dialog').waitFor({ state: 'detached', timeout: 10_000 });
  await waitForFocus(page, ['body'], '欢迎页关闭快捷键一览后焦点应停在明确允许的 body');
  assert.equal((await focusState(page)).inDialog, false);

  assert.deepEqual(pageErrors, []);
});
