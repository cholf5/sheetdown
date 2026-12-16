/**
 * `Ctrl/Cmd+G` 定位 e2e。
 *
 * 验收口径：
 * 1. 输入 `C3` → 选中 C3 并滚进视口（先滚到表底，跳转后 C3 必须可见）；
 * 2. 输入 `items!B2` → 切到 `items` 表并选中 B2；
 * 3. 非法输入 → 框内报错、浮层不关闭、零事务 / 零 dirty；Esc 关闭并把焦点还给网格。
 *
 * 定位是纯视图动作：不产生事务、不改 dirty、不进撤销栈、不写盘。
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { closeApp, launchApp } from './app.mjs';
import { createFixtureWorkbook, createGoToFixtureWorkbook } from './fixture.mjs';
import { typeOpensCellEditor, waitForGridFocus } from './focus.mjs';
import { pressShortcut } from './shortcuts.mjs';
import { activeSnapshot, waitForSelection } from './wait.mjs';

async function newUserData() {
  return mkdtemp(path.join(tmpdir(), 'sheetdown-go-to-userdata-'));
}

async function launch(t, userData) {
  return launchApp(t, {
    env: { SHEETDOWN_USER_DATA_DIR: userData, SHEETDOWN_LOCALE: 'zh-CN' },
  });
}

async function openFixture(app, page, dir, sheet) {
  await app.evaluate(({ dialog }, target) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
  }, dir);
  await page.getByTestId('welcome-open').click();
  await page.getByTestId(`sheet-${sheet}`).waitFor({ timeout: 30_000 });
  await page.waitForFunction((expected) => window.sheetdownProbe?.sheet() === expected, sheet, {
    timeout: 30_000,
  });
  await page.waitForFunction(() => window.sheetdownProbe?.rendered() === true, null, {
    timeout: 30_000,
  });
}

async function openGoTo(page) {
  await pressShortcut(page, 'g');
  await page.getByTestId('go-to').waitFor({ timeout: 15_000 });
  await page.getByTestId('go-to-input').waitFor({ state: 'visible' });
}

const probe = (page, method, ...args) =>
  page.evaluate(({ method: target, args: values }) => window.sheetdownProbe[target](...values), {
    method,
    args,
  });

test('Ctrl+G 输入 C3：选中 C3 并滚到可见；零事务、零 dirty、不进撤销栈', async (t) => {
  const fixture = await createGoToFixtureWorkbook();
  const userData = await newUserData();
  const { app, page, pageErrors } = await launch(t, userData);
  t.after(async () => {
    await closeApp(app).catch(() => undefined);
    await fixture.cleanup();
    await rm(userData, { recursive: true, force: true });
  });

  await openFixture(app, page, fixture.dir, 'items');

  // 先把网格滚走：证明后面的「可见」是跳转滚回来的，而不是本来就在视口里。
  const gridBox = await page.getByTestId('grid').boundingBox();
  assert.ok(gridBox !== null, '网格应该已经画出来');
  await page.mouse.move(gridBox.x + gridBox.width / 2, gridBox.y + gridBox.height / 2);
  await page.mouse.wheel(0, 1200);
  await page.waitForFunction(() => (window.sheetdownProbe.scroll()?.offsetY ?? 0) > 0, null, {
    timeout: 15_000,
  });

  await openGoTo(page);
  await page.getByTestId('go-to-input').fill('C3');
  await page.keyboard.press('Enter');

  await page.getByTestId('go-to').waitFor({ state: 'detached', timeout: 15_000 });
  await waitForSelection(page, 'C3');
  const selection = await page.evaluate(() => window.sheetdownProbe.selection());
  assert.equal(selection?.row, 2);
  assert.equal(selection?.col, 2);
  assert.equal(selection?.rows, 1);
  assert.equal(selection?.cols, 1);
  await waitForGridFocus(page, '定位跳转后焦点应回网格');

  // C3 右下角坐标落在网格视口里 = 真的滚到了可见位置。
  await page.waitForFunction(
    () => {
      const corner = window.sheetdownProbe.cellCorner('C3');
      const grid = document.querySelector('[data-testid="grid"]')?.getBoundingClientRect();
      if (corner === null || grid === undefined) return false;
      return (
        corner.x > grid.left &&
        corner.x <= grid.right &&
        corner.y > grid.top &&
        corner.y <= grid.bottom
      );
    },
    null,
    { timeout: 15_000 },
  );

  assert.equal(await probe(page, 'transactions'), 0, '定位不产生事务');
  assert.equal(await probe(page, 'engineUndoDepth'), 0, '引擎 undo 栈仍为空');
  const snapshot = await activeSnapshot(page);
  assert.deepEqual(snapshot?.dirty ?? null, [], '定位不改 dirty');
  assert.equal(snapshot?.history.undo ?? 0, 0, '定位不进撤销栈');
  assert.deepEqual(pageErrors, []);
});

test('Ctrl+G 输入 items!B2：切到 items 表并选中 B2', async (t) => {
  const fixture = await createFixtureWorkbook({ name: 'goto-cross' });
  const userData = await newUserData();
  const { app, page, pageErrors } = await launch(t, userData);
  t.after(async () => {
    await closeApp(app).catch(() => undefined);
    await fixture.cleanup();
    await rm(userData, { recursive: true, force: true });
  });

  await openFixture(app, page, fixture.dir, 'zzz-notes');

  await openGoTo(page);
  await page.getByTestId('go-to-input').fill('items!B2');
  await page.keyboard.press('Enter');

  await page.getByTestId('go-to').waitFor({ state: 'detached', timeout: 15_000 });
  await page.waitForFunction(() => window.sheetdownProbe?.sheet() === 'items', null, {
    timeout: 20_000,
  });
  await waitForSelection(page, 'B2');
  const selection = await page.evaluate(() => window.sheetdownProbe.selection());
  assert.equal(selection?.row, 1);
  assert.equal(selection?.col, 1);
  await waitForGridFocus(page, '跨表定位后焦点应回网格');

  assert.equal(await probe(page, 'transactions'), 0, '跨表定位不产生事务');
  const snapshot = await activeSnapshot(page);
  assert.deepEqual(snapshot?.dirty ?? null, [], '跨表定位不改 dirty');
  assert.equal(snapshot?.history.undo ?? 0, 0);
  assert.deepEqual(pageErrors, []);
});

test('Ctrl+G 输入 A1:C10：选中矩形范围，零事务零 dirty', async (t) => {
  const fixture = await createGoToFixtureWorkbook('goto-range');
  const userData = await newUserData();
  const { app, page, pageErrors } = await launch(t, userData);
  t.after(async () => {
    await closeApp(app).catch(() => undefined);
    await fixture.cleanup();
    await rm(userData, { recursive: true, force: true });
  });

  await openFixture(app, page, fixture.dir, 'items');
  await openGoTo(page);
  await page.getByTestId('go-to-input').fill('A1:C10');
  await page.keyboard.press('Enter');

  await page.getByTestId('go-to').waitFor({ state: 'detached', timeout: 15_000 });
  await waitForSelection(page, 'A1:C10');
  const selection = await page.evaluate(() => window.sheetdownProbe.selection());
  assert.equal(selection?.rows, 10);
  assert.equal(selection?.cols, 3);
  assert.equal(await probe(page, 'transactions'), 0);
  const snapshot = await activeSnapshot(page);
  assert.deepEqual(snapshot?.dirty ?? null, []);
  assert.deepEqual(pageErrors, []);
});

test('Ctrl+G 非法输入：框内报错、不关闭、零事务；Esc 关闭并还焦点给网格', async (t) => {
  const fixture = await createFixtureWorkbook({ name: 'goto-invalid' });
  const userData = await newUserData();
  const { app, page, pageErrors } = await launch(t, userData);
  t.after(async () => {
    await closeApp(app).catch(() => undefined);
    await fixture.cleanup();
    await rm(userData, { recursive: true, force: true });
  });

  await openFixture(app, page, fixture.dir, 'zzz-notes');
  const before = await fixture.data();

  await openGoTo(page);
  // 1) 语法非法
  await page.getByTestId('go-to-input').fill('A0');
  await page.keyboard.press('Enter');
  await page.getByTestId('go-to-error').waitFor({ timeout: 10_000 });
  assert.match(await page.getByTestId('go-to-error').innerText(), /无法解析地址/u);
  assert.equal(await page.getByTestId('go-to').count(), 1, '非法输入不能关闭浮层');

  // 2) 表不存在
  await page.getByTestId('go-to-input').fill('no-such-sheet!B2');
  await page.keyboard.press('Enter');
  await page.waitForFunction(
    () =>
      document.querySelector('[data-testid="go-to-error"]')?.textContent?.includes('no-such-sheet'),
    null,
    { timeout: 10_000 },
  );
  assert.equal(await page.getByTestId('go-to').count(), 1, '找不到 sheet 也不能关闭浮层');

  assert.equal(await probe(page, 'transactions'), 0, '非法输入不产生事务');
  const snapshot = await activeSnapshot(page);
  assert.deepEqual(snapshot?.dirty ?? null, [], '非法输入不改 dirty');
  assert.equal(await probe(page, 'sheet'), 'zzz-notes', '非法输入不切表');
  assert.deepEqual(await fixture.data(), before, '非法输入不写盘');

  // Esc 关闭 + 焦点回到网格。
  await page.keyboard.press('Escape');
  await page.getByTestId('go-to').waitFor({ state: 'detached', timeout: 15_000 });
  await page.waitForFunction(
    () => document.activeElement?.closest('[data-testid="grid"]') !== null,
    null,
    { timeout: 10_000 },
  );
  await waitForGridFocus(page, '定位 Esc 关闭后焦点应回网格');
  await typeOpensCellEditor(page, 'x');
  assert.deepEqual(pageErrors, []);
});
