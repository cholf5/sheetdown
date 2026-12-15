import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { textCell } from '@sheetdown/model';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  checkWorkbook,
  createFileSystemStorage,
  openDocument,
  openWorkbook,
} from '../src/index.js';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'sheetdown-schema-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function write(rel: string, content: string): Promise<void> {
  const file = path.join(root, ...rel.split('/'));
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content, 'utf8');
}

const storage = createFileSystemStorage();
const check = () => checkWorkbook(storage, root);

describe('schema.toml 只读、可选', () => {
  it('没有 schema.toml：零新增诊断，与旧行为一致', async () => {
    await write('index.sd', 'version = 2\n');
    await write('items/data.tsv', 'id\tname\n1\t哥布林\n');

    const report = await check();
    expect(report.issues).toEqual([]);
    expect(report.summary).toEqual({ errors: 0, warnings: 0 });
  });

  it('合法 schema + 违规数据：全部是 warn，带 sheet/row/col，能跳转', async () => {
    await write('index.sd', 'version = 2\n');
    await write('items/data.tsv', 'id\tname\trarity\thp\nx\t\tlegendary\t120\n');
    await write(
      'schema.toml',
      `
version = 1
[sheets.items]
id = { type = "int" }
name = { type = "string", required = true }
rarity = { type = "enum", values = ["common", "rare", "epic"] }
hp = { type = "int", min = 0, max = 100 }
ghost = { type = "string" }
`,
    );

    const report = await check();
    expect(report.summary.errors).toBe(0);
    expect(report.issues.every((issue) => issue.level === 'warn')).toBe(true);
    expect(report.issues.map((issue) => [issue.code, issue.sheet, issue.row, issue.col])).toEqual([
      ['schema/unknown-column', 'items', 1, 1],
      ['schema/type-mismatch', 'items', 2, 1],
      ['schema/required', 'items', 2, 2],
      ['schema/enum', 'items', 2, 3],
      ['schema/range', 'items', 2, 4],
    ]);
    const enumIssue = report.issues.find((issue) => issue.code === 'schema/enum');
    expect(enumIssue?.message).toBe(
      'items!C2：rarity 的值 “legendary” 不在枚举 common/rare/epic 里。',
    );
    expect(enumIssue?.file).toBe('items/data.tsv');
  });

  it('坏 schema 只报一条 schema/bad-file，整个 schema 当不存在（不校验数据）', async () => {
    await write('index.sd', 'version = 2\n');
    await write('items/data.tsv', 'id\thp\nnot-an-int\t999\n');
    await write('schema.toml', '[sheets.items]\nid = { type = "int", bogus = 1 }\n');

    const report = await check();
    expect(report.issues.map((issue) => issue.code)).toEqual(['schema/bad-file']);
    expect(report.issues[0]).toMatchObject({ level: 'warn', file: 'schema.toml' });
    expect(report.issues[0]?.message).toMatch(/id\.bogus/u);
  });

  it('schema 不干扰 sheet 发现与 layout 诊断，也不进 layout/not-canonical', async () => {
    await write('index.sd', 'version = 2\n');
    await write('schema.toml', 'version = 1\n[sheets.items]\nid = { type = "int" }\n');
    await write('items/data.tsv', 'id\n1\n');

    const opened = await openWorkbook(storage, root);
    expect(opened.sheets.map((sheet) => sheet.dir)).toEqual(['items']);
    expect((await check()).issues).toEqual([]);
  });

  it('删掉 schema.toml 后 schema 诊断消失', async () => {
    await write('index.sd', 'version = 2\n');
    await write('items/data.tsv', 'id\nabc\n');
    await write('schema.toml', '[sheets.items]\nid = { type = "int" }\n');

    expect((await check()).issues.map((issue) => issue.code)).toEqual(['schema/type-mismatch']);

    await rm(path.join(root, 'schema.toml'));
    expect((await check()).issues).toEqual([]);
  });
});

describe('schema 违规绝不阻断保存（Document）', () => {
  it('带着违规保存成功；schema.toml 不被写、不被 dirty、内容不变', async () => {
    await write('index.sd', 'version = 2\n');
    await write('items/data.tsv', 'id\thp\n1\t5\n');
    const schemaText = '[sheets.items]\nhp = { type = "int", max = 1 }\n';
    await write('schema.toml', schemaText);

    const document = await openDocument(storage, root);
    expect(document.dirty).toBe(false);
    expect(document.dirtyUnits()).toEqual([]);

    document.apply({
      ops: [{ op: 'cells.set', sheet: 'items', row: 1, col: 0, rows: [[textCell('still-bad')]] }],
    });
    // hp 仍是 5 > max 1（schema 违规），id 现在是文本（不是 schema 约束列）
    const result = await document.save();
    expect(result.ok).toBe(true);
    expect(result.blocked).toBe(false);
    expect(result.written).toEqual(['items/data.tsv']);
    expect(result.issues.some((issue) => issue.code === 'schema/range')).toBe(true);

    expect(await readFile(path.join(root, 'schema.toml'), 'utf8')).toBe(schemaText);
    // 没碰 schema：dirty 只可能来自 data.tsv；保存后干净
    expect(document.dirty).toBe(false);
    expect(document.dirtyUnits()).toEqual([]);

    const report = await check();
    expect(report.summary.errors).toBe(0);
    expect(report.issues.some((issue) => issue.code === 'schema/range')).toBe(true);
  });

  it('表头类诊断也不阻断保存', async () => {
    await write('index.sd', 'version = 2\n');
    await write('items/data.tsv', 'id\tid\n1\t2\n');
    // 确认保存路径真的不碰 schema.toml 是否存在：不存在也一样
    await expect(access(path.join(root, 'schema.toml'))).rejects.toThrow();

    const document = await openDocument(storage, root);
    document.apply({
      ops: [{ op: 'cells.set', sheet: 'items', row: 1, col: 0, rows: [[textCell('9')]] }],
    });
    const result = await document.save();
    expect(result.ok).toBe(true);
    expect(result.issues.some((issue) => issue.code === 'header/duplicate-column')).toBe(true);
    await expect(access(path.join(root, 'schema.toml'))).rejects.toThrow();
  });
});
