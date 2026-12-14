import { describe, expect, it } from 'vitest';
import { compareCodeUnits, compareSheetRefs, listSheetDirs } from '../src/index.js';
import { memoryStorage } from './helpers.js';

describe('listSheetDirs', () => {
  it('只认直接子目录、且目录里有 data.tsv', async () => {
    const storage = memoryStorage({
      'index.sd': 'version = 2\n',
      'items/data.tsv': 'id\n1\n',
      'empty/readme.txt': 'no data here',
      'notasheet.txt': 'x',
      'items/nested/data.tsv': 'nested 不算 sheet',
    });
    expect((await listSheetDirs(storage, '')).sort()).toEqual(['items']);
  });

  it('传入已列好的 entries 时不再列一次目录', async () => {
    const storage = memoryStorage({ 'items/data.tsv': 'x' });
    const entries = await storage.listDir('');
    const noListing = {
      ...storage,
      listDir: async () => {
        throw new Error('不该再列目录');
      },
    };
    expect(await listSheetDirs(noListing, '', entries)).toEqual(['items']);
  });

  it('以 . 开头的目录不参与', async () => {
    const storage = memoryStorage({
      '.git/data.tsv': 'x',
      '.trash/old/data.tsv': 'x',
      'ok/data.tsv': 'y',
    });
    expect(await listSheetDirs(storage, '')).toEqual(['ok']);
  });
});

describe('排序', () => {
  it('有 order 的按升序在前', () => {
    const refs = [
      { dir: 'c', order: 2 },
      { dir: 'a', order: 1 },
      { dir: 'b', order: 1 },
    ];
    expect(refs.sort(compareSheetRefs).map((r) => r.dir)).toEqual(['a', 'b', 'c']);
  });

  it('没有 order 的排在所有带 order 的之后', () => {
    const refs = [
      { dir: 'z', order: null },
      { dir: 'a', order: 5 },
      { dir: 'b', order: null },
    ];
    expect(refs.sort(compareSheetRefs).map((r) => r.dir)).toEqual(['a', 'b', 'z']);
  });

  it('同值或都无 order 时按 UTF-16 码元序比较，不用 localeCompare', () => {
    // 码元：'Z' = 0x5A < 'a' = 0x61，localeCompare 会给出相反的“语言顺序”
    expect(compareCodeUnits('Z', 'a')).toBe(-1);
    const refs = [
      { dir: 'a', order: null },
      { dir: 'Z', order: null },
    ];
    expect(refs.sort(compareSheetRefs).map((r) => r.dir)).toEqual(['Z', 'a']);
  });
});
