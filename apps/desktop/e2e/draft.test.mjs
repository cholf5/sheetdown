/**
 * 崩溃草稿恢复 + 自动保存 e2e（设计见 `docs/design/draft.md`）。
 *
 * 直读磁盘，不信界面自述：
 * - 草稿在 `userData/drafts/draft-*.json`（每个用例一个临时 userData）；
 * - "崩溃"用 `kill -9` 模拟（不走关窗守卫，也就不走"放弃改动删草稿"那条路径）；
 * - 恢复 / 保存 / 丢弃之后再看 workbook 的 `data.tsv` 字节与草稿目录本身。
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright';
import { createFixtureWorkbook } from './fixture.mjs';
import { pressShortcut } from './shortcuts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(here, '..');
const require = createRequire(import.meta.url);

async function newUserData() {
  return mkdtemp(path.join(tmpdir(), 'sheetdown-draft-e2e-'));
}

async function launch(userData) {
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [desktopDir, ...(process.platform === 'linux' ? ['--no-sandbox'] : [])],
    cwd: desktopDir,
    env: { ...process.env, SHEETDOWN_USER_DATA_DIR: userData, SHEETDOWN_LOCALE: 'zh-CN' },
  });
  const page = await app.firstWindow();
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.getByTestId('welcome').waitFor({ timeout: 30_000 });
  return { app, page, pageErrors };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function closeQuietly(app) {
  // 脏标签的关窗守卫会弹确认框；一律选“放弃改动”，否则 close 会被拦下。
  // 每一步都有上限：用例断言失败时 app 可能已经半死，teardown 不能把整个 runner 挂住。
  await Promise.race([
    app
      .evaluate(({ dialog }) => {
        dialog.showMessageBoxSync = () => 1;
      })
      .catch(() => undefined),
    sleep(1500),
  ]);
  await Promise.race([app.close().catch(() => undefined), sleep(3000)]);
  try {
    app.process().kill('SIGKILL');
  } catch {
    // 已经退出就算了。
  }
}

/** 模拟崩溃：`app.exit(0)` 立即退出，不跑关窗守卫（也就不会走"放弃改动删草稿"）。 */
async function crash(app) {
  await Promise.race([
    app.evaluate(({ app: electronApp }) => electronApp.exit(0)).catch(() => undefined),
    sleep(5000),
  ]);
  await Promise.race([app.close().catch(() => undefined), sleep(2000)]);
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
  await page.waitForFunction(() => document.activeElement?.tagName === 'DIV', null, {
    timeout: 10_000,
  });
  await page.keyboard.type(text);
  await page.keyboard.press('Enter');
}

async function draftFiles(userData) {
  try {
    const names = await readdir(path.join(userData, 'drafts'));
    return names.filter((name) => name.startsWith('draft-') && name.endsWith('.json'));
  } catch {
    return [];
  }
}

async function waitFor(check, what, timeout = 15_000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`等待超时：${what}（${timeout}ms）`);
}

async function waitForDraft(userData) {
  await waitFor(async () => (await draftFiles(userData)).length === 1, '草稿文件落盘');
}

async function waitForDisplay(page, a1, value) {
  await page.waitForFunction(
    (wanted) => window.sheetdownProbe?.displayValue(wanted.target) === wanted.value,
    { target: a1, value },
    { timeout: 15_000 },
  );
}

async function dataText(fixture) {
  return (await fixture.data()).toString('utf8');
}

/** 造一份草稿 + 崩溃的公共前奏。返回 userData。 */
async function makeCrashedDraft(fixture, value) {
  const userData = await newUserData();
  const { app, page } = await launch(userData);
  await openFixture(app, page, fixture.dir);
  await typeInto(page, 'A2', value);
  await page.getByTestId('dirty-badge').waitFor({ timeout: 15_000 });
  await waitForDraft(userData);
  await crash(app);
  assert.equal((await draftFiles(userData)).length, 1, '崩溃退出不该删掉草稿');
  return userData;
}

test('改一格等 1.5s：草稿落进 userData/drafts，磁盘不动', async (t) => {
  const fixture = await createFixtureWorkbook();
  const userData = await newUserData();
  const { app, page, pageErrors } = await launch(userData);
  t.after(async () => {
    await closeQuietly(app);
    await fixture.cleanup();
    await rm(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  await openFixture(app, page, fixture.dir);
  await typeInto(page, 'A2', 'draft-one');
  await page.getByTestId('dirty-badge').waitFor({ timeout: 15_000 });
  await waitForDraft(userData);

  const [name] = await draftFiles(userData);
  const record = JSON.parse(await readFile(path.join(userData, 'drafts', name), 'utf8'));
  assert.equal(record.version, 1);
  assert.equal(record.workbook, fixture.dir);
  assert.equal(record.tooLarge, false);
  assert.ok(record.dirtyUnits > 0, '草稿要记下未保存单元数');

  // 草稿只在 userData 里：workbook 目录没有多出任何文件，data.tsv 也还是原样。
  const entries = await readdir(fixture.dir);
  assert.deepEqual(entries.sort(), ['index.sd', 'items', 'monsters', 'zzz-notes']);
  assert.match(await dataText(fixture), /史莱姆/u);
  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('崩溃重开：横幅 → 恢复 → dirty → 保存：磁盘对、草稿删除', async (t) => {
  const fixture = await createFixtureWorkbook();
  const userData = await makeCrashedDraft(fixture, 'draft-hero');

  const { app, page, pageErrors } = await launch(userData);
  t.after(async () => {
    await closeQuietly(app);
    await fixture.cleanup();
    await rm(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  await openFixture(app, page, fixture.dir);
  const banner = page.getByTestId('draft-banner');
  await banner.waitFor({ timeout: 15_000 });
  assert.match(await page.getByTestId('draft-banner-text').innerText(), /草稿/u);

  // 查看差异：复用保存前审阅的面板，看的是草稿 vs 磁盘；关掉之后文档与磁盘都还是原样。
  await page.getByTestId('draft-view').click();
  await page.getByTestId('review-panel').waitFor({ timeout: 15_000 });
  assert.ok((await page.getByTestId('review-change').count()) > 0, '差异面板里应该有条目');
  await page.getByTestId('review-close').click();
  assert.equal(await banner.count(), 1, '关掉差异面板后横幅还在');
  assert.equal(await page.evaluate(() => window.sheetdownProbe.displayValue('A2')), '1');
  assert.match(await dataText(fixture), /史莱姆/u);

  await page.getByTestId('draft-restore').click();
  await page.getByTestId('dirty-badge').waitFor({ timeout: 15_000 });
  await waitForDisplay(page, 'A2', 'draft-hero');
  assert.equal(await banner.count(), 0, '恢复后横幅收起');
  // 恢复只动内存：磁盘此刻还是旧内容。
  assert.match(await dataText(fixture), /史莱姆/u);

  await pressShortcut(page, 's');
  await page.waitForFunction(
    () => document.querySelector('[data-testid="status"]')?.textContent?.includes('已保存'),
    null,
    { timeout: 15_000 },
  );
  assert.match(await dataText(fixture), /draft-hero/u);
  await waitFor(async () => (await draftFiles(userData)).length === 0, '保存后草稿删除');
  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('横幅点丢弃：值回到磁盘版、草稿删除', async (t) => {
  const fixture = await createFixtureWorkbook();
  const userData = await makeCrashedDraft(fixture, 'drop-me');

  const { app, page, pageErrors } = await launch(userData);
  t.after(async () => {
    await closeQuietly(app);
    await fixture.cleanup();
    await rm(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  await openFixture(app, page, fixture.dir);
  await page.getByTestId('draft-banner').waitFor({ timeout: 15_000 });
  await page.getByTestId('draft-discard').click();

  await waitFor(async () => (await draftFiles(userData)).length === 0, '丢弃后草稿删除');
  await waitForDisplay(page, 'A2', '1');
  assert.equal(await page.getByTestId('dirty-badge').count(), 0);
  assert.match(await dataText(fixture), /史莱姆/u);
  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('草稿过期（mtime 8 天前）：不再提示，文件被清理', async (t) => {
  const fixture = await createFixtureWorkbook();
  const userData = await makeCrashedDraft(fixture, 'stale');

  const [name] = await draftFiles(userData);
  const file = path.join(userData, 'drafts', name);
  const info = await stat(file);
  const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
  await utimes(file, old, old);
  assert.ok((await stat(file)).mtimeMs < info.mtimeMs, 'mtime 应该被改到过去');

  const { app, page, pageErrors } = await launch(userData);
  t.after(async () => {
    await closeQuietly(app);
    await fixture.cleanup();
    await rm(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  await openFixture(app, page, fixture.dir);
  // 打开之后再等一个防抖窗的量级：过期草稿既不该提示，也不该被恢复。
  await page.waitForTimeout(1200);
  assert.equal(await page.getByTestId('draft-banner').count(), 0);
  assert.equal(await page.evaluate(() => window.sheetdownProbe?.displayValue('A2')), '1');
  await waitFor(async () => (await draftFiles(userData)).length === 0, '过期草稿被清理');
  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('自动保存开启：改一格等 3s，磁盘自己变了', async (t) => {
  const fixture = await createFixtureWorkbook();
  const userData = await newUserData();
  await mkdir(userData, { recursive: true });
  await writeFile(
    path.join(userData, 'settings.json'),
    `${JSON.stringify({ version: 1, autoSave: true }, null, 2)}\n`,
    'utf8',
  );
  const { app, page, pageErrors } = await launch(userData);
  t.after(async () => {
    await closeQuietly(app);
    await fixture.cleanup();
    await rm(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  await openFixture(app, page, fixture.dir);
  await typeInto(page, 'A2', 'auto-saved');
  await page.getByTestId('dirty-badge').waitFor({ timeout: 15_000 });
  await waitFor(async () => (await dataText(fixture)).includes('auto-saved'), '自动保存写盘');
  await page.waitForFunction(
    () => document.querySelector('[data-testid="dirty-badge"]') === null,
    null,
    { timeout: 15_000 },
  );
  await waitFor(async () => (await draftFiles(userData)).length === 0, '自动保存后草稿删除');
  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('自动保存关闭（默认）：等 3s 磁盘不动，草稿还在', async (t) => {
  const fixture = await createFixtureWorkbook();
  const userData = await newUserData();
  const { app, page, pageErrors } = await launch(userData);
  t.after(async () => {
    await closeQuietly(app);
    await fixture.cleanup();
    await rm(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  await openFixture(app, page, fixture.dir);
  await typeInto(page, 'A2', 'not-saved');
  await page.getByTestId('dirty-badge').waitFor({ timeout: 15_000 });
  await waitForDraft(userData);
  await page.waitForTimeout(3000);

  assert.doesNotMatch(await dataText(fixture), /not-saved/u, '没开自动保存就不该写盘');
  assert.ok((await draftFiles(userData)).length === 1, '草稿还在，崩溃后可以恢复');
  assert.equal(await page.getByTestId('dirty-badge').count(), 1);
  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});
