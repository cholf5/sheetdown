import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { importXlsxFile } from '@sheetdown/xlsx';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { run } from '../src/index.js';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'sheetdown-export-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function capture() {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    io: {
      stdout: (text: string) => stdout.push(text),
      stderr: (text: string) => stderr.push(text),
    },
    stdout: () => stdout.join(''),
    stderr: () => stderr.join(''),
  };
}

async function sd(args: readonly string[]) {
  const captured = capture();
  const code = await run(args, captured.io);
  return { code, out: captured.stdout(), err: captured.stderr() };
}

/** 用 import 造一个合法 workbook，作为导出的源。 */
async function makeWorkbook(name = 'wb'): Promise<string> {
  // 先手写一个最小 xlsx，再让 sd import 写目录——这样源一定合法且不依赖内部 API
  const source = path.join(root, 'seed.xlsx');
  const { exportXlsx } = await import('@sheetdown/xlsx');
  const bytes = await exportXlsx({
    sheets: [
      {
        name: 'Heroes',
        rows: [
          [
            { kind: 'text', value: 'id' },
            { kind: 'text', value: 'name' },
            { kind: 'text', value: 'score' },
          ],
          [
            { kind: 'number', literal: '1' },
            { kind: 'text', value: '哥布林' },
            { kind: 'text', value: '007' },
          ],
        ],
      },
      { name: '道具表', rows: [[{ kind: 'text', value: 'id' }]] },
    ],
  });
  await writeFile(source, bytes);

  const dir = path.join(root, name);
  const imported = await sd(['import', source, dir]);
  expect(imported.code).toBe(0);
  return dir;
}

describe('sd export', () => {
  it('目录 → xlsx：写出文件、打印 sheet，导出的值能读回来', async () => {
    const dir = await makeWorkbook();
    const output = path.join(root, 'out.xlsx');

    const result = await sd(['export', dir, output]);

    expect(result.code).toBe(0);
    expect(result.out).toContain('已导出 2 个 sheet');
    expect(result.out).toContain('Heroes  2 行 × 3 列');

    const readBack = await importXlsxFile(output);
    expect(readBack.sheets.map((sheet) => sheet.name)).toEqual(['Heroes', '道具表']);
    expect(readBack.sheets[0]?.rows[1]).toEqual([
      { kind: 'number', literal: '1' },
      { kind: 'text', value: '哥布林' },
      { kind: 'text', value: '007' },
    ]);
  });

  it('源有 error 就不导：退出码 1，且不产生输出文件', async () => {
    const dir = await makeWorkbook();
    // 把 data.tsv 改坏：落单的反斜杠是 error（只拦写回、不吞读入，所以检查会报）
    const dataFile = path.join(dir, 'Heroes', 'data.tsv');
    const original = await readFile(dataFile, 'utf8');
    await writeFile(dataFile, `${original}孤儿转义\\`);
    const output = path.join(root, 'never.xlsx');

    const result = await sd(['export', dir, output]);

    expect(result.code).toBe(1);
    expect(result.err).toContain('不导出');
    await expect(readFile(output)).rejects.toThrow();
  });

  it('输出已存在默认拒绝，内容不动；--force 才覆盖', async () => {
    const dir = await makeWorkbook();
    const output = path.join(root, 'out.xlsx');
    await writeFile(output, 'existing');

    const refused = await sd(['export', dir, output]);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain('--force');
    expect(await readFile(output, 'utf8')).toBe('existing');

    const forced = await sd(['export', dir, output, '--force']);
    expect(forced.code).toBe(0);
    expect((await readFile(output)).subarray(0, 2).toString()).toBe('PK');
  });

  it('sheet 名不合 Excel 规则时明确失败，不留半成品', async () => {
    const dir = await makeWorkbook();
    // 目录名就是 sheet 名：造一个 32 字符的目录名
    const longName = 'a'.repeat(32);
    const imported = await sd(['import', path.join(root, 'seed.xlsx'), path.join(root, 'long')]);
    expect(imported.code).toBe(0);
    const { rename } = await import('node:fs/promises');
    await rename(path.join(root, 'long', '道具表'), path.join(root, 'long', longName));
    // 同步 index.sd（order 里只写了名字，删掉就行，少了也能开）
    void dir;

    const output = path.join(root, 'bad.xlsx');
    const result = await sd(['export', path.join(root, 'long'), output]);
    expect(result.code).toBe(1);
    expect(result.err).toContain('超过 31 字符');
    await expect(readFile(output)).rejects.toThrow();
  });

  it('用法错一律 2：参数数量、源不是目录、输出是目录、export 不接受 --json', async () => {
    const dir = await makeWorkbook();

    expect((await sd(['export', dir])).code).toBe(2);
    expect(
      (await sd(['export', path.join(root, 'seed.xlsx'), path.join(root, 'x.xlsx')])).code,
    ).toBe(2);
    expect((await sd(['export', dir, dir])).code).toBe(2);
    expect((await sd(['export', dir, path.join(root, 'y.xlsx'), '--json'])).code).toBe(2);
  });
});

describe('完整往返：xlsx → 目录 → xlsx', () => {
  it('值、表名、公式条数与坐标都不变；目录里有 formula.tsv', async () => {
    const source = path.join(root, 'rt.xlsx');
    const bytes = await (await import('@sheetdown/xlsx')).exportXlsx({
      sheets: [
        {
          name: 'Heroes',
          rows: [
            [
              { kind: 'text', value: 'id' },
              { kind: 'text', value: 'name' },
              { kind: 'text', value: 'score' },
            ],
            [
              { kind: 'number', literal: '1' },
              { kind: 'text', value: '哥布林' },
              { kind: 'text', value: '007' },
            ],
            [
              { kind: 'number', literal: '2' },
              { kind: 'text', value: '史莱姆' },
              { kind: 'number', literal: '4' },
            ],
          ],
          formulas: [{ coordinate: { row: 3, col: 3 }, source: '=A3*2' }],
        },
      ],
    });
    await writeFile(source, bytes);

    const dir = path.join(root, 'rt');
    expect((await sd(['import', source, dir])).code).toBe(0);
    expect(await readFile(path.join(dir, 'Heroes', 'formula.tsv'), 'utf8')).toContain('=A3*2');

    const back = path.join(root, 'rt-back.xlsx');
    expect((await sd(['export', dir, back])).code).toBe(0);

    const first = await importXlsxFile(source);
    const second = await importXlsxFile(back);
    expect(second.sheets.map((sheet) => sheet.name)).toEqual(['Heroes']);
    expect(second.sheets[0]?.rows).toEqual(first.sheets[0]?.rows);
    expect(second.sheets[0]?.formulas).toEqual([
      { coordinate: { row: 3, col: 3 }, source: '=A3*2' },
    ]);
  });
});
