/**
 * 更新说明 UX + 重启前脏闸的 e2e。
 *
 * 没有真实 Release：用 `SHEETDOWN_E2E=1` 下暴露的 `__setUpdateState` 注入假的更新状态，
 * 状态进的是同一个更新控制器（走同一条 `update-state-changed` 推送），界面还是真实的
 * `UpdatePanel`；安装调用落到一个主进程探针 `__sheetdownUpdateProbe.quitAndInstallCalls` 上，
 * 不会真的退出或写安装器。
 *
 * 四条验收：
 * 1. 有 notes → 面板先显示前 3 行摘要 + 「查看全文」；全文弹窗可滚动、可复制；
 *    无 notes → 显示「本次更新没有提供说明」，不凭空编。
 * 2. 「立即重启安装」遇到所有标签（跨标签）的未保存改动 → 弹三选一；取消不调用 quitAndInstall；
 *    选「不保存直接重启」不写盘、调用一次安装。
 * 3. 选「保存并重启」→ 先保存所有脏标签再安装；磁盘真的写入。
 * 4. 没有脏标签 → 不弹三选一，直接进入安装流程（探针 +1）。
 *
 * 真实下载与安装（electron-updater / NSIS / AppImage）不在 e2e 覆盖范围，见 docs/build.md。
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { launchApp } from './app.mjs';
import { createFixtureWorkbook } from './fixture.mjs';
import { waitForWorkbookTitle } from './wait.mjs';

async function setUpdateState(page, state) {
  return page.evaluate((next) => window.sheetdown.__setUpdateState(next), state);
}

async function waitForMain(app, predicate, what, arg = undefined, timeout = 10_000) {
  const started = Date.now();
  for (;;) {
    if (await app.evaluate(predicate, arg)) return;
    if (Date.now() - started > timeout) throw new Error(`${what}（${timeout}ms）`);
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });
  }
}

function installCalls(app) {
  return app.evaluate(() => globalThis.__sheetdownUpdateProbe?.quitAndInstallCalls ?? 0);
}

async function openFirst(app, page, dir) {
  const title = path.basename(dir);
  await app.evaluate(({ dialog }, target) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
  }, dir);
  await page.getByTestId('welcome-open').click();
  await page.getByTestId(`tab-${title}`).waitFor({ timeout: 30_000 });
  await waitForWorkbookTitle(page, title, 30_000);
}

async function openAnother(app, page, dir) {
  const title = path.basename(dir);
  await app.evaluate(({ dialog }, target) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
  }, dir);
  await page.evaluate(() => window.sheetdown.open());
  await page.getByTestId(`tab-${title}`).waitFor({ timeout: 30_000 });
  await waitForWorkbookTitle(page, title, 30_000);
}

async function switchTo(page, title) {
  await page.getByTestId(`tab-${title}`).click();
  await waitForWorkbookTitle(page, title, 15_000);
  await page.waitForFunction(() => window.sheetdownProbe?.rendered() === true, null, {
    timeout: 30_000,
  });
}

async function openItems(page) {
  await page.getByTestId('sheet-items').click();
  await page.waitForFunction(() => window.sheetdownProbe?.sheet() === 'items', null, {
    timeout: 15_000,
  });
}

async function typeInto(page, a1, text) {
  await page.waitForFunction(() => window.sheetdownProbe?.rendered() === true, null, {
    timeout: 30_000,
  });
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

/** 替换原生三选一对话框：记录最后一次弹框选项与调用次数，并返回固定选择。 */
async function stubRestartDialog(app, answer) {
  await app.evaluate(({ dialog }, choice) => {
    globalThis.__updatePrompt = null;
    globalThis.__updateDialogCalls = 0;
    dialog.showMessageBoxSync = (...args) => {
      globalThis.__updatePrompt = args.at(-1);
      globalThis.__updateDialogCalls += 1;
      return choice;
    };
  }, answer);
}

test('更新说明：有 notes 显示摘要 + 全文弹窗可滚动可复制；无 notes 显示没有提供说明', async (t) => {
  const { app, page, pageErrors } = await launchApp(t);

  // 主进程剪贴板替身：记录 copyText() 真正交出的全文。
  await app.evaluate(({ clipboard }) => {
    globalThis.__copiedUpdateNotes = null;
    clipboard.writeText = (text) => {
      globalThis.__copiedUpdateNotes = text;
    };
  });

  const lines = Array.from({ length: 60 }, (_, index) => `第${index + 1}行内容`);
  lines[3] = '第四行只在全文里出现';
  const fullNotes = lines.join('\n');

  await setUpdateState(page, {
    kind: 'available',
    mode: 'auto',
    version: '0.2.0',
    releaseUrl: null,
    releaseNotes: fullNotes,
  });
  await page.getByTestId('update-available').waitFor({ timeout: 10_000 });

  const summary = await page.getByTestId('update-notes-summary').innerText();
  assert.match(summary, /第1行内容/u);
  assert.match(summary, /第2行内容/u);
  assert.match(summary, /第3行内容/u);
  assert.doesNotMatch(summary, /第4行内容/u, '摘要最多前 3 行');
  assert.doesNotMatch(summary, /第四行只在全文里出现/u, '摘要不能包含第 4 行');

  await page.getByTestId('update-notes-view').click();
  await page.getByTestId('update-notes-dialog').waitFor({ timeout: 10_000 });
  const fullText = await page.getByTestId('update-notes-full').evaluate((el) => el.textContent);
  assert.equal(fullText, fullNotes, '全文弹窗要显示完整原文');

  const scroll = await page.getByTestId('update-notes-full').evaluate((el) => {
    const style = getComputedStyle(el);
    const before = el.scrollTop;
    el.scrollTop = el.scrollHeight;
    return {
      overflowY: style.overflowY,
      scrollable: el.scrollHeight > el.clientHeight,
      before,
      after: el.scrollTop,
    };
  });
  assert.ok(['auto', 'scroll'].includes(scroll.overflowY), `全文区应可滚动：${scroll.overflowY}`);
  assert.equal(scroll.scrollable, true, '长全文的 scrollHeight 应超过 clientHeight');
  assert.ok(scroll.after > scroll.before, '设置 scrollTop 后应真的滚动');
  assert.equal(
    await page.getByTestId('update-notes-full').evaluate((el) => el.scrollTop),
    scroll.after,
  );

  await page.getByTestId('update-notes-copy').click();
  await waitForMain(app, () => globalThis.__copiedUpdateNotes !== null, '复制全文应写入剪贴板');
  assert.equal(
    await app.evaluate(() => globalThis.__copiedUpdateNotes),
    fullNotes,
    '复制按钮交出的必须是完整原文',
  );
  await page.waitForFunction(
    () => document.querySelector('[data-testid="update-notes-copy"]')?.textContent === '已复制',
    null,
    { timeout: 10_000 },
  );

  // Esc 关掉全文弹窗。
  await page.keyboard.press('Escape');
  await page.getByTestId('update-notes-dialog').waitFor({ state: 'detached', timeout: 10_000 });

  // 无 notes：显示「本次更新没有提供说明」，没有「查看全文」，也没有编造内容。
  await setUpdateState(page, {
    kind: 'available',
    mode: 'auto',
    version: '0.2.0',
    releaseUrl: null,
    releaseNotes: null,
  });
  const empty = page.getByTestId('update-notes-empty');
  await empty.waitFor({ timeout: 10_000 });
  assert.equal(await empty.innerText(), '本次更新没有提供说明');
  assert.equal(await page.getByTestId('update-notes-view').count(), 0, '没有说明就不给查看全文');
  assert.equal(await page.getByTestId('update-notes-summary').count(), 0);

  // 注入旧形状 / 缺 releaseNotes 也不能崩或编造。
  await setUpdateState(page, {
    kind: 'available',
    mode: 'auto',
    version: '0.2.0',
    releaseUrl: null,
  });
  await empty.waitFor({ timeout: 10_000 });
  assert.equal(await empty.innerText(), '本次更新没有提供说明');
  assert.deepEqual(pageErrors, []);
});

test('立即重启安装：所有脏标签一起进三选一；取消不安装，不保存直接重启不写盘', async (t) => {
  const a = await createFixtureWorkbook({ name: 'book-a' });
  const b = await createFixtureWorkbook({ name: 'book-b' });
  t.after(async () => {
    await a.cleanup();
    await b.cleanup();
  });

  const { app, page, pageErrors } = await launchApp(t);
  await openFirst(app, page, a.dir);
  await openItems(page);
  await typeInto(page, 'A2', 'changed-a');
  await page.getByTestId('dirty-badge').waitFor({ timeout: 15_000 });

  await openAnother(app, page, b.dir);
  await page.waitForFunction(() => window.sheetdownProbe?.rendered() === true, null, {
    timeout: 30_000,
  });
  await openItems(page);
  await typeInto(page, 'A2', 'changed-b');
  await page.getByTestId('dirty-badge').waitFor({ timeout: 15_000 });

  const beforeA = await readFile(path.join(a.dir, 'items', 'data.tsv'), 'utf8');
  const beforeB = await readFile(path.join(b.dir, 'items', 'data.tsv'), 'utf8');

  await setUpdateState(page, {
    kind: 'ready',
    mode: 'auto',
    version: '0.2.0',
    releaseNotes: '摘要一\n摘要二\n摘要三\n完整说明',
  });
  await page.getByTestId('update-ready').waitFor({ timeout: 10_000 });
  assert.equal(await page.getByTestId('update-install').innerText(), '立即重启安装');
  assert.match(
    await page.getByTestId('update-notes-summary').innerText(),
    /摘要一\n摘要二\n摘要三/u,
    '已就绪状态也显示摘要',
  );

  // 1) 取消：三选一列出两个脏标签，不调用 quitAndInstall。
  await app.evaluate(() => {
    globalThis.__sheetdownUpdateProbe = { quitAndInstallCalls: 0 };
  });
  await stubRestartDialog(app, 0);
  await page.getByTestId('update-install').click();
  await waitForMain(app, () => globalThis.__updatePrompt !== null, '取消路径应弹三选一');
  const prompt = await app.evaluate(() => globalThis.__updatePrompt);
  assert.equal(prompt.buttons.length, 3, `必须是三选一：${prompt.buttons.join(' / ')}`);
  assert.deepEqual(prompt.buttons, ['取消', '不保存直接重启', '保存并重启']);
  assert.match(prompt.message, /book-a/u, `提示要点名所有脏标签：${prompt.message}`);
  assert.match(prompt.message, /book-b/u, `提示要点名所有脏标签：${prompt.message}`);
  assert.match(prompt.message, /未保存/u);
  assert.equal(prompt.defaultId, 2, '默认按钮应是保存并重启');
  assert.equal(prompt.cancelId, 0);
  assert.equal(await installCalls(app), 0, '取消不能调用 quitAndInstall');
  assert.equal(
    await readFile(path.join(a.dir, 'items', 'data.tsv'), 'utf8'),
    beforeA,
    '取消时磁盘零变化',
  );
  assert.equal(
    await readFile(path.join(b.dir, 'items', 'data.tsv'), 'utf8'),
    beforeB,
    '取消时磁盘零变化',
  );
  assert.equal(await page.getByTestId('update-ready').count(), 1, '取消后仍是已就绪');

  // 2) 不保存直接重启：不写盘，直接进入安装（探针 +1）。
  await stubRestartDialog(app, 1);
  await page.getByTestId('update-install').click();
  await waitForMain(app, () => globalThis.__updatePrompt !== null, '不保存路径应弹三选一');
  await waitForMain(
    app,
    () => (globalThis.__sheetdownUpdateProbe?.quitAndInstallCalls ?? 0) === 1,
    '不保存直接重启应调用一次 quitAndInstall',
  );
  assert.equal(
    await readFile(path.join(a.dir, 'items', 'data.tsv'), 'utf8'),
    beforeA,
    '不保存直接重启不能悄悄写盘',
  );
  assert.equal(
    await readFile(path.join(b.dir, 'items', 'data.tsv'), 'utf8'),
    beforeB,
    '不保存直接重启不能悄悄写盘',
  );
  assert.deepEqual(pageErrors, []);
});

test('立即重启安装：保存并重启先保存所有脏标签再安装；保存失败中止并说明', async (t) => {
  const fixture = await createFixtureWorkbook({ name: 'book-save' });
  t.after(async () => fixture.cleanup());

  const { app, page, pageErrors } = await launchApp(t);
  await openFirst(app, page, fixture.dir);
  await openItems(page);
  await typeInto(page, 'A2', 'saved-before-restart');
  await page.getByTestId('dirty-badge').waitFor({ timeout: 15_000 });

  await app.evaluate(() => {
    globalThis.__sheetdownUpdateProbe = { quitAndInstallCalls: 0 };
  });
  await setUpdateState(page, {
    kind: 'ready',
    mode: 'auto',
    version: '0.2.0',
    releaseNotes: null,
  });
  await page.getByTestId('update-ready').waitFor({ timeout: 10_000 });

  await stubRestartDialog(app, 2);
  await page.getByTestId('update-install').click();
  await waitForMain(
    app,
    () => (globalThis.__sheetdownUpdateProbe?.quitAndInstallCalls ?? 0) === 1,
    '保存并重启应在保存成功后调用安装',
  );
  const saved = await readFile(path.join(fixture.dir, 'items', 'data.tsv'), 'utf8');
  assert.match(saved, /saved-before-restart/u, '选保存并重启必须把未保存改动写盘');
  await page.waitForFunction(
    () => document.querySelector('[data-testid="dirty-badge"]') === null,
    null,
    {
      timeout: 15_000,
    },
  );

  // 再弄脏一格，然后从外部改磁盘造成保存冲突：安装必须中止且说明原因。
  await switchTo(page, 'book-save');
  await openItems(page);
  await typeInto(page, 'A2', 'local-again');
  await page.getByTestId('dirty-badge').waitFor({ timeout: 15_000 });
  const dataPath = path.join(fixture.dir, 'items', 'data.tsv');
  const onDisk = await readFile(dataPath, 'utf8');
  const external = onDisk.replace('saved-before-restart', 'external-change');
  assert.notEqual(external, onDisk);
  const { writeFile } = await import('node:fs/promises');
  await writeFile(dataPath, external, 'utf8');

  await stubRestartDialog(app, 2);
  await page.getByTestId('update-install').click();
  await waitForMain(app, () => globalThis.__updatePrompt !== null, '再点安装应弹三选一');
  const error = page.getByTestId('update-error');
  await error.waitFor({ timeout: 15_000 });
  const message = await error.innerText();
  assert.match(message, /安装已中止/u, `保存失败要说明安装已中止：${message}`);
  assert.match(message, /book-save/u, `错误要点名失败的标签：${message}`);
  assert.equal(await installCalls(app), 1, '保存失败不能再调用 quitAndInstall');
  assert.equal(await readFile(dataPath, 'utf8'), external, '保存失败时磁盘不能再被改');
  assert.deepEqual(pageErrors, []);
});

test('立即重启安装：没有脏标签时直接进入安装流程，不弹三选一', async (t) => {
  const { app, page, pageErrors } = await launchApp(t);
  await app.evaluate(() => {
    globalThis.__sheetdownUpdateProbe = { quitAndInstallCalls: 0 };
  });
  await setUpdateState(page, {
    kind: 'ready',
    mode: 'auto',
    version: '0.2.0',
    releaseNotes: null,
  });
  await page.getByTestId('update-ready').waitFor({ timeout: 10_000 });
  await stubRestartDialog(app, 0);

  await page.getByTestId('update-install').click();
  await waitForMain(
    app,
    () => (globalThis.__sheetdownUpdateProbe?.quitAndInstallCalls ?? 0) === 1,
    '无脏标签应直接进入安装流程',
  );
  assert.equal(
    await app.evaluate(() => globalThis.__updateDialogCalls ?? 0),
    0,
    '没有脏标签不应弹三选一',
  );
  assert.deepEqual(pageErrors, []);
});
