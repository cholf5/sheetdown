/**
 * 视图缩放 e2e：状态栏的 − / 百分比 / ＋ 与快捷键，全部用**真实指针 / 键盘**，并直读磁盘三件套。
 *
 * 缩放用的是引擎自己的 `worksheet.zoom`（Univer 的 `SetZoomRatioCommand`），不是 CSS transform，
 * 所以"看得清也点得准"由引擎负责；这里钉住的正是这几件事：
 *
 * 1. 放大到 150%：引擎比例真的变了、列边界按 1.5 倍挪了、工具栏 / 公式栏不动；
 *    零事务、零 dirty、磁盘三件套字节不变（纯视图状态）；
 * 2. 150% 下点 C4：选区落在 C4（命中不偏移）；
 * 3. 150% 下拖填充柄：填充结果正确（拖拽命中的是填充手柄，不是隔壁格）；
 * 4. 切 sheet / 切标签后缩放保持（每个标签一份，缺省 100%）；
 * 5. `Ctrl+Alt+0` 回到 100%，`Ctrl+=` / `Ctrl+-` 逐级放大缩小，`Ctrl+0` 仍是隐藏列；
 *    50% / 200% 到边界按钮置灰。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright';
import { createZoomFixtureWorkbook } from './fixture.mjs';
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

async function openFixture(app, page, dir, sheet = 'grid') {
  await app.evaluate(({ dialog }, target) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
  }, dir);
  await page.getByTestId('welcome-open').click();
  await page.getByTestId(`sheet-${sheet}`).waitFor({ timeout: 20_000 });
  await page.waitForFunction((expected) => window.sheetdownProbe?.sheet() === expected, sheet, {
    timeout: 20_000,
  });
  await page.waitForFunction(() => window.sheetdownProbe?.recalc()?.pending === false, null, {
    timeout: 20_000,
  });
  await page.waitForFunction(() => window.sheetdownProbe?.rendered(), null, { timeout: 30_000 });
  await page.waitForTimeout(300);
}

async function openAnother(app, page, dir) {
  await app.evaluate(({ dialog }, target) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
  }, dir);
  await page.evaluate(() => window.sheetdown.open());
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

async function dirtyOf(page) {
  return page.evaluate(
    async () => (await window.sheetdown.getSnapshot(window.sheetdownActiveTabId))?.dirty ?? null,
  );
}

/** 点状态栏的 − / ＋ 直到显示到目标百分比（10 个百分点一步）。 */
async function zoomTo(page, percent) {
  for (let guard = 0; guard < 40; guard += 1) {
    const text = await page.getByTestId('zoom-value').innerText();
    const current = Number(text.replace('%', ''));
    if (current === percent) return;
    await page.getByTestId(current < percent ? 'zoom-in' : 'zoom-out').click();
    await page.waitForTimeout(60);
  }
  throw new Error(`缩放没能到 ${percent}%`);
}

/**
 * 从 `sourceA1` 选区右下角的填充手柄拖到 `targetA1` 的格子里（松手时指针落在那个格子）。
 * 与 `fill.test.mjs` 同一条路径：坐标由引擎布局算出，缩放之后同样按比例换算。
 */
async function dragFill(page, sourceA1, targetA1) {
  const start = await probe(page, 'cellCorner', sourceA1);
  const end = await probe(page, 'cellCorner', targetA1);
  assert.ok(start !== null && end !== null, `应该能算出 ${sourceA1} / ${targetA1} 的角坐标`);
  const from = { x: start.x - 1, y: start.y - 1 };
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

test('状态栏放大到 150%：引擎比例与网格几何都变了，磁盘零变化、dirty 不变', async (t) => {
  const fixture = await createZoomFixtureWorkbook();
  t.after(async () => fixture.cleanup());
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);

  const before = await fixture.bytes();
  const beforeTx = await probe(page, 'transactions');
  const beforeDirty = await dirtyOf(page);
  assert.deepEqual(beforeDirty, [], '刚打开的 workbook 是干净的');

  const edge0 = await probe(page, 'columnBoundary', 0);
  const edge2 = await probe(page, 'columnBoundary', 2);
  const toolbarBefore = await page.getByTestId('style-toolbar').boundingBox();
  const formulaBefore = await page.getByTestId('formula-bar').boundingBox();
  const statusBefore = await page.getByTestId('statusbar').boundingBox();
  assert.ok(edge0 !== null && edge2 !== null);

  await zoomTo(page, 150);
  assert.equal(await page.getByTestId('zoom-value').innerText(), '150%');
  await waitFor(page, () => window.sheetdownProbe.zoom() === 1.5);

  // 网格真的变了：两条列边界的间距按 1.5 倍拉开（100% 时是两列 96px + 96px）。
  const next0 = await probe(page, 'columnBoundary', 0);
  const next2 = await probe(page, 'columnBoundary', 2);
  assert.ok(next0 !== null && next2 !== null);
  const beforeSpan = edge2.x - edge0.x;
  const afterSpan = next2.x - next0.x;
  assert.ok(beforeSpan > 0, '列边界间距应当为正');
  assert.ok(
    Math.abs(afterSpan / beforeSpan - 1.5) < 0.02,
    `列边界间距应当放大约 1.5 倍（实际 ${afterSpan / beforeSpan}）`,
  );

  // `Ctrl+滚轮` 不缩放：引擎自带的滚轮缩放被拦掉，比例仍然只有状态栏这一份。
  const gridBox = await page.getByTestId('grid').boundingBox();
  assert.ok(gridBox !== null);
  await page.mouse.move(gridBox.x + gridBox.width / 2, gridBox.y + gridBox.height / 2);
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -240);
  await page.keyboard.up('Control');
  await page.waitForTimeout(400);
  assert.equal(await probe(page, 'zoom'), 1.5, 'Ctrl+滚轮不该改缩放');

  // 工具栏 / 公式栏 / 状态栏不跟着缩（只缩网格）。
  const toolbarAfter = await page.getByTestId('style-toolbar').boundingBox();
  const formulaAfter = await page.getByTestId('formula-bar').boundingBox();
  const statusAfter = await page.getByTestId('statusbar').boundingBox();
  assert.deepEqual(toolbarAfter, toolbarBefore, '工具栏尺寸不该随缩放变');
  assert.deepEqual(formulaAfter, formulaBefore, '公式栏尺寸不该随缩放变');
  assert.equal(statusAfter?.height, statusBefore?.height, '状态栏高度不该随缩放变');

  // 纯视图状态：零事务、零 dirty、磁盘三件套一个字节都不动。
  assert.equal(await probe(page, 'transactions'), beforeTx, '缩放不产生事务');
  assert.deepEqual(await dirtyOf(page), beforeDirty, '缩放不进 dirty');
  assert.equal(await probe(page, 'engineUndoDepth'), 0, '引擎 undo 栈仍为空');
  assert.deepEqual(await fixture.bytes(), before, '缩放不写盘');
  assert.deepEqual(pageErrors, []);
});

test('150% 下点 C4：选区落在点的那一格（命中偏移 = 0）', async (t) => {
  const fixture = await createZoomFixtureWorkbook();
  t.after(async () => fixture.cleanup());
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);

  await zoomTo(page, 150);
  await waitFor(page, () => window.sheetdownProbe.zoom() === 1.5);
  assert.equal(await probe(page, 'select', 'A1'), true);
  await page.waitForTimeout(200);
  const beforeTx = await probe(page, 'transactions');

  // 用引擎布局算出的 C4 右下角往里挪一点：指针落在 C4 里面。
  const corner = await probe(page, 'cellCorner', 'C4');
  assert.ok(corner !== null);
  await page.mouse.click(corner.x - 24, corner.y - 10);
  await waitFor(page, () => {
    const selection = window.sheetdownProbe.selection();
    return selection !== null && selection.row === 3 && selection.col === 2;
  });

  const selection = await page.evaluate(() => window.sheetdownProbe.selection());
  assert.equal(selection.row, 3, '行应当是 C4 所在的那一行');
  assert.equal(selection.col, 2, '列应当是 C4 所在的那一列');
  assert.equal(await probe(page, 'transactions'), beforeTx, '点一下不产生事务');
  assert.equal(await probe(page, 'cell', 'C4'), null, 'C4 本来就是空的，不该被写东西');
  await page.waitForTimeout(300);
  assert.deepEqual(pageErrors, []);
});

test('150% 下拖填充柄 C2 → C5：公式逐行正确、只产生一笔事务', async (t) => {
  const fixture = await createZoomFixtureWorkbook();
  t.after(async () => fixture.cleanup());
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);

  await zoomTo(page, 150);
  await waitFor(page, () => window.sheetdownProbe.zoom() === 1.5);
  assert.equal(await probe(page, 'select', 'C2'), true);
  await page.waitForTimeout(250);
  const beforeTx = await probe(page, 'transactions');
  await dragFill(page, 'C2', 'C5');

  await waitFor(
    page,
    () =>
      window.sheetdownProbe.cell('C5') === 80 && window.sheetdownProbe.formula('C3') === '=A3*2',
  );
  await waitFor(page, async () => {
    const snapshot = await window.sheetdown.getSnapshot(window.sheetdownActiveTabId);
    return (snapshot.sheets?.[0]?.formulas ?? []).length === 4;
  });
  assert.equal(await probe(page, 'cell', 'C3'), 40);
  assert.equal(await probe(page, 'cell', 'C4'), 60);
  assert.equal(await probe(page, 'transactions'), beforeTx + 1, '一次拖拽 = 一笔事务');

  // 保存之后 formula.tsv 是逐行的相对引用：证明填充落点就在 C3:C5，没有偏到隔壁列。
  await pressShortcut(page, 's');
  await waitFor(page, async () => {
    const snapshot = await window.sheetdown.getSnapshot(window.sheetdownActiveTabId);
    return Array.isArray(snapshot?.dirty) && snapshot.dirty.length === 0;
  });
  assert.equal(await fixture.formulaText(), 'C2\t=A2*2\nC3\t=A3*2\nC4\t=A4*2\nC5\t=A5*2\n');
  assert.deepEqual(pageErrors, []);
});

test('切 sheet 与切标签：缩放分别保持、互不串（每个标签一份）', async (t) => {
  const first = await createZoomFixtureWorkbook('zoom-book-a');
  const second = await createZoomFixtureWorkbook('zoom-book-b');
  t.after(async () => {
    await first.cleanup();
    await second.cleanup();
  });
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, first.dir);
  await zoomTo(page, 150);
  await waitFor(page, () => window.sheetdownProbe.zoom() === 1.5);
  const beforeTx = await probe(page, 'transactions');

  // 切 sheet：整份工作簿重建，缩放要重新贴上去。
  await page.getByTestId('sheet-other').click();
  await page.waitForFunction(() => window.sheetdownProbe?.sheet() === 'other', null, {
    timeout: 20_000,
  });
  await page.waitForFunction(() => window.sheetdownProbe?.rendered(), null, { timeout: 30_000 });
  await waitFor(page, () => window.sheetdownProbe.zoom() === 1.5);
  assert.equal(await page.getByTestId('zoom-value').innerText(), '150%');
  await page.getByTestId('sheet-grid').click();
  await page.waitForFunction(() => window.sheetdownProbe?.sheet() === 'grid', null, {
    timeout: 20_000,
  });
  await waitFor(page, () => window.sheetdownProbe.zoom() === 1.5);

  // 再开一个标签：它有自己的 100%，把 A 的 150% 配成它的 110%。
  await openAnother(app, page, second.dir);
  await page.getByTestId('tab-zoom-book-b').waitFor({ timeout: 30_000 });
  await waitFor(page, () => window.sheetdownProbe.zoom() === 1);
  assert.equal(await page.getByTestId('zoom-value').innerText(), '100%');
  await zoomTo(page, 110);
  await waitFor(page, () => window.sheetdownProbe.zoom() === 1.1);

  // 切回 A：仍是 150%；A 的缩放没有影响 B。
  await page.getByTestId('tab-zoom-book-a').click();
  await page.waitForFunction(
    () => document.querySelector('[data-testid="workbook-title"]')?.textContent === 'zoom-book-a',
    null,
    { timeout: 20_000 },
  );
  await waitFor(page, () => window.sheetdownProbe.zoom() === 1.5);
  assert.equal(await page.getByTestId('zoom-value').innerText(), '150%');

  assert.equal(await probe(page, 'transactions'), beforeTx, '切表 / 切标签本身不产生事务');
  assert.deepEqual(await dirtyOf(page), [], '缩放不进 dirty');
  await page.getByTestId('tab-zoom-book-b').click();
  await page.waitForFunction(
    () => document.querySelector('[data-testid="workbook-title"]')?.textContent === 'zoom-book-b',
    null,
    { timeout: 20_000 },
  );
  await waitFor(page, () => window.sheetdownProbe.zoom() === 1.1);
  assert.deepEqual(pageErrors, []);
});

test('150% 下冻结的行照样点得准；列宽拖拽按场景像素增长', async (t) => {
  const fixture = await createZoomFixtureWorkbook();
  t.after(async () => fixture.cleanup());
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);

  await zoomTo(page, 150);
  await waitFor(page, () => window.sheetdownProbe.zoom() === 1.5);

  // 冻结第一行（走引擎的原生命令，被 beforeCommandExecuted 接管成一笔 meta.set）。
  assert.equal(await probe(page, 'nativeSetFrozen', 1, 0), true);
  await waitFor(page, () => window.sheetdownProbe.freeze().rows === 1);
  await page.waitForTimeout(300);

  // 冻结区里的格与普通区的格都点得准（命中判定由引擎按缩放算）。
  for (const target of [
    { a1: 'B1', row: 0, col: 1 },
    { a1: 'C4', row: 3, col: 2 },
  ]) {
    const corner = await probe(page, 'cellCorner', target.a1);
    assert.ok(corner !== null);
    await page.mouse.click(corner.x - 24, corner.y - 10);
    await waitFor(
      page,
      (expected) => {
        const selection = window.sheetdownProbe.selection();
        return (
          selection !== null && selection.row === expected.row && selection.col === expected.col
        );
      },
      target,
    );
  }

  // 拖 B 列的右边界：屏幕 60px 在 150% 下是场景 40px。
  const before = await probe(page, 'columnWidth', 1);
  const edge = await probe(page, 'columnBoundary', 1);
  assert.ok(edge !== null);
  await page.mouse.move(edge.x, edge.y);
  await page.mouse.move(edge.x, edge.y);
  await page.waitForTimeout(300);
  await page.mouse.down();
  for (let step = 1; step <= 12; step += 1) {
    await page.mouse.move(edge.x + (60 * step) / 12, edge.y);
    await page.waitForTimeout(16);
  }
  await page.mouse.up();
  await waitFor(page, (start) => window.sheetdownProbe.columnWidth(1) !== start, before);
  const after = await probe(page, 'columnWidth', 1);
  assert.ok(
    Math.abs(after - before - 40) <= 2,
    `150% 下拖 60px 屏幕应当约等于 40px 列宽（实际 +${after - before}）`,
  );
  // 缩放之后照样能滚：滚轮一滚 offsetY 就变大，缩放比例不变。
  const beforeScroll = await probe(page, 'scroll');
  assert.ok(beforeScroll !== null);
  const gridBox = await page.getByTestId('grid').boundingBox();
  assert.ok(gridBox !== null);
  await page.mouse.move(gridBox.x + gridBox.width / 2, gridBox.y + gridBox.height / 2);
  await page.mouse.wheel(0, 600);
  await waitFor(
    page,
    (start) => (window.sheetdownProbe.scroll()?.offsetY ?? 0) > start.offsetY,
    beforeScroll,
  );
  assert.equal(await probe(page, 'zoom'), 1.5, '滚动不该改缩放');
  await page.waitForTimeout(300);
  assert.deepEqual(pageErrors, []);
});

test('快捷键：Ctrl+= 放大、Ctrl+- 缩小、Ctrl+Alt+0 重置；Ctrl+0 仍是隐藏列；50% / 200% 到边界置灰', async (t) => {
  const fixture = await createZoomFixtureWorkbook();
  t.after(async () => fixture.cleanup());
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);

  // 焦点给网格：快捷键走应用的捕获阶段，但别让指针停在某个按钮上。
  await page.getByTestId('grid').click({ position: { x: 40, y: 40 } });
  const beforeTx = await probe(page, 'transactions');
  const beforeApplies = await probe(page, 'applies');
  await pressShortcut(page, '=');
  await waitFor(page, () => window.sheetdownProbe.zoom() === 1.1);
  await pressShortcut(page, '=');
  await waitFor(page, () => window.sheetdownProbe.zoom() === 1.2);
  await pressShortcut(page, '-');
  await waitFor(page, () => window.sheetdownProbe.zoom() === 1.1);

  // `Ctrl+0`（不带 Alt）仍然是 Excel 的「隐藏列」：选整列按一下，列藏起来、缩放一点不动。
  // 这条钉住"以后谁也别再把 Ctrl+0 改成缩放重置"。
  assert.equal(await probe(page, 'selectColumns', 0, 1), true);
  await pressShortcut(page, '0');
  await page.waitForFunction(() => window.sheetdownProbe.columnHidden(0) === true, null, {
    timeout: 15_000,
  });
  assert.equal(await probe(page, 'zoom'), 1.1, 'Ctrl+0 是隐藏列，不该改缩放');

  // 缩放重置是 `Ctrl+Alt+0`（状态栏点百分比是同一个动作）。
  await pressShortcut(page, 'Alt+0');
  await waitFor(page, () => window.sheetdownProbe.zoom() === 1);
  assert.equal(await page.getByTestId('zoom-value').innerText(), '100%');

  // 无冲突别名同样可用：`Ctrl+Alt+=` / `Ctrl+Alt+-`（引擎与命令表都没占用这条组合）。
  await pressShortcut(page, 'Alt+=');
  await waitFor(page, () => window.sheetdownProbe.zoom() === 1.1);
  await pressShortcut(page, 'Alt+-');
  await waitFor(page, () => window.sheetdownProbe.zoom() === 1);

  // 上边界 200%：再点 + 不动，按钮置灰。
  await zoomTo(page, 200);
  await waitFor(page, () => window.sheetdownProbe.zoom() === 2);
  assert.equal(await page.getByTestId('zoom-in').isDisabled(), true, '200% 时 + 置灰');
  assert.equal(await page.getByTestId('zoom-value').innerText(), '200%');
  await pressShortcut(page, '=');
  await page.waitForTimeout(200);
  assert.equal(await probe(page, 'zoom'), 2, '到顶之后快捷键也不再放大');

  // 下边界 50%：− 置灰，比例停在 0.5。
  await zoomTo(page, 50);
  await waitFor(page, () => window.sheetdownProbe.zoom() === 0.5);
  assert.equal(await page.getByTestId('zoom-out').isDisabled(), true, '50% 时 − 置灰');
  await pressShortcut(page, '-');
  await page.waitForTimeout(200);
  assert.equal(await probe(page, 'zoom'), 0.5, '到底之后快捷键也不再缩小');

  // 点百分比本身 = 回到 100%。
  await page.getByTestId('zoom-value').click();
  await waitFor(page, () => window.sheetdownProbe.zoom() === 1);
  assert.equal(await page.getByTestId('zoom-value').innerText(), '100%');

  // 公式栏聚焦时缩放键也不落到引擎自己的缩放上：否则引擎比例被改掉、状态栏还写着旧数字。
  await page.getByTestId('formula-bar-input').click();
  await pressShortcut(page, '=');
  await waitFor(page, () => window.sheetdownProbe.zoom() === 1.1);
  assert.equal(await page.getByTestId('zoom-value').innerText(), '110%');
  await page.keyboard.press('Escape');
  await pressShortcut(page, 'Alt+0');
  await waitFor(page, () => window.sheetdownProbe.zoom() === 1);
  // 整条用例里唯一一笔事务来自 Ctrl+0 的「隐藏列」；缩放本身一笔都不该有。
  assert.equal(await probe(page, 'applies'), beforeApplies + 1, '只有隐藏列那一笔');
  assert.equal(await probe(page, 'transactions'), beforeTx, '缩放不产生值事务');
  assert.deepEqual(pageErrors, []);
});
