import type { Dirent } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseTsv } from '@sheetdown/codec';
import { type Cell, cellValue, type SheetSnapshot, textCell } from '@sheetdown/model';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createFileSystemStorage,
  openDocument,
  ReconcileChoiceError,
  reconcile,
} from '../src/index.js';

const storage = createFileSystemStorage();
const INDEX = 'version = 2\n';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'sheetdown-document-external-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function makeWorkbook(files: Record<string, string>): Promise<string> {
  const dir = path.join(root, 'wb');
  for (const [relative, content] of Object.entries(files)) {
    const file = path.join(dir, ...relative.split('/'));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content, 'utf8');
  }
  return dir;
}

function fileOf(dir: string, relative: string): string {
  return path.join(dir, ...relative.split('/'));
}

async function textOf(dir: string, relative: string): Promise<string> {
  return readFile(fileOf(dir, relative), 'utf8');
}

/** 整棵目录的逐字节快照：用来证明"冲突时磁盘零变化"。 */
async function snapshotOf(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (relative: string): Promise<void> => {
    let entries: Dirent[] = [];
    try {
      entries = await readdir(path.join(dir, relative), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const next = relative === '' ? entry.name : `${relative}/${entry.name}`;
      if (entry.isDirectory()) await walk(next);
      else out[next] = await textOf(dir, next);
    }
  };
  await walk('');
  return out;
}

/** 一行读成人看得懂的样子：`['1', 'goblin']`。 */
function rowText(row: readonly Cell[] | undefined): string[] {
  return (row ?? []).map((cell) => cellValue(cell));
}

const DATA = 'id\tname\n1\tgoblin\n';

/* ------------------------------------------------------------------ 纯函数 */

function snapFrom(dir: string, data: string, extra: Partial<SheetSnapshot> = {}): SheetSnapshot {
  const parsed = parseTsv(data);
  return {
    dir,
    diskDir: null,
    data: parsed.data,
    extent: {
      rows: parsed.data.length,
      cols: parsed.data.reduce((width, row) => Math.max(width, row.length), 0),
    },
    rules: [],
    meta: null,
    metaRaw: null,
    formulas: [],
    ...extra,
  };
}

describe('reconcile 是纯函数：base / ours / theirs 进，merged + 冲突清单出', () => {
  const base = new Map([['items', snapFrom('items', 'id\tname\n1\tgoblin\n')]]);
  const ours = new Map([['items', snapFrom('items', 'id\tname\n1\torc\n')]]);
  const theirs = new Map([['items', snapFrom('items', 'id\tname\n2\tgoblin\n')]]);

  it('同一行不同列也是同一条冲突（单位是行），选了就整行取那一边', () => {
    const result = reconcile({ base, ours, theirs }, { 'row:items:1': 'ours' });
    expect(result.conflicts).toHaveLength(1);
    expect(result.conflicts[0]?.unit).toEqual({ kind: 'row', sheet: 'items', row: 1 });
    const row = result.merged.get('items')?.data[1];
    expect(rowText(row)).toEqual(['1', 'orc']);
  });

  it('选 theirs 就整行取磁盘那份', () => {
    const result = reconcile({ base, ours, theirs }, { 'row:items:1': 'theirs' });
    expect(rowText(result.merged.get('items')?.data[1])).toEqual(['2', 'goblin']);
  });

  it('漏选一个结果不等的单元：抛错，不静默取默认值', () => {
    expect(() => reconcile({ base, ours, theirs })).toThrow(ReconcileChoiceError);
    expect(() => reconcile({ base, ours, theirs }, {})).toThrow(/row:items:1/u);
  });

  it('我方删掉一条规则 / 一条公式：合并结果里不会复活', () => {
    const full = snapFrom('items', DATA, {
      rules: [{ selector: 'B2', decl: 'bold' }],
      formulas: [{ coordinate: { row: 2, col: 2 }, source: '=x*2' }],
    });
    const stripped = snapFrom('items', DATA);
    const result = reconcile({
      base: new Map([['items', full]]),
      ours: new Map([['items', stripped]]),
      theirs: new Map([['items', full]]),
    });
    expect(result.conflicts).toEqual([]);
    expect(result.merged.get('items')?.rules).toEqual([]);
    expect(result.merged.get('items')?.formulas).toEqual([]);
  });

  it('只对方改的单元进 absorbed，不需要选边', () => {
    const quiet = new Map([['items', snapFrom('items', 'id\tname\n1\tgoblin\n')]]);
    const edited = new Map([['items', snapFrom('items', 'id\tname\n1\torc\n')]]);
    const result = reconcile({ base: quiet, ours: quiet, theirs: edited });
    expect(result.conflicts).toHaveLength(0);
    expect(result.absorbed.map((change) => change.unit)).toEqual([
      { kind: 'row', sheet: 'items', row: 1 },
    ]);
    expect(rowText(result.merged.get('items')?.data[1])).toEqual(['1', 'orc']);
  });
});

/* ------------------------------------------------------------------ 检测 */

describe('checkExternal：单元级粒度与类别', () => {
  it('双方改同一行不同列：一条行冲突，带 base / ours / theirs 三元', async () => {
    const dir = await makeWorkbook({ 'index.sd': INDEX, 'items/data.tsv': DATA });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [{ op: 'cells.set', sheet: 'items', row: 1, col: 1, rows: [[textCell('orc')]] }],
    });
    await writeFile(fileOf(dir, 'items/data.tsv'), 'id\tname\n2\tgoblin\n', 'utf8');

    const report = await document.checkExternal();
    expect(report.changes).toHaveLength(1);
    const change = report.changes[0];
    expect(change?.unit).toEqual({ kind: 'row', sheet: 'items', row: 1 });
    expect(change?.category).toBe('conflicting');
    expect(change?.code).toBe('save/conflict');
    if (change === undefined || change.kind !== 'row') throw new Error('应该是行单元');
    expect(rowText(change.base)).toEqual(['1', 'goblin']);
    expect(rowText(change.ours)).toEqual(['1', 'orc']);
    expect(rowText(change.theirs)).toEqual(['2', 'goblin']);
    expect(report.conflicts).toEqual([change]);
    // 检测本身不改状态、不写盘
    expect(document.dirty).toBe(true);
    expect(await textOf(dir, 'items/data.tsv')).toBe('id\tname\n2\tgoblin\n');
  });

  it('外部改 A 行、我方改 B 行：A 行是 untouched，B 行根本不出现', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': 'id\tname\n1\tgoblin\n2\tslime\n',
    });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [{ op: 'cells.set', sheet: 'items', row: 2, col: 1, rows: [[textCell('ooze')]] }],
    });
    await writeFile(fileOf(dir, 'items/data.tsv'), 'id\tname\n1\thobgoblin\n2\tslime\n', 'utf8');

    const report = await document.checkExternal();
    expect(report.conflicts).toEqual([]);
    expect(report.changes.map((change) => [change.unit, change.category])).toEqual([
      [{ kind: 'row', sheet: 'items', row: 1 }, 'untouched'],
    ]);
  });

  it('外部改 A 行、我方改 B 行：A 行进 absorbedExternal，两个改动都在盘上', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': 'id\tname\n1\tgoblin\n2\tslime\n',
    });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [{ op: 'cells.set', sheet: 'items', row: 2, col: 1, rows: [[textCell('ooze')]] }],
    });
    await writeFile(fileOf(dir, 'items/data.tsv'), 'id\tname\n1\thobgoblin\n2\tslime\n', 'utf8');

    const result = await document.save();
    expect(result.ok).toBe(true);
    expect(result.absorbedExternal).toEqual(['items:2']);
    expect(await textOf(dir, 'items/data.tsv')).toBe('id\tname\n1\thobgoblin\n2\tooze\n');
    expect(document.dirty).toBe(false);
  });

  it('样式与公式的粒度分别是规则与坐标', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': 'id\tname\n1\tgoblin\n',
      'items/style.css': 'B2 { bold }\n',
      'items/formula.tsv': 'B2\t=x*2\n',
    });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [
        {
          op: 'style.set',
          sheet: 'items',
          selector: 'B2',
          decls: [{ key: 'bg', value: '#FFFFFF' }],
        },
        { op: 'formula.set', sheet: 'items', coord: 'B2', source: '=y*2' },
      ],
    });
    await writeFile(fileOf(dir, 'items/style.css'), 'B2 { bold; size: 14 }\n', 'utf8');
    await writeFile(fileOf(dir, 'items/formula.tsv'), 'B2\t=z*2\n', 'utf8');

    const report = await document.checkExternal();
    expect(report.conflicts.map((change) => change.unit)).toEqual([
      { kind: 'style', sheet: 'items', selector: 'B2' },
      { kind: 'formula', sheet: 'items', coord: '2:2' },
    ]);
    const [style, formula] = report.conflicts;
    if (style === undefined || style.kind !== 'style') throw new Error('应该是规则单元');
    expect(style.theirs).toBe('bold; size: 14');
    if (formula === undefined || formula.kind !== 'formula') throw new Error('应该是坐标单元');
    expect([formula.base, formula.ours, formula.theirs]).toEqual(['=x*2', '=y*2', '=z*2']);
  });

  it('外部 fmt 过（字节变、语义不变）：无冲突、无吸收，可直接保存', async () => {
    const dir = await makeWorkbook({ 'index.sd': INDEX, 'items/data.tsv': DATA });
    const document = await openDocument(storage, dir);
    await writeFile(fileOf(dir, 'items/data.tsv'), 'id\tname\r\n1\tgoblin\r\n', 'utf8');

    const report = await document.checkExternal();
    expect(report.changes).toEqual([]);
    expect(report.conflicts).toEqual([]);
    expect(report.byteChanged).toEqual(['items/data.tsv']);

    const result = await document.save();
    expect(result.ok).toBe(true);
    expect(result.absorbedExternal).toEqual([]);
    expect(await textOf(dir, 'items/data.tsv')).toBe('id\tname\r\n1\tgoblin\r\n');
  });

  it('meta 的粒度是键：对方改 name，我方改 order，只报 name', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': DATA,
      'items/meta.toml': 'version = 2\nname = "Items"\norder = 1\n',
    });
    const document = await openDocument(storage, dir);
    document.apply({ ops: [{ op: 'meta.set', sheet: 'items', order: 2 }] });
    await writeFile(
      fileOf(dir, 'items/meta.toml'),
      'version = 2\nname = "Other"\norder = 1\n',
      'utf8',
    );

    const report = await document.checkExternal();
    expect(report.conflicts).toEqual([]);
    expect(report.changes.map((change) => change.unit)).toEqual([
      { kind: 'meta', sheet: 'items', key: 'name' },
    ]);
  });

  it('我方改了又改回：不算我方改过', async () => {
    const dir = await makeWorkbook({ 'index.sd': INDEX, 'items/data.tsv': DATA });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [{ op: 'cells.set', sheet: 'items', row: 1, col: 1, rows: [[textCell('orc')]] }],
    });
    document.apply({
      ops: [{ op: 'cells.set', sheet: 'items', row: 1, col: 1, rows: [[textCell('goblin')]] }],
    });
    await writeFile(fileOf(dir, 'items/data.tsv'), 'id\tname\n2\tgoblin\n', 'utf8');

    const report = await document.checkExternal();
    expect(report.conflicts).toEqual([]);
    expect(report.changes.map((change) => [change.unit, change.category])).toEqual([
      [{ kind: 'row', sheet: 'items', row: 1 }, 'untouched'],
    ]);
  });
});

/* ------------------------------------------------------------------ 冲突时 save */

describe('冲突时 save：拒绝，磁盘零变化', () => {
  it('双方改同一格：save 拒绝、一个字节不写、phase 进 conflict', async () => {
    const dir = await makeWorkbook({ 'index.sd': INDEX, 'items/data.tsv': DATA });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [{ op: 'cells.set', sheet: 'items', row: 1, col: 1, rows: [[textCell('orc')]] }],
    });
    await writeFile(fileOf(dir, 'items/data.tsv'), 'id\tname\n1\thobgoblin\n', 'utf8');
    const before = await snapshotOf(dir);

    expect(document.phase).toBe('ready');
    const result = await document.save();
    expect(result.ok).toBe(false);
    expect(result.written).toEqual([]);
    expect(result.applied).toEqual([]);
    expect(result.conflict?.files).toEqual(['items/data.tsv']);
    expect(result.conflict?.conflicts.map((change) => change.unit)).toEqual([
      { kind: 'row', sheet: 'items', row: 1 },
    ]);
    expect(document.phase).toBe('conflict');
    expect(await snapshotOf(dir)).toEqual(before);
  });

  it('打开之后外部删掉 index.sd：报结构冲突，save 拒绝且磁盘零变化', async () => {
    const dir = await makeWorkbook({ 'index.sd': INDEX, 'items/data.tsv': DATA });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [{ op: 'cells.set', sheet: 'items', row: 1, col: 1, rows: [[textCell('orc')]] }],
    });
    await rm(fileOf(dir, 'index.sd'), { force: true });
    const before = await snapshotOf(dir);

    // 不抛 `DocumentOpenError`：这是一个**已经打开**的文档，根结构坏了是冲突，不是打不开。
    const report = await document.checkExternal();
    expect(report.conflicts).toHaveLength(1);
    expect(report.conflicts[0]?.code).toBe('save/dir-missing');
    expect(report.conflicts[0]?.unit).toEqual({ kind: 'dir', dir: '.' });

    const result = await document.save();
    expect(result.ok).toBe(false);
    expect(result.written).toEqual([]);
    expect(result.conflict?.files).toEqual(['.']);
    expect(document.phase).toBe('conflict');
    expect(await snapshotOf(dir)).toEqual(before);
  });

  it('三种出口之后回到 ready', async () => {
    const dir = await makeWorkbook({ 'index.sd': INDEX, 'items/data.tsv': DATA });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [{ op: 'cells.set', sheet: 'items', row: 1, col: 1, rows: [[textCell('orc')]] }],
    });
    await writeFile(fileOf(dir, 'items/data.tsv'), 'id\tname\n1\thobgoblin\n', 'utf8');
    await document.save();
    expect(document.phase).toBe('conflict');

    await document.resolveReload();
    expect(document.phase).toBe('ready');
    expect(document.dirty).toBe(false);
    expect(document.snapshot().sheets.get('items')?.data[1]).toEqual(
      parseTsv('id\tname\n1\thobgoblin\n').data[1],
    );
  });
});

/* ------------------------------------------------------------------ 结构 */

describe('结构冲突：判据就是"基线里那些目录还在不在、名字对不对"', () => {
  it('外部删了一张 sheet、我方没碰：只吸收删除并记录', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': DATA,
      'notes/data.tsv': 'body\n',
    });
    const document = await openDocument(storage, dir);
    await rm(fileOf(dir, 'items'), { recursive: true, force: true });

    const report = await document.checkExternal();
    expect(report.changes.map((change) => [change.unit, change.category])).toEqual([
      [{ kind: 'dir', dir: 'items' }, 'untouched'],
    ]);

    const result = await document.save();
    expect(result.ok).toBe(true);
    expect(result.absorbedExternal).toEqual(['items']);
    expect(document.snapshot().sheets.has('items')).toBe(false);
    expect(document.dirty).toBe(false);
    // 磁盘上什么都没被"补回来"
    expect(await textOf(dir, 'notes/data.tsv')).toBe('body\n');
  });

  it('外部新建了一张 sheet：吸收进快照，不算我们的改动', async () => {
    const dir = await makeWorkbook({ 'index.sd': INDEX, 'items/data.tsv': DATA });
    const document = await openDocument(storage, dir);
    await mkdir(fileOf(dir, 'extra'), { recursive: true });
    await writeFile(fileOf(dir, 'extra/data.tsv'), 'a\n1\n', 'utf8');

    const result = await document.save();
    expect(result.ok).toBe(true);
    expect(result.absorbedExternal).toEqual(['extra']);
    expect(document.snapshot().sheets.has('extra')).toBe(true);
    expect(document.dirty).toBe(false);
  });

  it('外部删了一张 sheet、我方也改了它：save/external-deleted', async () => {
    const dir = await makeWorkbook({ 'index.sd': INDEX, 'items/data.tsv': DATA });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [{ op: 'cells.set', sheet: 'items', row: 1, col: 1, rows: [[textCell('orc')]] }],
    });
    await rm(fileOf(dir, 'items'), { recursive: true, force: true });

    const result = await document.save();
    expect(result.ok).toBe(false);
    expect(result.written).toEqual([]);
    expect(result.conflict?.conflicts[0]?.code).toBe('save/external-deleted');
    expect(result.conflict?.files).toEqual(['items']);
  });

  it('我方删、对方改同一张 sheet：save/external-edited', async () => {
    const dir = await makeWorkbook({ 'index.sd': INDEX, 'items/data.tsv': DATA });
    const document = await openDocument(storage, dir);
    await writeFile(fileOf(dir, 'items/data.tsv'), 'id\tname\n1\thobgoblin\n', 'utf8');
    document.apply({ ops: [{ op: 'sheet.delete', sheet: 'items' }] });

    const result = await document.save();
    expect(result.ok).toBe(false);
    expect(result.conflict?.conflicts[0]?.code).toBe('save/external-edited');
    // 一个字节不动：那张表还在原地
    expect(await textOf(dir, 'items/data.tsv')).toBe('id\tname\n1\thobgoblin\n');
  });

  it('我方要删 / 改名的目录已经不在磁盘上：save/dir-missing', async () => {
    const dir = await makeWorkbook({ 'index.sd': INDEX, 'items/data.tsv': DATA });
    const document = await openDocument(storage, dir);
    await rm(fileOf(dir, 'items'), { recursive: true, force: true });
    document.apply({ ops: [{ op: 'sheet.delete', sheet: 'items' }] });

    const result = await document.save();
    expect(result.ok).toBe(false);
    expect(result.conflict?.conflicts[0]?.code).toBe('save/dir-missing');
  });

  it('我方要新建的目录名被外部占了：save/dir-taken', async () => {
    const dir = await makeWorkbook({ 'index.sd': INDEX, 'items/data.tsv': DATA });
    const document = await openDocument(storage, dir);
    document.apply({ ops: [{ op: 'sheet.create', sheet: 'extra' }] });
    await mkdir(fileOf(dir, 'extra'), { recursive: true });
    await writeFile(fileOf(dir, 'extra/data.tsv'), 'theirs\n', 'utf8');

    const result = await document.save();
    expect(result.ok).toBe(false);
    expect(result.conflict?.conflicts[0]?.code).toBe('save/dir-taken');
    expect(await textOf(dir, 'extra/data.tsv')).toBe('theirs\n');
  });
});

/* ------------------------------------------------------------------ 解决 */

describe('resolveMerge：按单元选 ours / theirs', () => {
  it('同一行不同列：选 ours 就整行取本地，save 之后磁盘是整行替换', async () => {
    const dir = await makeWorkbook({ 'index.sd': INDEX, 'items/data.tsv': DATA });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [{ op: 'cells.set', sheet: 'items', row: 1, col: 1, rows: [[textCell('orc')]] }],
    });
    await writeFile(fileOf(dir, 'items/data.tsv'), 'id\tname\n2\tgoblin\n', 'utf8');

    const merged = await document.resolveMerge({ 'row:items:1': 'ours' });
    expect(merged.conflicts.map((change) => change.unit)).toEqual([
      { kind: 'row', sheet: 'items', row: 1 },
    ]);
    // 合并后 baseline 是磁盘那一行、快照是本地那一行，于是整行的两格都成了 dirty
    expect(merged.dirty).toEqual(['cell:items:1:0', 'cell:items:1:1']);

    const result = await document.save();
    expect(result.ok).toBe(true);
    // 单位是行：对方的 `2` 也一起被换掉了，这正是"整行取一边"的含义
    expect(await textOf(dir, 'items/data.tsv')).toBe('id\tname\n1\torc\n');
  });

  it('选 theirs：就地变 clean，save 什么都不写', async () => {
    const dir = await makeWorkbook({ 'index.sd': INDEX, 'items/data.tsv': DATA });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [{ op: 'cells.set', sheet: 'items', row: 1, col: 1, rows: [[textCell('orc')]] }],
    });
    await writeFile(fileOf(dir, 'items/data.tsv'), 'id\tname\n2\tgoblin\n', 'utf8');

    const merged = await document.resolveMerge({ 'row:items:1': 'theirs' });
    expect(merged.dirty).toEqual([]);
    expect(document.dirty).toBe(false);
    const result = await document.save();
    expect(result.ok).toBe(true);
    expect(result.written).toEqual([]);
  });

  it('漏选一个不相等单元：抛错，磁盘与 revision 都不动', async () => {
    const dir = await makeWorkbook({ 'index.sd': INDEX, 'items/data.tsv': DATA });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [{ op: 'cells.set', sheet: 'items', row: 1, col: 1, rows: [[textCell('orc')]] }],
    });
    await writeFile(fileOf(dir, 'items/data.tsv'), 'id\tname\n2\tgoblin\n', 'utf8');
    const before = await snapshotOf(dir);
    const revision = document.revision;

    await expect(document.resolveMerge({})).rejects.toBeInstanceOf(ReconcileChoiceError);
    // 抛错之后什么都没变：磁盘逐字节相同，revision 没前进
    expect(await snapshotOf(dir)).toEqual(before);
    expect(document.revision).toBe(revision);

    const merged = await document.resolveMerge({ 'row:items:1': 'ours' });
    expect(merged.revision).toBe(revision + 1);
  });

  it('结构冲突整份取：我方删、对方改，选 theirs 表还在且 clean', async () => {
    const dir = await makeWorkbook({ 'index.sd': INDEX, 'items/data.tsv': DATA });
    const document = await openDocument(storage, dir);
    await writeFile(fileOf(dir, 'items/data.tsv'), 'id\tname\n1\thobgoblin\n', 'utf8');
    document.apply({ ops: [{ op: 'sheet.delete', sheet: 'items' }] });

    const merged = await document.resolveMerge({ 'dir:items': 'theirs' });
    expect(merged.dirty).toEqual([]);
    expect(document.dirty).toBe(false);
    expect(await textOf(dir, 'items/data.tsv')).toBe('id\tname\n1\thobgoblin\n');
  });

  it('结构冲突整份取：我方删、对方改，选 ours 就整张表进 .trash', async () => {
    const dir = await makeWorkbook({ 'index.sd': INDEX, 'items/data.tsv': DATA });
    const document = await openDocument(storage, dir);
    await writeFile(fileOf(dir, 'items/data.tsv'), 'id\tname\n1\thobgoblin\n', 'utf8');
    document.apply({ ops: [{ op: 'sheet.delete', sheet: 'items' }] });

    const merged = await document.resolveMerge({ 'dir:items': 'ours' });
    expect(merged.dirty).toEqual(['sheet:items']);

    const result = await document.save();
    expect(result.ok).toBe(true);
    await expect(textOf(dir, 'items/data.tsv')).rejects.toThrow();
    expect(result.applied.some((step) => step.startsWith('trash items -> .trash/'))).toBe(true);
  });
});

describe('两种粗暴出口', () => {
  it('resolveReload：丢弃本地，快照整份等于磁盘', async () => {
    const dir = await makeWorkbook({ 'index.sd': INDEX, 'items/data.tsv': DATA });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [{ op: 'cells.set', sheet: 'items', row: 1, col: 1, rows: [[textCell('orc')]] }],
    });
    await writeFile(fileOf(dir, 'items/data.tsv'), 'id\tname\n3\tslime\n', 'utf8');

    const revision = document.revision;
    const reloaded = await document.resolveReload();
    expect(reloaded.revision).toBe(revision + 1);
    expect(document.dirty).toBe(false);
    expect(rowText(document.snapshot().sheets.get('items')?.data[1])).toEqual(['3', 'slime']);
  });

  it('resolveKeepMine：本地覆盖磁盘，对方未触碰的单元照旧保留', async () => {
    const dir = await makeWorkbook({ 'index.sd': INDEX, 'items/data.tsv': DATA });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [{ op: 'cells.set', sheet: 'items', row: 0, col: 1, rows: [[textCell('title')]] }],
    });
    // 对方改了表头的另一列（同一行 → 冲突），还顺手加了一行（不是我们的区间 → 吸收）
    await writeFile(fileOf(dir, 'items/data.tsv'), 'Id\tname\n1\tgoblin\n2\torc\n', 'utf8');

    // 正常保存会拒绝：表头那一行双方都改了
    const refused = await document.save();
    expect(refused.ok).toBe(false);
    expect(refused.conflict?.conflicts.map((change) => change.unit)).toEqual([
      { kind: 'row', sheet: 'items', row: 0 },
    ]);

    const result = await document.resolveKeepMine();
    expect(result.ok).toBe(true);
    expect(result.conflict).toBeNull();
    // 我们脏的是表头那一行（整行取本地）；对方加的第 3 行不是我们的区间，原样保留
    expect(await textOf(dir, 'items/data.tsv')).toBe('id\ttitle\n1\tgoblin\n2\torc\n');
    expect(result.absorbedExternal).toEqual(['items:3']);
    expect(document.phase).toBe('ready');
  });
});

/**
 * 末尾空行也是语义：`a\n` 是 1 行、`a\n\n` 是 2 行（spec 02 §3）。
 *
 * 这一组守的是"加行"这个功能带来的那一层：行**存在与否**必须参与三方比较。
 * 不参与的话，外部删掉一个末尾空行时我们看不见，保存就会拿着一个已经不存在的行号去 patch，
 * 最后以 `DocumentSelfCheckError`（内部不变式被破坏）收场——那是把"没看见外部改动"报成"代码坏了"。
 */
describe('末尾空行的存在与否参与三方比较', () => {
  it('对方在末尾加了一个空行：吸收它，不是冲突，保存也不把它抹掉', async () => {
    const dir = await makeWorkbook({ 'index.sd': INDEX, 'items/data.tsv': DATA });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [{ op: 'cells.set', sheet: 'items', row: 1, col: 1, rows: [[textCell('orc')]] }],
    });
    await writeFile(fileOf(dir, 'items/data.tsv'), `${DATA}\n`, 'utf8');

    const saved = await document.save();
    expect(saved.ok).toBe(true);
    expect(saved.absorbedExternal).toEqual(['items:3']);
    expect(await textOf(dir, 'items/data.tsv')).toBe('id\tname\n1\torc\n\n');
    expect(document.snapshot().sheets.get('items')?.extent.rows).toBe(3);
    expect(document.dirtyUnits()).toEqual([]);
  });

  it('对方删掉了末尾的空行：跟着消失，不把这一行又写回去', async () => {
    const dir = await makeWorkbook({ 'index.sd': INDEX, 'items/data.tsv': `${DATA}\n` });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [{ op: 'cells.set', sheet: 'items', row: 1, col: 1, rows: [[textCell('orc')]] }],
    });
    await writeFile(fileOf(dir, 'items/data.tsv'), DATA, 'utf8');

    const saved = await document.save();
    expect(saved.ok).toBe(true);
    expect(saved.absorbedExternal).toEqual(['items:3']);
    expect(await textOf(dir, 'items/data.tsv')).toBe('id\tname\n1\torc\n');
    expect(document.snapshot().sheets.get('items')?.extent.rows).toBe(2);
    expect(document.dirtyUnits()).toEqual([]);
  });

  it('双方都动了同一行"存在与否"：是冲突，三元里缺的那一边是 undefined', () => {
    const base = new Map([['items', snapFrom('items', DATA)]]);
    const ours = new Map([['items', snapFrom('items', `${DATA}\n`)]]);
    const theirs = new Map([['items', snapFrom('items', 'id\tname\n1\tgoblin\n2\torc\n')]]);

    const report = reconcile({ base, ours, theirs }, { 'row:items:2': 'theirs' });
    expect(report.conflicts).toHaveLength(1);
    const change = report.conflicts[0];
    expect(change?.kind).toBe('row');
    if (change?.kind !== 'row') throw new Error('应该是行冲突');
    expect(change.base).toBeUndefined();
    expect(change.ours).toEqual([]);
    expect(rowText(change.theirs)).toEqual(['2', 'orc']);
    expect(rowText(report.merged.get('items')?.data[2])).toEqual(['2', 'orc']);
  });
});
