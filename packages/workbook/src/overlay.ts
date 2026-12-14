/**
 * 只读覆盖层：把"拟写出的文件内容"叠在真实存储上。
 *
 * 存在理由只有一个：保存前的 `sd check` 必须跑在**拟写出的字节**上，而 `checkWorkbook` /
 * `openWorkbook` 只会从 `Storage` 读。`withFiles(storage, { 'items/data.tsv': text })` 让它们
 * 看到目标文本，其余文件照旧读磁盘——不用给 `openWorkbook` 加第二条读入路径。
 *
 * 值为 `null` = 这个文件**在拟写出的状态里不存在**（`formula.tsv` 条目删光要删文件）。
 * 没有这个区分，"删掉"就只能假装成"写空文件"，check 会对着一个本该消失的文件报 `formula/empty-file`。
 *
 * 结构动作（新建 / 改名 / 删除）也必须在 check 里成立，否则闸门看到的是"旧目录还在、
 * 新目录不存在"——那是在验一份没人会写出的状态。所以还有一个可选的 `StructureOverlay`：
 * 顶层名字隐藏 / 改名映射对 `listDir` 与读文件**同时**生效。
 *
 * 写操作照旧穿透到底层：保存路径不走这里（保存要拿到真实的写原子性）。
 */
import { joinPath, type Storage } from './storage.js';

/**
 * 结构动作在 check 视角下的样子。
 *
 * - `hidden`：顶层名字（删掉的 sheet、改名后的旧名字）在拟写出的状态里不存在；
 * - `moved`：顶层新名字 → 磁盘上现在的名字（改名）。没被重写的文件按新名字读取时从旧目录读。
 */
export interface StructureOverlay {
  readonly hidden: ReadonlySet<string>;
  readonly moved: ReadonlyMap<string, string>;
}

const TRAILING_SEPARATORS = /[\\/]+$/u;

function trimSeparators(path: string): string {
  return path.replace(TRAILING_SEPARATORS, '');
}

/** `path` 相对 `root` 的部分；不在 `root` 下面（或就是它自己）返回 `null`。 */
function relativeTo(root: string, path: string): string | null {
  const base = trimSeparators(root);
  const target = trimSeparators(path);
  if (target === base) return '';
  const prefix = base.endsWith('/') || base.endsWith('\\') ? base : `${base}/`;
  return target.startsWith(prefix) ? target.slice(prefix.length) : null;
}

function segmentsOf(relative: string): string[] {
  return relative.split('/').filter((segment) => segment.length > 0);
}

/**
 * `files` 的键是**相对 workbook 的路径**（`items/data.tsv`，`/` 分隔），
 * 也可以是完整路径（与传给存储的字符串完全相同）。值为 `null` 表示该文件不存在。
 */
interface StorageEntryLike {
  readonly name: string;
  readonly kind: 'file' | 'directory';
}

export function withFiles(
  storage: Storage,
  dir: string,
  files: ReadonlyMap<string, string | null>,
  structure?: StructureOverlay,
): Storage {
  const byPath = new Map<string, string | null>();
  for (const [file, text] of files) {
    byPath.set(file, text);
    byPath.set(joinPath(dir, ...file.split('/')), text);
  }

  const override = (path: string): { readonly text: string | null } | null => {
    if (!byPath.has(path)) return null;
    return { text: byPath.get(path) ?? null };
  };

  /**
   * 结构动作的路径映射：`null` = 在拟写出的状态里不存在；返回磁盘上现在该读的路径。
   * 只有 `dir` 下面（含 `dir` 自己）的路径参与，父目录之类的探测原样透传。
   */
  const resolveStructure = (path: string): string | null => {
    if (structure === undefined) return path;
    const relative = relativeTo(dir, path);
    if (relative === null) return path;
    if (relative === '') return path;
    const segments = segmentsOf(relative);
    const name = segments[0];
    if (name === undefined) return path;
    if (structure.hidden.has(name)) return null;
    const target = structure.moved.get(name);
    if (target === undefined) return path;
    return segments.length === 1
      ? joinPath(dir, target)
      : joinPath(dir, target, ...segments.slice(1));
  };

  const readText = async (path: string): Promise<string | null> => {
    if (structure === undefined) {
      const found = override(path);
      return found === null ? storage.readText(path) : found.text;
    }
    const mapped = resolveStructure(path);
    if (mapped === null) return null;
    // 拟写出的文本优先按**目标路径**记账；映射过去的旧路径也可能有覆盖项。
    const found = override(path) ?? (mapped === path ? null : override(mapped));
    return found === null ? storage.readText(mapped) : found.text;
  };

  const listDir = async (path: string): Promise<readonly StorageEntryLike[]> => {
    if (structure === undefined) return storage.listDir(path);
    const relative = relativeTo(dir, path);
    if (relative === null) return storage.listDir(path);
    if (relative === '') {
      const entries = [...(await storage.listDir(path))].filter(
        (entry) => !structure.hidden.has(entry.name),
      );
      for (const name of structure.moved.keys()) {
        if (!entries.some((entry) => entry.name === name)) {
          entries.push({ name, kind: 'directory' });
        }
      }
      return entries;
    }
    const segments = segmentsOf(relative);
    const name = segments[0];
    if (name === undefined) return storage.listDir(path);
    if (structure.hidden.has(name)) return [];
    const target = structure.moved.get(name);
    if (target === undefined) return storage.listDir(path);
    return storage.listDir(
      segments.length === 1 ? joinPath(dir, target) : joinPath(dir, target, ...segments.slice(1)),
    );
  };

  const overridden: Storage = {
    listDir,
    readText,
    async writeText(path: string, content: string) {
      return storage.writeText(path, content);
    },
    async createDir(path: string) {
      return storage.createDir(path);
    },
    async rename(from: string, to: string) {
      return storage.rename(from, to);
    },
    async removeFile(path: string) {
      return storage.removeFile(path);
    },
    async removeDir(path: string) {
      return storage.removeDir(path);
    },
  };

  if (storage.readBytes === undefined) return overridden;

  const readBytes = storage.readBytes.bind(storage);
  return {
    ...overridden,
    async readBytes(path: string): Promise<Uint8Array | null> {
      if (structure === undefined) {
        const found = override(path);
        if (found === null) return readBytes(path);
        return found.text === null ? null : new TextEncoder().encode(found.text);
      }
      const mapped = resolveStructure(path);
      if (mapped === null) return null;
      const found = override(path) ?? (mapped === path ? null : override(mapped));
      if (found === null) return readBytes(mapped);
      return found.text === null ? null : new TextEncoder().encode(found.text);
    },
  };
}
