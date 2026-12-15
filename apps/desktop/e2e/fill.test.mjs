/**
 * 公式拖拽填充 e2e：**用真实指针拖选区右下角的填充手柄**，并直读磁盘三件套。
 *
 * 1. 一列公式 `=A2*2` 往下拖 3 行 → 四行公式相对引用逐行正确、值重算对；
 * 2. 拖拽带绝对引用 `=$B$1*A2` → `$B$1` 不动、`A2` 跟着走；
 * 3. 填充后 Ctrl+Z → 保存后 data.tsv / style.css / formula.tsv 字节与拖拽前完全相同；
 * 4. 拖到末行下方超出 extent → 整笔拒绝、磁盘零变化、提示先加行。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkWorkbook, createFileSystemStorage } from '@sheetdown/workbook';
import { _electron as electron } from 'playwright';
import { createFillFixtureWorkbook } from './fixture.mjs';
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
  await page.getByTestId('welcome').waitFor({ timeout: 40_000 });
  return { app, page, pageErrors };
}

async function openFixture(app, page, dir) {
  await app.evaluate(({ dialog }, target) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
  }, dir);
  await page.getByTestId('welcome-open').click();
  await page.getByTestId('sheet-fill').waitFor({ timeout: 20_000 });
  await page.waitForFunction(() => window.sheetdownProbe?.sheet() === 'fill', null, {
    timeout: 20_000,
  });
  await page.waitForFunction(() => window.sheetdownProbe?.recalc()?.pending === false, null, {
    timeout: 20_000,
  });
  await page.waitForFunction(() => window.sheetdownProbe?.rendered(), null, { timeout: 30_000 });
  await page.waitForTimeout(300);
}

const probe = (page, method, ...args) =>
  page.evaluate(({ method: target, args: values }) => window.sheetdownProbe[target](...values), {
    method,
    args,
  });

async function waitFor(page, predicate, arg = null, timeout = 30_000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (await page.evaluate(predicate, arg)) return;
    await page.waitForTimeout(100);
  }
  throw new Error('等待超时');
}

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
      await waitForSnapshot(
        page,
        (snapshot) => Array.isArray(snapshot?.dirty) && snapshot.dirty.length === 0,
        attempt === 0 ? 8_000 : 20_000,
      );
      return;
    } catch (error) {
      if (attempt === 1) throw error;
    }
  }
}

/**
 * 从 `sourceA1` 选区右下角的填充手柄拖到 `targetA1` 的格子里（松手时指针落在那个格子）。
 * 手柄圆心在选区右下角内侧约 1px；先悬停一会儿让引擎逐帧定位手柄，再按下、分步移动。
 */
async function dragFill(page, sourceA1, targetA1) {
  const start = await probe(page, 'cellCorner', sourceA1);
  const end = await probe(page, 'cellCorner', targetA1);
  assert.ok(start !== null && end !== null, `应该能算出 ${sourceA1} / ${targetA1} 的角坐标`);
  const from = { x: start.x - 1, y: start.y - 1 };
  // 目标格内部：靠右下但留 6px，避免落到格子边界上
  const to = { x: end.x - 12, y: end.y - 6 };
  await page.mouse.move(from.x, from.y);
  await page.mouse.move(from.x, from.y);
  await page.waitForTimeout(350);
  await page.mouse.down();
  const steps = 24;
  for (let step = 1; step <= steps; step += 1) {
    await page.mouse.move(
      from.x + ((to.x - from.x) * step) / steps,
      from.y + ((to.y - from.y) * step) / steps,
    );
    await page.waitForTimeout(16);
  }
  await page.mouse.up();
}

test('一列公式 =A2*2 往下拖 3 行：formula.tsv 四行逐行正确、值重算对', async (t) => {
  const fixture = await createFillFixtureWorkbook();
  t.after(async () => fixture.cleanup());
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);

  const beforeTx = await probe(page, 'transactions');
  assert.equal(await probe(page, 'select', 'C2'), true);
  await page.waitForTimeout(200);
  await dragFill(page, 'C2', 'C5');

  await waitFor(
    page,
    () =>
      window.sheetdownProbe.cell('C5') === 80 && window.sheetdownProbe.formula('C3') === '=A3*2',
  );
  await waitFor(page, async () => {
    const snapshot = await window.sheetdown.getSnapshot(window.sheetdownActiveTabId);
    const sources = Object.fromEntries(
      (snapshot.sheets?.[0]?.formulas ?? []).map((f) => [
        `${f.coordinate.row}:${f.coordinate.col}`,
        f.source,
      ]),
    );
    return (
      sources['2:3'] === '=A2*2' &&
      sources['3:3'] === '=A3*2' &&
      sources['4:3'] === '=A4*2' &&
      sources['5:3'] === '=A5*2'
    );
  });
  // 同步落地后选区落在源 ∪ 目标区（C2:C5），不是 A1
  await waitFor(
    page,
    () => {
      const selection = window.sheetdownProbe.selection();
      return (
        selection !== null &&
        selection.row === 1 &&
        selection.col === 2 &&
        selection.rows === 4 &&
        selection.cols === 1
      );
    },
    null,
    5_000,
  );
  await page.waitForTimeout(500);
  assert.equal(await probe(page, 'cell', 'C3'), 40);
  assert.equal(await probe(page, 'cell', 'C4'), 60);
  assert.equal(await probe(page, 'cell', 'C5'), 80);
  assert.equal(await probe(page, 'transactions'), beforeTx + 1, '一次拖拽 = 一笔事务');
  assert.equal(await probe(page, 'engineUndoDepth'), 0);

  await save(page);
  const formulaText = await fixture.formulaText();
  assert.equal(formulaText, 'C2\t=A2*2\nD2\t=$B$1*A2\nC3\t=A3*2\nC4\t=A4*2\nC5\t=A5*2\n');
  const lines = (await fixture.dataText()).trimEnd().split('\n');
  assert.equal(lines[1], '10\t2\t20\t50');
  assert.equal(lines[2], '20\t3\t40');
  assert.equal(lines[3], '30\t4\t60');
  assert.equal(lines[4], '40\t5\t80');
  const report = await checkWorkbook(createFileSystemStorage(), fixture.dir);
  assert.equal(report.summary.errors, 0, JSON.stringify(report.issues));
  assert.deepEqual(pageErrors, []);
});

test('拖拽带绝对引用 =$B$1*A2：绝对部分不动、相对部分跟着走', async (t) => {
  const fixture = await createFillFixtureWorkbook();
  t.after(async () => fixture.cleanup());
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);

  assert.equal(await probe(page, 'select', 'D2'), true);
  await page.waitForTimeout(200);
  await dragFill(page, 'D2', 'D4');

  await waitFor(
    page,
    () =>
      window.sheetdownProbe.cell('D4') === 150 &&
      window.sheetdownProbe.formula('D3') === '=$B$1*A3',
  );
  assert.equal(await probe(page, 'cell', 'D3'), 100);
  assert.equal(await probe(page, 'formula', 'D4'), '=$B$1*A4');

  await save(page);
  const formulaText = await fixture.formulaText();
  assert.equal(formulaText, 'C2\t=A2*2\nD2\t=$B$1*A2\nD3\t=$B$1*A3\nD4\t=$B$1*A4\n');
  const lines = (await fixture.dataText()).trimEnd().split('\n');
  assert.equal(lines[1], '10\t2\t20\t50');
  assert.equal(lines[2], '20\t3\t\t100');
  assert.equal(lines[3], '30\t4\t\t150');
  const report = await checkWorkbook(createFileSystemStorage(), fixture.dir);
  assert.equal(report.summary.errors, 0, JSON.stringify(report.issues));
  assert.deepEqual(pageErrors, []);
});

test('填充后 Ctrl+Z 一步撤回，保存后三件套字节与拖拽前完全相同', async (t) => {
  const fixture = await createFillFixtureWorkbook();
  t.after(async () => fixture.cleanup());
  const before = {
    data: await fixture.dataBytes(),
    style: await fixture.styleBytes(),
    formula: await fixture.formulaBytes(),
  };
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);

  assert.equal(await probe(page, 'select', 'C2'), true);
  await page.waitForTimeout(200);
  const beforeTx = await probe(page, 'transactions');
  await dragFill(page, 'C2', 'C5');
  await waitFor(
    page,
    (expected) =>
      window.sheetdownProbe.cell('C5') === 80 && window.sheetdownProbe.transactions() === expected,
    beforeTx + 1,
  );
  await waitFor(page, async () => {
    const snapshot = await window.sheetdown.getSnapshot(window.sheetdownActiveTabId);
    return (snapshot.sheets?.[0]?.formulas ?? []).length === 5;
  });
  assert.equal(await probe(page, 'transactions'), beforeTx + 1, '一次填充只产生一笔事务');

  // 撤销键落在网格画布上
  await page.getByTestId('grid').click({ position: { x: 40, y: 40 } });
  await page.evaluate(() => window.sheetdownProbe.select('C2'));
  await pressShortcut(page, 'z');
  await waitFor(
    page,
    () => window.sheetdownProbe.cell('C3') === null || window.sheetdownProbe.cell('C3') === '',
  );
  await waitFor(page, async () => {
    const snapshot = await window.sheetdown.getSnapshot(window.sheetdownActiveTabId);
    return (snapshot.sheets?.[0]?.formulas ?? []).length === 2;
  });

  await save(page);
  assert.deepEqual(await fixture.dataBytes(), before.data, 'data.tsv 字节必须回到拖拽前');
  assert.deepEqual(await fixture.styleBytes(), before.style, 'style.css 字节必须回到拖拽前');
  assert.deepEqual(await fixture.formulaBytes(), before.formula, 'formula.tsv 字节必须回到拖拽前');
  assert.deepEqual(pageErrors, []);
});

test('拖到末行下方超出 extent：整笔拒绝、磁盘零变化、提示先加行', async (t) => {
  const fixture = await createFillFixtureWorkbook();
  t.after(async () => fixture.cleanup());
  const before = {
    data: await fixture.dataBytes(),
    style: await fixture.styleBytes(),
    formula: await fixture.formulaBytes(),
  };
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);

  assert.equal(await probe(page, 'select', 'C5'), true);
  await page.waitForTimeout(200);
  const beforeTx = await probe(page, 'transactions');
  const corner = await probe(page, 'cellCorner', 'C5');
  assert.ok(corner !== null);
  const from = { x: corner.x - 1, y: corner.y - 1 };
  await page.mouse.move(from.x, from.y);
  await page.mouse.move(from.x, from.y);
  await page.waitForTimeout(350);
  await page.mouse.down();
  for (let step = 1; step <= 16; step += 1) {
    await page.mouse.move(from.x, from.y + (60 * step) / 16);
    await page.waitForTimeout(16);
  }
  await page.mouse.up();
  await page.waitForTimeout(1000);

  assert.equal(await probe(page, 'transactions'), beforeTx, '不应该产生任何事务');
  const status = await page.getByTestId('status').innerText();
  assert.match(status, /末尾加行/u, `状态栏应该提示先加行（实际：${status}）`);
  await save(page);
  assert.deepEqual(await fixture.dataBytes(), before.data, 'data.tsv 磁盘零变化');
  assert.deepEqual(await fixture.styleBytes(), before.style, 'style.css 磁盘零变化');
  assert.deepEqual(await fixture.formulaBytes(), before.formula, 'formula.tsv 磁盘零变化');
  assert.deepEqual(pageErrors, []);
});
