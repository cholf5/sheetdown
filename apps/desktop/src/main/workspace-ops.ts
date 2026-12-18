/**
 * 工作区里的写操作：新建文件夹、新建 workbook、重命名目录 / workbook。
 *
 * 四条纪律：
 * 1. **只碰工作区根以内**：参数先 `path.resolve`，再用 `isInsideWorkspace` 校验，越界直接拒。
 * 2. **不跟符号链**：从根往下的每一段都 `lstat`；遇到符号链接就拒，绝不穿过它读写。
 * 3. **先校验、失败零写入**：名字、目标是否存在、被重命名的 workbook 是否脏，都在动磁盘之前判完。
 * 4. **不 import electron**：单测直接拿临时目录真跑。
 */
import type { Stats } from 'node:fs';
import { lstat, mkdir, rename, stat } from 'node:fs/promises';
import path from 'node:path';
import { t } from '../shared/i18n/index.js';
import { directoryNameProblem } from './import-xlsx.js';
import { CreateWorkbookError, createWorkbookDir } from './new-workbook.js';
import { type PathCaseMode, pathCaseModeFor } from './recent.js';
import { isInsideWorkspace, isWorkbookDir, shouldSkipEntryName } from './workspace.js';

export type WorkspaceOpFailure =
  | 'no-workspace'
  | 'outside'
  | 'invalid-name'
  | 'exists'
  | 'missing'
  | 'not-directory'
  | 'symlink'
  | 'inside-workbook'
  | 'dirty'
  | 'write-failed';

export class WorkspaceOpError extends Error {
  readonly code: WorkspaceOpFailure;

  constructor(code: WorkspaceOpFailure, message: string) {
    super(message);
    this.name = 'WorkspaceOpError';
    this.code = code;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 目录 / workbook 名能不能用：复用导入流程那套目录名校验，再拒掉工作区树会跳过的名字。 */
export function workspaceNameProblem(name: string): string | null {
  const problem = directoryNameProblem(name);
  if (problem !== null) return problem;
  if (shouldSkipEntryName(name)) return t('workspace.opNameSkipped', { name });
  return null;
}

function relativeSegments(root: string, target: string): string[] | null {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(target);
  if (!isInsideWorkspace(resolvedRoot, resolvedTarget)) return null;
  const relative = path.relative(resolvedRoot, resolvedTarget);
  if (relative === '') return [];
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return null;
  }
  return relative.split(path.sep).filter((segment) => segment !== '');
}

async function lstatOrNull(target: string): Promise<Stats | null> {
  try {
    return await lstat(target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  }
}

function ioError(error: unknown): WorkspaceOpError {
  return new WorkspaceOpError(
    'write-failed',
    t('workspace.opWriteFailed', { detail: messageOf(error) }),
  );
}

/** 工作区根必须真实存在且是目录；否则递归建临时目录会把已经不存在的根「顺手建回来」。 */
async function assertRootDirectory(resolvedRoot: string): Promise<void> {
  let info: Stats;
  try {
    info = await stat(resolvedRoot);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new WorkspaceOpError('missing', t('workspace.opMissing', { target: resolvedRoot }));
    }
    if (code === 'ENOTDIR') {
      throw new WorkspaceOpError(
        'not-directory',
        t('workspace.opNotDirectory', { target: resolvedRoot }),
      );
    }
    throw ioError(error);
  }
  if (!info.isDirectory()) {
    throw new WorkspaceOpError(
      'not-directory',
      t('workspace.opNotDirectory', { target: resolvedRoot }),
    );
  }
}

/** 校验 `target` 是工作区根以内的目录（根自己也算），一路不跟符号链；返回解析后的绝对路径。 */
async function resolveDirectoryWithinRoot(root: string, target: string): Promise<string> {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(target);
  await assertRootDirectory(resolvedRoot);
  const segments = relativeSegments(resolvedRoot, resolvedTarget);
  if (segments === null) {
    throw new WorkspaceOpError('outside', t('workspace.opOutside', { target: resolvedTarget }));
  }
  let current = resolvedRoot;
  for (const segment of segments) {
    current = path.join(current, segment);
    let info: Stats | null;
    try {
      info = await lstatOrNull(current);
    } catch (error) {
      throw ioError(error);
    }
    if (info === null) {
      throw new WorkspaceOpError('missing', t('workspace.opMissing', { target: resolvedTarget }));
    }
    if (info.isSymbolicLink()) {
      throw new WorkspaceOpError('symlink', t('workspace.opSymlink', { target: current }));
    }
    if (!info.isDirectory()) {
      throw new WorkspaceOpError(
        'not-directory',
        t('workspace.opNotDirectory', { target: resolvedTarget }),
      );
    }
  }
  return resolvedTarget;
}

/**
 * `segments` 路径（从 `resolvedRoot` 往下）上任何一层是 workbook 就返回它：根自己或任一祖先。
 * 工作区树把 workbook 当叶子，不允许往它里面新建 / 改名（根目录是 workbook 时一样）。
 */
async function workbookAncestorOf(
  resolvedRoot: string,
  segments: readonly string[],
): Promise<string | null> {
  if (await isWorkbookDir(resolvedRoot)) return resolvedRoot;
  let current = resolvedRoot;
  for (const segment of segments) {
    current = path.join(current, segment);
    if (await isWorkbookDir(current)) return current;
  }
  return null;
}

/** 新建类操作的共同前置：根 / 父目录 / 名字 / 目标不存在，全部通过才返回要创建的路径。 */
async function prepareCreateTarget(
  root: string | null,
  parentDir: string,
  name: string,
): Promise<string> {
  if (root === null) {
    throw new WorkspaceOpError('no-workspace', t('workspace.opNoWorkspace'));
  }
  const resolvedRoot = path.resolve(root);
  const rawParent = path.resolve(parentDir);
  if (!isInsideWorkspace(resolvedRoot, rawParent)) {
    throw new WorkspaceOpError('outside', t('workspace.opOutside', { target: rawParent }));
  }
  const problem = workspaceNameProblem(name);
  if (problem !== null) {
    throw new WorkspaceOpError(
      'invalid-name',
      t('workspace.opInvalidName', {
        name: name === '' ? t('common.emptyParens') : name,
        problem,
      }),
    );
  }
  const parent = await resolveDirectoryWithinRoot(resolvedRoot, rawParent);
  const workbookAncestor = await workbookAncestorOf(
    resolvedRoot,
    relativeSegments(resolvedRoot, parent) ?? [],
  );
  if (workbookAncestor !== null) {
    throw new WorkspaceOpError(
      'inside-workbook',
      t('workspace.opInsideWorkbook', { target: workbookAncestor }),
    );
  }
  const target = path.join(parent, name);
  if (!isInsideWorkspace(resolvedRoot, target) || path.resolve(target) === resolvedRoot) {
    throw new WorkspaceOpError('outside', t('workspace.opOutside', { target }));
  }
  let existing: Stats | null;
  try {
    existing = await lstatOrNull(target);
  } catch (error) {
    throw ioError(error);
  }
  if (existing !== null) {
    throw new WorkspaceOpError('exists', t('workspace.opExists', { target }));
  }
  return target;
}

/** 在 `parentDir` 下新建一个空文件夹（只创建这一层，不递归）。 */
export async function createWorkspaceFolder(
  root: string | null,
  parentDir: string,
  name: string,
): Promise<string> {
  const target = await prepareCreateTarget(root, parentDir, name);
  try {
    await mkdir(target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') {
      throw new WorkspaceOpError('exists', t('workspace.opExists', { target }));
    }
    if (code === 'ENOENT') {
      throw new WorkspaceOpError('missing', t('workspace.opMissing', { target }));
    }
    throw ioError(error);
  }
  return target;
}

/**
 * 在 `parentDir` 下新建一个空白 workbook。
 *
 * 复用 `createWorkbookDir` → `writeWorkbook({ sheets: [] })` 这一条现有写路径；
 * 这里只补上「目标已存在就拒」的工作区口径（空目录也不算可用目标）。
 */
export async function createWorkspaceWorkbook(
  root: string | null,
  parentDir: string,
  name: string,
): Promise<string> {
  const target = await prepareCreateTarget(root, parentDir, name);
  try {
    return await createWorkbookDir(target);
  } catch (error) {
    if (error instanceof CreateWorkbookError) {
      if (error.code === 'invalid-name') {
        throw new WorkspaceOpError('invalid-name', error.message);
      }
      if (error.code === 'target-is-file' || error.code === 'target-not-empty') {
        throw new WorkspaceOpError('exists', t('workspace.opExists', { target }));
      }
      throw new WorkspaceOpError('write-failed', error.message);
    }
    throw ioError(error);
  }
}

export interface RenameWorkspaceEntryOptions {
  /**
   * 这个目录（或它下面任意一个目录）里有没有开着且脏的 workbook。
   * 在动磁盘之前调用一次；返回 `true` 就用 `dirty` 拒绝，零写入。
   */
  readonly isOpenDirty?: (dir: string) => boolean;
  /** 所有校验都通过、真正 `rename` 之前的同步钩子（主进程用它暂停受影响标签的外部改动监听）。 */
  readonly beforeRename?: (from: string, to: string) => void;
  /** 判重大小写策略；生产不传，按当前平台。 */
  readonly caseMode?: PathCaseMode;
}

export interface RenameWorkspaceEntryResult {
  readonly from: string;
  readonly to: string;
}

/**
 * 把工作区内的一个目录（普通目录或 workbook）改名为同级的新名字。
 *
 * 所有校验在 `rename` 之前完成：越界、非法名、源不存在 / 不是目录 / 是符号链接、
 * 目标已存在、被改的 workbook 脏着——任何一种都拒且一个字节都不动。
 * 只允许工作区根内部改，根自己不能改。
 */
export async function renameWorkspaceEntry(
  root: string | null,
  target: string,
  newName: string,
  options: RenameWorkspaceEntryOptions = {},
): Promise<RenameWorkspaceEntryResult> {
  if (root === null) {
    throw new WorkspaceOpError('no-workspace', t('workspace.opNoWorkspace'));
  }
  const resolvedRoot = path.resolve(root);
  const from = path.resolve(target);
  if (!isInsideWorkspace(resolvedRoot, from) || from === resolvedRoot) {
    throw new WorkspaceOpError('outside', t('workspace.opOutside', { target: from }));
  }
  const problem = workspaceNameProblem(newName);
  if (problem !== null) {
    throw new WorkspaceOpError(
      'invalid-name',
      t('workspace.opInvalidName', {
        name: newName === '' ? t('common.emptyParens') : newName,
        problem,
      }),
    );
  }

  const segments = relativeSegments(resolvedRoot, from);
  if (segments === null || segments.length === 0) {
    throw new WorkspaceOpError('outside', t('workspace.opOutside', { target: from }));
  }
  let current = resolvedRoot;
  for (const segment of segments) {
    current = path.join(current, segment);
    let info: Stats | null;
    try {
      info = await lstatOrNull(current);
    } catch (error) {
      throw ioError(error);
    }
    if (info === null) {
      throw new WorkspaceOpError('missing', t('workspace.opMissing', { target: from }));
    }
    if (info.isSymbolicLink()) {
      throw new WorkspaceOpError('symlink', t('workspace.opSymlink', { target: current }));
    }
    if (!info.isDirectory()) {
      throw new WorkspaceOpError('not-directory', t('workspace.opNotDirectory', { target: from }));
    }
  }

  const to = path.join(path.dirname(from), newName);
  if (!isInsideWorkspace(resolvedRoot, to) || path.resolve(to) === resolvedRoot) {
    throw new WorkspaceOpError('outside', t('workspace.opOutside', { target: to }));
  }
  const workbookAncestor = await workbookAncestorOf(resolvedRoot, segments.slice(0, -1));
  if (workbookAncestor !== null) {
    throw new WorkspaceOpError(
      'inside-workbook',
      t('workspace.opInsideWorkbook', { target: workbookAncestor }),
    );
  }
  let existing: Stats | null;
  try {
    existing = await lstatOrNull(to);
  } catch (error) {
    throw ioError(error);
  }
  if (existing !== null) {
    const mode = options.caseMode ?? pathCaseModeFor();
    // Windows / macOS 上只改大小写（alpha → Alpha）时 lstat 看到的是同一个目录；允许。
    const caseOnly =
      mode === 'insensitive' && from.toLowerCase() === to.toLowerCase() && from !== to;
    if (!caseOnly) {
      throw new WorkspaceOpError('exists', t('workspace.opExists', { target: to }));
    }
  }

  if (options.isOpenDirty?.(from) === true) {
    throw new WorkspaceOpError('dirty', t('workspace.opDirty', { name: path.basename(from) }));
  }

  options.beforeRename?.(from, to);
  try {
    await rename(from, to);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new WorkspaceOpError('missing', t('workspace.opMissing', { target: from }));
    }
    if (code === 'EEXIST' || code === 'ENOTEMPTY') {
      throw new WorkspaceOpError('exists', t('workspace.opExists', { target: to }));
    }
    throw ioError(error);
  }
  return { from, to };
}
