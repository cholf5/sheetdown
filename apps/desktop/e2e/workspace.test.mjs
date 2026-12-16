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
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright';
import { createWorkspaceFixture } from './fixture.mjs';
import { waitForWorkbookTitle } from './wait.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(here, '..');
const require = createRequire(import.meta.url);

async function launch(userDataDir) {
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [desktopDir, ...(process.platform === 'linux' ? ['--no-sandbox'] : [])],
    cwd: desktopDir,
    env: {
      ...process.env,
      SHEETDOWN_USER_DATA_DIR: userDataDir,
      SHEETDOWN_LOCALE: 'zh-CN',
    },
  });
  const page = await app.firstWindow();
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.getByTestId('welcome').waitFor({ timeout: 30_000 });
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
  const { app, page, pageErrors } = await launch(userData);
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

  // 右键最小集：刷新 / 全部折叠 / 复制路径。复制的是被右键的那个节点。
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
    3,
  );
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
  const { app, page, pageErrors } = await launch(userData);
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
  const { app, page, pageErrors } = await launch(userData);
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
  const { app, page, pageErrors } = await launch(userData);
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

test('重启后自动恢复上次工作区，但不自动打开 workbook', async (t) => {
  const fixture = await createWorkspaceFixture();
  const userData = await newUserData();
  let current = await launch(userData);
  t.after(async () => {
    await closeApp(current.app).catch(() => undefined);
    await fixture.cleanup();
    await rm(userData, { recursive: true, force: true });
  });

  await openWorkspaceThroughMenu(current.app, current.page, fixture.workspace);
  await current.page.getByTestId('workspace-node-alpha').waitFor({ timeout: 15_000 });
  await closeApp(current.app);

  current = await launch(userData);
  await current.page.getByTestId('workspace-node-alpha').waitFor({ timeout: 30_000 });
  assert.equal(await current.page.getByTestId('workspace-path').count(), 1);
  assert.equal(await current.page.locator('[data-tab-dir]').count(), 0);
  assert.equal(await current.page.getByTestId('welcome').isVisible(), true);
  assert.deepEqual(current.pageErrors, []);
});
