/**
 * 实时诊断 e2e：面板要跟着**当前编辑内容**走，不必先保存。
 *
 * 四条用例与验收口径一一对应：
 * 1. 打开合规书 → 改一格违反 schema → **不保存**就能看到该条，点击能定位；
 * 2. `Ctrl+Z` 撤销回合规值 → 诊断即时消失（回到磁盘诊断）；
 * 3. 把公式改到不存在的表 → 不保存就看到 `ref-sheet-missing`；
 * 4. 保存后诊断与保存前一致，且没有重复项。
 *
 * 所有断言都直读磁盘核对"确实还没写"。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright';
import { createLiveDiagnosticsFixtureWorkbook } from './fixture.mjs';
import { pressShortcut } from './shortcuts.mjs';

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
  await page.getByTestId(`sheet-${sheet}`).waitFor({ timeout: 30_000 });
  await page.getByTestId(`sheet-${sheet}`).click();
  await page.waitForFunction((target) => window.sheetdownProbe?.sheet() === target, sheet, {
    timeout: 30_000,
  });
  await page.waitForFunction(() => window.sheetdownProbe?.recalc()?.pending === false, null, {
    timeout: 30_000,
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

/** 轮询异步判据（`waitForFunction` 不会等 Promise）。 */
async function waitFor(page, predicate, arg = null, timeout = 30_000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (await page.evaluate(predicate, arg)) return;
    await page.waitForTimeout(100);
  }
  throw new Error('等待超时');
}

function waitForDirty(page, dirty) {
  return waitFor(
    page,
    async (expected) => {
      const snapshot = await window.sheetdown.getSnapshot(window.sheetdownActiveTabId);
      return expected ? (snapshot?.dirty?.length ?? 0) > 0 : (snapshot?.dirty?.length ?? 0) === 0;
    },
    dirty,
  );
}

async function waitForCheckSource(page, source) {
  return waitFor(
    page,
    async (expected) =>
      (await window.sheetdown.getSnapshot(window.sheetdownActiveTabId))?.checkSource === expected,
    source,
  );
}

async function saveAndWait(page) {
  await pressShortcut(page, 's');
  await waitForDirty(page, false);
}

const sourceBadge = (page) => page.locator('[data-testid="diagnostic-source"]');
const schemaMismatch = (page) =>
  page.locator('[data-testid="diagnostics"] [data-code="schema/type-mismatch"]');

test('改一格违反 schema：不保存就在面板看到，点击能定位', async (t) => {
  const fixture = await createLiveDiagnosticsFixtureWorkbook();
  t.after(() => fixture.cleanup());
  const { app, page, pageErrors } = await launch();
  t.after(() => closeApp(app));

  await openWorkbook(app, page, fixture.dir, 'items');
  const diskBefore = await fixture.itemsData();

  assert.equal(await sourceBadge(page).count(), 0, '干净时面板是磁盘诊断，不该有未保存标签');
  assert.equal(await schemaMismatch(page).count(), 0);

  await typeInto(page, 'A2', 'oops');
  await schemaMismatch(page).first().waitFor({ timeout: 15_000 });
  assert.equal(await schemaMismatch(page).count(), 1);
  assert.equal(await sourceBadge(page).getAttribute('data-source'), 'memory');
  assert.match(await schemaMismatch(page).innerText(), /items!A2/u);
  await waitForCheckSource(page, 'memory');

  // 直读磁盘：没保存，字节必须没变
  assert.equal(await fixture.itemsData(), diskBefore, '不保存就不该写盘');

  // 先把选区挪开，再点诊断：跳转必须落回 A2
  await page.getByTestId('grid').click({ position: { x: 40, y: 40 } });
  await page.evaluate(() => window.sheetdownProbe.select('B2'));
  await schemaMismatch(page).click();
  await page.waitForFunction(() => window.sheetdownProbe.selection()?.a1 === 'A2', null, {
    timeout: 10_000,
  });
  assert.deepEqual(pageErrors, []);
});

test('Ctrl+Z 撤销回合规值：诊断即时消失，回到磁盘诊断', async (t) => {
  const fixture = await createLiveDiagnosticsFixtureWorkbook();
  t.after(() => fixture.cleanup());
  const { app, page, pageErrors } = await launch();
  t.after(() => closeApp(app));

  await openWorkbook(app, page, fixture.dir, 'items');
  const diskBefore = await fixture.itemsData();

  await typeInto(page, 'A2', 'oops');
  await schemaMismatch(page).first().waitFor({ timeout: 15_000 });
  await waitForDirty(page, true);

  await page.getByTestId('grid').click({ position: { x: 40, y: 40 } });
  await pressShortcut(page, 'z');

  await page.waitForFunction(
    () =>
      document.querySelectorAll('[data-testid="diagnostics"] [data-code="schema/type-mismatch"]')
        .length === 0,
    null,
    { timeout: 15_000 },
  );
  await page.waitForFunction(
    () => document.querySelector('[data-testid="diagnostic-source"]') === null,
    null,
    { timeout: 15_000 },
  );
  await waitForCheckSource(page, 'disk');
  await waitForDirty(page, false);
  assert.equal(await fixture.itemsData(), diskBefore);
  assert.deepEqual(pageErrors, []);
});

test('公式改到不存在的表：不保存就看到 ref-sheet-missing，磁盘不变', async (t) => {
  const fixture = await createLiveDiagnosticsFixtureWorkbook();
  t.after(() => fixture.cleanup());
  const { app, page, pageErrors } = await launch();
  t.after(() => closeApp(app));

  await openWorkbook(app, page, fixture.dir, 'calc');
  const diskFormula = await fixture.calcFormula();
  assert.equal(diskFormula, 'B2\t=items!B2\n');

  await typeInto(page, 'B2', '=Missing!A1');
  const missing = page.locator(
    '[data-testid="diagnostics"] [data-code="formula/ref-sheet-missing"]',
  );
  await missing.first().waitFor({ timeout: 15_000 });
  assert.equal(await missing.count(), 1);
  assert.equal(await missing.getAttribute('data-jump-sheet'), 'Missing');
  assert.equal(await sourceBadge(page).getAttribute('data-source'), 'memory');
  await waitForCheckSource(page, 'memory');

  assert.equal(await fixture.calcFormula(), diskFormula, '不保存就不该写 formula.tsv');
  assert.deepEqual(pageErrors, []);
});

test('保存后诊断与保存前一致，且没有重复项', async (t) => {
  const fixture = await createLiveDiagnosticsFixtureWorkbook();
  t.after(() => fixture.cleanup());
  const { app, page, pageErrors } = await launch();
  t.after(() => closeApp(app));

  await openWorkbook(app, page, fixture.dir, 'items');
  await typeInto(page, 'A2', 'oops');
  await schemaMismatch(page).first().waitFor({ timeout: 15_000 });
  await waitForCheckSource(page, 'memory');

  const before = await page.evaluate(async () => {
    const snapshot = await window.sheetdown.getSnapshot(window.sheetdownActiveTabId);
    return snapshot.check.issues
      .filter((issue) => issue.code === 'schema/type-mismatch')
      .map((issue) => [issue.code, issue.file, issue.sheet, issue.row, issue.col, issue.message]);
  });
  assert.equal(before.length, 1);

  await saveAndWait(page);
  await waitForCheckSource(page, 'disk');
  assert.equal(await sourceBadge(page).count(), 0, '保存后不该再标"基于未保存内容"');

  const after = await page.evaluate(async () => {
    const snapshot = await window.sheetdown.getSnapshot(window.sheetdownActiveTabId);
    const keys = snapshot.check.issues.map(
      (issue) =>
        `${issue.code}|${issue.file}|${issue.sheet ?? ''}|${issue.row ?? ''}|${issue.col ?? ''}|${issue.message}`,
    );
    return {
      issues: snapshot.check.issues,
      duplicates: keys.filter((key, index) => keys.indexOf(key) !== index),
      mismatch: snapshot.check.issues
        .filter((issue) => issue.code === 'schema/type-mismatch')
        .map((issue) => [issue.code, issue.file, issue.sheet, issue.row, issue.col, issue.message]),
    };
  });

  assert.deepEqual(after.mismatch, before, '保存前后同一条诊断必须一致');
  assert.deepEqual(after.duplicates, [], '同一个问题不能出现两遍');
  assert.match(await fixture.itemsData(), /oops/u, '保存后磁盘才有这一格');
  assert.deepEqual(pageErrors, []);
});
