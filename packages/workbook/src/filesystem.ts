/**
 * 基于 Node `fs` 的存储实现。这是适配器，格式层本身不依赖它。
 *
 * `writeText` 是原子写：同目录临时文件 → `rename` 覆盖。rename 在同一文件系统内是原子的，
 * 所以目标要么是旧内容、要么是完整的新内容，永远不会是半截。
 */
import { cp, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Storage, StorageEntry } from './storage.js';

function temporaryFileFor(file: string): string {
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  return `${file}.sheetdown-tmp-${suffix}`;
}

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

    async readBytes(file: string): Promise<Uint8Array | null> {
      try {
        // 不用 `readFile(file, 'utf8')`：那会把非法 UTF-8 换成 U+FFFD，字节就没了。
        return await readFile(file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
    },

    async writeText(file: string, content: string): Promise<void> {
      await mkdir(path.dirname(file), { recursive: true });
      const temporary = temporaryFileFor(file);
      try {
        await writeFile(temporary, content, 'utf8');
        await rename(temporary, file);
      } catch (error) {
        // 失败不留垃圾：目标还没被换掉，临时文件删掉就回到"什么都没发生"。
        await rm(temporary, { force: true }).catch(() => undefined);
        throw error;
      }
    },

    async createDir(dir: string): Promise<void> {
      await mkdir(dir, { recursive: true });
    },

    async rename(from: string, to: string): Promise<void> {
      await rename(from, to);
    },

    async copyDir(from: string, to: string): Promise<void> {
      // 目标必须是新路径：`cp` 默认不覆盖已有条目，这里显式钉住，
      // 免得将来 node 默认值变了，更新流程把一份旧副本混进来。
      await cp(from, to, { recursive: true, errorOnExist: true, force: false });
    },

    async removeFile(file: string): Promise<void> {
      await rm(file, { force: true });
    },

    async removeDir(dir: string): Promise<void> {
      await rm(dir, { recursive: true, force: true });
    },
  };
}
