/**
 * 快捷键在三个平台上不是同一个键：`CmdOrCtrl` 在 macOS 上是 Cmd，其余是 Ctrl。
 *
 * 渲染层的 `matchesAccelerator` 按 `navigator.userAgent` 判断（macOS 只认 metaKey），
 * 所以 e2e 里写死 `Control+s` 在 macOS runner 上等于没按——保存不会发生，测试等到超时才红。
 * 这里只做一件事：把"主修饰键"从平台事实里取出来，用例里写 `pressShortcut(page, 's')`。
 */
export const PRIMARY_MODIFIER = process.platform === 'darwin' ? 'Meta' : 'Control';

/** `'s'` → `'Meta+s'` / `'Control+s'`；组合键写法不变：`'Shift+9'`。 */
export function shortcut(key) {
  return `${PRIMARY_MODIFIER}+${key}`;
}

export async function pressShortcut(page, key) {
  await page.keyboard.press(shortcut(key));
}
