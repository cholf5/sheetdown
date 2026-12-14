import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { run } from '../src/index.js';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'sheetdown-import-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function makeXlsx(fill: (workbook: ExcelJS.Workbook) => void): Promise<string> {
  const workbook = new ExcelJS.Workbook();
  fill(workbook);
  const file = path.join(root, 'source.xlsx');
  await writeFile(file, Buffer.from(await workbook.xlsx.writeBuffer()));
  return file;
}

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

describe('sd import', () => {
  it('xlsx → 目录，人读输出写了哪些 sheet 与丢弃摘要', async () => {
    const source = await makeXlsx((workbook) => {
      const sheet = workbook.addWorksheet('Heroes');
      sheet.addRow(['id', 'name']);
      sheet.addRow([1, '哥布林']);
      sheet.getCell('A1').font = { bold: true };
    });
    const target = path.join(root, 'demo');

    const { code, out, err } = await sd(['import', source, target]);
    expect(code).toBe(0);
    expect(err).toBe('');
    expect(out).toContain(`已写入 ${target}`);
    expect(out).toContain('Heroes  2 行 × 2 列');
    // 丢弃报告走 stdout，且能数清条数
    expect(out).toContain('丢弃报告（共 1 条）');
    expect(out).toContain('样式');

    expect((await readdir(target)).sort()).toEqual(['Heroes', 'index.sd']);
    // 写出来的目录能被 sd check 认得
    const checked = await sd(['check', target]);
    expect(checked.code).toBe(0);
  });

  it('目标非空 → 退出码 1，一个文件也不动', async () => {
    const source = await makeXlsx((workbook) => {
      workbook.addWorksheet('A').addRow(['x']);
    });
    const target = path.join(root, 'taken');
    await mkdir(target);
    await writeFile(path.join(target, 'keep.txt'), 'x', 'utf8');

    const { code, err } = await sd(['import', source, target]);
    expect(code).toBe(1);
    expect(err).toContain('非空');
    expect(await readdir(target)).toEqual(['keep.txt']);
  });

  it('sd init 建的空 workbook 可以直接导入（只有 index.sd 不算非空）', async () => {
    const source = await makeXlsx((workbook) => {
      const sheet = workbook.addWorksheet('Heroes');
      sheet.addRow(['id', 'name']);
      sheet.addRow([1, '哥布林']);
    });
    const target = path.join(root, 'demo');

    expect((await sd(['init', target])).code).toBe(0);
    expect(await readFile(path.join(target, 'index.sd'), 'utf8')).toBe('version = 2\n');

    const { code, err } = await sd(['import', source, target]);
    expect(code).toBe(0);
    expect(err).toBe('');
    expect(await readdir(target)).toEqual(['Heroes', 'index.sd']);
    // index.sd 还是 init 写的那份字节（导入不重写它）
    expect(await readFile(path.join(target, 'index.sd'), 'utf8')).toBe('version = 2\n');
    expect((await sd(['check', target])).code).toBe(0);
  });

  it('空 workbook 里多一个文件 → 仍然拒绝，且一个字节没写', async () => {
    const source = await makeXlsx((workbook) => {
      workbook.addWorksheet('Heroes').addRow(['x']);
    });
    const target = path.join(root, 'demo');
    await sd(['init', target]);
    await writeFile(path.join(target, 'notes.txt'), 'x', 'utf8');

    const { code, err } = await sd(['import', source, target]);
    expect(code).toBe(1);
    expect(err).toContain('非空');
    expect((await readdir(target)).sort()).toEqual(['index.sd', 'notes.txt']);
    expect(await readdir(target)).not.toContain('Heroes');
  });

  it('--json：version 1、sheet 行列、written 列表、丢弃数组', async () => {
    const source = await makeXlsx((workbook) => {
      workbook.addWorksheet('Heroes').addRow(['id', 'name']);
    });
    const target = path.join(root, 'demo');

    const { code, out } = await sd(['import', source, target, '--json']);
    expect(code).toBe(0);

    const payload = JSON.parse(out) as {
      version: number;
      sheets: { name: string; rows: number; cols: number }[];
      written: string[];
      discards: unknown[];
    };
    expect(payload.version).toBe(1);
    expect(payload.sheets).toEqual([{ name: 'Heroes', rows: 1, cols: 2 }]);
    expect(payload.written).toEqual(['index.sd', 'Heroes/data.tsv']);
    expect(payload.discards).toEqual([]);
    // 不把目标绝对路径写进 JSON（跨机器字节才一致）
    expect(out).not.toContain(root);
  });

  it('用法错 → 2：缺参数、源文件不存在、目标是文件', async () => {
    const missing = await sd(['import']);
    expect(missing.code).toBe(2);

    const source = await makeXlsx((workbook) => {
      workbook.addWorksheet('A').addRow(['x']);
    });
    const noSource = await sd(['import', path.join(root, 'nope.xlsx'), path.join(root, 'out')]);
    expect(noSource.code).toBe(2);

    const fileTarget = path.join(root, 'file-target');
    await writeFile(fileTarget, 'x', 'utf8');
    const targetIsFile = await sd(['import', source, fileTarget]);
    expect(targetIsFile.code).toBe(2);
    expect(targetIsFile.err).toContain('不是目录');
  });
});
