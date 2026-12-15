/**
 * 列插入 / 删除 e2e：四条验收 + 表尾插列被拒，全部**直读磁盘三件套**。
 *
 * 1. 中间插 2 列 → 每行对齐（连续制表符）、样式列选择器重映射、公式列坐标与列引用重映射；
 * 2. 删中间一列 → 后面左移、样式收缩 / 丢弃、公式重指向正确；
 * 3. 插列 → 保存 → Ctrl+Z → 保存：三个文件字节与操作前完全相同；
 * 4. 删除被公式引用的列 → 命令取消、磁盘零变化、提示点名公式；
 * 5. 插在表尾（at >= 最大列数）→ 拒绝并提示用「末尾加列」。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkWorkbook, createFileSystemStorage } from '@sheetdown/workbook';
import { _electron as electron } from 'playwright';
import { createColumnEditFixtureWorkbook } from './fixture.mjs';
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

async function openFixture(app, page, dir) {
  await app.evaluate(({ dialog }, target) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
  }, dir);
  await page.getByTestId('welcome-open').click();
  await page.getByTestId('sheet-list').waitFor({ timeout: 15_000 });
  await page.waitForFunction(() => window.sheetdownProbe?.sheet() === 'items', null, {
    timeout: 20_000,
  });
  await page.waitForFunction(() => window.sheetdownProbe?.recalc()?.pending === false, null, {
    timeout: 20_000,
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

async function save(page) {
  const before = await page.evaluate(() =>
    window.sheetdown.getSnapshot(window.sheetdownActiveTabId),
  );
  if ((before?.dirty?.length ?? 0) === 0) {
    await pressShortcut(page, 's');
    await page.waitForTimeout(200);
    return;
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await pressShortcut(page, 's');
    try {
      await waitForSnapshot(
        page,
        (snapshot) => Array.isArray(snapshot?.dirty) && snapshot.dirty.length === 0,
        attempt === 0 ? 8_000 : 20_000,
      );
      await page.waitForFunction(
        () => document.querySelector('[data-testid="status"]')?.textContent?.includes('已保存'),
        null,
        { timeout: 8_000 },
      );
      return;
    } catch (error) {
      if (attempt === 1) throw error;
    }
  }
}

/** 夹具列宽：A=120、B/C=90、D=96；行头约 46。在选区内的某一列上右键。 */
function columnX(colIndex) {
  const widths = [120, 90, 90, 96];
  let x = 46;
  for (let index = 0; index < colIndex; index += 1) x += widths[index] ?? 96;
  return x + Math.floor((widths[colIndex] ?? 96) / 2);
}

async function menuColumnAction(page, command, colIndex) {
  await page.getByTestId('grid').click({
    button: 'right',
    position: { x: columnX(colIndex), y: 60 },
  });
  await page.getByTestId('grid-context-menu').waitFor({ timeout: 10_000 });
  await page.getByTestId(`menu-${command}`).click();
  await page.getByTestId('grid-context-menu').waitFor({ state: 'detached', timeout: 10_000 });
}

test('中间插 2 列：data.tsv 每行对齐、style.css 列选择器、formula.tsv 列坐标都对', async (t) => {
  const fixture = await createColumnEditFixtureWorkbook();
  t.after(() => fixture.cleanup());
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);

  // 选中 B、C 两列 → 右键"在左侧插入列"：在 B 前插 2 列
  assert.equal(await probe(page, 'selectColumns', 1, 2), true);
  await menuColumnAction(page, 'sheet.insert-columns-left', 1);
  await waitForSnapshot(
    page,
    (snapshot) => snapshot.sheets.find((sheet) => sheet.dir === 'items')?.extent?.cols === 6,
  );
  await save(page);

  assert.equal(
    await fixture.dataText(),
    [
      'id\t\t\tname\tval\tdouble',
      '1\t\t\t史莱姆\t10\t20',
      '2\t\t\t哥布林\t20\t40',
      '3\t\t\t哥布林王\t30\t60',
      '',
    ].join('\n'),
  );
  assert.equal(
    await fixture.styleText(),
    `${[
      'A:A { width: 120 }',
      'D:E { width: 90 }',
      '2:4 { height: 30 }',
      'D2 { italic }',
      'E2 { bold }',
      'A1:F4 { bg: #FFFFFF }',
    ].join('\n')}\n`,
  );
  assert.equal(
    await fixture.formulaText(),
    ['E2\t=A2*10', 'F2\t=E2*2', 'E3\t=A3*10', 'E4\t=A4*10', ''].join('\n'),
  );
  const report = await checkWorkbook(createFileSystemStorage(), fixture.dir);
  assert.equal(report.summary.errors, 0, JSON.stringify(report.issues));
  const selection = await page.evaluate(() => window.sheetdownProbe.selection());
  assert.ok(selection !== null && selection.col === 1, JSON.stringify(selection));
  assert.deepEqual(pageErrors, []);
});

test('删中间一列：后面左移、样式收缩 / 丢弃、公式列坐标与引用重指向', async (t) => {
  const fixture = await createColumnEditFixtureWorkbook();
  t.after(() => fixture.cleanup());
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);

  assert.equal(await probe(page, 'selectColumns', 1, 1), true);
  await menuColumnAction(page, 'sheet.delete-columns', 1);
  await waitForSnapshot(
    page,
    (snapshot) => snapshot.sheets.find((sheet) => sheet.dir === 'items')?.extent?.cols === 3,
  );
  await save(page);

  assert.equal(
    await fixture.dataText(),
    ['id\tval\tdouble', '1\t10\t20', '2\t20\t40', '3\t30\t60', ''].join('\n'),
  );
  assert.equal(
    await fixture.styleText(),
    `${[
      'A:A { width: 120 }',
      'B:B { width: 90 }',
      '2:4 { height: 30 }',
      'B2 { bold }',
      'A1:C4 { bg: #FFFFFF }',
    ].join('\n')}\n`,
  );
  assert.equal(
    await fixture.formulaText(),
    ['B2\t=A2*10', 'C2\t=B2*2', 'B3\t=A3*10', 'B4\t=A4*10', ''].join('\n'),
  );
  const report = await checkWorkbook(createFileSystemStorage(), fixture.dir);
  assert.equal(report.summary.errors, 0, JSON.stringify(report.issues));
  assert.deepEqual(pageErrors, []);
});

test('插列 → 保存 → Ctrl+Z → 保存：三个文件字节与操作前完全相同', async (t) => {
  // 带上一条跨过插入点的整列区间公式（=COUNTA(A1:B1)）：插列时展开，撤销要把原文爻回去。
  const fixture = await createColumnEditFixtureWorkbook({ rangeFormula: true });
  t.after(() => fixture.cleanup());
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);
  const before = await fixture.bytes();

  assert.equal(await probe(page, 'insertColumns', 1, 2), true);
  await waitForSnapshot(
    page,
    (snapshot) => snapshot.sheets.find((sheet) => sheet.dir === 'items')?.extent?.cols === 6,
  );
  await save(page);

  await page.getByTestId('grid').click({ position: { x: 40, y: 40 } });
  await pressShortcut(page, 'z');
  await waitForSnapshot(
    page,
    (snapshot) => snapshot.sheets.find((sheet) => sheet.dir === 'items')?.extent?.cols === 4,
  );
  await save(page);

  const after = await fixture.bytes();
  assert.deepEqual(after.data, before.data, 'data.tsv 字节必须与插入前完全相同');
  assert.deepEqual(after.style, before.style, 'style.css 字节必须与插入前完全相同');
  assert.deepEqual(after.formula, before.formula, 'formula.tsv 字节必须与插入前完全相同');
  assert.deepEqual(pageErrors, []);
});

test('删除被公式引用的列：命令取消、磁盘零变化、提示点名公式', async (t) => {
  const fixture = await createColumnEditFixtureWorkbook({ referencingColB: true });
  t.after(() => fixture.cleanup());
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);
  const before = await fixture.bytes();

  assert.equal(await probe(page, 'selectColumns', 1, 1), true);
  await menuColumnAction(page, 'sheet.delete-columns', 1);
  await page.waitForFunction(
    () => document.querySelector('[data-testid="status"]')?.textContent?.includes('items!D4'),
    null,
    { timeout: 15_000 },
  );
  const status = await page.getByTestId('status').innerText();
  assert.match(status, /items!D4/u, `提示要点名公式坐标：${status}`);
  assert.match(status, /=COUNTA\(B1:B4\)/u, `提示要点名公式原文：${status}`);
  assert.match(status, /B1:B4/u, `提示要点名被引用的列：${status}`);

  const snapshot = await page.evaluate(() =>
    window.sheetdown.getSnapshot(window.sheetdownActiveTabId),
  );
  assert.equal(snapshot.sheets.find((sheet) => sheet.dir === 'items')?.extent?.cols, 4);
  assert.equal(snapshot.dirty.length, 0, '拒单不产生任何 dirty');
  const after = await fixture.bytes();
  assert.deepEqual(after.data, before.data);
  assert.deepEqual(after.style, before.style);
  assert.deepEqual(after.formula, before.formula);
  assert.deepEqual(pageErrors, []);
});

test('插在表尾被拒：命令取消、磁盘零变化、提示用「末尾加列」', async (t) => {
  const fixture = await createColumnEditFixtureWorkbook();
  t.after(() => fixture.cleanup());
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);
  const before = await fixture.bytes();

  assert.equal(await probe(page, 'selectColumns', 3, 1), true);
  await menuColumnAction(page, 'sheet.insert-columns-right', 3);
  await page.waitForFunction(
    () => document.querySelector('[data-testid="status"]')?.textContent?.includes('末尾加列'),
    null,
    { timeout: 15_000 },
  );
  const status = await page.getByTestId('status').innerText();
  assert.match(status, /末尾加列/u, `提示要说清用「末尾加列」：${status}`);
  assert.match(status, /尾随空列/u, `提示要说明尾随空列不可表达：${status}`);

  const snapshot = await page.evaluate(() =>
    window.sheetdown.getSnapshot(window.sheetdownActiveTabId),
  );
  assert.equal(snapshot.sheets.find((sheet) => sheet.dir === 'items')?.extent?.cols, 4);
  assert.equal(snapshot.dirty.length, 0);
  const after = await fixture.bytes();
  assert.deepEqual(after.data, before.data);
  assert.deepEqual(after.style, before.style);
  assert.deepEqual(after.formula, before.formula);
  assert.deepEqual(pageErrors, []);
});
