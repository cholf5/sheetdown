/**
 * 公式引用校验 + 诊断跳转 e2e（夹具直读磁盘生成）。
 *
 * 1. `Sheet9!A1` 引用不存在的表 → 面板出现 ref-sheet-missing、点名公式与坐标；
 *    点一下不跳转（目标表不存在），状态栏说清楚；
 * 2. 自引用 + 两格循环 → ref-self 与 ref-cycle 两条诊断都在；点击分别跳到 A1 / C1；
 * 3. 跨表环 → 点击循环诊断切到被引用的表并选中被引用的格；
 * 4. 一切正常的工作簿 → 一条引用类诊断都没有。
 *
 * 跳转必须只是视图动作：不产生事务、不改 dirty、不进撤销栈、不改 revision。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright';
import {
  createCleanFormulaRefsFixtureWorkbook,
  createCrossSheetCycleFixtureWorkbook,
  createFormulaRefCycleFixtureWorkbook,
  createMissingSheetRefFixtureWorkbook,
} from './fixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(here, '..');
const require = createRequire(import.meta.url);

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

async function openWorkbook(app, page, dir, sheet) {
  await app.evaluate(({ dialog }, target) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
  }, dir);
  await page.getByTestId('welcome-open').click();
  await page.getByTestId('sheet-list').waitFor({ timeout: 30_000 });
  await page.waitForFunction((target) => window.sheetdownProbe?.sheet() === target, sheet, {
    timeout: 15_000,
  });
}

async function waitSettled(page) {
  await page.waitForFunction(
    () => {
      const recalc = window.sheetdownProbe?.recalc();
      return recalc !== undefined && recalc.pending === false;
    },
    null,
    { timeout: 30_000 },
  );
}

async function viewState(page) {
  return page.evaluate(async () => {
    const snapshot = await window.sheetdown.getSnapshot(window.sheetdownActiveTabId);
    return {
      revision: snapshot?.revision ?? null,
      dirty: snapshot?.dirty ?? [],
      sheet: window.sheetdownProbe.sheet(),
      selection: window.sheetdownProbe.selection(),
      transactions: window.sheetdownProbe.transactions(),
      undoDepth: window.sheetdownProbe.engineUndoDepth(),
    };
  });
}

async function closeApp(app) {
  await app
    .evaluate(({ dialog }) => {
      dialog.showMessageBoxSync = () => 1;
    })
    .catch(() => undefined);
  await app.close();
}

test('引用不存在的 Sheet9!A1：诊断点名公式与坐标；点击不跳并说清楚', async (t) => {
  const fixture = await createMissingSheetRefFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeApp(app);
  });

  await openWorkbook(app, page, fixture.dir, 'calc');
  await waitSettled(page);

  const item = page.locator('[data-testid="diagnostics"] [data-code="formula/ref-sheet-missing"]');
  await item.waitFor({ timeout: 15_000 });
  assert.equal(await item.count(), 1);
  const text = await item.innerText();
  assert.match(text, /formula\/ref-sheet-missing/);
  assert.match(text, /calc!B2/);
  assert.match(text, /=Sheet9!A1/);
  assert.equal(await item.getAttribute('data-jump-sheet'), 'Sheet9');
  assert.equal(await item.getAttribute('data-jump-row'), '1');
  assert.equal(await item.getAttribute('data-jump-col'), '1');

  const before = await viewState(page);
  await item.click();
  await page.waitForFunction(
    () => {
      const status = document.querySelector('[data-testid="status"]')?.textContent ?? '';
      return status.includes('Sheet9') && status.includes('无法跳转');
    },
    null,
    { timeout: 10_000 },
  );
  const after = await viewState(page);
  assert.equal(after.sheet, 'calc', '不存在的表不跳');
  assert.deepEqual(after.selection, before.selection, '选区不动');
  assert.equal(after.transactions, before.transactions, '跳转不产生事务');
  assert.deepEqual(after.dirty, before.dirty, '跳转不改 dirty');
  assert.equal(after.revision, before.revision, '跳转不推进 revision');
  assert.equal(after.undoDepth, 0, '引擎撤销栈保持空');
  assert.deepEqual(pageErrors, []);
});

test('自引用与两格循环：两条诊断都在；点击跳到对应格且只是视图动作', async (t) => {
  const fixture = await createFormulaRefCycleFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeApp(app);
  });

  await openWorkbook(app, page, fixture.dir, 'calc');
  await waitSettled(page);

  const selfItem = page.locator('[data-testid="diagnostics"] [data-code="formula/ref-self"]');
  const cycleItem = page.locator('[data-testid="diagnostics"] [data-code="formula/ref-cycle"]');
  await selfItem.waitFor({ timeout: 15_000 });
  await cycleItem.waitFor({ timeout: 15_000 });
  assert.equal(await selfItem.count(), 1);
  assert.equal(await cycleItem.count(), 1);
  assert.match(await selfItem.innerText(), /calc!A1/);
  const cycleText = await cycleItem.innerText();
  assert.match(cycleText, /calc!B1 → calc!C1 → calc!B1/);

  const before = await viewState(page);

  await cycleItem.click();
  await page.waitForFunction(() => window.sheetdownProbe.selection()?.a1 === 'C1', null, {
    timeout: 10_000,
  });
  const afterCycle = await viewState(page);
  assert.equal(afterCycle.sheet, 'calc');
  assert.equal(afterCycle.transactions, before.transactions);
  assert.deepEqual(afterCycle.dirty, before.dirty);
  assert.equal(afterCycle.revision, before.revision);
  assert.equal(afterCycle.undoDepth, 0);

  await selfItem.click();
  await page.waitForFunction(() => window.sheetdownProbe.selection()?.a1 === 'A1', null, {
    timeout: 10_000,
  });
  const afterSelf = await viewState(page);
  assert.equal(afterSelf.transactions, before.transactions);
  assert.deepEqual(afterSelf.dirty, before.dirty);
  assert.equal(afterSelf.revision, before.revision);
  assert.equal(afterSelf.undoDepth, 0);
  assert.deepEqual(pageErrors, []);
});

test('跨表循环：点击诊断切到被引用的表并选中被引用的格', async (t) => {
  const fixture = await createCrossSheetCycleFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeApp(app);
  });

  await openWorkbook(app, page, fixture.dir, 'calc');
  await waitSettled(page);

  const cycleItem = page.locator('[data-testid="diagnostics"] [data-code="formula/ref-cycle"]');
  await cycleItem.waitFor({ timeout: 15_000 });
  assert.equal(await cycleItem.count(), 1);
  const text = await cycleItem.innerText();
  assert.match(text, /calc!A1 → items!B2 → calc!A1/);
  assert.equal(await cycleItem.getAttribute('data-jump-sheet'), 'items');
  assert.equal(await cycleItem.getAttribute('data-jump-row'), '2');
  assert.equal(await cycleItem.getAttribute('data-jump-col'), '2');

  const before = await viewState(page);
  await cycleItem.click();
  await page.waitForFunction(() => window.sheetdownProbe.sheet() === 'items', null, {
    timeout: 15_000,
  });
  await page.waitForFunction(() => window.sheetdownProbe.selection()?.a1 === 'B2', null, {
    timeout: 10_000,
  });
  const after = await viewState(page);
  assert.equal(after.sheet, 'items');
  assert.equal(after.selection?.row, 1);
  assert.equal(after.selection?.col, 1);
  assert.equal(after.transactions, before.transactions, '跨表跳转不产生事务');
  assert.deepEqual(after.dirty, before.dirty, '跨表跳转不改 dirty');
  assert.equal(after.revision, before.revision);
  assert.equal(after.undoDepth, 0);
  assert.deepEqual(pageErrors, []);
});

test('一切正常的工作簿：一条引用类诊断都没有（防误报）', async (t) => {
  const fixture = await createCleanFormulaRefsFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeApp(app);
  });

  await openWorkbook(app, page, fixture.dir, 'My Sheet');
  await waitSettled(page);

  await page.locator('[data-testid="diagnostics"] [data-code="formula/not-verified"]').waitFor({
    timeout: 15_000,
  });
  assert.equal(
    await page.locator('[data-testid="diagnostics"] [data-code^="formula/ref-"]').count(),
    0,
    '合法引用不该产生任何公式引用类诊断',
  );
  const refCodes = await page.evaluate(async () => {
    const snapshot = await window.sheetdown.getSnapshot(window.sheetdownActiveTabId);
    return (snapshot?.check.issues ?? [])
      .map((issue) => issue.code)
      .filter((code) => code.startsWith('formula/ref-'));
  });
  assert.deepEqual(refCodes, []);
  assert.equal(await page.getByTestId('diagnostic-summary').innerText(), '0 error · 1 warn');
  assert.deepEqual(pageErrors, []);
});
