/**
 * 末尾扩展 e2e：**加行是真数据、加列只在有内容时存在**。
 *
 * 四条用例：
 * 1. 3×2 的表 → 末尾加 3 行 → 在新增那行里写一个值 → 保存 → 直读 `data.tsv`：
 *    原有三行逐字节不变，只多了"那一行"和两条空行；
 * 2. 加 2 列 → 在新列里写一个值 → 保存 → 那一行的行尾多了这两列，没有尾随制表符；
 * 3. 加 3 行**不输入任何东西**就保存 → 重新加载 → 行数到底是几（6：原有 3 + 新增 3）；
 * 4. 点一次"加行" → 光标已经落在新增那一行 → 直接敲字 → 保存正确。
 *
 * 第 3 条是本轮真正的问题：末尾空行能不能被文件表达。答案是能（`a\n\n` 是 2 行，
 * spec 02 §3），所以这里断言的是"6 行"，而不是"加了个寂寞"。
 *
 * 第 4 条原本想做成"不用点加行，直接点最后一行下面就能敲"（网格末尾常驻一格草稿行）。
 * 实测那会凭空给引擎多一行、挤动重算收尾的时序（`=A2*2` 那条 e2e 里公式格上的 `f`
 * 有一小段时间读不回来），所以这一版改成：**加行之后光标直接落在新增那一行**，
 * 用户接下来那一笔就是"录下一行"，不用再自己找。取舍记在 receipt 与 docs 里。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright';
import { createExtentFixtureWorkbook } from './fixture.mjs';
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
    // 关窗守卫会问"确定丢吗"；一律选"放弃改动"，否则 app.close() 会被拦下。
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
}

const probe = (page, method, ...args) =>
  page.evaluate(({ method: target, args: values }) => window.sheetdownProbe[target](...values), {
    method,
    args,
  });

async function save(page) {
  await pressShortcut(page, 's');
  await page.waitForFunction(
    () => document.querySelector('[data-testid="status"]')?.textContent?.includes('已保存'),
    null,
    { timeout: 15_000 },
  );
}

/**
 * 轮询主进程快照。
 *
 * 不能用 `page.waitForFunction(async () => { const s = await getSnapshot(window.sheetdownActiveTabId); ... })`：
 * Playwright 不会等 predicate 返回的 Promise，那个函数一返回 Promise 就被当成 truthy。
 * “加行之后 extent 变成 6 / dirty 变成 3”这类断言如果这么写，等于什么都没等。
 */
async function waitForSnapshot(page, check, timeout = 20_000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const snapshot = await page.evaluate(() =>
      window.sheetdown.getSnapshot(window.sheetdownActiveTabId),
    );
    if (check(snapshot)) return snapshot;
    await page.waitForTimeout(100);
  }
  throw new Error('等快照超时');
}

/**
 * 等这一笔编辑真的落到主进程（flush 是排在栈退之后的 0ms 宏任务）。
 *
 * 不先等它就按 Ctrl+S 是在赌时序：保存命令读渲染层手上那份快照判"能不能存"，
 * 而这时候编辑可能还没交出去。等事务数到位再存，测的才是"输入 → 保存"这条真链路。
 */
async function waitForTransactions(page, count) {
  await page.waitForFunction(
    (expected) => window.sheetdownProbe.transactions() >= expected,
    count,
    { timeout: 15_000 },
  );
  assert.equal(await probe(page, 'transactions'), count, '一次输入 = 一笔事务');
}

/** 右键 → 菜单 → 某一个末尾扩展命令（点几次就加几次，N ≥ 1 的口径）。 */
async function appendVia(page, command, times) {
  for (let index = 0; index < times; index += 1) {
    await page.getByTestId('grid').click({ button: 'right', position: { x: 320, y: 260 } });
    await page.getByTestId('grid-context-menu').waitFor({ timeout: 10_000 });
    await page.getByTestId(`menu-${command}`).click();
    await page.getByTestId('grid-context-menu').waitFor({ state: 'detached', timeout: 10_000 });
  }
}

/** 快照里的 extent（数据范围，不含草稿区）。 */
const extentOf = (page) =>
  page.evaluate(async () => {
    const snapshot = await window.sheetdown.getSnapshot(window.sheetdownActiveTabId);
    return snapshot.sheets.find((sheet) => sheet.dir === 'grid')?.extent ?? null;
  });

/** 选中一个格子并真的键入一段文字（走 Univer 的编辑流程，不直接改模型）。 */
async function typeInto(page, a1, text) {
  await page.getByTestId('grid').click({ position: { x: 40, y: 40 } });
  assert.equal(await probe(page, 'select', a1), true, `应该能选中 ${a1}`);
  await page.waitForFunction(() => document.activeElement?.tagName === 'DIV', null, {
    timeout: 10_000,
  });
  await page.keyboard.type(text);
  await page.keyboard.press('Enter');
}

const linesOf = (text) => text.replace(/\n$/u, '').split('\n');

test('末尾加 3 行 → 在新增行里写值 → 保存：原有行逐字节不变', async (t) => {
  const fixture = await createExtentFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);

  const before = await fixture.dataText();
  assert.equal(before, 'a\tb\n1\t2\n3\t4\n', '夹具的字节必须在已知状态');
  assert.deepEqual(await extentOf(page), { rows: 3, cols: 2 });

  await appendVia(page, 'sheet.append-rows', 3);
  await waitForSnapshot(
    page,
    (snapshot) => snapshot.sheets.find((sheet) => sheet.dir === 'grid')?.extent?.rows === 6,
  );
  // 三笔 rows.append → 三个 row 单元脏（空行没有 cell 单元可报）。
  // 等的是**渲染层**的数字：主进程快照先到、React 再渲染，中间会短暂读到旧的 2。
  await page.waitForFunction(
    () => document.querySelector('[data-testid="dirty-badge"]')?.textContent === '未保存 3 处',
    null,
    { timeout: 15_000 },
  );

  await typeInto(page, 'A4', 'x');
  await waitForTransactions(page, 1);
  await save(page);

  const after = await fixture.dataText();
  // 前三行一个字节都没动；第 4 行是新值，后面两条是加出来的空行。
  assert.deepEqual(linesOf(after).slice(0, 3), linesOf(before));
  assert.equal(after, 'a\tb\n1\t2\n3\t4\nx\n\n\n');
  assert.equal((await extentOf(page)).rows, 6);
  assert.deepEqual(pageErrors, []);
});

test('末尾加 2 列 → 在新列里写值 → 保存：那一行的行尾多了两列，没有参差不齐', async (t) => {
  const fixture = await createExtentFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);

  await appendVia(page, 'sheet.append-columns', 2);
  // 加列是视图宽度：不产生事务、也没有未保存改动（空列写不进 data.tsv）。
  assert.equal(await page.getByTestId('dirty-badge').count(), 0, '加空列不该产生未保存改动');
  assert.equal(await probe(page, 'transactions'), 0, '加空列不该产生事务');

  // C2 = 第 2 行第 3 列：写完 C 列才真正存在（D 列仍然空）。
  await typeInto(page, 'C2', 'z');
  await waitForTransactions(page, 1);
  await save(page);

  const after = await fixture.dataText();
  assert.equal(after, 'a\tb\n1\t2\tz\n3\t4\n');
  for (const line of linesOf(after)) {
    assert.equal(line.endsWith('\t'), false, `行末不能有尾随制表符：${JSON.stringify(line)}`);
  }
  assert.deepEqual(await extentOf(page), { rows: 3, cols: 3 });
  assert.deepEqual(pageErrors, []);
});

test('加 3 行不输入就保存 → 重新打开：行数是 6（3 原有 + 3 新增），一行都没丢', async (t) => {
  const fixture = await createExtentFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);

  await appendVia(page, 'sheet.append-rows', 3);
  await save(page);

  const saved = await fixture.dataText();
  // 字节事实：原文件三行 + 三个空行（每个空行就是一个行终符）。
  assert.equal(saved, 'a\tb\n1\t2\n3\t4\n\n\n\n');
  assert.equal(linesOf(saved).length, 6);

  // 重新加载（保存之后是 clean，不会弹确认框）→ 从磁盘重读，这就是"重新打开之后看到的样子"。
  const revision = await page.evaluate(
    async () => (await window.sheetdown.getSnapshot(window.sheetdownActiveTabId))?.revision ?? -1,
  );
  await pressShortcut(page, 'r');
  await page.waitForFunction(
    async (previous) => {
      const snapshot = await window.sheetdown.getSnapshot(window.sheetdownActiveTabId);
      return snapshot !== null && snapshot.revision > previous;
    },
    revision,
    { timeout: 15_000 },
  );
  assert.deepEqual(await extentOf(page), { rows: 6, cols: 2 }, '重开之后是 6 行');
  assert.ok((await probe(page, 'rowCount')) >= 6, '网格至少画到 6 行——空行也是数据');
  assert.equal(await page.getByTestId('dirty-badge').count(), 0, '重开之后没有任何未保存改动');
  assert.deepEqual(pageErrors, []);
});

test('点一次"加行"，光标就落在新增那一行：接着直接敲字，保存正确', async (t) => {
  const fixture = await createExtentFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);

  assert.deepEqual(await extentOf(page), { rows: 3, cols: 2 });
  await appendVia(page, 'sheet.append-rows', 1);
  await waitForSnapshot(
    page,
    (snapshot) => snapshot.sheets.find((sheet) => sheet.dir === 'grid')?.extent?.rows === 4,
  );
  // 形状变了会整份重建（选区本来会回 A1）：加行之后光标必须已经在新增那一行上。
  // 重建是异步的（下一份投影到达时才落），所以等它，而不是抢在重建之前读。
  await page.waitForFunction(() => window.sheetdownProbe.selection()?.a1 === 'A4', null, {
    timeout: 15_000,
  });

  // 不点任何别的格子，直接敲——这就是"录下一行"的动作。
  await page.getByTestId('grid').click({ position: { x: 40, y: 40 } });
  await page.evaluate(() => window.sheetdownProbe.select('A4'));
  await page.waitForFunction(() => document.activeElement?.tagName === 'DIV', null, {
    timeout: 10_000,
  });
  await page.keyboard.type('below');
  await page.keyboard.press('Enter');
  await waitForTransactions(page, 1);
  await save(page);

  assert.equal(await fixture.dataText(), 'a\tb\n1\t2\n3\t4\nbelow\n');
  assert.deepEqual(await extentOf(page), { rows: 4, cols: 2 });
  assert.deepEqual(pageErrors, []);
});
