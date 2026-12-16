/**
 * 编辑回路 e2e：**改一格 → 脏 → 保存 → 磁盘上只有那一行变了**。
 *
 * 断言的是四件事，与验收口径一一对应：
 * 1. 从空状态打开 fixture，改一个单元格（A2）→ 出现未保存标记、窗口标题带上标记；
 * 2. `Ctrl/Cmd+S` → 保存成功、标记消失，状态栏报出写了哪个文件；
 * 3. **直接在测试里读磁盘上的 `items/data.tsv`**：只有 A2 那一行的内容变了，其余行逐字节不变
 *    （CRLF、BOM 各一只 fixture）；行终符与 BOM 一个字节都没被动过；
 * 4. 再改一格后"重新加载" → 弹确认框（桩定取消）→ 磁盘不变。
 *
 * 外加一条粒度断言：粘贴一块 2×3 只交出一笔事务（`probe.transactions()` 只 +1）。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright';
import { createFixtureWorkbook } from './fixture.mjs';
import { pressShortcut } from './shortcuts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(here, '..');
const require = createRequire(import.meta.url);

/** 物理行切分：`\n` 是行终符的分界，`\r` 留在行内（这样 CRLF / LF 的区别不会被吞掉）。 */
function physicalLines(bytes) {
  const lines = [];
  let start = 0;
  for (let index = 0; index < bytes.length; index += 1) {
    if (bytes[index] === 0x0a) {
      lines.push(bytes.subarray(start, index + 1));
      start = index + 1;
    }
  }
  if (start < bytes.length) lines.push(bytes.subarray(start));
  return lines;
}

/** 逐字节比对：只有第 `changedIndex` 行允许不同，其余行必须一模一样。 */
function assertOnlyLineChanged(before, after, changedIndex) {
  const left = physicalLines(before);
  const right = physicalLines(after);
  assert.equal(right.length, left.length, '行数不能变');
  for (let index = 0; index < left.length; index += 1) {
    if (index === changedIndex) {
      assert.notDeepEqual(right[index], left[index], `第 ${index + 1} 行应该变了`);
      continue;
    }
    assert.deepEqual(right[index], left[index], `第 ${index + 1} 行必须逐字节不变`);
  }
}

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
  await page.getByTestId('sheet-list').waitFor();
  await page.getByTestId('sheet-items').click();
  await page.waitForFunction(() => window.sheetdownProbe?.sheet() === 'items', null, {
    timeout: 15_000,
  });
}

/** 选中一个格子并真的键入一段文字（走 Univer 的编辑流程，不直接改模型）。 */
async function typeInto(page, a1, text) {
  await page.getByTestId('grid').click({ position: { x: 40, y: 40 } });
  assert.equal(
    await page.evaluate((target) => window.sheetdownProbe.select(target), a1),
    true,
    `应该能选中 ${a1}`,
  );
  // 点完网格后焦点有一小段时间还在 BODY 上（canvas 拿焦点是异步的）。等它落到网格再敲。
  await page.waitForFunction(() => document.activeElement?.tagName === 'DIV', null, {
    timeout: 10_000,
  });
  await page.keyboard.type(text);
  await page.keyboard.press('Enter');
}

test('编辑 → 脏 → Ctrl+S → 磁盘上只有那一行变了（CRLF）', async (t) => {
  const fixture = await createFixtureWorkbook({ eol: '\r\n' });
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    // 关窗守卫也会问“确定丢吗”；一律选“放弃改动”，否则 app.close() 会被拦下。
    await app
      .evaluate(({ dialog }) => {
        dialog.showMessageBoxSync = () => 1;
      })
      .catch(() => undefined);
    await app.close();
  });

  await openFixture(app, page, fixture.dir);

  // 载入类型：C2=`30` 是 NUMBER（右对齐）；D2 是数字格 `001`，但引擎 NUMBER 会把它改写成
  // `1`，所以按文本落、保住前导零；D4=`123` 本来就是文本格。
  assert.equal(await page.evaluate(() => window.sheetdownProbe.engineType('C2')), 'number');
  assert.equal(await page.evaluate(() => window.sheetdownProbe.displayValue('C2')), '30');
  assert.equal(await page.evaluate(() => window.sheetdownProbe.engineType('D2')), 'text');
  assert.equal(await page.evaluate(() => window.sheetdownProbe.displayValue('D2')), '001');
  assert.equal(await page.evaluate(() => window.sheetdownProbe.engineType('D4')), 'text');

  const opened = await fixture.data();
  assert.ok(
    physicalLines(opened).every(
      (line) => line.length === 0 || (line.at(-2) === 0x0d && line.at(-1) === 0x0a),
    ),
    'fixture 应该是 CRLF 行尾',
  );
  assert.equal(await page.getByTestId('dirty-badge').count(), 0, '刚打开时不该有未保存标记');

  // 1. 改 A2
  await typeInto(page, 'A2', 'goblin-X');
  await page.getByTestId('dirty-badge').waitFor({ timeout: 15_000 });
  assert.equal(await page.getByTestId('dirty-badge').innerText(), '未保存 1 处');
  assert.equal(
    await page.evaluate(() => window.sheetdownProbe.transactions()),
    1,
    '一次输入 = 一笔事务',
  );
  const title = await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].getTitle(),
  );
  assert.match(title, /fixture-book •/u, '窗口标题要带未保存标记');

  // 2. Ctrl+S
  await pressShortcut(page, 's');
  await page.waitForFunction(
    () => document.querySelector('[data-testid="status"]')?.textContent?.includes('已保存'),
    null,
    { timeout: 15_000 },
  );
  assert.match(await page.getByTestId('status').innerText(), /items\/data\.tsv/u);
  assert.equal(await page.getByTestId('dirty-badge').count(), 0, '保存后标记要消失');
  const cleanTitle = await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].getTitle(),
  );
  assert.equal(cleanTitle, 'fixture-book — Sheetdown');

  // 3. 磁盘：只有第 2 行变了，其余逐字节相同（行终符仍是 CRLF）
  const saved = await fixture.data();
  assertOnlyLineChanged(opened, saved, 1);
  const savedLines = physicalLines(saved);
  if (savedLines.length > 1) {
    assert.ok(
      savedLines[1].at(-2) === 0x0d && savedLines[1].at(-1) === 0x0a,
      '改过的那行仍是 CRLF',
    );
  }
  assert.notEqual(saved[0], 0xef, '不能凭空长出 BOM');
  assert.equal(await page.evaluate(() => window.sheetdownProbe.cell('A2')), 'goblin-X');

  // 粒度：粘贴一块 2×3 只交出一笔事务。
  // 走 Univer 自己的粘贴管线（它从 DOM 事件的 `clipboardData` 里取文本），
  // 不另写"直接改模型"的旁路——否则这条断言测的就不是用户的粘贴了。
  await page.getByTestId('grid').click({ position: { x: 40, y: 40 } });
  await page.evaluate(() => window.sheetdownProbe.select('A1'));
  await page.evaluate(() => {
    const data = new DataTransfer();
    data.setData('text/plain', '甲\t乙\t丙\n丁\t戊\t己');
    const target = document.activeElement ?? document.body;
    target.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
    );
  });
  await page.getByTestId('dirty-badge').waitFor({ timeout: 15_000 });
  assert.equal(
    await page.evaluate(() => window.sheetdownProbe.transactions()),
    2,
    '粘贴一个 2×3 区块 = 一笔事务（不是六笔）',
  );
  assert.equal(await page.evaluate(() => window.sheetdownProbe.cell('C2')), '己');

  // 4. 重新加载：有未保存改动 → 弹确认框；桩定"取消" → 磁盘一个字节都不动
  await app.evaluate(({ dialog }) => {
    globalThis.__confirmCalls = 0;
    dialog.showMessageBoxSync = () => {
      globalThis.__confirmCalls += 1;
      return 0;
    };
  });
  const beforeReload = await fixture.data();
  await pressShortcut(page, 'r');
  await page.waitForFunction(
    () => document.querySelector('[data-testid="status"]')?.textContent?.includes('取消'),
    null,
    { timeout: 15_000 },
  );
  assert.equal(await app.evaluate(() => globalThis.__confirmCalls), 1, '应该弹过一次确认框');
  assert.deepEqual(await fixture.data(), beforeReload, '取消重新加载后磁盘必须没变');

  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('编辑 → 保存：BOM 不被吞、其余行逐字节不变（BOM fixture）', async (t) => {
  const fixture = await createFixtureWorkbook({ bom: true });
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    // 关窗守卫也会问“确定丢吗”；一律选“放弃改动”，否则 app.close() 会被拦下。
    await app
      .evaluate(({ dialog }) => {
        dialog.showMessageBoxSync = () => 1;
      })
      .catch(() => undefined);
    await app.close();
  });

  await openFixture(app, page, fixture.dir);
  const opened = await fixture.data();
  assert.deepEqual([...opened.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'fixture 应该带 UTF-8 BOM');

  await typeInto(page, 'A2', 'goblin-Y');
  await page.getByTestId('dirty-badge').waitFor({ timeout: 15_000 });
  await pressShortcut(page, 's');
  await page.waitForFunction(
    () => document.querySelector('[data-testid="status"]')?.textContent?.includes('已保存'),
    null,
    { timeout: 15_000 },
  );

  const saved = await fixture.data();
  assert.deepEqual([...saved.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'BOM 必须还在');
  assert.equal(saved.length > opened.length, true, '改过的值更长');
  assertOnlyLineChanged(opened, saved, 1);
  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});
