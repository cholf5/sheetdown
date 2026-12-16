import { describe, expect, it } from 'vitest';
import {
  DEFAULT_THEME,
  isThemePreference,
  normalizeThemePreference,
  resolveTheme,
  THEME_PREFERENCES,
} from '../src/shared/theme.js';

describe('theme token 解析', () => {
  it('只认 system / light / dark 三种偏好', () => {
    expect(THEME_PREFERENCES).toEqual(['system', 'light', 'dark']);
    expect(isThemePreference('system')).toBe(true);
    expect(isThemePreference('light')).toBe(true);
    expect(isThemePreference('dark')).toBe(true);
    for (const bad of ['Dark', 'auto', '', null, undefined, 1, {}, []]) {
      expect(isThemePreference(bad)).toBe(false);
    }
  });

  it('非法值回落到默认 system', () => {
    expect(DEFAULT_THEME).toBe('system');
    expect(normalizeThemePreference(undefined)).toBe('system');
    expect(normalizeThemePreference('neon')).toBe('system');
    expect(normalizeThemePreference(42)).toBe('system');
    expect(normalizeThemePreference('dark')).toBe('dark');
  });

  it('system 跟随系统深浅色；显式 light / dark 不受系统影响', () => {
    expect(resolveTheme('system', true)).toBe('dark');
    expect(resolveTheme('system', false)).toBe('light');
    expect(resolveTheme('light', true)).toBe('light');
    expect(resolveTheme('light', false)).toBe('light');
    expect(resolveTheme('dark', true)).toBe('dark');
    expect(resolveTheme('dark', false)).toBe('dark');
  });
});
