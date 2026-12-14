/**
 * 导入 / 导出 e2e：**一只现造的 xlsx，走完"导入 → 改 → 导"整条链**。
 *
 * 四条断言与验收口径一一对应：
 * 1. 导入 → **新窗口**出现、侧栏 2 张表、首个单元格正确、丢弃摘要提到合并单元格；
 *    当前窗口仍是空状态（导入没盖住它），新窗口的标题/侧栏/诊断与普通打开一致。
 * 2. 改一格不保存就导出 → 弹的是"先保存"，**连目标文件都不选**；取消保存则一个文件都不生成。
 * 3. 确认保存后再导出 → xlsx 存在；导回另一个新目录后表名 / 值 / 公式逐格相等。
 * 4. 目标文件已存在 → 默认拒绝、原字节不变；显式确认后才覆盖。
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { numberCell } from '@sheetdown/model';
import { createFileSystemStorage, openWorkbook, writeWorkbook } from '@sheetdown/workbook';
import { importXlsxFile } from '@sheetdown/xlsx';
import { _electron as electron } from 'playwright';
import { createXlsxFixture } from './fixture.mjs';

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

/** 选中一个格子并真的键入一段文字（走 Univer 的编辑流程，不直接改模型）。 */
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

test('导入 → 新窗口 → 改格 → 导出（先存后导 / 拒覆盖 / 往返一致）', async (t) => {
  const xlsx = await createXlsxFixture();
  const outRoot = await mkdtemp(path.join(tmpdir(), 'sheetdown-export-e2e-'));
  t.after(async () => {
    await xlsx.cleanup();
    await rm(outRoot, { recursive: true, force: true });
  });

  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    // 关窗守卫会问"确定丢吗"；一律选"放弃改动"，否则 app.close() 会被拦下。
    await app
      .evaluate(({ dialog }) => {
        dialog.showMessageBoxSync = () => 1;
      })
      .catch(() => undefined);
    await app.close();
  });

  // 原生选文件框没法脚本化：按 properties 区分"选 xlsx"与"选父目录"
  await app.evaluate(
    ({ dialog }, { file, parent }) => {
      dialog.showOpenDialog = async (...args) => {
        const options = args.length > 1 ? args[1] : args[0];
        const paths = options.properties?.includes('openDirectory') ? [parent] : [file];
        return { canceled: false, filePaths: paths };
      };
    },
    { file: xlsx.file, parent: outRoot },
  );

  /* ---------------------------------------------------------- 1. 导入 */
  const newWindow = app.waitForEvent('window');
  await page.getByTestId('import-xlsx').click();
  await page.getByTestId('import-prompt').waitFor({ timeout: 15_000 });
  assert.equal(
    await page.getByTestId('import-name').inputValue(),
    'fixture-orders',
    '目录名默认取文件名去扩展名',
  );
  await page.getByTestId('import-submit').click();

  const page2 = await newWindow;
  const page2Errors = [];
  page2.on('pageerror', (error) => page2Errors.push(error.message));

  await page2.getByTestId('sheet-list').waitFor({ timeout: 30_000 });
  const dirs = await page2
    .locator('[data-sheet-dir]')
    .evaluateAll((elements) => elements.map((element) => element.getAttribute('data-sheet-dir')));
  assert.deepEqual(dirs, ['orders', 'people'], '侧栏应该有两张表');

  await page2.getByTestId('sheet-orders').click();
  await page2.waitForFunction(() => window.sheetdownProbe?.sheet() === 'orders', null, {
    timeout: 15_000,
  });
  assert.equal(await page2.evaluate(() => window.sheetdownProbe.cell('A1')), 'id');

  // 丢弃摘要：一行摘要，提到合并单元格；明细默认收起，点"查看详情"才展开
  const discardLine = await page2.getByTestId('discard-line').innerText();
  assert.match(discardLine, /合并单元格/u, `丢弃摘要要提到合并单元格：${discardLine}`);
  assert.equal(await page2.getByTestId('discard-items').count(), 0, '明细默认不展开');
  await page2.getByTestId('discard-details').click();
  await page2.getByTestId('discard-items').waitFor({ timeout: 10_000 });

  // 新窗口与普通打开完全一致；当前窗口还是空状态（导入没盖住任何 workbook）
  const titles = await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().map((win) => win.getTitle()),
  );
  assert.ok(titles.includes('fixture-orders — Sheetdown'), `新窗口标题不对：${titles.join(' / ')}`);
  assert.equal(await page2.getByTestId('diagnostics').count(), 1);
  assert.equal(await page.getByTestId('welcome').count(), 1, '发起导入的窗口不应该被占用');

  /* ------------------------------------------- 2. 脏着导出：先保存，可取消 */
  const notWritten = path.join(outRoot, 'should-not-exist.xlsx');
  await app.evaluate(({ dialog }, target) => {
    globalThis.__messages = [];
    globalThis.__saveDialogs = 0;
    dialog.showMessageBoxSync = (...args) => {
      const options = args.at(-1);
      globalThis.__messages.push(options.message);
      return 0; // 取消
    };
    dialog.showSaveDialog = async () => {
      globalThis.__saveDialogs += 1;
      return { canceled: false, filePath: target };
    };
  }, notWritten);

  await typeInto(page2, 'A2', '100');
  await page2.getByTestId('dirty-badge').waitFor({ timeout: 15_000 });
  await page2.getByTestId('export-xlsx').click();
  await page2.waitForFunction(
    () => document.querySelector('[data-testid="status"]')?.textContent?.includes('不导出'),
    null,
    { timeout: 15_000 },
  );
  assert.equal(existsSync(notWritten), false, '取消"先保存"时不能生成任何文件');
  assert.equal(
    await app.evaluate(() => globalThis.__saveDialogs),
    0,
    '弹的必须是"先保存"，不该走到选目标文件',
  );
  assert.match(
    await app.evaluate(() => globalThis.__messages.join('|')),
    /未保存/u,
    '确认框应当说明还有未保存改动',
  );

  /* ---------------------------------------- 3. 保存后导出 + 往返逐格一致 */
  const exported = path.join(outRoot, 'roundtrip.xlsx');
  await app.evaluate(({ dialog }, target) => {
    globalThis.__saveDialogs = 0;
    dialog.showMessageBoxSync = () => 1; // 保存并导出
    dialog.showSaveDialog = async () => {
      globalThis.__saveDialogs += 1;
      return { canceled: false, filePath: target };
    };
  }, exported);

  await page2.getByTestId('export-xlsx').click();
  await page2.waitForFunction(
    (target) => document.querySelector('[data-testid="status"]')?.textContent?.includes(target),
    exported,
    { timeout: 30_000 },
  );
  assert.equal(existsSync(exported), true, '确认保存后应该生成 xlsx');
  assert.equal(await page2.getByTestId('dirty-badge').count(), 0, '导出前那次保存要真的落盘');

  // 导回另一个新目录：表名 / 值 / 公式逐格相等
  const again = path.join(outRoot, 'again');
  const imported = await importXlsxFile(exported);
  await writeWorkbook(createFileSystemStorage(), again, {
    sheets: imported.sheets.map((sheet) => ({
      name: sheet.name,
      rows: sheet.rows,
      formulas: sheet.formulas,
    })),
  });

  const storage = createFileSystemStorage();
  const summary = (opened) =>
    opened.sheets.map((sheet) => ({
      name: sheet.dir,
      rows: sheet.data,
      formulas: sheet.formulas,
    }));
  const savedBook = await openWorkbook(storage, path.join(outRoot, 'fixture-orders'));
  const reimported = await openWorkbook(storage, again);
  assert.deepEqual(summary(reimported), summary(savedBook));

  const orders = savedBook.sheets.find((sheet) => sheet.dir === 'orders');
  assert.deepEqual(orders.data[1][0], numberCell('100'), '改过的 A2 应当是数字 100');
  assert.deepEqual(orders.formulas, [
    { coordinate: { row: 2, col: 3 }, source: '=A2*10' },
    { coordinate: { row: 3, col: 3 }, source: '=A3*10' },
  ]);

  /* ---------------------------------------------- 4. 目标已存在：默认拒绝 */
  const existing = path.join(outRoot, 'existing.xlsx');
  const original = Buffer.from('not-an-xlsx-yet');
  await writeFile(existing, original);
  await app.evaluate(({ dialog }, target) => {
    globalThis.__messages = [];
    dialog.showMessageBoxSync = (...args) => {
      globalThis.__messages.push(args.at(-1).message);
      return 0; // 默认不覆盖
    };
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: target });
  }, existing);

  await page2.getByTestId('export-xlsx').click();
  await page2.waitForFunction(
    () => document.querySelector('[data-testid="status"]')?.textContent?.includes('没有覆盖'),
    null,
    { timeout: 15_000 },
  );
  assert.deepEqual(await readFile(existing), original, '默认拒绝覆盖：原文件字节必须不变');
  assert.match(await app.evaluate(() => globalThis.__messages.join('|')), /已存在/u);

  await app.evaluate(({ dialog }) => {
    dialog.showMessageBoxSync = () => 1; // 显式确认覆盖
  });
  await page2.getByTestId('export-xlsx').click();
  await page2.waitForFunction(
    (target) => document.querySelector('[data-testid="status"]')?.textContent?.includes(target),
    existing,
    { timeout: 30_000 },
  );
  const overwritten = await readFile(existing);
  assert.notDeepEqual(overwritten, original, '确认后才覆盖');
  assert.deepEqual([...overwritten.subarray(0, 2)], [0x50, 0x4b], '覆盖后是新写的 xlsx（PK）');

  assert.deepEqual(pageErrors, [], '主窗口不应该有未捕获异常');
  assert.deepEqual(page2Errors, [], '导入出来的窗口不应该有未捕获异常');
});
