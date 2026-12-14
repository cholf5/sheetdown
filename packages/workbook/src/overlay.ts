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
 * 写操作照旧穿透到底层：保存路径不走这里（保存要拿到真实的写原子性）。
 */
import { joinPath, type Storage } from './storage.js';

/**
 * `files` 的键是**相对 workbook 的路径**（`items/data.tsv`，`/` 分隔），
 * 也可以是完整路径（与传给存储的字符串完全相同）。值为 `null` 表示该文件不存在。
 */
export function withFiles(
  storage: Storage,
  dir: string,
  files: ReadonlyMap<string, string | null>,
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

  const overridden: Storage = {
    async listDir(path: string) {
      return storage.listDir(path);
    },
    async readText(path: string) {
      const found = override(path);
      return found === null ? storage.readText(path) : found.text;
    },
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
    async readBytes(path: string) {
      const found = override(path);
      if (found === null) return readBytes(path);
      return found.text === null ? null : new TextEncoder().encode(found.text);
    },
  };
}
