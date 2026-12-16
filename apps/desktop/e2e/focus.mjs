/**
 * 浮层焦点归还的公共回归工具。
 *
 * 关掉浮层后，活动元素只允许落在两类明确的地方（设计见 `docs/design/focus.md`）：
 * - `grid`：真正的网格键盘目标——`[data-testid="grid"]` 里带 `data-u-unit-id` 的表画布，
 *   或 Univer 隐藏的格内输入元素（`data-u-comp="editor"`）。Univer 还挂着一块 0×0 的
 *   隐藏文档编辑器画布（`data-u-comp="render-canvas"` 但没有 `data-u-unit-id`），它不算网格；
 * - `body`：没有网格可回时的明确允许落点（欢迎页 / 只开了工作区还没打开 workbook）。
 *
 * 任何对话框内部元素都不允许滞留（`inDialog` / `modalOpen` 必须为假）。
 */

/** 当前活动元素相对于网格 / 对话框的位置。 */
export function focusState(page) {
  return page.evaluate(() => {
    const active = document.activeElement;
    const grid = document.querySelector('[data-testid="grid"]');
    const inGrid =
      active instanceof HTMLElement &&
      grid !== null &&
      grid.contains(active) &&
      !active.matches('[data-u-comp="render-canvas"]:not([data-u-unit-id])') &&
      !active.matches('[data-testid="grid"]');
    return {
      inGrid,
      inDialog:
        active instanceof HTMLElement &&
        active.closest('[role="dialog"][aria-modal="true"]') !== null,
      modalOpen: document.querySelector('[role="dialog"][aria-modal="true"]') !== null,
      tag: active?.tagName ?? null,
      id: active instanceof HTMLElement ? active.id : null,
      testid: active instanceof HTMLElement ? active.getAttribute('data-testid') : null,
      comp: active instanceof HTMLElement ? active.getAttribute('data-u-comp') : null,
    };
  });
}

/**
 * 等浮层关闭后的焦点落到 `allowed` 里的某一类（`'grid'` / `'body'`）。
 * 等的是信号（活动元素真的到位、对话框已经卸掉），不是时长。
 */
export async function waitForFocus(
  page,
  allowed,
  what = '浮层关闭后的焦点落点不符合预期',
  timeout = 10_000,
) {
  const started = Date.now();
  for (;;) {
    const state = await focusState(page);
    const ok =
      (allowed.includes('grid') && state.inGrid) ||
      (allowed.includes('body') && state.tag === 'BODY');
    if (ok && !state.inDialog && !state.modalOpen) return state;
    if (Date.now() - started > timeout) {
      throw new Error(`${what}（允许=${allowed.join('/')}，实际=${JSON.stringify(state)}）`);
    }
    await page.waitForTimeout(25);
  }
}

/** 网格浮层关掉后必须回到网格（不接受 body）。 */
export function waitForGridFocus(page, what = '浮层关闭后焦点应回到网格') {
  return waitForFocus(page, ['grid'], what);
}

/**
 * 焦点已在网格时，直接敲一个字符应打开格内编辑器，再 Esc 取消（不产生事务 / 不改值）。
 * 用来证明"回到网格"不是只回到了一个不能输入的容器。
 */
export async function typeOpensCellEditor(page, key = 'x') {
  await page.keyboard.type(key);
  await page.waitForFunction(() => window.sheetdownProbe?.cellEditing() === true, null, {
    timeout: 10_000,
  });
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => window.sheetdownProbe?.cellEditing() === false, null, {
    timeout: 10_000,
  });
}
