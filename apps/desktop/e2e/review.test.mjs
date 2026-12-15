/**
 * 保存前审阅（diff 审阅）e2e：**磁盘字节说了算**，面板只是镜子。
 *
 * 四条用例对应验收的四句话：
 * 1. 改三处不同类型（值、样式、结构）→ 打开审阅 → 三项都在且描述正确 → 点「保存」→ 磁盘与描述一致；
 * 2. 打开审阅后直接关掉 → 磁盘零字节变化、dirty 不变（撤销栈也没被塞东西）；
 * 3. 干净文档打开审阅 → 空状态文案，不是空白面板；
 * 4. 一次改很多（超过上限）→ 界面仍然响应、显示截断文案。
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright';
import { createConflictFixtureWorkbook } from './fixture.mjs';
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
  await page.getByTestId('welcome').waitFor({ timeout: 30_000 });
  return { app, page, pageErrors };
}

async function openFixture(app, page, dir) {
  await app.evaluate(({ dialog }, target) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
  }, dir);
  await page.getByTestId('welcome-open').click();
  await page.getByTestId('sheet-list').waitFor({ timeout: 30_000 });
  await page.getByTestId('sheet-items').click();
  await page.waitForFunction(() => window.sheetdownProbe?.sheet() === 'items', null, {
    timeout: 15_000,
  });
}

async function typeInto(page, a1, text) {
  await page.getByTestId('grid').click({ position: { x: 40, y: 40 } });
  assert.equal(
    await page.evaluate((target) => window.sheetdownProbe.select(target), a1),
    true,
    `应该能选中 ${a1}`,
  );
  await page.waitForFunction(() => document.activeElement?.tagName === 'DIV', null, {
    timeout: 10_000,
  });
  await page.keyboard.type(text);
  await page.keyboard.press('Enter');
}

async function waitDirty(page, count) {
  await page.waitForFunction(
    (expected) =>
      document.querySelector('[data-testid="dirty-badge"]')?.textContent ===
      `未保存 ${expected} 处`,
    count,
    { timeout: 15_000 },
  );
}

async function waitClean(page) {
  await page.waitForFunction(
    () => document.querySelector('[data-testid="dirty-badge"]') === null,
    null,
    { timeout: 15_000 },
  );
}

async function openReview(page) {
  await pressShortcut(page, 'Shift+s');
  await page.getByTestId('review-panel').waitFor({ timeout: 15_000 });
}

async function closeApp(app) {
  await app
    .evaluate(({ dialog }) => {
      dialog.showMessageBoxSync = () => 1;
    })
    .catch(() => undefined);
  await app.close();
}

test('审阅：改值 / 改样式 / 新建表 → 三项都描述正确 → 点「保存」→ 磁盘与描述一致', async (t) => {
  const fixture = await createConflictFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeApp(app);
  });

  await openFixture(app, page, fixture.dir);

  // 1) 值：B3 哥布林 → goblin-NEW
  await typeInto(page, 'B3', 'goblin-NEW');
  await waitDirty(page, 1);

  // 2) 样式：B3 加粗
  assert.equal(await page.evaluate(() => window.sheetdownProbe.select('B3')), true);
  await page.getByTestId('style-bold').click();
  await page.waitForFunction(() => window.sheetdownProbe.cellStyle('B3')?.bl === 1, null, {
    timeout: 15_000,
  });

  // 3) 结构：新建 Sheet1
  await page.getByTestId('sheet-new').click();
  await page.getByTestId('sheet-Sheet1').waitFor({ timeout: 15_000 });
  await page.waitForFunction(() => window.sheetdownProbe?.sheet() === 'Sheet1', null, {
    timeout: 15_000,
  });

  await openReview(page);
  const body = await page.getByTestId('review-body').innerText();
  assert.match(body, /items/u, '应该按 sheet 分组出 items');
  assert.match(body, /data\.tsv/u);
  assert.match(body, /第 3 行：修改/u);
  assert.match(body, /B 列（name）：哥布林 → goblin-NEW/u, '只列改了的单元格');
  assert.match(body, /style\.css/u);
  assert.match(body, /规则 B3：新增/u);
  assert.match(body, /bold/u);
  assert.match(body, /Sheet1/u);
  assert.match(body, /将新建目录「Sheet1」/u, '结构动作要描述成将新建目录');
  assert.equal(await page.getByTestId('review-truncated').count(), 0);

  // 面板里的「保存」走同一条保存路径
  await page.getByTestId('review-save').click();
  await page.getByTestId('review-panel').waitFor({ state: 'detached', timeout: 15_000 });
  await waitClean(page);

  const dataText = await readFile(path.join(fixture.dir, 'items', 'data.tsv'), 'utf8');
  assert.equal(dataText, 'id\tname\thp\n1\t史莱姆\t30\n2\tgoblin-NEW\t50\n3\t哥布林王\t70\n');
  const styleText = await readFile(path.join(fixture.dir, 'items', 'style.css'), 'utf8');
  assert.equal(styleText.trim(), 'B3 { bold }');
  const newSheetData = await readFile(path.join(fixture.dir, 'Sheet1', 'data.tsv'), 'utf8');
  assert.equal(newSheetData, '', '新建的空表写 0 字节 data.tsv');
  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('审阅：打开后直接关掉 → 磁盘零字节变化、dirty 不变、撤销栈没被动过', async (t) => {
  const fixture = await createConflictFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeApp(app);
  });

  await openFixture(app, page, fixture.dir);
  await typeInto(page, 'B3', 'goblin-KEEP');
  await waitDirty(page, 1);

  const before = await fixture.data();
  const dirtyBefore = await page.getByTestId('dirty-badge').innerText();

  await openReview(page);
  assert.match(await page.getByTestId('review-body').innerText(), /goblin-KEEP/u);
  await page.getByTestId('review-close').click();
  await page.getByTestId('review-panel').waitFor({ state: 'detached', timeout: 15_000 });

  assert.deepEqual(await fixture.data(), before, '打开 / 关闭审阅不能写盘');
  assert.equal(await page.getByTestId('dirty-badge').innerText(), dirtyBefore, 'dirty 不变');

  // 审阅没有往撤销栈里塞任何一步：Ctrl+Z 一次应该撤销刚才那次值编辑。
  await pressShortcut(page, 'z');
  await page.waitForFunction(() => window.sheetdownProbe.cell('B3') === '哥布林', null, {
    timeout: 15_000,
  });
  await waitClean(page);
  assert.deepEqual(pageErrors, []);
});

test('审阅：干净文档 → 空状态文案，不是空白面板', async (t) => {
  const fixture = await createConflictFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeApp(app);
  });

  await openFixture(app, page, fixture.dir);
  await openReview(page);
  const empty = page.getByTestId('review-empty');
  await empty.waitFor({ timeout: 10_000 });
  assert.equal(await empty.innerText(), '没有未保存的改动');
  assert.equal(await page.getByTestId('review-change').count(), 0);
  assert.equal(
    await page.getByTestId('review-save').isDisabled(),
    true,
    '没有改动时保存按钮不可用',
  );

  await page.keyboard.press('Escape');
  await page.getByTestId('review-panel').waitFor({ state: 'detached', timeout: 10_000 });
  assert.deepEqual(pageErrors, []);
});

test('审阅：一次改很多（600 处）→ 界面仍然响应，显示截断文案', async (t) => {
  const fixture = await createConflictFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeApp(app);
  });

  await openFixture(app, page, fixture.dir);

  // 一列 600 行（第 2..601 行）：3 行修改 + 597 行新增 = 600 条改动，超过 500 条上限。
  const outcome = await page.evaluate(async () => {
    const rows = Array.from({ length: 600 }, () => [{ kind: 'text', value: 'x' }]);
    return window.sheetdown.apply(window.sheetdownActiveTabId, {
      ops: [{ op: 'cells.set', sheet: 'items', row: 1, col: 0, rows }],
    });
  });
  assert.equal(outcome.status, 'ok');
  await waitDirty(page, 600);

  await openReview(page);
  const truncated = page.getByTestId('review-truncated');
  await truncated.waitFor({ timeout: 15_000 });
  assert.equal(await truncated.innerText(), '还有 100 处未显示');
  const rendered = await page.locator('[data-testid="review-change"]').count();
  assert.ok(rendered > 0 && rendered <= 500, `只渲染前 500 条（实际 ${rendered}）`);

  // 界面仍然响应：两帧 rAF 能走完，面板能正常收起。
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))),
      ),
  );
  await page.getByTestId('review-close').click();
  await page.getByTestId('review-panel').waitFor({ state: 'detached', timeout: 10_000 });
  assert.deepEqual(pageErrors, []);
});
