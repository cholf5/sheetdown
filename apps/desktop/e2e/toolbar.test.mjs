/**
 * 工具栏 e2e：**按钮只是命令的另一种按法**，所以断言落在"命令的结果"上，而不是按钮自己。
 *
 * 六条：
 * 1. 选中 B2 → 点加粗 → 保存后 `style.css` 只追加一条 B2 规则（逐字节对比）；
 * 2. 字体色色板：点预设色 → 保存后只多一条颜色规则；
 * 3. 加粗按钮反射生效样式：按下 → 再点一次回到未按下；
 * 4. 多选一块 → 点「字号 +」→ 整块都变（与命令/快捷键同一条路径），保存后是一条矩形规则；
 * 5. 点完按钮选区还在、焦点还在网格——直接敲字能落进原格；
 * 6. 样式不一致的多选显示混合态，不谎报成已按下。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright';
import { createStyleEditFixtureWorkbook } from './fixture.mjs';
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
  await page.getByTestId('sheet-styled').waitFor({ timeout: 15_000 });
  await page.getByTestId('sheet-styled').click();
  await page.waitForFunction(() => window.sheetdownProbe?.sheet() === 'styled', null, {
    timeout: 15_000,
  });
  // 引擎挂上画布 / 重算静下来之后指针才真的落在网格上（与其它拖拽用例同一口等待）。
  await page.waitForFunction(() => window.sheetdownProbe?.rendered() === true, null, {
    timeout: 20_000,
  });
  await page.waitForFunction(() => window.sheetdownProbe?.recalc()?.pending === false, null, {
    timeout: 20_000,
  });
  await page.waitForTimeout(200);
}

async function save(page) {
  await pressShortcut(page, 's');
  await page.waitForFunction(
    () => document.querySelector('[data-testid="status"]')?.textContent?.includes('已保存'),
    null,
    { timeout: 15_000 },
  );
}

const probe = (page, method, ...args) =>
  page.evaluate(({ method: target, args: values }) => window.sheetdownProbe[target](...values), {
    method,
    args,
  });

async function pressedOf(page, testId) {
  return page.getAttribute(`[data-testid="${testId}"]`, 'aria-pressed');
}

async function waitPressed(page, testId, expected) {
  await page.waitForFunction(
    ({ id, value }) =>
      document.querySelector(`[data-testid="${id}"]`)?.getAttribute('aria-pressed') === value,
    { id: testId, value: expected },
    { timeout: 10_000 },
  );
}

/** 真实鼠标从 a1 格拖到 b1 格（矩形选区）；坐标由探针算，不依赖固定像素。 */
async function dragCells(page, a1, b1) {
  await page.getByTestId('grid').click({ position: { x: 40, y: 40 } });
  await page.waitForTimeout(150);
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

test('选中 B2 点加粗：style.css 只追加一条规则，保存字节对', async (t) => {
  const fixture = await createStyleEditFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);

  const before = await fixture.style();
  assert.equal(await probe(page, 'select', 'B2'), true);
  await page.getByTestId('style-bold').click();
  await page.waitForFunction(() => window.sheetdownProbe.cellStyle('B2')?.bl === 1, null, {
    timeout: 15_000,
  });

  await save(page);
  const after = await fixture.style();
  assert.ok(after.startsWith(before), '原有规则与注释必须逐字节不变');
  assert.equal(after.slice(before.length).trim(), 'B2 { bold }', '只多了一条 B2 规则');
  assert.equal(after.match(/^B2\b/gmu)?.length, 1, '不应该出现重复的 B2 规则');

  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('字体色色板：选一格 → 点预设色 → 保存后只多一条颜色规则', async (t) => {
  const fixture = await createStyleEditFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);

  const before = await fixture.style();
  assert.equal(await probe(page, 'select', 'B2'), true);
  await page.getByTestId('style-color').click();
  await page.getByTestId('style-color-palette').waitFor({ timeout: 10_000 });
  await page.getByTestId('style-color-C00000').click();
  await page.waitForFunction(
    () => window.sheetdownProbe.cellStyle('B2')?.cl?.rgb === '#C00000',
    null,
    { timeout: 15_000 },
  );

  await save(page);
  const after = await fixture.style();
  assert.ok(after.startsWith(before), '原有规则与注释必须逐字节不变');
  assert.equal(after.slice(before.length).trim(), 'B2 { color: #C00000 }', '只多了一条颜色规则');

  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('加粗按钮反射生效样式：按下 → 取消后回到未按下', async (t) => {
  const fixture = await createStyleEditFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);

  assert.equal(await pressedOf(page, 'style-bold'), 'false', '初始不是按下态');
  assert.equal(await probe(page, 'select', 'B2'), true);
  await page.getByTestId('style-bold').click();
  await page.waitForFunction(() => window.sheetdownProbe.cellStyle('B2')?.bl === 1, null, {
    timeout: 15_000,
  });
  await waitPressed(page, 'style-bold', 'true');

  await page.getByTestId('style-bold').click();
  await page.waitForFunction(() => window.sheetdownProbe.cellStyle('B2')?.bl === 0, null, {
    timeout: 15_000,
  });
  await waitPressed(page, 'style-bold', 'false');

  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('多选一块点字号加：整块都变，保存后是一条矩形规则', async (t) => {
  const fixture = await createStyleEditFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);

  await dragCells(page, 'B2', 'C3');
  await page.waitForFunction(() => window.sheetdownProbe.selection()?.a1 === 'B2:C3', null, {
    timeout: 10_000,
  });

  const before = await fixture.style();
  await page.getByTestId('style-size-plus').click();
  await page.waitForFunction(
    () =>
      window.sheetdownProbe.cellStyle('B2')?.fs === 13 &&
      window.sheetdownProbe.cellStyle('C3')?.fs === 13,
    null,
    { timeout: 15_000 },
  );
  // 显示也跟着更新：选区生效字号是 13，不是“混合”。
  await page.waitForFunction(
    () => {
      const input = document.querySelector('[data-testid="style-size-value"]');
      return input?.value === '13' && input?.getAttribute('data-mixed') === 'false';
    },
    null,
    { timeout: 10_000 },
  );

  await save(page);
  const after = await fixture.style();
  assert.ok(after.startsWith(before), '原有规则与注释必须逐字节不变');
  assert.equal(after.slice(before.length).trim(), 'B2:C3 { size: 13 }', '整块是一条规则');
  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('点完按钮选区还在、焦点还在网格：接着敲字落进原格', async (t) => {
  const fixture = await createStyleEditFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);

  await page.getByTestId('grid').click({ position: { x: 40, y: 40 } });
  assert.equal(await probe(page, 'select', 'B2'), true);
  await page.waitForFunction(() => document.activeElement?.tagName === 'DIV', null, {
    timeout: 10_000,
  });

  await page.getByTestId('style-bold').click();
  await page.waitForFunction(() => window.sheetdownProbe.cellStyle('B2')?.bl === 1, null, {
    timeout: 15_000,
  });
  assert.equal((await probe(page, 'selection'))?.a1, 'B2', '点按钮之后选区仍应存在');
  assert.equal(
    await page.evaluate(() => document.activeElement?.tagName),
    'DIV',
    '点按钮之后焦点仍在网格',
  );

  // 不点回网格，直接接着敲：这一笔必须落进 B2。
  await page.keyboard.type('typed');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.sheetdownProbe.cell('B2') === 'typed', null, {
    timeout: 15_000,
  });

  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('样式不一致的多选显示混合态，不谎报成已按下', async (t) => {
  const fixture = await createStyleEditFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);

  // 只把 B2 加粗，然后把 B2:C2 一起选上。
  assert.equal(await probe(page, 'select', 'B2'), true);
  await page.getByTestId('style-bold').click();
  await page.waitForFunction(() => window.sheetdownProbe.cellStyle('B2')?.bl === 1, null, {
    timeout: 15_000,
  });
  await dragCells(page, 'B2', 'C2');
  await page.waitForFunction(() => window.sheetdownProbe.selection()?.a1 === 'B2:C2', null, {
    timeout: 10_000,
  });

  await waitPressed(page, 'style-bold', 'mixed');
  assert.equal(await pressedOf(page, 'style-italic'), 'false', '斜体没有被按下，不能跟着谎报');
  assert.equal(
    await page.evaluate(() =>
      document.querySelector('[data-testid="style-bold"]')?.getAttribute('aria-pressed'),
    ),
    'mixed',
    '加粗必须显示混合，而不是随便选一个',
  );

  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});
