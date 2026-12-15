/**
 * 公式栏编辑 e2e：**栏里能输入 / 改 / 提交**，并且与格内输入走同一条路径。
 *
 * 六条用例：
 * 1. 栏里敲 `hello` → Enter → 保存：`data.tsv` 字节对（停两拍再敲，钉住 150ms 轮询不会盖掉草稿）；
 * 2. 栏里敲 `=A2*2` → 保存：`formula.tsv` 有条目、值算对、事务笔数与格内输入一致；
 * 3. 编辑后 `Esc`：磁盘零变化、`dirty` 不变、一笔事务都没有；
 * 4. 编辑中切到另一格：草稿被放弃（不自动提交），原格字节不变，状态栏说一句；
 * 5. IME：组合期间的 Enter 不提交（事件级），组合结束再按 Enter 才落盘；
 * 6. 前导 `'`：栏里敲 `'=A2*2` 落成**文本**（`FORCE_STRING` 来自引擎的格内提交路径）。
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
      const snapshot = await window.sheetdown.getSnapshot();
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
          const snapshot = await window.sheetdown.getSnapshot();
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
      const snapshot = await window.sheetdown.getSnapshot();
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
    async () => (await window.sheetdown.getSnapshot()).dirty.length > 0,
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
    await page.evaluate(async () => (await window.sheetdown.getSnapshot()).dirty.length),
    0,
  );

  await save(page);
  assert.equal(await fixture.dataText(), dataBefore);
  assert.equal(await fixture.formulaText(), null);
});

test('编辑中切到另一格：草稿被放弃，原格字节不变', async (t) => {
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
  // 程序化选中另一格：引擎不发 selectionChanged，靠 150ms 轮询发现（这正是要测的那条路径）。
  await selectCell(page, 'C2');
  await page.waitForFunction(
    () => document.querySelector('[data-testid="formula-bar-input"]')?.value === '',
    null,
    { timeout: 10_000 },
  );
  await page.waitForTimeout(400);

  assert.equal(await page.evaluate(() => window.sheetdownProbe.transactions()), before);
  assert.equal(await page.evaluate(() => window.sheetdownProbe.cell('B2')), 'keep');
  assert.equal(
    await page.evaluate(async () => (await window.sheetdown.getSnapshot()).dirty.length),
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
    await page.evaluate(async () => (await window.sheetdown.getSnapshot()).dirty.length),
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
