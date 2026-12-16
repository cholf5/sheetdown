/**
 * e2e 共用的等待工具：等的是**信号**，不是时长。
 *
 * 为什么需要单独一层：
 *
 * - `page.waitForFunction` **不会等 Promise**。把 `async` 判据传进去，它拿到一个 Promise
 *   就当成真——等于什么都没等（`save()` 因此在 macOS 上“立刻成功”，读到的是还没写的磁盘）。
 *   凡是需要拉主进程快照（`window.sheetdown.getSnapshot`）的判据，一律走这里的轮询。
 * - 输入 / 命令与主进程之间隔着 IPC 和一次 React 渲染：引擎里的值、渲染层的 DOM、主进程的
 *   快照是三份状态，到达顺序不固定。每条断言都要等**它自己那份状态**：
 *   值 → `waitForCell`；落账 → `waitForSnapshot*` / `waitForDirtyUnit`；选区 → `waitForSelection`；
 *   标题 → `waitForWindowTitle` / `waitForWorkbookTitle`。
 *
 * 超时只是“等不到时多久放弃并报错”，不是同步手段：调大超时不解决抢跑，只会让抢跑晚一点红。
 */

/** 轮询间隔：足够让出一帧，又不至于让一条等待白等一秒。 */
const POLL_MS = 50;

/**
 * 轮询一个**异步**判据。`predicate` 在页面里执行，可以返回 Promise（`page.evaluate` 会等它）。
 * `what` 只用于超时时的报错，方便一眼看出卡在哪个信号上。
 */
export async function waitFor(page, predicate, arg = null, timeout = 30_000, what = '等待超时') {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (await page.evaluate(predicate, arg)) return;
    await page.waitForTimeout(POLL_MS);
  }
  throw new Error(`${what}（${timeout}ms）`);
}

/** 当前活动标签在主进程里的快照（`sheetdownActiveTabId` 由渲染层维护，e2e 只读）。 */
export function activeSnapshot(page) {
  return page.evaluate(() => window.sheetdown.getSnapshot(window.sheetdownActiveTabId));
}

/** 等主进程快照满足判据；判据在 Node 侧执行，参数是快照本体。 */
export async function waitForSnapshot(page, check, timeout = 20_000, what = '等主进程快照超时') {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const snapshot = await activeSnapshot(page);
    if (snapshot !== null && check(snapshot)) return snapshot;
    await page.waitForTimeout(POLL_MS);
  }
  throw new Error(`${what}（${timeout}ms）`);
}

/** A1 记法 → 0 起算的行列。 */
function positionOf(a1) {
  const match = /^([A-Z]+)(\d+)$/u.exec(a1);
  if (match === null) throw new Error(`不是 A1 记法：${a1}`);
  const [, letters, row] = match;
  let col = 0;
  for (const ch of letters) col = col * 26 + (ch.charCodeAt(0) - 64);
  return { row: Number(row) - 1, col: col - 1 };
}

/**
 * 等快照里的某个格子变成期望形状。
 *
 * `expected` 按字段比对（快照里的格子是 `{ kind: 'number', literal: '200' }` /
 * `{ kind: 'text', value: 'keep' }` 这种判别式，不是裸值）；传 `null` 表示“这一格在快照里
 * 是空的”——找不到，或是空文本格。`options.sheet` 省略时用第一张表（夹具多数只有一张）。
 */
export async function waitForSnapshotCell(page, a1, expected, options = {}) {
  const { row, col } = positionOf(a1);
  const sheet = options.sheet ?? null;
  const timeout = options.timeout ?? 20_000;
  await waitFor(
    page,
    ({ row: targetRow, col: targetCol, expected: wanted, sheet: sheetDir }) =>
      window.sheetdown.getSnapshot(window.sheetdownActiveTabId).then((snapshot) => {
        const target =
          sheetDir === null
            ? snapshot?.sheets?.[0]
            : snapshot?.sheets?.find((candidate) => candidate.dir === sheetDir);
        const cell = target?.data?.[targetRow]?.[targetCol];
        if (wanted === null) {
          return cell === undefined || (cell.kind === 'text' && cell.value === '');
        }
        if (cell === undefined) return false;
        return Object.entries(wanted).every(([key, value]) => cell[key] === value);
      }),
    { row, col, expected, sheet },
    timeout,
    `等快照里的 ${a1} 超时`,
  );
}

/**
 * 等快照里的某条公式源变成期望值（`source === null` 表示这一格不该再有公式条目）。
 *
 * 公式源与值在同一条事务里落地，但 `formula.tsv` 的条目比网格上的数字晚一步可读；
 * 断言“源还在 / 源被删了”必须看快照。
 */
export async function waitForSnapshotFormula(page, a1, source, options = {}) {
  const { row, col } = positionOf(a1);
  const sheet = options.sheet ?? null;
  const timeout = options.timeout ?? 20_000;
  await waitFor(
    page,
    ({ row: targetRow, col: targetCol, expected, sheet: sheetDir }) =>
      window.sheetdown.getSnapshot(window.sheetdownActiveTabId).then((snapshot) => {
        const target =
          sheetDir === null
            ? snapshot?.sheets?.[0]
            : snapshot?.sheets?.find((candidate) => candidate.dir === sheetDir);
        const found = target?.formulas?.find(
          (formula) =>
            formula.coordinate.row === targetRow + 1 && formula.coordinate.col === targetCol + 1,
        );
        return (found?.source ?? null) === expected;
      }),
    { row, col, expected: source, sheet },
    timeout,
    `等快照里 ${a1} 的公式源超时`,
  );
}

/** 等快照的 dirty 里出现某个单元（`cell:grid:1:2` / `style:grid` / `row:grid:3` …）。 */
export async function waitForDirtyUnit(page, unit, timeout = 20_000) {
  await waitForSnapshot(
    page,
    (snapshot) => Array.isArray(snapshot.dirty) && snapshot.dirty.includes(unit),
    timeout,
    `等脏单元 ${unit} 超时`,
  );
}

/** 等事务计数**至少**到 `count`（`probe.transactions()` 是“交给主进程的笔数”）。 */
export async function waitForTransactions(page, count, timeout = 20_000) {
  await page.waitForFunction(
    (expected) => window.sheetdownProbe.transactions() >= expected,
    count,
    { timeout },
  );
}

/** 等选区落到某个 A1（选择模型，含整行 / 整列；`probe.selection().a1` 是区间写法）。 */
export async function waitForSelection(page, a1, timeout = 15_000) {
  await page.waitForFunction(
    (expected) => window.sheetdownProbe?.selection()?.a1 === expected,
    a1,
    { timeout },
  );
}

/**
 * 等网格投影重建到**能选中**某个格子，然后真的选中它。
 *
 * 加行 / 加列之后引擎形状是异步换的：`select()` 返回 `false` 不是“这一格不存在”，
 * 而是投影还没跟上。轮询的是同一个信号（选择模型认不认这个地址），不是睡一觉再赌。
 */
export async function selectWhenReady(page, a1, timeout = 15_000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (await page.evaluate((target) => window.sheetdownProbe.select(target), a1)) return true;
    await page.waitForTimeout(POLL_MS);
  }
  throw new Error(`网格在 ${timeout}ms 内还没铺到 ${a1}（投影没跟上？）`);
}

/**
 * 等主进程里的判据（`ElectronApplication.evaluate`）。
 *
 * 对话框、窗口标题这类“主进程状态”没有渲染层的 DOM 可等；只能轮询主进程，
 * 而不是 `page.waitForTimeout(500)` 赌它已经发生过。
 */
export async function waitForApp(
  app,
  predicate,
  arg = null,
  timeout = 15_000,
  what = '等主进程状态超时',
) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (await app.evaluate(predicate, arg)) return;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  throw new Error(`${what}（${timeout}ms）`);
}

/** 等**窗口标题**（主进程 `BrowserWindow.getTitle()`）变成期望值。 */
export async function waitForWindowTitle(app, expected, timeout = 15_000) {
  await waitForApp(
    app,
    ({ BrowserWindow }, wanted) =>
      (BrowserWindow.getAllWindows()[0]?.getTitle() ?? null) === wanted,
    expected,
    timeout,
    `窗口标题没有变成 ${expected}`,
  );
}

/**
 * 等渲染层的**工作簿标题**（`[data-testid="workbook-title"]`）包含期望文案。
 *
 * 标题来自活动标签的快照：标签栏（`tabsChanged`）比快照（`snapshotChanged`）先到，
 * 所以“标签出现了”不等于“这份工作簿的内容已经挂上去了”。
 */
export async function waitForWorkbookTitle(page, title, timeout = 15_000) {
  await page.waitForFunction(
    (expected) =>
      document.querySelector('[data-testid="workbook-title"]')?.textContent?.includes(expected) ===
      true,
    title,
    { timeout },
  );
}

/** 等状态栏包含某段文案（保存完成 / 拒绝原因 / 隐藏结论都靠它）。 */
export async function waitForStatus(page, text, timeout = 15_000) {
  await page.waitForFunction(
    (expected) =>
      document.querySelector('[data-testid="status"]')?.textContent?.includes(expected) === true,
    text,
    { timeout },
  );
}
