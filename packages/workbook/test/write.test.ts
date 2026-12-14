import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Cell, SheetData } from '@sheetdown/model';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createFileSystemStorage,
  openWorkbook,
  type Storage,
  sheetNameProblem,
  WriteWorkbookError,
  writeWorkbook,
} from '../src/index.js';
import { memoryStorage } from './helpers.js';

const cell = (value: string): Cell => ({ kind: 'text', value });
const table = (...rows: string[][]): SheetData => rows.map((row) => row.map(cell));

describe('sheetNameProblem', () => {
  it('非法名字直接拒，不转义不改名', () => {
    for (const name of [
      '',
      'a/b',
      'a\\b',
      'CON',
      'nul',
      'com1',
      'aux.txt',
      ' name',
      'name ',
      'name.',
      '.name',
      'a\u0001b',
    ]) {
      expect(sheetNameProblem(name)).not.toBeNull();
    }
  });

  it('正常名字放行（含中文与空格在中间）', () => {
    for (const name of ['Heroes', '道具表', 'my sheet', 'A1']) {
      expect(sheetNameProblem(name)).toBeNull();
    }
  });
});

describe('writeWorkbook：写出来能被读回', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'sheetdown-write-'));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('写 index.sd + data.tsv，openWorkbook 读回逐格一致', async () => {
    const target = path.join(root, 'demo');
    const storage = createFileSystemStorage();

    const result = await writeWorkbook(storage, target, {
      sheets: [
        { name: 'Heroes', rows: table(['id', 'name'], ['1', '哥布林']) },
        { name: '道具表', rows: table(['id']) },
      ],
    });

    expect(result.written).toEqual(['index.sd', 'Heroes/data.tsv', '道具表/data.tsv']);

    const opened = await openWorkbook(storage, target);
    expect(opened.issues).toEqual([]);
    expect(opened.project.index.version).toBe(2);
    const heroes = opened.sheets.find((sheet) => sheet.dir === 'Heroes');
    expect(heroes?.data).toEqual(table(['id', 'name'], ['1', '哥布林']));
    expect(opened.sheets.map((sheet) => sheet.dir).sort()).toEqual(['Heroes', '道具表']);
  });

  it('给了 meta 就写 meta.toml', async () => {
    const target = path.join(root, 'demo');
    const storage = createFileSystemStorage();

    await writeWorkbook(storage, target, {
      sheets: [
        {
          name: 'Heroes',
          rows: table(['id']),
          meta: {
            version: 2,
            name: '英雄表',
            order: null,
            freezeRows: null,
            freezeCols: null,
            raw: { version: 2, name: '英雄表' },
          },
        },
      ],
    });

    expect((await openWorkbook(storage, target)).sheets[0]?.name).toBe('英雄表');
  });

  it('目标存在但为空 → 允许', async () => {
    const target = path.join(root, 'empty');
    await mkdir(target);
    await writeWorkbook(createFileSystemStorage(), target, {
      sheets: [{ name: 'A', rows: table(['x']) }],
    });
    expect((await openWorkbook(createFileSystemStorage(), target)).sheets).toHaveLength(1);
  });

  it('目标非空 → 拒绝，且一个文件也不写', async () => {
    const target = path.join(root, 'taken');
    await mkdir(target);
    await writeFile(path.join(target, 'keep.txt'), 'x', 'utf8');

    await expect(
      writeWorkbook(createFileSystemStorage(), target, {
        sheets: [{ name: 'A', rows: table(['x']) }],
      }),
    ).rejects.toMatchObject({ code: 'target-not-empty' });
    expect(await readdir(target)).toEqual(['keep.txt']);
  });

  it('按 sheet 名建目录；名字非法时一个字节也不写', async () => {
    const target = path.join(root, 'bad');
    await expect(
      writeWorkbook(createFileSystemStorage(), target, {
        sheets: [{ name: 'a/b', rows: table(['x']) }],
      }),
    ).rejects.toBeInstanceOf(WriteWorkbookError);
    await expect(readdir(path.join(root))).resolves.not.toContain('bad');
    expect(await readdir(root)).toEqual([]);
  });

  it('重复 sheet 名被拒', async () => {
    await expect(
      writeWorkbook(createFileSystemStorage(), path.join(root, 'dup'), {
        sheets: [
          { name: 'A', rows: table(['x']) },
          { name: 'A', rows: table(['y']) },
        ],
      }),
    ).rejects.toMatchObject({ code: 'duplicate-sheet-name' });
  });
});

describe('writeWorkbook：空 workbook（只有 index.sd）视同空目录', () => {
  it('sd init 的产物可以直接导入：index.sd 一个字节不改，也不进 written', async () => {
    const base = memoryStorage({ 'demo/index.sd': '' });

    const result = await writeWorkbook(base, 'demo', {
      sheets: [{ name: 'A', rows: [[cell('x')]] }],
    });

    expect(result.written).toEqual(['A/data.tsv']);
    expect(await base.readText('demo/index.sd')).toBe('');
    expect(await base.readText('demo/A/data.tsv')).toBe('x\n');
  });

  it('未知键与 v3 都原样保留（导入不是 fmt，也不是降级）', async () => {
    const original = 'version = 3\nsheet_path = "x"\n';
    const base = memoryStorage({ 'demo/index.sd': original });

    await writeWorkbook(base, 'demo', { sheets: [{ name: 'A', rows: [[cell('x')]] }] });

    expect(await base.readText('demo/index.sd')).toBe(original);
  });

  it('index.sd 读不出来 → 拒绝（target-invalid-index），一个字节不写', async () => {
    const base = memoryStorage({ 'demo/index.sd': 'sheets = []\n' });

    await expect(
      writeWorkbook(base, 'demo', { sheets: [{ name: 'A', rows: [[cell('x')]] }] }),
    ).rejects.toMatchObject({ code: 'target-invalid-index' });
    expect(await base.readText('demo/index.sd')).toBe('sheets = []\n');
    expect(await base.readText('demo/A/data.tsv')).toBeNull();
  });

  it('多任何一个文件（含 .gitignore、.trash/）就不算空 workbook', async () => {
    for (const extra of ['demo/notes.txt', 'demo/.gitignore', 'demo/.trash/x/data.tsv']) {
      const base = memoryStorage({ 'demo/index.sd': 'version = 2\n', [extra]: 'x' });
      await expect(
        writeWorkbook(base, 'demo', { sheets: [{ name: 'A', rows: [[cell('x')]] }] }),
      ).rejects.toMatchObject({ code: 'target-not-empty' });
      expect(await base.readText('demo/A/data.tsv')).toBeNull();
    }
  });
});

describe('writeWorkbook：不允许半成品', () => {
  it('目标存在且为空 + 中途失败 → 目录还在，但里面一个文件不剩', async () => {
    const base = memoryStorage();
    await base.createDir('demo');
    let writes = 0;
    const failing: Storage = {
      ...base,
      async writeText(file, content) {
        writes += 1;
        if (writes === 3) throw new Error('模拟磁盘写失败');
        return base.writeText(file, content);
      },
    };

    await expect(
      writeWorkbook(failing, 'demo', {
        sheets: [
          { name: 'A', rows: [[cell('x')]] },
          { name: 'B', rows: [[cell('y')]] },
        ],
      }),
    ).rejects.toThrow('模拟磁盘写失败');

    const entries = await base.listDir('demo');
    // 目录本身留着，里面没有这次写的文件（空 sheet 目录可以只剩目录）
    expect(entries.every((entry) => entry.kind === 'directory')).toBe(true);
    expect(await base.readText('demo/index.sd')).toBeNull();
    expect(await base.readText('demo/A/data.tsv')).toBeNull();
    // 也没有临时目录
    expect((await base.listDir('')).map((entry) => entry.name)).toEqual(['demo']);
  });

  it('中途某个文件写失败 → 目标不出现、临时目录也不留', async () => {
    const base = memoryStorage();
    let writes = 0;
    const failing: Storage = {
      ...base,
      async writeText(file, content) {
        writes += 1;
        if (writes === 3) throw new Error('模拟磁盘写失败');
        return base.writeText(file, content);
      },
    };

    await expect(
      writeWorkbook(failing, 'demo', {
        sheets: [
          { name: 'A', rows: [[cell('x')]] },
          { name: 'B', rows: [[cell('y')]] },
        ],
      }),
    ).rejects.toThrow('模拟磁盘写失败');

    // 根目录里既没有 demo，也没有 *.sheetdown-tmp-*
    expect(await base.listDir('')).toEqual([]);
  });
});
