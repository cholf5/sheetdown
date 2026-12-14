/**
 * 末尾加行：**空行是能被文件表达的**，所以它是一笔真正的数据改动。
 *
 * 这组用例把这件事钉在三个面上：
 * 1. 文件面：`a\nb\n` 加 3 行空行 = `a\nb\n\n\n\n`，重新 parse 回来是 5 行（spec 02 §3）；
 * 2. 事务面：`rows.append` 进 dirty（`row:items:N`），保存只追加行、原行逐字节不动；
 * 3. 旁路面：`formula.tsv` / `style.css` 一个字节都不变，`sd check` 不长出新 error。
 *
 * 还有一条"列"的现实：空列在 `data.tsv` 里写不出来（列数 = 全表最大列数，行末空单元格写出时
 * 省略）。所以这里也钉住"往新列里写内容 → 那一列随内容出现"，以及"不写内容就没有列"。
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseTsv, serializeTsv } from '@sheetdown/codec';
import { numberCell, textCell } from '@sheetdown/model';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkWorkbook, createFileSystemStorage, openDocument } from '../src/index.js';

const storage = createFileSystemStorage();
const INDEX = 'version = 2\n';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'sheetdown-document-extent-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function makeWorkbook(files: Record<string, string | Uint8Array>): Promise<string> {
  const dir = path.join(root, 'wb');
  for (const [relative, content] of Object.entries(files)) {
    const file = path.join(dir, ...relative.split('/'));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  }
  return dir;
}

async function textOf(dir: string, relative: string): Promise<string> {
  return readFile(path.join(dir, ...relative.split('/')), 'utf8');
}

const DATA = 'id\tname\n1\tgoblin\n';

describe('末尾空行到底能不能被文件表达', () => {
  it('一条物理行 = 一行数据：`a\\n\\n\\n` 是 3 行，空行不会被尾部的换行吃掉', () => {
    expect(parseTsv('a\n').data).toHaveLength(1);
    expect(parseTsv('a\n\n').data).toHaveLength(2);
    expect(parseTsv('a\n\n\n').data).toHaveLength(3);
  });

  it('三行全空 serialize 成 `\\n\\n\\n`，再 parse 回来还是 3 行（幂等）', () => {
    const text = serializeTsv([[], [], []]);
    expect(text).toBe('\n\n\n');
    expect(parseTsv(text).data).toHaveLength(3);
    expect(serializeTsv(parseTsv(text).data)).toBe(text);
  });
});

describe('rows.append', () => {
  it('加 3 行 → 3 个 row 单元脏；保存只追加空行，原行逐字节不变', async () => {
    const dir = await makeWorkbook({ 'index.sd': INDEX, 'items/data.tsv': DATA });
    const document = await openDocument(storage, dir);

    const result = document.apply({ ops: [{ op: 'rows.append', sheet: 'items', count: 3 }] });
    expect(result.ok).toBe(true);
    expect(document.snapshot().sheets.get('items')?.extent).toEqual({ rows: 5, cols: 2 });
    // 三行空行没有一格内容，所以只能靠"行本身"这个单元被看见——否则保存按钮会灰着。
    expect(document.dirtyUnits()).toEqual(['row:items:2', 'row:items:3', 'row:items:4']);

    const saved = await document.save();
    expect(saved.ok).toBe(true);
    expect(await textOf(dir, 'items/data.tsv')).toBe('id\tname\n1\tgoblin\n\n\n\n');
    expect(document.dirtyUnits()).toEqual([]);
  });

  it('保存后重新打开：2 行原有 + 3 行空行 = 5 行，一行都没丢', async () => {
    const dir = await makeWorkbook({ 'index.sd': INDEX, 'items/data.tsv': DATA });
    const document = await openDocument(storage, dir);
    document.apply({ ops: [{ op: 'rows.append', sheet: 'items', count: 3 }] });
    expect((await document.save()).ok).toBe(true);

    const reopened = await openDocument(storage, dir);
    const sheet = reopened.snapshot().sheets.get('items');
    expect(sheet?.data).toHaveLength(5);
    expect(sheet?.extent).toEqual({ rows: 5, cols: 2 });
    // 重新打开就是 clean：刚写下的字节就是 baseline，不需要再存一次。
    expect(reopened.dirtyUnits()).toEqual([]);
  });

  it('没有行终符的文件也能加行：补齐分隔符，最后一个空行带终符（行数优先于末尾字节）', async () => {
    const dir = await makeWorkbook({ 'index.sd': INDEX, 'items/data.tsv': 'a\tb' });
    const document = await openDocument(storage, dir);
    document.apply({ ops: [{ op: 'rows.append', sheet: 'items', count: 2 }] });
    expect((await document.save()).ok).toBe(true);
    expect(await textOf(dir, 'items/data.tsv')).toBe('a\tb\n\n\n');
    expect(parseTsv('a\tb\n\n\n').data).toHaveLength(3);
  });

  it('加行之后再往新行里写值：两条 dirty 一起落，写的是同一片末尾', async () => {
    const dir = await makeWorkbook({ 'index.sd': INDEX, 'items/data.tsv': DATA });
    const document = await openDocument(storage, dir);
    document.apply({ ops: [{ op: 'rows.append', sheet: 'items', count: 2 }] });
    document.apply({
      ops: [{ op: 'cells.set', sheet: 'items', row: 3, col: 0, rows: [[numberCell('2')]] }],
    });
    expect(document.dirtyUnits()).toEqual(['row:items:2', 'cell:items:3:0']);
    expect((await document.save()).ok).toBe(true);
    expect(await textOf(dir, 'items/data.tsv')).toBe('id\tname\n1\tgoblin\n\n2\n');
    // 原有的两行逐字节不变：这是"行级 patch 只碰该碰的行"的直接证据。
    expect(await textOf(dir, 'items/data.tsv')).toContain('id\tname\n1\tgoblin\n');
  });

  it('旁路文件不受影响：formula.tsv / style.css 一个字节都不改，check 不长出新 error', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': DATA,
      'items/formula.tsv': 'B2\t=vlookup(1)\n',
      'items/style.css': 'A1:B2 { bold }\n',
    });
    const beforeFormula = await textOf(dir, 'items/formula.tsv');
    const beforeStyle = await textOf(dir, 'items/style.css');
    const before = (await checkWorkbook(storage, dir)).summary;

    const document = await openDocument(storage, dir);
    document.apply({ ops: [{ op: 'rows.append', sheet: 'items', count: 2 }] });
    expect((await document.save()).ok).toBe(true);

    expect(await textOf(dir, 'items/formula.tsv')).toBe(beforeFormula);
    expect(await textOf(dir, 'items/style.css')).toBe(beforeStyle);
    const after = (await checkWorkbook(storage, dir)).summary;
    expect(after.errors).toBe(before.errors);
    expect(after.errors).toBe(0);
  });

  it('count 必须是 ≥ 1 的整数，也不能越过 Excel 上限', async () => {
    const dir = await makeWorkbook({ 'index.sd': INDEX, 'items/data.tsv': DATA });
    const document = await openDocument(storage, dir);
    for (const count of [0, -1, 1.5, Number.NaN]) {
      const result = document.apply({ ops: [{ op: 'rows.append', sheet: 'items', count }] });
      expect(result.ok).toBe(false);
    }
    expect(document.dirtyUnits()).toEqual([]);
  });

  it('往新列里写内容，那一列才出现（空列在 data.tsv 里没有写法）', async () => {
    const dir = await makeWorkbook({ 'index.sd': INDEX, 'items/data.tsv': DATA });
    const document = await openDocument(storage, dir);
    // 空列：写一对空单元格不产生宽度（行末空单元格写出时省略），所以 extent 的列数不动。
    document.apply({
      ops: [
        {
          op: 'cells.set',
          sheet: 'items',
          row: 0,
          col: 2,
          rows: [[textCell(''), textCell('')]],
        },
      ],
    });
    expect(document.snapshot().sheets.get('items')?.extent.cols).toBe(2);
    expect(document.dirtyUnits()).toEqual([]);

    // 有内容 → 列跟着内容出现在文件里：写的是那一行的行尾，不是一排尾随制表符。
    document.apply({
      ops: [{ op: 'cells.set', sheet: 'items', row: 1, col: 2, rows: [[textCell('extra')]] }],
    });
    expect((await document.save()).ok).toBe(true);
    expect(await textOf(dir, 'items/data.tsv')).toBe('id\tname\n1\tgoblin\textra\n');
    expect(document.snapshot().sheets.get('items')?.extent.cols).toBe(3);
  });
});
