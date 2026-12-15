/**
 * 平台差异的 e2e：**同一份断言在 Windows / macOS / Linux 上都要成立**。
 *
 * 这一条不重复 `edit-save.test.mjs` 的"只改一行"，它专门盯跨平台的四个事实：
 * 1. workbook 目录与 sheet 目录带**中文 + 空格**时，打开、编辑、保存都正常（路径分隔符、编码）。
 * 2. 保存两次：第二次是 rename 覆盖**已存在**的目标文件（Windows 上这一步最容易被写错）。
 * 3. 保存不洗行终符：默认 LF 的 fixture 出来还是 LF（CRLF/BOM 的用例在 edit-save 里）。
 * 4. 大小写：文件系统敏感度与平台默认一致（Linux 敏感、Windows/macOS 不敏感），
 *    并且保存不会把目录名的大小写改掉——大小写是用户数据，不是规范化对象。
 */
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { numberCell, textCell } from '@sheetdown/model';
import { createFileSystemStorage, writeWorkbook } from '@sheetdown/workbook';
import { _electron as electron } from 'playwright';
import { pressShortcut } from './shortcuts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(here, '..');
const require = createRequire(import.meta.url);

const WORKBOOK_DIR = '中文 工作簿';
const SHEET_DIR = 'Items 表';

function row(...values) {
  return values.map((value) =>
    typeof value === 'number' ? numberCell(String(value)) : textCell(value),
  );
}

async function createPlatformFixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-platform-e2e-'));
  const dir = path.join(root, WORKBOOK_DIR);
  await writeWorkbook(createFileSystemStorage(), dir, {
    sheets: [
      {
        name: SHEET_DIR,
        rows: [row('id', 'name'), row(1, '史莱姆'), row(2, '哥布林')],
      },
    ],
  });
  const dataPath = path.join(dir, SHEET_DIR, 'data.tsv');
  return {
    root,
    dir,
    sheetDir: path.join(dir, SHEET_DIR),
    dataText: () => readFile(dataPath, 'utf8'),
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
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

async function openWorkbook(app, page, dir) {
  await app.evaluate(({ dialog }, target) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
  }, dir);
  await page.getByTestId('welcome-open').click();
  await page.locator('[data-sheet-dir]').first().waitFor({ timeout: 30_000 });
  await page.locator(`[data-sheet-dir="${SHEET_DIR}"]`).click();
  await page.waitForFunction((sheet) => window.sheetdownProbe?.sheet() === sheet, SHEET_DIR, {
    timeout: 30_000,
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
    timeout: 20_000,
  });
  await page.keyboard.type(text);
  await page.keyboard.press('Enter');
}

async function save(page) {
  await page.getByTestId('dirty-badge').waitFor({ timeout: 30_000 });
  await pressShortcut(page, 's');
  await page.waitForFunction(
    () =>
      document.querySelector('[data-testid="status"]')?.textContent?.includes('已保存') === true &&
      document.querySelector('[data-testid="dirty-badge"]') === null,
    null,
    { timeout: 30_000 },
  );
}

test('中文与空格的路径：打开 → 改一格 → 连续保存两次', async (t) => {
  const fixture = await createPlatformFixture();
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

  await openWorkbook(app, page, fixture.dir);
  assert.equal(await page.evaluate(() => window.sheetdownProbe.cell('B2')), '史莱姆');

  // 第一次保存：A2 → ASCII
  await typeInto(page, 'A2', 'slim-1');
  await save(page);

  // 第二次保存：B2 → 中文；此时 data.tsv 已存在，rename 必须在三个平台都覆盖成功
  await typeInto(page, 'B2', '史莱姆王');
  await save(page);

  const text = await fixture.dataText();
  assert.equal(text, 'id\tname\nslim-1\t史莱姆王\n2\t哥布林\n');
  assert.ok(!text.includes('\r'), '默认 LF 的 fixture 保存后不得变成 CRLF');

  // 目录名按用户写的原样保留（中文、空格、大小写一个都不改）
  assert.deepEqual((await readdir(fixture.dir)).sort(), ['Items 表', 'index.sd']);
  const files = await readdir(fixture.sheetDir);
  assert.deepEqual(
    files.filter((name) => name.includes('sheetdown-tmp')),
    [],
    '保存失败也不该留临时文件，成功更不该',
  );

  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});

test('大小写：文件系统敏感度与平台默认一致；保存不改目录名大小写', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-case-e2e-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  // 事实 1：这个 runner 的卷是否大小写敏感。macOS 默认不敏感、Linux 敏感。
  // 如果哪天 CI 换了卷类型（比如给 Linux 挂了大小写不敏感的卷），这里会先红。
  await writeFile(path.join(root, 'probe.txt'), 'x', 'utf8');
  let caseInsensitive = false;
  try {
    await readFile(path.join(root, 'PROBE.TXT'), 'utf8');
    caseInsensitive = true;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  assert.equal(
    caseInsensitive,
    process.platform !== 'linux',
    `${process.platform} 上卷的大小写敏感度与平台默认不符（Linux 应敏感，Windows/macOS 不应）`,
  );

  // 事实 2：写入不规范化大小写。`Items` 不能变成 `items`，否则 macOS 上用户看不见变化，
  // Linux 上却是另一个目录（身份换了）。这里直接对 Storage 断言，不依赖窗口。
  const workbookDir = path.join(root, 'CaseBook');
  const storage = createFileSystemStorage();
  await writeWorkbook(storage, workbookDir, {
    sheets: [{ name: 'Items', rows: [row('id'), row(1)] }],
  });
  await storage.writeText(path.join(workbookDir, 'Items', 'data.tsv'), 'id\n9\n');

  assert.deepEqual((await readdir(workbookDir)).sort(), ['Items', 'index.sd']);
  assert.equal(await readFile(path.join(workbookDir, 'Items', 'data.tsv'), 'utf8'), 'id\n9\n');
});
