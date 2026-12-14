import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFileSystemStorage } from '../src/index.js';

let root: string;
const storage = createFileSystemStorage();

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'sheetdown-fs-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const leftovers = async (dir: string): Promise<string[]> =>
  (await readdir(dir)).filter((name) => name.includes('sheetdown-tmp'));

describe('Storage.writeText：原子写', () => {
  it('写成功：父目录自动建、旧内容被完整替换、不留临时文件', async () => {
    const file = path.join(root, 'items', 'data.tsv');

    await storage.writeText(file, 'old\n');
    await storage.writeText(file, 'id\tname\n1\t哥布林\n');

    expect(await readFile(file, 'utf8')).toBe('id\tname\n1\t哥布林\n');
    expect(await leftovers(path.join(root, 'items'))).toEqual([]);
  });

  it('写失败：目标路径原样、邻居字节不变、不留半截内容与临时文件', async () => {
    const dir = path.join(root, 'items');
    await storage.writeText(path.join(dir, 'data.tsv'), 'keep\n');

    // 让 rename 无法覆盖目标：目标位置上是个非空目录（三个平台都会失败）。
    // 这是唯一可移植的"写到一半必失败"注入点；它走的正是临时文件写完之后的那一步。
    const blocked = path.join(dir, 'style.css');
    await mkdir(path.join(blocked, 'sub'), { recursive: true });
    await writeFile(path.join(blocked, 'sub', 'mark'), 'x', 'utf8');

    await expect(storage.writeText(blocked, 'A1 { bold }\n')).rejects.toThrow();

    // 目标路径没有变成半截文件，里面的东西一个字节没动
    expect(await readFile(path.join(blocked, 'sub', 'mark'), 'utf8')).toBe('x');
    // 邻居也没被牵连（data.tsv 还是旧内容）
    expect(await readFile(path.join(dir, 'data.tsv'), 'utf8')).toBe('keep\n');
    // 失败要回到"什么都没发生"：临时文件不留在磁盘上
    expect(await leftovers(dir)).toEqual([]);
  });
});
