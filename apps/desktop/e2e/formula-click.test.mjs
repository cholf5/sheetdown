/**
 * 公式里的点选引用 e2e（真敲、真鼠标点格子 / 拖选框 / 点侧栏切表）。
 *
 * 钉住四件事：
 * 1. 同表点选：`=` 之后点 A2 自动插入引用；点完直接打字（不再按 F2）能接着写；
 *    公式栏显示源，保存后 `formula.tsv` / `data.tsv` 字节逐字对。
 * 2. 跨表点选：公式编辑中点侧栏切表 → 编辑器不丢草稿、dirty / 事务数不动 →
 *    在另一张表点格（或打字继续）插入 `Sheet2!A2` / `'My Sheet'!A2*2`；提交后引擎切回原表；
 *    保存只写 `calc` 的两个文件，别的表字节不动。
 * 3. 拖选区间：`=SUM(` 之后拖选 A2:B3 → 插入 `A2:B3`，保存后 `formula.tsv` / `data.tsv` 字节对。
 * 4. Esc 取消（同表 / 跨表点选之后）：不产生事务、不脏、`formula.tsv` 不出现、磁盘字节不变。
 *
 * 这三条点选路径走的是引擎格内公式编辑器本身（`isSupportAcrossSheet`），提交仍经过
 * `sheet.command.set-range-values` 闸门；e2e 是升级引擎时的退化护栏。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright';
import { createFormulaClickFixtureWorkbook } from './fixture.mjs';
import { pressShortcut } from './shortcuts.mjs';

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
  await page.getByTestId('welcome').waitFor({ timeout: 40_000 });
  return { app, page, pageErrors };
}

async function waitFor(page, predicate, arg = null, timeout = 40_000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (await page.evaluate(predicate, arg)) return;
    await page.waitForTimeout(100);
  }
  throw new Error('等待超时');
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
      await waitFor(
        page,
        async () => {
          const snapshot = await window.sheetdown.getSnapshot(window.sheetdownActiveTabId);
          return Array.isArray(snapshot?.dirty) && snapshot.dirty.length === 0;
        },
        null,
        attempt === 0 ? 8_000 : 20_000,
      );
      return;
    } catch (error) {
      if (attempt === 1) throw error;
    }
  }
}

async function waitForFormula(page, coord, source) {
  const [, letters = '', row = ''] = /^([A-Z]+)(\d+)$/u.exec(coord) ?? [];
  const col = [...letters].reduce((sum, ch) => sum * 26 + (ch.charCodeAt(0) - 64), 0) - 1;
  await waitFor(
    page,
    async (at) => {
      const snapshot = await window.sheetdown.getSnapshot(window.sheetdownActiveTabId);
      const found = snapshot.sheets
        ?.find((sheet) => sheet.dir === 'calc')
        ?.formulas?.find(
          (formula) =>
            formula.coordinate.row === at.row + 1 && formula.coordinate.col === at.col + 1,
        );
      return (found?.source ?? null) === at.source;
    },
    { row: Number(row) - 1, col, source },
  );
}

async function openFixture(app, page, dir) {
  await app.evaluate(({ dialog }, target) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
  }, dir);
  await page.getByTestId('welcome-open').click();
  await page.getByTestId('sheet-list').waitFor({ timeout: 40_000 });
  await page.getByTestId('sheet-calc').click();
  await page.waitForFunction(() => window.sheetdownProbe?.sheet() === 'calc', null, {
    timeout: 40_000,
  });
  await page.waitForFunction(() => window.sheetdownProbe?.recalc()?.pending === false, null, {
    timeout: 40_000,
  });
  await page.getByTestId('grid').click({ position: { x: 40, y: 40 } });
  await page.waitForFunction(() => document.activeElement?.tagName === 'DIV', null, {
    timeout: 10_000,
  });
}

/** 真实鼠标点某个格子的中心（坐标由探针按引擎布局算，不依赖固定像素）。 */
async function clickCell(page, a1) {
  const corner = await page.evaluate((target) => window.sheetdownProbe.cellCorner(target), a1);
  assert.ok(corner !== null, `应该能算出 ${a1} 的坐标`);
  await page.mouse.click(corner.x - 24, corner.y - 10);
  await page.waitForTimeout(150);
}

/** 真实鼠标从 a1 格拖到 b1 格（选区矩形）。 */
async function dragCells(page, a1, b1) {
  const start = await page.evaluate((target) => window.sheetdownProbe.cellCorner(target), a1);
  const end = await page.evaluate((target) => window.sheetdownProbe.cellCorner(target), b1);
  assert.ok(start !== null && end !== null, `应该能算出 ${a1}:${b1} 的坐标`);
  const from = { x: start.x - 48, y: start.y - 13 };
  const to = { x: end.x - 24, y: end.y - 13 };
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  for (let step = 1; step <= 12; step += 1) {
    await page.mouse.move(
      from.x + ((to.x - from.x) * step) / 12,
      from.y + ((to.y - from.y) * step) / 12,
    );
    await page.waitForTimeout(20);
  }
  await page.mouse.up();
  await page.waitForTimeout(150);
}

async function focusCell(page, a1) {
  await page.getByTestId('grid').click({ position: { x: 40, y: 40 } });
  await page.evaluate((target) => window.sheetdownProbe.select(target), a1);
  await page.waitForFunction(() => document.activeElement?.tagName === 'DIV', null, {
    timeout: 10_000,
  });
}

async function waitForBar(page, ref, value) {
  await page.waitForFunction(
    ({ targetRef, targetValue }) => {
      const input = document.querySelector('[data-testid="formula-bar-input"]');
      const refNode = document.querySelector('[data-testid="formula-bar-ref"]');
      return input?.value === targetValue && refNode?.textContent === targetRef;
    },
    { targetRef: ref, targetValue: value },
    { timeout: 10_000 },
  );
}

function closeGuard(app) {
  return app
    .evaluate(({ dialog }) => {
      dialog.showMessageBoxSync = () => 1;
    })
    .catch(() => undefined);
}

test('同表点选：点完直接打字继续写，公式栏 / formula.tsv / data.tsv 字节对', async (t) => {
  const fixture = await createFormulaClickFixtureWorkbook();
  t.after(async () => fixture.cleanup());
  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeGuard(app);
    await app.close();
  });

  await openFixture(app, page, fixture.dir);
  await focusCell(page, 'C2');
  await page.keyboard.type('=');
  await clickCell(page, 'A2');
  // 点选完不再按 F2，直接接着敲 *2，再 Enter 提交。
  await page.keyboard.type('*2');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.sheetdownProbe.cell('C2') === 200, null, {
    timeout: 40_000,
  });
  await waitForFormula(page, 'C2', '=A2*2');

  await clickCell(page, 'C2');
  await waitForBar(page, 'C2', '=A2*2');

  await save(page);
  assert.deepEqual(
    await fixture.calcFormulaBytes(),
    Buffer.from('C2\t=A2*2\n', 'utf8'),
    'formula.tsv 的字节要逐字对',
  );
  assert.deepEqual(
    await fixture.calcDataBytes(),
    Buffer.from('a\tb\tc\n100\tkeep\t200\n50\tother\n7\t8\t9\n', 'utf8'),
    'data.tsv 的字节要逐字对',
  );
  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test("跨表点选：切表不丢草稿、不脏，插入 Sheet2!A2 与带引号的 'My Sheet'!A2*2", async (t) => {
  const fixture = await createFormulaClickFixtureWorkbook();
  t.after(async () => fixture.cleanup());
  const sheet2Before = await fixture.sheetBytes('Sheet2');
  const mySheetBefore = await fixture.sheetBytes('My Sheet');
  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeGuard(app);
    await app.close();
  });

  await openFixture(app, page, fixture.dir);
  await focusCell(page, 'C2');
  await page.keyboard.type('=');
  const dirtyBeforeSwitch = await page.evaluate(async () => {
    const snapshot = await window.sheetdown.getSnapshot(window.sheetdownActiveTabId);
    return { dirty: snapshot?.dirty?.length ?? 0, tx: window.sheetdownProbe.transactions() };
  });
  await page.getByTestId('sheet-Sheet2').click();
  await page.waitForFunction(() => window.sheetdownProbe.cell('A1') === 'x', null, {
    timeout: 10_000,
  });
  const afterSwitch = await page.evaluate(async () => {
    const snapshot = await window.sheetdown.getSnapshot(window.sheetdownActiveTabId);
    return { dirty: snapshot?.dirty?.length ?? 0, tx: window.sheetdownProbe.transactions() };
  });
  assert.deepEqual(afterSwitch, dirtyBeforeSwitch, '切表本身不改 dirty、不发事务');
  assert.equal(await page.evaluate(() => window.sheetdownProbe.sheet()), 'calc', '侧栏状态不变');

  await clickCell(page, 'A2');
  const afterPick = await page.evaluate(async () => {
    const snapshot = await window.sheetdown.getSnapshot(window.sheetdownActiveTabId);
    return { dirty: snapshot?.dirty?.length ?? 0, tx: window.sheetdownProbe.transactions() };
  });
  assert.deepEqual(afterPick, dirtyBeforeSwitch, '点选插引用本身也不改 dirty、不发事务');

  await page.keyboard.press('Enter');
  await waitForFormula(page, 'C2', '=Sheet2!A2');
  await page.waitForFunction(() => window.sheetdownProbe.sheet() === 'calc', null, {
    timeout: 10_000,
  });

  // 第二张跨表：带空格的表名自动加引号；点完直接敲 *2 继续写。
  await focusCell(page, 'C3');
  await page.keyboard.type('=');
  const beforeSecond = await page.evaluate(async () => {
    const snapshot = await window.sheetdown.getSnapshot(window.sheetdownActiveTabId);
    return { dirty: snapshot?.dirty?.length ?? 0, tx: window.sheetdownProbe.transactions() };
  });
  await page.getByTestId('sheet-My Sheet').click();
  await page.waitForFunction(() => window.sheetdownProbe.cell('A1') === 'm', null, {
    timeout: 10_000,
  });
  await clickCell(page, 'A2');
  const midSecond = await page.evaluate(async () => {
    const snapshot = await window.sheetdown.getSnapshot(window.sheetdownActiveTabId);
    return { dirty: snapshot?.dirty?.length ?? 0, tx: window.sheetdownProbe.transactions() };
  });
  assert.deepEqual(midSecond, beforeSecond, '换到第二张表点选也不应产生事务');
  await page.keyboard.type('*2');
  await page.keyboard.press('Enter');
  await waitForFormula(page, 'C3', "='My Sheet'!A2*2");
  await page.waitForFunction(() => window.sheetdownProbe.cell('C3') === 10, null, {
    timeout: 40_000,
  });

  await clickCell(page, 'C2');
  await waitForBar(page, 'C2', '=Sheet2!A2');
  await clickCell(page, 'C3');
  await waitForBar(page, 'C3', "='My Sheet'!A2*2");

  await save(page);
  assert.deepEqual(
    await fixture.calcFormulaBytes(),
    Buffer.from("C2\t=Sheet2!A2\nC3\t='My Sheet'!A2*2\n", 'utf8'),
    '两条跨表公式按坐标升序写出，带空格的表名带引号',
  );
  assert.deepEqual(
    await fixture.calcDataBytes(),
    Buffer.from('a\tb\tc\n100\tkeep\t11\n50\tother\t10\n7\t8\t9\n', 'utf8'),
    'data.tsv 只写 src 表的值，字节逐字对',
  );
  assert.deepEqual(await fixture.sheetBytes('Sheet2'), sheet2Before, '被引用的表字节不动');
  assert.deepEqual(await fixture.sheetBytes('My Sheet'), mySheetBefore, '被引用的表字节不动');
  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('拖选区间：=SUM( 之后拖 A2:B3 插入区间引用，保存后字节对', async (t) => {
  const fixture = await createFormulaClickFixtureWorkbook();
  t.after(async () => fixture.cleanup());
  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeGuard(app);
    await app.close();
  });

  await openFixture(app, page, fixture.dir);
  await focusCell(page, 'D2');
  await page.keyboard.type('=SUM(');
  await dragCells(page, 'A2', 'B3');
  await page.keyboard.type(')');
  await page.keyboard.press('Enter');
  await waitForFormula(page, 'D2', '=SUM(A2:B3)');
  await page.waitForFunction(() => window.sheetdownProbe.cell('D2') === 0, null, {
    timeout: 40_000,
  });
  await page.waitForFunction(() => window.sheetdownProbe.recalc().pending === false, null, {
    timeout: 40_000,
  });

  await clickCell(page, 'D2');
  await waitForBar(page, 'D2', '=SUM(A2:B3)');

  await save(page);
  assert.deepEqual(
    await fixture.calcFormulaBytes(),
    Buffer.from('D2\t=SUM(A2:B3)\n', 'utf8'),
    'formula.tsv 的字节要逐字对',
  );
  assert.deepEqual(
    await fixture.calcDataBytes(),
    Buffer.from('a\tb\tc\n100\tkeep\t\t0\n50\tother\n7\t8\t9\n', 'utf8'),
    'data.tsv 的字节要逐字对',
  );
  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('Esc 取消（同表与跨表点选之后）：不产生事务、不脏、磁盘一个字节都不变', async (t) => {
  const fixture = await createFormulaClickFixtureWorkbook();
  t.after(async () => fixture.cleanup());
  const initialData = await fixture.calcDataBytes();
  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeGuard(app);
    await app.close();
  });

  await openFixture(app, page, fixture.dir);
  assert.equal(await fixture.calcFormulaBytes(), null);

  // 同表：= → 点 A2 → Esc
  await focusCell(page, 'C2');
  await page.keyboard.type('=');
  await clickCell(page, 'A2');
  await page.keyboard.press('Escape');
  await page.waitForFunction(
    () => window.sheetdownProbe.formula('C2') === '' && window.sheetdownProbe.cell('C2') === null,
    null,
    { timeout: 10_000 },
  );

  // 跨表：= → 点 Sheet2 → 点 A2 → Esc（引擎切回 calc）
  await focusCell(page, 'C2');
  await page.keyboard.type('=');
  await page.getByTestId('sheet-Sheet2').click();
  await page.waitForFunction(() => window.sheetdownProbe.cell('A1') === 'x', null, {
    timeout: 10_000,
  });
  await clickCell(page, 'A2');
  await page.keyboard.press('Escape');
  await page.waitForFunction(
    () => window.sheetdownProbe.cell('A1') === 'a' && window.sheetdownProbe.formula('C2') === '',
    null,
    { timeout: 10_000 },
  );

  assert.equal(await page.getByTestId('dirty-badge').count(), 0, '取消不应产生脏改动');
  assert.equal(await page.evaluate(() => window.sheetdownProbe.transactions()), 0, '取消不发事务');
  const snapshot = await page.evaluate(() =>
    window.sheetdown.getSnapshot(window.sheetdownActiveTabId),
  );
  assert.deepEqual(snapshot.sheets.find((sheet) => sheet.dir === 'calc').formulas, []);
  assert.deepEqual(await fixture.calcDataBytes(), initialData, 'data.tsv 一个字节都不变');
  assert.equal(await fixture.calcFormulaBytes(), null, 'formula.tsv 不应该被创建');
  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});
