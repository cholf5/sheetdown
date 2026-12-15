/**
 * 查找 / 替换 e2e：交互全走真实快捷键 / DOM，断言直读磁盘字节。
 *
 * 五条用例：
 * 1. 搜 "cat" → 计数 6 → Enter / Shift+Enter 逐个跳（含公式格 C2）并两端绕回，选中的坐标对；
 * 2. 单次替换当前命中格 → 保存 → data.tsv 只改那一格，formula.tsv 不动；
 * 3. 全部替换 → 保存 → 非公式命中全改、公式格 C2 不动 → 按一次 Ctrl+Z → 保存 → 字节复原；
 * 4. 「区分大小写」开关真的改变命中数（6 ↔ 3）；
 * 5. Esc 关闭浮条：不改 dirty、磁盘零变化、焦点还给网格。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright';
import { createFindReplaceFixtureWorkbook } from './fixture.mjs';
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

async function waitForCount(page, expected, timeout = 10_000) {
  await page.waitForFunction(
    (target) => document.querySelector('[data-testid="find-count"]')?.textContent === target,
    expected,
    { timeout },
  );
}

async function waitSelection(page, a1, timeout = 10_000) {
  await page.waitForFunction((target) => window.sheetdownProbe?.selection()?.a1 === target, a1, {
    timeout,
  });
}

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

async function focusGrid(page) {
  await page.getByTestId('grid').click({ position: { x: 40, y: 40 } });
  await page.waitForFunction(() => document.activeElement?.tagName === 'DIV', null, {
    timeout: 10_000,
  });
}

test('搜词 → 计数 → 回车逐个跳（含公式格）并两端绕回，坐标对', async (t) => {
  const fixture = await createFindReplaceFixtureWorkbook();
  t.after(() => fixture.cleanup());
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir, 'find');
  await focusGrid(page);

  await pressShortcut(page, 'f');
  await page.getByTestId('find-bar').waitFor({ timeout: 10_000 });
  // 浮条打开不抢走网格的键盘焦点
  const focusedInGrid = await page.evaluate(() => {
    const grid = document.querySelector('[data-testid="grid"]');
    return (
      grid !== null && document.activeElement !== null && grid.contains(document.activeElement)
    );
  });
  assert.equal(focusedInGrid, true, 'Ctrl+F 打开浮条后网格仍保有键盘焦点');

  await page.keyboard.type('cat');
  await waitForCount(page, '0/6');

  await page.keyboard.press('Enter');
  await waitSelection(page, 'A2');
  await page.keyboard.press('Enter');
  await waitSelection(page, 'B2');
  await page.keyboard.press('Enter');
  await waitSelection(page, 'C2');
  assert.equal(await probe(page, 'formula', 'C2'), '=UPPER("CAT")');
  await page.keyboard.press('Enter');
  await waitSelection(page, 'A4');
  await page.keyboard.press('Enter');
  await waitSelection(page, 'B4');
  await page.keyboard.press('Enter');
  await waitSelection(page, 'B5');
  // 最后一个的下一个绕回第一个
  await page.keyboard.press('Enter');
  await waitSelection(page, 'A2');
  // 第一个的上一个绕回最后一个
  await page.keyboard.press('Shift+Enter');
  await waitSelection(page, 'B5');
  await waitForCount(page, '6/6');
  assert.deepEqual(pageErrors, []);
});

test('单次替换当前格 → 保存 → data.tsv 字节只改那一格，formula.tsv 不动', async (t) => {
  const fixture = await createFindReplaceFixtureWorkbook();
  t.after(() => fixture.cleanup());
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir, 'find');
  const beforeBytes = await fixture.dataBytes();
  const beforeText = beforeBytes.toString('utf8');
  const formulaBefore = await fixture.formulaBytes();
  await focusGrid(page);

  await pressShortcut(page, 'h');
  await page.getByTestId('replace-input').waitFor({ timeout: 10_000 });
  await page.keyboard.type('cat');
  await waitForCount(page, '0/6');
  await page.keyboard.press('Enter');
  await waitSelection(page, 'A2');

  await page.getByTestId('replace-input').fill('fox');
  await page.getByTestId('replace-one').click();
  await page.waitForFunction(() => window.sheetdownProbe.cell('A2') === 'fox', null, {
    timeout: 15_000,
  });
  await waitForSnapshot(page, (snapshot) => snapshot.dirty.length > 0);
  await save(page);

  const afterText = (await fixture.dataBytes()).toString('utf8');
  const expected = beforeText.replace('Cat\tcat food\tCAT', 'fox\tcat food\tCAT');
  assert.notEqual(expected, beforeText);
  assert.equal(afterText, expected, 'data.tsv 只有 A2 那一格从 Cat 变成 fox');
  assert.equal(await probe(page, 'cell', 'B2'), 'cat food');
  assert.deepEqual(await fixture.formulaBytes(), formulaBefore, 'formula.tsv 不动');
  assert.deepEqual(pageErrors, []);
});

test('全部替换 → 跳过公式格 → 保存 → 一次 Ctrl+Z → 保存 → 字节复原', async (t) => {
  const fixture = await createFindReplaceFixtureWorkbook();
  t.after(() => fixture.cleanup());
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir, 'find');
  const beforeBytes = await fixture.dataBytes();
  const formulaBefore = await fixture.formulaBytes();
  await focusGrid(page);

  await pressShortcut(page, 'h');
  await page.getByTestId('replace-input').waitFor({ timeout: 10_000 });
  await page.keyboard.type('cat');
  await waitForCount(page, '0/6');
  await page.getByTestId('replace-input').fill('fox');
  await page.getByTestId('replace-all').click();
  await page.waitForFunction(() => window.sheetdownProbe.cell('A2') === 'fox', null, {
    timeout: 15_000,
  });
  // 状态栏明确告诉用户跳过了公式格
  await page.waitForFunction(
    () =>
      (document.querySelector('[data-testid="status"]')?.textContent ?? '').includes(
        '跳过 1 个公式格',
      ),
    null,
    { timeout: 10_000 },
  );
  // 公式格仍是命中（没被替换），计数剩 1
  await waitForCount(page, '0/1');

  await waitForSnapshot(page, (snapshot) => snapshot.dirty.length > 0);
  await save(page);
  const afterText = await fixture.dataText();
  assert.deepEqual(afterText.split('\n'), [
    'word\tnote\tcopy',
    'fox\tfox food\tCAT',
    'Dog\thotdog\tDOG',
    'fox\tfoxalog\t42',
    'bird\tfox\t7',
    '',
  ]);
  assert.equal(await probe(page, 'cell', 'C2'), 'CAT');
  assert.equal(await probe(page, 'formula', 'C2'), '=UPPER("CAT")');
  assert.deepEqual(await fixture.formulaBytes(), formulaBefore, '公式格没被动，formula.tsv 不变');

  // 按一次 Ctrl+Z 撤销全部替换（一笔事务 = 一步撤销）
  await pressShortcut(page, 'z');
  await page.waitForFunction(() => window.sheetdownProbe.cell('A2') === 'Cat', null, {
    timeout: 15_000,
  });
  await waitForSnapshot(page, (snapshot) => snapshot.dirty.length > 0);
  await save(page);
  assert.deepEqual(await fixture.dataBytes(), beforeBytes, '一次 Ctrl+Z 后 data.tsv 字节完全复原');
  assert.deepEqual(await fixture.formulaBytes(), formulaBefore);
  assert.equal(await probe(page, 'engineUndoDepth'), 0, '引擎自带 undo 栈必须始终为空');
  assert.deepEqual(pageErrors, []);
});

test('区分大小写开关真的改变命中数（6 ↔ 3）', async (t) => {
  const fixture = await createFindReplaceFixtureWorkbook();
  t.after(() => fixture.cleanup());
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir, 'find');
  await focusGrid(page);

  await pressShortcut(page, 'f');
  await page.getByTestId('find-bar').waitFor({ timeout: 10_000 });
  await page.keyboard.type('cat');
  await waitForCount(page, '0/6');

  await page.getByTestId('find-case').click();
  await waitForCount(page, '0/3');
  assert.equal(await page.getByTestId('find-case').isChecked(), true);
  // 区分大小写后第一个命中是 B2（A2 是 Cat，不再命中）
  await page.keyboard.press('Enter');
  await waitSelection(page, 'B2');
  await page.keyboard.press('Enter');
  await waitSelection(page, 'A4');
  await page.keyboard.press('Enter');
  await waitSelection(page, 'B5');

  await page.getByTestId('find-case').click();
  await waitForCount(page, '0/6');
  assert.equal(await page.getByTestId('find-case').isChecked(), false);
  assert.deepEqual(pageErrors, []);
});

test('Esc 关闭浮条：不改 dirty、磁盘零变化、焦点还给网格', async (t) => {
  const fixture = await createFindReplaceFixtureWorkbook();
  t.after(() => fixture.cleanup());
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir, 'find');
  const dataBefore = await fixture.dataBytes();
  const formulaBefore = await fixture.formulaBytes();
  await focusGrid(page);

  await pressShortcut(page, 'f');
  await page.getByTestId('find-bar').waitFor({ timeout: 10_000 });
  await page.keyboard.type('cat');
  await waitForCount(page, '0/6');
  await page.keyboard.press('Enter');
  await waitSelection(page, 'A2');

  // 也验证点进输入框之后 Esc：焦点要还给网格
  await page.getByTestId('find-input').click();
  await page.keyboard.press('Escape');
  await page.getByTestId('find-bar').waitFor({ state: 'detached', timeout: 10_000 });
  const returned = await page.evaluate(() => {
    const grid = document.querySelector('[data-testid="grid"]');
    return (
      grid !== null && document.activeElement !== null && grid.contains(document.activeElement)
    );
  });
  assert.equal(returned, true, 'Esc 关闭后焦点回到网格');
  const snapshot = await page.evaluate(() =>
    window.sheetdown.getSnapshot(window.sheetdownActiveTabId),
  );
  assert.equal(snapshot.dirty.length, 0, '关闭浮条不动 dirty');
  assert.deepEqual(await fixture.dataBytes(), dataBefore, 'data.tsv 零变化');
  assert.deepEqual(await fixture.formulaBytes(), formulaBefore, 'formula.tsv 零变化');
  assert.equal(await probe(page, 'engineUndoDepth'), 0);

  // 网格焦点状态下直接敲键仍然能开编辑，说明焦点是真的还回来了
  await page.keyboard.type('x');
  await page.keyboard.press('Escape');
  const snapshotAfter = await page.evaluate(() =>
    window.sheetdown.getSnapshot(window.sheetdownActiveTabId),
  );
  assert.equal(snapshotAfter.dirty.length, 0, '未提交的格内输入不产生事务');
  assert.deepEqual(pageErrors, []);
});
