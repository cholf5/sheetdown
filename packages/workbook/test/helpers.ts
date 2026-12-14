import type { Storage, StorageEntry } from '../src/index.js';

/**
 * 内存存储：用「路径 → 内容」的扁平表模拟目录树。
 *
 * 支持 createDir / rename / removeDir，够测"临时目录 → 一次性 rename"的写入路径。
 */
export function memoryStorage(files: Record<string, string> = {}): Storage {
  const fileMap = new Map(Object.entries(files));
  const dirs = new Set<string>(['']);

  const addParents = (file: string): void => {
    const parts = file.split('/');
    for (let i = 1; i < parts.length; i += 1) dirs.add(parts.slice(0, i).join('/'));
  };
  for (const key of fileMap.keys()) addParents(key);

  const under = (path: string, candidate: string): boolean =>
    candidate === path || candidate.startsWith(`${path}/`);

  return {
    async listDir(dir: string): Promise<readonly StorageEntry[]> {
      if (!dirs.has(dir)) throw new Error(`目录不存在：${dir}`);
      const prefix = dir === '' ? '' : `${dir}/`;
      const found = new Map<string, 'file' | 'directory'>();

      for (const candidate of dirs) {
        if (candidate === '' || !candidate.startsWith(prefix)) continue;
        const rest = candidate.slice(prefix.length);
        if (rest.length > 0 && !rest.includes('/')) found.set(rest, 'directory');
      }
      for (const candidate of fileMap.keys()) {
        if (!candidate.startsWith(prefix)) continue;
        const rest = candidate.slice(prefix.length);
        if (rest.length > 0 && !rest.includes('/')) found.set(rest, 'file');
      }

      return [...found].map(([name, kind]) => ({ name, kind }));
    },

    async readText(file: string): Promise<string | null> {
      return fileMap.get(file) ?? null;
    },

    async readBytes(file: string): Promise<Uint8Array | null> {
      const text = fileMap.get(file);
      return text === undefined ? null : new TextEncoder().encode(text);
    },

    async writeText(file: string, content: string): Promise<void> {
      fileMap.set(file, content);
      addParents(file);
    },

    async createDir(dir: string): Promise<void> {
      if (dir === '') return;
      dirs.add(dir);
      const parts = dir.split('/');
      for (let i = 1; i < parts.length; i += 1) dirs.add(parts.slice(0, i).join('/'));
    },

    async rename(from: string, to: string): Promise<void> {
      const moved: [string, string][] = [];
      for (const [file, content] of [...fileMap]) {
        if (!under(from, file)) continue;
        fileMap.delete(file);
        moved.push([`${to}${file.slice(from.length)}`, content]);
      }
      for (const [file, content] of moved) {
        fileMap.set(file, content);
        addParents(file);
      }

      const movedDirs: string[] = [];
      for (const dir of [...dirs]) {
        if (dir === '' || !under(from, dir)) continue;
        dirs.delete(dir);
        movedDirs.push(`${to}${dir.slice(from.length)}`);
      }
      for (const dir of movedDirs) dirs.add(dir);
      dirs.add(to);
      addParents(to);
    },

    async removeFile(file: string): Promise<void> {
      fileMap.delete(file);
    },

    async removeDir(path: string): Promise<void> {
      for (const file of [...fileMap.keys()]) {
        if (under(path, file)) fileMap.delete(file);
      }
      for (const dir of [...dirs]) {
        if (dir !== '' && under(path, dir)) dirs.delete(dir);
      }
    },
  };
}
