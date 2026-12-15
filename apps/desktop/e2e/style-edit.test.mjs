/**
 * 样式编辑 e2e：**我们的命令 → Transaction → 就地同步**，不碰 Univer 自带样式入口。
 *
 * 断言两类事：
 * 1. 对 B2 点加粗：Univer 上 `bl: 1`；保存后磁盘 `style.css` 只在末尾多了一条 B2 规则、
 *    原有字节（含注释）逐字节不变，`sd check` 无 error；再点一次写 `bold: false`（不是删规则）。
 * 2. 连续点三次加粗：不重建工作簿（对象 id 不变）、选区仍在 B2、值编辑的 undo 栈还在
 *    （先改 A2 的值，三次加粗后 Ctrl+Z 一次值能回去）。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright';
import { createStyleEditFixtureWorkbook } from './fixture.mjs';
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
  await page.getByTestId('sheet-styled').waitFor({ timeout: 15_000 });
  await page.getByTestId('sheet-styled').click();
  await page.waitForFunction(() => window.sheetdownProbe?.sheet() === 'styled', null, {
    timeout: 15_000,
  });
}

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

test('样式编辑：点加粗 → Univer 生效 → 保存只追加 B2 规则 → 再点写取消值', async (t) => {
  const fixture = await createStyleEditFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);

  const before = await fixture.style();
  assert.equal(await page.evaluate(() => window.sheetdownProbe.select('B2')), true);
  await page.getByTestId('style-bold').click();
  await page.waitForFunction(() => window.sheetdownProbe.cellStyle('B2')?.bl === 1, null, {
    timeout: 15_000,
  });

  await save(page);
  const afterBold = await fixture.style();
  assert.ok(afterBold.startsWith(before), '原有规则与注释必须逐字节不变');
  const appended = afterBold.slice(before.length);
  assert.equal(appended.trim(), 'B2 { bold }', '只多了一条 B2 规则');
  assert.equal(afterBold.match(/^B2\b/gmu)?.length, 1, '不应该出现重复的 B2 规则');
  checkErrors(fixture.dir);

  // 再点一次：同一条 B2 规则改成 bold: false，不是把规则删掉。
  const selection = await page.evaluate(() => window.sheetdownProbe.selection());
  assert.equal(selection?.a1, 'B2', '样式同步后选区仍在 B2');
  await page.getByTestId('style-bold').click();
  await page.waitForFunction(() => window.sheetdownProbe.cellStyle('B2')?.bl === 0, null, {
    timeout: 15_000,
  });

  await save(page);
  const afterCancel = await fixture.style();
  assert.ok(afterCancel.startsWith(before), '第二次保存也不能动其他规则的字节');
  assert.equal(afterCancel.slice(before.length).trim(), 'B2 { bold: false }');
  assert.equal(afterCancel.match(/^B2\b/gmu)?.length, 1, 'B2 规则仍然只有一条');
  checkErrors(fixture.dir);

  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('不重建：三次加粗 id 不变、选区不变；统一撤销栈按动作逆序逐步撤销', async (t) => {
  const fixture = await createStyleEditFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);

  // 先改一个值，再连续加粗三次（开 / 关 / 开）：四步都在主进程唯一的撤销栈里。
  await page.getByTestId('grid').click({ position: { x: 40, y: 40 } });
  assert.equal(await page.evaluate(() => window.sheetdownProbe.select('A2')), true);
  await page.waitForFunction(() => document.activeElement?.tagName === 'DIV', null, {
    timeout: 10_000,
  });
  await page.keyboard.type('edited-X');
  await page.keyboard.press('Enter');
  await page.getByTestId('dirty-badge').waitFor({ timeout: 15_000 });
  assert.equal(await page.evaluate(() => window.sheetdownProbe.cell('A2')), 'edited-X');

  assert.equal(await page.evaluate(() => window.sheetdownProbe.select('B2')), true);
  const workbookId = await page.evaluate(() => window.sheetdownProbe.workbookId());

  // 连续点三次：开 / 关 / 开
  for (const expected of [1, 0, 1]) {
    await page.getByTestId('style-bold').click();
    await page.waitForFunction((bl) => window.sheetdownProbe.cellStyle('B2')?.bl === bl, expected, {
      timeout: 15_000,
    });
    assert.equal(
      await page.evaluate(() => window.sheetdownProbe.workbookId()),
      workbookId,
      '样式变化不能重建工作簿',
    );
    assert.equal(
      (await page.evaluate(() => window.sheetdownProbe.selection()))?.a1,
      'B2',
      '样式变化后选区必须还在 B2',
    );
  }

  // 引擎自带的 undo 栈始终保持空：唯一栈在主进程。
  assert.equal(await page.evaluate(() => window.sheetdownProbe.engineUndoDepth()), 0);

  // Ctrl+Z 按动作逆序：三次样式 / 一次值编辑，共四次。
  await pressShortcut(page, 'z');
  await page.waitForFunction(() => window.sheetdownProbe.cellStyle('B2')?.bl === 0, null, {
    timeout: 15_000,
  });
  assert.equal(await page.evaluate(() => window.sheetdownProbe.cell('A2')), 'edited-X');
  await pressShortcut(page, 'z');
  await page.waitForFunction(() => window.sheetdownProbe.cellStyle('B2')?.bl === 1, null, {
    timeout: 15_000,
  });
  await pressShortcut(page, 'z');
  await page.waitForFunction(
    () => (window.sheetdownProbe.cellStyle('B2')?.bl ?? null) === null,
    null,
    { timeout: 15_000 },
  );
  await pressShortcut(page, 'z');
  await page.waitForFunction(() => window.sheetdownProbe.cell('A2') === '1', null, {
    timeout: 15_000,
  });
  assert.equal(await page.evaluate(() => window.sheetdownProbe.workbookId()), workbookId);
  assert.equal(await page.evaluate(() => window.sheetdownProbe.engineUndoDepth()), 0);

  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});
