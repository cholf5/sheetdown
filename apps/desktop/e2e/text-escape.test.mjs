/**
 * 前导 `'` 的文本输入 e2e：**Excel 口径的键盘转义**，四条验收都直读磁盘。
 *
 * 1. 敲 `'=A2*2` → `data.tsv` 里就是 `=A2*2`、`formula.tsv` 没有条目、屏幕上是文本不是 200；
 * 2. 敲 `''abc` → `data.tsv` 里是 `'abc`；
 * 3. 敲 `=A2*2`（不带引号）→ 仍然是公式：`formula.tsv` 有条目、值算出来是 200；
 * 4. 文本转义后 `Ctrl+Z` → 保存后磁盘字节回到输入前，且只交出一笔事务；
 * 另加一条：`'123` / `'+1` 这类数字写法落成文本（`data.tsv` 里带引号），`'=A2*`（写不对的公式写法）
 * 带引号后是文本、不被公式闸门拒绝。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkWorkbook, createFileSystemStorage } from '@sheetdown/workbook';
import { _electron as electron } from 'playwright';
import { createFormulaEditFixtureWorkbook } from './fixture.mjs';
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
  await page.getByTestId('welcome').waitFor({ timeout: 40_000 });
  return { app, page, pageErrors };
}

async function waitFor(page, predicate, arg = null, timeout = 40_000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (await page.evaluate(predicate, arg)) return;
    await page.waitForTimeout(100);
  }
  throw new Error('等待超时');
}

async function save(page) {
  await waitFor(
    page,
    async () => {
      const snapshot = await window.sheetdown.getSnapshot(window.sheetdownActiveTabId);
      return (snapshot?.dirty?.length ?? 0) > 0;
    },
    null,
    3_000,
  ).catch(() => undefined);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await pressShortcut(page, 's');
    try {
      await waitFor(
        page,
        async () => {
          const snapshot = await window.sheetdown.getSnapshot(window.sheetdownActiveTabId);
          return Array.isArray(snapshot?.dirty) && snapshot.dirty.length === 0;
        },
        null,
        attempt === 0 ? 8_000 : 20_000,
      );
      return;
    } catch (error) {
      if (attempt === 1) throw error;
    }
  }
}

async function openWorkbook(app, page, dir) {
  await app.evaluate(({ dialog }, target) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
  }, dir);
  await page.getByTestId('welcome-open').click();
  await page.getByTestId('sheet-list').waitFor({ timeout: 40_000 });
  await page.waitForFunction(() => window.sheetdownProbe?.sheet() === 'calc', null, {
    timeout: 40_000,
  });
  await page.waitForFunction(() => window.sheetdownProbe?.recalc()?.pending === false, null, {
    timeout: 40_000,
  });
  await page.getByTestId('grid').click({ position: { x: 40, y: 40 } });
  await page.waitForFunction(() => document.activeElement?.tagName === 'DIV', null, {
    timeout: 10_000,
  });
}

async function typeInto(page, a1, text) {
  await page.getByTestId('grid').click({ position: { x: 40, y: 40 } });
  await page.evaluate((target) => window.sheetdownProbe.select(target), a1);
  await page.waitForFunction(() => document.activeElement?.tagName === 'DIV', null, {
    timeout: 10_000,
  });
  await page.keyboard.type(text);
  await page.keyboard.press('Enter');
}

function closeGuard(app) {
  return app
    .evaluate(({ dialog }) => {
      dialog.showMessageBoxSync = () => 1;
    })
    .catch(() => undefined);
}

test("敲 '=A2*2 → data.tsv 就是 =A2*2、无公式条目、屏幕上是文本", async (t) => {
  const fixture = await createFormulaEditFixtureWorkbook();
  t.after(() => fixture.cleanup());
  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeGuard(app);
    await app.close();
  });

  await openWorkbook(app, page, fixture.dir);
  await typeInto(page, 'C2', "'=A2*2");
  await waitFor(page, async () => {
    const snapshot = await window.sheetdown.getSnapshot(window.sheetdownActiveTabId);
    const cell = snapshot.sheets?.[0]?.data?.[1]?.[2];
    return cell?.kind === 'text' && cell.value === '=A2*2';
  });
  // 屏幕上是文本原文，不是公式算出来的 200
  assert.equal(await page.evaluate(() => window.sheetdownProbe.cell('C2')), '=A2*2');
  assert.equal(await page.evaluate(() => window.sheetdownProbe.formula('C2')), '');
  assert.equal(await page.evaluate(() => window.sheetdownProbe.cellType('C2')), 'text');

  await save(page);
  assert.match(await fixture.dataText(), /^100\tkeep\t=A2\*2$/mu);
  assert.equal(await fixture.formulaText(), null, 'formula.tsv 不该有公式条目');
  const report = await checkWorkbook(createFileSystemStorage(), fixture.dir);
  assert.equal(report.summary.errors, 0, JSON.stringify(report.issues));
  assert.deepEqual(pageErrors, []);
});

test("敲 ''abc → data.tsv 里是 'abc", async (t) => {
  const fixture = await createFormulaEditFixtureWorkbook();
  t.after(() => fixture.cleanup());
  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeGuard(app);
    await app.close();
  });

  await openWorkbook(app, page, fixture.dir);
  await typeInto(page, 'C2', "''abc");
  await waitFor(page, async () => {
    const snapshot = await window.sheetdown.getSnapshot(window.sheetdownActiveTabId);
    const cell = snapshot.sheets?.[0]?.data?.[1]?.[2];
    return cell?.kind === 'text' && cell.value === "'abc";
  });

  await save(page);
  assert.match(await fixture.dataText(), /^100\tkeep\t'abc$/mu);
  assert.equal(await fixture.formulaText(), null);
  assert.deepEqual(pageErrors, []);
});

test('敲 =A2*2（不带引号）→ 仍然是公式：有条目、值算出来了', async (t) => {
  const fixture = await createFormulaEditFixtureWorkbook();
  t.after(() => fixture.cleanup());
  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeGuard(app);
    await app.close();
  });

  await openWorkbook(app, page, fixture.dir);
  await typeInto(page, 'C2', '=A2*2');
  await page.waitForFunction(() => window.sheetdownProbe.cell('C2') === 200, null, {
    timeout: 40_000,
  });
  await waitFor(page, async () => {
    const snapshot = await window.sheetdown.getSnapshot(window.sheetdownActiveTabId);
    const formula = snapshot.sheets?.[0]?.formulas?.find(
      (entry) => entry.coordinate.row === 2 && entry.coordinate.col === 3,
    );
    return formula?.source === '=A2*2';
  });

  await save(page);
  assert.match(await fixture.dataText(), /^100\tkeep\t200$/mu);
  assert.equal(await fixture.formulaText(), 'C2\t=A2*2\n');
  assert.deepEqual(pageErrors, []);
});

test('文本转义后 Ctrl+Z → 保存后磁盘字节回到输入前，且只交出一笔事务', async (t) => {
  const fixture = await createFormulaEditFixtureWorkbook();
  t.after(() => fixture.cleanup());
  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeGuard(app);
    await app.close();
  });

  await openWorkbook(app, page, fixture.dir);
  const beforeData = await fixture.dataText();
  const beforeTransactions = await page.evaluate(() => window.sheetdownProbe.transactions());

  await typeInto(page, 'C2', "'=A2*2");
  await waitFor(page, async () => {
    const snapshot = await window.sheetdown.getSnapshot(window.sheetdownActiveTabId);
    const cell = snapshot.sheets?.[0]?.data?.[1]?.[2];
    return cell?.kind === 'text' && cell.value === '=A2*2';
  });
  assert.equal(
    await page.evaluate(() => window.sheetdownProbe.transactions()),
    beforeTransactions + 1,
    '一次文本输入 = 一笔事务',
  );
  await save(page);
  assert.notEqual(await fixture.dataText(), beforeData, '保存后磁盘应该变了');

  await page.getByTestId('grid').click({ position: { x: 40, y: 40 } });
  await page.evaluate(() => window.sheetdownProbe.select('C2'));
  await pressShortcut(page, 'z');
  await waitFor(page, async () => {
    const snapshot = await window.sheetdown.getSnapshot(window.sheetdownActiveTabId);
    const cell = snapshot.sheets?.[0]?.data?.[1]?.[2];
    return cell === undefined || (cell.kind === 'text' && cell.value === '');
  });
  await save(page);
  assert.equal(await fixture.dataText(), beforeData, 'data.tsv 字节必须与输入前完全相同');
  assert.equal(await fixture.formulaText(), null);
  assert.equal(await page.evaluate(() => window.sheetdownProbe.engineUndoDepth()), 0);
  assert.deepEqual(pageErrors, []);
});

test("数字写法与写不对的公式写法加了 ' → 都是文本（'123 / '+1 / '=A2*）", async (t) => {
  const fixture = await createFormulaEditFixtureWorkbook();
  t.after(() => fixture.cleanup());
  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeGuard(app);
    await app.close();
  });

  await openWorkbook(app, page, fixture.dir);
  await typeInto(page, 'C2', "'123");
  await waitFor(page, async () => {
    const snapshot = await window.sheetdown.getSnapshot(window.sheetdownActiveTabId);
    const cell = snapshot.sheets?.[0]?.data?.[1]?.[2];
    return cell?.kind === 'text' && cell.value === '123';
  });
  await typeInto(page, 'C3', "'+1");
  await waitFor(page, async () => {
    const snapshot = await window.sheetdown.getSnapshot(window.sheetdownActiveTabId);
    const cell = snapshot.sheets?.[0]?.data?.[2]?.[2];
    return cell?.kind === 'text' && cell.value === '+1';
  });
  await typeInto(page, 'A2', "'=A2*");
  await waitFor(page, async () => {
    const snapshot = await window.sheetdown.getSnapshot(window.sheetdownActiveTabId);
    const cell = snapshot.sheets?.[0]?.data?.[1]?.[0];
    return cell?.kind === 'text' && cell.value === '=A2*';
  });
  assert.equal(await page.evaluate(() => window.sheetdownProbe.formula('A2')), '');
  // 数字 50 上敲 '50：字面量一样，但类型从 number 变成 text —— 仍要交事务写进 "50"
  await typeInto(page, 'A3', "'50");
  await waitFor(page, async () => {
    const snapshot = await window.sheetdown.getSnapshot(window.sheetdownActiveTabId);
    const cell = snapshot.sheets?.[0]?.data?.[2]?.[0];
    return cell?.kind === 'text' && cell.value === '50';
  });

  await save(page);
  assert.match(await fixture.dataText(), /^=A2\*\tkeep\t"123"$/mu);
  assert.match(await fixture.dataText(), /^"50"\tother\t"\+1"$/mu);
  assert.equal(await fixture.formulaText(), null);
  assert.deepEqual(pageErrors, []);
});

test('转义文本覆盖公式格 → 同一笔里值变文本、formula.tsv 条目被删', async (t) => {
  const fixture = await createFormulaEditFixtureWorkbook({
    formulas: [{ coordinate: { row: 2, col: 3 }, source: '=A2*2' }],
    rows: [
      ['v', 'w', 'note'],
      [100, 'keep', 200],
      [50, 'other', ''],
    ],
  });
  t.after(() => fixture.cleanup());
  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeGuard(app);
    await app.close();
  });

  await openWorkbook(app, page, fixture.dir);
  await typeInto(page, 'C2', "'=A2*2");
  await waitFor(page, async () => {
    const snapshot = await window.sheetdown.getSnapshot(window.sheetdownActiveTabId);
    const cell = snapshot.sheets?.[0]?.data?.[1]?.[2];
    return (
      cell?.kind === 'text' &&
      cell.value === '=A2*2' &&
      (snapshot.sheets?.[0]?.formulas?.length ?? 0) === 0
    );
  });
  assert.equal(await page.evaluate(() => window.sheetdownProbe.cell('C2')), '=A2*2');
  assert.equal(await page.evaluate(() => window.sheetdownProbe.formula('C2')), '');

  await save(page);
  assert.match(await fixture.dataText(), /^100\tkeep\t=A2\*2$/mu);
  assert.equal(await fixture.formulaText(), null, 'formula.tsv 条目应被删掉');
  const report = await checkWorkbook(createFileSystemStorage(), fixture.dir);
  assert.equal(report.summary.errors, 0, JSON.stringify(report.issues));
  assert.deepEqual(pageErrors, []);
});

test("粘贴 'abc 不做引号转义：存成字面值 'abc", async (t) => {
  const fixture = await createFormulaEditFixtureWorkbook();
  t.after(() => fixture.cleanup());
  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeGuard(app);
    await app.close();
  });

  await openWorkbook(app, page, fixture.dir);
  await page.evaluate(() => window.sheetdownProbe.select('C2'));
  await page.waitForTimeout(200);
  await page.evaluate(() => {
    const data = new DataTransfer();
    data.setData('text/plain', "'abc");
    const target = document.activeElement ?? document.body;
    target.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
    );
  });
  await waitFor(page, async () => {
    const snapshot = await window.sheetdown.getSnapshot(window.sheetdownActiveTabId);
    const cell = snapshot.sheets?.[0]?.data?.[1]?.[2];
    return cell?.kind === 'text' && cell.value === "'abc";
  });

  await save(page);
  assert.match(await fixture.dataText(), /^100\tkeep\t'abc$/mu);
  assert.equal(await fixture.formulaText(), null);
  assert.deepEqual(pageErrors, []);
});
