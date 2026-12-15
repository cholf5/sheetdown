/**
 * 最近打开的 workbook 列表。
 *
 * 落一份 JSON 在 `app.getPath('userData')` 下（路径由调用方传入：这个模块不 import electron，
 * 单测直接拿临时目录真跑）。三条口径：
 *
 * 1. **去重按规范化路径的键**：Windows / macOS 大小写不敏感，所以键要折叠大小写；
 *    Linux 是大小写敏感的文件系统，`ETL` 与 `etl` 可以是两个真实目录，不能合并。
 *    但**回存的是用户原来的写法**——大小写是路径的一部分，不能因为我们判重就把它改掉。
 * 2. 上限 10 条，最新的在前；重复打开同一个只更新时间并提到顶部，不新增。
 * 3. 写盘是临时文件 + rename：中途失败最多留下一个临时文件，不会留下半份 JSON。
 *    读坏了（不是 JSON / 形状不对）当空列表——最近列表坏掉不该让应用起不来。
 *
 * 只有主进程能改它（所有窗口共用一个主进程，没有跨进程写）。
 */
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { RecentItem } from '../shared/ipc.js';

export const RECENT_LIMIT = 10;
export const RECENT_FILE_NAME = 'recent-workbooks.json';

/** 一条最近记录：绝对路径、显示名（目录名）、最后打开时间（ISO 8601）。 */
export interface RecentEntry {
  readonly path: string;
  readonly name: string;
  readonly openedAt: string;
}

export interface RecentStore {
  /** 这份列表存在哪个文件里（e2e / 诊断用） */
  readonly file: string;
  /** 内存里的当前列表（最新在前）。不碰磁盘。 */
  list(): readonly RecentEntry[];
  /** 从磁盘读一次。文件不存在 / 读坏了都当空列表，不抛。 */
  load(): Promise<void>;
  /** 记一次成功载入：已存在就更新时间并提到顶部，返回新列表。 */
  record(dir: string, at?: Date): Promise<readonly RecentEntry[]>;
  /** 按规范化键移除一条；不存在也返回当前列表。 */
  remove(dir: string): Promise<readonly RecentEntry[]>;
  clear(): Promise<readonly RecentEntry[]>;
}

/** 路径判重的大小写策略：文件系统是否把 `ETL` 与 `etl` 当成同一个目录。 */
export type PathCaseMode = 'sensitive' | 'insensitive';

/** 平台 → 大小写策略。Windows / macOS 不敏感，其余（Linux）敏感。 */
export function pathCaseModeFor(platform: NodeJS.Platform = process.platform): PathCaseMode {
  return platform === 'win32' || platform === 'darwin' ? 'insensitive' : 'sensitive';
}

/**
 * 判重用的键：先规范化（绝对路径、去掉尾随斜杠），再按平台决定是否折叠大小写。
 * 显示与回存仍用原路径。`mode` 可注入，单测不必改运行机器的 `process.platform`。
 */
export function recentKey(dir: string, mode: PathCaseMode = pathCaseModeFor()): string {
  const resolved = path.resolve(dir);
  return mode === 'insensitive' ? resolved.toLowerCase() : resolved;
}

/** `createRecentStore` 的可注入选项。生产不传，按当前平台。 */
export interface RecentStoreOptions {
  readonly caseMode?: PathCaseMode;
}

/** 目标现在是不是一个目录（不存在 / 是文件 / 读不到都算 `false`）。 */
export async function directoryExists(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isDirectory();
  } catch {
    return false;
  }
}

/** 把磁盘上的形状洗一遍：非法条目丢掉，重复键只留第一条，最多 10 条。 */
function sanitize(raw: unknown, mode: PathCaseMode): RecentEntry[] {
  if (typeof raw !== 'object' || raw === null) return [];
  const entries = (raw as { entries?: unknown }).entries;
  if (!Array.isArray(entries)) return [];

  const seen = new Set<string>();
  const result: RecentEntry[] = [];
  for (const value of entries) {
    if (result.length >= RECENT_LIMIT) break;
    if (typeof value !== 'object' || value === null) continue;
    const record = value as Record<string, unknown>;
    if (typeof record.path !== 'string' || record.path === '') continue;
    if (!path.isAbsolute(record.path)) continue;
    if (typeof record.openedAt !== 'string' || Number.isNaN(Date.parse(record.openedAt))) continue;

    const resolved = path.resolve(record.path);
    const key = recentKey(resolved, mode);
    if (seen.has(key)) continue;
    seen.add(key);

    const name =
      typeof record.name === 'string' && record.name !== '' ? record.name : path.basename(resolved);
    result.push({ path: resolved, name, openedAt: record.openedAt });
  }
  return result;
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

export function createRecentStore(file: string, options: RecentStoreOptions = {}): RecentStore {
  const mode = options.caseMode ?? pathCaseModeFor();
  let entries: RecentEntry[] = [];
  /** 串行化写盘：两次 record 并发时，落盘顺序与内存顺序一致。 */
  let queue: Promise<void> = Promise.resolve();

  const list = (): readonly RecentEntry[] => entries;

  const persist = (): Promise<void> => {
    // 在排队之前就把内容定下来：后面再改 entries 不会改这一次要写的字节。
    const payload = `${JSON.stringify({ version: 1, entries }, null, 2)}\n`;
    const run = queue.then(() => atomicWriteJson(file, payload));
    queue = run.catch(() => undefined);
    return run;
  };

  return {
    file,

    list,

    async load(): Promise<void> {
      let text: string;
      try {
        text = await readFile(file, 'utf8');
      } catch {
        // 不存在 / 读不了：空列表，不是启动失败。
        entries = [];
        return;
      }
      try {
        entries = sanitize(JSON.parse(text), mode);
      } catch {
        entries = [];
      }
    },

    async record(dir: string, at: Date = new Date()): Promise<readonly RecentEntry[]> {
      const resolved = path.resolve(dir);
      const key = recentKey(resolved, mode);
      const entry: RecentEntry = {
        path: resolved,
        name: path.basename(resolved),
        openedAt: at.toISOString(),
      };
      entries = [
        entry,
        ...entries.filter((candidate) => recentKey(candidate.path, mode) !== key),
      ].slice(0, RECENT_LIMIT);
      await persist();
      return list();
    },

    async remove(dir: string): Promise<readonly RecentEntry[]> {
      const key = recentKey(dir, mode);
      const next = entries.filter((candidate) => recentKey(candidate.path, mode) !== key);
      if (next.length === entries.length) return list();
      entries = next;
      await persist();
      return list();
    },

    async clear(): Promise<readonly RecentEntry[]> {
      if (entries.length === 0) return list();
      entries = [];
      await persist();
      return list();
    },
  };
}

/** 给渲染层用的列表：补上每一项"现在还在不在"。最多 10 次 stat。 */
export async function probeRecent(entries: readonly RecentEntry[]): Promise<readonly RecentItem[]> {
  return Promise.all(
    entries.map(async (entry) => ({ ...entry, exists: await directoryExists(entry.path) })),
  );
}
