/**
 * 基于 Node `fs` 的存储实现。这是适配器，格式层本身不依赖它。
 */
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Storage, StorageEntry } from './storage.js';

export function createFileSystemStorage(): Storage {
  return {
    async listDir(dir: string): Promise<readonly StorageEntry[]> {
      const entries = await readdir(dir, { withFileTypes: true });
      return entries.map((entry) => ({
        name: entry.name,
        kind: entry.isDirectory() ? 'directory' : 'file',
      }));
    },

    async readText(file: string): Promise<string | null> {
      try {
        return await readFile(file, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
    },

    async writeText(file: string, content: string): Promise<void> {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, content, 'utf8');
    },

    async createDir(dir: string): Promise<void> {
      await mkdir(dir, { recursive: true });
    },

    async rename(from: string, to: string): Promise<void> {
      await rename(from, to);
    },

    async removeFile(file: string): Promise<void> {
      await rm(file, { force: true });
    },

    async removeDir(dir: string): Promise<void> {
      await rm(dir, { recursive: true, force: true });
    },
  };
}
