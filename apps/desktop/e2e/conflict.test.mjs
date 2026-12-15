/**
 * 保存冲突的 e2e：**磁盘字节说了算**。
 *
 * 五条用例对应验收的五句话：
 * 1. 外部删一行 + 改一行 → 面板两项 → 选"取对方的删除"与"取我的修改" → 磁盘上被删那行
 *    **真的不存在**（不是变成空行），我改的那行是新值；
 * 2. 同一个冲突改选"取我的" → 那行还在，且是我的值；
 * 3. 未选完时确认按钮不可用，**磁盘零变化**；
 * 4. "重新加载（丢弃本地）"→ 二次确认 → 本地改动消失、磁盘内容不变；
 * 5. "保留本地（覆盖磁盘）"→ 二次确认 → 磁盘被覆盖成我的值。
 *
 * 冲突是这么造出来的：先在应用里改两格（本地改动），再**直接改磁盘上的 `items/data.tsv`**
 * （外部改动）。两边的改动落在同一行上，`save()` 就会在写任何字节之前拦下来。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright';
import { createConflictFixtureWorkbook } from './fixture.mjs';
import { pressShortcut } from './shortcuts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(here, '..');
const require = createRequire(import.meta.url);

/** 外部改过的磁盘内容：第 2 行名字改成 `goblin-EXT`，其余不变。 */
const EXTERNAL_EDIT_ROW = 'id\tname\thp\n1\t史莱姆\t30\n2\tgoblin-EXT\t50\n3\t哥布林王\t70\n';
/** 外部改一行 + 删掉最后一行。 */
const EXTERNAL_EDIT_AND_DELETE = 'id\tname\thp\n1\t史莱姆\t30\n2\tgoblin-EXT\t50\n';

async function launch() {
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [desktopDir, ...(process.platform === 'linux' ? ['--no-sandbox'] : [])],
    cwd: desktopDir,
  });
  const page = await app.firstWindow();
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.getByTestId('welcome').waitFor({ timeout: 30_000 });
  return { app, page, pageErrors };
}

async function openFixture(app, page, dir) {
  await app.evaluate(({ dialog }, target) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
  }, dir);
  await page.getByTestId('welcome-open').click();
  await page.getByTestId('sheet-list').waitFor();
  await page.getByTestId('sheet-items').click();
  await page.waitForFunction(() => window.sheetdownProbe?.sheet() === 'items', null, {
    timeout: 15_000,
  });
}

/** 选中一个格子并真的键入一段文字（走引擎的编辑流程，不直接改模型）。 */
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

/** 按保存，然后等冲突面板出现在屏幕上。 */
async function saveToConflict(page) {
  await pressShortcut(page, 's');
  await page.getByTestId('conflict-panel').waitFor({ timeout: 15_000 });
}

/** 等"未保存 N 处"落到界面上：下一次编辑要等这一笔的投影重建收尾，否则键会打空。 */
async function waitDirty(page, count) {
  await page.waitForFunction(
    (expected) =>
      document.querySelector('[data-testid="dirty-badge"]')?.textContent ===
      `未保存 ${expected} 处`,
    count,
    { timeout: 15_000 },
  );
}

function itemLocator(page, key) {
  return page.locator(`[data-unit="${key}"]`);
}

/** 收尾：关窗守卫也会问"确定丢吗"，一律选"放弃改动"，否则 close 会被拦下。 */
async function closeApp(app) {
  await app
    .evaluate(({ dialog }) => {
      dialog.showMessageBoxSync = () => 1;
    })
    .catch(() => undefined);
  await app.close();
}

test('冲突：外部删一行 + 改一行 → 选删除与选中我的修改 → 被删那行真的不存在', async (t) => {
  const fixture = await createConflictFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeApp(app);
  });

  await openFixture(app, page, fixture.dir);
  // 本地改两格：第 3 行（会被对方改）与第 4 行（会被对方删）。
  await typeInto(page, 'B3', 'goblin-LOCAL');
  await waitDirty(page, 1);
  await typeInto(page, 'B4', 'king-LOCAL');
  await waitDirty(page, 2);

  // 外部：第 3 行改成 goblin-EXT，并删掉最后一行。
  await fixture.writeDataText(EXTERNAL_EDIT_AND_DELETE);
  const beforeSave = await fixture.data();

  await saveToConflict(page);
  assert.equal(
    await page.locator('[data-unit]').count(),
    2,
    '面板应该列出两项：一行被改、一行被删',
  );

  const modified = itemLocator(page, 'row:items:2');
  const deleted = itemLocator(page, 'row:items:3');
  assert.equal(
    await deleted.locator('[data-side="theirs"]').getAttribute('data-present'),
    'false',
    '被对方删掉的行在面板上是"没有这一边"',
  );
  assert.match(await deleted.locator('[data-side="theirs"]').innerText(), /已删除/u);
  assert.doesNotMatch(
    await deleted.locator('[data-side="theirs"]').innerText(),
    /空行/u,
    '删除不能被说成空行',
  );
  assert.match(await modified.locator('[data-side="theirs"]').innerText(), /goblin-EXT/u);

  // 冲突阶段一个字节都没写
  assert.deepEqual(await fixture.data(), beforeSave, '冲突时磁盘零变化');

  // 改的那行取我的，删的那行取对方的删除
  await modified.locator('[data-side="ours"]').click();
  await deleted.locator('[data-side="theirs"]').click();
  assert.match(await page.getByTestId('conflict-progress').innerText(), /已选 2 \/ 2/u);
  await page.getByTestId('conflict-confirm').click();
  await page.getByTestId('conflict-panel').waitFor({ state: 'detached', timeout: 15_000 });

  const after = await fixture.dataText();
  assert.match(after, /goblin-LOCAL/u, '我改的那行是新值');
  assert.doesNotMatch(after, /goblin-EXT/u, '对方的改动被我的选择覆盖');
  assert.doesNotMatch(after, /哥布林王/u, '被删的那行必须真的不存在');

  // 行数证据：3 行数据 + 表头 = 4 个物理行、3 个行终符。
  // 如果"删除"被实现成"清空"，这里会多出一个行终符（4 个）。
  assert.equal(after.split('\n').length - 1, 3, '文件里只能有 3 个行终符，不能长出一行空行');
  assert.equal(after, 'id\tname\thp\n1\t史莱姆\t30\n2\tgoblin-LOCAL\t50\n');
  assert.equal(await page.getByTestId('dirty-badge').count(), 0);
  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('冲突：改选"取我的" → 被对方删掉的行还在，且是我的值', async (t) => {
  const fixture = await createConflictFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeApp(app);
  });

  await openFixture(app, page, fixture.dir);
  await typeInto(page, 'B3', 'goblin-LOCAL');
  await waitDirty(page, 1);
  await typeInto(page, 'B4', 'king-LOCAL');
  await waitDirty(page, 2);

  await fixture.writeDataText(EXTERNAL_EDIT_AND_DELETE);
  await saveToConflict(page);

  await itemLocator(page, 'row:items:2').locator('[data-side="ours"]').click();
  await itemLocator(page, 'row:items:3').locator('[data-side="ours"]').click();
  await page.getByTestId('conflict-confirm').click();
  await page.getByTestId('conflict-panel').waitFor({ state: 'detached', timeout: 15_000 });

  const after = await fixture.dataText();
  assert.equal(after, 'id\tname\thp\n1\t史莱姆\t30\n2\tgoblin-LOCAL\t50\n3\tking-LOCAL\t70\n');
  assert.doesNotMatch(after, /goblin-EXT/u);
  assert.deepEqual(pageErrors, []);
});

test('冲突：未选完时确认按钮不可用，点了也磁盘零变化', async (t) => {
  const fixture = await createConflictFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeApp(app);
  });

  await openFixture(app, page, fixture.dir);
  await typeInto(page, 'B3', 'goblin-LOCAL');
  await waitDirty(page, 1);
  await typeInto(page, 'B4', 'king-LOCAL');
  await waitDirty(page, 2);

  await fixture.writeDataText(EXTERNAL_EDIT_AND_DELETE);
  const before = await fixture.data();
  await saveToConflict(page);

  const confirm = page.getByTestId('conflict-confirm');
  assert.equal(await confirm.isDisabled(), true, '一处都没选时不能提交');
  assert.match(await page.getByTestId('conflict-progress').innerText(), /已选 0 \/ 2/u);

  // 选一处 —— 仍然不可提交（不能"选了一个就默认其余"）
  await itemLocator(page, 'row:items:2').locator('[data-side="ours"]').click();
  assert.equal(await confirm.isDisabled(), true, '只选了一处就不能提交');
  assert.match(await page.getByTestId('conflict-progress').innerText(), /已选 1 \/ 2/u);

  // 绕过 disabled 直接触发 click：事件会被丢掉，磁盘仍然零变化
  await page.evaluate(() => {
    document.querySelector('[data-testid="conflict-confirm"]')?.click();
  });
  await page.getByTestId('conflict-panel').waitFor({ timeout: 5_000 });
  assert.deepEqual(await fixture.data(), before, '未选完时磁盘必须零变化');

  // 补齐第二处之后按钮才可用（证明灰着的原因是"没选完"，不是永远点不了）
  await itemLocator(page, 'row:items:3').locator('[data-side="theirs"]').click();
  assert.equal(await confirm.isEnabled(), true);
  assert.deepEqual(await fixture.data(), before, '选边本身不写盘');
  assert.deepEqual(pageErrors, []);
});

test('冲突："重新加载（丢弃本地）"→ 二次确认 → 本地改动消失、磁盘不变', async (t) => {
  const fixture = await createConflictFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeApp(app);
  });

  await openFixture(app, page, fixture.dir);
  await typeInto(page, 'B3', 'goblin-LOCAL');
  await page.getByTestId('dirty-badge').waitFor({ timeout: 15_000 });

  await fixture.writeDataText(EXTERNAL_EDIT_ROW);
  const before = await fixture.data();
  await saveToConflict(page);
  assert.equal(await page.locator('[data-unit]').count(), 1);

  // 第一下只弹二次确认，磁盘不动
  await page.getByTestId('conflict-reload').click();
  await page.getByTestId('conflict-reload-confirm-box').waitFor({ timeout: 5_000 });
  assert.deepEqual(await fixture.data(), before, '二次确认之前磁盘不变');

  await page.getByTestId('conflict-reload-confirm').click();
  await page.getByTestId('conflict-panel').waitFor({ state: 'detached', timeout: 15_000 });

  assert.deepEqual(await fixture.data(), before, '重新加载不写盘');
  assert.equal(await page.getByTestId('dirty-badge').count(), 0, '本地改动应当被丢弃');
  await page.waitForFunction(() => window.sheetdownProbe.cell('B3') === 'goblin-EXT', null, {
    timeout: 15_000,
  });
  assert.match(await page.getByTestId('status').innerText(), /本地改动丢弃/u);
  assert.deepEqual(pageErrors, []);
});

test('冲突："保留本地（覆盖磁盘）"→ 二次确认 → 磁盘被覆盖成我的值', async (t) => {
  const fixture = await createConflictFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeApp(app);
  });

  await openFixture(app, page, fixture.dir);
  await typeInto(page, 'B3', 'goblin-LOCAL');
  await page.getByTestId('dirty-badge').waitFor({ timeout: 15_000 });

  await fixture.writeDataText(EXTERNAL_EDIT_ROW);
  const before = await fixture.data();
  await saveToConflict(page);

  await page.getByTestId('conflict-keep-mine').click();
  await page.getByTestId('conflict-keep-confirm-box').waitFor({ timeout: 5_000 });
  assert.deepEqual(await fixture.data(), before, '二次确认之前磁盘不变');

  await page.getByTestId('conflict-keep-confirm').click();
  await page.getByTestId('conflict-panel').waitFor({ state: 'detached', timeout: 15_000 });

  const after = await fixture.dataText();
  assert.equal(after, 'id\tname\thp\n1\t史莱姆\t30\n2\tgoblin-LOCAL\t50\n3\t哥布林王\t70\n');
  assert.doesNotMatch(after, /goblin-EXT/u, '磁盘上的对方改动被我的值覆盖');
  assert.equal(await page.getByTestId('dirty-badge').count(), 0);
  assert.deepEqual(pageErrors, []);
});

test('回归：没有外部改动时保存路径完全不变（不弹面板，直接落盘）', async (t) => {
  const fixture = await createConflictFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeApp(app);
  });

  await openFixture(app, page, fixture.dir);
  await typeInto(page, 'B3', 'goblin-ONLY');
  await waitDirty(page, 1);

  await pressShortcut(page, 's');
  await page.waitForFunction(
    () => document.querySelector('[data-testid="status"]')?.textContent?.includes('已保存'),
    null,
    { timeout: 15_000 },
  );
  assert.equal(await page.getByTestId('conflict-panel').count(), 0, '没有冲突就不该弹面板');
  assert.equal(await page.getByTestId('dirty-badge').count(), 0);
  assert.equal(
    await fixture.dataText(),
    'id\tname\thp\n1\t史莱姆\t30\n2\tgoblin-ONLY\t50\n3\t哥布林王\t70\n',
  );
  assert.deepEqual(pageErrors, []);
});
