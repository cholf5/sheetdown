import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createFileSystemStorage, openWorkbook } from '@sheetdown/workbook';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CreateWorkbookError, createWorkbookDir } from '../src/main/new-workbook.js';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'sheetdown-new-workbook-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function exists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

async function failingCode(target: string): Promise<string> {
  try {
    await createWorkbookDir(target);
  } catch (error) {
    expect(error).toBeInstanceOf(CreateWorkbookError);
    return (error as CreateWorkbookError).code;
  }
  throw new Error('应该失败但成功了');
}

describe('createWorkbookDir：目录语义', () => {
  it('目标不存在：建目录、只写 index.sd、读回来是 0 张表', async () => {
    const target = path.join(root, 'untitled');
    const dir = await createWorkbookDir(target);
    expect(dir).toBe(target);

    expect((await readdir(target)).sort()).toEqual(['index.sd']);
    expect(await readFile(path.join(target, 'index.sd'), 'utf8')).toBe('version = 2\n');

    const opened = await openWorkbook(createFileSystemStorage(), target);
    expect(opened.sheets).toEqual([]);
  });

  it('目标已存在且是空目录：允许（与 sd init 同口径）', async () => {
    const target = path.join(root, 'empty-dir');
    await mkdir(target);
    await createWorkbookDir(target);

    expect((await readdir(target)).sort()).toEqual(['index.sd']);
  });

  it('目标非空：拒，且一个字节都不写', async () => {
    const target = path.join(root, 'occupied');
    await mkdir(target);
    await writeFile(path.join(target, 'keep.txt'), 'keep', 'utf8');

    expect(await failingCode(target)).toBe('target-not-empty');
    expect(await readdir(target)).toEqual(['keep.txt']);
    expect((await readFile(path.join(target, 'keep.txt'), 'utf8')) === 'keep').toBe(true);
    expect(await exists(path.join(target, 'index.sd'))).toBe(false);
  });

  it('目标是一个文件：拒，原字节不变', async () => {
    const target = path.join(root, 'notes.txt');
    await writeFile(target, 'original', 'utf8');

    expect(await failingCode(target)).toBe('target-is-file');
    expect(await readFile(target, 'utf8')).toBe('original');
  });

  it('名字不合法（保留名 / 首尾空格 / 点开头）直接拒，不碰磁盘', async () => {
    expect(await failingCode(path.join(root, 'CON'))).toBe('invalid-name');
    expect(await failingCode(path.join(root, ' pad'))).toBe('invalid-name');
    expect(await failingCode(path.join(root, '.hidden'))).toBe('invalid-name');
    expect(await exists(path.join(root, 'CON'))).toBe(false);
    expect(await exists(path.join(root, '.hidden'))).toBe(false);
  });

  it('尾部分隔符被去掉：返回的路径就是 workbook 目录', async () => {
    const target = path.join(root, 'trailing');
    const dir = await createWorkbookDir(`${target}${path.sep}`);
    expect(dir).toBe(target);
    expect((await readdir(target)).sort()).toEqual(['index.sd']);
  });
});
