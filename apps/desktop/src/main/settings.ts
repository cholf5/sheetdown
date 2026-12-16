/**
 * 用户设置（界面语言 + 上次打开的工作区）。
 *
 * 落一份 JSON 在 `app.getPath('userData')` 下（路径由调用方传入：这个模块不 import electron，
 * 单测直接拿临时目录真跑）。与最近列表同一条纪律：
 * 1. 原子写：临时文件 + rename，中途失败不会留下半份 JSON；
 * 2. 读坏了（不是 JSON / 形状不对 / locale 不认识 / 工作区不是绝对路径）当没有设置——
 *    设置坏掉不该让应用起不来；
 * 3. 只写 userData，绝不写进 workbook 目录。
 */
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isLocale, type Locale } from '../shared/i18n/index.js';
import { isThemePreference, type ThemePreference } from '../shared/theme.js';
import { type PathCaseMode, pathCaseModeFor, recentKey } from './recent.js';

export const SETTINGS_FILE_NAME = 'settings.json';
/** 最近工作区最多记 10 个；第 1 个就是启动时恢复的那个。 */
export const RECENT_WORKSPACES_LIMIT = 10;

export interface AppSettings {
  readonly version: 1;
  readonly locale?: Locale;
  /** 上次打开的工作区（启动时自动恢复；不会自动打开里面的 workbook） */
  readonly workspace?: string;
  /** 最近工作区（最新在前）；当前工作区永远排第一 */
  readonly recentWorkspaces?: readonly string[];
  /** 自动保存（默认关；缺省 / 读坏都当关） */
  readonly autoSave?: boolean;
  /** 界面主题（缺省 / 读坏都当 `system`，不写进文件） */
  readonly theme?: ThemePreference;
}

export interface SettingsStore {
  /** 这份设置存在哪个文件里（诊断 / e2e 用） */
  readonly file: string;
  /** 内存里的当前设置。不碰磁盘。 */
  current(): AppSettings;
  /** 从磁盘读一次。文件不存在 / 读坏了都当默认设置，不抛。 */
  load(): Promise<void>;
  /** 写入界面语言设置并落盘，返回新设置。 */
  setLocale(locale: Locale): Promise<AppSettings>;
  /** 记下这次打开的工作区（同时更新最近列表），原子写盘。 */
  setWorkspace(dir: string): Promise<AppSettings>;
  /** 写入自动保存开关并落盘，返回新设置。 */
  setAutoSave(enabled: boolean): Promise<AppSettings>;
  /** 写入界面主题偏好并落盘，返回新设置。 */
  setTheme(theme: ThemePreference): Promise<AppSettings>;
}

export interface SettingsStoreOptions {
  /** 判重的大小写策略；生产不传，按当前平台。 */
  readonly caseMode?: PathCaseMode;
}

function sanitizeWorkspace(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.trim() === '' || !path.isAbsolute(raw)) return null;
  return path.resolve(raw);
}

function sanitizeRecentWorkspaces(
  raw: unknown,
  current: string | null,
  mode: PathCaseMode,
): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  const push = (value: string): void => {
    const resolved = path.resolve(value);
    const key = recentKey(resolved, mode);
    if (seen.has(key) || result.length >= RECENT_WORKSPACES_LIMIT) return;
    seen.add(key);
    result.push(resolved);
  };

  if (current !== null) push(current);
  if (Array.isArray(raw)) {
    for (const value of raw) {
      if (typeof value !== 'string' || !path.isAbsolute(value)) continue;
      push(value);
    }
  }
  return result;
}

function sanitize(raw: unknown, mode: PathCaseMode): AppSettings {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { version: 1 };
  const record = raw as {
    readonly locale?: unknown;
    readonly workspace?: unknown;
    readonly recentWorkspaces?: unknown;
    readonly autoSave?: unknown;
    readonly theme?: unknown;
  };
  const locale = isLocale(record.locale) ? record.locale : null;
  const workspace = sanitizeWorkspace(record.workspace);
  const recentWorkspaces = sanitizeRecentWorkspaces(record.recentWorkspaces, workspace, mode);
  // 默认关：只有显式 true 才算开；读坏了（不是布尔）当关。
  const autoSave = record.autoSave === true;
  // 默认 system：认不出来的值当作没写，回落默认。
  const theme = isThemePreference(record.theme) ? record.theme : null;
  return {
    version: 1,
    ...(locale === null ? {} : { locale }),
    ...(workspace === null ? {} : { workspace }),
    ...(recentWorkspaces.length === 0 ? {} : { recentWorkspaces }),
    ...(autoSave ? { autoSave: true } : {}),
    ...(theme === null ? {} : { theme }),
  };
}

/** 临时文件 + rename：要么看到旧内容，要么看到完整的新内容。 */
async function atomicWriteJson(file: string, payload: string): Promise<void> {
  const dir = path.dirname(file);
  await mkdir(dir, { recursive: true });
  const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const temp = path.join(dir, `.${path.basename(file)}.${suffix}.tmp`);
  await writeFile(temp, payload, 'utf8');
  try {
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

export function createSettingsStore(
  file: string,
  options: SettingsStoreOptions = {},
): SettingsStore {
  const mode = options.caseMode ?? pathCaseModeFor();
  let settings: AppSettings = { version: 1 };
  /** 串行化写盘：连续两次写入时，落盘顺序与内存顺序一致。 */
  let queue: Promise<void> = Promise.resolve();

  const persist = (next: AppSettings): Promise<void> => {
    const payload = `${JSON.stringify(next, null, 2)}\n`;
    const run = queue.then(() => atomicWriteJson(file, payload));
    queue = run.catch(() => undefined);
    return run;
  };

  return {
    file,

    current: () => settings,

    async load(): Promise<void> {
      let text: string;
      try {
        text = await readFile(file, 'utf8');
      } catch {
        settings = { version: 1 };
        return;
      }
      try {
        settings = sanitize(JSON.parse(text), mode);
      } catch {
        settings = { version: 1 };
      }
    },

    async setLocale(locale: Locale): Promise<AppSettings> {
      // 只换语言键，工作区记录原样保留（两者住在同一个文件里）。
      settings = { ...settings, locale };
      await persist(settings);
      return settings;
    },

    async setWorkspace(dir: string): Promise<AppSettings> {
      const resolved = path.resolve(dir);
      const key = recentKey(resolved, mode);
      const recentWorkspaces = [
        resolved,
        ...(settings.recentWorkspaces ?? []).filter(
          (candidate) => recentKey(candidate, mode) !== key,
        ),
      ].slice(0, RECENT_WORKSPACES_LIMIT);
      settings = { ...settings, workspace: resolved, recentWorkspaces };
      await persist(settings);
      return settings;
    },

    async setAutoSave(enabled: boolean): Promise<AppSettings> {
      // 关掉时把键删掉，回到"设置里没有这一项"的默认形态；开就写 true。其它键原样保留。
      const { autoSave: _autoSave, ...rest } = settings;
      settings = enabled ? { ...rest, autoSave: true } : rest;
      await persist(settings);
      return settings;
    },

    async setTheme(theme: ThemePreference): Promise<AppSettings> {
      settings = { ...settings, theme };
      await persist(settings);
      return settings;
    },
  };
}
