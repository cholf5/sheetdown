/**
 * 隐藏 / 显示行列 e2e：**命令 → style.set → 保存成 `hidden` / `hidden: false`**。
 *
 * 三个用例，各自钉一件事：
 *
 * 1. 隐藏列之后**坐标不漂**：B2 还是 B2（值、类型、样式都一样），工作簿没重建，
 *    诊断面板一个字符都没变；连按两次只有第一次产生事务（幂等），保存后磁盘只多一条 `B:B { hidden }`。
 *    取消隐藏走“已隐藏”提示条：被隐藏的列宽为 0、点不到，提示条先把它选中再取消隐藏。
 * 2. 隐藏 B 列之后改 C2：保存后 `data.tsv` 只有那一行变，而且改的确实是 C2（不是错位一列）。
 * 3. 行同一条链路（`3:3`），换由快捷键取消隐藏——隐藏的行同样能重新选中。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright';
import { createVisibilityFixtureWorkbook } from './fixture.mjs';
import { pressShortcut } from './shortcuts.mjs';
import { waitForDirtyUnit, waitForSnapshotCell, waitForTransactions } from './wait.mjs';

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
  // 模型挂上 ≠ 画布画好：右键菜单作用在 canvas 上，等它真的出来再点。
  await page.waitForFunction(() => window.sheetdownProbe?.rendered() === true, null, {
    timeout: 15_000,
  });
}

async function save(page) {
  // macOS 上 Cmd+S 偶发被原生菜单抢一拍（Ctrl 没有这个问题），重按一次不影响语义：
  // 两次都没写盘时下面的断言仍然会把真实状态报出来。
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
      if (attempt === 1) {
        const state = await page.evaluate(() => ({
          status: document.querySelector('[data-testid="status"]')?.textContent ?? null,
          badge: document.querySelector('[data-testid="dirty-badge"]')?.textContent ?? null,
        }));
        throw new Error(`保存没有完成：${JSON.stringify(state)}`, { cause: error });
      }
    }
  }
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

const probe = (page, method, ...args) =>
  page.evaluate(({ method: target, args: values }) => window.sheetdownProbe[target](...values), {
    method,
    args,
  });

function ruleCount(css, selector) {
  // 一条规则一行：选择器后面紧跟一个空格（`B { … }` / `B:B { hidden }`）。
  return css.split('\n').filter((line) => line.trimStart().startsWith(`${selector} `)).length;
}

test('隐藏列：坐标不漂、连按两次幂等、磁盘只多一条 B:B 规则；提示条把 B 列放回来', async (t) => {
  const fixture = await createVisibilityFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);

  const before = {
    style: await fixture.style(),
    cell: await probe(page, 'cell', 'B2'),
    type: await probe(page, 'cellType', 'B2'),
    style0: await probe(page, 'cellStyle', 'B2'),
    workbook: await probe(page, 'workbookId'),
    // 只比诊断**列表**：脏的时候标题旁会多一个「基于未保存内容」标签，那是预期行为。
    diagnostics: await page.getByTestId('diagnostics').locator('ul').first().innerText(),
  };
  assert.equal(before.cell, '2', '夹具的 B2 是 2');
  assert.equal(
    await probe(page, 'hasNativeVisibilityCommands'),
    false,
    'Univer 自带的隐藏 / 显示行列命令必须已经被注销（否则又是一条不产生事务的通道）',
  );

  // 点列标在 canvas 上不可靠，用探针把选择模型设成“整列 B”——与点列标是同一种选区。
  assert.equal(await probe(page, 'selectColumns', 1, 1), true);
  assert.equal(
    (await page.evaluate(() => window.sheetdownProbe.selection()))?.kind,
    'columns',
    '选区是整列类型',
  );

  // 隐藏列的键位就是 Excel 的 `Ctrl+0`（缩放重置用的是 `Ctrl+Alt+0`，见 `zoom.test.mjs`）。
  await pressShortcut(page, '0');
  await page.waitForFunction(() => window.sheetdownProbe.columnHidden(1) === true, null, {
    timeout: 15_000,
  });
  await page.waitForFunction(
    () => document.querySelector('[data-testid="status"]')?.textContent?.includes('已隐藏列'),
    null,
    { timeout: 15_000 },
  );

  // 坑 1：隐藏只改可见性，不改坐标。
  assert.equal(await probe(page, 'cell', 'B2'), before.cell, 'B2 的值不变');
  assert.equal(await probe(page, 'cellType', 'B2'), before.type, 'B2 的类型不变');
  assert.deepEqual(await probe(page, 'cellStyle', 'B2'), before.style0, 'B2 的样式不变');
  assert.equal(await probe(page, 'workbookId'), before.workbook, '隐藏不能重建工作簿');
  assert.equal(
    await page.getByTestId('diagnostics').locator('ul').first().innerText(),
    before.diagnostics,
    '诊断列表的内容一个字都不能变（脏的时候只是多一个"基于未保存内容"标签）',
  );
  assert.equal(
    await page.getByTestId('diagnostic-source').getAttribute('data-source'),
    'memory',
    '有未保存改动时，面板必须标明基于未保存内容',
  );

  // 坑 2：再按一次是幂等的——不产生第二笔事务，状态栏说明白“已经是隐藏的”。
  await pressShortcut(page, '0');
  await page.waitForFunction(
    () => document.querySelector('[data-testid="status"]')?.textContent?.includes('已经是隐藏'),
    null,
    { timeout: 15_000 },
  );
  assert.equal(await probe(page, 'columnHidden', 1), true, '仍然是隐藏的');

  await save(page);
  const afterHide = await fixture.style();
  assert.ok(afterHide.startsWith(before.style), '原有规则与注释必须逐字节不变');
  const appended = afterHide.slice(before.style.length).trim();
  assert.equal(appended, 'B:B { hidden }', '只多了一条 B:B 规则，没有第二条 hidden');
  assert.equal(ruleCount(afterHide, 'B:B'), 1, 'B:B 规则只有一条');
  assert.equal(afterHide.includes('hidden: false'), false, '没有写进取消值');
  assert.equal(ruleCount(afterHide, 'B {'), 1, '原来的单字母规则原样留着');
  checkErrors(fixture.dir);

  // 取消隐藏的入口：被隐藏的列点不到，提示条先选中它再取消隐藏。
  const chip = page.getByTestId('hidden-columns-1');
  await chip.waitFor({ timeout: 15_000 });
  assert.ok((await chip.innerText()).includes('列 B'), '提示条说清隐藏了哪一列');
  await chip.click();
  await page.waitForFunction(() => window.sheetdownProbe.columnHidden(1) === false, null, {
    timeout: 15_000,
  });
  assert.equal(
    (await page.evaluate(() => window.sheetdownProbe.selection()))?.kind,
    'columns',
    '提示条把隐藏的列重新选成了整列选区',
  );
  await page.getByTestId('hidden-indicator').waitFor({ state: 'detached', timeout: 15_000 });

  await save(page);
  const afterShow = await fixture.style();
  assert.ok(afterShow.startsWith(before.style), '取消隐藏也不能动其他规则的字节');
  // 取消值是 hidden: false，**不是**把整条规则删掉。
  assert.equal(afterShow.slice(before.style.length).trim(), 'B:B { hidden: false }');
  assert.equal(ruleCount(afterShow, 'B:B'), 1, 'B:B 规则仍然只有一条');
  checkErrors(fixture.dir);

  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('隐藏 B 列后改 C2：保存后 data.tsv 只有那一行变，改的是 C2', async (t) => {
  const fixture = await createVisibilityFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);

  const beforeData = await fixture.data();
  const beforeStyle = await fixture.style();
  assert.equal(await probe(page, 'selectColumns', 1, 1), true);

  // 右键菜单：Univer 自己的 contextMenu 关掉了，这一份是应用层的。
  await page.getByTestId('grid').click({ button: 'right', position: { x: 240, y: 120 } });
  const menu = page.getByTestId('grid-context-menu');
  await menu.waitFor({ timeout: 15_000 });
  assert.equal(await page.getByTestId('menu-view.hide-columns').isDisabled(), false);
  assert.equal(
    await page.getByTestId('menu-view.hide-rows').isDisabled(),
    true,
    '整列选区里“隐藏行”不该可用',
  );
  await page.getByTestId('menu-view.hide-columns').click();
  await page.waitForFunction(() => window.sheetdownProbe.columnHidden(1) === true, null, {
    timeout: 15_000,
  });

  // 在隐藏了 B 列的状态下改 C2。
  await page.getByTestId('grid').click({ position: { x: 40, y: 40 } });
  assert.equal(await probe(page, 'select', 'C2'), true);
  await page.waitForFunction(() => document.activeElement?.tagName === 'DIV', null, {
    timeout: 10_000,
  });
  // 隐藏 B 列已经让 dirty 非空（`style:grid:...`），所以“有脏标记”证明不了这一笔输入。
  // 三个信号各钉一件事：事务计数（已交给主进程）→ 具体的 cell 脏单元（落账的是 C2 这一格，
  // 不是隐藏样式留下的旧账）→ 快照里这一格的值就是 99（不是旧值）。
  const beforeEdit = await probe(page, 'transactions');
  await page.keyboard.type('99');
  await page.keyboard.press('Enter');
  await waitForTransactions(page, beforeEdit + 1, 15_000);
  await waitForDirtyUnit(page, 'cell:grid:1:2', 15_000);
  await waitForSnapshotCell(
    page,
    'C2',
    { kind: 'number', literal: '99' },
    { sheet: 'grid', timeout: 15_000 },
  );
  await page.getByTestId('dirty-badge').waitFor({ timeout: 15_000 });
  assert.equal(String(await probe(page, 'cell', 'C2')), '99');
  assert.equal(await probe(page, 'cell', 'B2'), '2', '隐藏的列里那一格没被顺手改掉');

  await save(page);

  const afterData = await fixture.data();
  const beforeLines = beforeData.split('\n');
  const afterLines = afterData.split('\n');
  assert.equal(afterLines.length, beforeLines.length, '行数不变（没有多出 / 少掉一行）');
  const changed = afterLines
    .map((line, index) => (line === beforeLines[index] ? null : index))
    .filter((index) => index !== null);
  assert.deepEqual(changed, [1], '只有第 2 行（C2 所在行）变了');
  // 前两列一个字节都不动，只有第三列（C2）变成 99——不是被隐藏影响后的错位。
  const beforeFields = beforeLines[1].split('\t');
  const afterFields = afterLines[1].split('\t');
  assert.deepEqual(afterFields.slice(0, 2), beforeFields.slice(0, 2), 'A2 / B2 没被顺手改掉');
  assert.equal(afterFields[2], '99', '改的是第三列（C2）');
  assert.equal(afterLines[2], beforeLines[2], '第 3 行原样');
  checkErrors(fixture.dir);

  const css = await fixture.style();
  assert.equal(css.slice(beforeStyle.length).trim(), 'B:B { hidden }');

  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('隐藏行：3:3 写盘；隐藏之后仍然能重新选中它并取消隐藏', async (t) => {
  const fixture = await createVisibilityFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);

  const before = await fixture.style();
  assert.equal(await probe(page, 'selectRows', 2, 1), true);
  assert.equal(
    (await page.evaluate(() => window.sheetdownProbe.selection()))?.kind,
    'rows',
    '选区是整行类型',
  );

  await pressShortcut(page, '9');
  await page.waitForFunction(() => window.sheetdownProbe.rowHidden(2) === true, null, {
    timeout: 15_000,
  });
  assert.equal(await probe(page, 'rowHidden', 1), false, '只隐藏了第 3 行');
  assert.equal(await probe(page, 'cell', 'A3'), '4', '第 3 行的值还在，只是看不见');

  await save(page);
  const hidden = await fixture.style();
  assert.equal(hidden.slice(before.length).trim(), '3:3 { hidden }');

  // 隐藏的行同样能选中（选择模型不看可见性），于是快捷键就能把它放回来。
  assert.equal(await probe(page, 'selectRows', 2, 1), true);
  await pressShortcut(page, 'Shift+9');
  await page.waitForFunction(() => window.sheetdownProbe.rowHidden(2) === false, null, {
    timeout: 15_000,
  });
  await save(page);
  const shown = await fixture.style();
  assert.equal(shown.slice(before.length).trim(), '3:3 { hidden: false }');
  checkErrors(fixture.dir);

  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});
