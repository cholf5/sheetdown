/**
 * 打包后的冒烟：**启动的是解包出来的 exe，不是仓库里的 Electron**。
 *
 * 这一条不是为了重复 `edit-save.test.mjs`，而是为了抓"开发能跑、打包后白屏"这一整类问题：
 * 资源用了 `process.cwd()`、渲染层用绝对路径、asar 里拿不到 preload、图标外的 exe 少了
 * 某个 dll 文件……这些在 `npm run dev` 下一条都看不见。
 *
 * 由 `scripts/e2e-packaged.mjs` 通过环境变量 `SHEETDOWN_PACKAGED_APP` 指过来；没这个变量
 * 就跳过（`npm run e2e` 不该因为没打包而红）。四件事：
 * 1. 真的是打包态的进程（`app.isPackaged`）、代码真的在 asar 里；
 * 2. 空状态能画出来（preload / 渲染层资源路径都对）；
 * 3. 打开现造的 fixture，能读到格子内容（IPC + 会话 + 网格都在）；
 * 4. 改一格 → Ctrl+S → 磁盘上只有那一行变了（写盘路径没被 asar 影响）。
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { _electron as electron } from 'playwright';
import { createFixtureWorkbook } from './fixture.mjs';

const executablePath = process.env.SHEETDOWN_PACKAGED_APP ?? '';

/** 物理行切分：`\n` 是行终符的分界，`\r` 留在行内（CRLF / LF 的差别不被吞掉）。 */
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

async function launch() {
  const app = await electron.launch({
    executablePath,
    // 故意把 cwd 放在一个跟仓库毫无关系的地方：打包后 `process.cwd()` 本来就可能是任何值。
    cwd: tmpdir(),
    ...(process.platform === 'linux' ? { args: ['--no-sandbox'] } : {}),
  });
  const page = await app.firstWindow();
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.getByTestId('welcome').waitFor({ timeout: 60_000 });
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

test('打包产物：打开 → 改一格 → 保存 → 磁盘只变一行', {
  skip: executablePath === '',
}, async (t) => {
  const fixture = await createFixtureWorkbook({ eol: '\r\n' });
  t.after(async () => {
    await fixture.cleanup();
  });

  const { app, page, pageErrors } = await launch();
  t.after(async () => {
    // 关窗守卫会问"确定丢吗"；一律选放弃，否则 close() 会被拦下。
    await app
      .evaluate(({ dialog }) => {
        dialog.showMessageBoxSync = () => 1;
      })
      .catch(() => undefined);
    await app.close();
  });

  // 1. 打包态：代码在 asar 里，而不是仓库目录
  const facts = await app.evaluate(({ app: electronApp }) => ({
    packaged: electronApp.isPackaged,
    appPath: electronApp.getAppPath(),
    resourcesPath: process.resourcesPath,
    name: electronApp.getName(),
  }));
  assert.equal(facts.packaged, true, '启动的必须是打包产物');
  assert.match(facts.appPath, /app\.asar$/u, '主进程应该从 app.asar 里加载');
  assert.equal(facts.name, 'Sheetdown');
  assert.ok(facts.resourcesPath.length > 0);

  // 2 + 3. 打开 fixture，读到已知格子
  await openFixture(app, page, fixture.dir);
  assert.equal(await page.evaluate(() => window.sheetdownProbe.cell('B2')), '史莱姆');
  const opened = await fixture.data();
  assert.ok(
    physicalLines(opened).every(
      (line) => line.length === 0 || (line.at(-2) === 0x0d && line.at(-1) === 0x0a),
    ),
    'fixture 应该是 CRLF 行尾',
  );

  // 4. 改一格并保存
  await typeInto(page, 'A2', 'goblin-pkg');
  await page.getByTestId('dirty-badge').waitFor({ timeout: 30_000 });
  await page.keyboard.press('Control+s');
  await page.waitForFunction(
    () => document.querySelector('[data-testid="status"]')?.textContent?.includes('已保存'),
    null,
    { timeout: 30_000 },
  );

  const saved = await fixture.data();
  const before = physicalLines(opened);
  const after = physicalLines(saved);
  assert.equal(after.length, before.length, '行数不能变');
  assert.deepEqual(after[0], before[0], '表头行必须逐字节不变');
  assert.notDeepEqual(after[1], before[1], '改过的那一行要变');
  for (let index = 2; index < before.length; index += 1) {
    assert.deepEqual(after[index], before[index], `第 ${index + 1} 行必须逐字节不变`);
  }
  assert.ok(
    (await readFile(path.join(fixture.dir, 'items', 'data.tsv'))).equals(saved),
    '磁盘上读回来的应该就是刚断言的那份字节',
  );

  assert.deepEqual(pageErrors, [], '渲染层不应该有未捕获异常');
});
