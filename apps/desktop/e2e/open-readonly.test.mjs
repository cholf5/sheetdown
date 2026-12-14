/**
 * 桌面壳的第一条 e2e：**打开一个 workbook，看它画出来**。
 *
 * 断言的是三件事，与验收口径一一对应：
 * 1. 侧栏列出三张 sheet，顺序是 `order` 优先（`zzz-notes` 排第一，虽然它名字最后）；
 * 2. 当前 sheet 的已知单元格值（Univer 画在 canvas 上，用只读探针 `window.sheetdownProbe` 读）；
 * 3. 诊断区**原样**显示 `checkWorkbook` 的结果（这里有 fixture 故意种的 `formula/not-verified`）。
 *
 * 外加一条只读断言：在网格上敲字不会改掉任何值。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright';
import { createFixtureWorkbook } from './fixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(here, '..');
const require = createRequire(import.meta.url);

test('打开 workbook：侧栏 / 单元格 / 诊断 / 只读', async (t) => {
  const fixture = await createFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });

  const launched = Date.now();
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [desktopDir, ...(process.platform === 'linux' ? ['--no-sandbox'] : [])],
    cwd: desktopDir,
  });
  t.after(async () => {
    await app.close();
  });

  const page = await app.firstWindow();
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  // 首屏：空状态先出来（还没打开任何 workbook）
  await page.getByTestId('welcome').waitFor({ timeout: 30_000 });
  const firstPaintMs = Date.now() - launched;

  // 原生选目录框没法脚本化，就在主进程里把它换掉
  await app.evaluate(({ dialog }, dir) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] });
  }, fixture.dir);

  await page.getByTestId('welcome-open').click();

  await page.getByTestId('sheet-list').waitFor();
  const dirs = await page
    .locator('[data-sheet-dir]')
    .evaluateAll((elements) => elements.map((element) => element.getAttribute('data-sheet-dir')));
  assert.deepEqual(dirs, ['zzz-notes', 'monsters', 'items'], '侧栏顺序应该 order 优先');

  assert.equal(await page.getByTestId('workbook-title').innerText(), 'fixture-book');

  // 切到 items，读 B2 / B3
  await page.getByTestId('sheet-items').click();
  await page.waitForFunction(() => window.sheetdownProbe?.sheet() === 'items', null, {
    timeout: 15_000,
  });
  assert.equal(await page.evaluate(() => window.sheetdownProbe.cell('B2')), '史莱姆');
  assert.equal(await page.evaluate(() => window.sheetdownProbe.cell('B3')), '哥布林');
  // 数字按字面量呈现（不是被格式化过的 30.00 之类）
  assert.equal(await page.evaluate(() => window.sheetdownProbe.cell('C2')), '30');

  // 诊断区：只展示、不改判
  const warn = page.locator('[data-testid="diagnostics"] [data-code="formula/not-verified"]');
  assert.equal(await warn.count(), 1, '应该原样显示 checkWorkbook 的 warn');
  assert.match(await warn.innerText(), /formula\/not-verified/);
  assert.equal(await page.getByTestId('diagnostic-summary').innerText(), '0 error · 1 warn');

  // 窗口标题带 workbook 名；重复打开同一个目录是聚焦，不是新开窗口
  const title = await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].getTitle(),
  );
  assert.equal(title, 'fixture-book — Sheetdown');
  await page.evaluate(() => window.sheetdown.open());
  await page.waitForTimeout(500);
  assert.equal(app.windows().length, 1, '同目录重复打开不应该新开窗口');

  // 只读：点一下网格再敲字，值不变
  await page.getByTestId('grid').click({ position: { x: 90, y: 40 } });
  await page.keyboard.type('XYZ');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(300);
  assert.equal(await page.evaluate(() => window.sheetdownProbe.cell('B2')), '史莱姆');

  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');

  // eslint-disable-next-line no-console
  console.log(`[e2e] 启动 → 首屏 ${String(firstPaintMs)} ms`);
});
