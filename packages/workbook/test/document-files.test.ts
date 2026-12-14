import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadMeta, parseSelector } from '@sheetdown/codec';
import { textCell } from '@sheetdown/model';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createFileSystemStorage,
  openDocument,
  type Storage,
  selectorForCells,
} from '../src/index.js';

const storage = createFileSystemStorage();
const INDEX = 'version = 2\n';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'sheetdown-document-files-'));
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

function fileOf(dir: string, relative: string): string {
  return path.join(dir, ...relative.split('/'));
}

async function bytesOf(dir: string, relative: string): Promise<Buffer> {
  return readFile(fileOf(dir, relative));
}

async function textOf(dir: string, relative: string): Promise<string> {
  return readFile(fileOf(dir, relative), 'utf8');
}

async function exists(dir: string, relative: string): Promise<boolean> {
  return readFile(fileOf(dir, relative)).then(
    () => true,
    () => false,
  );
}

const DATA = 'id\tname\n1\tgoblin\n';

describe('选择器字串只有一处构造', () => {
  it('1×1 输出单格，矩形输出 左上:右下，永远不是行列选择器', () => {
    expect(selectorForCells({ row: 1, col: 1 })).toBe('B2');
    expect(selectorForCells({ row: 0, col: 0, rows: 1, cols: 1 })).toBe('A1');
    expect(selectorForCells({ row: 1, col: 1, rows: 2, cols: 2 })).toBe('B2:C3');
    expect(selectorForCells({ row: 1, col: 0, rows: 1, cols: 3 })).toBe('A2:C2');
    expect(selectorForCells({ row: 25, col: 26 })).toBe('AA26');

    for (const range of [
      { row: 1, col: 1 },
      { row: 1, col: 1, rows: 2, cols: 2 },
      { row: 25, col: 26 },
    ]) {
      const parsed = parseSelector(selectorForCells(range));
      expect(parsed.issue).toBeNull();
      expect(parsed.selector?.kind).toBe('rect');
    }
  });

  it('不合法的区间直接抛（调用方构造错了值，不是格式问题）', () => {
    expect(() => selectorForCells({ row: -1, col: 0 })).toThrow(RangeError);
    expect(() => selectorForCells({ row: 0.5, col: 0 })).toThrow(RangeError);
    expect(() => selectorForCells({ row: 0, col: 0, rows: 0 })).toThrow(RangeError);
    expect(() => selectorForCells({ row: 0, col: 16384 })).toThrow(RangeError);
    expect(() => selectorForCells({ row: 1048575, col: 0, rows: 2 })).toThrow(RangeError);
  });
});

describe('样式：只碰该碰的规则', () => {
  it('只改样式：data.tsv 一个字节不动，SavePlan 里没有它', async () => {
    const data = Buffer.from('id\tname\r\n1\tgoblin\r\n', 'utf8');
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': data,
      'items/style.css': 'A1 { bold }\n',
    });
    const document = await openDocument(storage, dir);

    document.apply({
      ops: [
        {
          op: 'style.set',
          sheet: 'items',
          selector: 'A1',
          decls: [{ key: 'color', value: '#FF0000' }],
        },
      ],
    });
    expect(document.dirtyUnits()).toEqual(['style:items:A1']);

    const plan = await document.buildSavePlan();
    expect(plan.writes.map((write) => write.file)).toEqual(['items/style.css']);

    const result = await document.save();
    expect(result.ok).toBe(true);
    expect(result.written).toEqual(['items/style.css']);
    expect(await bytesOf(dir, 'items/data.tsv')).toEqual(data);
    expect(await textOf(dir, 'items/style.css')).toBe('A1 { bold; color: #FF0000 }\n');
    expect(document.dirty).toBe(false);
  });

  it('同一区间经 selectorForCells 落地：就地合并，不会新增第二条规则', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': 'a\tb\tc\n1\t2\t3\n4\t5\t6\n',
      'items/style.css': 'B2 { bold }\n',
    });
    const document = await openDocument(storage, dir);
    const selector = selectorForCells({ row: 1, col: 1 });

    document.apply({
      ops: [
        { op: 'style.set', sheet: 'items', selector, decls: [{ key: 'color', value: '#FF0000' }] },
      ],
    });
    // 再操作一次同一区间：还是那一条规则
    document.apply({
      ops: [{ op: 'style.set', sheet: 'items', selector, decls: [{ key: 'italic', value: true }] }],
    });
    expect(document.dirtyUnits()).toEqual(['style:items:B2']);

    expect((await document.save()).ok).toBe(true);
    expect(await textOf(dir, 'items/style.css')).toBe('B2 { bold; color: #FF0000; italic }\n');
  });

  it('矩形区间也只追加一条，后续同一矩形继续合并', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': 'a\tb\tc\n1\t2\t3\n4\t5\t6\n',
      'items/style.css': 'A1 { bold }\n',
    });
    const document = await openDocument(storage, dir);
    const selector = selectorForCells({ row: 1, col: 1, rows: 2, cols: 2 });
    expect(selector).toBe('B2:C3');

    document.apply({
      ops: [
        { op: 'style.set', sheet: 'items', selector, decls: [{ key: 'bg', value: '#FF00FF' }] },
        { op: 'style.set', sheet: 'items', selector, decls: [{ key: 'align', value: 'center' }] },
      ],
    });

    expect((await document.save()).ok).toBe(true);
    expect(await textOf(dir, 'items/style.css')).toBe(
      'A1 { bold }\nB2:C3 { bg: #FF00FF; align: center }\n',
    );
  });

  it('同选择器就地改：只改最后一条规则的 decl，不新增规则', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': DATA,
      'items/style.css': 'A1 { bold }\nA1 { italic }\n',
    });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [
        {
          op: 'style.set',
          sheet: 'items',
          selector: 'A1',
          decls: [{ key: 'color', value: '#FF0000' }],
        },
      ],
    });

    expect((await document.save()).ok).toBe(true);
    expect(await textOf(dir, 'items/style.css')).toBe(
      'A1 { bold }\nA1 { italic; color: #FF0000 }\n',
    );
  });

  it('已有 B:B 时单独改 B2：追加一条 B2，B:B 一个字符不动', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': DATA,
      'items/style.css': 'B:B { bold }\n',
    });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [
        { op: 'style.set', sheet: 'items', selector: 'B2', decls: [{ key: 'bold', value: false }] },
      ],
    });

    expect((await document.save()).ok).toBe(true);
    expect(await textOf(dir, 'items/style.css')).toBe('B:B { bold }\nB2 { bold: false }\n');
  });

  it('取消到没属性：整条规则删掉，不留 A1 {  }', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': DATA,
      'items/style.css': 'A1 { bold }\nB2 { italic }\n',
    });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [{ op: 'style.clear', sheet: 'items', selector: 'A1', keys: ['bold'] }],
    });

    expect((await document.save()).ok).toBe(true);
    expect(await textOf(dir, 'items/style.css')).toBe('B2 { italic }\n');
  });

  it('style.clear 只摘掉指定的属性：还有别的就只少那一条', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': DATA,
      'items/style.css': 'A1 { bold; size: 12; bg: #FFFFFF }\n',
    });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [{ op: 'style.clear', sheet: 'items', selector: 'A1', keys: ['bold'] }],
    });

    expect((await document.save()).ok).toBe(true);
    expect(await textOf(dir, 'items/style.css')).toBe('A1 { size: 12; bg: #FFFFFF }\n');
  });

  it('带注释的 style.css：未被触碰的注释与规则逐字节保留', async () => {
    const original = '/* 表头 */\nA1 { bold }\n/* 中间注释 */\nB2 { italic }\n/* 结尾 */\n';
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': DATA,
      'items/style.css': original,
    });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [
        {
          op: 'style.set',
          sheet: 'items',
          selector: 'A1',
          decls: [{ key: 'color', value: '#FF0000' }],
        },
      ],
    });

    expect((await document.save()).ok).toBe(true);
    expect(await textOf(dir, 'items/style.css')).toBe(
      '/* 表头 */\nA1 { bold; color: #FF0000 }\n/* 中间注释 */\nB2 { italic }\n/* 结尾 */\n',
    );
  });

  it('style.css 从不存在到存在 = create；data.tsv 不进计划', async () => {
    const dir = await makeWorkbook({ 'index.sd': INDEX, 'items/data.tsv': DATA });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [
        { op: 'style.set', sheet: 'items', selector: 'A1', decls: [{ key: 'bold', value: true }] },
      ],
    });

    const plan = await document.buildSavePlan();
    expect(plan.writes).toEqual([
      { kind: 'create', file: 'items/style.css', text: 'A1 { bold }\n' },
    ]);
    expect((await document.save()).ok).toBe(true);
    expect(await textOf(dir, 'items/style.css')).toBe('A1 { bold }\n');
  });

  it('一次保存里"就地改 + 文末追加"：两条 splice 不重叠，追加赢', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': DATA,
      'items/style.css': 'A1 { bold }\nB2 { italic }\n',
    });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [
        {
          op: 'style.set',
          sheet: 'items',
          selector: 'A1',
          decls: [{ key: 'color', value: '#FF0000' }],
        },
        { op: 'style.set', sheet: 'items', selector: 'C3', decls: [{ key: 'bold', value: true }] },
      ],
    });
    expect(document.dirtyUnits()).toEqual(['style:items:A1', 'style:items:C3']);

    expect((await document.save()).ok).toBe(true);
    expect(await textOf(dir, 'items/style.css')).toBe(
      'A1 { bold; color: #FF0000 }\nB2 { italic }\nC3 { bold }\n',
    );
  });

  it('CRLF 的 style.css：就地改不洗行尾，新规则也用 CRLF', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': DATA,
      'items/style.css': 'A1 { bold }\r\nB2 { italic }\r\n',
    });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [
        {
          op: 'style.set',
          sheet: 'items',
          selector: 'A1',
          decls: [{ key: 'color', value: '#FF0000' }],
        },
        { op: 'style.set', sheet: 'items', selector: 'B1', decls: [{ key: 'bold', value: true }] },
      ],
    });

    expect((await document.save()).ok).toBe(true);
    expect(await bytesOf(dir, 'items/style.css')).toEqual(
      Buffer.from('A1 { bold; color: #FF0000 }\r\nB2 { italic }\r\nB1 { bold }\r\n', 'utf8'),
    );
  });

  it('外部改过未触碰的规则：以重读的磁盘字节为 base，别人的修改保留并报出', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': DATA,
      'items/style.css': 'A1 { bold }\nB:B { bold }\n',
    });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [
        {
          op: 'style.set',
          sheet: 'items',
          selector: 'A1',
          decls: [{ key: 'color', value: '#FF0000' }],
        },
      ],
    });

    await writeFile(
      fileOf(dir, 'items/style.css'),
      'A1 { bold }\nB:B { bold; width: 100 }\n',
      'utf8',
    );

    const result = await document.save();
    expect(result.ok).toBe(true);
    expect(await textOf(dir, 'items/style.css')).toBe(
      'A1 { bold; color: #FF0000 }\nB:B { bold; width: 100 }\n',
    );
    // 别人的修改必须看得见：第 2 行那条规则被吸收进快照
    expect(result.absorbedExternal).toEqual(['items/style.css:2']);
    expect(document.snapshot().sheets.get('items')?.rules[1]).toEqual({
      selector: 'B:B',
      decl: 'bold; width: 100',
    });
    expect(document.dirty).toBe(false);
  });
});

describe('样式：事务校验', () => {
  it('选择器认不出 / 属性不认识 / 属性不能用在这个选择器上 → 整笔拒绝', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': DATA,
      'items/style.css': 'A1 { bold }\n',
    });
    const document = await openDocument(storage, dir);

    const badSelector = document.apply({
      ops: [
        { op: 'style.set', sheet: 'items', selector: 'a1', decls: [{ key: 'bold', value: true }] },
      ],
    });
    expect(badSelector.ok).toBe(false);
    if (!badSelector.ok) expect(badSelector.problems[0]?.code).toBe('transaction/bad-style');

    const badKey = document.apply({
      ops: [
        {
          op: 'style.set',
          sheet: 'items',
          selector: 'A1',
          decls: [{ key: 'border' } as never],
        },
      ],
    });
    expect(badKey.ok).toBe(false);

    const badValue = document.apply({
      ops: [
        { op: 'style.set', sheet: 'items', selector: 'A1', decls: [{ key: 'size', value: 5 }] },
      ],
    });
    expect(badValue.ok).toBe(false);

    // width 只能用在列选择器上；列宽下限 12px（判据复用 checkStyle）
    const widthOnRect = document.apply({
      ops: [
        { op: 'style.set', sheet: 'items', selector: 'A1', decls: [{ key: 'width', value: 100 }] },
      ],
    });
    expect(widthOnRect.ok).toBe(false);

    const tooNarrow = document.apply({
      ops: [
        { op: 'style.set', sheet: 'items', selector: 'A:A', decls: [{ key: 'width', value: 4 }] },
      ],
    });
    expect(tooNarrow.ok).toBe(false);

    expect(document.dirty).toBe(false);
    expect(await textOf(dir, 'items/style.css')).toBe('A1 { bold }\n');
  });
});

describe('兜底：规则 / 坐标定位不出来时整文件重写', () => {
  it('style.css 结构坏了：整文件重写快照里的规则，并给一条 save/notice', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': DATA,
      'items/style.css': 'A1 { bold }\n不是规则\n',
    });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [
        {
          op: 'style.set',
          sheet: 'items',
          selector: 'A1',
          decls: [{ key: 'color', value: '#FF0000' }],
        },
      ],
    });

    const plan = await document.buildSavePlan();
    expect(plan.writes[0]?.kind).toBe('whole');
    expect(plan.issues.some((issue) => issue.code === 'save/notice')).toBe(true);

    const result = await document.save();
    expect(result.ok).toBe(true);
    expect(await textOf(dir, 'items/style.css')).toBe('A1 { bold; color: #FF0000 }\n');
  });

  it('formula.tsv 有坏行：整文件重写（读不出来的行会消失，并在 issues 里说明）', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': DATA,
      'items/formula.tsv': 'A1\t=1\nbroken\n',
    });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [{ op: 'formula.set', sheet: 'items', coord: 'B2', source: '=2' }],
    });

    const result = await document.save();
    expect(result.ok).toBe(true);
    expect(await textOf(dir, 'items/formula.tsv')).toBe('A1\t=1\nB2\t=2\n');
    expect(result.issues.some((issue) => issue.code === 'save/notice')).toBe(true);
  });
});

describe('formula.tsv：按坐标序增 / 删 / 换行', () => {
  it('新增公式插在坐标序里正确的位置', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': 'x\ty\n1\t2\n3\t4\n5\t6\n',
      'items/formula.tsv': 'A1\t=1\nC3\t=3\n',
    });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [{ op: 'formula.set', sheet: 'items', coord: 'B2', source: '=A1+1' }],
    });

    expect((await document.save()).ok).toBe(true);
    expect(await textOf(dir, 'items/formula.tsv')).toBe('A1\t=1\nB2\t=A1+1\nC3\t=3\n');
  });

  it('改公式只换那一行；未触碰的行一个字节不动（含 A01 这种存量写法）', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': 'x\ty\n1\t2\n',
      'items/formula.tsv': 'A01\t=1\nB2\t=2\n',
    });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [{ op: 'formula.set', sheet: 'items', coord: 'B2', source: '=SUM(A1:A1)' }],
    });

    expect((await document.save()).ok).toBe(true);
    expect(await textOf(dir, 'items/formula.tsv')).toBe('A01\t=1\nB2\t=SUM(A1:A1)\n');
  });

  it('删公式：删行；一条不剩就把文件删掉（不留空文件）', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': 'x\ty\n1\t2\n',
      'items/formula.tsv': 'B2\t=1+1\n',
    });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [{ op: 'formula.set', sheet: 'items', coord: 'B2', source: null }],
    });

    const plan = await document.buildSavePlan();
    expect(plan.writes).toEqual([
      { kind: 'delete', file: 'items/formula.tsv', base: 'B2\t=1+1\n' },
    ]);
    expect((await document.save()).ok).toBe(true);
    expect(await exists(dir, 'items/formula.tsv')).toBe(false);
    expect(document.dirty).toBe(false);
  });

  it('清空格子连带删条目；只改值（cells.set）保留条目', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': 'x\ty\n1\t2\n',
      'items/formula.tsv': 'B2\t=1+1\n',
    });
    const document = await openDocument(storage, dir);

    document.apply({
      ops: [{ op: 'cells.set', sheet: 'items', row: 1, col: 1, rows: [[textCell('9')]] }],
    });
    expect(document.dirtyUnits()).toEqual(['cell:items:1:1']);
    expect((await document.save()).written).toEqual(['items/data.tsv']);
    expect(await textOf(dir, 'items/formula.tsv')).toBe('B2\t=1+1\n');

    document.apply({ ops: [{ op: 'cells.clear', sheet: 'items', row: 1, col: 1 }] });
    expect(document.dirtyUnits()).toEqual(['cell:items:1:1', 'formula:items:B2']);
    expect((await document.save()).ok).toBe(true);
    expect(await exists(dir, 'items/formula.tsv')).toBe(false);
    expect(await textOf(dir, 'items/data.tsv')).toBe('x\ty\n1\n');
  });

  it('CRLF 的 formula.tsv：插行用 CRLF，改行不洗行尾', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': 'x\ty\n1\t2\n3\t4\n',
      'items/formula.tsv': 'A1\t=1\r\nC3\t=3\r\n',
    });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [
        { op: 'formula.set', sheet: 'items', coord: 'A1', source: '=9' },
        { op: 'formula.set', sheet: 'items', coord: 'B2', source: '=A1' },
      ],
    });

    expect((await document.save()).ok).toBe(true);
    expect(await bytesOf(dir, 'items/formula.tsv')).toEqual(
      Buffer.from('A1\t=9\r\nB2\t=A1\r\nC3\t=3\r\n', 'utf8'),
    );
  });

  it('外部改了别的坐标：保留并报出', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': 'x\ty\n1\t2\n',
      'items/formula.tsv': 'A1\t=1\nB2\t=2\n',
    });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [{ op: 'formula.set', sheet: 'items', coord: 'A1', source: null }],
    });

    await writeFile(fileOf(dir, 'items/formula.tsv'), 'A1\t=1\nB2\t=99\n', 'utf8');

    const result = await document.save();
    expect(result.ok).toBe(true);
    expect(await textOf(dir, 'items/formula.tsv')).toBe('B2\t=99\n');
    expect(result.absorbedExternal).toEqual(['items/formula.tsv:B2']);
    expect(document.snapshot().sheets.get('items')?.formulas[0]?.source).toBe('=99');
  });

  it('坐标非法 / 没以 = 开头 → 事务拒绝', async () => {
    const dir = await makeWorkbook({ 'index.sd': INDEX, 'items/data.tsv': DATA });
    const document = await openDocument(storage, dir);

    const badCoord = document.apply({
      ops: [{ op: 'formula.set', sheet: 'items', coord: 'a1', source: '=1' }],
    });
    expect(badCoord.ok).toBe(false);
    if (!badCoord.ok) expect(badCoord.problems[0]?.code).toBe('transaction/bad-formula');

    const noEquals = document.apply({
      ops: [{ op: 'formula.set', sheet: 'items', coord: 'A1', source: 'SUM(A1)' }],
    });
    expect(noEquals.ok).toBe(false);
    expect(document.dirty).toBe(false);
  });
});

describe('meta.toml：整文件重写，未知键原样带回', () => {
  it('改 name / order / freeze：未知键与 version 都还在', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': DATA,
      'items/meta.toml': 'version = 2\nname = "物品"\nfoo = "bar"\n',
    });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [
        {
          op: 'meta.set',
          sheet: 'items',
          name: '道具',
          order: 1,
          freezeRows: 1,
          freezeCols: 2,
        },
      ],
    });
    expect(document.dirtyUnits()).toEqual([
      'meta:items:name',
      'meta:items:order',
      'meta:items:freeze_rows',
      'meta:items:freeze_cols',
    ]);

    const result = await document.save();
    expect(result.ok).toBe(true);
    expect(result.written).toEqual(['items/meta.toml']);

    const parsed = loadMeta(await textOf(dir, 'items/meta.toml'));
    // 未知键只会得到一条 warn（`sheet/unknown-key`），没有 error
    expect(parsed.issues.filter((issue) => issue.level === 'error')).toEqual([]);
    expect(parsed.issues.map((issue) => issue.code)).toEqual(['sheet/unknown-key']);
    expect(parsed.raw).toEqual({
      version: 2,
      name: '道具',
      foo: 'bar',
      order: 1,
      freeze_rows: 1,
      freeze_cols: 2,
    });
    // data.tsv / style.css / index.sd 都不该被顺带写
    expect(result.written).not.toContain('items/data.tsv');
    expect(result.written).not.toContain('index.sd');
  });

  it('meta 内容没变：不写文件（字节与文件项都不动）', async () => {
    const original = 'name = "物品"\n';
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': DATA,
      'items/meta.toml': original,
    });
    const document = await openDocument(storage, dir);
    document.apply({ ops: [{ op: 'meta.set', sheet: 'items', name: '物品' }] });
    expect(document.dirty).toBe(false);

    const plan = await document.buildSavePlan();
    expect(plan.writes).toEqual([]);
    const result = await document.save();
    expect(result.written).toEqual([]);
    expect(await textOf(dir, 'items/meta.toml')).toBe(original);
  });

  it('meta.toml 不存在：按缺省 + 新值 create，缺省字段不补写', async () => {
    const dir = await makeWorkbook({ 'index.sd': INDEX, 'items/data.tsv': DATA });
    const document = await openDocument(storage, dir);
    document.apply({ ops: [{ op: 'meta.set', sheet: 'items', order: 2 }] });

    expect((await document.save()).ok).toBe(true);
    expect(await textOf(dir, 'items/meta.toml')).toBe('order = 2\n');
  });

  it('删掉键（null）＝回到缺省：表空了就写空文件，不凭空补 version', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': DATA,
      'items/meta.toml': 'name = "物品"\n',
    });
    const document = await openDocument(storage, dir);
    document.apply({ ops: [{ op: 'meta.set', sheet: 'items', name: null }] });

    expect((await document.save()).ok).toBe(true);
    expect(await textOf(dir, 'items/meta.toml')).toBe('');
    expect(document.dirty).toBe(false);
  });

  it('外部加了未知键：合并保留并报出', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': DATA,
      'items/meta.toml': 'name = "物品"\n',
    });
    const document = await openDocument(storage, dir);
    document.apply({ ops: [{ op: 'meta.set', sheet: 'items', order: 3 }] });

    await writeFile(fileOf(dir, 'items/meta.toml'), 'name = "物品"\nfoo = 1\n', 'utf8');

    const result = await document.save();
    expect(result.ok).toBe(true);
    expect(result.absorbedExternal).toEqual(['items/meta.toml:foo']);
    const parsed = loadMeta(await textOf(dir, 'items/meta.toml'));
    expect(parsed.raw).toEqual({ name: '物品', foo: 1, order: 3 });
  });

  it('值非法：事务拒绝（order 非整数、name 空串）', async () => {
    const dir = await makeWorkbook({ 'index.sd': INDEX, 'items/data.tsv': DATA });
    const document = await openDocument(storage, dir);

    const badOrder = document.apply({ ops: [{ op: 'meta.set', sheet: 'items', order: 1.5 }] });
    expect(badOrder.ok).toBe(false);
    if (!badOrder.ok) expect(badOrder.problems[0]?.code).toBe('transaction/bad-meta');

    const emptyName = document.apply({ ops: [{ op: 'meta.set', sheet: 'items', name: '' }] });
    expect(emptyName.ok).toBe(false);

    const negative = document.apply({
      ops: [{ op: 'meta.set', sheet: 'items', freezeRows: -1 }],
    });
    expect(negative.ok).toBe(false);
    expect(document.dirty).toBe(false);
  });
});

describe('多文件保存', () => {
  it('样式 + 公式 + meta 一次写三个文件，data.tsv 不在其中', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': Buffer.from('x\ty\r\n1\t2\r\n', 'utf8'),
    });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [
        { op: 'style.set', sheet: 'items', selector: 'A1', decls: [{ key: 'bold', value: true }] },
        { op: 'formula.set', sheet: 'items', coord: 'B2', source: '=A1' },
        { op: 'meta.set', sheet: 'items', name: '道具' },
      ],
    });

    const result = await document.save();
    expect(result.ok).toBe(true);
    expect(result.written).toEqual(['items/style.css', 'items/formula.tsv', 'items/meta.toml']);
    expect(result.absorbedExternal).toEqual([]);
    expect(await textOf(dir, 'items/style.css')).toBe('A1 { bold }\n');
    expect(await textOf(dir, 'items/formula.tsv')).toBe('B2\t=A1\n');
    expect(loadMeta(await textOf(dir, 'items/meta.toml')).raw).toEqual({ name: '道具' });
    expect(document.dirty).toBe(false);
  });

  it('第二个文件写失败：已写文件的 baseline 前进，未写的仍在 dirty', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'a/data.tsv': DATA,
      'a/style.css': 'A1 { bold }\n',
      'b/data.tsv': DATA,
      'b/style.css': 'A1 { bold }\n',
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
        {
          op: 'style.set',
          sheet: 'a',
          selector: 'A1',
          decls: [{ key: 'color', value: '#FF0000' }],
        },
        {
          op: 'style.set',
          sheet: 'b',
          selector: 'A1',
          decls: [{ key: 'color', value: '#FF0000' }],
        },
      ],
    });

    const result = await document.save();
    expect(result.ok).toBe(false);
    expect(result.failed).toEqual({ file: 'b/style.css', message: '模拟磁盘写失败' });
    expect(result.written).toEqual(['a/style.css']);
    expect(await textOf(dir, 'a/style.css')).toBe('A1 { bold; color: #FF0000 }\n');
    expect(await textOf(dir, 'b/style.css')).toBe('A1 { bold }\n');
    // 已写的那条不再是 dirty，没写的还在
    expect(document.dirtyUnits()).toEqual(['style:b:A1']);
  });

  it('check 闸门拦在拟写出的字节上：磁盘上的样式 error 让整单不写', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': DATA,
      'items/style.css': 'A:A { width: 4 }\n',
    });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [
        { op: 'style.set', sheet: 'items', selector: 'A1', decls: [{ key: 'bold', value: true }] },
      ],
    });

    const before = await bytesOf(dir, 'items/style.css');
    const result = await document.save();
    expect(result.blocked).toBe(true);
    expect(result.written).toEqual([]);
    expect(result.issues.some((issue) => issue.code === 'style/width-min')).toBe(true);
    expect(await bytesOf(dir, 'items/style.css')).toEqual(before);
    expect(document.dirty).toBe(true);
  });

  it('revert：样式 / 公式 / meta 都回到 baseline', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': DATA,
      'items/style.css': 'A1 { bold }\n',
      'items/formula.tsv': 'A1\t=1\n',
      'items/meta.toml': 'name = "物品"\n',
    });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [
        {
          op: 'style.set',
          sheet: 'items',
          selector: 'A1',
          decls: [{ key: 'color', value: '#FF0000' }],
        },
        { op: 'formula.set', sheet: 'items', coord: 'A1', source: '=2' },
        { op: 'meta.set', sheet: 'items', name: '道具' },
      ],
    });
    expect(document.dirty).toBe(true);

    document.revert();
    expect(document.dirty).toBe(false);
    const sheet = document.snapshot().sheets.get('items');
    expect(sheet?.rules).toEqual([{ selector: 'A1', decl: 'bold' }]);
    expect(sheet?.formulas).toEqual([{ coordinate: { row: 1, col: 1 }, source: '=1' }]);
    expect(sheet?.metaRaw).toEqual({ name: '物品' });
  });
});
