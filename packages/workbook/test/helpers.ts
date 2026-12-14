import type { Storage, StorageEntry } from '../src/index.js';

/**
 * 内存存储：用「路径 → 内容」的扁平表模拟目录树，给 workbook 的逻辑测试用。
 */
export function memoryStorage(files: Record<string, string>): Storage {
  const fileMap = new Map(Object.entries(files));
  const dirs = new Set<string>(['']);

  for (const key of fileMap.keys()) {
    const parts = key.split('/');
    for (let i = 1; i < parts.length; i += 1) dirs.add(parts.slice(0, i).join('/'));
  }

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

    async writeText(file: string, content: string): Promise<void> {
      fileMap.set(file, content);
    },
  };
}
