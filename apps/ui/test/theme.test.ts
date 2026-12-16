import { describe, expect, it } from 'vitest';
import type { ResolvedTheme } from '../../desktop/src/shared/theme';
import { createThemeController, type ThemeEnvironment } from '../src/theme';

function fakeEnv(systemDark: boolean) {
  let dark = systemDark;
  const listeners = new Set<(value: boolean) => void>();
  const applied: ResolvedTheme[] = [];
  const env: ThemeEnvironment = {
    systemDark: () => dark,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    apply: (theme) => {
      applied.push(theme);
    },
  };
  return {
    env,
    applied,
    setSystemDark(next: boolean) {
      dark = next;
      for (const listener of listeners) listener(next);
    },
    listenerCount: () => listeners.size,
  };
}

describe('createThemeController', () => {
  it('system 跟随 prefers-color-scheme，系统切换时实时重新应用', () => {
    const fake = fakeEnv(false);
    const controller = createThemeController(fake.env, 'system');
    expect(controller.resolved()).toBe('light');
    expect(fake.applied).toEqual(['light']);

    fake.setSystemDark(true);
    expect(controller.resolved()).toBe('dark');
    expect(fake.applied).toEqual(['light', 'dark']);

    fake.setSystemDark(false);
    expect(controller.resolved()).toBe('light');
    expect(fake.applied).toEqual(['light', 'dark', 'light']);
  });

  it('显式 light / dark 忽略系统变化；切回 system 立刻按当前系统解析', () => {
    const fake = fakeEnv(true);
    const controller = createThemeController(fake.env, 'light');
    expect(controller.resolved()).toBe('light');

    fake.setSystemDark(false);
    expect(fake.applied).toEqual(['light']);

    expect(controller.setPreference('dark')).toBe('dark');
    expect(controller.setPreference('system')).toBe('light');
    expect(fake.applied).toEqual(['light', 'dark', 'light']);

    fake.setSystemDark(true);
    expect(controller.resolved()).toBe('dark');
  });

  it('dispose 取消订阅后系统变化不再触发 apply', () => {
    const fake = fakeEnv(false);
    const controller = createThemeController(fake.env, 'system');
    controller.dispose();
    expect(fake.listenerCount()).toBe(0);
    fake.setSystemDark(true);
    expect(fake.applied).toEqual(['light']);
  });
});
