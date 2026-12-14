/**
 * 样式渲染 e2e：**读 Univer 上的生效状态**，不读我们的意图。
 *
 * 1. 矩形 / 整列 / 单格三层重叠：B2 单格覆盖 B 列，B3 的 bold 被 B 列显式取消；
 * 2. 取消值：B3 的 `bold: false` 让 Univer 上读到样式对象里的 `bl: 0`（“没有 bold”），
 *    不是样式不存在（`cellStyle('B3')` 不是 `null`）；D4 的 `bg: none` 把背景清掉；
 * 3. 隐藏列 C 在 Univer 侧真的是隐藏状态（`getColVisible` 为 false），不是宽度设成 0；
 * 4. 行高 40 落到 Univer 的 `getRowHeight`；非法规则 `B0` 被跳过，表格其余部分照常渲染。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright';
import { createStyleFixtureWorkbook } from './fixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(here, '..');
const require = createRequire(import.meta.url);

test('样式渲染：层叠 / 取消值 / 隐藏列 / 行高都落到 Univer 上', async (t) => {
  const fixture = await createStyleFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });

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

  await page.getByTestId('welcome').waitFor({ timeout: 30_000 });
  await app.evaluate(({ dialog }, dir) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] });
  }, fixture.dir);
  await page.getByTestId('welcome-open').click();

  await page.getByTestId('sheet-styled').waitFor({ timeout: 15_000 });
  await page.getByTestId('sheet-styled').click();
  await page.waitForFunction(() => window.sheetdownProbe?.sheet() === 'styled', null, {
    timeout: 15_000,
  });

  // 非法规则 B0 只被跳过：值仍然渲染出来。
  assert.equal(await page.evaluate(() => window.sheetdownProbe.cell('A1')), 'a');
  assert.equal(await page.evaluate(() => window.sheetdownProbe.cell('B2')), '2');

  const styleOf = (a1) => page.evaluate((target) => window.sheetdownProbe.cellStyle(target), a1);
  const probe = (method, ...args) =>
    page.evaluate(({ method: target, args: values }) => window.sheetdownProbe[target](...values), {
      method,
      args,
    });

  // A1：矩形规则的 bold / size / color 生效。
  const a1 = await styleOf('A1');
  assert.ok(a1 !== null, 'A1 应该有样式');
  assert.equal(a1.bl, 1, 'A1 bold');
  assert.equal(a1.fs, 12, 'A1 fontSize');
  assert.deepEqual(a1.cl, { rgb: '#112233' }, 'A1 color');
  assert.deepEqual(a1.bg, { rgb: '#EEEEEE' }, 'A1 bg');
  assert.equal(a1.ht, 2, 'A1 align: center');

  // B2：B 列取消 bold 后被单格规则覆盖回来，并拿到新底色；color 仍继承 B 列。
  const b2 = await styleOf('B2');
  assert.ok(b2 !== null, 'B2 应该有样式');
  assert.equal(b2.bl, 1, 'B2 bold');
  assert.deepEqual(b2.bg, { rgb: '#FFCC00' }, 'B2 bg');
  assert.deepEqual(b2.cl, { rgb: '#445566' }, 'B2 color');
  assert.equal(b2.fs, 12, 'B2 fontSize');

  // B3：被 B 列的 bold: false 显式取消 —— 读到的是样式对象里没有 bold，不是没读到样式。
  const b3 = await styleOf('B3');
  assert.ok(b3 !== null, 'B3 仍然有样式对象（颜色 / 字号），不是“没有读到”');
  assert.equal(b3.bl, 0, 'B3 bold 被取消');
  assert.deepEqual(b3.cl, { rgb: '#445566' }, 'B3 color');

  // D4：bg: none 取消背景；align: left 覆盖矩形的 center。
  const d4 = await styleOf('D4');
  assert.ok(d4 !== null, 'D4 应该有样式');
  assert.equal(d4.bg ?? null, null, 'D4 bg 被取消');
  assert.equal(d4.ht, 1, 'D4 align: left');

  // 列宽 / 隐藏 / 行高读的是 Univer 的状态。
  assert.equal(await probe('columnWidth', 0), 130, 'A 列宽 130');
  assert.equal(await probe('columnWidth', 1), 120, 'B 列宽 120');
  assert.equal(await probe('columnHidden', 2), true, 'C 列在 Univer 侧是隐藏状态');
  assert.equal(await probe('columnHidden', 1), false, 'B 列不隐藏');
  assert.equal(await probe('rowHeight', 2), 40, '第 3 行行高 40');
  assert.equal(await probe('rowHidden', 4), true, '第 5 行在 Univer 侧是隐藏状态');
  assert.equal(await probe('rowHidden', 1), false, '第 2 行不隐藏');

  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});
