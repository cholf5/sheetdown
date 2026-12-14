/**
 * sheet 目录的发现与排序。
 *
 * 判定是结构性的：直接子目录、名字不以 `.` 开头、且目录里有 `data.tsv`。
 * `openWorkbook` 也走 `listSheetDirs`，不要各写一份。
 */
import { joinPath, type Storage, type StorageEntry } from './storage.js';

export const DATA_FILE = 'data.tsv';
export const META_FILE = 'meta.toml';
export const INDEX_FILE = 'index.sd';
export const STYLE_FILE = 'style.css';
export const FORMULA_FILE = 'formula.tsv';

/**
 * 删除 sheet 的暂存目录（spec 01 §8）。它**天然不是 sheet**（点开头，见 `isSheetCandidate`），
 * 所以这里只是一个名字，不是特例清单；任何地方都不需要"跳过 .trash"的额外判断。
 */
export const TRASH_DIR = '.trash';

/** 一个 sheet 的四个受管文件（spec 01 §4）。 */
export const MANAGED_FILES = [DATA_FILE, META_FILE, STYLE_FILE, FORMULA_FILE] as const;

export interface SheetRef {
  readonly dir: string;
  readonly order: number | null;
}

/**
 * 排序用 UTF-16 码元序：跨平台、跨 ICU 版本确定，不用 `localeCompare`。
 * 与 v2 的存量实现一致——理论上的正确不如升级后侧边栏顺序不变。
 */
export function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * 显示顺序：有 order 的按升序在前；没有 order 的排在所有带 order 的之后；
 * 同值（或都没有 order）按目录名码元序比较。
 */
export function compareSheetRefs(a: SheetRef, b: SheetRef): number {
  if (a.order === null && b.order === null) return compareCodeUnits(a.dir, b.dir);
  if (a.order === null) return 1;
  if (b.order === null) return -1;
  if (a.order !== b.order) return a.order - b.order;
  return compareCodeUnits(a.dir, b.dir);
}

/** 目录项是否值得检查成 sheet：只有非点开头的目录。 */
export function isSheetCandidate(entry: StorageEntry): boolean {
  return entry.kind === 'directory' && !entry.name.startsWith('.');
}

/**
 * 收集 sheet 目录名（未排序）。这是"这个目录是不是 sheet"的唯一入口。
 *
 * `entries` 可以传入已列好的目录项，避免同一个目录列两遍。
 */
export async function listSheetDirs(
  storage: Storage,
  dir: string,
  entries?: readonly StorageEntry[],
): Promise<string[]> {
  const listing = entries ?? (await storage.listDir(dir));
  const result: string[] = [];
  for (const entry of listing) {
    if (!isSheetCandidate(entry)) continue;
    const hasData = (await storage.readText(joinPath(dir, entry.name, DATA_FILE))) !== null;
    if (hasData) result.push(entry.name);
  }
  return result;
}
