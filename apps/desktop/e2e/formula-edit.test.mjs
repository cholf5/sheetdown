/**
 * 公式编辑 e2e：**输入 / 替换 / 删除公式**，以及撤销之后不许留下"有源无值"。
 *
 * 六条用例，与验收口径一一对应：
 * 1. 敲 `=A2*2` 到 C2 → 显示 200 → 保存后 `data.tsv` 是 200、`formula.tsv` 多一行、`sd check` 0 error；
 * 2. 敲公式后 Ctrl+Z → 值回到原样，保存后 `formula.tsv` 里仍是**上一次**的源（没有半成品）；
 * 3. 把已有公式的格子改成 `5` → 保存后条目消失、`data.tsv` 是 5；
 * 4. 把公式格按 Delete → 值空、条目消失，`formula.tsv` 因此变空 → **文件被删掉**；
 * 5. 先敲公式、再改被引用的 A2 → C2 自动重算 → 保存后两个文件都对；
 * 6. 敲 `=A2*`（写不对的公式）→ 不写源、不改值，只提示。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkWorkbook, createFileSystemStorage } from '@sheetdown/workbook';
import { _electron as electron } from 'playwright';
import { createFormulaEditFixtureWorkbook } from './fixture.mjs';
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

/**
 * 轮询一个**异步**判据（`waitForFunction` 不会等 Promise，传 async 进去等于什么都没等——
 * 这个坑踩过一次：`save()` 于是"立刻成功"，读到的是还没写的磁盘）。
 */
async function waitFor(page, predicate, arg = null, timeout = 40_000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (await page.evaluate(predicate, arg)) return;
    await page.waitForTimeout(100);
  }
  throw new Error('等待超时');
}

/** 按下 Ctrl/Cmd+S，并等到主进程把改动真的写完（快照的 dirty 清空 = 落盘成功）。 */
async function save(page) {
  // 先等这一笔编辑真的交给主进程：dirty 还空的时候按快捷键等于空存，
  // 随后“dirty 已清空”会立刻成立，磁盘却没变（在 macOS 上真实发生过）。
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

/** 等快照里的某条公式源变成期望值（源的落地比网格上的值晚一步，别抢跑）。 */
async function waitForFormula(page, coord, source) {
  const [, letters = '', row = ''] = /^([A-Z]+)(\d+)$/u.exec(coord) ?? [];
  const col = [...letters].reduce((sum, ch) => sum * 26 + (ch.charCodeAt(0) - 64), 0) - 1;
  await waitFor(
    page,
    async (at) => {
      const snapshot = await window.sheetdown.getSnapshot(window.sheetdownActiveTabId);
      const found = snapshot.sheets?.[0]?.formulas?.find(
        (formula) => formula.coordinate.row === at.row + 1 && formula.coordinate.col === at.col + 1,
      );
      return (found?.source ?? null) === at.source;
    },
    { row: Number(row) - 1, col, source },
  );
}

async function openWorkbook(app, page, dir) {
  await app.evaluate(({ dialog }, target) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
  }, dir);
  await page.getByTestId('welcome-open').click();
  await page.getByTestId('sheet-list').waitFor({ timeout: 40_000 });
  await page.waitForFunction(() => window.sheetdownProbe?.sheet() === 'calc', null, {
    timeout: 40_000,
  });
  await page.waitForFunction(() => window.sheetdownProbe?.recalc()?.pending === false, null, {
    timeout: 40_000,
  });
  // 点一下网格：键盘事件要落在网格上（卸载焦点时引擎不接输入）。
  await page.getByTestId('grid').click({ position: { x: 40, y: 40 } });
  await page.waitForFunction(() => document.activeElement?.tagName === 'DIV', null, {
    timeout: 10_000,
  });
}

async function typeInto(page, a1, text) {
  // 每次输入前都重新把焦点交给网格：Enter 之后焦点可能已经不在画布上，键就打不进去。
  await page.getByTestId('grid').click({ position: { x: 40, y: 40 } });
  await page.evaluate((target) => window.sheetdownProbe.select(target), a1);
  await page.waitForFunction(() => document.activeElement?.tagName === 'DIV', null, {
    timeout: 10_000,
  });
  await page.keyboard.type(text);
  await page.keyboard.press('Enter');
}

function closeGuard(app) {
  return app
    .evaluate(({ dialog }) => {
      dialog.showMessageBoxSync = () => 1;
    })
    .catch(() => undefined);
}

test('敲公式 → 保存：data.tsv 是算出来的值，formula.tsv 多一行，check 0 error', async (t) => {
  const fixture = await createFormulaEditFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeGuard(app);
    await app.close();
  });

  await openWorkbook(app, page, fixture.dir);
  assert.equal(await page.evaluate(() => window.sheetdownProbe.cell('C2')), null);

  await typeInto(page, 'C2', '=A2*2');
  await page.waitForFunction(() => window.sheetdownProbe.cell('C2') === 200, null, {
    timeout: 40_000,
  });
  // 源先落到快照里再断言：Univer 的 `getFormula()` 在新建公式后比计算结果晚一拍，
  // 抢跑会读到空字符串（CI 的 Linux/Windows 上稳定复现）。快照才是公式源的真相。
  await waitForFormula(page, 'C2', '=A2*2');
  // `=` 开头的输入**没有**被当成文本写进值里：快照里是数字格，不是 `'=A2*2'` 这段文本
  await waitFor(
    page,
    async () =>
      (await window.sheetdown.getSnapshot(window.sheetdownActiveTabId)).sheets?.[0]?.data?.[1]?.[2]
        ?.kind === 'number',
  );
  assert.equal(await page.evaluate(() => window.sheetdownProbe.cellType('C2')), 'number');

  await save(page);
  assert.match(await fixture.dataText(), /^100\tkeep\t200$/mu);
  assert.equal(await fixture.formulaText(), 'C2\t=A2*2\n');

  const report = await checkWorkbook(createFileSystemStorage(), fixture.dir);
  assert.equal(report.summary.errors, 0, JSON.stringify(report.issues));
  assert.ok(report.issues.some((issue) => issue.code === 'formula/not-verified'));
  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('敲公式后 Ctrl+Z：值回原样，保存后仍是上一次的源（没有半成品）', async (t) => {
  const fixture = await createFormulaEditFixtureWorkbook({
    formulas: [{ coordinate: { row: 2, col: 3 }, source: '=A2*2' }],
    rows: [
      ['v', 'w', 'note'],
      [100, 'keep', 200],
      [50, 'other', ''],
    ],
  });
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeGuard(app);
    await app.close();
  });

  await openWorkbook(app, page, fixture.dir);
  assert.equal(await page.evaluate(() => window.sheetdownProbe.cell('C2')), 200);
  assert.equal(await page.getByTestId('dirty-badge').count(), 0, '缓存值是对的：打开时不该脏');

  await typeInto(page, 'C2', '=A2*3');
  await page.waitForFunction(() => window.sheetdownProbe.cell('C2') === 300, null, {
    timeout: 40_000,
  });
  await waitForFormula(page, 'C2', '=A2*3');

  // 撤销是**引擎**的事：键要落在网格画布上（先点一下，把焦点还给它）。
  await page.getByTestId('grid').click({ position: { x: 40, y: 40 } });
  await page.evaluate(() => window.sheetdownProbe.select('C2'));
  await pressShortcut(page, 'z');
  await page.waitForFunction(() => window.sheetdownProbe.cell('C2') === 200, null, {
    timeout: 40_000,
  });
  await page.waitForFunction(() => window.sheetdownProbe.formula('C2') === '=A2*2', null, {
    timeout: 40_000,
  });
  // 快照里也回到**上一次的源**（撤销之后不许留下 `=A2*3`）
  await waitForFormula(page, 'C2', '=A2*2');

  await save(page);
  assert.match(await fixture.dataText(), /^100\tkeep\t200$/mu);
  const formulas = await fixture.formulaText();
  assert.equal(formulas, 'C2\t=A2*2\n', '撤销之后不许留下 =A2*3');
  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('把公式格改成普通值：条目消失、值是 5，同表另一条公式不受影响', async (t) => {
  const fixture = await createFormulaEditFixtureWorkbook({
    formulas: [
      { coordinate: { row: 2, col: 3 }, source: '=A2*2' },
      { coordinate: { row: 3, col: 3 }, source: '=A2+1' },
    ],
    rows: [
      ['v', 'w', 'note'],
      [100, 'keep', 200],
      [50, 'other', 101],
    ],
  });
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeGuard(app);
    await app.close();
  });

  await openWorkbook(app, page, fixture.dir);
  assert.equal(await page.evaluate(() => window.sheetdownProbe.cell('C2')), 200);
  assert.equal(await page.evaluate(() => window.sheetdownProbe.cell('C3')), 101);

  await typeInto(page, 'C2', '5');
  await page.waitForFunction(() => window.sheetdownProbe.cell('C2') === 5, null, {
    timeout: 40_000,
  });
  // 值先真的进快照，再存。只看 Univer 的格子值是“渲染层已改，主进程还没收到”，
  // 此时保存写下去的是打开时的缓存值 200（macOS 上就是这么红的）。
  await waitFor(page, async () => {
    const snapshot = await window.sheetdown.getSnapshot(window.sheetdownActiveTabId);
    const cell = snapshot.sheets?.[0]?.data?.[1]?.[2];
    return cell?.kind === 'number' && cell.literal === '5';
  });
  assert.equal(await page.evaluate(() => window.sheetdownProbe.formula('C2')), '', '不再是公式');

  await save(page);
  assert.match(await fixture.dataText(), /^100\tkeep\t5$/mu);
  assert.equal(await fixture.formulaText(), 'C3\t=A2+1\n');
  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('按 Delete 删公式格：值空、条目消失；formula.tsv 变空就整个删掉', async (t) => {
  const fixture = await createFormulaEditFixtureWorkbook({
    formulas: [{ coordinate: { row: 2, col: 3 }, source: '=A2*2' }],
    rows: [
      ['v', 'w', 'note'],
      [100, 'keep', 200],
      [50, 'other', ''],
    ],
  });
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeGuard(app);
    await app.close();
  });

  await openWorkbook(app, page, fixture.dir);
  assert.equal(await page.evaluate(() => window.sheetdownProbe.cell('C2')), 200);

  await page.evaluate(() => window.sheetdownProbe.select('C2'));
  await page.keyboard.press('Delete');
  await page.waitForFunction(
    () => {
      const value = window.sheetdownProbe.cell('C2');
      return value === null || value === '';
    },
    null,
    { timeout: 40_000 },
  );

  await waitFor(page, async () => {
    const snapshot = await window.sheetdown.getSnapshot(window.sheetdownActiveTabId);
    const cell = snapshot.sheets?.[0]?.data?.[1]?.[2];
    return cell === undefined || (cell.kind === 'text' && cell.value === '');
  });

  await save(page);
  assert.match(await fixture.dataText(), /^100\tkeep$/mu);
  assert.equal(await fixture.formulaText(), null, 'formula.tsv 应该被删掉，而不是留个空文件');
  // 磁盘上真的没有这个文件了：check 也不该报 formula/empty-file
  const report = await checkWorkbook(createFileSystemStorage(), fixture.dir);
  assert.equal(report.summary.errors, 0, JSON.stringify(report.issues));
  assert.ok(!report.issues.some((issue) => issue.code === 'formula/empty-file'));
  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('先敲公式、再改被引用的 A2：C3 自动重算，保存后两个文件都对', async (t) => {
  const fixture = await createFormulaEditFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeGuard(app);
    await app.close();
  });

  await openWorkbook(app, page, fixture.dir);
  await typeInto(page, 'C3', '=A2*2');
  await page.waitForFunction(() => window.sheetdownProbe.cell('C3') === 200, null, {
    timeout: 40_000,
  });
  // 源的落地比网格上的值晚一步：等它在快照里也稳了、重算窗口也关了，再动 A2
  await waitForFormula(page, 'C3', '=A2*2');
  await waitFor(page, async () => {
    const cell = (await window.sheetdown.getSnapshot(window.sheetdownActiveTabId)).sheets?.[0]
      ?.data?.[2]?.[2];
    return cell?.kind === 'number' && cell.literal === '200';
  });
  await waitFor(page, () => window.sheetdownProbe.recalc().pending === false);

  await typeInto(page, 'A2', '50');
  assert.equal(await page.evaluate(() => window.sheetdownProbe.cell('A2')), 50);
  await page.waitForFunction(() => window.sheetdownProbe.cell('C3') === 100, null, {
    timeout: 40_000,
  });
  // 重算之后公式没有被“抹掉”（注册还在，改一次 A2 就能再算一次）
  await waitForFormula(page, 'C3', '=A2*2');
  // 重算结果要先真的进主进程快照再保存：只看引擎格值是“画布上已经算完，主进程还没收到”
  await waitFor(page, async () => {
    const cell = (await window.sheetdown.getSnapshot(window.sheetdownActiveTabId)).sheets?.[0]
      ?.data?.[2]?.[2];
    return cell?.kind === 'number' && cell.literal === '100';
  });

  await save(page);
  assert.match(await fixture.dataText(), /^50\tkeep$/mu);
  assert.match(await fixture.dataText(), /^50\tother\t100$/mu);
  assert.equal(await fixture.formulaText(), 'C3\t=A2*2\n');
  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('写不对的公式（=A2*）：不写源、不改值，只提示', async (t) => {
  const fixture = await createFormulaEditFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeGuard(app);
    await app.close();
  });

  await openWorkbook(app, page, fixture.dir);
  await typeInto(page, 'C2', '=A2*');
  await page.waitForFunction(
    () => document.querySelector('[data-testid="status"]')?.textContent?.includes('算不了'),
    null,
    { timeout: 40_000 },
  );
  assert.equal(await page.evaluate(() => window.sheetdownProbe.cell('C2')), null, '值没有变');
  assert.equal(await page.evaluate(() => window.sheetdownProbe.formula('C2')), '', '源也没写');
  assert.equal(await page.getByTestId('dirty-badge').count(), 0, '不该产生任何改动');
  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});
