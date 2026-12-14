/**
 * 只读覆盖层：把"拟写出的文件内容"叠在真实存储上。
 *
 * 存在理由只有一个：保存前的 `sd check` 必须跑在**拟写出的字节**上，而 `checkWorkbook` /
 * `openWorkbook` 只会从 `Storage` 读。`withFiles(storage, { 'items/data.tsv': text })` 让它们
 * 看到目标文本，其余文件照旧读磁盘——不用给 `openWorkbook` 加第二条读入路径。
 *
 * 写操作照旧穿透到底层：保存路径不走这里（保存要拿到真实的写原子性）。
 */
import { joinPath, type Storage } from './storage.js';

/**
 * `files` 的键是**相对 workbook 的路径**（`items/data.tsv`，`/` 分隔），
 * 也可以是完整路径（与传给存储的字符串完全相同）。
 */
export function withFiles(
  storage: Storage,
  dir: string,
  files: ReadonlyMap<string, string>,
): Storage {
  const byPath = new Map<string, string>();
  for (const [file, text] of files) {
    byPath.set(file, text);
    byPath.set(joinPath(dir, ...file.split('/')), text);
  }

  const override = (path: string): string | undefined => byPath.get(path);

  const overridden: Storage = {
    async listDir(path: string) {
      return storage.listDir(path);
    },
    async readText(path: string) {
      const text = override(path);
      return text === undefined ? storage.readText(path) : text;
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
      const text = override(path);
      return text === undefined ? readBytes(path) : new TextEncoder().encode(text);
    },
  };
}
