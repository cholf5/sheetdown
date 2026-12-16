/**
 * 主题偏好与解析（主进程 / preload / 渲染层共用，纯函数、无 I/O、无 Electron）。
 *
 * 三档偏好：`system`（默认，跟随系统深浅色）/ `light` / `dark`。
 * 偏好是设置项；真正落到界面的是 `ResolvedTheme`（`light` 或 `dark`），写到
 * `<html data-theme>` 上，只驱动外壳的 CSS 变量。网格画布保持文件真实颜色，不参与。
 */

export type ThemePreference = 'system' | 'light' | 'dark';
export type ResolvedTheme = 'light' | 'dark';

export const THEME_PREFERENCES: readonly ThemePreference[] = ['system', 'light', 'dark'];
export const DEFAULT_THEME: ThemePreference = 'system';

export function isThemePreference(value: unknown): value is ThemePreference {
  return value === 'system' || value === 'light' || value === 'dark';
}

/** 认不出来的值一律回落到默认偏好 `system`（读坏设置不该让应用起不来）。 */
export function normalizeThemePreference(value: unknown): ThemePreference {
  return isThemePreference(value) ? value : DEFAULT_THEME;
}

/** `system` 跟随 `systemDark`；显式 `light` / `dark` 不受系统影响。 */
export function resolveTheme(preference: ThemePreference, systemDark: boolean): ResolvedTheme {
  if (preference === 'system') return systemDark ? 'dark' : 'light';
  return preference;
}
