/**
 * 已打开 workbook 的外部改动主动检测（只读、不写盘）。
 *
 * 口径（盘点第 6 项）：
 * 1. **监听**：对每个打开的 workbook 监听 `index.sd` 与每张表的受管文件
 *    （`data.tsv` / `style.css` / `formula.tsv` / `meta.toml`）；事件按标签做 300ms 尾部防抖，
 *    连续多次 Event 只触发一次比较。窗口重新聚焦也走同一条防抖入口，补一次比较。
 * 2. **只读**：这里只 `watch` / `stat` / `readdir`，不写 workbook 里的任何文件；真正的判定由
 *    调用方 `Document.checkExternal()` 完成。
 * 3. **自己保存不触发**：写盘 / 重载前 `suspend()`，写完后 `resume()` 重新计算
 *    `index.sd` + 受管文件的指纹（路径:大小:mtime）作为新基线，再开始监听。写盘期间
 *    产生的文件事件被忽略；晚到的事件也会因指纹与基线相等被挡下。
 * 4. **分支判断**（`externalBranchFor`）：
 *    - 前台标签 + 干净 → `auto-reload`（自动重新加载）；
 *    - 后台标签（不管脏不脏）→ `mark`，只在标签上打标记；
 *    - 标签脏 → `mark-dirty`，永不自动加载，打标记并提示「磁盘内容也变了」。
 *
 * 这个模块不 import Electron：单测用临时目录 / 注入假 watcher 与假计时器即可覆盖。
 */
import { type Dirent, watch } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { INDEX_FILE, MANAGED_FILES } from '@sheetdown/workbook';

/** 外部改动检测的防抖窗（尾部防抖：连续事件只算最后一次）。 */
export const EXTERNAL_WATCH_DEBOUNCE_MS = 300;

export type ExternalBranch = 'auto-reload' | 'mark' | 'mark-dirty';

/**
 * 三种情况的唯一分支判断（纯函数）：
 * - 脏标签永远不自动加载（即使在前台）→ `mark-dirty`；
 * - 干净的后台标签不自动加载 → `mark`；
 * - 干净的前台标签 → `auto-reload`。
 */
export function externalBranchFor(input: {
  readonly active: boolean;
  readonly dirty: boolean;
}): ExternalBranch {
  if (input.dirty) return 'mark-dirty';
  return input.active ? 'auto-reload' : 'mark';
}

/**
 * 这个监听事件要不要当成「受管文件可能变了」。
 *
 * 只看 workbook 根下两层以内、且不落在点开头目录（`.trash` / `.git` / `.hidden`）：
 * - 根级 `index.sd`（或者顶层的 sheet 目录增删事件）；
 * - `<sheet>/data.tsv`、`<sheet>/style.css`、`<sheet>/formula.tsv`、`<sheet>/meta.toml`。
 *
 * 其它 JSON / README / `.trash` 里的文件一律忽略。无法判断文件名（`null`）时调用方会照常
 * 调度一次比较——多读一次盘不算错，漏掉一次改动才是错。
 */
export function isManagedExternalTarget(root: string, target: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  if (relative === '' || path.isAbsolute(relative)) return false;
  const segments = relative.split(/[\\/]/u).filter((segment) => segment !== '');
  if (segments.length === 0) return false;
  if (segments[0] === '..') return false;
  if (segments.some((segment) => segment.startsWith('.'))) return false;
  if (segments.length === 1) {
    // index.sd 是文件；另一个可能是 sheet 目录的新建 / 删除 / 改名（没有扩展名的目录名）。
    const name = segments[0] as string;
    return name === INDEX_FILE || path.extname(name) === '';
  }
  if (segments.length === 2) {
    const fileName = segments[1] as string;
    return (MANAGED_FILES as readonly string[]).includes(fileName);
  }
  return false;
}

/**
 * 受管文件的指纹：`index.sd` + 每个非点开头子目录下的四个受管文件，逐项
 * `相对路径:size:mtimeNs` 排序拼接。删掉一个文件 / 新增一张表 / 改写内容都会让它变化。
 *
 * 用 bigint 的 `mtimeNs`：Windows 的 NTFS 与 Linux / macOS 都是纳秒级时间戳，
 * 同长度的快速改写也能靠 mtime 区分。目录不存在或读不了时返回 `''`（不算错）。
 */
export async function managedFingerprint(dir: string): Promise<string> {
  const parts: string[] = [];
  const addFile = async (relative: string, absolute: string): Promise<void> => {
    try {
      const info = await stat(absolute, { bigint: true });
      if (!info.isFile()) return;
      parts.push(`${relative}:${info.size}:${info.mtimeNs}`);
    } catch {
      // 文件不存在 / 读不了：不存在本身已经由"列表里少一项"体现；这里只是不计入。
    }
  };

  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return '';
  }

  for (const entry of entries) {
    if (entry.isFile() && entry.name === INDEX_FILE) {
      await addFile(INDEX_FILE, path.join(dir, entry.name));
      continue;
    }
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    for (const file of MANAGED_FILES) {
      await addFile(`${entry.name}/${file}`, path.join(dir, entry.name, file));
    }
  }
  parts.sort();
  return parts.join('\n');
}

export interface DirWatchHandle {
  close(): void;
}

/**
 * 监听一个目录的原始文件事件（不防抖）。
 *
 * `onChange(relative)` 里的 `relative` 是 `fs.watch` 给出的相对路径；平台不提供时为 `null`。
 */
export type DirWatcherFactory = (
  dir: string,
  onChange: (relative: string | null) => void,
) => DirWatchHandle;

const defaultWatchDir: DirWatcherFactory = (dir, onChange) => {
  let closed = false;
  let handle: DirWatchHandle = { close: () => undefined };
  try {
    const watcher = watch(dir, { recursive: true }, (_event, filename) => {
      if (closed) return;
      onChange(typeof filename === 'string' ? filename : null);
    });
    handle = {
      close: () => {
        if (closed) return;
        closed = true;
        try {
          watcher.close();
        } catch {
          // 已经关了 / 关的时候报错：都只是"不再监听"。
        }
      },
    };
    // 运行期 error 不能让主进程崩：只停掉这一个监听；聚焦补检仍然可用。
    watcher.on('error', () => handle.close());
  } catch {
    // 目录不存在 / 文件系统不支持递归监听：不崩，降级为只在聚焦时补一次比较。
  }
  return {
    close: () => {
      if (closed) return;
      closed = true;
      handle.close();
    },
  };
};

export interface ExternalWatchHost {
  /**
   * 防抖窗到了，且受管文件指纹相对基线确实变了：由调用方用
   * `Document.checkExternal()` 读盘判定并处置（只读，不写盘）。
   */
  check(tabId: string): Promise<void> | void;
}

export interface ExternalWatchManagerOptions {
  readonly debounceMs?: number;
  readonly fingerprint?: (dir: string) => Promise<string>;
  readonly watchDir?: DirWatcherFactory;
}

export interface ExternalWatchManager {
  /** 开始监听某个标签的 workbook 目录：先挂监听，再记基线指纹。 */
  watch(tabId: string, dir: string): Promise<void>;
  /** 自己将要写盘 / 重载：取消挂起的检查，并忽略这段期间的文件事件。 */
  suspend(tabId: string): void;
  /**
   * 写盘 / 重载结束：恢复监听。
   *
   * `refresh` 默认 `true`：把当前磁盘指纹记为新的基线（自己写盘后必须这样，否则自己的
   * 变化会被当成外部改动）。操作失败（冲突 / 写失败 / 读不回来）时传 `false`：不刷新基线，
   * 若磁盘与旧基线不同就补排一次比较，交给调用方判定并打标记。
   */
  resume(tabId: string, options?: { readonly refresh?: boolean }): Promise<void>;
  /** 窗口重新聚焦 / 手动补检：走同一条 300ms 防抖，与文件事件合并。 */
  requestCheck(tabId: string): void;
  /** 关标签：停止监听并清理所有定时器。 */
  unwatch(tabId: string): void;
  /** 这个标签现在被暂停了吗（调用方在 await 之后用它避免与保存竞态）。 */
  isSuspended(tabId: string): boolean;
  /** 当前基线指纹（测试 / 诊断）。 */
  fingerprintOf(tabId: string): string | null;
  /** 这个标签有没有尚未执行的防抖检查（测试 / 诊断）。 */
  pending(tabId: string): boolean;
  close(): void;
}

interface WatchEntry {
  readonly dir: string;
  handle: DirWatchHandle | null;
  armed: boolean;
  sawEventBeforeArm: boolean;
  suspended: boolean;
  fingerprint: string | null;
  timer: ReturnType<typeof setTimeout> | null;
  checking: boolean;
}

export function createExternalWatchManager(
  host: ExternalWatchHost,
  options: ExternalWatchManagerOptions = {},
): ExternalWatchManager {
  const debounceMs = options.debounceMs ?? EXTERNAL_WATCH_DEBOUNCE_MS;
  const fingerprint = options.fingerprint ?? managedFingerprint;
  const watchDir = options.watchDir ?? defaultWatchDir;
  const entries = new Map<string, WatchEntry>();

  const clearTimer = (entry: WatchEntry): void => {
    if (entry.timer === null) return;
    clearTimeout(entry.timer);
    entry.timer = null;
  };

  const schedule = (tabId: string, entry: WatchEntry): void => {
    if (entry.suspended || entries.get(tabId) !== entry) return;
    clearTimer(entry);
    entry.timer = setTimeout(() => {
      entry.timer = null;
      void runCheck(tabId, entry);
    }, debounceMs);
  };

  const runCheck = async (tabId: string, entry: WatchEntry): Promise<void> => {
    if (entry.suspended || entries.get(tabId) !== entry) return;
    if (entry.checking) {
      schedule(tabId, entry);
      return;
    }
    entry.checking = true;
    try {
      const current = await fingerprint(entry.dir);
      if (entries.get(tabId) !== entry || entry.suspended) return;
      // 与当前基线一致：自己保存的晚到事件 / 重复事件 / 无关文件 → 不读盘判定。
      if (entry.fingerprint !== null && current === entry.fingerprint) return;
      entry.fingerprint = current;
      await host.check(tabId);
    } catch (error) {
      // 检测失败不能拖垮主进程；下一次事件 / 聚焦会再试。
      console.error(`Failed to check external changes for ${tabId}: ${String(error)}`);
    } finally {
      entry.checking = false;
    }
  };

  const startWatcher = (tabId: string, entry: WatchEntry): void => {
    entry.handle = watchDir(entry.dir, (relative) => {
      if (entries.get(tabId) !== entry || entry.suspended) return;
      if (relative !== null && relative !== '') {
        const target = path.resolve(entry.dir, relative);
        if (!isManagedExternalTarget(entry.dir, target)) return;
      }
      if (!entry.armed) {
        entry.sawEventBeforeArm = true;
        return;
      }
      schedule(tabId, entry);
    });
  };

  const unwatch = (tabId: string): void => {
    const entry = entries.get(tabId);
    if (entry === undefined) return;
    entries.delete(tabId);
    clearTimer(entry);
    const handle = entry.handle;
    entry.handle = null;
    if (handle !== null) {
      try {
        handle.close();
      } catch {
        // 关监听失败没有补救手段，也不该让关标签失败。
      }
    }
  };

  return {
    async watch(tabId: string, dir: string): Promise<void> {
      unwatch(tabId);
      const entry: WatchEntry = {
        dir,
        handle: null,
        armed: false,
        sawEventBeforeArm: false,
        suspended: false,
        fingerprint: null,
        timer: null,
        checking: false,
      };
      entries.set(tabId, entry);
      // 先挂监听再取指纹：取指纹期间到达的事件不会漏（取完后补排一次比较）。
      startWatcher(tabId, entry);
      const initial = await fingerprint(dir);
      if (entries.get(tabId) !== entry) return;
      entry.fingerprint = entry.sawEventBeforeArm ? null : initial;
      entry.armed = true;
      if (entry.sawEventBeforeArm) {
        entry.sawEventBeforeArm = false;
        schedule(tabId, entry);
      }
    },

    suspend(tabId: string): void {
      const entry = entries.get(tabId);
      if (entry === undefined) return;
      entry.suspended = true;
      clearTimer(entry);
    },

    async resume(tabId: string, resumeOptions: { readonly refresh?: boolean } = {}): Promise<void> {
      const entry = entries.get(tabId);
      if (entry === undefined) return;
      entry.suspended = true;
      clearTimer(entry);
      const current = await fingerprint(entry.dir);
      if (entries.get(tabId) !== entry) return;
      if (resumeOptions.refresh === false) {
        entry.armed = true;
        entry.suspended = false;
        // 操作没有成功（冲突 / 拦截 / 读失败）：磁盘若已偏离旧基线，补排一次比较让它被看见。
        if (entry.fingerprint !== null && current !== entry.fingerprint) {
          schedule(tabId, entry);
        }
        return;
      }
      entry.fingerprint = current;
      entry.armed = true;
      entry.sawEventBeforeArm = false;
      entry.suspended = false;
    },

    requestCheck(tabId: string): void {
      const entry = entries.get(tabId);
      if (entry === undefined || entry.suspended) return;
      schedule(tabId, entry);
    },

    unwatch,

    isSuspended(tabId: string): boolean {
      return entries.get(tabId)?.suspended ?? false;
    },

    fingerprintOf(tabId: string): string | null {
      return entries.get(tabId)?.fingerprint ?? null;
    },

    pending(tabId: string): boolean {
      return entries.get(tabId)?.timer !== null && entries.get(tabId)?.timer !== undefined;
    },

    close(): void {
      for (const tabId of [...entries.keys()]) unwatch(tabId);
    },
  };
}
