/**
 * 工作区写操作 e2e：新建文件夹、新建 workbook、重命名普通目录 / workbook。
 *
 * 六条用例全部直读磁盘：
 * 1. 在树里新建文件夹 → 磁盘上出现、树刷新可见；
 * 2. 新建 workbook → 磁盘上只有 index.sd 且内容对、树刷新可见；
 * 3. 新建 folder 名字已存在 → 拒绝、对话框报错、磁盘零变化；
 * 4. 重命名普通目录 → 磁盘目录名变了、树对；
 * 5. 重命名**已打开的干净 workbook** → 标签仍能用、保存写到新路径，最近列表 / 索引同步；
 * 6. 重命名**脏 workbook** → 拒绝且磁盘零变化、标签仍脏。
 */
import assert from 'node:assert/strict';
import { access, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { closeApp, launchApp } from './app.mjs';
import { createWorkspaceFixture } from './fixture.mjs';
import { pressShortcut } from './shortcuts.mjs';
import { waitFor, waitForSnapshot, waitForWorkbookTitle } from './wait.mjs';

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

async function cleanupApp(t, app, userData, fixture) {
  t.after(async () => {
    await closeApp(app).catch(() => undefined);
    await fixture.cleanup();
    await rm(userData, { recursive: true, force: true });
  });
}

async function newUserData() {
  return mkdtemp(path.join(tmpdir(), 'sheetdown-workspace-ops-userdata-'));
}

async function exists(target) {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

/** 整个目录的磁盘快照：相对路径 → 目录标记 / 文件内容的 base64。 */
async function snapshotDir(dir) {
  const out = {};
  const walk = async (current, prefix) => {
    const entries = await readdir(current, { withFileTypes: true });
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    for (const entry of entries) {
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        out[relative] = 'dir';
        await walk(full, relative);
      } else if (entry.isFile()) {
        out[relative] = (await readFile(full)).toString('base64');
      } else {
        out[relative] = 'other';
      }
    }
  };
  await walk(dir, '');
  return out;
}

async function openPrompt(page, nodeTestId, action) {
  await page.getByTestId(nodeTestId).click({ button: 'right' });
  await page.getByTestId('workspace-context-menu').waitFor({ timeout: 10_000 });
  await page.getByTestId(`workspace-menu-${action}`).click();
  await page.getByTestId('workspace-dialog').waitFor({ timeout: 10_000 });
}

async function submitPrompt(page, value) {
  const input = page.getByTestId('workspace-dialog-input');
  await input.fill(value);
  await page.getByTestId('workspace-dialog-confirm').click();
}

async function waitForDialogError(page, pattern) {
  await page.getByTestId('workspace-dialog-error').waitFor({ timeout: 10_000 });
  const text = await page.getByTestId('workspace-dialog-error').innerText();
  assert.match(text, pattern);
}

/** 选中一个格子并真的键入一段文字（走引擎编辑流程，不直接改模型）。 */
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

test('在树里新建文件夹：磁盘上真实出现，树刷新可见', async (t) => {
  const fixture = await createWorkspaceFixture();
  const userData = await newUserData();
  const { app, page, pageErrors } = await launchApp(t, {
    env: { SHEETDOWN_USER_DATA_DIR: userData, SHEETDOWN_LOCALE: 'zh-CN' },
  });
  await cleanupApp(t, app, userData, fixture);

  await openWorkspaceThroughMenu(app, page, fixture.workspace);
  await page.getByTestId('workspace-node-plain').waitFor({ timeout: 15_000 });

  await openPrompt(page, 'workspace-node-plain', 'new-folder');
  await submitPrompt(page, 'fresh');
  await page.getByTestId('workspace-node-plain/fresh').waitFor({ timeout: 15_000 });
  await page.getByTestId('workspace-dialog').waitFor({ state: 'detached', timeout: 10_000 });

  const created = path.join(fixture.workspace, 'plain', 'fresh');
  assert.equal((await stat(created)).isDirectory(), true, '磁盘上应该真的建出目录');
  assert.deepEqual(await readdir(created), [], '新建的文件夹是空的');

  assert.deepEqual(pageErrors, []);
});

test('在树里新建 workbook：复用 writeWorkbook 写 index.sd，树刷新可见', async (t) => {
  const fixture = await createWorkspaceFixture();
  const userData = await newUserData();
  const { app, page, pageErrors } = await launchApp(t, {
    env: { SHEETDOWN_USER_DATA_DIR: userData, SHEETDOWN_LOCALE: 'zh-CN' },
  });
  await cleanupApp(t, app, userData, fixture);

  await openWorkspaceThroughMenu(app, page, fixture.workspace);
  await page.getByTestId('workspace-node-nested').waitFor({ timeout: 15_000 });

  await openPrompt(page, 'workspace-node-nested', 'new-workbook');
  await submitPrompt(page, 'fresh-book');
  await page.getByTestId('workspace-node-nested/fresh-book').waitFor({ timeout: 15_000 });
  await page.getByTestId('workspace-dialog').waitFor({ state: 'detached', timeout: 10_000 });

  const created = path.join(fixture.workspace, 'nested', 'fresh-book');
  assert.deepEqual(await readdir(created), ['index.sd'], '空白 workbook 只有 index.sd');
  assert.equal(
    await readFile(path.join(created, 'index.sd'), 'utf8'),
    'version = 2\n',
    'index.sd 由 writeWorkbook 生成，不是另写一份',
  );
  // 树把它认成 workbook：点开能出标签。
  await page.getByTestId('workspace-open-nested/fresh-book').click();
  await page.getByTestId('tab-fresh-book').waitFor({ timeout: 30_000 });
  await waitForWorkbookTitle(page, 'fresh-book', 30_000);

  assert.deepEqual(pageErrors, []);
});

test('新建 folder 名字已存在：拒绝并说清楚，磁盘零变化', async (t) => {
  const fixture = await createWorkspaceFixture();
  const userData = await newUserData();
  const { app, page, pageErrors } = await launchApp(t, {
    env: { SHEETDOWN_USER_DATA_DIR: userData, SHEETDOWN_LOCALE: 'zh-CN' },
  });
  await cleanupApp(t, app, userData, fixture);

  await openWorkspaceThroughMenu(app, page, fixture.workspace);
  await page.getByTestId('workspace-node-nested').waitFor({ timeout: 15_000 });
  await page.getByTestId('workspace-toggle-nested').click();
  await page.getByTestId('workspace-node-nested/beta').waitFor({ timeout: 15_000 });
  const before = await snapshotDir(fixture.workspace);

  await openPrompt(page, 'workspace-node-nested', 'new-folder');
  await submitPrompt(page, 'beta');
  await waitForDialogError(page, /已存在/u);

  // 对话框还开着（让用户改名字）；磁盘一个字节都没变。
  assert.equal(await page.getByTestId('workspace-dialog').count(), 1);
  assert.deepEqual(await snapshotDir(fixture.workspace), before);
  // 换个非法名字也一样被拒、磁盘不变。
  await submitPrompt(page, 'bad/name');
  await waitForDialogError(page, /不合法/u);
  assert.deepEqual(await snapshotDir(fixture.workspace), before);

  assert.deepEqual(pageErrors, []);
});

test('重命名普通目录：磁盘目录名变了，树对', async (t) => {
  const fixture = await createWorkspaceFixture();
  const userData = await newUserData();
  const { app, page, pageErrors } = await launchApp(t, {
    env: { SHEETDOWN_USER_DATA_DIR: userData, SHEETDOWN_LOCALE: 'zh-CN' },
  });
  await cleanupApp(t, app, userData, fixture);

  await openWorkspaceThroughMenu(app, page, fixture.workspace);
  await page.getByTestId('workspace-node-plain').waitFor({ timeout: 15_000 });

  await openPrompt(page, 'workspace-node-plain', 'rename');
  // 预填原名，直接替换成新名字。
  assert.equal(await page.getByTestId('workspace-dialog-input').inputValue(), 'plain');
  await submitPrompt(page, 'renamed-plain');
  await page.getByTestId('workspace-node-renamed-plain').waitFor({ timeout: 15_000 });
  await page.getByTestId('workspace-dialog').waitFor({ state: 'detached', timeout: 10_000 });

  assert.equal(await page.getByTestId('workspace-node-plain').count(), 0, '旧节点不该还在树里');
  assert.equal(await exists(path.join(fixture.workspace, 'plain')), false, '磁盘旧目录应消失');
  assert.equal(
    (await stat(path.join(fixture.workspace, 'renamed-plain'))).isDirectory(),
    true,
    '磁盘新目录应存在',
  );

  assert.deepEqual(pageErrors, []);
});

test('重命名已打开的干净 workbook：标签路径跟着改、仍能编辑并保存到新路径', async (t) => {
  const fixture = await createWorkspaceFixture();
  const userData = await newUserData();
  const { app, page, pageErrors } = await launchApp(t, {
    env: { SHEETDOWN_USER_DATA_DIR: userData, SHEETDOWN_LOCALE: 'zh-CN' },
  });
  await cleanupApp(t, app, userData, fixture);

  await openWorkspaceThroughMenu(app, page, fixture.workspace);
  await page.getByTestId('workspace-open-alpha').click();
  await page.getByTestId('tab-alpha').waitFor({ timeout: 30_000 });
  await waitForWorkbookTitle(page, 'alpha', 30_000);
  await page.getByTestId('sheet-alpha-data').waitFor({ timeout: 15_000 });
  assert.equal(await page.getByTestId('dirty-badge').count(), 0, '刚打开是干净的');

  await openPrompt(page, 'workspace-node-alpha', 'rename');
  await submitPrompt(page, 'alpha-renamed');

  // 同一个标签还在，只是标题 / 路径换了：旧标题消失、新标题出现。
  await page.getByTestId('tab-alpha-renamed').waitFor({ timeout: 30_000 });
  await waitForWorkbookTitle(page, 'alpha-renamed', 30_000);
  assert.equal(await page.getByTestId('tab-alpha').count(), 0);
  assert.equal(await page.locator('[data-tab-dir]').count(), 1, '不能变成关一个再开一个');
  const newDir = path.join(fixture.workspace, 'alpha-renamed');
  assert.equal(
    path.resolve(await page.locator('[data-tab-dir]').getAttribute('data-tab-dir')),
    newDir,
  );
  assert.equal(await exists(path.join(fixture.workspace, 'alpha')), false, '磁盘旧目录应消失');
  assert.equal(await exists(path.join(newDir, 'index.sd')), true, '磁盘新目录应存在');
  assert.equal(await exists(path.join(fixture.workspace, 'alpha-renamed')), true);

  // 标签仍然能用：改一格并保存，落盘在新路径；旧路径没有复活。
  await typeInto(page, 'A2', 'after-rename');
  await page.getByTestId('dirty-badge').waitFor({ timeout: 15_000 });
  await pressShortcut(page, 's');
  await waitForSnapshot(
    page,
    (snapshot) => Array.isArray(snapshot?.dirty) && snapshot.dirty.length === 0,
    20_000,
  );
  await page.waitForFunction(
    () => document.querySelector('[data-testid="status"]')?.textContent?.includes('已保存'),
    null,
    { timeout: 15_000 },
  );
  const savedData = await readFile(path.join(newDir, 'alpha-data', 'data.tsv'), 'utf8');
  assert.match(savedData, /after-rename/u, '保存应该写到新路径下');
  assert.equal(await exists(path.join(fixture.workspace, 'alpha')), false, '旧路径不能被重建');

  // 最近列表与快速打开索引都同步到新路径。
  const recent = await page.evaluate(() => window.sheetdown.listRecent());
  assert.equal(
    recent.some((item) => path.resolve(item.path) === path.resolve(newDir) && item.exists),
    true,
    '最近列表应该指向新路径',
  );
  assert.equal(
    recent.some(
      (item) => path.resolve(item.path) === path.resolve(path.join(fixture.workspace, 'alpha')),
    ),
    false,
  );
  await waitFor(
    page,
    () =>
      window.sheetdown.getWorkspaceIndex().then((state) => {
        return (
          state.status === 'ready' &&
          state.entries.some((entry) => entry.relative === 'alpha-renamed') &&
          !state.entries.some((entry) => entry.relative === 'alpha')
        );
      }),
    null,
    20_000,
    '快速打开索引没有同步到 alpha-renamed',
  );

  assert.deepEqual(pageErrors, []);
});

test('重命名脏 workbook：拒绝且磁盘零变化，标签保持原样', async (t) => {
  const fixture = await createWorkspaceFixture();
  const userData = await newUserData();
  const { app, page, pageErrors } = await launchApp(t, {
    env: { SHEETDOWN_USER_DATA_DIR: userData, SHEETDOWN_LOCALE: 'zh-CN' },
  });
  await cleanupApp(t, app, userData, fixture);

  await openWorkspaceThroughMenu(app, page, fixture.workspace);
  await page.getByTestId('workspace-open-alpha').click();
  await page.getByTestId('tab-alpha').waitFor({ timeout: 30_000 });
  await waitForWorkbookTitle(page, 'alpha', 30_000);
  await page.getByTestId('sheet-alpha-data').waitFor({ timeout: 15_000 });

  await typeInto(page, 'A2', 'dirty-value');
  await page.getByTestId('dirty-badge').waitFor({ timeout: 15_000 });
  const before = await snapshotDir(fixture.workspace);

  await openPrompt(page, 'workspace-node-alpha', 'rename');
  await submitPrompt(page, 'alpha-dirty');
  await waitForDialogError(page, /未保存/u);

  // 拒绝之后：对话框留着，磁盘逐字节不变，旧节点 / 旧标签 / 脏标记都还在。
  assert.equal(await page.getByTestId('workspace-dialog').count(), 1);
  assert.deepEqual(await snapshotDir(fixture.workspace), before, '脏 workbook 拒改名时磁盘零变化');
  assert.equal(await exists(path.join(fixture.workspace, 'alpha-dirty')), false);
  assert.equal(await page.getByTestId('workspace-node-alpha').count(), 1);
  assert.equal(await page.getByTestId('tab-alpha').count(), 1);
  assert.equal(await page.getByTestId('dirty-badge').count(), 1, '未保存改动不能丢');

  assert.deepEqual(pageErrors, []);
});
