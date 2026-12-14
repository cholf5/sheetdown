/**
 * sheet 目录的发现与排序。
 *
 * 判定是结构性的：直接子目录、名字不以 `.` 开头、且目录里有 `data.tsv`。
 */
import { joinPath, type Storage } from './storage.js';

export const DATA_FILE = 'data.tsv';
export const META_FILE = 'meta.toml';
export const INDEX_FILE = 'index.sd';

export interface SheetRef {
  readonly dir: string;
  readonly order: number | null;
}

/** 按 UTF-16 码元比较，不用 `localeCompare`（不依赖 ICU / 语言环境）。 */
export function compareCodePoints(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * 显示顺序：有 order 的按升序在前；没有 order 的排在所有带 order 的之后；
 * 同值（或都没有 order）按目录名码点比较。
 */
export function compareSheetRefs(a: SheetRef, b: SheetRef): number {
  if (a.order === null && b.order === null) return compareCodePoints(a.dir, b.dir);
  if (a.order === null) return 1;
  if (b.order === null) return -1;
  if (a.order !== b.order) return a.order - b.order;
  return compareCodePoints(a.dir, b.dir);
}

/** workbook 的直接子目录里，以 `.` 开头的不参与。 */
export function isCandidateDir(name: string): boolean {
  return !name.startsWith('.');
}

/** 列出 sheet 目录名（未排序；排序见 `compareSheetRefs`）。 */
export async function listSheetDirs(storage: Storage, dir: string): Promise<string[]> {
  const entries = await storage.listDir(dir);
  const result: string[] = [];
  for (const entry of entries) {
    if (entry.kind !== 'directory' || !isCandidateDir(entry.name)) continue;
    const hasData = (await storage.readText(joinPath(dir, entry.name, DATA_FILE))) !== null;
    if (hasData) result.push(entry.name);
  }
  return result;
}
