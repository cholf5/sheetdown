/**
 * 导入更新已有 workbook 的 e2e：**五条用例，全部直读磁盘**。
 *
 * 1. 预览列对 → 确认 → 数据更新、`meta.toml` 的未知键与显示名保留；
 * 2. 目标里有、xlsx 里没有的 sheet → 进 `.trash/`，原位置不在；
 * 3. 备份目录真的存在，内容是更新前的数据；
 * 4. 预览后把 xlsx 换掉（改字节）→ 确认时拒绝并说明，磁盘零变化；
 * 5. 目标标签脏着 → 三选一；取消时磁盘零变化。
 *
 * 这些用例走真实界面（选文件框 / 预览弹框 / 确认按钮），只在终点读磁盘：
 * 界面说"已更新"不等于 `.trash/` 真的动了，磁盘才是事实。
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { numberCell, textCell } from '@sheetdown/model';
import { createFileSystemStorage, writeWorkbook } from '@sheetdown/workbook';
import { _electron as electron } from 'playwright';
import { createXlsxFixture } from './fixture.mjs';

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

function meta(raw) {
  return {
    version: typeof raw.version === 'number' ? raw.version : null,
    name: typeof raw.name === 'string' ? raw.name : null,
    order: typeof raw.order === 'number' ? raw.order : null,
    freezeRows: typeof raw.freeze_rows === 'number' ? raw.freeze_rows : null,
    freezeCols: typeof raw.freeze_cols === 'number' ? raw.freeze_cols : null,
    raw,
  };
}

/** 已有 workbook：orders / people 两张表 + 一张 xlsx 里没有的 legacy，meta/index 带未知键。 */
async function createTargetBook(parent, options = {}) {
  const dir = path.join(parent, options.name ?? 'fixture-orders');
  await writeWorkbook(createFileSystemStorage(), dir, {
    index: { version: 2, exists: true, raw: { version: 2, team: 'ops' } },
    sheets: [
      {
        name: 'orders',
        rows: [
          [textCell('id'), textCell('total'), textCell('calc')],
          [numberCell('1'), numberCell('10'), numberCell('10')],
        ],
        meta: meta({
          version: 2,
          name: 'Orders',
          order: 1,
          owner: 'finance',
          freeze_rows: 1,
          freeze_cols: 0,
        }),
      },
      {
        name: 'people',
        rows: [[textCell('name')], [textCell('Old Ann')]],
        meta: meta({ version: 2, name: 'People', order: 2 }),
      },
      ...(options.keepLegacy === false
        ? []
        : [{ name: 'legacy', rows: [[textCell('old')]], meta: meta({ version: 2, order: 9 }) }]),
    ],
  });
  await createFileSystemStorage().writeText(
    path.join(dir, 'orders', 'style.css'),
    '.A1 { bold: true; }\n',
  );
  return dir;
}

/** 原生对话框没法脚本化：按 properties 区分"选 xlsx"、"导入父目录"与"打开 workbook"。 */
async function stubDialogs(app, { file, parent, workbookDir }) {
  await app.evaluate(
    ({ dialog }, { file: xlsxFile, parent: parentDir, workbook }) => {
      dialog.showOpenDialog = async (...args) => {
        const options = args.length > 1 ? args[1] : args[0];
        if (options.properties?.includes('createDirectory')) {
          // 导入的"目标父目录"：必须给父目录，不能给目标本身。
          return { canceled: false, filePaths: [parentDir] };
        }
        if (options.properties?.includes('openDirectory')) {
          // 打开 workbook：dirty 用例先打开目标；其他用例不会走到这里。
          return { canceled: false, filePaths: [workbook] };
        }
        return { canceled: false, filePaths: [xlsxFile] };
      };
    },
    { file, parent, workbook: workbookDir ?? parent },
  );
}

/** 导入 → 预览；返回预览弹框。 */
async function previewImport(page) {
  await page.getByTestId('import-xlsx').click();
  await page.getByTestId('import-prompt').waitFor({ timeout: 15_000 });
  await page.getByTestId('import-submit').click();
  await page.getByTestId('import-update-preview').waitFor({ timeout: 30_000 });
  return page.getByTestId('import-update-preview');
}

async function confirmImport(page) {
  await page.getByTestId('update-preview-submit').click();
  await page.getByTestId('import-update-preview').waitFor({ state: 'detached', timeout: 30_000 });
  await page.waitForFunction(
    () => document.querySelector('[data-testid="status"]')?.textContent?.includes('已更新'),
    null,
    { timeout: 30_000 },
  );
}

async function backupDirs(parent, name) {
  return (await readdir(parent)).filter((entry) => entry.startsWith(`${name}.bak-`));
}

async function typeInto(page, a1, text) {
  await page.getByTestId('grid').click({ position: { x: 40, y: 40 } });
  assert.equal(await page.evaluate((target) => window.sheetdownProbe.select(target), a1), true);
  await page.waitForFunction(() => document.activeElement?.tagName === 'DIV', null, {
    timeout: 10_000,
  });
  await page.keyboard.type(text);
  await page.keyboard.press('Enter');
}

test('导入更新：预览列对 → 确认 → 数据更新、meta 未知键与显示名保留', async (t) => {
  const xlsx = await createXlsxFixture();
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-import-update-e2e-'));
  t.after(async () => {
    await xlsx.cleanup();
    await rm(root, { recursive: true, force: true });
  });
  const target = await createTargetBook(root);

  const { app, page, pageErrors } = await launch(t);
  await stubDialogs(app, { file: xlsx.file, parent: root });

  await previewImport(page);
  const summary = await page.getByTestId('update-preview-summary').innerText();
  assert.match(summary, /删除 1/u, `legacy 应算删除：${summary}`);
  assert.match(summary, /更新 2/u, `orders/people 都应算更新：${summary}`);

  const lines = await page
    .locator('[data-testid="update-preview-sheets"] li')
    .evaluateAll((elements) => elements.map((element) => element.textContent ?? ''));
  const ordersLine = lines.find((line) => line.includes('orders'));
  const peopleLine = lines.find((line) => line.includes('people'));
  assert.match(ordersLine ?? '', /格变化/u, `每张表要有一句改格数字：${ordersLine}`);
  assert.match(peopleLine ?? '', /行/u, `每张表要有一句行数：${peopleLine}`);
  assert.match(
    await page.getByTestId('update-preview-totals').innerText(),
    /样式规则保留 1 条/u,
    '样式规则保留数要出现在预览里',
  );
  assert.match(
    await page.getByTestId('update-preview-meta').innerText(),
    /显示名 2 个/u,
    '显示名保留数要出现在预览里',
  );

  // 预览不写盘：此刻还是旧数据。
  assert.equal(
    await readFile(path.join(target, 'orders', 'data.tsv'), 'utf8'),
    'id\ttotal\tcalc\n1\t10\t10\n',
  );

  await confirmImport(page);
  assert.deepEqual(pageErrors, []);

  const data = await readFile(path.join(target, 'orders', 'data.tsv'), 'utf8');
  assert.match(data, /^id\t/u);
  assert.match(data, /\n1\t10\t10/u);
  assert.match(data, /\n2\t20\t20/u, `数据要更新成 xlsx 的内容：${data}`);
  assert.equal(existsSync(path.join(target, 'people', 'data.tsv')), true);

  const metaSource = await readFile(path.join(target, 'orders', 'meta.toml'), 'utf8');
  assert.match(metaSource, /name = "Orders"/u, '显示名要保留');
  assert.match(metaSource, /owner = "finance"/u, '未知键要保留');
  assert.match(metaSource, /freeze_rows = 1/u, '目标冻结要保留（xlsx 没带冻结）');
  assert.match(await readFile(path.join(target, 'index.sd'), 'utf8'), /team = "ops"/u);
  assert.equal(
    await readFile(path.join(target, 'orders', 'style.css'), 'utf8'),
    '.A1 { bold: true; }\n',
    '样式文件不能被动',
  );
  assert.equal(await page.getByTestId('tab-fixture-orders').count(), 1, '更新后应打开目标标签');
});

test('导入更新：xlsx 里没有的 sheet 进 .trash/，原位置不在', async (t) => {
  const xlsx = await createXlsxFixture();
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-import-update-trash-'));
  t.after(async () => {
    await xlsx.cleanup();
    await rm(root, { recursive: true, force: true });
  });
  const target = await createTargetBook(root);
  assert.equal(existsSync(path.join(target, 'legacy', 'data.tsv')), true);

  const { app, page } = await launch(t);
  await stubDialogs(app, { file: xlsx.file, parent: root });
  await previewImport(page);
  assert.match(
    await page.getByTestId('update-preview-stale').innerText(),
    /legacy/u,
    '预览要点名陈旧表',
  );
  await confirmImport(page);

  assert.equal(existsSync(path.join(target, 'legacy')), false, '原位置不该还在');
  const trash = (await readdir(path.join(target, '.trash'))).filter((name) =>
    name.startsWith('legacy-'),
  );
  assert.equal(trash.length, 1, `.trash/ 里应该有一份 legacy：${trash.join(' / ')}`);
  assert.equal(
    await readFile(path.join(target, '.trash', trash[0], 'data.tsv'), 'utf8'),
    'old\n',
    '移进 .trash/ 的内容要原样',
  );
});

test('导入更新：备份目录真的存在，内容是更新前的数据', async (t) => {
  const xlsx = await createXlsxFixture();
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-import-update-backup-'));
  t.after(async () => {
    await xlsx.cleanup();
    await rm(root, { recursive: true, force: true });
  });
  const target = await createTargetBook(root);

  const { app, page } = await launch(t);
  await stubDialogs(app, { file: xlsx.file, parent: root });
  await previewImport(page);
  await confirmImport(page);

  const backups = await backupDirs(root, 'fixture-orders');
  assert.equal(backups.length, 1, `应该有且只有一个备份目录：${backups.join(' / ')}`);
  const backup = path.join(root, backups[0]);
  assert.equal(
    await readFile(path.join(backup, 'orders', 'data.tsv'), 'utf8'),
    'id\ttotal\tcalc\n1\t10\t10\n',
    '备份里是更新前的数据',
  );
  assert.equal(existsSync(path.join(backup, 'legacy', 'data.tsv')), true, '备份包含陈旧表');
  assert.equal(
    await readFile(path.join(backup, 'orders', 'meta.toml'), 'utf8'),
    await readFile(path.join(target, 'orders', 'meta.toml'), 'utf8'),
    'meta 没变化时新旧应一致',
  );
});

test('导入更新：预览后换掉 xlsx → 确认拒绝并说明，磁盘零变化', async (t) => {
  const xlsx = await createXlsxFixture();
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-import-update-stale-src-'));
  t.after(async () => {
    await xlsx.cleanup();
    await rm(root, { recursive: true, force: true });
  });
  const target = await createTargetBook(root);

  const { app, page } = await launch(t);
  await stubDialogs(app, { file: xlsx.file, parent: root });
  await previewImport(page);

  await writeFile(xlsx.file, 'changed after preview');
  await page.getByTestId('update-preview-submit').click();
  const error = page.getByTestId('import-update-error');
  await error.waitFor({ timeout: 30_000 });
  const message = await error.innerText();
  assert.match(message, /xlsx 文件被换过/u, `错误要说清是预览后换了包：${message}`);
  assert.match(message, /一个字节都没写/u, `错误要说明没有写盘：${message}`);

  assert.equal(
    await readFile(path.join(target, 'orders', 'data.tsv'), 'utf8'),
    'id\ttotal\tcalc\n1\t10\t10\n',
    '指纹不一致时目标不能变',
  );
  assert.deepEqual(await backupDirs(root, 'fixture-orders'), [], '指纹不一致时不该做备份');
});

test('导入更新：目标标签脏着 → 三选一；取消时磁盘零变化', async (t) => {
  const xlsx = await createXlsxFixture();
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-import-update-dirty-'));
  t.after(async () => {
    await xlsx.cleanup();
    await rm(root, { recursive: true, force: true });
  });
  const target = await createTargetBook(root);

  const { app, page } = await launch(t);
  await stubDialogs(app, { file: xlsx.file, parent: root, workbookDir: target });

  // 先打开目标 workbook，改一格不保存。
  await page.getByTestId('welcome-open').click();
  await page.getByTestId('sheet-list').waitFor({ timeout: 15_000 });
  await page.getByTestId('sheet-orders').click();
  await page.waitForFunction(() => window.sheetdownProbe?.sheet() === 'orders', null, {
    timeout: 15_000,
  });
  await typeInto(page, 'A2', '999');
  await page.getByTestId('dirty-badge').waitFor({ timeout: 15_000 });

  await previewImport(page);
  await app.evaluate(({ dialog }) => {
    globalThis.__updatePrompt = null;
    dialog.showMessageBoxSync = (...args) => {
      globalThis.__updatePrompt = args.at(-1);
      return 0; // 取消
    };
  });
  await page.getByTestId('update-preview-submit').click();
  await page.waitForFunction(
    () => document.querySelector('[data-testid="status"]')?.textContent?.includes('更新已取消'),
    null,
    { timeout: 30_000 },
  );

  const prompt = await app.evaluate(() => globalThis.__updatePrompt);
  assert.equal(prompt.buttons.length, 3, `必须是三选一：${prompt.buttons.join(' / ')}`);
  assert.match(prompt.message, /未保存/u, `提示要说明有未保存改动：${prompt.message}`);
  assert.equal(prompt.buttons[1], '丢弃并继续');
  assert.equal(prompt.buttons[2], '保存并继续');

  assert.equal(
    await readFile(path.join(target, 'orders', 'data.tsv'), 'utf8'),
    'id\ttotal\tcalc\n1\t10\t10\n',
    '取消时磁盘零变化',
  );
  assert.deepEqual(await backupDirs(root, 'fixture-orders'), [], '取消时不该做备份');
});
