/**
 * 工作区：一个目录，里面可以直接或间接包含多个 workbook；根目录自己也可以是 workbook
 * （此时按这一个 workbook 处理：不把它的 sheet 子目录当普通文件夹列出来）。
 *
 * 三条纪律：
 *
 * 1. **只读**：这里只 `readdir` / `stat` / `watch`，不写工作区里的任何文件，也不碰 git。
 * 2. **懒加载**：一次只读一层。根目录有几百个 workbook 也只是几百次 `stat index.sd`，
 *    不会在启动时把整棵树走一遍。
 * 3. **监听失败不崩**：`fs.watch` 在权限 / 文件系统不支持时可能直接抛或发 `error` 事件；
 *    两种情况都只让 `watching` 变成 `false`，界面提示用户手动刷新。
 *
 * 跳过规则（目录名）：`.git`、`node_modules`、任何点开头的目录（含 `.trash`）。
 * workbook 的判据也只有一条：目录里有 `index.sd`。
 */
import { type FSWatcher, watch } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { t } from '../shared/i18n/index.js';
import type {
  WorkspaceChildrenOutcome,
  WorkspaceNode,
  WorkspaceState,
  WorkspaceStatus,
} from '../shared/ipc.js';
import { type PathCaseMode, pathCaseModeFor, recentKey } from './recent.js';

export const WORKBOOK_INDEX_NAME = 'index.sd';
export const WORKSPACE_WATCH_DEPTH = 2;
export const WORKSPACE_WATCH_DEBOUNCE_MS = 300;

/** 明确点名的跳过项；点开头规则会覆盖它们，但写出来是为了让规则本身可读、可测。 */
export const WORKSPACE_SKIP_NAMES: ReadonlySet<string> = new Set([
  '.git',
  'node_modules',
  '.trash',
]);

/** 一次 `stat index.sd` 的并发上限：目录大时别把文件句柄一次用光。 */
const READ_CONCURRENCY = 16;

/** 目录树里要不要出现这个名字。文件和点开头目录一律不出现。 */
export function shouldSkipEntryName(name: string): boolean {
  return name.startsWith('.') || WORKSPACE_SKIP_NAMES.has(name);
}

/** 读目录时的一条候选（先把 fs 的形状洗成纯值，构建树的逻辑才好单测）。 */
export interface WorkspaceCandidate {
  readonly name: string;
  readonly isDirectory: boolean;
  readonly isWorkbook: boolean;
}

/** 排序：普通目录在前、workbook 叶子在后；同一组按名字码元序（与平台 / 语言无关）。 */
export function compareWorkspaceNodes(left: WorkspaceNode, right: WorkspaceNode): number {
  if (left.isWorkbook !== right.isWorkbook) return left.isWorkbook ? 1 : -1;
  if (left.name < right.name) return -1;
  if (left.name > right.name) return 1;
  return 0;
}

/** 把一层目录项变成树节点：跳过项 / 文件不出现，workbook 仍然是节点（叶子）。 */
export function buildWorkspaceNodes(
  parent: string,
  entries: readonly WorkspaceCandidate[],
): WorkspaceNode[] {
  const nodes: WorkspaceNode[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory || shouldSkipEntryName(entry.name)) continue;
    nodes.push({
      path: path.join(parent, entry.name),
      name: entry.name,
      isWorkbook: entry.isWorkbook,
    });
  }
  nodes.sort(compareWorkspaceNodes);
  return nodes;
}

/** `index.sd` 必须是**文件**：同名目录不算 workbook。 */
export function hasWorkbookIndex(
  entries: readonly { readonly name: string; readonly isFile: boolean }[],
): boolean {
  return entries.some((entry) => entry.name === WORKBOOK_INDEX_NAME && entry.isFile);
}

/**
 * 工作区里一个条目的展示相对路径：一律 `/` 分隔。
 *
 * 目标就是工作区根自己（根是 workbook）时，相对路径为空，展示用根目录基名——
 * 快速打开与内容搜索共用这一口径，列表里不会出现空白或开头的 `/`。
 */
export function workspaceRelativePath(root: string, target: string): string {
  const resolvedTarget = path.resolve(target);
  const relative = path.relative(path.resolve(root), resolvedTarget);
  if (relative === '') return path.basename(resolvedTarget);
  return relative.split(path.sep).join('/');
}

/** 目录判重键：与最近列表同一条口径（绝对路径 + 平台大小写策略）。 */
export function workspaceKey(dir: string, mode: PathCaseMode = pathCaseModeFor()): string {
  return recentKey(dir, mode);
}

/** `target` 是不是 `root` 自己或它里面的路径（读目录树时只允许在工作区之内浏览）。 */
export function isInsideWorkspace(root: string, target: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  if (relative === '') return true;
  if (relative === '..' || relative.startsWith(`..${path.sep}`)) return false;
  return !path.isAbsolute(relative);
}

/** 一个路径到工作区根的层数；根自己算 0，根的直接子项算 1。 */
export function watchPathDepth(root: string, target: string): number {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  if (relative === '') return 0;
  if (relative === '..' || relative.startsWith(`..${path.sep}`)) {
    return Number.POSITIVE_INFINITY;
  }
  if (path.isAbsolute(relative)) return Number.POSITIVE_INFINITY;
  return relative.split(path.sep).length;
}

/**
 * 这个监听事件要不要忽略：超出深度、在工作区之外、或落在跳过目录里都忽略。
 *
 * `fs.watch({ recursive: true })` 本身没有深度参数，它会把整棵子树都报上来；
 * 我们只对层数 ≤ `maxDepth` 的事件做刷新，更深的等用户手动刷新。
 */
export function shouldIgnoreWatchTarget(
  root: string,
  target: string,
  maxDepth: number = WORKSPACE_WATCH_DEPTH,
): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  if (relative === '') return false;
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return true;
  }
  const segments = relative.split(path.sep);
  if (segments.length > maxDepth) return true;
  return segments.some(shouldSkipEntryName);
}

/** 目标现在是什么状态；不存在 / 是文件 / 读不了分别有话说。 */
export async function probeWorkspaceDir(dir: string): Promise<WorkspaceStatus> {
  try {
    return (await stat(dir)).isDirectory() ? 'ok' : 'not-directory';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return 'missing';
    if (code === 'ENOTDIR') return 'not-directory';
    return 'unreadable';
  }
}

/** 目录里有没有 `index.sd`（是文件才算）。 */
export async function isWorkbookDir(dir: string): Promise<boolean> {
  try {
    return (await stat(path.join(dir, WORKBOOK_INDEX_NAME))).isFile();
  } catch {
    return false;
  }
}

/** 读一层目录：只对普通目录做 workbook 探测，文件和跳过项连 stat 都不做。 */
export async function listWorkspaceChildren(dir: string): Promise<WorkspaceNode[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const names: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || shouldSkipEntryName(entry.name)) continue;
    names.push(entry.name);
  }

  const candidates: WorkspaceCandidate[] = [];
  for (let start = 0; start < names.length; start += READ_CONCURRENCY) {
    const chunk = names.slice(start, start + READ_CONCURRENCY);
    const probed = await Promise.all(
      chunk.map(async (name) => ({
        name,
        isDirectory: true,
        isWorkbook: await isWorkbookDir(path.join(dir, name)),
      })),
    );
    candidates.push(...probed);
  }
  return buildWorkspaceNodes(dir, candidates);
}

/** 一个工作区监听器：`watching` 反映它此刻真的在工作没有。 */
export interface WorkspaceWatcher {
  readonly watching: boolean;
  close(): void;
}

export interface WorkspaceWatchOptions {
  readonly debounceMs?: number;
  readonly maxDepth?: number;
}

/**
 * 监听工作区根目录的变化，防抖后回调一次。
 *
 * 失败（目录不存在、权限不够、文件系统不支持递归）不抛：返回一个 `watching === false`
 * 的句柄。运行期 `error` 事件同样只停掉监听、不让进程崩。
 */
export function watchWorkspace(
  root: string,
  onChange: () => void,
  options: WorkspaceWatchOptions = {},
): WorkspaceWatcher {
  const debounceMs = options.debounceMs ?? WORKSPACE_WATCH_DEBOUNCE_MS;
  const maxDepth = options.maxDepth ?? WORKSPACE_WATCH_DEPTH;
  let handle: FSWatcher | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let watching = false;

  const stop = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    const current = handle;
    handle = null;
    watching = false;
    if (current !== null) {
      try {
        current.close();
      } catch {
        // 已经关了 / 关的时候报错：都只是"不再监听"，没有别的事要做。
      }
    }
  };

  const schedule = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      try {
        onChange();
      } catch {
        // 回调是刷新界面；它坏了不该把监听本身带崩。
      }
    }, debounceMs);
  };

  try {
    const created = watch(root, { recursive: true }, (_eventType, filename) => {
      if (typeof filename === 'string') {
        const target = path.resolve(root, filename);
        if (shouldIgnoreWatchTarget(root, target, maxDepth)) return;
      }
      schedule();
    });
    handle = created;
    watching = true;
    created.on('error', stop);
    created.on('close', () => {
      watching = false;
    });
  } catch {
    stop();
  }

  return {
    get watching(): boolean {
      return watching;
    },
    close: stop,
  };
}

export type WorkspaceOpenResult =
  | { readonly ok: true; readonly state: WorkspaceState }
  | { readonly ok: false; readonly message: string };

export interface WorkspaceServiceOptions {
  /** 每次成功打开工作区后记住它（设置文件，原子写；失败只记日志）。 */
  readonly persist: (dir: string) => Promise<unknown>;
  /** 内容变了（打开 / 刷新 / 监听）之后推给所有窗口。 */
  readonly onChanged: (state: WorkspaceState) => void;
}

export interface WorkspaceService {
  /** 启动时恢复设置里的上次工作区（只恢复目录，不打开 workbook）。 */
  restore(dir: string | null): void;
  getState(): Promise<WorkspaceState>;
  /** 选一个新的工作区：校验、记设置、换监听；失败时**不动**当前工作区。 */
  open(dir: string): Promise<WorkspaceOpenResult>;
  /** 懒加载一层（只允许当前工作区之内）。 */
  list(dir: string): Promise<WorkspaceChildrenOutcome>;
  currentPath(): string | null;
  close(): void;
}

function statusMessage(status: Exclude<WorkspaceStatus, 'ok'>, dir: string): string {
  if (status === 'missing') return t('workspace.missing', { path: dir });
  if (status === 'not-directory') return t('workspace.notDirectory', { path: dir });
  return t('workspace.unreadable', { path: dir });
}

export function createWorkspaceService(options: WorkspaceServiceOptions): WorkspaceService {
  let root: string | null = null;
  let watcher: WorkspaceWatcher | null = null;
  /** 换工作区 / 停监听时 +1：迟到的读盘结果不再推给界面。 */
  let generation = 0;

  const stopWatch = (): void => {
    generation += 1;
    const current = watcher;
    watcher = null;
    current?.close();
  };

  const startWatch = (dir: string): void => {
    stopWatch();
    const current = generation;
    watcher = watchWorkspace(dir, () => {
      void state().then((next) => {
        if (current !== generation) return;
        options.onChanged(next);
      });
    });
  };

  const state = async (): Promise<WorkspaceState> => {
    const dir = root;
    if (dir === null) {
      return {
        path: null,
        status: 'ok',
        rootIsWorkbook: false,
        children: [],
        watching: false,
      };
    }
    const status = await probeWorkspaceDir(dir);
    if (status !== 'ok') {
      return {
        path: dir,
        status,
        rootIsWorkbook: false,
        children: [],
        watching: false,
      };
    }
    try {
      const watching = watcher?.watching ?? false;
      // 根目录自己就是 workbook：不把内部的 sheet 子目录当成普通文件夹列出来。
      if (await isWorkbookDir(dir)) {
        return { path: dir, status: 'ok', rootIsWorkbook: true, children: [], watching };
      }
      const children = await listWorkspaceChildren(dir);
      return { path: dir, status: 'ok', rootIsWorkbook: false, children, watching };
    } catch {
      return {
        path: dir,
        status: 'unreadable',
        rootIsWorkbook: false,
        children: [],
        watching: watcher?.watching ?? false,
      };
    }
  };

  return {
    restore(dir: string | null): void {
      stopWatch();
      root = dir === null || dir.trim() === '' ? null : path.resolve(dir);
      if (root !== null) startWatch(root);
    },

    getState: state,

    async open(dir: string): Promise<WorkspaceOpenResult> {
      const resolved = path.resolve(dir);
      const status = await probeWorkspaceDir(resolved);
      if (status !== 'ok') {
        return { ok: false, message: statusMessage(status, resolved) };
      }
      root = resolved;
      startWatch(resolved);
      try {
        await options.persist(resolved);
      } catch (error) {
        // 设置写不进去不该影响这次打开；下次启动最多回到旧工作区。
        console.error(`Failed to persist workspace: ${String(error)}`);
      }
      const next = await state();
      options.onChanged(next);
      return { ok: true, state: next };
    },

    async list(dir: string): Promise<WorkspaceChildrenOutcome> {
      if (root === null) {
        return { status: 'error', code: 'outside', message: t('workspace.outside') };
      }
      const target = path.resolve(dir);
      if (!isInsideWorkspace(root, target)) {
        return { status: 'error', code: 'outside', message: t('workspace.outside') };
      }
      const status = await probeWorkspaceDir(target);
      if (status !== 'ok') {
        return { status: 'error', code: status, message: statusMessage(status, target) };
      }
      try {
        return { status: 'ok', nodes: await listWorkspaceChildren(target) };
      } catch (error) {
        return {
          status: 'error',
          code: 'unreadable',
          message: t('workspace.readFailed', {
            dir: target,
            detail: error instanceof Error ? error.message : String(error),
          }),
        };
      }
    },

    currentPath: () => root,

    close: stopWatch,
  };
}
