/**
 * 冻结窗格 e2e：入口走原生「视图」菜单 / 网格右键菜单，写盘走 `meta.set` 事务，直读磁盘 `meta.toml`。
 *
 * 1. 选中 B3 → 视图菜单「冻结窗格」→ `meta.toml` 写出 2 / 1；未保存前磁盘不动；重开应用仍冻结；
 * 2. 冻结 → 保存 → Ctrl+Z → 再保存：`meta.toml` 字节与冻结前完全相同（删键，不写 0）；
 * 3. 冻结后在上方插入两行 → `freeze_rows` 跟着重映射成 4（与行列重映射的接缝）；
 * 4. A1 时命令禁用（原生菜单与右键菜单都是）；切换 sheet 各自读自己的 meta；
 * 5. 引擎原生冻结命令被接管：同样折成 `meta.set`，不绕过写路径。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkWorkbook, createFileSystemStorage } from '@sheetdown/workbook';
import { _electron as electron } from 'playwright';
import { createFreezeFixtureWorkbook } from './fixture.mjs';
import { pressShortcut } from './shortcuts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(here, '..');
const require = createRequire(import.meta.url);

async function closeApp(app) {
  await app
    .evaluate(({ dialog }) => {
      dialog.showMessageBoxSync = () => 1;
    })
    .catch(() => undefined);
  await app.close().catch(() => undefined);
}

async function launch(t) {
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [desktopDir, ...(process.platform === 'linux' ? ['--no-sandbox'] : [])],
    cwd: desktopDir,
  });
  t.after(async () => {
    await closeApp(app);
  });
  const page = await app.firstWindow();
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.getByTestId('welcome').waitFor({ timeout: 30_000 });
  return { app, page, pageErrors };
}

async function openFixture(app, page, dir, sheet = 'grid') {
  await app.evaluate(({ dialog }, target) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
  }, dir);
  await page.getByTestId('welcome-open').click();
  await page.getByTestId(`sheet-${sheet}`).waitFor({ timeout: 30_000 });
  await page.getByTestId(`sheet-${sheet}`).click();
  await page.waitForFunction((target) => window.sheetdownProbe?.sheet() === target, sheet, {
    timeout: 30_000,
  });
  await page.waitForFunction(() => window.sheetdownProbe?.recalc()?.pending === false, null, {
    timeout: 30_000,
  });
  await page.waitForFunction(() => window.sheetdownProbe?.selection() !== null, null, {
    timeout: 30_000,
  });
}

const probe = (page, method, ...args) =>
  page.evaluate(({ method: target, args: values }) => window.sheetdownProbe[target](...values), {
    method,
    args,
  });

async function waitForSnapshot(page, check, timeout = 20_000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const snapshot = await page.evaluate(() =>
      window.sheetdown.getSnapshot(window.sheetdownActiveTabId),
    );
    if (check(snapshot)) return snapshot;
    await page.waitForTimeout(100);
  }
  throw new Error('等快照超时');
}

async function save(page) {
  const before = await page.evaluate(() =>
    window.sheetdown.getSnapshot(window.sheetdownActiveTabId),
  );
  assert.ok((before?.dirty?.length ?? 0) > 0, '保存前应该是脏的');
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

async function waitMenuEnabled(app, id, expected, timeout = 15_000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const enabled = await app.evaluate(
      ({ Menu }, target) => Menu.getApplicationMenu()?.getMenuItemById(target)?.enabled ?? null,
      id,
    );
    if (enabled === expected) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`菜单项 ${id} 没有在超时内变为 ${expected}`);
}

async function clickMenu(app, id) {
  await app.evaluate(({ Menu, BrowserWindow }, target) => {
    const item = Menu.getApplicationMenu()?.getMenuItemById(target);
    if (item === null || item === undefined) throw new Error(`菜单里没有 ${target}`);
    item.click(item, BrowserWindow.getAllWindows()[0], {});
  }, id);
}

async function menuInfo(app) {
  return app.evaluate(({ Menu }) => {
    const menu = Menu.getApplicationMenu();
    let viewLabel = null;
    for (const top of menu?.items ?? []) {
      if (top.submenu?.getMenuItemById('view.freeze-panes') != null) viewLabel = top.label;
    }
    const freeze = menu?.getMenuItemById('view.freeze-panes');
    const unfreeze = menu?.getMenuItemById('view.unfreeze-panes');
    return {
      viewLabel,
      freezeLabel: freeze?.label ?? null,
      unfreezeLabel: unfreeze?.label ?? null,
      freezeEnabled: freeze?.enabled ?? null,
      unfreezeEnabled: unfreeze?.enabled ?? null,
    };
  });
}

/** 从 `meta.toml` 文本里读两个冻结键的值（没写 = null）。 */
function metaCounts(text) {
  const value = (key) => {
    const match = new RegExp(`^${key}\\s*=\\s*(\\d+)\\s*$`, 'mu').exec(text);
    return match === null ? null : Number(match[1]);
  };
  return { rows: value('freeze_rows'), cols: value('freeze_cols') };
}

const sheetOf = (snapshot, dir) => snapshot?.sheets.find((sheet) => sheet.dir === dir);

async function selectCell(page, a1, row, col) {
  assert.equal(await probe(page, 'select', a1), true, `应该能选中 ${a1}`);
  await page.waitForFunction(
    ({ r, c }) => {
      const selection = window.sheetdownProbe?.selection();
      return selection?.row === r && selection?.col === c;
    },
    { r: row, c: col },
    { timeout: 10_000 },
  );
}

async function waitFreeze(page, rows, columns) {
  await page.waitForFunction(
    ({ r, c }) => {
      const freeze = window.sheetdownProbe?.freeze();
      return freeze?.rows === r && freeze?.columns === c;
    },
    { r: rows, c: columns },
    { timeout: 20_000 },
  );
}

/** 在某个格子内部右键打开网格菜单（坐标由探针算，不依赖固定布局）。 */
async function rightClickCell(page, a1) {
  const corner = await probe(page, 'cellCorner', a1);
  assert.ok(corner !== null, `应该能算出 ${a1} 的角坐标`);
  await page.mouse.click(corner.x - 24, corner.y - 10, { button: 'right' });
  await page.getByTestId('grid-context-menu').waitFor({ timeout: 10_000 });
}

test('B3 冻结：视图菜单 → meta.toml 写 2 / 1，保存前磁盘不动，重开应用仍冻结', async (t) => {
  const fixture = await createFreezeFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const first = await launch(t);
  const { app, page, pageErrors } = first;
  await openFixture(app, page, fixture.dir);

  await selectCell(page, 'B3', 2, 1);
  await waitMenuEnabled(app, 'view.freeze-panes', true);
  const info = await menuInfo(app);
  assert.equal(info.viewLabel, '视图');
  assert.equal(info.freezeLabel, '冻结窗格');
  assert.equal(info.unfreezeLabel, '取消冻结');
  assert.equal(info.unfreezeEnabled, false, '还没冻结时「取消冻结」应当不可用');

  await clickMenu(app, 'view.freeze-panes');
  await waitForSnapshot(page, (snapshot) => {
    const sheet = sheetOf(snapshot, 'grid');
    return sheet?.meta?.freezeRows === 2 && sheet?.meta?.freezeCols === 1;
  });
  await waitFreeze(page, 2, 1);
  // 事务只进 dirty，Ctrl+S 之前磁盘字节不动。
  assert.equal(await fixture.gridMetaText(), 'version = 2\n');
  assert.ok(
    (await page.evaluate(() => window.sheetdown.getSnapshot(window.sheetdownActiveTabId))).dirty
      .length > 0,
  );

  await save(page);
  const text = await fixture.gridMetaText();
  assert.deepEqual(metaCounts(text), { rows: 2, cols: 1 });
  assert.ok(!/freeze_(?:rows|cols)\s*=\s*0/u.test(text), '不能把冻结值写成 0');
  const report = await checkWorkbook(createFileSystemStorage(), fixture.dir);
  assert.equal(report.summary.errors, 0, JSON.stringify(report.issues));

  // 真正关掉应用重开：冻结从磁盘 meta.toml 回来，并落到引擎上。
  await closeApp(app);
  const second = await launch(t);
  await openFixture(second.app, second.page, fixture.dir);
  await waitFreeze(second.page, 2, 1);
  assert.deepEqual(second.pageErrors, []);
  assert.deepEqual(pageErrors, []);
});

test('冻结 → 保存 → Ctrl+Z → 再保存：meta.toml 字节与冻结前完全相同', async (t) => {
  const fixture = await createFreezeFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);
  const before = await fixture.gridMetaBytes();

  await selectCell(page, 'B3', 2, 1);
  await waitMenuEnabled(app, 'view.freeze-panes', true);
  await clickMenu(app, 'view.freeze-panes');
  await waitForSnapshot(page, (snapshot) => {
    const sheet = sheetOf(snapshot, 'grid');
    return sheet?.meta?.freezeRows === 2 && sheet?.meta?.freezeCols === 1;
  });
  await save(page);
  const frozenText = await fixture.gridMetaText();
  assert.deepEqual(metaCounts(frozenText), { rows: 2, cols: 1 });
  assert.notDeepEqual(await fixture.gridMetaBytes(), before, '冻结后磁盘应当变了');

  await page.getByTestId('grid').click({ position: { x: 40, y: 40 } });
  await pressShortcut(page, 'z');
  await waitForSnapshot(page, (snapshot) => {
    const sheet = sheetOf(snapshot, 'grid');
    return sheet?.meta?.freezeRows === null && sheet?.meta?.freezeCols === null;
  });
  await waitFreeze(page, 0, 0);
  // 撤销恢复的是快照：冻结前没有这两个键——保存必须删键，而不是写 0。
  await save(page);
  assert.deepEqual(await fixture.gridMetaBytes(), before, 'meta.toml 字节必须与冻结前完全相同');
  assert.equal(await fixture.gridMetaText(), 'version = 2\n');
  assert.equal(await probe(page, 'engineUndoDepth'), 0);
  assert.deepEqual(pageErrors, []);
});

test('冻结后在上方插入两行：freeze_rows 跟着重映射成 4，落盘也是 4 / 1', async (t) => {
  const fixture = await createFreezeFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);

  await selectCell(page, 'B3', 2, 1);
  await waitMenuEnabled(app, 'view.freeze-panes', true);
  await clickMenu(app, 'view.freeze-panes');
  await waitForSnapshot(page, (snapshot) => {
    const sheet = sheetOf(snapshot, 'grid');
    return sheet?.meta?.freezeRows === 2 && sheet?.meta?.freezeCols === 1;
  });

  // 行插入走引擎命令入口（beforeCommandExecuted 接管成 rows.insert 事务），Document 负责重映射。
  assert.equal(await probe(page, 'insertRows', 0, 2), true);
  await waitForSnapshot(page, (snapshot) => {
    const sheet = sheetOf(snapshot, 'grid');
    return sheet?.meta?.freezeRows === 4 && sheet?.meta?.freezeCols === 1;
  });
  await waitFreeze(page, 4, 1);

  await save(page);
  const text = await fixture.gridMetaText();
  assert.deepEqual(metaCounts(text), { rows: 4, cols: 1 });
  const report = await checkWorkbook(createFileSystemStorage(), fixture.dir);
  assert.equal(report.summary.errors, 0, JSON.stringify(report.issues));
  assert.deepEqual(pageErrors, []);
});

test('A1 时禁用；右键菜单可用；切换 sheet 各用各的 meta.toml，互不串值', async (t) => {
  const fixture = await createFreezeFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);

  // 刚打开时选区在 A1：上方没有行、左侧没有列 → 原生菜单与右键菜单都不可用。
  const initial = await probe(page, 'selection');
  assert.equal(initial?.row, 0);
  assert.equal(initial?.col, 0);
  await waitMenuEnabled(app, 'view.freeze-panes', false);
  await rightClickCell(page, 'A1');
  assert.equal(
    await page.getByTestId('menu-view.freeze-panes').isDisabled(),
    true,
    'A1 时右键菜单的「冻结窗格」也不该可用',
  );
  await page.keyboard.press('Escape');
  await page.getByTestId('grid-context-menu').waitFor({ state: 'detached', timeout: 10_000 });

  // 选中 B3 后右键冻结。
  await selectCell(page, 'B3', 2, 1);
  await waitMenuEnabled(app, 'view.freeze-panes', true);
  await rightClickCell(page, 'B3');
  assert.equal(await page.getByTestId('menu-view.freeze-panes').isDisabled(), false);
  assert.equal(await page.getByTestId('menu-view.unfreeze-panes').isDisabled(), true);
  await page.getByTestId('menu-view.freeze-panes').click();
  await page.getByTestId('grid-context-menu').waitFor({ state: 'detached', timeout: 10_000 });
  await waitForSnapshot(page, (snapshot) => {
    const sheet = sheetOf(snapshot, 'grid');
    return sheet?.meta?.freezeRows === 2 && sheet?.meta?.freezeCols === 1;
  });
  await waitFreeze(page, 2, 1);

  // 切到 other：它自己没有冻结 → 引擎冻结归零，不是拿上一张表的 2 / 1。
  await page.getByTestId('sheet-other').click();
  await page.waitForFunction(() => window.sheetdownProbe?.sheet() === 'other', null, {
    timeout: 20_000,
  });
  await waitFreeze(page, 0, 0);
  await waitMenuEnabled(app, 'view.unfreeze-panes', false);
  await selectCell(page, 'C2', 1, 2);
  await waitMenuEnabled(app, 'view.freeze-panes', true);
  await clickMenu(app, 'view.freeze-panes');
  await waitForSnapshot(page, (snapshot) => {
    const sheet = sheetOf(snapshot, 'other');
    return sheet?.meta?.freezeRows === 1 && sheet?.meta?.freezeCols === 2;
  });
  await waitFreeze(page, 1, 2);

  await save(page);
  assert.deepEqual(metaCounts(await fixture.gridMetaText()), { rows: 2, cols: 1 });
  assert.deepEqual(metaCounts(await fixture.otherMetaText()), { rows: 1, cols: 2 });

  await page.getByTestId('sheet-grid').click();
  await page.waitForFunction(() => window.sheetdownProbe?.sheet() === 'grid', null, {
    timeout: 20_000,
  });
  await waitFreeze(page, 2, 1);
  assert.deepEqual(pageErrors, []);
});

test('引擎原生冻结命令被接管：同样折成 meta.set，取消冻结删键不写 0', async (t) => {
  const fixture = await createFreezeFixtureWorkbook();
  t.after(async () => {
    await fixture.cleanup();
  });
  const { app, page, pageErrors } = await launch(t);
  await openFixture(app, page, fixture.dir);
  const before = await fixture.gridMetaBytes();

  assert.equal(await probe(page, 'nativeSetFrozen', 1, 2), true);
  await waitForSnapshot(page, (snapshot) => {
    const sheet = sheetOf(snapshot, 'grid');
    return sheet?.meta?.freezeRows === 1 && sheet?.meta?.freezeCols === 2;
  });
  await waitFreeze(page, 1, 2);
  await save(page);
  assert.deepEqual(metaCounts(await fixture.gridMetaText()), { rows: 1, cols: 2 });

  assert.equal(await probe(page, 'nativeCancelFrozen'), true);
  await waitForSnapshot(page, (snapshot) => {
    const sheet = sheetOf(snapshot, 'grid');
    return sheet?.meta?.freezeRows === null && sheet?.meta?.freezeCols === null;
  });
  await waitFreeze(page, 0, 0);
  await save(page);
  assert.deepEqual(await fixture.gridMetaBytes(), before);
  assert.equal(await probe(page, 'engineUndoDepth'), 0);
  assert.deepEqual(pageErrors, []);
});
