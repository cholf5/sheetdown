/**
 * 极简 i18n：中英词表放在 `shared/`，主进程与渲染层共用同一份。
 *
 * 不引第三方依赖：
 * - 英文词表是基准，`MessageKey = keyof typeof en`，`t()` 只收这个联合类型；
 * - 中文词表用 `satisfies Record<MessageKey, string>`，少一个键直接 typecheck 失败；
 * - 插值只支持 `{name}` 形式，未提供的占位符原样保留（便于发现拼错的参数名）。
 *
 * 当前语言存在这个模块的局部变量里：主进程启动时按
 * `SHEETDOWN_LOCALE > 用户设置 > app.getLocale()` 解析后 `setLocale()`，
 * 切换语言时再推给渲染层。独立单测 / 纯函数默认 `zh-CN`。
 */
import { en, type MessageKey } from './en.js';
import { zhCN } from './zh-CN.js';

export type { MessageKey };
export { en, zhCN };

export type Locale = 'zh-CN' | 'en';

export const LOCALES: readonly Locale[] = ['zh-CN', 'en'];

export const MESSAGES: Readonly<Record<Locale, Readonly<Record<MessageKey, string>>>> = {
  'zh-CN': zhCN,
  en,
};

export type MessageParams = Readonly<Record<string, string | number>>;

/** 系统语言 / 环境变量归一：`zh*` → `zh-CN`，其余一律 `en`。 */
export function normalizeLocale(tag: string): Locale {
  return tag.trim().toLowerCase().startsWith('zh') ? 'zh-CN' : 'en';
}

export function isLocale(value: unknown): value is Locale {
  return value === 'zh-CN' || value === 'en';
}

/**
 * 解析启动语言：环境变量 `SHEETDOWN_LOCALE` > 用户设置 > 系统语言 `app.getLocale()`。
 * 设置里不合法的值当作没有设置（与"读坏了当默认值"同一条纪律）。
 */
export function resolveLocale(sources: {
  readonly env?: string | undefined;
  readonly setting?: string | undefined;
  readonly system?: string | undefined;
}): Locale {
  const env = sources.env?.trim();
  if (env !== undefined && env !== '') return normalizeLocale(env);
  if (isLocale(sources.setting)) return sources.setting;
  const system = sources.system?.trim();
  return system === undefined || system === '' ? 'en' : normalizeLocale(system);
}

let currentLocale: Locale = 'zh-CN';

export function getLocale(): Locale {
  return currentLocale;
}

export function setLocale(locale: Locale): void {
  currentLocale = locale;
}

/** 取词条并按 `{name}` 插值；key 由类型约束，写错键名过不了 typecheck。 */
export function t(key: MessageKey, params?: MessageParams): string {
  const template = MESSAGES[currentLocale][key] ?? en[key];
  if (params === undefined) return template;
  return template.replace(/\{([A-Za-z0-9_]+)\}/gu, (match, name: string) => {
    const value = params[name];
    return value === undefined ? match : String(value);
  });
}
