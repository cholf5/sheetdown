/**
 * 退出守卫的隔离层：`SHEETDOWN_E2E=1` 只对测试生效，产品行为一个字不改。
 *
 * 两条断言，正好是这层隔离的验收：
 * 1. **不带**变量（产品模式）：脏窗口关窗仍然弹确认；选"取消"窗口留下，选"放弃改动"才关。
 * 2. **带**变量（e2e 模式）：脏窗口关窗**不弹任何确认**、直接关掉。
 *
 * 弹框用 `dialog.showMessageBoxSync` 的替身来观察：替身返回 0 = 取消，返回 1 = 放弃改动。
 * 这里不真弹模态框——测试进程一旦停在框上，就是我们要根除的那个事故。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { launchApp } from './app.mjs';
import { createFixtureWorkbook } from './fixture.mjs';

async function openFixture(app, page, dir) {
  await app.evaluate(({ dialog }, target) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
  }, dir);
  await page.getByTestId('welcome-open').click();
  await page.getByTestId('sheet-items').waitFor({ timeout: 30_000 });
  await page.getByTestId('sheet-items').click();
  await page.waitForFunction(() => window.sheetdownProbe?.sheet() === 'items', null, {
    timeout: 30_000,
  });
}

/** 改一格，让窗口真的"脏"起来（脏是关窗守卫唯一的前提）。 */
async function makeDirty(page) {
  await page.getByTestId('grid').click({ position: { x: 40, y: 40 } });
  await page.evaluate(() => window.sheetdownProbe.select('B2'));
  await page.waitForFunction(() => document.activeElement?.tagName === 'DIV', null, {
    timeout: 10_000,
  });
  await page.keyboard.type('dirty');
  await page.keyboard.press('Enter');
  await page.getByTestId('dirty-badge').waitFor({ timeout: 15_000 });
}

/**
 * 关掉第一个窗口，返回 `{ calls, windows }`：确认框被调用的次数，以及关完还剩几个窗口。
 *
 * 先把 `app.quit` 换成空实现：最后一个窗口关掉时主进程会顺手退出，那样就没法在进程里
 * 读断言了。只影响这条用例，收尾时恢复。
 */
async function closeFirstWindow(app, answer) {
  return app.evaluate(({ app: electronApp, dialog, BrowserWindow }, choice) => {
    globalThis.__sheetdownRealQuit ??= electronApp.quit.bind(electronApp);
    electronApp.quit = () => {};
    let calls = 0;
    dialog.showMessageBoxSync = () => {
      calls += 1;
      return choice;
    };
    BrowserWindow.getAllWindows()[0]?.close();
    return calls;
  }, answer);
}

async function windowCount(app) {
  return app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
}

/** 等窗口数落到期望值：关窗的销毁是异步的，紧接着读会读到中间态。 */
async function waitWindowCount(app, expected, what, timeout = 5_000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if ((await windowCount(app)) === expected) return;
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });
  }
  assert.fail(`${what}（等窗口数变成 ${expected} 超时，当前 ${await windowCount(app)}）`);
}

async function restoreQuit(app) {
  await app
    .evaluate(({ app: electronApp }) => {
      if (globalThis.__sheetdownRealQuit !== undefined) {
        electronApp.quit = globalThis.__sheetdownRealQuit;
      }
    })
    .catch(() => undefined);
}

test('产品模式（不带 SHEETDOWN_E2E）：脏窗口关窗仍然弹确认，取消就留下', async (t) => {
  const fixture = await createFixtureWorkbook();
  t.after(() => fixture.cleanup());
  // 显式清空：e2e 收集器默认会给子进程带上 `SHEETDOWN_E2E=1`，这条用例测的就是"没有它"。
  const { app, page } = await launchApp(t, { env: { SHEETDOWN_E2E: '' } });
  // 测试专用的拖放 IPC 不许在产品模式里露出来（见 docs/design/workspace.md §13）。
  assert.equal(
    await page.evaluate(() => typeof window.sheetdown.openDroppedPaths),
    'undefined',
    '产品模式不应暴露 openDroppedPaths 测试钩子',
  );
  // 更新状态注入钩子同样只属于 e2e。
  assert.equal(
    await page.evaluate(() => typeof window.sheetdown.__setUpdateState),
    'undefined',
    '产品模式不应暴露 __setUpdateState 测试钩子',
  );
  await openFixture(app, page, fixture.dir);
  await makeDirty(page);

  const calls = await closeFirstWindow(app, 0);
  assert.equal(calls, 1, '脏窗口关窗必须问一句（产品行为没被测试开关改掉）');
  await waitWindowCount(app, 1, '选了取消，窗口应该留着');

  const discardCalls = await closeFirstWindow(app, 1);
  assert.equal(discardCalls, 1, '再点关闭仍然要确认');
  await waitWindowCount(app, 0, '选了放弃改动才关');

  await restoreQuit(app);
});

test('e2e 模式（SHEETDOWN_E2E=1）：脏窗口直接退出，不弹确认', async (t) => {
  const fixture = await createFixtureWorkbook();
  t.after(() => fixture.cleanup());
  const { app, page } = await launchApp(t);
  assert.equal(
    await page.evaluate(() => typeof window.sheetdown.openDroppedPaths),
    'function',
    'e2e 模式应暴露 openDroppedPaths 测试钩子',
  );
  assert.equal(
    await page.evaluate(() => typeof window.sheetdown.__setUpdateState),
    'function',
    'e2e 模式应暴露 __setUpdateState 测试钩子',
  );
  await openFixture(app, page, fixture.dir);
  await makeDirty(page);

  const calls = await closeFirstWindow(app, 0);
  assert.equal(calls, 0, '测试模式不许弹关窗确认');
  await waitWindowCount(app, 0, '窗口应该直接关掉');

  await restoreQuit(app);
});
