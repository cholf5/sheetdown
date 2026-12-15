/**
 * 统一撤销口径 e2e：五条用例都**直读磁盘三件套 / 目录**，按键走真实快捷键。
 *
 * 1. 删一行 → 保存 → Ctrl+Z → 保存：`data.tsv` 字节回到操作前；
 * 2. 改样式 → 保存 → Ctrl+Z → 保存：`style.css` 字节回到操作前（注释、原有规则不动）；
 * 3. 删表 → 保存（进 `.trash/`）→ Ctrl+Z → 保存：表回来、内容完整；
 * 4. 连续三个动作（改格 / 删行 / 改样式）→ 连按三次 Ctrl+Z：逐步回退、每步保存后字节一致；
 * 5. 保存后再 Ctrl+Z：改动回来且 dirty > 0；重做（Ctrl+Shift+Z / Ctrl+Y）回到保存后的状态。
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright';
import { createSheetManageFixtureWorkbook, createStyleEditFixtureWorkbook } from './fixture.mjs';
import { pressShortcut } from './shortcuts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(here, '..');
const require = createRequire(import.meta.url);

async function launch(t) {
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [desktopDir, ...(process.platform === 'linux' ? ['--no-sandbox'] : [])],
    cwd: desktopDir,
  });
  t.after(async () => {
    await app
      .evaluate(({ dialog }) => {
        dialog.showMessageBoxSync = () => 1;
      })
      .catch(() => undefined);
    await app.close();
  });
  const page = await app.firstWindow();
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.getByTestId('welcome').waitFor({ timeout: 30_000 });
  return { app, page, pageErrors };
}

async function openFixture(app, page, dir, sheet) {
  await app.evaluate(({ dialog }, target) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
  }, dir);
  await page.getByTestId('welcome-open').click();
  await page.getByTestId(`sheet-${sheet}`).waitFor({ timeout: 30_000 });
  await page.getByTestId(`sheet-${sheet}`).click();
  await page.waitForFunction((target) => window.sheetdownProbe?.sheet() === target, sheet, {
    timeout: 30_000,
  });
  await page.waitForFunction(() => window.sheetdownProbe?.recalc()?.pending === false, null, {
    timeout: 30_000,
  });
}

const probe = (page, method, ...args) =>
  page.evaluate(({ method: target, args: values }) => window.sheetdownProbe[target](...values), {
    method,
    args,
  });

async function waitForSnapshot(page, check, timeout = 20_000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const snapshot = await page.evaluate(() =>
      window.sheetdown.getSnapshot(window.sheetdownActiveTabId),
    );
    if (check(snapshot)) return snapshot;
    await page.waitForTimeout(100);
  }
  throw new Error('等快照超时');
}

/** 按 Ctrl/Cmd+S 并等到 dirty 清空（盘上的字节已经是刚断言的那一版）。 */
async function save(page) {
  const before = await page.evaluate(() =>
    window.sheetdown.getSnapshot(window.sheetdownActiveTabId),
  );
  assert.ok((before?.dirty?.length ?? 0) > 0, '保存前应该是脏的');
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await pressShortcut(page, 's');
    try {
      await waitForSnapshot(
        page,
        (snapshot) => Array.isArray(snapshot?.dirty) && snapshot.dirty.length === 0,
        attempt === 0 ? 8_000 : 20_000,
      );
      return;
    } catch (error) {
      if (attempt === 1) throw error;
    }
  }
}

async function typeInto(page, a1, text) {
  await page.getByTestId('grid').click({ position: { x: 40, y: 40 } });
  assert.equal(await probe(page, 'select', a1), true, `应该能选中 ${a1}`);
  await page.waitForFunction(() => document.activeElement?.tagName === 'DIV', null, {
    timeout: 10_000,
  });
  await page.keyboard.type(text);
  await page.keyboard.press('Enter');
}

test('删一行 → 保存 → Ctrl+Z → 保存：data.tsv 字节回到操作前', async (t) => {
  const fixture = await createStyleEditFixtureWorkbook();
  t.after(() => fixture.cleanup());
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir, 'styled');
  const dataPath = path.join(fixture.dir, 'styled', 'data.tsv');
  const before = await (await import('node:fs/promises')).readFile(dataPath);

  assert.equal(await probe(page, 'deleteRows', 1, 1), true);
  await waitForSnapshot(page, (snapshot) => snapshot.sheets[0]?.extent?.rows === 2);
  await save(page);
  const afterDelete = await (await import('node:fs/promises')).readFile(dataPath);
  assert.notDeepEqual(afterDelete, before, '删行后磁盘应该变了');

  await page.getByTestId('grid').click({ position: { x: 40, y: 40 } });
  await pressShortcut(page, 'z');
  await waitForSnapshot(page, (snapshot) => snapshot.sheets[0]?.extent?.rows === 3);
  // 保存之后撤销：快照回到删行前，与已经前进的 baseline 不同 → dirty > 0。
  assert.ok(
    (await page.evaluate(() => window.sheetdown.getSnapshot(window.sheetdownActiveTabId))).dirty
      .length > 0,
  );
  await save(page);
  assert.deepEqual(
    await (await import('node:fs/promises')).readFile(dataPath),
    before,
    'data.tsv 字节必须与删行前完全相同',
  );
  assert.equal(await probe(page, 'engineUndoDepth'), 0, '引擎自带 undo 栈必须始终为空');
  assert.deepEqual(pageErrors, []);
});

test('改样式 → 保存 → Ctrl+Z → 保存：style.css 字节回到操作前', async (t) => {
  const fixture = await createStyleEditFixtureWorkbook();
  t.after(() => fixture.cleanup());
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir, 'styled');
  const before = await fixture.style();

  assert.equal(await probe(page, 'select', 'B2'), true);
  await page.getByTestId('style-bold').click();
  await page.waitForFunction(() => window.sheetdownProbe.cellStyle('B2')?.bl === 1, null, {
    timeout: 15_000,
  });
  await save(page);
  const afterStyle = await fixture.style();
  assert.notEqual(afterStyle, before, '改样式后磁盘应该变了');

  await pressShortcut(page, 'z');
  await page.waitForFunction(
    () => (window.sheetdownProbe.cellStyle('B2')?.bl ?? null) === null,
    null,
    { timeout: 15_000 },
  );
  assert.ok(
    (await page.evaluate(() => window.sheetdown.getSnapshot(window.sheetdownActiveTabId))).dirty
      .length > 0,
  );
  await save(page);
  assert.equal(await fixture.style(), before, 'style.css 字节必须与改样式前完全相同');
  assert.equal(await probe(page, 'engineUndoDepth'), 0);
  assert.deepEqual(pageErrors, []);
});

test('删表 → 保存（进 .trash）→ Ctrl+Z → 表回来、内容完整', async (t) => {
  const fixture = await createSheetManageFixtureWorkbook();
  t.after(() => fixture.cleanup());
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir, 'items');
  const before = await fixture.data();

  await page.getByTestId('sheet-items').click({ button: 'right' });
  await page.getByTestId('sheet-context-menu').waitFor({ timeout: 10_000 });
  await page.getByTestId('menu-sheet-delete').click();
  await page.getByTestId('sheet-delete-confirm').waitFor({ timeout: 10_000 });
  await page.getByTestId('sheet-delete-submit').click();
  await page.getByTestId('sheet-items').waitFor({ state: 'detached', timeout: 15_000 });
  await save(page);
  assert.equal(existsSync(path.join(fixture.dir, 'items')), false, '保存后原目录应进 .trash');

  await page.getByTestId('grid').click({ position: { x: 40, y: 40 } });
  await pressShortcut(page, 'z');
  await page.getByTestId('sheet-items').waitFor({ timeout: 15_000 });
  await page.getByTestId('sheet-items').click();
  await page.waitForFunction(() => window.sheetdownProbe?.sheet() === 'items', null, {
    timeout: 15_000,
  });
  assert.equal(await probe(page, 'cell', 'B2'), '史莱姆', '表回来后内容必须完整');

  await save(page);
  assert.equal(existsSync(path.join(fixture.dir, 'items', 'data.tsv')), true);
  assert.deepEqual(await fixture.data(), before, '重新建回来的 data.tsv 字节不变');
  assert.equal(await probe(page, 'engineUndoDepth'), 0);
  assert.deepEqual(pageErrors, []);
});

test('连续三个动作（改格 / 删行 / 改样式）→ 连按三次 Ctrl+Z：逐步回退', async (t) => {
  const fixture = await createStyleEditFixtureWorkbook();
  t.after(() => fixture.cleanup());
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir, 'styled');
  const fs = await import('node:fs/promises');
  const dataPath = path.join(fixture.dir, 'styled', 'data.tsv');
  const stylePath = path.join(fixture.dir, 'styled', 'style.css');
  const bytes = async () => ({
    data: await fs.readFile(dataPath),
    style: await fs.readFile(stylePath),
  });
  const s0 = await bytes();

  // 1) 改格
  await typeInto(page, 'A2', 'edited');
  await waitForSnapshot(page, (snapshot) => snapshot.dirty.length > 0);
  await save(page);
  const s1 = await bytes();

  // 2) 删行
  assert.equal(await probe(page, 'deleteRows', 1, 1), true);
  await waitForSnapshot(page, (snapshot) => snapshot.sheets[0]?.extent?.rows === 2);
  await save(page);
  const s2 = await bytes();

  // 3) 改样式
  assert.equal(await probe(page, 'select', 'B2'), true);
  await page.getByTestId('style-bold').click();
  await page.waitForFunction(() => window.sheetdownProbe.cellStyle('B2')?.bl === 1, null, {
    timeout: 15_000,
  });
  await save(page);
  const s3 = await bytes();
  assert.notEqual(s3.style.toString('utf8'), s2.style.toString('utf8'));

  // 撤销第 3 步（样式）→ s2
  await page.getByTestId('grid').click({ position: { x: 40, y: 40 } });
  await pressShortcut(page, 'z');
  await page.waitForFunction(
    () => (window.sheetdownProbe.cellStyle('B2')?.bl ?? null) === null,
    null,
    { timeout: 15_000 },
  );
  await save(page);
  assert.deepEqual(await bytes(), s2, '第一次撤销后磁盘应回到删行保存之后');

  // 撤销第 2 步（删行）→ s1
  await pressShortcut(page, 'z');
  await waitForSnapshot(page, (snapshot) => snapshot.sheets[0]?.extent?.rows === 3);
  await save(page);
  assert.deepEqual(await bytes(), s1, '第二次撤销后磁盘应回到改格保存之后');

  // 撤销第 1 步（改格）→ s0
  await pressShortcut(page, 'z');
  await page.waitForFunction(() => window.sheetdownProbe.cell('A2') === '1', null, {
    timeout: 15_000,
  });
  await save(page);
  assert.deepEqual(await bytes(), s0, '第三次撤销后磁盘应回到最初');

  assert.equal(await probe(page, 'engineUndoDepth'), 0);
  assert.deepEqual(pageErrors, []);
});

test('保存后再 Ctrl+Z：改动回来且 dirty > 0；重做（Ctrl+Shift+Z / Ctrl+Y）回保存态', async (t) => {
  const fixture = await createStyleEditFixtureWorkbook();
  t.after(() => fixture.cleanup());
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir, 'styled');

  await typeInto(page, 'A2', 'saved-X');
  await waitForSnapshot(page, (snapshot) => snapshot.dirty.length > 0);
  await save(page);
  assert.equal(await probe(page, 'cell', 'A2'), 'saved-X');
  const afterSave = await fixture.style();
  assert.ok(afterSave.length > 0);

  await page.getByTestId('grid').click({ position: { x: 40, y: 40 } });
  await pressShortcut(page, 'z');
  await page.waitForFunction(() => window.sheetdownProbe.cell('A2') === '1', null, {
    timeout: 15_000,
  });
  assert.ok(
    (await page.evaluate(() => window.sheetdown.getSnapshot(window.sheetdownActiveTabId))).dirty
      .length > 0,
    '保存后撤销应让 dirty 重新 > 0',
  );
  assert.equal(await page.getByTestId('dirty-badge').count(), 1);

  // 重做快捷键 1：Ctrl/Cmd+Shift+Z
  await pressShortcut(page, 'Shift+z');
  await page.waitForFunction(() => window.sheetdownProbe.cell('A2') === 'saved-X', null, {
    timeout: 15_000,
  });
  assert.equal(
    (await page.evaluate(() => window.sheetdown.getSnapshot(window.sheetdownActiveTabId))).dirty
      .length,
    0,
    '重做回保存态后 dirty 归零',
  );

  // 再撤一次，用 Ctrl/Cmd+Y 重做
  await pressShortcut(page, 'z');
  await page.waitForFunction(() => window.sheetdownProbe.cell('A2') === '1', null, {
    timeout: 15_000,
  });
  await pressShortcut(page, 'y');
  await page.waitForFunction(() => window.sheetdownProbe.cell('A2') === 'saved-X', null, {
    timeout: 15_000,
  });
  assert.equal(
    (await page.evaluate(() => window.sheetdown.getSnapshot(window.sheetdownActiveTabId))).dirty
      .length,
    0,
    'Ctrl+Y 重做后 dirty 归零',
  );

  assert.equal(await probe(page, 'engineUndoDepth'), 0);
  assert.deepEqual(pageErrors, []);
});
