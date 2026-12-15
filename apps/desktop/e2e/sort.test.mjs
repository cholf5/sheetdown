/**
 * 按列排序 e2e：**直读磁盘**验证行序、样式、公式坐标，以及"不重写引用"的确认框。
 *
 * 七条用例：
 * 1. 按数字列升序 → `data.tsv` 行序对、表头未动、行高 / 隐藏 / 跨行规则（拆成单行）跟着行走；
 * 2. 降序 + 空白排最后；
 * 3. 带公式的行排序 → `formula.tsv` 坐标跟着行走；重开之后值按公式重算正确；
 * 4. 排序后 `Ctrl+Z` → 保存字节完全回到排序前；
 * 5. 有筛选时拒绝排序（先清除筛选），磁盘零变化；
 * 6. 范围外公式引用了被排序的行 → 确认框列出数量与例子；取消则磁盘零变化；
 * 7. 排序后选区落到排序列的第一个数据行（不悬空）。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright';
import { createSortFixtureWorkbook } from './fixture.mjs';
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

async function snapshotOf(page) {
  return page.evaluate(() => window.sheetdown.getSnapshot(window.sheetdownActiveTabId));
}

async function waitForSnapshot(page, check, timeout = 20_000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const snapshot = await snapshotOf(page);
    if (check(snapshot)) return snapshot;
    await page.waitForTimeout(100);
  }
  throw new Error('等快照超时');
}

async function settle(page) {
  await page.waitForFunction(() => window.sheetdownProbe?.recalc()?.pending === false, null, {
    timeout: 20_000,
  });
  await page.waitForTimeout(150);
}

async function save(page) {
  const before = await snapshotOf(page);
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

/** `items` 表的数据行（裁掉行末空格）按显示文本列出。 */
function itemRows(snapshot) {
  const sheet = snapshot?.sheets.find((candidate) => candidate.dir === 'items');
  return (sheet?.data ?? []).map((row) =>
    row.map((cell) => (cell.kind === 'text' ? cell.value : cell.literal)),
  );
}

async function sortViaToolbar(page, direction) {
  assert.equal(await probe(page, 'select', 'A2'), true);
  await page.getByTestId(direction === 'asc' ? 'sort-ascending' : 'sort-descending').click();
}

test('按数字列升序：data.tsv 行序对、表头未动；行高 / 隐藏 / 跨行规则拆开后跟着行走', async (t) => {
  const fixture = await createSortFixtureWorkbook();
  t.after(async () => fixture.cleanup());
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);

  await sortViaToolbar(page, 'asc');
  await waitForSnapshot(page, (snapshot) => itemRows(snapshot)[1]?.[0] === '1');
  assert.equal(await page.getByTestId('sort-confirm').count(), 0, '没有范围外引用时不弹确认框');

  const rows = itemRows(await snapshotOf(page));
  assert.deepEqual(rows, [
    ['id', 'name', 'val'],
    ['1', 'A', '10'],
    ['2', 'B', '20'],
    ['3', 'C', '30'],
  ]);
  assert.equal(rows[0][0], 'id', '表头行没有动');

  await save(page);
  assert.equal(await fixture.dataText(), 'id\tname\tval\n1\tA\t10\n2\tB\t20\n3\tC\t30\n');
  assert.equal(
    await fixture.styleText(),
    `${[
      'A:A { width: 120 }',
      '4:4 { height: 30 }',
      'B2:B2 { italic }',
      'B4:B4 { italic }',
      'A2:C4 { bg: #FFFFFF }',
      '2:2 { hidden }',
    ].join('\n')}\n`,
  );
  assert.deepEqual(pageErrors, []);
});

test('降序 + 空白排最后', async (t) => {
  const fixture = await createSortFixtureWorkbook({ blanks: true });
  t.after(async () => fixture.cleanup());
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);

  await sortViaToolbar(page, 'desc');
  await waitForSnapshot(page, (snapshot) => itemRows(snapshot)[1]?.[0] === 'b');
  const rows = itemRows(await snapshotOf(page));
  assert.deepEqual(
    rows.map((row) => row[0]),
    ['id', 'b', 'a', '10', '2', ''],
  );

  await save(page);
  assert.equal(await fixture.dataText(), 'id\tname\nb\tB\na\tA\n"10"\tTen\n"2"\tTwo\n\n');
  assert.deepEqual(pageErrors, []);
});

test('带公式的行排序：formula.tsv 坐标跟着行走，重开之后值按公式重算正确', async (t) => {
  const fixture = await createSortFixtureWorkbook({ withFormulas: true });
  t.after(async () => fixture.cleanup());
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);

  await sortViaToolbar(page, 'asc');
  await waitForSnapshot(page, (snapshot) => itemRows(snapshot)[1]?.[0] === '1');
  await settle(page);
  await save(page);

  // 坐标随行走；源一个字节不动（包括 `=A2*10` 这类相对引用）。
  assert.equal(await fixture.formulaText(), 'C2\t=A3*10\nC3\t=A4*10\nC4\t=A2*10\n');

  // 重新加载：数据从磁盘重读，公式按"原行号"重算一遍。
  const revision = (await snapshotOf(page))?.revision ?? -1;
  await pressShortcut(page, 'r');
  await page.waitForFunction(
    async (previous) => {
      const snapshot = await window.sheetdown.getSnapshot(window.sheetdownActiveTabId);
      return snapshot !== null && snapshot.revision > previous;
    },
    revision,
    { timeout: 15_000 },
  );
  await settle(page);

  assert.equal(await probe(page, 'cell', 'C2'), 20);
  assert.equal(await probe(page, 'cell', 'C3'), 30);
  assert.equal(await probe(page, 'cell', 'C4'), 10);
  assert.equal(await probe(page, 'formula', 'C2'), '=A3*10');
  assert.equal(await probe(page, 'formula', 'C3'), '=A4*10');
  assert.equal(await probe(page, 'formula', 'C4'), '=A2*10');
  assert.deepEqual(pageErrors, []);
});

test('排序 → 保存 → Ctrl+Z → 保存：三个文件字节完全回到排序前', async (t) => {
  const fixture = await createSortFixtureWorkbook({ withFormulas: true });
  t.after(async () => fixture.cleanup());
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);
  const before = await fixture.bytes();

  await sortViaToolbar(page, 'asc');
  await waitForSnapshot(page, (snapshot) => itemRows(snapshot)[1]?.[0] === '1');
  await settle(page);
  await save(page);
  assert.notEqual(await fixture.dataText(), before.data.toString('utf8'), '排序应该已经落盘');

  await pressShortcut(page, 'z');
  await waitForSnapshot(page, (snapshot) => itemRows(snapshot)[1]?.[0] === '3');
  await settle(page);
  await save(page);

  const after = await fixture.bytes();
  assert.deepEqual(after.data, before.data, 'data.tsv 字节必须与排序前完全相同');
  assert.deepEqual(after.style, before.style, 'style.css 字节必须与排序前完全相同');
  assert.deepEqual(after.formula, before.formula, 'formula.tsv 字节必须与排序前完全相同');
  assert.deepEqual(pageErrors, []);
});

test('有筛选时拒绝排序：先清除筛选，磁盘零变化', async (t) => {
  const fixture = await createSortFixtureWorkbook();
  t.after(async () => fixture.cleanup());
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);
  const before = await fixture.bytes();

  // 只保留 A 的 id=1 那一行：把筛选面板里其它的值都点掉。
  await page.getByTestId('filter-open').click();
  await page.getByTestId('filter-panel').waitFor({ timeout: 15_000 });
  await page.getByTestId('filter-column-0').click();
  const values = await page
    .locator('[data-testid="filter-value"]')
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-value')));
  for (const value of values) {
    if (value === '1') continue;
    await page.locator(`[data-testid="filter-value"][data-value="${value}"]`).click();
  }
  await page.getByTestId('filter-apply').click();
  await page.getByTestId('filter-panel').waitFor({ state: 'detached', timeout: 15_000 });

  await sortViaToolbar(page, 'asc');
  await page.waitForFunction(
    () => document.querySelector('[data-testid="status"]')?.textContent?.includes('清除筛选'),
    null,
    { timeout: 10_000 },
  );
  assert.equal(await page.getByTestId('sort-confirm').count(), 0);
  assert.equal((await snapshotOf(page))?.dirty.length, 0, '筛选本身不产生事务，排序被拒绝也不产生');
  const after = await fixture.bytes();
  assert.deepEqual(after.data, before.data);
  assert.deepEqual(after.style, before.style);
  assert.deepEqual(pageErrors, []);
});

test('范围外公式引用了被排序的行：确认框列出数量与例子；取消则磁盘零变化', async (t) => {
  const fixture = await createSortFixtureWorkbook({ outsideReference: true });
  t.after(async () => fixture.cleanup());
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);
  const before = await fixture.bytes();

  await sortViaToolbar(page, 'asc');
  const confirm = page.getByTestId('sort-confirm');
  await confirm.waitFor({ timeout: 15_000 });
  const summary = await page.getByTestId('sort-confirm-summary').innerText();
  assert.match(summary, /1 个公式/u, `确认框要说出数量：${summary}`);
  const examples = await page.getByTestId('sort-confirm-examples').innerText();
  assert.match(examples, /other!A1/u, `例子要给 表!坐标：${examples}`);
  assert.match(examples, /=items!A2/u, `例子要给公式片段：${examples}`);

  await page.getByTestId('sort-confirm-cancel').click();
  await confirm.waitFor({ state: 'detached', timeout: 10_000 });
  const after = await fixture.bytes();
  assert.deepEqual(after.data, before.data, '取消排序不能写 data.tsv');
  assert.deepEqual(after.style, before.style, '取消排序不能写 style.css');
  assert.equal((await snapshotOf(page))?.dirty.length, 0, '取消排序不能留下 dirty');
  assert.deepEqual(pageErrors, []);
});

test('排序之后选区落到排序列的第一个数据行（不悬空）', async (t) => {
  const fixture = await createSortFixtureWorkbook();
  t.after(async () => fixture.cleanup());
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);

  await sortViaToolbar(page, 'asc');
  await waitForSnapshot(page, (snapshot) => itemRows(snapshot)[1]?.[0] === '1');
  await page.waitForTimeout(300);
  const selection = await page.evaluate(() => window.sheetdownProbe.selection());
  assert.ok(selection !== null, '排序之后必须有选区');
  assert.equal(selection.row, 1, '落在第一个数据行（第 0 行是表头）');
  assert.equal(selection.col, 0, '落在排序列');
  assert.deepEqual(pageErrors, []);
});
