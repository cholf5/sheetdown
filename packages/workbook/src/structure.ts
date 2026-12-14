/**
 * 结构动作的路径与命名判断：目录新建 / 改名 / 移进 `.trash/`。
 *
 * 这里只放**纯函数与磁盘探测**，不含 Document 的状态，也不决定步骤顺序
 * （顺序由 `document.ts` 的 `buildSavePlan` 定死：`.trash/` → 删除 → 新建 → 改名 → 文件写）。
 *
 * 两条硬规则在这里落地：
 *
 * 1. **绝不覆盖已存在的 `.trash/` 条目**。目标名撞车就换时间戳 / 加后缀，直到空位——
 *    覆盖等于静默毁掉上一次删除的物品。
 * 2. **结构动作的路径必须在 workbook 内**。`..`、绝对路径、盘符一律不算；
 *    这是 `save/path-outside` 的唯一判据。
 */
import type { StructureAction } from '@sheetdown/model';
import { DATA_FILE, TRASH_DIR } from './sheets.js';
import { joinPath, type Storage } from './storage.js';

/**
 * 相对路径是否老老实实待在 workbook 里：逐段判，`''` / `.` / `..` 都算越界。
 *
 * 不用 `path.resolve` 之类的工具：那要拼上真实根目录，而这里的判据只关于**相对路径的形状**。
 */
export function pathInsideWorkbook(relative: string): boolean {
  if (relative.length === 0) return false;
  if (relative.startsWith('/') || relative.startsWith('\\')) return false;
  if (/^[A-Za-z]:/u.test(relative)) return false;
  const segments = relative.split('/');
  return segments.every((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
}

/** 结构动作会碰到的全部相对路径（用于保存前的边界守护）。 */
export function actionPaths(action: StructureAction): string[] {
  switch (action.kind) {
    case 'createDir':
      return [action.path];
    case 'renameDir':
    case 'trashDir':
      return [action.from, action.to];
  }
}

/** 步骤的稳定标签（`applied` / `failed.file` 用它，与文件写同构）。 */
export function actionLabel(action: StructureAction): string {
  switch (action.kind) {
    case 'createDir':
      return `mkdir ${action.path}`;
    case 'renameDir':
      return `rename ${action.from} -> ${action.to}`;
    case 'trashDir':
      return `trash ${action.from} -> ${action.to}`;
  }
}

/** `.trash/<目录名>-<时间戳>/` 的时间戳：`20260101T120000Z`（可排序、跨平台安全）。 */
export function trashTimestamp(date: Date = new Date()): string {
  const iso = date.toISOString();
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}T${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}Z`;
}

/** 目录不存在时 `listDir` 会抛错：这里只回答"那里有没有东西"。 */
export async function pathExists(storage: Storage, path: string): Promise<boolean> {
  try {
    await storage.listDir(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * 挑一个空的 `.trash/` 目标路径：`<名>-<时间戳>`，撞车就 `-2` / `-3` … 直到空位。
 *
 * `taken` 是同一次保存里已经挑走的路径（两次删除同一个名字不会发生，但同清单里别的手工
 * 目标可能撞上），磁盘现状与它一起判。**永不返回已存在的路径**——覆盖等于毁数据。
 */
export async function freeTrashPath(
  storage: Storage,
  dir: string,
  name: string,
  options: { readonly date?: Date; readonly taken?: Set<string> } = {},
): Promise<string> {
  const base = `${name}-${trashTimestamp(options.date)}`;
  const taken = new Set(options.taken ?? []);
  let existing: readonly string[] = [];
  try {
    existing = (await storage.listDir(joinPath(dir, TRASH_DIR))).map((entry) => entry.name);
  } catch {
    existing = [];
  }
  for (const entry of existing) taken.add(entry);

  let candidate = base;
  for (let index = 2; taken.has(candidate); index += 1) {
    candidate = `${base}-${index}`;
  }
  return `${TRASH_DIR}/${candidate}`;
}

/**
 * 目标位置上已经有一个**真的 sheet**（有 `data.tsv`）吗？
 *
 * 只用来拦"新建 / 改名会盖掉一个我们没打开过的 sheet"（`save/dir-taken`）。
 * 非 sheet 的占位目录（只有别的文件、没有 `data.tsv`）不在这里拦：那不是格式语义上的 sheet，
 * 由真正的 `rename` 去报告被占（`save/trash-failed`）。
 */
export async function occupiedBySheet(storage: Storage, path: string): Promise<boolean> {
  if (!(await pathExists(storage, path))) return false;
  return (await storage.readText(joinPath(path, DATA_FILE))) !== null;
}
