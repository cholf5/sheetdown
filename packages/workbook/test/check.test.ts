import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { CheckReport } from '@sheetdown/model';
import { createFileSystemStorage } from '@sheetdown/workbook';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkWorkbook } from '../src/index.js';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'sheetdown-check-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function write(rel: string, content: string): Promise<void> {
  const file = path.join(root, rel);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content, 'utf8');
}

const check = (): Promise<CheckReport> => checkWorkbook(createFileSystemStorage(), root);
const codes = (report: CheckReport): string[] => report.issues.map((issue) => issue.code);
const json = (report: CheckReport): string => JSON.stringify(report);

describe('JSON 契约', () => {
  it('干净 workbook：键序、空数组、零计数', async () => {
    await write('index.sd', 'version = 2\n');
    await write('a/data.tsv', 'x\n');

    const report = await check();
    expect(json(report)).toBe('{"version":1,"issues":[],"summary":{"errors":0,"warnings":0}}');
    expect(Object.keys(report)).toEqual(['version', 'issues', 'summary']);
    expect(Object.keys(report.summary)).toEqual(['errors', 'warnings']);
  });

  it('issue 固定四键；可选字段有才出现', async () => {
    await write('index.sd', 'version = 2\n');
    await write('a/data.tsv', 'x\n');
    await write('a/meta.toml', 'hidden = true\n');

    const report = await check();
    expect(report.issues).toHaveLength(1);
    // 有 sheet，没有 row / col
    expect(Object.keys(report.issues[0] as object)).toEqual([
      'level',
      'code',
      'file',
      'sheet',
      'message',
    ]);
    expect(json(report)).toBe(
      '{"version":1,"issues":[{"level":"warn","code":"sheet/unknown-key","file":"a/meta.toml","sheet":"a","message":"未知字段 hidden；已忽略，但保存时会原样写回。"}],"summary":{"errors":0,"warnings":1}}',
    );
  });

  it('行号列号：顺序是 level / code / file / sheet / row / col / message', async () => {
    await write('index.sd', 'version = 2\n');
    await write('a/data.tsv', 'x\\q\n');

    const report = await check();
    const issue = report.issues[0] as object;
    expect(Object.keys(issue)).toEqual(['level', 'code', 'file', 'sheet', 'row', 'col', 'message']);
    expect(report.issues[0]).toMatchObject({
      level: 'error',
      code: 'tsv/unknown-escape',
      file: 'a/data.tsv',
      sheet: 'a',
      row: 1,
      col: 1,
    });
  });

  it('不指向具体文件时 file 是空串', async () => {
    await write('index.sd', 'version = 2\n');
    const report = await check();
    expect(report.issues[0]).toMatchObject({ code: 'workbook/no-sheets', file: '' });
    expect(Object.keys(report.issues[0] as object)).toEqual(['level', 'code', 'file', 'message']);
  });

  it('JSON 里不出现绝对路径（否则跨机器字节不同）', async () => {
    await write('index.sd', 'version = 2\n');
    await write('a/data.tsv', 'x\\q\n');
    const report = await check();

    expect(json(report)).not.toContain(root);
    for (const issue of report.issues) {
      expect(issue.file.startsWith('/')).toBe(false);
      expect(issue.file).not.toContain('\\');
      expect(issue.file).not.toContain(':');
    }
  });

  it('summary 与 issues 一致', async () => {
    await write('index.sd', 'version = 2\n');
    await write('a/data.tsv', 'x\\q\n');
    await write('b/data.tsv', 'y\n');
    await write('b/meta.toml', 'hidden = true\n');

    const report = await check();
    const errors = report.issues.filter((issue) => issue.level === 'error').length;
    expect(report.summary).toEqual({ errors, warnings: report.issues.length - errors });
    expect(report.summary.errors + report.summary.warnings).toBe(report.issues.length);
  });
});

describe('layout/not-canonical', () => {
  it('data.tsv 用 CRLF', async () => {
    await write('index.sd', 'version = 2\n');
    await write('a/data.tsv', 'x\r\n');
    const report = await check();
    expect(codes(report)).toEqual(['layout/not-canonical']);
    expect(report.issues[0]).toMatchObject({ level: 'warn', file: 'a/data.tsv' });
  });

  it('data.tsv 行末多余制表符', async () => {
    await write('index.sd', 'version = 2\n');
    await write('a/data.tsv', 'x\t\n');
    expect(codes(await check())).toEqual(['layout/not-canonical']);
  });

  it('index.sd 的 TOML 写得紧凑', async () => {
    await write('index.sd', 'version=2\n');
    await write('a/data.tsv', 'x\n');
    const report = await check();
    expect(codes(report)).toEqual(['layout/not-canonical']);
    expect(report.issues[0]?.file).toBe('index.sd');
  });

  it('meta.toml 带注释（整份写回会丢注释）', async () => {
    await write('index.sd', 'version = 2\n');
    await write('a/data.tsv', 'x\n');
    await write('a/meta.toml', 'name = "x" # 注释\n');
    const report = await check();
    expect(codes(report)).toEqual(['layout/not-canonical']);
    expect(report.issues[0]?.file).toBe('a/meta.toml');
  });

  it('style.css 多行写法', async () => {
    await write('index.sd', 'version = 2\n');
    await write('a/data.tsv', 'x\n');
    await write('a/style.css', 'A {\n  bold\n}\n');
    expect(codes(await check())).toEqual(['layout/not-canonical']);
  });

  it('formula.tsv 行序倒乱', async () => {
    await write('index.sd', 'version = 2\n');
    await write('a/data.tsv', 'x\n');
    await write('a/formula.tsv', 'B1\t=2\nA1\t=1\n');
    const report = await check();
    expect(codes(report)).toContain('layout/not-canonical');
    expect(report.issues.find((issue) => issue.code === 'layout/not-canonical')?.file).toBe(
      'a/formula.tsv',
    );
  });

  it('该文件已有 error 时不再发 not-canonical，但别的文件照查', async () => {
    await write('index.sd', 'version = 2\n');
    await write('a/data.tsv', 'x\\q\r\n');
    await write('a/style.css', 'A {\n  bold\n}\n');

    const report = await check();
    expect(codes(report)).toEqual(['tsv/unknown-escape', 'layout/not-canonical']);
    expect(report.issues[1]?.file).toBe('a/style.css');
  });

  it('规范形态的文件一条都不发', async () => {
    await write('index.sd', 'version = 2\n');
    await write('a/data.tsv', 'x\ty\n');
    await write('a/style.css', 'A { bold }\n');
    await write('a/meta.toml', 'name = "x"\n');
    await write('a/formula.tsv', 'A1\t=1\n');
    expect(codes(await check())).toEqual(['formula/not-verified']);
  });

  it('v1 布局时不发 not-canonical', async () => {
    const sdFile = `${root}.sd`;
    await writeFile(sdFile, 'sheets = []\n', 'utf8');
    try {
      const report = await checkWorkbook(createFileSystemStorage(), sdFile);
      expect(codes(report)).toEqual(['workbook/v1-layout']);
    } finally {
      await rm(sdFile, { force: true });
    }
  });
});

describe('公式：error 只拦写回，不吞读入', () => {
  it('重复坐标：报 error，且该文件不再发 layout/not-canonical', async () => {
    await write('index.sd', 'version = 2\n');
    await write('a/data.tsv', 'x\n');
    await write('a/formula.tsv', 'A1\t=1\nA1\t=2\n');

    const report = await check();
    expect(codes(report)).toEqual(['formula/duplicate-coord', 'formula/not-verified']);
    expect(report.summary.errors).toBe(1);
  });
});
