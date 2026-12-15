/**
 * 筛选（视图层）e2e：**按列值临时隐藏行，一个字节都不写盘**。
 *
 * 五条用例，各自钉一件事：
 *
 * 1. 筛选后磁盘字节零变化、dirty 不变、没有多出事务；`Ctrl+S` 也不会因为筛选写出文件。
 * 2. 筛选状态下改一格并保存 → 只写那一行，筛选还生效；撤销之后筛选仍在。
 * 3. 先手动隐藏一行，再筛选、再清除 → 手动隐藏那行仍然隐藏（筛选与 style.css 的隐藏互不相干）。
 * 4. 切换 sheet 再切回 → 筛选还在；加行（整份重建）之后筛选也还在，撤销同样不丢。
 * 5. 选中行被筛掉 → 选区落到第一个可见行，不悬空。
 *
 * 断言全部直读磁盘（`data.tsv` / `style.css` 的原始字节），不看界面自报的脏状态。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright';
import { createFilterFixtureWorkbook } from './fixture.mjs';
import { pressShortcut } from './shortcuts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(here, '..');
const repoRoot = path.resolve(here, '../../..');
const cliBin = path.join(repoRoot, 'packages', 'cli', 'dist', 'bin.js');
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
  await page.getByTestId('sheet-grid').waitFor({ timeout: 15_000 });
  await page.getByTestId('sheet-grid').click();
  await page.waitForFunction(() => window.sheetdownProbe?.sheet() === 'grid', null, {
    timeout: 15_000,
  });
}

async function save(page) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await pressShortcut(page, 's');
    try {
      await page.waitForFunction(
        () => document.querySelector('[data-testid="status"]')?.textContent?.includes('已保存'),
        null,
        { timeout: attempt === 0 ? 8_000 : 20_000 },
      );
      return;
    } catch (error) {
      if (attempt === 1) throw error;
    }
  }
}

const probe = (page, method, ...args) =>
  page.evaluate(({ method: target, args: values }) => window.sheetdownProbe[target](...values), {
    method,
    args,
  });

function checkErrors(dir) {
  const result = spawnSync(process.execPath, [cliBin, 'check', dir, '--json'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, `sd check 应该通过：${result.stdout}\n${result.stderr}`);
  const report = JSON.parse(result.stdout);
  assert.equal(report.summary.errors, 0, `sd check 不应该有 error：${result.stdout}`);
}

/** 打开面板、选中某列、只留 `keep` 里的值、确定。 */
async function applyFilter(page, { column = 1, keep = ['史莱姆'] } = {}) {
  await page.getByTestId('filter-open').click();
  await page.getByTestId('filter-panel').waitFor({ timeout: 15_000 });
  await page.getByTestId(`filter-column-${column}`).click();
  const values = await page
    .locator('[data-testid="filter-value"]')
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-value')));
  assert.ok(values.length > 0, '筛选面板应该列出这一列的去重值');
  for (const value of values) {
    if (keep.includes(value)) continue;
    await page.locator(`[data-testid="filter-value"][data-value="${value}"]`).click();
  }
  await page.getByTestId('filter-apply').click();
  await page.getByTestId('filter-panel').waitFor({ state: 'detached', timeout: 15_000 });
}

const summaryText = (page) => page.getByTestId('filter-summary').innerText();

test('筛选：磁盘零变化、dirty 不变、零事务；Ctrl+S 不写文件', async (t) => {
  const fixture = await createFilterFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);

  const before = { data: await fixture.gridData(), style: await fixture.gridStyle() };
  const transactionsBefore = await probe(page, 'transactions');
  const appliesBefore = await probe(page, 'applies');

  await applyFilter(page, { column: 1, keep: ['史莱姆'] });
  await page.waitForFunction(() => window.sheetdownProbe.rowHidden(2) === true, null, {
    timeout: 15_000,
  });

  // B 列只留「史莱姆」：B3 哥布林、B5 哥布林王被筛掉；B1 表头永远可见。
  assert.equal(await probe(page, 'rowHidden', 0), false, '表头行不能被筛掉');
  assert.equal(await probe(page, 'rowHidden', 1), false);
  assert.equal(await probe(page, 'rowHidden', 2), true);
  assert.equal(await probe(page, 'rowHidden', 3), false);
  assert.equal(await probe(page, 'rowHidden', 4), true);
  assert.match(await summaryText(page), /筛选：1 列 · 显示 2 \/ 共 4 行（数据行，不含表头）/u);
  assert.equal(await probe(page, 'cell', 'A2'), '1', '被筛掉的行只是看不见，值还在');
  assert.equal(await probe(page, 'cell', 'B1'), 'kind', '表头格本身一点没动');

  // 一个字节都没写、一笔事务都没有、dirty 不变、撤销栈不进。
  assert.deepEqual(await fixture.gridData(), before.data, '筛选不能改 data.tsv');
  assert.equal(await fixture.gridStyle(), before.style, '筛选不能改 style.css');
  assert.equal(await probe(page, 'transactions'), transactionsBefore, '筛选不产生事务');
  assert.equal(await probe(page, 'applies'), appliesBefore, '筛选不向主进程交任何事务');
  assert.equal(await page.getByTestId('dirty-badge').count(), 0, '筛选不进 dirty');
  assert.equal(await probe(page, 'engineUndoDepth'), 0, '筛选不进撤销栈');

  // Ctrl+S：保存命令因为没有未保存改动不可用，磁盘仍逐字节不变。
  await pressShortcut(page, 's');
  await page.waitForTimeout(500);
  assert.deepEqual(await fixture.gridData(), before.data);
  assert.equal(await fixture.gridStyle(), before.style);
  assert.ok(
    (await page.getByTestId('status').innerText()).includes('只改视图'),
    'Ctrl+S 没有触发保存（状态栏仍是筛选那句话）',
  );

  await page.getByTestId('filter-clear').click();
  await page.waitForFunction(() => window.sheetdownProbe.rowHidden(2) === false, null, {
    timeout: 15_000,
  });
  assert.equal(await probe(page, 'rowHidden', 0), false);
  assert.equal(await page.getByTestId('filter-indicator').count(), 0, '清除后状态条收起');
  assert.deepEqual(await fixture.gridData(), before.data, '清除筛选同样不写盘');
  assert.equal(await fixture.gridStyle(), before.style);

  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('筛选状态下改一格并保存：只写那一行，筛选仍生效', async (t) => {
  const fixture = await createFilterFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);

  const beforeData = await fixture.gridDataText();
  const beforeStyle = await fixture.gridStyle();
  await applyFilter(page);
  await page.waitForFunction(() => window.sheetdownProbe.rowHidden(2) === true, null, {
    timeout: 15_000,
  });

  // 在可见的第 2 行改 C2（筛选按 B 列，改的列不受影响）。
  // 点网格中段而不是左上角：那里有 Univer 的“数字存成文本”浮动提示，会挡住指针。
  await page.getByTestId('grid').click({ position: { x: 300, y: 200 } });
  assert.equal(await probe(page, 'select', 'C2'), true);
  await page.waitForFunction(() => document.activeElement?.tagName === 'DIV', null, {
    timeout: 10_000,
  });
  await page.keyboard.type('99');
  await page.keyboard.press('Enter');
  await page.getByTestId('dirty-badge').waitFor({ timeout: 15_000 });
  assert.equal(String(await probe(page, 'cell', 'C2')), '99');

  await save(page);

  const afterLines = (await fixture.gridDataText()).split('\n');
  const beforeLines = beforeData.split('\n');
  assert.equal(afterLines.length, beforeLines.length, '行数不变');
  const changed = afterLines
    .map((line, index) => (line === beforeLines[index] ? null : index))
    .filter((index) => index !== null);
  assert.deepEqual(changed, [1], '只写第 2 行（C2 所在行）');
  assert.equal(afterLines[1].split('\t')[2], '99', '改的确实是 C2');
  assert.equal(await fixture.gridStyle(), beforeStyle, 'style.css 一个字节都没动');

  // 保存之后筛选仍然生效。
  assert.equal(await probe(page, 'rowHidden', 2), true);
  assert.equal(await probe(page, 'rowHidden', 4), true);
  assert.match(await summaryText(page), /显示 2 \/ 共 4 行/u);

  // 撤销回到原值：筛选仍在这张表上，不会被一次重投影清掉。
  await pressShortcut(page, 'z');
  await page.waitForFunction(() => String(window.sheetdownProbe.cell('C2')) === '30', null, {
    timeout: 15_000,
  });
  assert.equal(await probe(page, 'rowHidden', 2), true, '撤销之后筛选还在');
  assert.match(await summaryText(page), /显示 2 \/ 共 4 行/u);
  checkErrors(fixture.dir);

  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('先手动隐藏一行，再筛选、再清除：手动隐藏那行仍然隐藏', async (t) => {
  const fixture = await createFilterFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);

  const beforeStyle = await fixture.gridStyle();
  const beforeData = await fixture.gridData();

  // 手动隐藏第 5 行（哥布林王）：这是 style.css 里的**真实隐藏**，与筛选无关。
  assert.equal(await probe(page, 'selectRows', 4, 1), true);
  await pressShortcut(page, '9');
  await page.waitForFunction(() => window.sheetdownProbe.rowHidden(4) === true, null, {
    timeout: 15_000,
  });
  await save(page);
  assert.equal((await fixture.gridStyle()).slice(beforeStyle.length).trim(), '5:5 { hidden }');

  // 再筛选：B 列只留史莱姆 → 哥布林 / 哥布林王的数据行被筛掉（第 5 行同时被两者藏住），
  // 表头行永远可见。
  await applyFilter(page);
  await page.waitForFunction(() => window.sheetdownProbe.rowHidden(2) === true, null, {
    timeout: 15_000,
  });
  assert.equal(await probe(page, 'rowHidden', 0), false, '表头行不能被筛掉');
  assert.equal(await probe(page, 'rowHidden', 4), true);

  // 清除筛选：只恢复被筛掉的 2 行；手动隐藏的第 5 行必须原样保持隐藏。
  await page.getByTestId('filter-clear').click();
  await page.waitForFunction(
    () =>
      window.sheetdownProbe.rowHidden(2) === false && window.sheetdownProbe.rowHidden(4) === true,
    null,
    { timeout: 15_000 },
  );
  assert.equal(await probe(page, 'rowHidden', 4), true, '手动隐藏的行不会被清除筛选放出来');
  assert.equal(await probe(page, 'rowHidden', 1), false);
  // 「已隐藏」提示条仍列着第 5 行：它来自 style.css，不是筛选。
  await page.getByTestId('hidden-rows-4').waitFor({ timeout: 15_000 });

  // 筛选 / 清除筛选都不需要保存（本来就没有未保存改动），磁盘应当还停在上一次保存的样子。
  const style = await fixture.gridStyle();
  assert.equal(
    style.slice(beforeStyle.length).trim(),
    '5:5 { hidden }',
    'style.css 只多出这条手动隐藏规则，没有任何筛选写出的字节',
  );
  assert.deepEqual(await fixture.gridData(), beforeData, '筛选 / 清除筛选都不写 data.tsv');
  checkErrors(fixture.dir);

  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('切换 sheet 再切回：每张表自己的筛选；加行重建后也还在', async (t) => {
  const fixture = await createFilterFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);

  const otherBefore = await fixture.otherData();
  const otherStyleBefore = await fixture.otherStyle();
  await applyFilter(page);
  await page.waitForFunction(() => window.sheetdownProbe.rowHidden(2) === true, null, {
    timeout: 15_000,
  });

  // 切到 other：它没有筛选，全部行可见，状态条收起。
  await page.getByTestId('sheet-other').click();
  await page.waitForFunction(() => window.sheetdownProbe?.sheet() === 'other', null, {
    timeout: 15_000,
  });
  assert.equal(await probe(page, 'rowHidden', 0), false);
  assert.equal(await probe(page, 'rowHidden', 1), false);
  assert.equal(await page.getByTestId('filter-indicator').count(), 0, '筛选状态不串表');

  // 切回 grid：筛选还在。
  await page.getByTestId('sheet-grid').click();
  await page.waitForFunction(() => window.sheetdownProbe?.sheet() === 'grid', null, {
    timeout: 15_000,
  });
  await page.waitForFunction(() => window.sheetdownProbe.rowHidden(2) === true, null, {
    timeout: 15_000,
  });
  assert.equal(await page.getByTestId('filter-indicator').count(), 1);
  assert.match(await summaryText(page), /显示 2 \/ 共 4 行/u);

  // 末尾加行会让形状变化、整份重建：筛选必须跟着重建后的投影重新算，不能被静默清掉。
  const workbookBefore = await probe(page, 'workbookId');
  await page.getByTestId('grid').click({ button: 'right', position: { x: 240, y: 120 } });
  await page.getByTestId('grid-context-menu').waitFor({ timeout: 15_000 });
  await page.getByTestId('menu-sheet.append-rows').click();
  await page.getByTestId('dirty-badge').waitFor({ timeout: 15_000 });
  await page.waitForFunction(() => window.sheetdownProbe.rowCount() === 6, null, {
    timeout: 15_000,
  });
  assert.notEqual(await probe(page, 'workbookId'), workbookBefore, '加行确实整份重建了');
  await page.waitForFunction(() => window.sheetdownProbe.rowHidden(2) === true, null, {
    timeout: 15_000,
  });
  assert.equal(await probe(page, 'rowHidden', 5), true, '新加的空行不符合条件，照样被筛掉');
  assert.match(await summaryText(page), /显示 2 \/ 共 5 行/u);

  // 撤销加行（又一次重建）：筛选仍在。
  await pressShortcut(page, 'z');
  await page.waitForFunction(() => window.sheetdownProbe.rowCount() === 5, null, {
    timeout: 15_000,
  });
  await page.waitForFunction(() => window.sheetdownProbe.rowHidden(2) === true, null, {
    timeout: 15_000,
  });
  assert.match(await summaryText(page), /显示 2 \/ 共 4 行/u);

  // 另一张表一个字节没变。
  assert.equal(await fixture.otherData(), otherBefore);
  assert.equal(await fixture.otherStyle(), otherStyleBefore);
  checkErrors(fixture.dir);

  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('选中行被筛掉：选区落到第一个可见数据行（表头不参与）', async (t) => {
  const fixture = await createFilterFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);

  // 选中第 3 行（哥布林，A3）——这一行马上会被筛掉。
  assert.equal(await probe(page, 'select', 'A3'), true);
  const before = await page.evaluate(() => window.sheetdownProbe.selection());
  assert.equal(before?.row, 2);

  await applyFilter(page);
  await page.waitForFunction(() => window.sheetdownProbe.rowHidden(2) === true, null, {
    timeout: 15_000,
  });

  // 表头永远可见，但落点是第一个可见的**数据行**（0 起算 1）。
  await page.waitForFunction(() => window.sheetdownProbe.selection()?.row === 1, null, {
    timeout: 15_000,
  });
  const after = await page.evaluate(() => window.sheetdownProbe.selection());
  assert.equal(after?.row, 1, '选区落在第一个可见数据行');
  assert.equal(after?.col, 0, '列保持不变');
  assert.equal(await probe(page, 'rowHidden', 0), false, '表头行仍然可见');
  assert.equal(await probe(page, 'rowHidden', 1), false, '落点行确实是可见的');

  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('表头永远可见；多列 AND；插列后筛选列号跟着走、空表头列不能筛', async (t) => {
  const fixture = await createFilterFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);

  // 第一列：kind = 史莱姆；第二列：hp = 70。两列 AND → 只剩第 4 行（0 起算 3）。
  await applyFilter(page, { column: 1, keep: ['史莱姆'] });
  await page.waitForFunction(() => window.sheetdownProbe.rowHidden(2) === true, null, {
    timeout: 15_000,
  });
  await applyFilter(page, { column: 2, keep: ['70'] });
  await page.waitForFunction(
    () =>
      window.sheetdownProbe.rowHidden(1) === true &&
      window.sheetdownProbe.rowHidden(2) === true &&
      window.sheetdownProbe.rowHidden(4) === true,
    null,
    { timeout: 15_000 },
  );
  assert.equal(await probe(page, 'rowHidden', 0), false, '表头行永远可见');
  assert.equal(await probe(page, 'rowHidden', 3), false, '唯一同时命中的数据行');
  assert.match(await summaryText(page), /筛选：2 列 · 显示 1 \/ 共 4 行（数据行，不含表头）/u);
  assert.equal(await probe(page, 'cell', 'B1'), 'kind', '表头格没被动过');
  assert.equal(await probe(page, 'cell', 'C1'), 'hp', '表头格没被动过');

  // 在最左边插一列：原 A/B/C → B/C/D。筛选条件必须跟着列号挪，行可见性不变。
  assert.equal(await probe(page, 'insertColumns', 0, 1), true);
  await page.getByTestId('dirty-badge').waitFor({ timeout: 15_000 });
  await page.waitForFunction(
    () =>
      String(window.sheetdownProbe.cell('C1')) === 'kind' &&
      window.sheetdownProbe.rowHidden(3) === false,
    null,
    { timeout: 15_000 },
  );
  assert.equal(await probe(page, 'rowHidden', 0), false, '插列、整份重建之后表头仍可见');
  assert.equal(await probe(page, 'rowHidden', 1), true, '条件仍指向原 kind 列');
  assert.equal(await probe(page, 'rowHidden', 2), true);
  assert.equal(await probe(page, 'rowHidden', 4), true);
  assert.equal(String(await probe(page, 'cell', 'D4')), '70', '值随列右移，条件也跟到了 D 列');
  assert.match(await summaryText(page), /筛选：2 列 · 显示 1 \/ 共 4 行（数据行，不含表头）/u);

  // 新的 A 列表头为空（header/empty-column）：不能作为筛选依据，面板里置灰。
  await page.getByTestId('filter-open').click();
  await page.getByTestId('filter-panel').waitFor({ timeout: 15_000 });
  assert.equal(await page.getByTestId('filter-column-0').isDisabled(), true, '空表头的列不能筛');
  assert.equal(await page.getByTestId('filter-column-2').isDisabled(), false, 'kind 列仍可筛');
  await page.getByTestId('filter-cancel').click();
  await page.getByTestId('filter-panel').waitFor({ state: 'detached', timeout: 15_000 });

  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});
