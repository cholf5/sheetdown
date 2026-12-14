import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseTsv } from '@sheetdown/codec';
import { numberCell, textCell } from '@sheetdown/model';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createFileSystemStorage,
  DocumentOpenError,
  DocumentSelfCheckError,
  openDocument,
  type Storage,
} from '../src/index.js';

const storage = createFileSystemStorage();
const INDEX = 'version = 2\n';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'sheetdown-document-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** 一个 workbook 目录：键是 workbook 相对路径，值直接按字节写（CRLF / BOM 都是内容）。 */
async function makeWorkbook(files: Record<string, string | Uint8Array>): Promise<string> {
  const dir = path.join(root, 'wb');
  for (const [relative, content] of Object.entries(files)) {
    const file = path.join(dir, ...relative.split('/'));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  }
  return dir;
}

function fileOf(dir: string, relative: string): string {
  return path.join(dir, ...relative.split('/'));
}

async function bytesOf(dir: string, relative: string): Promise<Buffer> {
  return readFile(fileOf(dir, relative));
}

async function textOf(dir: string, relative: string): Promise<string> {
  return readFile(fileOf(dir, relative), 'utf8');
}

describe('保存的字节纪律：只改该改的字节', () => {
  it('CRLF 文件改一行：除那一行（和它自己的行终符）外一个字节都不变', async () => {
    const original = Buffer.from('id\tname\r\n1\tgoblin\r\n2\tslime\r\n', 'utf8');
    const dir = await makeWorkbook({ 'index.sd': INDEX, 'items/data.tsv': original });

    const document = await openDocument(storage, dir);
    expect(document.dirty).toBe(false);

    const applied = document.apply({
      ops: [{ op: 'cells.set', sheet: 'items', row: 2, col: 1, rows: [[textCell('orc')]] }],
    });
    expect(applied.ok).toBe(true);
    expect(document.dirtyUnits()).toEqual(['cell:items:2:1']);

    const result = await document.save();
    expect(result.ok).toBe(true);
    expect(result.written).toEqual(['items/data.tsv']);

    // 期望值按规范推出：只有第 3 行的内容变成 orc，CRLF 一个字节不动
    expect(await bytesOf(dir, 'items/data.tsv')).toEqual(
      Buffer.from('id\tname\r\n1\tgoblin\r\n2\torc\r\n', 'utf8'),
    );
    expect(document.dirty).toBe(false);
  });

  it('末尾没有换行的文件改一行：仍然没有末尾换行', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': 'id\tname\n1\tgoblin',
    });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [{ op: 'cells.set', sheet: 'items', row: 1, col: 1, rows: [[textCell('orc')]] }],
    });
    expect((await document.save()).ok).toBe(true);
    expect(await bytesOf(dir, 'items/data.tsv')).toEqual(Buffer.from('id\tname\n1\torc', 'utf8'));
  });

  it('带 BOM 的文件改一行：BOM 原样留着（patch 偏移跳过了它）', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': '\uFEFFid\tname\n1\tgoblin\n',
    });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [{ op: 'cells.set', sheet: 'items', row: 1, col: 0, rows: [[numberCell('7')]] }],
    });
    expect((await document.save()).ok).toBe(true);
    expect(await bytesOf(dir, 'items/data.tsv')).toEqual(
      Buffer.from('\uFEFFid\tname\n7\tgoblin\n', 'utf8'),
    );
  });

  it('追加一行：沿用原文件的行终符（CRLF 文件不会凭空出现 LF）', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': 'id\tname\r\n1\tgoblin\r\n',
    });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [{ op: 'cells.set', sheet: 'items', row: 2, col: 0, rows: [[numberCell('3')]] }],
    });
    expect((await document.save()).ok).toBe(true);
    expect(await bytesOf(dir, 'items/data.tsv')).toEqual(
      Buffer.from('id\tname\r\n1\tgoblin\r\n3\r\n', 'utf8'),
    );
  });

  it('追加到很远的一行：中间的空行也补出来（行号就是物理行号）', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': 'id\tname\n1\ta\n2\tb\n',
    });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [{ op: 'cells.set', sheet: 'items', row: 4, col: 0, rows: [[textCell('x')]] }],
    });
    // 第 4 行是补出来的空行：它是一行**数据**（文件里有一个行终符），所以它自己也脏。
    expect(document.dirtyUnits()).toEqual(['row:items:3', 'cell:items:4:0']);
    expect((await document.save()).ok).toBe(true);
    expect(await textOf(dir, 'items/data.tsv')).toBe('id\tname\n1\ta\n2\tb\n\nx\n');
  });

  it('清空格子：该行内容变短，行终符不动', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': 'id\tname\r\n1\tgoblin\r\n2\tslime\r\n',
    });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [{ op: 'cells.clear', sheet: 'items', row: 1, col: 1 }],
    });
    expect(document.dirtyUnits()).toEqual(['cell:items:1:1']);
    expect((await document.save()).ok).toBe(true);
    expect(await bytesOf(dir, 'items/data.tsv')).toEqual(
      Buffer.from('id\tname\r\n1\r\n2\tslime\r\n', 'utf8'),
    );
  });

  it('清空末尾整行（文件末尾没有换行）：行不会消失，补一个行终符', async () => {
    const dir = await makeWorkbook({ 'index.sd': INDEX, 'items/data.tsv': 'a\tb' });
    const document = await openDocument(storage, dir);
    document.apply({ ops: [{ op: 'cells.clear', sheet: 'items', row: 0, col: 0, cols: 2 }] });
    expect((await document.save()).ok).toBe(true);
    expect(await bytesOf(dir, 'items/data.tsv')).toEqual(Buffer.from('\n', 'utf8'));
    expect(document.snapshot().sheets.get('items')?.data.length).toBe(1);
  });

  it('0 字节的 data.tsv（0 行）写入第一个格子：文件里多出那一行', async () => {
    const dir = await makeWorkbook({ 'index.sd': INDEX, 'items/data.tsv': '' });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [{ op: 'cells.set', sheet: 'items', row: 0, col: 0, rows: [[textCell('id')]] }],
    });
    expect((await document.save()).ok).toBe(true);
    expect(await textOf(dir, 'items/data.tsv')).toBe('id');
    expect(document.snapshot().sheets.get('items')?.data[0]).toEqual([textCell('id')]);
  });

  it('文本 ↔ 数字：写的字节分别是 "123" 与 123', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': 'id\tname\n1\tgoblin\n',
    });
    const document = await openDocument(storage, dir);

    document.apply({
      ops: [{ op: 'cells.set', sheet: 'items', row: 1, col: 0, rows: [[textCell('123')]] }],
    });
    expect((await document.save()).ok).toBe(true);
    expect(await textOf(dir, 'items/data.tsv')).toBe('id\tname\n"123"\tgoblin\n');
    expect(parseTsv(await textOf(dir, 'items/data.tsv')).data[1]?.[0]).toEqual(textCell('123'));

    document.apply({
      ops: [{ op: 'cells.set', sheet: 'items', row: 1, col: 0, rows: [[numberCell('123')]] }],
    });
    expect((await document.save()).ok).toBe(true);
    expect(await textOf(dir, 'items/data.tsv')).toBe('id\tname\n123\tgoblin\n');
    expect(parseTsv(await textOf(dir, 'items/data.tsv')).data[1]?.[0]).toEqual(numberCell('123'));
  });
});

describe('dirty 由内容比较得出', () => {
  it('改了又改回去：dirty 回到 false，保存不写任何文件', async () => {
    const original = 'id\tname\r\n1\tgoblin\r\n';
    const dir = await makeWorkbook({ 'index.sd': INDEX, 'items/data.tsv': original });
    const document = await openDocument(storage, dir);

    document.apply({
      ops: [{ op: 'cells.set', sheet: 'items', row: 1, col: 1, rows: [[textCell('orc')]] }],
    });
    expect(document.dirty).toBe(true);
    document.apply({
      ops: [{ op: 'cells.set', sheet: 'items', row: 1, col: 1, rows: [[textCell('goblin')]] }],
    });
    expect(document.dirty).toBe(false);

    const plan = await document.buildSavePlan();
    expect(plan.writes).toEqual([]);
    const result = await document.save();
    expect(result.ok).toBe(true);
    expect(result.written).toEqual([]);
    expect(await bytesOf(dir, 'items/data.tsv')).toEqual(Buffer.from(original, 'utf8'));
  });

  it('没改动就保存：不写文件（保存一份不产生 diff 的文档没有副作用）', async () => {
    const original = Buffer.from('\uFEFFid\tname\r\n1\tgoblin', 'utf8');
    const dir = await makeWorkbook({ 'index.sd': INDEX, 'items/data.tsv': original });
    const document = await openDocument(storage, dir);

    const result = await document.save();
    expect(result.ok).toBe(true);
    expect(result.written).toEqual([]);
    expect(await bytesOf(dir, 'items/data.tsv')).toEqual(original);
  });

  it('revert：丢掉内存改动，回到 baseline', async () => {
    const original = 'id\tname\n1\tgoblin\n';
    const dir = await makeWorkbook({ 'index.sd': INDEX, 'items/data.tsv': original });
    const document = await openDocument(storage, dir);
    const revision = document.revision;

    document.apply({
      ops: [{ op: 'cells.set', sheet: 'items', row: 1, col: 1, rows: [[textCell('orc')]] }],
    });
    expect(document.dirty).toBe(true);

    document.revert();
    expect(document.dirty).toBe(false);
    expect(document.revision).toBe(revision + 2);
    expect((await document.save()).written).toEqual([]);
  });
});

describe('check 闸门与自检', () => {
  it('磁盘上有 error：保存被拦住，data.tsv 一个字节不动', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': 'id\tname\n1\tgoblin\n',
      'items/style.css': 'A:A { width: 4 }\n',
    });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [{ op: 'cells.set', sheet: 'items', row: 1, col: 1, rows: [[textCell('orc')]] }],
    });

    const before = await bytesOf(dir, 'items/data.tsv');
    const result = await document.save();

    expect(result.blocked).toBe(true);
    expect(result.written).toEqual([]);
    expect(
      result.issues.some((issue) => issue.level === 'error' && issue.code === 'style/width-min'),
    ).toBe(true);
    expect(await bytesOf(dir, 'items/data.tsv')).toEqual(before);
    expect(document.dirty).toBe(true);
  });

  it('未触碰的行本身有非法转义：保存被拦住，一个字节不写（由 check 闸门报诊断）', async () => {
    const original = 'id\tname\n1\tbad\\q\n2\tslime\n';
    const dir = await makeWorkbook({ 'index.sd': INDEX, 'items/data.tsv': original });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [{ op: 'cells.set', sheet: 'items', row: 2, col: 1, rows: [[textCell('orc')]] }],
    });

    const result = await document.save();
    expect(result.blocked).toBe(true);
    expect(result.written).toEqual([]);
    expect(
      result.issues.some((issue) => issue.level === 'error' && issue.code === 'tsv/unknown-escape'),
    ).toBe(true);
    expect(await textOf(dir, 'items/data.tsv')).toBe(original);
  });

  it('patch 自检失败是抛错，不是一条 issue（写下去就是损坏文件）', () => {
    const error = new DocumentSelfCheckError('items/data.tsv', [
      '第 2 行（我们改的行）读回来不是期望值。',
    ]);
    expect(error.name).toBe('DocumentSelfCheckError');
    expect(error.file).toBe('items/data.tsv');
    expect(error.message).toContain('items/data.tsv');
    expect(error.message).toContain('第 2 行');
  });

  it('check 跑在**拟写字节**上：sheet 长高后，磁盘上的 formula/out-of-range 不再出现', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': 'id\tname\n1\ta\n2\tb\n',
      // A5 在 3 行的表上越界；本次事务把表长到 5 行，就不越界了
      'items/formula.tsv': 'A5\t=SUM(A1:A2)\n',
    });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [{ op: 'cells.set', sheet: 'items', row: 4, col: 0, rows: [[textCell('x')]] }],
    });

    const plan = await document.buildSavePlan();
    expect(plan.writes).toHaveLength(1);
    expect(plan.issues.some((issue) => issue.code === 'formula/out-of-range')).toBe(false);
    // 拟写字节里公式还在，所以 not-verified 这条 warn 应该在
    expect(plan.issues.some((issue) => issue.code === 'formula/not-verified')).toBe(true);

    const result = await document.save();
    expect(result.ok).toBe(true);
    // 本轮不写 formula.tsv / style.css / meta.toml：它们原样不动
    expect(result.written).toEqual(['items/data.tsv']);
    expect(await textOf(dir, 'items/formula.tsv')).toBe('A5\t=SUM(A1:A2)\n');
  });
});

describe('外部改动', () => {
  it('外部跑过 fmt（CRLF → LF，语义不变）：以磁盘新字节为 base，结果正确', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': 'id\tname\r\n1\tgoblin\r\n2\tslime\r\n',
    });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [{ op: 'cells.set', sheet: 'items', row: 1, col: 1, rows: [[textCell('orc')]] }],
    });

    // 模拟 fmt：语义没变，字节全变了（偏移因此全部失效——用 baseline 的偏移就会写歪）
    await writeFile(fileOf(dir, 'items/data.tsv'), 'id\tname\n1\tgoblin\n2\tslime\n', 'utf8');

    const result = await document.save();
    expect(result.ok).toBe(true);
    expect(await textOf(dir, 'items/data.tsv')).toBe('id\tname\n1\torc\n2\tslime\n');
    expect(document.dirty).toBe(false);
    // CRLF → LF 只是写法变了（语义相等），不算吸收外部改动
    expect(result.absorbedExternal).toEqual([]);
  });

  it('外部改了别的行：放行，只写我们的行，对方原样保留', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': 'id\tname\n1\tgoblin\n2\tslime\n',
    });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [{ op: 'cells.set', sheet: 'items', row: 1, col: 1, rows: [[textCell('orc')]] }],
    });

    await writeFile(fileOf(dir, 'items/data.tsv'), 'id\tname\n1\tgoblin\n2\tslime king\n', 'utf8');

    const result = await document.save();
    expect(result.ok).toBe(true);
    expect(await textOf(dir, 'items/data.tsv')).toBe('id\tname\n1\torc\n2\tslime king\n');
    expect(document.dirty).toBe(false);
    // 吸收的外部改动必须看得见：第 3 行变了，用户得知道
    expect(result.absorbedExternal).toEqual(['items:3']);
    // 外部那一行被快照吸收，不会在下一次保存里被写回旧值
    expect(document.snapshot().sheets.get('items')?.data[2]?.[1]).toEqual(textCell('slime king'));
  });

  it('外部改了两行并被吸收：合成一个行号区间', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': 'id\tname\n1\tgoblin\n2\tslime\n3\twolf\n',
    });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [{ op: 'cells.set', sheet: 'items', row: 1, col: 1, rows: [[textCell('orc')]] }],
    });

    await writeFile(
      fileOf(dir, 'items/data.tsv'),
      'id\tname\n1\tgoblin\n2\tslime king\n3\twolf king\n',
      'utf8',
    );

    const result = await document.save();
    expect(result.ok).toBe(true);
    expect(result.absorbedExternal).toEqual(['items:3-4']);
  });

  it('计划之后、写盘之前文件又变了：报 conflict，不写', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': 'id\tname\n1\tgoblin\n',
    });

    let reads = 0;
    const baseReadBytes = storage.readBytes?.bind(storage);
    const racing: Storage = {
      ...storage,
      async readBytes(file) {
        if (file.replaceAll('\\', '/').endsWith('/data.tsv')) {
          reads += 1;
          // 1 = 打开 baseline，2 = 保存前的外部改动检测，3 = 计划时的 base，
          // 4 = 写前重读：在第四次读之前改盘（这就是 check 看不到的那一层）
          if (reads === 4) await writeFile(file, 'id\tname\n1\tgoblin\n2\tslime\n', 'utf8');
        }
        return baseReadBytes === undefined ? null : baseReadBytes(file);
      },
    };

    const document = await openDocument(racing, dir);
    document.apply({
      ops: [{ op: 'cells.set', sheet: 'items', row: 1, col: 1, rows: [[textCell('orc')]] }],
    });

    const result = await document.save();
    expect(result.ok).toBe(false);
    expect(result.conflict).toEqual({
      file: 'items/data.tsv',
      files: ['items/data.tsv'],
      conflicts: [],
    });
    expect(result.written).toEqual([]);
    expect(await textOf(dir, 'items/data.tsv')).toBe('id\tname\n1\tgoblin\n2\tslime\n');
  });
});

describe('写失败', () => {
  it('第二个文件写失败：先写的保留、后写的没动、结果列出已写成功的文件', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'a/data.tsv': 'x\n1\n',
      'b/data.tsv': 'y\n2\n',
    });

    let writes = 0;
    const flaky: Storage = {
      ...storage,
      async writeText(file, content) {
        writes += 1;
        if (writes === 2) throw new Error('模拟磁盘写失败');
        return storage.writeText(file, content);
      },
    };

    const document = await openDocument(flaky, dir);
    document.apply({
      ops: [
        { op: 'cells.set', sheet: 'a', row: 1, col: 0, rows: [[textCell('AA')]] },
        { op: 'cells.set', sheet: 'b', row: 1, col: 0, rows: [[textCell('BB')]] },
      ],
    });

    const result = await document.save();
    expect(result.ok).toBe(false);
    expect(result.failed).toEqual({ file: 'b/data.tsv', message: '模拟磁盘写失败' });
    expect(result.written).toEqual(['a/data.tsv']);

    expect(await textOf(dir, 'a/data.tsv')).toBe('x\nAA\n');
    // 没写成的那个文件一个字节没动（不会出现半成品）
    expect(await textOf(dir, 'b/data.tsv')).toBe('y\n2\n');
    // 已写文件的 dirty 前进，没写的还在 dirty 里
    expect(document.dirty).toBe(true);
  });
});

describe('事务校验', () => {
  it('非法数字字面量 / 越界 / 未知 sheet：整笔拒绝，快照与 revision 不变', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': 'id\tname\n1\tgoblin\n',
    });
    const document = await openDocument(storage, dir);
    const revision = document.revision;
    const before = document.snapshot().sheets.get('items')?.data;

    const applied = document.apply({
      ops: [
        { op: 'cells.set', sheet: 'items', row: 1, col: 1, rows: [[textCell('ok')]] },
        { op: 'cells.set', sheet: 'items', row: 0, col: 0, rows: [[numberCell('abc')]] },
      ],
    });
    expect(applied.ok).toBe(false);
    if (!applied.ok) expect(applied.problems[0]?.code).toBe('transaction/bad-cell');
    expect(document.revision).toBe(revision);
    expect(document.snapshot().sheets.get('items')?.data).toEqual(before);

    const outOfRange = document.apply({
      ops: [{ op: 'cells.set', sheet: 'items', row: -1, col: 0, rows: [[textCell('x')]] }],
    });
    expect(outOfRange.ok).toBe(false);
    if (!outOfRange.ok) expect(outOfRange.problems[0]?.code).toBe('transaction/out-of-range');

    const missing = document.apply({
      ops: [{ op: 'cells.set', sheet: 'nope', row: 0, col: 0, rows: [[textCell('x')]] }],
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.problems[0]?.code).toBe('transaction/sheet-not-found');

    expect(document.dirty).toBe(false);
  });
});

describe('打开', () => {
  it('缺 index.sd：不是可用 workbook，抛 DocumentOpenError', async () => {
    const dir = await makeWorkbook({ 'items/data.tsv': 'x\n' });
    const error = await openDocument(storage, dir).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(DocumentOpenError);
    expect((error as DocumentOpenError).code).toBe('workbook/missing-index');
  });
});
