/**
 * 网格右键菜单 e2e：菜单项、启用态、选区语义、只发已有命令，以及粘贴的公式闸门。
 *
 * 九条用例（全部直读磁盘）：
 * 1. 单元格右键：菜单项齐全（含剪切 / 复制 / 粘贴与快捷键提示）、整行 / 整列不适用的项置灰、
 *    菜单不抢焦点、Esc 关闭并还焦点；
 * 2. 点在多选**内**：选区保持；点在外面：选区移到那一格（Excel 行为）；
 * 3. 右键「清除内容」：一笔事务、保存后 `data.tsv` 字节对；
 * 4. 右键「在上方插入行」→「删除行」：保存后字节对（中间空行能表达，删掉后逐字节回到原样）；
 * 5. 右键「升序」：与工具栏排序的确认框和最终字节完全一致（含范围外公式引用）；
 * 6. 粘贴非法公式（`=A2*`、`=`）：零事务、磁盘不变、状态栏有提示；
 * 7. 粘贴合语法公式：正常落地，保存后 `formula.tsv` 与值都对；
 * 8. 粘贴普通文本块：一笔事务，保存后字节对；
 * 9. 重算回写不被闸门拦：现有公式 e2e 全量覆盖（本文件只贴公式，不重启不重建）。
 *
 * 系统剪贴板在本机 / CI 的文件会话里不可靠（PowerShell `Get-Clipboard` 都抛 ExternalException），
 * 所以粘贴用例用**内存剪贴板替身**：覆盖 `navigator.clipboard.read/write`，引擎自己的剪贴板
 * 管线照常走 `sheet.mutation.set-range-values`。真实系统剪贴板未在本机验证；闸门挂在 mutation
 * 上，因此两条入口共用同一个判据。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright';
import { createContextMenuFixtureWorkbook } from './fixture.mjs';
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
  await page.getByTestId('sheet-calc').waitFor({ timeout: 15_000 });
  await page.getByTestId('sheet-calc').click();
  await page.waitForFunction(() => window.sheetdownProbe?.sheet() === 'calc', null, {
    timeout: 20_000,
  });
  await page.waitForFunction(() => window.sheetdownProbe?.recalc()?.pending === false, null, {
    timeout: 20_000,
  });
  // 焦点落到网格：右键菜单的引擎命令要求 sheet 处于聚焦状态。
  await page.getByTestId('grid').click({ position: { x: 120, y: 80 } });
  await page.waitForFunction(() => document.activeElement?.tagName === 'DIV', null, {
    timeout: 10_000,
  });
}

const probe = (page, method, ...args) =>
  page.evaluate(({ method: target, args: values }) => window.sheetdownProbe[target](...values), {
    method,
    args,
  });

async function snapshotOf(page) {
  return page.evaluate(() => window.sheetdown.getSnapshot(window.sheetdownActiveTabId));
}

async function waitForSnapshot(page, check, timeout = 20_000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const snapshot = await snapshotOf(page);
    if (check(snapshot)) return snapshot;
    await page.waitForTimeout(100);
  }
  throw new Error('等快照超时');
}

async function settle(page) {
  await page.waitForFunction(() => window.sheetdownProbe?.recalc()?.pending === false, null, {
    timeout: 20_000,
  });
  await page.waitForTimeout(200);
}

async function save(page) {
  const before = await snapshotOf(page);
  if ((before?.dirty?.length ?? 0) === 0) {
    await pressShortcut(page, 's');
    await page.waitForTimeout(200);
    return;
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await pressShortcut(page, 's');
    try {
      await waitForSnapshot(
        page,
        (snapshot) => Array.isArray(snapshot?.dirty) && snapshot.dirty.length === 0,
        attempt === 0 ? 8_000 : 20_000,
      );
      await page.waitForFunction(
        () => document.querySelector('[data-testid="status"]')?.textContent?.includes('已保存'),
        null,
        { timeout: 8_000 },
      );
      return;
    } catch (error) {
      if (attempt === 1) throw error;
    }
  }
}

/** 在某个格子内部右键打开网格菜单（坐标由探针算，不依赖固定布局）。 */
async function rightClickCell(page, a1) {
  const corner = await probe(page, 'cellCorner', a1);
  assert.ok(corner !== null, `应该能算出 ${a1} 的角坐标`);
  await page.mouse.click(corner.x - 24, corner.y - 10, { button: 'right' });
  await page.getByTestId('grid-context-menu').waitFor({ timeout: 10_000 });
}

async function closeMenu(page) {
  await page.keyboard.press('Escape');
  await page.getByTestId('grid-context-menu').waitFor({ state: 'detached', timeout: 10_000 });
}

async function clickMenuItem(page, id) {
  await page.getByTestId(`menu-${id}`).click();
  await page.getByTestId('grid-context-menu').waitFor({ state: 'detached', timeout: 10_000 });
}

const enabledOf = (page, id) =>
  page
    .getByTestId(`menu-${id}`)
    .isDisabled()
    .then((d) => !d);

/**
 * 内存剪贴板替身：只覆盖渲染层的 `navigator.clipboard`，引擎的剪贴板管线原样走。
 *
 * 读出来的 item 只需满足引擎用到的形状（`types` + `getType()` 返回 Blob）；不碰系统剪贴板。
 */
async function installMemoryClipboard(page) {
  await page.evaluate(() => {
    let text = '';
    const clipboard = {
      read: async () =>
        text === ''
          ? []
          : [
              {
                types: ['text/plain'],
                getType: async (type) => new Blob([text], { type }),
              },
            ],
      readText: async () => text,
      write: async () => undefined,
      writeText: async (value) => {
        text = String(value);
      },
    };
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: clipboard });
    window.__setMemoryClipboard = (value) => {
      text = value;
    };
  });
}

async function setClipboard(page, text) {
  await page.evaluate((value) => window.__setMemoryClipboard(value), text);
}

/** 一次粘贴：选中目标格、右键、点菜单项，等菜单关掉。 */
async function pasteAt(page, a1) {
  assert.equal(await probe(page, 'select', a1), true);
  await page.waitForTimeout(200);
  await rightClickCell(page, a1);
  await clickMenuItem(page, 'edit.paste');
}

const statusText = (page) =>
  page.evaluate(() => document.querySelector('[data-testid="status"]')?.textContent ?? '');

const cellText = (page, a1) => page.evaluate((cell) => window.sheetdownProbe.cell(cell), a1);

test('单元格右键：菜单项齐全、禁用态对；菜单不抢焦点，Esc 关闭并把焦点还给网格', async (t) => {
  const fixture = await createContextMenuFixtureWorkbook();
  t.after(async () => fixture.cleanup());
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);

  assert.equal(await probe(page, 'select', 'A2'), true);
  await page.waitForTimeout(200);
  await rightClickCell(page, 'A2');

  // 菜单项齐全（按分段顺序全部在）。
  for (const id of [
    'edit.clear',
    'sheet.insert-rows-above',
    'sheet.insert-rows-below',
    'sheet.delete-rows',
    'sheet.insert-columns-left',
    'sheet.insert-columns-right',
    'sheet.delete-columns',
    'data.sort-ascending',
    'data.sort-descending',
    'view.filter',
    'view.hide-rows',
    'view.show-rows',
    'view.hide-columns',
    'view.show-columns',
    'view.freeze-panes',
    'view.unfreeze-panes',
    'sheet.append-rows',
    'sheet.append-columns',
    'sheet.create',
    'sheet.rename',
    'sheet.delete',
  ]) {
    assert.equal(await page.getByTestId(`menu-${id}`).count(), 1, `菜单里应该有 ${id}`);
  }

  // 剪贴板三项在菜单里，带快捷键提示；实现是引擎自己的命令（见 shared/commands.ts）。
  for (const [id, key] of [
    ['edit.cut', 'Ctrl+X'],
    ['edit.copy', 'Ctrl+C'],
    ['edit.paste', 'Ctrl+V'],
  ]) {
    assert.equal(await page.getByTestId(`menu-${id}`).count(), 1, `菜单里应该有 ${id}`);
    assert.match(
      await page.getByTestId(`menu-${id}`).innerText(),
      new RegExp(key.replace('+', '\\+')),
      `${id} 应该显示快捷键提示 ${key}`,
    );
  }

  // 单元格选区：行 / 列插删、排序、清除、剪贴板都可用；隐藏要整行 / 整列，取消冻结要已有冻结值。
  for (const id of ['edit.cut', 'edit.copy', 'edit.paste', 'edit.clear']) {
    assert.equal(await enabledOf(page, id), true, `${id} 在有选区时应可用`);
  }
  assert.equal(await enabledOf(page, 'sheet.insert-rows-above'), true);
  assert.equal(await enabledOf(page, 'sheet.insert-columns-left'), true);
  assert.equal(await enabledOf(page, 'data.sort-ascending'), true);
  assert.equal(await enabledOf(page, 'view.filter'), true);
  assert.equal(await enabledOf(page, 'view.hide-rows'), false);
  assert.equal(await enabledOf(page, 'view.hide-columns'), false);
  assert.equal(await enabledOf(page, 'view.unfreeze-panes'), false);

  // 菜单不抢焦点：活动元素仍是网格里的可编辑容器，不在菜单里。
  const focusInfo = await page.evaluate(() => {
    const active = document.activeElement;
    const menu = document.querySelector('[data-testid="grid-context-menu"]');
    return {
      tag: active?.tagName ?? null,
      inMenu: menu !== null && active instanceof Node ? menu.contains(active) : false,
    };
  });
  assert.equal(focusInfo.tag, 'DIV', '焦点应留在网格的编辑器容器上');
  assert.equal(focusInfo.inMenu, false, '菜单不能把焦点拿走');

  await closeMenu(page);
  const afterEsc = await page.evaluate(() => ({
    tag: document.activeElement?.tagName ?? null,
    menu: document.querySelector('[data-testid="grid-context-menu"]'),
  }));
  assert.equal(afterEsc.menu, null, 'Esc 应该关闭菜单');
  assert.equal(afterEsc.tag, 'DIV', 'Esc 关闭之后焦点还在网格上');

  // 整列选区：行插删 / 隐藏行置灰；列插删 / 排序 / 隐藏列可用。
  assert.equal(await probe(page, 'selectColumns', 1, 1), true);
  await page.waitForTimeout(200);
  await rightClickCell(page, 'B2');
  const selection = await probe(page, 'selection');
  assert.equal(selection?.kind, 'columns', '右键在整列选区内部应保留整列选区');
  assert.equal(await enabledOf(page, 'sheet.insert-rows-above'), false);
  assert.equal(await enabledOf(page, 'sheet.delete-rows'), false);
  assert.equal(await enabledOf(page, 'sheet.insert-columns-left'), true);
  assert.equal(await enabledOf(page, 'sheet.delete-columns'), true);
  assert.equal(await enabledOf(page, 'data.sort-ascending'), true);
  assert.equal(await enabledOf(page, 'view.hide-columns'), true);
  assert.equal(await enabledOf(page, 'view.hide-rows'), false);
  await closeMenu(page);

  assert.deepEqual(pageErrors, []);
});

test('多选之后右键：点在选区内选区不动，点在外面选区移到那一格', async (t) => {
  const fixture = await createContextMenuFixtureWorkbook();
  t.after(async () => fixture.cleanup());
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);

  assert.equal(await probe(page, 'selectRange', 'A2:B3'), true);
  await page.waitForTimeout(300);
  assert.equal((await probe(page, 'selection'))?.a1, 'A2:B3');

  await rightClickCell(page, 'B3');
  assert.equal(
    (await probe(page, 'selection'))?.a1,
    'A2:B3',
    '右键点在选区内部时，选区必须保持（否则多选之后没法继续操作）',
  );
  await closeMenu(page);

  await rightClickCell(page, 'C4');
  const moved = await probe(page, 'selection');
  assert.equal(moved?.a1, 'C4', '右键点在选区外时，选区移到那一格');
  assert.equal(moved?.kind, 'cells');
  await closeMenu(page);

  assert.deepEqual(pageErrors, []);
});

test('右键「清除内容」：一笔事务；保存后 data.tsv 字节对', async (t) => {
  const fixture = await createContextMenuFixtureWorkbook();
  t.after(async () => fixture.cleanup());
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);

  const before = await probe(page, 'transactions');
  assert.equal(await probe(page, 'selectRange', 'A2:B3'), true);
  await page.waitForTimeout(200);
  await rightClickCell(page, 'B3');
  await clickMenuItem(page, 'edit.clear');
  await settle(page);

  assert.equal(await probe(page, 'transactions'), before + 1, '清除内容应该只发一笔事务');
  await save(page);
  assert.equal(
    await fixture.data(),
    'id\tname\tval\n\t\t10\n\t\t30\n2\tbeta\t20\n',
    '清除 A2:B3 之后只有这两行的 A/B 变空，行与 C 列保持原样',
  );
  assert.deepEqual(pageErrors, []);
});

test('右键插行 / 删行：保存后字节对；删掉插入的空行后逐字节回到原样', async (t) => {
  const fixture = await createContextMenuFixtureWorkbook();
  t.after(async () => fixture.cleanup());
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);
  const original = await fixture.data();

  assert.equal(await probe(page, 'select', 'A3'), true);
  await page.waitForTimeout(200);
  await rightClickCell(page, 'A3');
  await clickMenuItem(page, 'sheet.insert-rows-above');
  await page.waitForFunction(
    () => document.querySelector('[data-testid="status"]')?.textContent?.includes('已插入 1 行'),
    null,
    { timeout: 15_000 },
  );
  await settle(page);
  await save(page);
  assert.equal(
    await fixture.data(),
    'id\tname\tval\n1\talpha\t10\n\n3\tgamma\t30\n2\tbeta\t20\n',
    '在 A3 上方插入一行 → 一条物理空行（能被 data.tsv 表达）',
  );

  // 删除刚才插入的空行（现在它是 A3）。
  assert.equal(await probe(page, 'select', 'A3'), true);
  await page.waitForTimeout(200);
  await rightClickCell(page, 'A3');
  await clickMenuItem(page, 'sheet.delete-rows');
  await page.waitForFunction(
    () => document.querySelector('[data-testid="status"]')?.textContent?.includes('已删除 1 行'),
    null,
    { timeout: 15_000 },
  );
  await settle(page);
  await save(page);
  assert.equal(await fixture.data(), original, '删掉插入的空行后字节应回到原样');
  assert.deepEqual(pageErrors, []);
});

test('右键升序：确认框与工具栏同一套；最终字节与工具栏排序完全一致', async (t) => {
  // 先跑一遍工具栏，作为"原版行为"的基准。
  const viaToolbar = await createContextMenuFixtureWorkbook();
  t.after(async () => viaToolbar.cleanup());
  {
    const { app, page, pageErrors } = await launch(t);
    await openFixture(app, page, viaToolbar.dir);
    await probe(page, 'select', 'A2');
    await page.getByTestId('sort-ascending').click();
    await page.getByTestId('sort-confirm').waitFor({ timeout: 15_000 });
    await page.getByTestId('sort-confirm-proceed').click();
    await page.getByTestId('sort-confirm').waitFor({ state: 'detached', timeout: 10_000 });
    await waitForSnapshot(page, (snapshot) => {
      const sheet = snapshot?.sheets.find((candidate) => candidate.dir === 'calc');
      const ids = (sheet?.data ?? []).slice(1).map((line) => line[0]?.literal);
      return ids.join(',') === '1,2,3';
    });
    await settle(page);
    await save(page);
    assert.deepEqual(pageErrors, []);
    await app.close();
  }

  // 再跑一遍右键菜单：确认框要说同样的数量，最终字节逐字节一致。
  const viaMenu = await createContextMenuFixtureWorkbook();
  t.after(async () => viaMenu.cleanup());
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, viaMenu.dir);
  assert.equal(await probe(page, 'select', 'A2'), true);
  await page.waitForTimeout(200);
  await rightClickCell(page, 'A2');
  await clickMenuItem(page, 'data.sort-ascending');
  await page.getByTestId('sort-confirm').waitFor({ timeout: 15_000 });
  assert.match(await page.getByTestId('sort-confirm-summary').innerText(), /1 个公式/u);
  assert.match(await page.getByTestId('sort-confirm-examples').innerText(), /other!A2/u);
  await page.getByTestId('sort-confirm-proceed').click();
  await page.getByTestId('sort-confirm').waitFor({ state: 'detached', timeout: 10_000 });
  await waitForSnapshot(page, (snapshot) => {
    const sheet = snapshot?.sheets.find((candidate) => candidate.dir === 'calc');
    const ids = (sheet?.data ?? []).slice(1).map((line) => line[0]?.literal);
    return ids.join(',') === '1,2,3';
  });
  await settle(page);
  await save(page);

  assert.equal(
    await viaMenu.data(),
    'id\tname\tval\n1\talpha\t10\n2\tbeta\t20\n3\tgamma\t30\n',
    '右键升序只排数据行、表头不动',
  );
  assert.equal(await viaMenu.data(), await viaToolbar.data(), '右键与工具栏排序字节一致');
  assert.equal(await viaMenu.formula(), await viaToolbar.formula(), '范围外公式条目的字节也一致');
  assert.deepEqual(pageErrors, []);
});

test('粘贴非法公式：零事务、磁盘不变、状态栏有提示', async (t) => {
  const fixture = await createContextMenuFixtureWorkbook();
  t.after(async () => fixture.cleanup());
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);
  await installMemoryClipboard(page);

  const before = await probe(page, 'transactions');
  const original = await fixture.data();

  // `=A2*`：语法不成立；`=`：`=` 后面没有内容。两种都必须被同一道闸门整笔取消。
  for (const [bad, notice] of [
    ['=A2*', '算不了'],
    ['=', '没有内容'],
  ]) {
    await setClipboard(page, bad);
    await pasteAt(page, 'D2');
    await page.waitForFunction(
      (text) =>
        document.querySelector('[data-testid="status"]')?.textContent?.includes(text) ?? false,
      notice,
      { timeout: 15_000 },
    );
    await page.waitForTimeout(300);
    assert.equal(await probe(page, 'transactions'), before, `贴 ${bad} 不该产生任何事务`);
    assert.equal(await cellText(page, 'D2'), null, `贴 ${bad} 不该改值`);
    assert.equal(
      await page.evaluate(() => window.sheetdownProbe.formula('D2')),
      '',
      `贴 ${bad} 不该写公式源`,
    );
  }

  // 磁盘不变：连保存都只是空动作（没有 dirty）。
  await save(page);
  assert.equal(await fixture.data(), original, 'data.tsv 应该逐字节不变');
  assert.equal(await fixture.formula('calc'), null, '不该生成 formula.tsv');
  assert.deepEqual(pageErrors, []);
});

test('粘贴合语法公式：正常落地，保存后 formula.tsv 与值都对', async (t) => {
  const fixture = await createContextMenuFixtureWorkbook();
  t.after(async () => fixture.cleanup());
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);
  await installMemoryClipboard(page);

  const before = await probe(page, 'transactions');
  await setClipboard(page, '=A2*2');
  await pasteAt(page, 'D2');
  // 公式落地 → 引擎算出 1*2 = 2；这一步同时证明引擎回写没有被闸门拦住。
  await page.waitForFunction(() => window.sheetdownProbe.cell('D2') === 2, null, {
    timeout: 30_000,
  });
  await settle(page);
  assert.ok((await probe(page, 'transactions')) > before, '合法公式应该交事务');
  await save(page);

  assert.equal(
    await fixture.data(),
    'id\tname\tval\n1\talpha\t10\t2\n3\tgamma\t30\n2\tbeta\t20\n',
    'D2 落成算出来的值，原有三行原样',
  );
  assert.equal(await fixture.formula('calc'), 'D2\t=A2*2\n', 'formula.tsv 记下源');
  assert.deepEqual(pageErrors, []);
});

test('粘贴普通文本块：一笔事务，保存后字节对', async (t) => {
  const fixture = await createContextMenuFixtureWorkbook();
  t.after(async () => fixture.cleanup());
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);
  await installMemoryClipboard(page);

  const before = await probe(page, 'transactions');
  await setClipboard(page, 'x\ty\nz\tw');
  await pasteAt(page, 'A2');
  await page.waitForFunction(
    () =>
      window.sheetdownProbe.cell('A2') === 'x' &&
      window.sheetdownProbe.cell('B2') === 'y' &&
      window.sheetdownProbe.cell('A3') === 'z' &&
      window.sheetdownProbe.cell('B3') === 'w',
    null,
    { timeout: 20_000 },
  );
  await settle(page);
  assert.equal(await probe(page, 'transactions'), before + 1, '一块 2×2 文本只发一笔事务');
  await save(page);

  assert.equal(
    await fixture.data(),
    'id\tname\tval\nx\ty\t10\nz\tw\t30\n2\tbeta\t20\n',
    '只覆盖 A2:B3，C 列与其余行不动',
  );
  assert.equal(await fixture.formula('calc'), null, '普通文本不产生公式条目');
  assert.deepEqual(pageErrors, []);
});
