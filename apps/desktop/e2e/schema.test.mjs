/**
 * schema adapter + 表头一致性 e2e（夹具直读磁盘生成）。
 *
 * 1. 合法 schema.toml + 违规数据 → 诊断面板列出全部违规，点一下跳到违规格；
 * 2. 桌面端修格：带着违规保存也不被拦；修好再保存 → 诊断消失；
 * 3. 删掉 schema.toml → 零 schema 诊断（表头诊断仍然在）；
 * 4. CLI：`sd check` 默认退出 0（warn），`--strict-schema` 非零退出。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright';
import { createSchemaFixFixtureWorkbook, createSchemaFixtureWorkbook } from './fixture.mjs';
import { pressShortcut } from './shortcuts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(here, '..');
const repoRoot = path.resolve(desktopDir, '../..');
const cliBin = path.join(repoRoot, 'packages', 'cli', 'dist', 'bin.js');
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

async function openWorkbook(app, page, dir, sheet) {
  await app.evaluate(({ dialog }, target) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
  }, dir);
  await page.getByTestId('welcome-open').click();
  await page.getByTestId('sheet-list').waitFor({ timeout: 30_000 });
  await page.waitForFunction((target) => window.sheetdownProbe?.sheet() === target, sheet, {
    timeout: 15_000,
  });
}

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

async function closeApp(app) {
  await app
    .evaluate(({ dialog }) => {
      dialog.showMessageBoxSync = () => 1;
    })
    .catch(() => undefined);
  await app.close();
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

async function saveAndWait(page) {
  await pressShortcut(page, 's');
  await page.waitForFunction(
    () => document.querySelector('[data-testid="status"]')?.textContent?.includes('已保存'),
    null,
    { timeout: 15_000 },
  );
}

test('schema 违规与表头三码：诊断面板列全、warn、点一下跳到违规格', async (t) => {
  const fixture = await createSchemaFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeApp(app);
  });

  await openWorkbook(app, page, fixture.dir, 'broken');
  await waitSettled(page);

  const schemaItem = page.locator('[data-testid="diagnostics"] [data-code^="schema/"]');
  await schemaItem.first().waitFor({ timeout: 15_000 });
  assert.equal(await schemaItem.count(), 7, '6 条数据违规 + 1 条未知列');
  assert.equal(
    await page.locator('[data-testid="diagnostics"] [data-code^="header/"]').count(),
    3,
    '表头三码各一条',
  );
  assert.equal(await page.getByTestId('diagnostic-summary').innerText(), '0 error · 10 warn');

  const enumItem = page.locator('[data-testid="diagnostics"] [data-code="schema/enum"]');
  assert.equal(await enumItem.count(), 1);
  const enumText = await enumItem.innerText();
  assert.match(enumText, /items!C2：rarity 的值 “legendary” 不在枚举 common\/rare\/epic 里/u);
  assert.equal(await enumItem.getAttribute('data-jump-sheet'), 'items');
  assert.equal(await enumItem.getAttribute('data-jump-row'), '2');
  assert.equal(await enumItem.getAttribute('data-jump-col'), '3');

  const rangeItems = page.locator('[data-testid="diagnostics"] [data-code="schema/range"]');
  assert.equal(await rangeItems.count(), 2);
  assert.equal(
    await page.locator('[data-testid="diagnostics"] [data-code="schema/type-mismatch"]').count(),
    2,
  );
  assert.equal(
    await page.locator('[data-testid="diagnostics"] [data-code="schema/required"]').count(),
    1,
  );
  assert.equal(
    await page.locator('[data-testid="diagnostics"] [data-code="schema/unknown-column"]').count(),
    1,
  );

  // 点 enum 诊断：切到 items 并选中 C2；只是视图动作
  const before = await page.evaluate(() => window.sheetdownProbe.transactions());
  await enumItem.click();
  await page.waitForFunction(() => window.sheetdownProbe.sheet() === 'items', null, {
    timeout: 15_000,
  });
  await page.waitForFunction(() => window.sheetdownProbe.selection()?.a1 === 'C2', null, {
    timeout: 10_000,
  });
  assert.equal(await page.evaluate(() => window.sheetdownProbe.transactions()), before);

  // 点表头重复列诊断（在另一张表）：切回 broken 并选中 C1
  const duplicate = page.locator(
    '[data-testid="diagnostics"] [data-code="header/duplicate-column"]',
  );
  assert.equal(await duplicate.count(), 1);
  assert.match(await duplicate.innerText(), /broken!C1/u);
  await duplicate.click();
  await page.waitForFunction(() => window.sheetdownProbe.sheet() === 'broken', null, {
    timeout: 15_000,
  });
  await page.waitForFunction(() => window.sheetdownProbe.selection()?.a1 === 'C1', null, {
    timeout: 10_000,
  });
  assert.deepEqual(pageErrors, []);
});

test('修好违规格 → 诊断消失；保存从不因 schema 被拦', async (t) => {
  const fixture = await createSchemaFixFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeApp(app);
  });

  await openWorkbook(app, page, fixture.dir, 'items');
  await waitSettled(page);

  const mismatch = page.locator('[data-testid="diagnostics"] [data-code="schema/type-mismatch"]');
  const range = page.locator('[data-testid="diagnostics"] [data-code="schema/range"]');
  await mismatch.waitFor({ timeout: 15_000 });
  assert.equal(await mismatch.count(), 1);
  assert.equal(await range.count(), 1);
  assert.equal(await page.getByTestId('diagnostic-summary').innerText(), '0 error · 2 warn');

  // 只修 A2：B2 仍然越界，保存必须成功（schema 是 warn，不是保存闸门）
  await typeInto(page, 'A2', '1');
  await page.getByTestId('dirty-badge').waitFor({ timeout: 15_000 });
  await saveAndWait(page);
  assert.equal(await page.getByTestId('dirty-badge').count(), 0, '带着 schema 违规也要能存下去');
  assert.match(await fixture.data().then((bytes) => bytes.toString('utf8')), /^id\thp\n1\t-5\n$/u);
  await page.waitForFunction(
    () =>
      document.querySelectorAll('[data-testid="diagnostics"] [data-code="schema/range"]').length ===
        1 &&
      document.querySelectorAll('[data-testid="diagnostics"] [data-code="schema/type-mismatch"]')
        .length === 0,
    null,
    { timeout: 15_000 },
  );

  // 修好 B2 再保存：schema 诊断清零
  await typeInto(page, 'B2', '3');
  await page.getByTestId('dirty-badge').waitFor({ timeout: 15_000 });
  await saveAndWait(page);
  assert.match(await fixture.data().then((bytes) => bytes.toString('utf8')), /^id\thp\n1\t3\n$/u);
  await page.waitForFunction(
    () =>
      document.querySelectorAll('[data-testid="diagnostics"] [data-code^="schema/"]').length === 0,
    null,
    { timeout: 15_000 },
  );
  assert.equal(await page.getByTestId('diagnostic-summary').innerText(), '0 error · 0 warn');
  assert.equal(await page.locator('[data-testid="no-issues"]').count(), 1);
  assert.deepEqual(pageErrors, []);
});

test('删掉 schema.toml → 零 schema 诊断（表头诊断不依赖 schema，仍在）', async (t) => {
  const fixture = await createSchemaFixtureWorkbook({ withSchema: false });
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    await closeApp(app);
  });

  await openWorkbook(app, page, fixture.dir, 'broken');
  await waitSettled(page);

  await page.locator('[data-testid="diagnostics"] [data-code^="header/"]').first().waitFor({
    timeout: 15_000,
  });
  const snapshot = await page.evaluate(async () => {
    const current = await window.sheetdown.getSnapshot(window.sheetdownActiveTabId);
    return current?.check.issues.map((issue) => issue.code) ?? [];
  });
  assert.deepEqual(
    snapshot.filter((code) => code.startsWith('schema/')),
    [],
    '没有 schema.toml 就不该有任何 schema 诊断',
  );
  assert.equal(
    snapshot.filter((code) => code.startsWith('header/')).length,
    3,
    '表头诊断不依赖 schema，照常报',
  );
  assert.deepEqual(pageErrors, []);
});

test('CLI：sd check 默认退出 0（warn），--strict-schema 非零退出', async (t) => {
  const fixture = await createSchemaFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });

  const relaxed = spawnSync(process.execPath, [cliBin, 'check', fixture.dir], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  assert.equal(relaxed.status, 0, relaxed.stderr);
  assert.match(relaxed.stdout, /\[warn\]/u);
  assert.match(relaxed.stdout, /不在枚举 common\/rare\/epic 里/u);

  const strict = spawnSync(process.execPath, [cliBin, 'check', fixture.dir, '--strict-schema'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  assert.equal(strict.status, 1, strict.stderr);
  assert.match(strict.stdout, /\[warn\]/u);

  const strictJson = spawnSync(
    process.execPath,
    [cliBin, 'check', fixture.dir, '--json', '--strict-schema'],
    { cwd: repoRoot, encoding: 'utf8' },
  );
  assert.equal(strictJson.status, 1, strictJson.stderr);
  const report = JSON.parse(strictJson.stdout);
  assert.equal(report.version, 1);
  assert.equal(report.summary.errors, 0);
  assert.ok(report.issues.every((issue) => issue.level === 'warn'));
  assert.ok(report.issues.some((issue) => issue.code === 'schema/enum'));
});
