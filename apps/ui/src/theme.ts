/**
 * 渲染层主题应用：把偏好解析成 light / dark，写到 `<html data-theme>` 上。
 *
 * 只碰 documentElement 的一个属性，不经过 React 状态、不碰网格适配器：
 * 外壳颜色由 styles.css 的 `--sd-*` 变量整组切换；网格画布保持文件真实颜色。
 * `system` 时监听 `prefers-color-scheme` 的 change 事件，系统切换实时跟随。
 */
import {
  DEFAULT_THEME,
  type ResolvedTheme,
  resolveTheme,
  type ThemePreference,
} from '../../desktop/src/shared/theme';

export const DARK_SCHEME_QUERY = '(prefers-color-scheme: dark)';

export interface ThemeEnvironment {
  /** 当前系统是不是深色 */
  readonly systemDark: () => boolean;
  /** 订阅系统深浅色变化；返回取消订阅 */
  readonly subscribe: (listener: (dark: boolean) => void) => () => void;
  /** 把解析后的主题落到界面 */
  readonly apply: (theme: ResolvedTheme) => void;
}

export interface ThemeController {
  readonly preference: () => ThemePreference;
  readonly resolved: () => ResolvedTheme;
  setPreference: (preference: ThemePreference) => ResolvedTheme;
  dispose: () => void;
}

/** 纯逻辑控制器：不依赖 DOM，单测可直接注入假的系统深浅色与 apply。 */
export function createThemeController(
  env: ThemeEnvironment,
  initial: ThemePreference = DEFAULT_THEME,
): ThemeController {
  let preference = initial;
  let resolved = resolveTheme(preference, env.systemDark());
  env.apply(resolved);
  const unsubscribe = env.subscribe(() => {
    const next = resolveTheme(preference, env.systemDark());
    if (next === resolved) return;
    resolved = next;
    env.apply(next);
  });
  return {
    preference: () => preference,
    resolved: () => resolved,
    setPreference: (next: ThemePreference): ResolvedTheme => {
      preference = next;
      const theme = resolveTheme(preference, env.systemDark());
      if (theme !== resolved) {
        resolved = theme;
        env.apply(theme);
      }
      return resolved;
    },
    dispose: unsubscribe,
  };
}

let controller: ThemeController | null = null;

/** 浏览器里唯一的控制器：首次调用时接上 matchMedia，之后只更新偏好。 */
function browserController(preference: ThemePreference): ThemeController {
  if (controller === null) {
    const media = window.matchMedia(DARK_SCHEME_QUERY);
    controller = createThemeController(
      {
        systemDark: () => media.matches,
        subscribe: (listener) => {
          const onChange = (event: MediaQueryListEvent): void => listener(event.matches);
          media.addEventListener('change', onChange);
          return () => media.removeEventListener('change', onChange);
        },
        apply: (theme) => {
          document.documentElement.dataset.theme = theme;
        },
      },
      preference,
    );
    return controller;
  }
  controller.setPreference(preference);
  return controller;
}

/** 应用主题偏好，返回实际生效的深浅色。 */
export function applyThemePreference(preference: ThemePreference): ResolvedTheme {
  return browserController(preference).resolved();
}

/** 取消系统深浅色监听（界面卸载时用；重挂会重新建）。 */
export function disposeTheme(): void {
  controller?.dispose();
  controller = null;
}
