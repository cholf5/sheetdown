/**
 * 快速打开（`Ctrl/Cmd+P`）的索引：**工作区里所有 workbook 的相对路径**。
 *
 * 三条纪律（与工作区树同源）：
 *
 * 1. **只读**：只 `readdir` / `stat`（经 `listWorkspaceChildren`），不碰工作区里的任何文件。
 * 2. **不在按键那一刻扫盘**：索引在后台建，界面先拿到「正在索引…」；建完缓存，按状态推送。
 * 3. **失效重建**：换工作区、`fs.watch` 事件、刷新按钮都把索引标脏后重建（防抖）；
 *    重建期间旧条目仍然可用（它们只是稍旧，打开时主进程还会再确认目录在不在）。
 *
 * 遍历规则与目录树完全一致：根目录自己如果是 workbook，只收录它一条（展示相对路径用根目录基名，
 * 不往 sheet 子目录里走）；否则逐层用 `listWorkspaceChildren`（同一份跳过规则），
 * workbook 是叶子——不再往它里面走。上限两层：
 * - 条目数上限（默认 5000）：超过就截断并 `truncated = true`，界面必须明示；
 * - 访问目录数上限（默认 20000）：极端目录树（大量空目录）下也不让索引无限跑。
 */
import path from 'node:path';
import type {
  WorkspaceIndexEntry,
  WorkspaceIndexState,
  WorkspaceIndexStatus,
  WorkspaceIndexSummary,
} from '../shared/ipc.js';
import { type PathCaseMode, pathCaseModeFor, rebasePath } from './recent.js';
import { isWorkbookDir, listWorkspaceChildren, workspaceRelativePath } from './workspace.js';

/** 索引里最多放这么多 workbook；再多就截断并明确告诉用户。 */
export const WORKSPACE_INDEX_LIMIT = 5000;
/** 最多访问这么多目录：防止"十万个空目录、十个 workbook"的树把索引拖死。 */
export const WORKSPACE_INDEX_DIR_LIMIT = 20_000;
/** 重建防抖：`fs.watch` 一串事件只折成一次重建。 */
export const WORKSPACE_INDEX_DEBOUNCE_MS = 250;

export interface WorkspaceIndexBuild {
  readonly entries: readonly WorkspaceIndexEntry[];
  readonly truncated: boolean;
}

export interface WorkspaceIndexBuildOptions {
  readonly limit?: number;
  readonly dirLimit?: number;
}

/**
 * 重命名之后同步索引条目：位于 `from` 之下（含自己）的 workbook 把路径前缀换成 `to`，
 * `relative` / `name` 跟着新路径重算；其它条目原样保留。
 */
export function remapWorkspaceIndexEntries(
  entries: readonly WorkspaceIndexEntry[],
  root: string,
  from: string,
  to: string,
  mode: PathCaseMode = pathCaseModeFor(),
): WorkspaceIndexEntry[] {
  const resolvedRoot = path.resolve(root);
  return entries.map((entry) => {
    const nextPath = rebasePath(from, to, entry.path, mode);
    if (nextPath === null) return entry;
    return {
      path: nextPath,
      relative: workspaceRelativePath(resolvedRoot, nextPath),
      name: path.basename(nextPath),
    };
  });
}

/**
 * 走一遍工作区，收集所有 workbook 目录（广度优先、逐层读）。
 *
 * 读不了的子目录跳过而不是让整份索引失败：索引是便利功能，一个坏目录不该让整个面板不可用。
 */
export async function buildWorkspaceIndex(
  root: string,
  options: WorkspaceIndexBuildOptions = {},
): Promise<WorkspaceIndexBuild> {
  const resolved = path.resolve(root);
  const limit = options.limit ?? WORKSPACE_INDEX_LIMIT;
  const dirLimit = options.dirLimit ?? WORKSPACE_INDEX_DIR_LIMIT;
  const entries: WorkspaceIndexEntry[] = [];
  // 工作区根自己就是 workbook：索引只收录它一个（叶子，不往 sheet 子目录里走）。
  if (await isWorkbookDir(resolved)) {
    if (limit <= 0) return { entries, truncated: true };
    entries.push({
      path: resolved,
      relative: workspaceRelativePath(resolved, resolved),
      name: path.basename(resolved),
    });
    return { entries, truncated: false };
  }
  const queue: string[] = [resolved];
  let visited = 0;
  let truncated = false;

  while (queue.length > 0) {
    const dir = queue.shift();
    if (dir === undefined) break;
    visited += 1;
    if (visited > dirLimit) {
      truncated = true;
      break;
    }
    let nodes: Awaited<ReturnType<typeof listWorkspaceChildren>>;
    try {
      nodes = await listWorkspaceChildren(dir);
    } catch (error) {
      // 根目录本身读不了：整份索引不可用（浮层说"索引不可用"）。
      // 更深层的子目录读不了只跳过它——一个坏目录不该让整个面板失效。
      if (dir === resolved) throw error;
      continue;
    }
    for (const node of nodes) {
      if (node.isWorkbook) {
        if (entries.length >= limit) {
          truncated = true;
          break;
        }
        entries.push({
          path: node.path,
          relative: workspaceRelativePath(resolved, node.path),
          name: node.name,
        });
        continue;
      }
      queue.push(node.path);
    }
    if (truncated) break;
  }

  return { entries, truncated };
}

export interface WorkspaceIndexOptions {
  /** 状态一变就推（只推轻量摘要；条目由渲染层拉） */
  readonly onChanged: (summary: WorkspaceIndexSummary) => void;
  readonly limit?: number;
  readonly dirLimit?: number;
  readonly debounceMs?: number;
}

export interface WorkspaceIndexService {
  /** 换根 / 同一根再打开：不同根清空重建，同根按"失效"处理 */
  setRoot(dir: string | null): void;
  /** 标脏并（防抖）重建；没有工作区时什么都不做 */
  invalidate(): void;
  /** 目录 / workbook 改名：已缓存的条目立刻改到新路径并通知，随后仍由重建校准磁盘。 */
  renamePath(from: string, to: string): void;
  /** 当前完整索引（同步；IPC 直接拿它返回） */
  getState(): WorkspaceIndexState;
  close(): void;
}

export function createWorkspaceIndexService(options: WorkspaceIndexOptions): WorkspaceIndexService {
  const limit = options.limit ?? WORKSPACE_INDEX_LIMIT;
  const dirLimit = options.dirLimit ?? WORKSPACE_INDEX_DIR_LIMIT;
  const debounceMs = options.debounceMs ?? WORKSPACE_INDEX_DEBOUNCE_MS;

  let root: string | null = null;
  let entries: readonly WorkspaceIndexEntry[] = [];
  let truncated = false;
  let status: WorkspaceIndexStatus = 'idle';
  /** 每次换根 / 重建 +1：迟到的读盘结果不再落到界面上。 */
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const summary = (): WorkspaceIndexSummary => ({ path: root, status, truncated, limit });
  const state = (): WorkspaceIndexState => ({ ...summary(), entries });

  const clearTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const notify = (): void => {
    options.onChanged(summary());
  };

  const start = async (): Promise<void> => {
    clearTimer();
    const target = root;
    if (target === null) {
      generation += 1;
      entries = [];
      truncated = false;
      status = 'idle';
      notify();
      return;
    }
    generation += 1;
    const current = generation;
    status = 'indexing';
    notify();
    let built: WorkspaceIndexBuild;
    try {
      built = await buildWorkspaceIndex(target, { limit, dirLimit });
    } catch {
      if (current === generation) {
        entries = [];
        truncated = false;
        status = 'error';
        notify();
      }
      return;
    }
    if (current !== generation) return;
    entries = built.entries;
    truncated = built.truncated;
    status = 'ready';
    notify();
  };

  const schedule = (): void => {
    if (root === null) return;
    clearTimer();
    timer = setTimeout(() => {
      timer = null;
      void start();
    }, debounceMs);
  };

  const invalidate = (): void => {
    if (root === null) return;
    clearTimer();
    if (status !== 'indexing') {
      status = 'indexing';
      notify();
    }
    schedule();
  };

  return {
    setRoot(dir: string | null): void {
      const next = dir === null || dir.trim() === '' ? null : path.resolve(dir);
      if (next === root) {
        invalidate();
        return;
      }
      clearTimer();
      generation += 1;
      root = next;
      entries = [];
      truncated = false;
      status = next === null ? 'idle' : 'indexing';
      notify();
      if (next !== null) void start();
    },

    invalidate,

    renamePath(from: string, to: string): void {
      if (root === null) return;
      const next = remapWorkspaceIndexEntries(entries, root, from, to);
      const changed =
        next.length !== entries.length ||
        next.some(
          (entry, index) =>
            entry.path !== entries[index]?.path ||
            entry.relative !== entries[index]?.relative ||
            entry.name !== entries[index]?.name,
        );
      if (!changed) return;
      entries = next;
      notify();
    },

    getState: state,

    close(): void {
      clearTimer();
      generation += 1;
      root = null;
      entries = [];
      truncated = false;
      status = 'idle';
    },
  };
}
