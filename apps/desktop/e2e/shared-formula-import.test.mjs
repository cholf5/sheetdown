/**
 * 共享公式导入 e2e：现造一只含共享公式（C1 主格 + C2:C5 从属格）与数组公式（D1）的 xlsx。
 *
 * 验收三件事：
 * 1. 导入新窗口打开 `Calc` 表，丢弃报告正好 1 条（数组公式 1 处，位置 Calc!D1）；
 * 2. 从属格 C3 的公式栏显示按偏移重写后的真公式（不是 `=undefined`）；
 * 3. 数组公式没有变成 formula.tsv 条目（导入窗口没有崩溃 / 未捕获异常）。
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright';
import { createSharedFormulaXlsxFixture } from './fixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(here, '..');
const require = createRequire(import.meta.url);

test('导入共享公式 xlsx：报告条数正确，从属格公式栏显示展开后的公式', async (t) => {
  const fixture = await createSharedFormulaXlsxFixture();
  const parentDir = await mkdtemp(path.join(tmpdir(), 'sheetdown-shared-import-e2e-'));
  t.after(async () => {
    await fixture.cleanup();
    await rm(parentDir, { recursive: true, force: true });
  });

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

  await app.evaluate(
    ({ dialog }, { file, parent }) => {
      dialog.showOpenDialog = async (...args) => {
        const options = args.length > 1 ? args[1] : args[0];
        const paths = options.properties?.includes('openDirectory') ? [parent] : [file];
        return { canceled: false, filePaths: paths };
      };
    },
    { file: fixture.file, parent: parentDir },
  );

  const newWindow = app.waitForEvent('window');
  await page.getByTestId('import-xlsx').click();
  await page.getByTestId('import-prompt').waitFor({ timeout: 15_000 });
  assert.equal(await page.getByTestId('import-name').inputValue(), 'fixture-shared');
  await page.getByTestId('import-submit').click();

  const page2 = await newWindow;
  const page2Errors = [];
  page2.on('pageerror', (error) => page2Errors.push(error.message));
  await page2.getByTestId('sheet-list').waitFor({ timeout: 30_000 });
  await page2.getByTestId('sheet-Calc').click();
  await page2.waitForFunction(() => window.sheetdownProbe?.sheet() === 'Calc', null, {
    timeout: 15_000,
  });

  // 丢弃报告：1 条（数组公式 1 处，首个在 Calc!D1）；共享公式正常展开不进去
  const discardLine = await page2.getByTestId('discard-line').innerText();
  assert.match(discardLine, /导入丢弃 1 条（合计 1 处）/u, `丢弃摘要条数不对：${discardLine}`);
  assert.match(discardLine, /数组公式（未导入） 1 处/u, `丢弃摘要要点名数组公式：${discardLine}`);
  await page2.getByTestId('discard-details').click();
  await page2.getByTestId('discard-items').waitFor({ timeout: 10_000 });
  const details = await page2.getByTestId('discard-items').innerText();
  assert.match(details, /Calc!D1/u, `丢弃明细要给出位置：${details}`);

  // 从属格 C3：公式栏显示按主格偏移重写后的公式
  await page2.evaluate(() => window.sheetdownProbe.select('C3'));
  await page2.waitForFunction(
    () =>
      document.querySelector('[data-testid="formula-bar-input"]')?.value ===
      '=A3*B3+$A$1+SUM($A$1:B3)',
    null,
    { timeout: 10_000 },
  );
  assert.equal(await page2.getByTestId('formula-bar-ref').innerText(), 'C3');
  assert.equal(
    await page2.evaluate(() => window.sheetdownProbe.formula('C3')),
    '=A3*B3+$A$1+SUM($A$1:B3)',
  );
  assert.equal(
    await page2.evaluate(() => window.sheetdownProbe.formula('D1')),
    '',
    '数组公式不应进入公式表',
  );

  assert.deepEqual(pageErrors, [], '主窗口不应该有未捕获异常');
  assert.deepEqual(page2Errors, [], '导入出来的窗口不应该有未捕获异常');
});
