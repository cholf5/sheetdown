/**
 * 公式 e2e：**打开就重算、只吸收公式格、保存才落盘**。
 *
 * 断言的是验收口径的四件事：
 * 1. `C2 = =A2*2`，磁盘上的缓存值是**过期**的 5 → 打开后 C2 显示 200，快照里的值也是 200；
 * 2. 状态栏说"已重算 1 个公式格"；重算只产生**一笔**事务；
 * 3. 打开时磁盘一个字节都没变（重算不写盘），公式格的值**算脏**——不是悄悄吸收成基线；
 * 4. `Ctrl+S` 之后直读磁盘：`data.tsv` 的 C2 是 200，`formula.tsv` 里 C2 仍是 `=A2*2`。
 *
 * 外加两条护栏：非公式格不被引擎改动；算不出值时保留磁盘原值。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright';
import { createBrokenFormulaFixtureWorkbook, createFormulaFixtureWorkbook } from './fixture.mjs';
import { pressShortcut } from './shortcuts.mjs';
import { waitForSnapshot } from './wait.mjs';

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
  await page.getByTestId('welcome').waitFor({ timeout: 30_000 });
  return { app, page, pageErrors };
}

/** 打开一个目录，并等到这张表真的挂到网格上。 */
async function openWorkbook(app, page, dir, sheet = 'calc') {
  await app.evaluate(({ dialog }, target) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
  }, dir);
  await page.getByTestId('welcome-open').click();
  await page.getByTestId('sheet-list').waitFor({ timeout: 30_000 });
  await page.waitForFunction((target) => window.sheetdownProbe?.sheet() === target, sheet, {
    timeout: 15_000,
  });
}

/** 等到重算收尾真的完成（`pending === false`），而不是随手抓一个瞬间的值。 */
async function waitSettled(page) {
  await page.waitForFunction(
    () => {
      const recalc = window.sheetdownProbe?.recalc();
      return recalc !== undefined && recalc.pending === false;
    },
    null,
    { timeout: 30_000 },
  );
}

async function snapshot(page) {
  return page.evaluate(() => window.sheetdown.getSnapshot(window.sheetdownActiveTabId));
}

test('打开就重算：C2 5 → 200、一笔事务、磁盘不动；保存后 data.tsv 是 200 而源不变', async (t) => {
  const fixture = await createFormulaFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await app
      .evaluate(({ dialog }) => {
        dialog.showMessageBoxSync = () => 1;
      })
      .catch(() => undefined);
    await app.close();
  });

  const before = await fixture.data();
  await openWorkbook(app, page, fixture.dir);
  await waitSettled(page);

  // ① 网格上是算出来的 200，公式源仍在（注入进引擎的 `f`）
  assert.equal(await page.evaluate(() => window.sheetdownProbe.cell('C2')), 200);
  assert.equal(await page.evaluate(() => window.sheetdownProbe.formula('C2')), '=A2*2');

  // ② 快照里也已经是 200（不是只有画布上好看）
  const opened = await snapshot(page);
  const calc = opened.sheets.find((sheet) => sheet.dir === 'calc');
  assert.deepEqual(calc.data[1][2], { kind: 'number', literal: '200' });

  // ③ 状态栏说人话，且重算只交出一笔事务
  assert.match(await page.getByTestId('status').innerText(), /已重算 1 个公式格/u);
  assert.equal(await page.evaluate(() => window.sheetdownProbe.transactions()), 1);

  // ④ 重算**算脏**（不偷偷改成基线）：值真的和磁盘不一样，用户要看得见
  await page.getByTestId('dirty-badge').waitFor({ timeout: 15_000 });
  assert.equal(await page.getByTestId('dirty-badge').innerText(), '未保存 1 处');
  assert.deepEqual(opened.dirty, ['cell:calc:1:2']);

  // 打开这个动作没有写盘：data.tsv 与 formula.tsv 都还是原样
  assert.deepEqual(await fixture.data(), before, '重算不许写盘');
  assert.equal(await fixture.formulaText(), 'C2\t=A2*2\n');

  // `sd check` 那条“有公式就不验算”的警告在人读界面里也在
  assert.equal(await page.locator('[data-code="formula/not-verified"]').count(), 1);

  // 公式栏：选中公式格显示**源原文**（这一轮起可编辑），选中普通格显示值
  await page.evaluate(() => window.sheetdownProbe.select('C2'));
  await page.waitForFunction(
    () => document.querySelector('[data-testid="formula-bar-input"]')?.value === '=A2*2',
    null,
    { timeout: 10_000 },
  );
  assert.equal(await page.getByTestId('formula-bar-ref').innerText(), 'C2');
  assert.equal(
    await page.evaluate(() => {
      const input = document.querySelector('[data-testid="formula-bar-input"]');
      return input instanceof HTMLInputElement ? input.readOnly : null;
    }),
    false,
    '公式栏可以编辑（编辑语义见 formula-bar.test.mjs）',
  );
  await page.evaluate(() => window.sheetdownProbe.select('B2'));
  await page.waitForFunction(
    () => document.querySelector('[data-testid="formula-bar-input"]')?.value === 'keep',
    null,
    { timeout: 10_000 },
  );
  assert.equal(await page.getByTestId('formula-bar-ref').innerText(), 'B2');

  // 保存：值落盘，源一字不动
  await pressShortcut(page, 's');
  await page.waitForFunction(
    () => document.querySelector('[data-testid="status"]')?.textContent?.includes('已保存'),
    null,
    { timeout: 15_000 },
  );
  assert.match(await page.getByTestId('status').innerText(), /1 个公式格的值被重算改动/u);
  const saved = await fixture.dataText();
  assert.match(saved, /^100\tkeep\t200$/mu, `data.tsv 的 C2 应该是 200，实际：${saved}`);
  assert.equal(await fixture.formulaText(), 'C2\t=A2*2\n', 'formula.tsv 一字不动');
  assert.equal(await page.getByTestId('dirty-badge').count(), 0, '保存后标记要消失');
  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('非公式格不被引擎改动：先改 B2，再打开另一个含脏公式值的 workbook', async (t) => {
  const first = await createFormulaFixtureWorkbook('first-book');
  const second = await createFormulaFixtureWorkbook('second-book');
  t.after(async () => {
    await first.cleanup();
    await second.cleanup();
  });
  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await app
      .evaluate(({ dialog }) => {
        dialog.showMessageBoxSync = () => 1;
      })
      .catch(() => undefined);
    await app.close();
  });

  // 第一本：改一个非公式格（B2），让它变脏
  await openWorkbook(app, page, first.dir);
  await waitSettled(page);
  await page.getByTestId('grid').click({ position: { x: 40, y: 40 } });
  assert.equal(await page.evaluate(() => window.sheetdownProbe.select('B2')), true);
  await page.waitForFunction(() => document.activeElement?.tagName === 'DIV', null, {
    timeout: 10_000,
  });
  await page.keyboard.type('edited');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.sheetdownProbe.cell('B2') === 'edited', null, {
    timeout: 15_000,
  });

  // 再打开第二本：进同一个窗口的**新标签**（原来那本原样留着，不另开窗口）
  await app.evaluate(({ dialog }, target) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
  }, second.dir);
  // 打开会重建引擎里的工作簿：记住第一本的 id，后面用它证明“网格真的换了”。
  const firstWorkbookId = await page.evaluate(() => window.sheetdownProbe.workbookId());
  await pressShortcut(page, 'o');
  await page.getByTestId('tab-second-book').waitFor({ timeout: 30_000 });
  // 标签栏（`tabsChanged`）比活动快照（`snapshotChanged`）先到：先等主进程的活动快照
  // 真的是第二本，再谈网格内容。
  await waitForSnapshot(page, (snapshot) => snapshot.dir === second.dir);
  // 两本书的表都叫 `calc`，`sheet()` 证明不了换没换；目录不同会**整份重建**引擎工作簿，
  // `workbookId` 换掉才是“网格已经是第二本”的信号。
  await page.waitForFunction(
    (previous) => window.sheetdownProbe.workbookId() !== previous,
    firstWorkbookId,
    { timeout: 15_000 },
  );
  // 重建之后才轮到值：B2 是第二本的 `keep`（第一本里是 `edited`）。
  await page.waitForFunction(() => window.sheetdownProbe.cell('B2') === 'keep', null, {
    timeout: 15_000,
  });
  await waitSettled(page);

  // 第二本里：公式格算成 200，非公式格一格都没被引擎碰过
  assert.equal(await page.evaluate(() => window.sheetdownProbe.cell('B2')), 'keep');
  assert.equal(await page.evaluate(() => window.sheetdownProbe.cell('A2')), '100');
  const opened = await snapshot(page);
  const calc = opened.sheets.find((sheet) => sheet.dir === 'calc');
  assert.deepEqual(calc.data[1][1], { kind: 'text', value: 'keep' });
  assert.deepEqual(calc.data[1][2], { kind: 'number', literal: '200' });
  assert.match(await page.getByTestId('status').innerText(), /已重算 1 个公式格/u);

  // 第一本里那次编辑没被漏掉（切回它的标签），也没在磁盘上留下任何东西
  const secondWorkbookId = await page.evaluate(() => window.sheetdownProbe.workbookId());
  await page.getByTestId('tab-first-book').click();
  await waitForSnapshot(page, (snapshot) => snapshot.dir === first.dir);
  await page.waitForFunction(
    (previous) => window.sheetdownProbe.workbookId() !== previous,
    secondWorkbookId,
    { timeout: 15_000 },
  );
  await page.waitForFunction(() => window.sheetdownProbe.cell('B2') === 'edited', null, {
    timeout: 15_000,
  });
  assert.match(await first.dataText(), /^100\tkeep\t5$/mu);
  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('算不出值：保留磁盘原值、不产生脏、状态栏报一句人话', async (t) => {
  const fixture = await createBrokenFormulaFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await app
      .evaluate(({ dialog }) => {
        dialog.showMessageBoxSync = () => 1;
      })
      .catch(() => undefined);
    await app.close();
  });

  const before = await fixture.dataText();
  await openWorkbook(app, page, fixture.dir);
  await waitSettled(page);

  // 引擎算不出这个函数：格子仍是磁盘上的 7（投影同步写回网格的一律是字面量文本，
  // 所以这里是 `'7'`；快照里那一格仍是数字 7，`data.tsv` 一个字节没变）。
  assert.equal(String(await page.evaluate(() => window.sheetdownProbe.cell('B2'))), '7');
  assert.equal(await fixture.dataText(), before);
  assert.equal(await page.getByTestId('dirty-badge').count(), 0, '没吸收任何值就不该变脏');
  assert.match(await page.getByTestId('status').innerText(), /B2/u);
  assert.match(await page.getByTestId('status').innerText(), /保留磁盘原值 7/u);

  // 等一会儿：错误值不许被回流成一笔改动（引擎重算与收尾之后都不许碰盘）
  await page.waitForTimeout(1500);
  assert.equal(String(await page.evaluate(() => window.sheetdownProbe.cell('B2'))), '7');
  assert.equal(await page.getByTestId('dirty-badge').count(), 0, '错误值不能被吸收成脏单元');
  assert.equal(await fixture.dataText(), before);
  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});
