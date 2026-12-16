/**
 * 拖放打开 e2e。
 *
 * Playwright 造不出带本地路径的 File，没法走真实 drop 事件拿路径；所以分类与去重通过
 * `window.sheetdown.openDroppedPaths`（只在 `SHEETDOWN_E2E=1` 时暴露，见 e2e-mode.test.mjs）
 * 调用——它和渲染层 drop 处理器走主进程同一个 `openDroppedPathsIn`，不是旁路。
 * 覆盖层另外用 page.evaluate 派发 dragover / dragleave / drop 验证出现与收起。
 *
 * 五条用例：
 * 1. 拖 workbook 目录开标签；重复拖与直接拖 index.sd 都命中同一个标签（不重开），并记入最近列表；
 * 2. 普通文件被点名拒绝；无 index.sd 的目录按"在工作区内 / 外"分别提示；都不开标签；
 * 3. 不存在的路径明确提示、不崩，之后还能正常打开；
 * 4. 多路径只处理第一个可打开项，其余忽略并在提示里说清；
 * 5. 覆盖层：dragover 出现（"松开打开"、pointer-events: none）、dragleave / drop 收起。
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { closeApp, launchApp } from './app.mjs';
import { createWorkspaceFixture } from './fixture.mjs';
import { waitForStatus, waitForWorkbookTitle } from './wait.mjs';

async function newUserData() {
  return mkdtemp(path.join(tmpdir(), 'sheetdown-drop-e2e-userdata-'));
}

async function cleanupApp(t, app, userData, fixture) {
  t.after(async () => {
    await closeApp(app).catch(() => undefined);
    await fixture.cleanup();
    await rm(userData, { recursive: true, force: true });
  });
}

async function stubOpenDialog(app, target) {
  await app.evaluate(({ dialog }, fixed) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [fixed] });
  }, target);
}

async function openWorkspaceThroughMenu(app, page, target) {
  await stubOpenDialog(app, target);
  await app.evaluate(({ Menu }) => {
    Menu.getApplicationMenu()?.getMenuItemById('workspace-open')?.click();
  });
  await page.getByTestId('workspace-path').waitFor({ timeout: 30_000 });
}

/** 调 e2e 专用的拖放钩子（与渲染层 drop 处理器共用主进程同一个函数）。 */
function dropPaths(page, paths) {
  return page.evaluate((targets) => window.sheetdown.openDroppedPaths(targets), paths);
}

test('拖 workbook 目录能开标签；重复拖与拖 index.sd 都不重开', async (t) => {
  const fixture = await createWorkspaceFixture();
  const userData = await newUserData();
  const { app, page, pageErrors } = await launchApp(t, {
    env: { SHEETDOWN_USER_DATA_DIR: userData, SHEETDOWN_LOCALE: 'zh-CN' },
  });
  await cleanupApp(t, app, userData, fixture);

  const alphaDir = path.join(fixture.workspace, 'alpha');
  const first = await dropPaths(page, [alphaDir]);
  assert.equal(first.status, 'ok', JSON.stringify(first));
  await page.getByTestId('tab-alpha').waitFor({ timeout: 30_000 });
  await waitForWorkbookTitle(page, 'alpha', 30_000);
  await page.getByTestId('sheet-alpha-data').waitFor({ timeout: 15_000 });
  assert.equal(await page.locator('[data-tab-dir]').count(), 1);
  await waitForStatus(page, '已打开 alpha');

  // 与「打开」同一条路径：已记入最近列表。
  const recent = await page.evaluate(() => window.sheetdown.listRecent());
  assert.equal(
    recent.some((item) => path.resolve(item.path) === path.resolve(alphaDir) && item.exists),
    true,
    '拖放打开应该和菜单打开一样记入最近列表',
  );

  // 重复拖同一目录：同一个 tabId，标签数不变（按绝对路径去重）。
  const second = await dropPaths(page, [alphaDir]);
  assert.equal(second.status, 'ok');
  assert.equal(second.tabId, first.tabId);
  assert.equal(await page.locator('[data-tab-dir]').count(), 1);
  assert.equal((await page.evaluate(() => window.sheetdown.getTabs())).tabs.length, 1);

  // 直接拖 index.sd：打开它所在的 workbook，仍是同一个标签。
  const third = await dropPaths(page, [path.join(alphaDir, 'index.sd')]);
  assert.equal(third.status, 'ok');
  assert.equal(third.tabId, first.tabId);
  assert.equal(await page.locator('[data-tab-dir]').count(), 1);

  assert.deepEqual(pageErrors, []);
});

test('拖普通文件被点名拒绝；没有 index.sd 的目录按是否在工作区里分别提示', async (t) => {
  const fixture = await createWorkspaceFixture();
  const userData = await newUserData();
  const { app, page, pageErrors } = await launchApp(t, {
    env: { SHEETDOWN_USER_DATA_DIR: userData, SHEETDOWN_LOCALE: 'zh-CN' },
  });
  await cleanupApp(t, app, userData, fixture);
  await openWorkspaceThroughMenu(app, page, fixture.workspace);
  await page.getByTestId('workspace-node-plain').waitFor({ timeout: 15_000 });

  const notesFile = path.join(fixture.workspace, 'notes.txt');
  const fileOutcome = await dropPaths(page, [notesFile]);
  assert.equal(fileOutcome.status, 'rejected');
  assert.equal(fileOutcome.reason, 'file');
  assert.match(fileOutcome.message, /notes\.txt/u, '普通文件要点名');
  assert.match(fileOutcome.message, /不能打开文件/u);
  await waitForStatus(page, 'notes.txt');
  assert.equal(await page.locator('[data-tab-dir]').count(), 0, '被拒时不能开标签');

  // 工作区里的普通目录：只是树上的目录。
  const plainDir = path.join(fixture.workspace, 'plain');
  const plainOutcome = await dropPaths(page, [plainDir]);
  assert.equal(plainOutcome.status, 'rejected');
  assert.equal(plainOutcome.reason, 'workspace-dir');
  assert.match(plainOutcome.message, /这是一个目录，不是 workbook/u);
  await waitForStatus(page, '这是一个目录，不是 workbook');
  assert.equal(await page.locator('[data-tab-dir]').count(), 0);

  // 工作区外没有 index.sd 的目录：说这个目录里没有 workbook。
  const outsideEmpty = path.join(fixture.root, 'outside-empty');
  await mkdir(outsideEmpty, { recursive: true });
  const outsideOutcome = await dropPaths(page, [outsideEmpty]);
  assert.equal(outsideOutcome.status, 'rejected');
  assert.equal(outsideOutcome.reason, 'no-workbook');
  assert.match(outsideOutcome.message, /这个目录里没有 workbook/u);
  await waitForStatus(page, '这个目录里没有 workbook');
  assert.equal(await page.locator('[data-tab-dir]').count(), 0);

  assert.deepEqual(pageErrors, []);
});

test('拖不存在的路径不崩溃，之后仍能正常打开', async (t) => {
  const fixture = await createWorkspaceFixture();
  const userData = await newUserData();
  const { app, page, pageErrors } = await launchApp(t, {
    env: { SHEETDOWN_USER_DATA_DIR: userData, SHEETDOWN_LOCALE: 'zh-CN' },
  });
  await cleanupApp(t, app, userData, fixture);

  const missing = path.join(fixture.root, 'does-not-exist');
  const outcome = await dropPaths(page, [missing]);
  assert.equal(outcome.status, 'rejected');
  assert.equal(outcome.reason, 'missing');
  assert.match(outcome.message, /路径不存在/u);
  await waitForStatus(page, '路径不存在');
  assert.equal(await page.locator('[data-tab-dir]').count(), 0);

  // 应用还活着：接着拖一个真 workbook 能打开。
  const opened = await dropPaths(page, [path.join(fixture.workspace, 'alpha')]);
  assert.equal(opened.status, 'ok');
  await page.getByTestId('tab-alpha').waitFor({ timeout: 30_000 });
  await waitForWorkbookTitle(page, 'alpha', 30_000);

  assert.deepEqual(pageErrors, []);
});

test('多路径只处理第一个可打开项，其余忽略并在提示里说清', async (t) => {
  const fixture = await createWorkspaceFixture();
  const userData = await newUserData();
  const { app, page, pageErrors } = await launchApp(t, {
    env: { SHEETDOWN_USER_DATA_DIR: userData, SHEETDOWN_LOCALE: 'zh-CN' },
  });
  await cleanupApp(t, app, userData, fixture);

  const notesFile = path.join(fixture.workspace, 'notes.txt');
  const alphaDir = path.join(fixture.workspace, 'alpha');
  const betaDir = path.join(fixture.workspace, 'nested', 'beta');
  const outcome = await dropPaths(page, [notesFile, alphaDir, betaDir]);
  assert.equal(outcome.status, 'ok', JSON.stringify(outcome));
  assert.match(outcome.message, /已打开 alpha/u);
  assert.match(outcome.message, /其余 2 个路径已忽略/u);
  await page.getByTestId('tab-alpha').waitFor({ timeout: 30_000 });
  await waitForStatus(page, '其余 2 个路径已忽略');
  assert.equal(await page.getByTestId('tab-beta').count(), 0, '后面的路径不处理');
  assert.equal(await page.locator('[data-tab-dir]').count(), 1);

  assert.deepEqual(pageErrors, []);
});

test('拖到窗口上出现“松开打开”覆盖层，dragleave 与 drop 后收起', async (t) => {
  const fixture = await createWorkspaceFixture();
  const userData = await newUserData();
  const { app, page, pageErrors } = await launchApp(t, {
    env: { SHEETDOWN_USER_DATA_DIR: userData, SHEETDOWN_LOCALE: 'zh-CN' },
  });
  await cleanupApp(t, app, userData, fixture);

  const dispatchDrag = (type) =>
    page.evaluate((eventType) => {
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(new File(['x'], 'x.txt', { type: 'text/plain' }));
      window.dispatchEvent(
        new DragEvent(eventType, { bubbles: true, cancelable: true, dataTransfer }),
      );
    }, type);

  const overlay = page.getByTestId('drop-overlay');
  assert.equal(await overlay.count(), 0);

  await dispatchDrag('dragover');
  await overlay.waitFor({ timeout: 5_000 });
  assert.equal(await overlay.innerText(), '松开打开');
  assert.equal(
    await overlay.evaluate((node) => getComputedStyle(node).pointerEvents),
    'none',
    '覆盖层不能挡住下面的操作',
  );

  await dispatchDrag('dragleave');
  await overlay.waitFor({ state: 'detached', timeout: 5_000 });

  // 再悬停一次，这次用 drop 放下：覆盖层收起；合成 File 没有本地路径，主进程提示没有可打开的路径。
  await dispatchDrag('dragover');
  await overlay.waitFor({ timeout: 5_000 });
  await dispatchDrag('drop');
  await overlay.waitFor({ state: 'detached', timeout: 5_000 });
  await waitForStatus(page, '没有可打开的路径');
  assert.equal(await page.locator('[data-tab-dir]').count(), 0);

  assert.deepEqual(pageErrors, []);
});
