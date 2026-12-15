/**
 * 行插入 / 删除 e2e：四条用例都**直读磁盘三件套**（data.tsv / style.css / formula.tsv）。
 *
 * 1. 在第 2 行前插 2 行 → 值下移 + 空行、样式选择器重映射、公式坐标与引用重映射；
 * 2. 删中间一行 → 后面上移、样式收缩 / 丢弃、公式重指向正确；
 * 3. 插入 → 保存 → Ctrl+Z → 保存：三个文件字节与操作前完全相同；
 * 4. 删除被公式引用的行 → 命令被取消、磁盘零变化、状态栏说清是哪个公式。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkWorkbook, createFileSystemStorage } from '@sheetdown/workbook';
import { _electron as electron } from 'playwright';
import { createRowEditFixtureWorkbook } from './fixture.mjs';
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

/** 在选区内的某一行上右键（点选区外会改选区——与 Excel/Univer 的右键行为一致）。 */
async function menuRowAction(page, command, rowIndex) {
  const y = 60 + Math.max(0, rowIndex - 1) * 26;
  await page.getByTestId('grid').click({ button: 'right', position: { x: 320, y } });
  await page.getByTestId('grid-context-menu').waitFor({ timeout: 10_000 });
  await page.getByTestId(`menu-${command}`).click();
  await page.getByTestId('grid-context-menu').waitFor({ state: 'detached', timeout: 10_000 });
}

test('在第 2 行前插 2 行：data.tsv 行序、style.css 选择器、formula.tsv 坐标都对', async (t) => {
  const fixture = await createRowEditFixtureWorkbook();
  t.after(async () => fixture.cleanup());
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);

  // 选中第 2、3 两行（0 起算 1 起、2 行）→ 右键"在上方插入行": 在第 2 行前插 2 行
  assert.equal(await probe(page, 'selectRows', 1, 2), true);
  await menuRowAction(page, 'sheet.insert-rows-above', 1);
  await waitForSnapshot(
    page,
    (snapshot) => snapshot.sheets.find((sheet) => sheet.dir === 'items')?.extent?.rows === 6,
  );

  await save(page);
  assert.equal(
    await fixture.dataText(),
    'id\tname\tval\n\n\n1\t史莱姆\t10\n2\t哥布林\t20\n3\t哥布林王\t30\t10\n',
  );
  assert.equal(
    await fixture.styleText(),
    `${[
      'A:A { width: 120 }',
      '4:6 { height: 30 }',
      'B4 { bold }',
      'B6 { italic }',
      'A1:D6 { bg: #FFFFFF }',
    ].join('\n')}\n`,
  );
  assert.equal(
    await fixture.formulaText(),
    `${['C4\t=A4*10', 'C5\t=A5*10', 'C6\t=A6*10', 'D6\t=A4*10'].join('\n')}\n`,
  );
  const report = await checkWorkbook(createFileSystemStorage(), fixture.dir);
  assert.equal(report.summary.errors, 0, JSON.stringify(report.issues));
  // 选区形状重建后落在合理位置：不回 A1、不指向已不存在的行
  const selection = await page.evaluate(() => window.sheetdownProbe.selection());
  assert.ok(selection !== null && selection.row === 1, JSON.stringify(selection));
  assert.deepEqual(pageErrors, []);
});

test('删中间一行：后面上移、样式收缩 / 丢弃、公式重指向正确', async (t) => {
  const fixture = await createRowEditFixtureWorkbook();
  t.after(async () => fixture.cleanup());
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);

  assert.equal(await probe(page, 'selectRows', 2, 1), true);
  await menuRowAction(page, 'sheet.delete-rows', 2);
  await waitForSnapshot(
    page,
    (snapshot) => snapshot.sheets.find((sheet) => sheet.dir === 'items')?.extent?.rows === 3,
  );

  await save(page);
  assert.equal(await fixture.dataText(), 'id\tname\tval\n1\t史莱姆\t10\n3\t哥布林王\t30\t10\n');
  assert.equal(
    await fixture.styleText(),
    `${[
      'A:A { width: 120 }',
      '2:3 { height: 30 }',
      'B2 { bold }',
      'B3 { italic }',
      'A1:D3 { bg: #FFFFFF }',
    ].join('\n')}\n`,
  );
  assert.equal(await fixture.formulaText(), 'C2\t=A2*10\nC3\t=A3*10\nD3\t=A2*10\n');
  const report = await checkWorkbook(createFileSystemStorage(), fixture.dir);
  assert.equal(report.summary.errors, 0, JSON.stringify(report.issues));
  assert.deepEqual(pageErrors, []);
});

test('插入 → 保存 → Ctrl+Z → 保存：三个文件字节与操作前完全相同', async (t) => {
  // 带上一条跨过插入点的区间公式（=SUM(A1:A3)）：插入时会展开成 A1:A5，撤销仍必须把原文爻回去。
  const fixture = await createRowEditFixtureWorkbook({ rangeFormula: true });
  t.after(async () => fixture.cleanup());
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);
  const before = await fixture.bytes();

  assert.equal(await probe(page, 'insertRows', 1, 2), true);
  await waitForSnapshot(
    page,
    (snapshot) => snapshot.sheets.find((sheet) => sheet.dir === 'items')?.extent?.rows === 6,
  );
  await save(page);

  await page.getByTestId('grid').click({ position: { x: 40, y: 40 } });
  await pressShortcut(page, 'z');
  await waitForSnapshot(
    page,
    (snapshot) => snapshot.sheets.find((sheet) => sheet.dir === 'items')?.extent?.rows === 4,
  );
  await save(page);

  const after = await fixture.bytes();
  assert.deepEqual(after.data, before.data, 'data.tsv 字节必须与插入前完全相同');
  assert.deepEqual(after.style, before.style, 'style.css 字节必须与插入前完全相同');
  assert.deepEqual(after.formula, before.formula, 'formula.tsv 字节必须与插入前完全相同');
  assert.deepEqual(pageErrors, []);
});

test('删除被公式引用的行：命令被取消、磁盘零变化、提示说清是哪个公式', async (t) => {
  const fixture = await createRowEditFixtureWorkbook();
  t.after(() => fixture.cleanup());
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);
  const before = await fixture.bytes();

  assert.equal(await probe(page, 'selectRows', 1, 1), true);
  await menuRowAction(page, 'sheet.delete-rows', 1);
  await page.waitForFunction(
    () => document.querySelector('[data-testid="status"]')?.textContent?.includes('items!D4'),
    null,
    { timeout: 15_000 },
  );
  const status = await page.getByTestId('status').innerText();
  assert.match(status, /items!D4/u, `提示要点名公式坐标：${status}`);
  assert.match(status, /=A2\*10/u, `提示要点名公式原文：${status}`);
  assert.match(status, /A2/u, `提示要点名被引用的行：${status}`);

  const snapshot = await page.evaluate(() =>
    window.sheetdown.getSnapshot(window.sheetdownActiveTabId),
  );
  assert.equal(snapshot.sheets.find((sheet) => sheet.dir === 'items')?.extent?.rows, 4);
  assert.equal(snapshot.dirty.length, 0, '拒单不产生任何 dirty');
  const after = await fixture.bytes();
  assert.deepEqual(after.data, before.data);
  assert.deepEqual(after.style, before.style);
  assert.deepEqual(after.formula, before.formula);
  assert.deepEqual(pageErrors, []);
});
