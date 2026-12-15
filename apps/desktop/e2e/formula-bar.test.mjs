/**
 * 公式栏编辑 e2e：**栏里能输入 / 点选插入引用 / 提交**，并且与格内输入走同一条路径。
 *
 * 九条用例：
 * 1. 栏里敲 `hello` → Enter → 保存：`data.tsv` 字节对（停两拍再敲，钉住 150ms 轮询不会盖掉草稿）；
 * 2. 栏里敲 `=A2*2` → 保存：`formula.tsv` 有条目、值算对、事务笔数与格内输入一致；
 * 3. 编辑后 `Esc`：磁盘零变化、`dirty` 不变、一笔事务都没有；
 * 4. 编辑中点栏外（状态栏）：失焦 = 放弃草稿（这是"点网格插入引用"之后仍保留的放弃口径）；
 * 5. IME：组合期间的 Enter 不提交（事件级），组合结束再按 Enter 才落盘；
 * 6. 前导 `'`：栏里敲 `'=A2*2` 落成**文本**（`FORCE_STRING` 来自引擎的格内提交路径）；
 * 7. 同表点选：`=` 之后点 A2 → 光标处插入 `A2`，草稿与光标都在；提交后字节对；
 * 8. 拖选区间：`=SUM(` 之后拖 A2:B3 → 插入 `A2:B3`；提交后值算对、字节对；
 * 9. 跨表点选：点侧栏 Sheet2 / `My Sheet` → 点 A2 → 插入 `Sheet2!A2` / `'My Sheet'!A2`。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkWorkbook, createFileSystemStorage } from '@sheetdown/workbook';
import { _electron as electron } from 'playwright';
import { createFormulaClickFixtureWorkbook, createFormulaEditFixtureWorkbook } from './fixture.mjs';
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

/** 轮询一个**异步**判据（`waitForFunction` 不会等 Promise）。 */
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

async function openWorkbook(app, page, dir) {
  await app.evaluate(({ dialog }, target) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
  }, dir);
  await page.getByTestId('welcome-open').click();
  await page.getByTestId('sheet-list').waitFor({ timeout: 40_000 });
  // 多表夹具里初始表不一定是 calc（侧栏按 order / 目录名排），而且快照到达比侧栏元素晚：
  // 等 calc 这一项真的出现，再点过去。
  const calcItem = page.getByTestId('sheet-calc');
  await calcItem.waitFor({ timeout: 40_000 }).catch(() => undefined);
  if ((await calcItem.count()) > 0) await calcItem.click();
  await page.waitForFunction(() => window.sheetdownProbe?.sheet() === 'calc', null, {
    timeout: 40_000,
  });
  await page.waitForFunction(() => window.sheetdownProbe?.recalc()?.pending === false, null, {
    timeout: 40_000,
  });
  // Univer 启动时的骨架遮罩会盖在画布上（最开始一两秒里 pointer 事件打不到网格）：
  // 等它退场再开始交互，否则点选 / 拖选的鼠标事件会被它吃掉。
  await page.waitForFunction(
    () => document.querySelector('[data-u-comp="workbench-skeleton-content"]') === null,
    null,
    { timeout: 40_000 },
  );
  // 点一下网格：键盘事件要落在网格上（卸载焦点时引擎不接输入）。
  await page.getByTestId('grid').click({ position: { x: 40, y: 40 } });
  await page.waitForFunction(() => document.activeElement?.tagName === 'DIV', null, {
    timeout: 10_000,
  });
}

/**
 * 选中一格，并等公式栏的坐标真的跟过去（选区靠 150ms 轮询兜底；抢跑会把别人当成目标）。
 */
async function selectCell(page, a1) {
  await page.evaluate((target) => window.sheetdownProbe.select(target), a1);
  await page.waitForFunction(
    (target) => document.querySelector('[data-testid="formula-bar-ref"]')?.textContent === target,
    a1,
    { timeout: 10_000 },
  );
}

/** 点进公式栏、全选、打字（草稿带着；不按 Enter）。 */
async function typeInBar(page, text) {
  await page.getByTestId('formula-bar-input').click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.type(text);
}

/** 栏里当前的文本。 */
function barValue(page) {
  return page.getByTestId('formula-bar-input').inputValue();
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

/** 等栏里的草稿变成期望文本（点选插入是下一个宏任务 + 一次渲染，别抢跑）。 */
async function waitForBar(page, value) {
  await page.waitForFunction(
    (expected) => document.querySelector('[data-testid="formula-bar-input"]')?.value === expected,
    value,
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

test('栏里输入 hello → Enter → 保存：data.tsv 字节对，轮询不盖掉草稿', async (t) => {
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
  await selectCell(page, 'B2');
  const before = await page.evaluate(() => window.sheetdownProbe.transactions());

  await typeInBar(page, 'hel');
  // 停两拍（> 两个 150ms 轮询周期）再接着敲：轮询 / 快照推送不能把正在打的内容洗掉。
  await page.waitForTimeout(500);
  assert.equal(await barValue(page), 'hel');
  await page.keyboard.type('lo');
  assert.equal(await barValue(page), 'hello');

  await page.keyboard.press('Enter');
  await waitFor(page, () => window.sheetdownProbe.cell('B2') === 'hello');
  await waitFor(
    page,
    async () => (await window.sheetdown.getSnapshot(window.sheetdownActiveTabId)).dirty.length > 0,
    null,
    10_000,
  );
  // 与格内输入同一条路径：一次普通值提交就是**一笔**事务。
  const after = await page.evaluate(() => window.sheetdownProbe.transactions());
  assert.equal(after - before, 1);
  assert.equal(await page.evaluate(() => window.sheetdownProbe.cellEditing()), false);

  await save(page);
  assert.equal(await fixture.dataText(), 'v\tw\tnote\n100\thello\n50\tother\n');
  assert.equal(await fixture.formulaText(), null);
  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('栏里输入 =A2*2 → 保存：formula.tsv 有条目、值算对', async (t) => {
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
  await selectCell(page, 'C2');
  const before = await page.evaluate(() => window.sheetdownProbe.transactions());

  await typeInBar(page, '=A2*2');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.sheetdownProbe.cell('C2') === 200, null, {
    timeout: 40_000,
  });
  await waitForFormula(page, 'C2', '=A2*2');
  // 与格内敲公式一致：源一笔 + 值一笔，共两笔。
  const after = await page.evaluate(() => window.sheetdownProbe.transactions());
  assert.equal(after - before, 2);
  assert.equal(await page.evaluate(() => window.sheetdownProbe.cellEditing()), false);

  await save(page);
  assert.match(await fixture.dataText(), /^100\tkeep\t200$/mu);
  assert.equal(await fixture.formulaText(), 'C2\t=A2*2\n');
  const report = await checkWorkbook(createFileSystemStorage(), fixture.dir);
  assert.equal(report.summary.errors, 0, JSON.stringify(report.issues));
  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('编辑后 Esc：磁盘零变化、dirty 不变、没有事务', async (t) => {
  const fixture = await createFormulaEditFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page } = await launch();
  t.after(async () => {
    await closeGuard(app);
    await app.close();
  });

  await openWorkbook(app, page, fixture.dir);
  const dataBefore = await fixture.dataText();
  await selectCell(page, 'B2');
  const before = await page.evaluate(() => window.sheetdownProbe.transactions());

  await typeInBar(page, 'zzz');
  // 栏里聚焦时，网格的快捷键不能误触：Ctrl+F（原生菜单 accelerator）不该开查找浮条，
  // Ctrl+B 不该给这一格加粗——两者都不该产生事务。
  await page.keyboard.press('ControlOrMeta+F');
  await page.waitForTimeout(300);
  assert.equal(await page.getByTestId('find-bar').count(), 0);
  assert.equal(await page.evaluate(() => window.sheetdownProbe.transactions()), before);
  await page.keyboard.press('ControlOrMeta+B');
  await page.waitForTimeout(300);
  assert.equal(await page.evaluate(() => window.sheetdownProbe.transactions()), before);
  assert.equal(await barValue(page), 'zzz');
  await page.keyboard.press('Escape');
  // 栏回到显示：显示的是这一格原来的值。
  await page.waitForFunction(
    () => document.querySelector('[data-testid="formula-bar-input"]')?.value === 'keep',
    null,
    { timeout: 10_000 },
  );
  await page.waitForTimeout(400);

  assert.equal(await page.evaluate(() => window.sheetdownProbe.transactions()), before);
  assert.equal(await page.evaluate(() => window.sheetdownProbe.cell('B2')), 'keep');
  assert.equal(
    await page.evaluate(
      async () => (await window.sheetdown.getSnapshot(window.sheetdownActiveTabId)).dirty.length,
    ),
    0,
  );

  await save(page);
  assert.equal(await fixture.dataText(), dataBefore);
  assert.equal(await fixture.formulaText(), null);
});

test('编辑中点栏外（状态栏）：失焦仍放弃草稿，原格字节不变', async (t) => {
  const fixture = await createFormulaEditFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page } = await launch();
  t.after(async () => {
    await closeGuard(app);
    await app.close();
  });

  await openWorkbook(app, page, fixture.dir);
  const dataBefore = await fixture.dataText();
  await selectCell(page, 'B2');
  const before = await page.evaluate(() => window.sheetdownProbe.transactions());

  await typeInBar(page, 'zzz');
  // 点状态栏 = 离开公式栏（不是点网格 / 侧栏）：草稿放弃，不自动提交。
  await page.getByTestId('statusbar').click();
  await page.waitForFunction(
    () => document.querySelector('[data-testid="formula-bar-input"]')?.value === 'keep',
    null,
    { timeout: 10_000 },
  );
  await page.waitForTimeout(400);

  assert.equal(await page.evaluate(() => window.sheetdownProbe.transactions()), before);
  assert.equal(await page.evaluate(() => window.sheetdownProbe.cell('B2')), 'keep');
  assert.equal(
    await page.evaluate(
      async () => (await window.sheetdown.getSnapshot(window.sheetdownActiveTabId)).dirty.length,
    ),
    0,
  );
  await page.waitForFunction(
    () => document.querySelector('[data-testid="status"]')?.textContent?.includes('已放弃'),
    null,
    { timeout: 10_000 },
  );

  await save(page);
  assert.equal(await fixture.dataText(), dataBefore);
});

test('IME：组合中的 Enter 不提交，组合结束后再按才落盘', async (t) => {
  const fixture = await createFormulaEditFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page } = await launch();
  t.after(async () => {
    await closeGuard(app);
    await app.close();
  });

  await openWorkbook(app, page, fixture.dir);
  await selectCell(page, 'B2');
  await page.getByTestId('formula-bar-input').click();
  await page.keyboard.press('ControlOrMeta+A');

  // 真组合：compositionstart → 输入法把字上屏 → 组合中按 Enter（选词）。
  await page.evaluate(() => {
    const input = document.querySelector('[data-testid="formula-bar-input"]');
    input?.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
  });
  await page.keyboard.insertText('你好');
  await page.evaluate(() => {
    const input = document.querySelector('[data-testid="formula-bar-input"]');
    input?.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
        isComposing: true,
      }),
    );
  });
  await page.waitForTimeout(500);
  // 组合中的 Enter 只是选词：没有提交、没有事务、格子里还是原值。
  assert.equal(await barValue(page), '你好');
  assert.equal(await page.evaluate(() => window.sheetdownProbe.cell('B2')), 'keep');
  assert.equal(
    await page.evaluate(
      async () => (await window.sheetdown.getSnapshot(window.sheetdownActiveTabId)).dirty.length,
    ),
    0,
  );

  // 组合结束，再按一次真正的 Enter：这次才提交。
  await page.evaluate(() => {
    const input = document.querySelector('[data-testid="formula-bar-input"]');
    input?.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '你好' }));
  });
  await page.keyboard.press('Enter');
  await waitFor(page, () => window.sheetdownProbe.cell('B2') === '你好', null, 10_000);
  await save(page);
  assert.equal(await fixture.dataText(), 'v\tw\tnote\n100\t你好\n50\tother\n');
});

test("前导 '：栏里敲 '=A2*2 落成文本（FORCE_STRING 来自引擎的格内提交路径）", async (t) => {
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
  await selectCell(page, 'C2');

  await typeInBar(page, "'=A2*2");
  await page.keyboard.press('Enter');
  await waitFor(page, () => window.sheetdownProbe.cell('C2') === '=A2*2', null, 10_000);
  assert.equal(await page.evaluate(() => window.sheetdownProbe.cellType('C2')), 'text');
  // 不是公式：引擎里不会有 `f`，快照里也不会有 formula.tsv 条目。
  assert.equal(await page.evaluate(() => window.sheetdownProbe.formula('C2')), '');

  await save(page);
  assert.match(await fixture.dataText(), /^100\tkeep\t=A2\*2$/mu);
  assert.equal(await fixture.formulaText(), null);

  // 空回车是空动作：栏里显示的就是文本 `=A2*2`，不能被重新解释成公式（也不产生事务）。
  await selectCell(page, 'C2');
  const before = await page.evaluate(() => window.sheetdownProbe.transactions());
  await page.getByTestId('formula-bar-input').click();
  await page.keyboard.press('Enter');
  await page.waitForTimeout(400);
  assert.equal(await page.evaluate(() => window.sheetdownProbe.transactions()), before);
  assert.equal(await page.evaluate(() => window.sheetdownProbe.cell('C2')), '=A2*2');
  assert.equal(await page.evaluate(() => window.sheetdownProbe.cellType('C2')), 'text');
  assert.equal(await page.evaluate(() => window.sheetdownProbe.formula('C2')), '');

  await save(page);
  assert.match(await fixture.dataText(), /^100\tkeep\t=A2\*2$/mu);
  assert.equal(await fixture.formulaText(), null);
  const report = await checkWorkbook(createFileSystemStorage(), fixture.dir);
  assert.equal(report.summary.errors, 0, JSON.stringify(report.issues));
  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('同表点选：= 之后点 A2 插入引用，草稿与光标都在；提交后字节对', async (t) => {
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
  await selectCell(page, 'C2');
  const before = await page.evaluate(() => window.sheetdownProbe.transactions());
  await typeInBar(page, '=');

  await clickCell(page, 'A2');
  await waitForBar(page, '=A2');
  // 草稿没丢；插入不抢焦点（焦点与光标都在栏里）；坐标仍显示正在编辑的 C2。
  assert.equal(await barValue(page), '=A2');
  assert.equal(
    await page.evaluate(() => document.activeElement?.getAttribute('data-testid')),
    'formula-bar-input',
  );
  assert.equal(await page.getByTestId('formula-bar-ref').innerText(), 'C2');
  // 点选本身不产生事务、不改 dirty。
  assert.equal(await page.evaluate(() => window.sheetdownProbe.transactions()), before);
  assert.equal(
    await page.evaluate(
      async () => (await window.sheetdown.getSnapshot(window.sheetdownActiveTabId)).dirty.length,
    ),
    0,
  );

  // 接着打字就在引用后面 —— 光标位置被保住了。
  await page.keyboard.type('*2');
  assert.equal(await barValue(page), '=A2*2');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.sheetdownProbe.cell('C2') === 200, null, {
    timeout: 40_000,
  });
  await waitForFormula(page, 'C2', '=A2*2');

  await save(page);
  assert.equal(await fixture.dataText(), 'v\tw\tnote\n100\tkeep\t200\n50\tother\n');
  assert.equal(await fixture.formulaText(), 'C2\t=A2*2\n');
  const report = await checkWorkbook(createFileSystemStorage(), fixture.dir);
  assert.equal(report.summary.errors, 0, JSON.stringify(report.issues));
  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('拖选区间：=SUM( 之后拖 A2:B3 插入区间；提交后值算对、字节对', async (t) => {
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
  await selectCell(page, 'C2');
  await typeInBar(page, '=SUM(');

  await dragCells(page, 'A2', 'B3');
  await waitForBar(page, '=SUM(A2:B3');
  assert.equal(
    await page.evaluate(() => document.activeElement?.getAttribute('data-testid')),
    'formula-bar-input',
  );
  await page.keyboard.type(')');
  await page.keyboard.press('Enter');
  // 投影到引擎的 A2/B2/A3/B3 都是**字符串**（`toWorkbookData` 一律 `t: STRING`），
  // SUM 对区间里的文本视而不见 —— 所以和格内点选一样算出来是 0（既有用例同口径）。
  await page.waitForFunction(() => window.sheetdownProbe.cell('C2') === 0, null, {
    timeout: 40_000,
  });
  await waitForFormula(page, 'C2', '=SUM(A2:B3)');

  await save(page);
  assert.equal(await fixture.dataText(), 'v\tw\tnote\n100\tkeep\t0\n50\tother\n');
  assert.equal(await fixture.formulaText(), 'C2\t=SUM(A2:B3)\n');
  const report = await checkWorkbook(createFileSystemStorage(), fixture.dir);
  assert.equal(report.summary.errors, 0, JSON.stringify(report.issues));
  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test("跨表点选：点侧栏后点格插入 Sheet2!A2 / 'My Sheet'!A2，草稿不丢", async (t) => {
  const fixture = await createFormulaClickFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const sheet2Before = await fixture.sheetBytes('Sheet2');
  const mySheetBefore = await fixture.sheetBytes('My Sheet');
  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeGuard(app);
    await app.close();
  });

  await openWorkbook(app, page, fixture.dir);
  await selectCell(page, 'C2');
  const before = await page.evaluate(() => window.sheetdownProbe.transactions());
  await typeInBar(page, '=');

  // 点侧栏切到 Sheet2：草稿不丢、不脏、不发事务；侧栏状态（shown）仍是 calc。
  await page.getByTestId('sheet-Sheet2').click();
  await page.waitForFunction(() => window.sheetdownProbe.cell('A1') === 'x', null, {
    timeout: 10_000,
  });
  assert.equal(await barValue(page), '=');
  assert.equal(await page.evaluate(() => window.sheetdownProbe.sheet()), 'calc', '投影仍是 calc');
  assert.equal(await page.evaluate(() => window.sheetdownProbe.transactions()), before);

  await clickCell(page, 'A2');
  await waitForBar(page, '=Sheet2!A2');
  assert.equal(
    await page.evaluate(() => document.activeElement?.getAttribute('data-testid')),
    'formula-bar-input',
  );
  assert.equal(await page.evaluate(() => window.sheetdownProbe.transactions()), before);
  await page.keyboard.type('*2');
  await page.keyboard.press('Enter');
  await waitForFormula(page, 'C2', '=Sheet2!A2*2');
  await page.waitForFunction(() => window.sheetdownProbe.cell('C2') === 22, null, {
    timeout: 40_000,
  });
  await page.waitForFunction(() => window.sheetdownProbe.sheet() === 'calc', null, {
    timeout: 10_000,
  });

  // 第二张跨表：带空格的表名自动加引号。
  await selectCell(page, 'C3');
  await typeInBar(page, '=');
  await page.getByTestId('sheet-My Sheet').click();
  await page.waitForFunction(() => window.sheetdownProbe.cell('A1') === 'm', null, {
    timeout: 10_000,
  });
  assert.equal(await barValue(page), '=');
  await clickCell(page, 'A2');
  await waitForBar(page, "='My Sheet'!A2");
  await page.keyboard.type('*2');
  await page.keyboard.press('Enter');
  await waitForFormula(page, 'C3', "='My Sheet'!A2*2");
  await page.waitForFunction(() => window.sheetdownProbe.cell('C3') === 10, null, {
    timeout: 40_000,
  });

  await save(page);
  assert.deepEqual(
    await fixture.calcDataBytes(),
    Buffer.from('a\tb\tc\n100\tkeep\t22\n50\tother\t10\n7\t8\t9\n', 'utf8'),
  );
  assert.deepEqual(
    await fixture.calcFormulaBytes(),
    Buffer.from("C2\t=Sheet2!A2*2\nC3\t='My Sheet'!A2*2\n", 'utf8'),
  );
  // 别的表一个字节都不动（只写了 calc 的两个文件）。
  assert.deepEqual(await fixture.sheetBytes('Sheet2'), sheet2Before);
  assert.deepEqual(await fixture.sheetBytes('My Sheet'), mySheetBefore);
  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});
