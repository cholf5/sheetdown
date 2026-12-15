/**
 * 列宽 / 行高拖拽 e2e：**用真指针去抓 Univer 自己的拉伸手柄**。
 *
 * 我们的做法是接管引擎的落点命令（`DeltaColumnWidthCommand` / `DeltaRowHeightCommand`），
 * 拖拽与幽灵线仍然由引擎画。于是这几条必须成立，也是下面每个用例的主题：
 *
 * 1. 拖拽期间 **0 事务**（`probe.applies()` 不动、工作簿不重建），松手才 **1 笔**；
 * 2. 宽度以**我们写的那一笔**为准（读 `probe.columnWidth`，不是读我们的意图），
 *    磁盘上只有一条 `B:B { width: N }`；
 * 3. Esc = 这次不算：宽度回到起始、无脏标记、磁盘与事务计数都不动；
 * 4. 拖到 5px 会被钳到 12px 并说一句话，保存后 `sd check` 仍然是 0 error；
 * 5. 行高同理（`2:2 { height: N }`），并且与改单元格值互不干扰。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright';
import { createResizeFixtureWorkbook } from './fixture.mjs';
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
  await page.getByTestId('sheet-sizes').waitFor({ timeout: 15_000 });
  await page.getByTestId('sheet-sizes').click();
  await page.waitForFunction(() => window.sheetdownProbe?.sheet() === 'sizes', null, {
    timeout: 15_000,
  });
  // 模型先就绪，canvas 要再过一会才有尺寸——拖拽必须等真画出来，否则指针打空。
  await page.waitForFunction(() => window.sheetdownProbe?.rendered(), null, { timeout: 30_000 });
}

const probe = (page, method, ...args) =>
  page.evaluate(({ method: target, args: values }) => window.sheetdownProbe[target](...values), {
    method,
    args,
  });

const statusText = (page) => page.getByTestId('status').innerText();

async function save(page) {
  await pressShortcut(page, 's');
  await page.waitForFunction(
    () => document.querySelector('[data-testid="status"]')?.textContent?.includes('已保存'),
    null,
    { timeout: 15_000 },
  );
}

function checkErrors(dir) {
  const result = spawnSync(process.execPath, [cliBin, 'check', dir, '--json'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, `sd check 应该通过：${result.stdout}\n${result.stderr}`);
  const report = JSON.parse(result.stdout);
  assert.equal(report.summary.errors, 0, `sd check 不应该有 error：${result.stdout}`);
}

function ruleCount(css, selector) {
  return css.split('\n').filter((line) => line.trimStart().startsWith(`${selector} `)).length;
}

/**
 * 把手悬停在边界的拉伸手柄上。
 *
 * 必须真的停一会儿：手柄是引擎在 pointermove 里按帧定位的场景对象，
 * 移动完立刻按下会打在空处（拖拽根本不会开始）。
 */
async function grab(page, from) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.move(from.x, from.y);
  await page.waitForTimeout(350);
  await page.mouse.down();
}

/**
 * 抓住手柄，一路拖到 `dx` / `dy`，返回松手前的读数。
 *
 * 每步隔一帧（16ms）：既是真人拖拽的节奏，也让引擎的 pointermove 一帧一帧地收到——
 * 一口气连发 60 个 move，事件会塌进同一帧，拖拽根本不成立。默认 60 步 ≈ 1 秒。
 */
async function drag(page, from, dx, steps = 60, dy = 0) {
  await grab(page, from);
  let midApplies = null;
  let midWidth = null;
  for (let step = 1; step <= steps; step += 1) {
    await page.mouse.move(from.x + (dx * step) / steps, from.y + (dy * step) / steps);
    if (step === steps) {
      midApplies = await probe(page, 'applies');
      midWidth = await probe(page, 'columnWidth', 1);
    }
    await page.waitForTimeout(16);
  }
  return { midApplies, midWidth, release: async () => page.mouse.up() };
}

test('拖 B 列右边界：拖拽中 0 笔、松手 1 笔，磁盘只多一条 B:B', async (t) => {
  const fixture = await createResizeFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);

  const before = {
    style: await fixture.style(),
    applies: await probe(page, 'applies'),
    workbook: await probe(page, 'workbookId'),
    width: await probe(page, 'columnWidth', 1),
  };
  assert.equal(before.width, 120, 'B 列起始宽度 120px');

  const boundary = await probe(page, 'columnBoundary', 1);
  assert.ok(boundary !== null, '应该能算出 B 列的右边界');
  const started = await drag(page, boundary, 40);

  // 坑：拖拽期间一笔都不能发（引擎也没机会自己改一遍）。
  assert.equal(started.midApplies, before.applies, '拖拽过程中不应该产生任何事务');
  assert.equal(started.midWidth, 120, '松手前宽度不变');

  await started.release();
  await page.waitForFunction(() => window.sheetdownProbe.columnWidth(1) !== 120, null, {
    timeout: 15_000,
  });
  // 引擎的 delta 与指针位移差几个像素（手柄中心不等于边界线），这里只要求方向与量级对得上。
  const width = await probe(page, 'columnWidth', 1);
  assert.ok(Math.abs(width - 160) <= 4, `往右拖 40px 应该到 160 左右（实际 ${width}）`);
  assert.equal(await probe(page, 'applies'), before.applies + 1, '一次拖拽只交出一笔事务');
  assert.equal(await probe(page, 'workbookId'), before.workbook, '宽度变化不能重建工作簿');
  assert.ok((await statusText(page)).includes('B:B'), '状态栏说清改了哪一列');

  await save(page);
  const css = await fixture.style();
  assert.ok(css.startsWith(before.style), '原有规则与注释必须逐字节不变');
  // 磁盘上的值必须与界面上实测的宽度逐个像素对得上：只有我们那一笔在写。
  assert.equal(css.slice(before.style.length).trim(), `B:B { width: ${width} }`);
  assert.equal(ruleCount(css, 'B:B'), 1, 'B:B 规则只有一条');
  assert.equal(ruleCount(css, 'B'), 1, '原来那条 B 规则原样留着');
  checkErrors(fixture.dir);

  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('拖拽中按 Esc：宽度回到起始、无脏标记、磁盘与事务计数都不动', async (t) => {
  const fixture = await createResizeFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);

  const before = {
    style: await fixture.style(),
    applies: await probe(page, 'applies'),
  };

  const boundary = await probe(page, 'columnBoundary', 1);
  assert.ok(boundary !== null);
  await grab(page, boundary);
  await page.mouse.move(boundary.x + 50, boundary.y, { steps: 10 });
  await page.keyboard.press('Escape');
  await page.mouse.move(boundary.x + 90, boundary.y, { steps: 10 });
  await page.mouse.up();

  // 取消之后松手：引擎那条命令被丢掉，宽度回到起始值。
  await page.waitForFunction(() => window.sheetdownProbe.columnWidth(1) === 120, null, {
    timeout: 15_000,
  });
  assert.equal(await probe(page, 'applies'), before.applies, '取消的拖拽不能产生事务');
  assert.equal(await fixture.style(), before.style, '磁盘一个字节都不动');
  await page.getByTestId('dirty-badge').waitFor({ state: 'detached', timeout: 5_000 });
  assert.ok((await statusText(page)).includes('取消'), '要告诉用户这次拖拽被取消了');

  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('拖到 5px：钳到 12px 并提示一次，保存后 sd check 仍然 0 error', async (t) => {
  const fixture = await createResizeFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);

  const before = { style: await fixture.style() };
  const boundary = await probe(page, 'columnBoundary', 1);
  assert.ok(boundary !== null);
  // 120 → 5：往左拖 115px。
  const started = await drag(page, boundary, -115, 30);
  await started.release();

  await page.waitForFunction(() => window.sheetdownProbe.columnWidth(1) === 12, null, {
    timeout: 15_000,
  });
  const status = await statusText(page);
  assert.ok(status.includes('12'), `状态栏要说清钳到了 12px：${status}`);
  assert.ok(status.includes('下限'), `状态栏要说明这是下限：${status}`);

  await save(page);
  const css = await fixture.style();
  assert.equal(css.slice(before.style.length).trim(), 'B:B { width: 12 }');
  checkErrors(fixture.dir);

  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('拖第 2 行下边界：写 2:2 { height }，与改单元格值互不干扰', async (t) => {
  const fixture = await createResizeFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);

  const before = { style: await fixture.style(), data: await fixture.data() };
  assert.equal(await probe(page, 'rowHeight', 1), 26, '行高起始 26px');

  const boundary = await probe(page, 'rowBoundary', 1);
  assert.ok(boundary !== null, '应该能算出第 2 行的下边界');
  const started = await drag(page, boundary, 0, 30, 14);
  assert.equal(started.midApplies, await probe(page, 'applies'), '拖拽期间不产生事务');
  await started.release();
  await page.waitForFunction(() => window.sheetdownProbe.rowHeight(1) !== 26, null, {
    timeout: 15_000,
  });
  const height = await probe(page, 'rowHeight', 1);
  assert.ok(Math.abs(height - 40) <= 4, `往下拖 14px 应该到 40 左右（实际 ${height}）`);

  await save(page);
  const afterHeight = await fixture.style();
  assert.equal(afterHeight.slice(before.style.length).trim(), `2:2 { height: ${height} }`);
  assert.equal(await fixture.data(), before.data, '只改行高不能碰 data.tsv');

  // 再改一个 C2：data.tsv 只动那一行，style.css 一个字节不变。
  await page.getByTestId('grid').click({ position: { x: 40, y: 40 } });
  assert.equal(await probe(page, 'select', 'C2'), true);
  await page.waitForFunction(() => document.activeElement?.tagName === 'DIV', null, {
    timeout: 10_000,
  });
  await page.keyboard.type('99');
  await page.keyboard.press('Enter');
  await page.getByTestId('dirty-badge').waitFor({ timeout: 15_000 });
  await save(page);

  assert.equal(await fixture.style(), afterHeight, '改值不能动 style.css');
  const lines = (await fixture.data()).split('\n');
  const oldLines = before.data.split('\n');
  const changed = lines
    .map((line, index) => (line === oldLines[index] ? null : index))
    .filter((index) => index !== null);
  assert.deepEqual(changed, [1], '只有第 2 行（C2 所在行）变了');
  assert.equal(lines[1].split('\t')[2], '99', '改的是第三列（C2）');
  checkErrors(fixture.dir);

  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});
