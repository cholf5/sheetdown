/**
 * 用户设置（目前只有界面语言）。
 *
 * 落一份 JSON 在 `app.getPath('userData')` 下（路径由调用方传入：这个模块不 import electron，
 * 单测直接拿临时目录真跑）。与最近列表同一条纪律：
 * 1. 原子写：临时文件 + rename，中途失败不会留下半份 JSON；
 * 2. 读坏了（不是 JSON / 形状不对 / locale 不认识）当没有设置——设置坏掉不该让应用起不来；
 * 3. 只写 userData，绝不写进 workbook 目录。
 */
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isLocale, type Locale } from '../shared/i18n/index.js';

export const SETTINGS_FILE_NAME = 'settings.json';

export interface AppSettings {
  readonly version: 1;
  readonly locale?: Locale;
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
}

function sanitize(raw: unknown): AppSettings {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { version: 1 };
  const locale = (raw as { locale?: unknown }).locale;
  return isLocale(locale) ? { version: 1, locale } : { version: 1 };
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

export function createSettingsStore(file: string): SettingsStore {
  let settings: AppSettings = { version: 1 };
  /** 串行化写盘：连续两次 setLocale 时，落盘顺序与内存顺序一致。 */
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
        settings = sanitize(JSON.parse(text));
      } catch {
        settings = { version: 1 };
      }
    },

    async setLocale(locale: Locale): Promise<AppSettings> {
      settings = { version: 1, locale };
      await persist(settings);
      return settings;
    },
  };
}
