/**
 * 工作区目录树 e2e。
 *
 * 五条口径：
 * 1. 打开一个含嵌套目录的工作区 → 树只显示预期节点（.git / node_modules / 点开头 / .trash 不在）；
 * 2. 展开目录 → 点 workbook → 开标签且内容对；同一个再点 → 不重复开；
 * 3. 运行中在磁盘上新建一个 workbook 目录 → 刷新后出现；
 * 4. 选普通文件 / 不存在的路径 → 明确报错，不崩；
 * 5. 重启后自动恢复上次工作区（但不自动打开任何 workbook）。
 *
 * 每个用例一个临时 userData：设置文件 / 最近列表互不污染，也不碰开发机真实目录。
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { closeApp, launchApp } from './app.mjs';
import { createRootWorkbookWorkspaceFixture, createWorkspaceFixture } from './fixture.mjs';
import { waitForWorkbookTitle } from './wait.mjs';

/** 把原生选目录框换成固定返回值。 */
async function stubOpenDialog(app, target) {
  await app.evaluate(({ dialog }, fixed) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [fixed] });
  }, target);
}

/** 从文件菜单「打开工作区…」打开（菜单没有调用方接返回值，结论靠推送 / 树）。 */
async function openWorkspaceThroughMenu(app, page, target) {
  await stubOpenDialog(app, target);
  await app.evaluate(({ Menu }) => {
    Menu.getApplicationMenu()?.getMenuItemById('workspace-open')?.click();
  });
  await page.getByTestId('workspace-path').waitFor({ timeout: 30_000 });
}

async function newUserData() {
  const userData = await mkdtemp(path.join(tmpdir(), 'sheetdown-workspace-userdata-'));
  return userData;
}

async function cleanupApp(t, app, userData, fixture) {
  t.after(async () => {
    await closeApp(app).catch(() => undefined);
    await fixture.cleanup();
    await rm(userData, { recursive: true, force: true });
  });
}

test('打开工作区：树只显示预期节点，跳过项确实不在；右键可复制路径', async (t) => {
  const fixture = await createWorkspaceFixture();
  const userData = await newUserData();
  const { app, page, pageErrors } = await launchApp(t, {
    env: { SHEETDOWN_USER_DATA_DIR: userData, SHEETDOWN_LOCALE: 'zh-CN' },
  });
  await cleanupApp(t, app, userData, fixture);

  await openWorkspaceThroughMenu(app, page, fixture.workspace);

  const workspacePath = await page.getByTestId('workspace-path').innerText();
  assert.equal(path.resolve(workspacePath), path.resolve(fixture.workspace));

  for (const name of ['alpha', 'nested', 'plain']) {
    await page.getByTestId(`workspace-node-${name}`).waitFor({ timeout: 15_000 });
  }
  for (const skipped of ['.git', 'node_modules', '.trash', '.hidden', 'notes.txt']) {
    assert.equal(
      await page.getByTestId(`workspace-node-${skipped}`).count(),
      0,
      `${skipped} 不应出现在树里`,
    );
    assert.equal(
      await page.getByTestId(`workspace-node-${skipped}/fake-book`).count(),
      0,
      `${skipped}/fake-book 不应出现在树里`,
    );
  }
  // 懒加载：没展开 nested 之前，看不到它的子项。
  assert.equal(await page.getByTestId('workspace-node-nested/beta').count(), 0);

  // 打开工作区不会自动打开任何 workbook（仍然停在欢迎面板）。
  assert.equal(await page.locator('[data-tab-dir]').count(), 0);
  assert.equal(await page.getByTestId('welcome').isVisible(), true);

  // 右键菜单：保留原有 刷新 / 全部折叠 / 复制路径；alpha 是 workbook 叶子，只多一个重命名。
  // 剪贴板内容在无交互桌面 / 锁屏下读不回来，所以断言的是主进程的结论（"已复制路径"）。
  const alpha = path.join(fixture.workspace, 'alpha');
  const copiedByIpc = await page.evaluate(
    (target) => window.sheetdown.copyWorkspacePath(target),
    alpha,
  );
  assert.equal(copiedByIpc, true);

  await page.getByTestId('workspace-node-alpha').click({ button: 'right' });
  await page.getByTestId('workspace-context-menu').waitFor();
  assert.equal(
    await page.locator('[data-testid="workspace-context-menu"] .grid-menu-item').count(),
    4,
  );
  for (const action of ['refresh', 'collapse', 'copy', 'rename']) {
    assert.equal(
      await page.getByTestId(`workspace-menu-${action}`).count(),
      1,
      `菜单里应该有 workspace-menu-${action}`,
    );
  }
  assert.equal(await page.getByTestId('workspace-menu-new-folder').count(), 0);
  assert.equal(await page.getByTestId('workspace-menu-new-workbook').count(), 0);
  await page.getByTestId('workspace-menu-copy').click();
  await page.waitForFunction(
    () =>
      document
        .querySelector('[data-testid="workspace-feedback"]')
        ?.textContent?.includes('已复制路径') === true,
    null,
    { timeout: 15_000 },
  );

  assert.deepEqual(pageErrors, []);
});

test('展开 → 点 workbook 开标签；同一个再点不重复开', async (t) => {
  const fixture = await createWorkspaceFixture();
  const userData = await newUserData();
  const { app, page, pageErrors } = await launchApp(t, {
    env: { SHEETDOWN_USER_DATA_DIR: userData, SHEETDOWN_LOCALE: 'zh-CN' },
  });
  await cleanupApp(t, app, userData, fixture);

  await openWorkspaceThroughMenu(app, page, fixture.workspace);

  await page.getByTestId('workspace-toggle-nested').click();
  await page.getByTestId('workspace-node-nested/beta').waitFor({ timeout: 15_000 });
  await page.getByTestId('workspace-node-nested/deep').waitFor();
  assert.equal(await page.getByTestId('workspace-node-nested/deep/gamma').count(), 0);

  await page.getByTestId('workspace-toggle-nested/deep').click();
  await page.getByTestId('workspace-node-nested/deep/gamma').waitFor({ timeout: 15_000 });

  const beta = path.join(fixture.workspace, 'nested', 'beta');
  await page.getByTestId('workspace-open-nested/beta').click();
  await page.getByTestId('tab-beta').waitFor({ timeout: 30_000 });
  await waitForWorkbookTitle(page, 'beta', 30_000);
  await page.getByTestId('sheet-beta-data').waitFor({ timeout: 15_000 });
  assert.equal(await page.locator('[data-tab-dir]').count(), 1);

  // 同一路径再打开：拿到同一个 tabId，标签数不变（主进程按绝对路径去重）。
  const first = await page.evaluate(
    (target) => window.sheetdown.openWorkspaceWorkbook(target),
    beta,
  );
  const second = await page.evaluate(
    (target) => window.sheetdown.openWorkspaceWorkbook(target),
    beta,
  );
  assert.equal(first.status, 'ok');
  assert.equal(second.status, 'ok');
  assert.equal(second.tabId, first.tabId);
  assert.equal(await page.locator('[data-tab-dir]').count(), 1);

  assert.deepEqual(pageErrors, []);
});

test('磁盘上新建 workbook 目录 → 刷新后出现在树里', async (t) => {
  const fixture = await createWorkspaceFixture();
  const userData = await newUserData();
  const { app, page, pageErrors } = await launchApp(t, {
    env: { SHEETDOWN_USER_DATA_DIR: userData, SHEETDOWN_LOCALE: 'zh-CN' },
  });
  await cleanupApp(t, app, userData, fixture);

  await openWorkspaceThroughMenu(app, page, fixture.workspace);
  await page.getByTestId('workspace-node-alpha').waitFor({ timeout: 15_000 });
  assert.equal(await page.getByTestId('workspace-node-newbook').count(), 0);

  await fixture.createBook('newbook', 'new-data', 'fresh');
  await page.getByTestId('workspace-refresh').click();
  await page.getByTestId('workspace-node-newbook').waitFor({ timeout: 15_000 });

  // 新节点是 workbook：点开能出标签（证明刷新拿到的不是半截形状）。
  await page.getByTestId('workspace-open-newbook').click();
  await page.getByTestId('tab-newbook').waitFor({ timeout: 30_000 });
  await waitForWorkbookTitle(page, 'newbook', 30_000);

  assert.deepEqual(pageErrors, []);
});

test('普通文件 / 不存在的路径：明确报错，不崩', async (t) => {
  const fixture = await createWorkspaceFixture();
  const userData = await newUserData();
  const { app, page, pageErrors } = await launchApp(t, {
    env: { SHEETDOWN_USER_DATA_DIR: userData, SHEETDOWN_LOCALE: 'zh-CN' },
  });
  await cleanupApp(t, app, userData, fixture);

  const file = path.join(fixture.workspace, 'alpha', 'index.sd');
  await page.getByTestId('workspace-empty').waitFor({ timeout: 15_000 });
  await stubOpenDialog(app, file);
  await page.getByTestId('workspace-empty-open').click();
  await page.getByTestId('workspace-pick-error').waitFor({ timeout: 15_000 });
  assert.match(await page.getByTestId('workspace-pick-error').innerText(), /不是目录/u);

  const missing = path.join(fixture.workspace, 'no-such-folder');
  await stubOpenDialog(app, missing);
  await page.getByTestId('workspace-empty-open').click();
  await page.waitForFunction(
    () =>
      document
        .querySelector('[data-testid="workspace-pick-error"]')
        ?.textContent?.includes('不存在') === true,
    null,
    { timeout: 15_000 },
  );

  // 失败后还能正常打开好目录（坏的选目录只是一次失败，不该把面板弄死）。
  await openWorkspaceThroughMenu(app, page, fixture.workspace);
  await page.getByTestId('workspace-node-alpha').waitFor({ timeout: 15_000 });

  assert.deepEqual(pageErrors, []);
});

test('根目录本身是 workbook：树只显示根叶子，无 sheet 子目录，右键无新建，点开能开标签', async (t) => {
  const fixture = await createRootWorkbookWorkspaceFixture();
  const userData = await newUserData();
  const { app, page, pageErrors } = await launchApp(t, {
    env: { SHEETDOWN_USER_DATA_DIR: userData, SHEETDOWN_LOCALE: 'zh-CN' },
  });
  await cleanupApp(t, app, userData, fixture);

  await openWorkspaceThroughMenu(app, page, fixture.workspace);

  const rootNode = page.getByTestId('workspace-node-showcase');
  await rootNode.waitFor({ timeout: 15_000 });
  assert.equal(await rootNode.getAttribute('data-workspace-kind'), 'workbook');
  assert.equal(
    await page.getByTestId('workspace-toggle-showcase').count(),
    0,
    '根 workbook 是叶子，不该有展开箭头',
  );
  assert.equal(
    await page.getByTestId('workspace-node-items').count(),
    0,
    'sheet 子目录不该当普通文件夹列出',
  );
  assert.equal(await page.getByTestId('workspace-node-showcase/items').count(), 0);
  assert.equal(await page.getByTestId('workspace-node-empty').count(), 0, '不该显示「（空）」');
  assert.equal((await page.getByTestId('workspace-open-showcase').innerText()).trim(), 'showcase');

  // 根 workbook 叶子右键：只留 刷新 / 全部折叠 / 复制路径。
  await rootNode.click({ button: 'right' });
  await page.getByTestId('workspace-context-menu').waitFor();
  assert.equal(
    await page.locator('[data-testid="workspace-context-menu"] .grid-menu-item').count(),
    3,
  );
  for (const action of ['refresh', 'collapse', 'copy']) {
    assert.equal(await page.getByTestId(`workspace-menu-${action}`).count(), 1);
  }
  for (const action of ['new-folder', 'new-workbook', 'rename']) {
    assert.equal(await page.getByTestId(`workspace-menu-${action}`).count(), 0);
  }
  await page.keyboard.press('Escape');
  await page.getByTestId('workspace-context-menu').waitFor({ state: 'detached' });

  // 树背景右键（根节点）：同样不能提供新建文件夹 / 新建 workbook / 重命名。
  await page.getByTestId('workspace-tree').dispatchEvent('contextmenu', {
    bubbles: true,
    cancelable: true,
    clientX: 60,
    clientY: 180,
  });
  await page.getByTestId('workspace-context-menu').waitFor();
  assert.equal(
    await page.locator('[data-testid="workspace-context-menu"] .grid-menu-item').count(),
    3,
  );
  for (const action of ['new-folder', 'new-workbook', 'rename']) {
    assert.equal(await page.getByTestId(`workspace-menu-${action}`).count(), 0);
  }
  await page.keyboard.press('Escape');
  await page.getByTestId('workspace-context-menu').waitFor({ state: 'detached' });

  // 点根 workbook：走 openWorkspaceWorkbook(root) 开标签。
  await page.getByTestId('workspace-open-showcase').click();
  await page.getByTestId('tab-showcase').waitFor({ timeout: 30_000 });
  await waitForWorkbookTitle(page, 'showcase', 30_000);
  await page.getByTestId('sheet-items').waitFor({ timeout: 15_000 });
  assert.equal(await page.locator('[data-tab-dir]').count(), 1);

  assert.deepEqual(pageErrors, []);
});

test('根 workbook 删掉 index.sd 后刷新：退回普通目录树', async (t) => {
  const fixture = await createRootWorkbookWorkspaceFixture();
  const userData = await newUserData();
  const { app, page, pageErrors } = await launchApp(t, {
    env: { SHEETDOWN_USER_DATA_DIR: userData, SHEETDOWN_LOCALE: 'zh-CN' },
  });
  await cleanupApp(t, app, userData, fixture);

  await openWorkspaceThroughMenu(app, page, fixture.workspace);
  await page.getByTestId('workspace-node-showcase').waitFor({ timeout: 15_000 });

  await rm(path.join(fixture.workspace, 'index.sd'));
  await page.getByTestId('workspace-refresh').click();
  await page.getByTestId('workspace-node-items').waitFor({ timeout: 15_000 });
  assert.equal(
    await page.getByTestId('workspace-node-showcase').count(),
    0,
    '根不再是 workbook 叶子',
  );
  assert.equal(
    await page.getByTestId('workspace-node-items').getAttribute('data-workspace-kind'),
    'folder',
  );
  assert.equal(await page.getByTestId('workspace-toggle-items').count(), 1);

  // 展开 items 能看到里面的文件不进树，因此是「（空）」——反证它现在是普通目录。
  await page.getByTestId('workspace-toggle-items').click();
  await page.getByTestId('workspace-node-empty').waitFor({ timeout: 15_000 });

  assert.deepEqual(pageErrors, []);
});

test('重启后自动恢复上次工作区，但不自动打开 workbook', async (t) => {
  const fixture = await createWorkspaceFixture();
  const userData = await newUserData();
  let current = await launchApp(t, {
    env: { SHEETDOWN_USER_DATA_DIR: userData, SHEETDOWN_LOCALE: 'zh-CN' },
  });
  t.after(async () => {
    await closeApp(current.app).catch(() => undefined);
    await fixture.cleanup();
    await rm(userData, { recursive: true, force: true });
  });

  await openWorkspaceThroughMenu(current.app, current.page, fixture.workspace);
  await current.page.getByTestId('workspace-node-alpha').waitFor({ timeout: 15_000 });
  await closeApp(current.app);

  current = await launchApp(t, {
    env: { SHEETDOWN_USER_DATA_DIR: userData, SHEETDOWN_LOCALE: 'zh-CN' },
  });
  await current.page.getByTestId('workspace-node-alpha').waitFor({ timeout: 30_000 });
  assert.equal(await current.page.getByTestId('workspace-path').count(), 1);
  assert.equal(await current.page.locator('[data-tab-dir]').count(), 0);
  assert.equal(await current.page.getByTestId('welcome').isVisible(), true);
  assert.deepEqual(current.pageErrors, []);
});
