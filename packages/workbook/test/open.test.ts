import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { WorkbookIssue } from '@sheetdown/model';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFileSystemStorage, openWorkbook } from '../src/index.js';

let root: string;
/** workbook 目录之外的临时文件（v1 判定要看同级），用例结束后一起删掉。 */
const external: string[] = [];

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'sheetdown-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  for (const file of external.splice(0)) await rm(file, { force: true });
});

async function write(rel: string, content: string): Promise<void> {
  const file = path.join(root, rel);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content, 'utf8');
}

/** 在 workbook 目录的同级造一个文件（v1 的 `X.sd` 就在这里，不在目录里面）。 */
async function writeSibling(suffix: string, content: string): Promise<string> {
  const file = path.join(path.dirname(root), `${path.basename(root)}${suffix}`);
  await writeFile(file, content, 'utf8');
  external.push(file);
  return file;
}

const codes = (issues: readonly WorkbookIssue[]): string[] => issues.map((issue) => issue.code);
const open = () => openWorkbook(createFileSystemStorage(), root);

describe('正常 workbook', () => {
  it('index.sd + 两个 sheet：没有诊断，按 order 排序，显示名取 meta.name', async () => {
    await write('index.sd', 'version = 2\n');
    await write('items/data.tsv', 'id\tname\n1\t哥布林\n2\t史莱姆\n');
    await write('items/meta.toml', 'version = 2\nname = "道具表"\norder = 1\n');
    await write('monsters/data.tsv', 'id\thp\n1\t50\n');

    const { project, sheets, issues } = await open();

    expect(issues).toEqual([]);
    expect(project.index).toMatchObject({ exists: true, version: 2 });
    expect(sheets.map((sheet) => sheet.dir)).toEqual(['items', 'monsters']);
    expect(sheets[0]?.name).toBe('道具表');
    expect(sheets[1]?.name).toBe('monsters');
    expect(sheets[0]?.data).toHaveLength(3);
    expect(sheets[0]?.meta?.order).toBe(1);
    expect(sheets[1]?.meta).toBeNull();
  });

  it('空 index.sd 是合法的：缺省当 2，但不补写', async () => {
    await write('index.sd', '');
    await write('a/data.tsv', 'x\n');

    const { project, issues } = await open();
    expect(issues).toEqual([]);
    expect(project.index).toMatchObject({ exists: true, version: null, raw: {} });
  });

  it('空目录不是错误，但会提醒没有 sheet', async () => {
    await write('index.sd', 'version = 2\n');
    const { sheets, issues } = await open();
    expect(sheets).toEqual([]);
    expect(codes(issues)).toEqual(['workbook/no-sheets']);
    expect(issues[0]?.level).toBe('warn');
  });
});

describe('index.sd 的问题', () => {
  it('缺少 index.sd', async () => {
    await write('a/data.tsv', 'x\n');
    expect(codes((await open()).issues)).toEqual(['workbook/missing-index']);
  });

  it('目录内部的 *.sd 只是普通文件，不参与判定', async () => {
    await write('game.sd', 'sheets = ["a"]\n');
    await write('index.sd', 'version = 2\n');
    await write('a/data.tsv', 'x\n');
    expect((await open()).issues).toEqual([]);
  });

  it('非法 TOML：带行列，其他 sheet 照常读', async () => {
    await write('index.sd', 'version = \n');
    await write('a/data.tsv', 'x\n');

    const { sheets, issues } = await open();
    expect(codes(issues)).toEqual(['workbook/invalid-index']);
    expect(issues[0]?.file).toBe('index.sd');
    expect(issues[0]?.row).toBeGreaterThan(0);
    expect(sheets.map((sheet) => sheet.dir)).toEqual(['a']);
  });

  it('sheets 数组：不是 v2 语法，进 invalid-index（不是 v1-layout）', async () => {
    await write('index.sd', 'sheets = ["a"]\n');
    await write('a/data.tsv', 'x\n');
    expect(codes((await open()).issues)).toEqual(['workbook/invalid-index']);
  });

  it('file 字段（v2 没有路径语义）', async () => {
    await write('index.sd', 'file = "a.sd"\n');
    await write('a/data.tsv', 'x\n');
    expect(codes((await open()).issues)).toEqual(['workbook/invalid-index']);
  });

  it('未知顶层键：warn，且能继续打开', async () => {
    await write('index.sd', 'version = 2\nowner = "me"\n');
    await write('a/data.tsv', 'x\n');
    const { project, issues } = await open();
    expect(codes(issues)).toEqual(['workbook/unknown-key']);
    expect(project.index.raw).toMatchObject({ owner: 'me' });
  });

  it('高版本：warn，不阻断', async () => {
    await write('index.sd', 'version = 9\n');
    await write('a/data.tsv', 'x\n');
    expect(codes((await open()).issues)).toEqual(['workbook/future-version']);
  });
});

describe('v1 布局', () => {
  it('目标是 .sd 文件：v1-layout', async () => {
    const file = await writeSibling('.sd', 'sheets = ["a"]\n');
    const { issues, sheets } = await openWorkbook(createFileSystemStorage(), file);
    expect(codes(issues)).toEqual(['workbook/v1-layout']);
    expect(issues[0]?.level).toBe('error');
    expect(sheets).toEqual([]);
  });

  it('缺 index.sd 但同级有 X.sd：只报一条 v1-layout 就返回', async () => {
    await writeSibling('.sd', 'sheets = ["a"]\n');
    await write('a/data.tsv', 'x\n');

    const { issues, sheets } = await open();
    expect(codes(issues)).toEqual(['workbook/v1-layout']);
    expect(sheets).toEqual([]);
  });

  it('合法 index.sd + 同级残留 X.sd：legacy-sd-file 是 warn，照常打开', async () => {
    await writeSibling('.sd', 'sheets = ["a"]\n');
    await write('index.sd', 'version = 2\n');
    await write('a/data.tsv', 'x\n');

    const { sheets, issues } = await open();
    expect(codes(issues)).toEqual(['workbook/legacy-sd-file']);
    expect(issues[0]?.level).toBe('warn');
    expect(sheets.map((sheet) => sheet.dir)).toEqual(['a']);
  });
});

describe('sheet 的发现', () => {
  it('点开头目录、没有 data.tsv 的目录都不算 sheet', async () => {
    await write('index.sd', 'version = 2\n');
    await write('.git/HEAD', 'ref\n');
    await write('.trash/old/data.tsv', 'x\n');
    await write('empty/readme.txt', 'x\n');
    await write('ok/data.tsv', 'x\n');

    const { sheets, issues } = await open();
    expect(issues).toEqual([]);
    expect(sheets.map((sheet) => sheet.dir)).toEqual(['ok']);
  });

  it('order 混合时：有 order 的升序在前，其余按码点', async () => {
    await write('index.sd', 'version = 2\n');
    for (const [dir, meta] of [
      ['b', 'order = 2\n'],
      ['a', 'order = 1\n'],
      ['z', 'name = "z"\n'],
      ['c', 'name = "c"\n'],
    ] as const) {
      await write(`${dir}/data.tsv`, 'x\n');
      await write(`${dir}/meta.toml`, meta);
    }

    const { sheets } = await open();
    expect(sheets.map((sheet) => sheet.dir)).toEqual(['a', 'b', 'c', 'z']);
  });
});

describe('sheet 内部的问题不中断整轮读取', () => {
  it('一个 meta.toml 坏了，另一个 sheet 照常读出来', async () => {
    await write('index.sd', 'version = 2\n');
    await write('a/data.tsv', 'x\n');
    await write('a/meta.toml', 'order = "一"\n');
    await write('b/data.tsv', 'y\n');

    const { sheets, issues } = await open();
    expect(codes(issues)).toEqual(['sheet/invalid-meta']);
    expect(issues[0]).toMatchObject({ file: 'a/meta.toml', sheet: 'a', level: 'error' });
    expect(sheets.map((sheet) => sheet.dir)).toEqual(['a', 'b']);
    expect(sheets[0]?.meta).toBeNull();
  });

  it('data.tsv 的转义错误带 sheet 与文件路径', async () => {
    await write('index.sd', 'version = 2\n');
    await write('a/data.tsv', 'x\\q\n');

    const { sheets, issues } = await open();
    expect(codes(issues)).toEqual(['tsv/unknown-escape']);
    expect(issues[0]).toMatchObject({ file: 'a/data.tsv', sheet: 'a', row: 1, column: 1 });
    expect(sheets).toHaveLength(1);
  });

  it('空 meta.toml 不是问题，显示名回落到目录名', async () => {
    await write('index.sd', 'version = 2\n');
    await write('a/data.tsv', 'x\n');
    await write('a/meta.toml', '');

    const { sheets, issues } = await open();
    expect(issues).toEqual([]);
    expect(sheets[0]?.name).toBe('a');
    expect(sheets[0]?.meta?.raw).toEqual({});
  });
});

describe('样式与公式', () => {
  it('style.css：解析 + 检查都接进来，issue 带 file 与 sheet', async () => {
    await write('index.sd', 'version = 2\n');
    await write('a/data.tsv', 'x\ty\nz\tw\n');
    await write('a/style.css', 'A { width: 5 }\n2:3 { width: 100 }\n');

    const { sheets, issues } = await open();
    expect(codes(issues)).toEqual([
      'style/width-min',
      'style/attr-not-allowed',
      'style/selector-out-of-range',
    ]);
    expect(issues.every((issue) => issue.file === 'a/style.css' && issue.sheet === 'a')).toBe(true);
    expect(sheets[0]?.style?.rules).toHaveLength(2);
    expect(sheets[0]?.extent).toEqual({ rows: 2, cols: 2 });
  });

  it('formula.tsv：not-verified 与越界都接进来', async () => {
    await write('index.sd', 'version = 2\n');
    await write('a/data.tsv', 'x\ty\nz\tw\n');
    await write('a/formula.tsv', 'A1\t=1\nB5\t=2\n');

    const { sheets, issues } = await open();
    expect(codes(issues)).toEqual(['formula/not-verified', 'formula/out-of-range']);
    expect(issues.every((issue) => issue.file === 'a/formula.tsv' && issue.sheet === 'a')).toBe(
      true,
    );
    expect(sheets[0]?.formulas).toHaveLength(2);
  });

  it('两个文件都不存在：没有任何 issue', async () => {
    await write('index.sd', 'version = 2\n');
    await write('a/data.tsv', 'x\n');

    const { sheets, issues } = await open();
    expect(issues).toEqual([]);
    expect(sheets[0]?.style).toBeNull();
    expect(sheets[0]?.formulas).toEqual([]);
  });

  it('style.css 的 BOM 也查（file/bom）', async () => {
    await write('index.sd', 'version = 2\n');
    await write('a/data.tsv', 'x\n');
    await write('a/style.css', '\uFEFFA { bold }\n');

    const { issues } = await open();
    expect(codes(issues)).toEqual(['file/bom']);
    expect(issues[0]?.file).toBe('a/style.css');
  });

  it('一个 sheet 的样式坏了，不中断其他 sheet', async () => {
    await write('index.sd', 'version = 2\n');
    await write('a/data.tsv', 'x\n');
    await write('a/style.css', 'A { \n');
    await write('b/data.tsv', 'y\n');
    await write('b/style.css', 'A { bold }\n');

    const { sheets, issues } = await open();
    expect(codes(issues)).toEqual(['style/invalid-css']);
    expect(sheets.map((sheet) => sheet.dir)).toEqual(['a', 'b']);
    expect(sheets[1]?.style?.rules).toHaveLength(1);
  });
});

describe('公式的 error 不影响读入', () => {
  it('重复坐标：两条都留在 formulas 里', async () => {
    await write('index.sd', 'version = 2\n');
    await write('a/data.tsv', 'x\n');
    await write('a/formula.tsv', 'A1\t=1\nA1\t=2\n');

    const { sheets, issues } = await open();
    expect(codes(issues)).toEqual(['formula/duplicate-coord', 'formula/not-verified']);
    expect(sheets[0]?.formulas).toHaveLength(2);
  });
});
