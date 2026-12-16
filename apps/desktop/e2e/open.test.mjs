/**
 * 桌面壳的第一条 e2e：**打开一个 workbook，看它画出来**。
 *
 * 断言的是四件事，与验收口径一一对应：
 * 1. 侧栏列出三张 sheet，顺序是 `order` 优先（`zzz-notes` 排第一，虽然它名字最后）；
 * 2. 当前 sheet 的已知单元格值（Univer 画在 canvas 上，用只读探针 `window.sheetdownProbe` 读），
 *    含 `001` / `1.50` / `"123"` 三个"看起来一样、类型不一样"的格：显示逐字一致，
 *    类型判别式在 IPC 载荷与投影结果里都没被吃掉；
 * 3. 诊断区**原样**显示 `checkWorkbook` 的结果（这里有 fixture 故意种的 `formula/not-verified`）；
 * 4. 冻结行列真的落到了 Univer（读 `getFreeze()`，不是读我们的意图）。
 *
 * 外加一条“什么都没发生”的断言：刚打开时没有未保存标记（编辑与保存的链路在 `edit-save.test.mjs`）。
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

test('打开 workbook：侧栏 / 单元格 / 诊断 / 冻结', async (t) => {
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

  // 不要只等 `sheet-list`：那个 `<nav>` 在空状态就存在，等它等于什么都没等（并行跑时会撞上这个竞态）。
  await page.getByTestId('sheet-zzz-notes').waitFor({ timeout: 30_000 });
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
  // 数字按字面量呈现（不是被格式化过的 30.00 之类）；引擎里是 NUMBER。
  assert.equal(await page.evaluate(() => window.sheetdownProbe.cell('C2')), 30);
  assert.equal(await page.evaluate(() => window.sheetdownProbe.displayValue('C2')), '30');

  // 字面量与类型：显示逐字一致，类型字段没有被投影吃掉
  assert.deepEqual(
    await page.evaluate(() => ['D2', 'D3', 'D4'].map((a1) => window.sheetdownProbe.cell(a1))),
    ['001', '1.50', '123'],
    '001 / 1.50 / "123" 必须逐字显示',
  );
  assert.deepEqual(
    await page.evaluate(() => ['D2', 'D3', 'D4'].map((a1) => window.sheetdownProbe.cellType(a1))),
    ['number', 'number', 'text'],
    '001 与 1.50 是数字，"123" 是文本',
  );
  // 载荷里也一样：`getSnapshot(window.sheetdownActiveTabId)` 的 Cell 带 kind，不是字符串
  const payloadKinds = await page.evaluate(async () => {
    const snapshot = await window.sheetdown.getSnapshot(window.sheetdownActiveTabId);
    const items = snapshot?.sheets.find((sheet) => sheet.dir === 'items');
    return [1, 2, 3].map((row) => items?.data[row]?.[3]?.kind ?? null);
  });
  assert.deepEqual(payloadKinds, ['number', 'number', 'text'], 'IPC 载荷里必须保留 Cell 类型');

  // 冻结行列：读的是 Univer 的状态，不是我们的意图
  assert.deepEqual(await page.evaluate(() => window.sheetdownProbe.freeze()), {
    rows: 1,
    columns: 1,
  });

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

  // 刚打开是干净的：没有未保存标记，状态栏说“已保存”
  assert.equal(await page.getByTestId('dirty-badge').count(), 0);
  assert.equal(await page.getByTestId('status').innerText(), '已保存');

  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');

  // eslint-disable-next-line no-console
  console.log(`[e2e] 启动 → 首屏 ${String(firstPaintMs)} ms`);
});
