import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { textCell } from '@sheetdown/model';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  checkWorkbook,
  createFileSystemStorage,
  openDocument,
  openWorkbook,
  type Storage,
} from '../src/index.js';
import { memoryStorage } from './helpers.js';

const storage = createFileSystemStorage();
const INDEX = 'version = 2\n';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'sheetdown-document-sheets-'));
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

async function textOf(dir: string, relative: string): Promise<string> {
  return readFile(fileOf(dir, relative), 'utf8');
}

async function bytesOf(dir: string, relative: string): Promise<Buffer> {
  return readFile(fileOf(dir, relative));
}

async function names(dir: string, relative = ''): Promise<string[]> {
  return (await readdir(fileOf(dir, relative))).sort();
}

async function diskExists(dir: string, relative: string): Promise<boolean> {
  return stat(fileOf(dir, relative)).then(
    () => true,
    () => false,
  );
}

async function errorCodes(dir: string): Promise<string[]> {
  const report = await checkWorkbook(storage, dir);
  return report.issues.filter((issue) => issue.level === 'error').map((issue) => issue.code);
}

/** `.trash/` 里的条目（按名字排序）。`.trash` 不存在时返回空表。 */
async function trashEntries(dir: string): Promise<string[]> {
  if (!(await diskExists(dir, '.trash'))) return [];
  return (await readdir(fileOf(dir, '.trash'))).sort();
}

const DATA = 'id\tname\n1\tgoblin\n';

describe('sheet.create：空 sheet 就是一个空 data.tsv', () => {
  it('步骤是「先建目录、再写 data.tsv」，写出来是 0 字节，读回来 0 行，check 没有 error', async () => {
    const dir = await makeWorkbook({ 'index.sd': INDEX, 'items/data.tsv': DATA });
    const document = await openDocument(storage, dir);

    const applied = document.apply({ ops: [{ op: 'sheet.create', sheet: 'notes' }] });
    expect(applied.ok).toBe(true);
    expect(applied.ok && applied.warnings).toEqual([]);
    expect(document.dirtyUnits()).toEqual(['sheet:notes']);

    const plan = await document.buildSavePlan();
    expect(plan.steps).toEqual([
      { kind: 'structure', action: { kind: 'createDir', sheet: 'notes', path: 'notes' } },
      { kind: 'write', write: { kind: 'create', file: 'notes/data.tsv', text: '' } },
    ]);

    const result = await document.save();
    expect(result.ok).toBe(true);
    expect(result.written).toEqual(['notes/data.tsv']);
    expect(result.applied).toEqual(['mkdir notes', 'notes/data.tsv']);

    expect((await bytesOf(dir, 'notes/data.tsv')).length).toBe(0);
    const opened = await openWorkbook(storage, dir);
    expect(opened.sheets.find((sheet) => sheet.dir === 'notes')?.data).toEqual([]);
    expect(await errorCodes(dir)).toEqual([]);
    expect(document.dirty).toBe(false);
  });

  it('同一笔事务里「先建再填格」也行：试算过的草稿对后面的 op 可见', async () => {
    const dir = await makeWorkbook({ 'index.sd': INDEX, 'items/data.tsv': DATA });
    const document = await openDocument(storage, dir);

    const applied = document.apply({
      ops: [
        { op: 'sheet.create', sheet: 'notes' },
        {
          op: 'cells.set',
          sheet: 'notes',
          row: 0,
          col: 0,
          rows: [[{ kind: 'text', value: 'hello' }]],
        },
      ],
    });
    expect(applied.ok).toBe(true);

    expect((await document.save()).ok).toBe(true);
    expect(await textOf(dir, 'notes/data.tsv')).toBe('hello\n');
  });

  it('重名 / 非法名 / 路径穿越直接拒：目录名已被占用、不动磁盘', async () => {
    const dir = await makeWorkbook({ 'index.sd': INDEX, 'items/data.tsv': DATA });
    const document = await openDocument(storage, dir);

    const taken = document.apply({ ops: [{ op: 'sheet.create', sheet: 'items' }] });
    expect(taken.ok).toBe(false);
    if (!taken.ok) expect(taken.problems[0]?.code).toBe('save/dir-taken');

    const outside = document.apply({ ops: [{ op: 'sheet.create', sheet: '../x' }] });
    expect(outside.ok).toBe(false);
    if (!outside.ok) expect(outside.problems[0]?.code).toBe('save/path-outside');

    for (const name of ['a/b', 'CON', ' pad', 'trail.', '.trash']) {
      const rejected = document.apply({ ops: [{ op: 'sheet.create', sheet: name }] });
      expect(rejected.ok).toBe(false);
      if (!rejected.ok) expect(rejected.problems[0]?.code).toBe('save/illegal-sheet-name');
    }

    expect(document.dirty).toBe(false);
    expect(await diskExists(dir, 'x')).toBe(false);
  });
});

describe('sheet.delete：只移进 .trash/，永不 rm', () => {
  it('整目录（四个受管文件一起）进 .trash/<名>-<时间戳>/，workbook 里再也看不到它', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': DATA,
      'items/style.css': 'A1 { bold }\n',
      'items/meta.toml': 'version = 2\nname = "道具"\n',
      'items/formula.tsv': 'A2\t=SUM(1; 2)\n',
      'other/data.tsv': 'id\n1\n',
    });
    const document = await openDocument(storage, dir);

    expect(document.apply({ ops: [{ op: 'sheet.delete', sheet: 'items' }] }).ok).toBe(true);
    expect(document.dirtyUnits()).toEqual(['sheet:items']);
    expect(document.snapshot().sheets.has('items')).toBe(false);

    const plan = await document.buildSavePlan();
    expect(plan.steps).toHaveLength(2);
    const trashStep = plan.steps[1];
    expect(trashStep?.kind).toBe('structure');
    if (trashStep?.kind === 'structure' && trashStep.action.kind === 'trashDir') {
      expect(trashStep.action.from).toBe('items');
      expect(trashStep.action.to).toMatch(/^\.trash\/items-\d{8}T\d{6}Z$/u);
    }

    const result = await document.save();
    expect(result.ok).toBe(true);

    expect(await diskExists(dir, 'items')).toBe(false);
    const entries = await trashEntries(dir);
    expect(entries).toHaveLength(1);
    const entry = entries[0] as string;
    expect(entry).toMatch(/^items-\d{8}T\d{6}Z$/u);
    expect(await names(dir, `.trash/${entry}`)).toEqual([
      'data.tsv',
      'formula.tsv',
      'meta.toml',
      'style.css',
    ]);
    expect(await textOf(dir, `.trash/${entry}/data.tsv`)).toBe(DATA);
    expect(await textOf(dir, `.trash/${entry}/style.css`)).toBe('A1 { bold }\n');
    expect(await textOf(dir, `.trash/${entry}/formula.tsv`)).toBe('A2\t=SUM(1; 2)\n');

    // `.trash/` 天然不是 sheet（点开头），不需要任何排除清单。
    const opened = await openWorkbook(storage, dir);
    expect(opened.sheets.map((sheet) => sheet.dir)).toEqual(['other']);
    expect(await errorCodes(dir)).toEqual([]);
    expect(document.dirty).toBe(false);
  });

  it('连删两次同名 sheet：第二次的 .trash 条目不覆盖第一次', async () => {
    const dir = await makeWorkbook({ 'index.sd': INDEX, 'items/data.tsv': 'first\n' });
    const document = await openDocument(storage, dir);

    document.apply({ ops: [{ op: 'sheet.delete', sheet: 'items' }] });
    expect((await document.save()).ok).toBe(true);

    document.apply({ ops: [{ op: 'sheet.create', sheet: 'items' }] });
    expect((await document.save()).ok).toBe(true);
    // 第二份内容也得**穿过 Document** 写进去：外部往里写一行，再删除这张表就是冲突了
    // （`save/external-edited`，切片四的口径）。
    document.apply({
      ops: [{ op: 'cells.set', sheet: 'items', row: 0, col: 0, rows: [[textCell('second')]] }],
    });
    expect((await document.save()).ok).toBe(true);

    document.apply({ ops: [{ op: 'sheet.delete', sheet: 'items' }] });
    expect((await document.save()).ok).toBe(true);

    const entries = await trashEntries(dir);
    expect(entries).toHaveLength(2);
    const bodies = await Promise.all(
      entries.map((entry) => textOf(dir, `.trash/${entry}/data.tsv`)),
    );
    expect(bodies.sort()).toEqual(['first\n', 'second']);
    expect(await diskExists(dir, 'items')).toBe(false);
  });

  it('删除后同名的 sheet 再新建：能建成功，旧条目仍在 .trash/', async () => {
    const dir = await makeWorkbook({ 'index.sd': INDEX, 'items/data.tsv': 'old\n' });
    const document = await openDocument(storage, dir);

    document.apply({ ops: [{ op: 'sheet.delete', sheet: 'items' }] });
    expect((await document.save()).ok).toBe(true);
    const first = await trashEntries(dir);

    const created = document.apply({ ops: [{ op: 'sheet.create', sheet: 'items' }] });
    expect(created.ok).toBe(true);
    expect((await document.save()).ok).toBe(true);

    expect(await textOf(dir, 'items/data.tsv')).toBe('');
    expect(await trashEntries(dir)).toEqual(first);
    expect(await textOf(dir, `.trash/${first[0] as string}/data.tsv`)).toBe('old\n');
  });

  it('同一笔里「删了又新建同名」直接拒：磁盘上那份还没搬走', async () => {
    const dir = await makeWorkbook({ 'index.sd': INDEX, 'items/data.tsv': DATA });
    const document = await openDocument(storage, dir);

    const rejected = document.apply({
      ops: [
        { op: 'sheet.delete', sheet: 'items' },
        { op: 'sheet.create', sheet: 'items' },
      ],
    });
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.problems[0]?.code).toBe('save/dir-taken');
    expect(await textOf(dir, 'items/data.tsv')).toBe(DATA);
  });
});

describe('sheet.rename：改的是目录名', () => {
  it('目录改名成功、meta.name 同步、公式一个字不改但把旧名数量报出来', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': DATA,
      'items/meta.toml': 'version = 2\nname = "道具表"\norder = 1\n',
      'items/formula.tsv': 'B2\t=items!A1\n',
      'other/data.tsv': 'id\n1\n',
      'other/formula.tsv': 'A1\t=items!B2\n',
    });
    const document = await openDocument(storage, dir);

    const applied = document.apply({ ops: [{ op: 'sheet.rename', sheet: 'items', to: 'rows' }] });
    expect(applied.ok).toBe(true);
    if (applied.ok) {
      expect(applied.warnings).toHaveLength(1);
      expect(applied.warnings[0]).toContain('有 2 个公式可能引用了旧名');
    }
    expect(document.dirtyUnits()).toEqual(['meta:rows:name', 'sheet:items', 'sheet:rows']);

    const plan = await document.buildSavePlan();
    expect(plan.steps[0]).toEqual({
      kind: 'structure',
      action: { kind: 'renameDir', sheet: 'rows', from: 'items', to: 'rows' },
    });

    const result = await document.save();
    expect(result.ok).toBe(true);
    expect(result.applied).toContain('rename items -> rows');

    expect(await diskExists(dir, 'items')).toBe(false);
    expect(await textOf(dir, 'rows/data.tsv')).toBe(DATA);
    expect(await textOf(dir, 'rows/meta.toml')).toBe('version = 2\nname = "rows"\norder = 1\n');
    // 跨表引用不自动改（spec 05 的改名护栏）：公式原文一字不动。
    expect(await textOf(dir, 'rows/formula.tsv')).toBe('B2\t=items!A1\n');
    expect(await textOf(dir, 'other/formula.tsv')).toBe('A1\t=items!B2\n');
    expect(await trashEntries(dir)).toEqual([]);
    expect(document.dirty).toBe(false);
  });

  it('改名到已存在的名字：拒绝，disk 上一个字节不动', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': DATA,
      'other/data.tsv': 'id\n1\n',
    });
    const document = await openDocument(storage, dir);

    const rejected = document.apply({ ops: [{ op: 'sheet.rename', sheet: 'items', to: 'other' }] });
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.problems[0]?.code).toBe('save/dir-taken');
    expect(document.dirty).toBe(false);

    const plan = await document.buildSavePlan();
    expect(plan.steps).toEqual([]);
    expect((await document.save()).written).toEqual([]);
    expect(await names(dir)).toEqual(['index.sd', 'items', 'other']);
    expect(await textOf(dir, 'items/data.tsv')).toBe(DATA);
  });

  it('目标位置被一个非空目录占着：报 save/trash-failed，原目录还在，sheet 仍 dirty', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': DATA,
      'rows/keep.txt': '别人的东西\n',
    });
    const document = await openDocument(storage, dir);
    expect(document.apply({ ops: [{ op: 'sheet.rename', sheet: 'items', to: 'rows' }] }).ok).toBe(
      true,
    );

    const result = await document.save();
    expect(result.ok).toBe(false);
    expect(result.failed?.code).toBe('save/trash-failed');
    expect(result.failed?.file).toBe('rename items -> rows');
    expect(result.written).toEqual([]);
    expect(result.applied).toEqual([]);

    expect(await textOf(dir, 'items/data.tsv')).toBe(DATA);
    expect(await textOf(dir, 'rows/keep.txt')).toBe('别人的东西\n');
    expect(document.dirty).toBe(true);
    expect(document.dirtyUnits()).toEqual(['sheet:items', 'sheet:rows']);
    // 失败不是"已删"：重载就回到磁盘那份，不是假装什么都没发生。
    document.revert();
    expect(document.snapshot().sheets.has('items')).toBe(true);
    expect(document.snapshot().sheets.has('rows')).toBe(false);
  });
});

describe('结构动作与文件写的固定顺序、部分失败可重试', () => {
  it('先改名、再按新路径写文件；写入清单里只有该写的那个文件', async () => {
    const dir = await makeWorkbook({
      'index.sd': INDEX,
      'items/data.tsv': 'id\tname\n1\tgoblin\n',
      'items/style.css': 'A1 { bold }\n',
    });
    const document = await openDocument(storage, dir);
    document.apply({
      ops: [
        { op: 'sheet.rename', sheet: 'items', to: 'rows' },
        {
          op: 'cells.set',
          sheet: 'rows',
          row: 2,
          col: 1,
          rows: [[{ kind: 'text', value: 'orc' }]],
        },
        { op: 'style.set', sheet: 'rows', selector: 'A1', decls: [{ key: 'italic', value: true }] },
      ],
    });

    const plan = await document.buildSavePlan();
    expect(plan.steps.map((step) => step.kind)).toEqual(['structure', 'write', 'write']);
    expect(plan.writes.map((write) => write.file)).toEqual(['rows/data.tsv', 'rows/style.css']);

    expect((await document.save()).ok).toBe(true);
    expect(await textOf(dir, 'rows/style.css')).toBe('A1 { bold; italic }\n');
    expect(await textOf(dir, 'rows/data.tsv')).toBe('id\tname\n1\tgoblin\n\torc\n');
    expect(await diskExists(dir, 'items')).toBe(false);
  });

  it('删掉最后一张 sheet 也能保存：workbook/no-sheets 只是 warn，不是 error', async () => {
    const dir = await makeWorkbook({ 'index.sd': INDEX, 'items/data.tsv': DATA });
    const document = await openDocument(storage, dir);
    document.apply({ ops: [{ op: 'sheet.delete', sheet: 'items' }] });

    const result = await document.save();
    expect(result.ok).toBe(true);
    expect(await errorCodes(dir)).toEqual([]);
    expect((await openWorkbook(storage, dir)).sheets).toEqual([]);
    expect(await trashEntries(dir)).toHaveLength(1);
  });

  it('mkdir 成功、写 data.tsv 失败：报已做过的步骤，重试接着搞定（幂等）', async () => {
    const base = memoryStorage({
      'wb/index.sd': INDEX,
      'wb/items/data.tsv': DATA,
    });
    let failures = 1;
    const flaky: Storage = {
      ...base,
      async writeText(file: string, content: string) {
        if (file === 'wb/notes/data.tsv' && failures > 0) {
          failures -= 1;
          throw new Error('模拟磁盘写失败');
        }
        return base.writeText(file, content);
      },
    };
    const document = await openDocument(flaky, 'wb');
    document.apply({ ops: [{ op: 'sheet.create', sheet: 'notes' }] });

    const first = await document.save();
    expect(first.ok).toBe(false);
    expect(first.applied).toEqual(['mkdir notes']);
    expect(first.written).toEqual([]);
    expect(first.failed).toEqual({ file: 'notes/data.tsv', message: '模拟磁盘写失败' });
    expect(document.dirty).toBe(true);

    const second = await document.save();
    expect(second.ok).toBe(true);
    expect(second.applied).toEqual(['mkdir notes', 'notes/data.tsv']);
    expect(await flaky.readText('wb/notes/data.tsv')).toBe('');
    expect(document.dirty).toBe(false);
  });
});

describe('改名的退化守卫：一次改名必须是"移动"，不能变成"复制 + 进回收站"', () => {
  // 四个受管文件都在，且 meta.toml 故意不写 `name`：这样改名之后四个文件应当**一个字节都不变**。
  const FILES: Record<string, string> = {
    'items/data.tsv': DATA,
    'items/meta.toml': 'version = 2\norder = 1\n',
    'items/style.css': 'B2 { bold }\n',
    'items/formula.tsv': 'B2\t=x*2\n',
  };
  const MANAGED = ['data.tsv', 'meta.toml', 'style.css', 'formula.tsv'];

  it('items → rows：四个受管文件字节不动、旧目录没了、.trash/ 根本不存在', async () => {
    const dir = await makeWorkbook({ 'index.sd': INDEX, ...FILES });
    const document = await openDocument(storage, dir);

    expect(document.apply({ ops: [{ op: 'sheet.rename', sheet: 'items', to: 'rows' }] }).ok).toBe(
      true,
    );
    // 改名意图**不可变地跟着值走**：`diskDir` 指向旧目录，而不是旁边一张隐射表。
    expect(document.snapshot().sheets.get('rows')?.diskDir).toBe('items');

    const result = await document.save();
    expect(result.ok).toBe(true);
    // 落盘之后意图归零：磁盘上现在真的叫 rows，再留着就是"diskDir 指向不存在的目录"。
    expect(document.snapshot().sheets.get('rows')?.diskDir).toBeNull();
    // 只有一步结构动作：rename。退化成 create + trash 时这里就会多出两条。
    expect(result.applied).toEqual(['rename items -> rows']);

    expect(await diskExists(dir, 'items')).toBe(false);
    expect(await names(dir)).toEqual(['index.sd', 'rows']);
    for (const file of MANAGED) {
      expect(await textOf(dir, `rows/${file}`)).toBe(FILES[`items/${file}`] as string);
    }
    // 目录被移进 .trash/ 是这条退化最明显的痕迹：那时 .trash/ 里会有一份"原件"。
    expect(await trashEntries(dir)).toEqual([]);
    expect(document.dirty).toBe(false);
  });

  it('改回原名 A→B→A：内容是原件、不产生 .trash/ 条目', async () => {
    const dir = await makeWorkbook({ 'index.sd': INDEX, ...FILES });
    const document = await openDocument(storage, dir);

    expect(document.apply({ ops: [{ op: 'sheet.rename', sheet: 'items', to: 'rows' }] }).ok).toBe(
      true,
    );
    expect((await document.save()).ok).toBe(true);
    expect(await names(dir)).toEqual(['index.sd', 'rows']);

    expect(document.apply({ ops: [{ op: 'sheet.rename', sheet: 'rows', to: 'items' }] }).ok).toBe(
      true,
    );
    const back = await document.save();
    expect(back.ok).toBe(true);
    expect(back.applied).toEqual(['rename rows -> items']);

    expect(await names(dir)).toEqual(['index.sd', 'items']);
    expect(await diskExists(dir, 'rows')).toBe(false);
    for (const file of MANAGED) {
      expect(await textOf(dir, `items/${file}`)).toBe(FILES[`items/${file}`] as string);
    }
    expect(await trashEntries(dir)).toEqual([]);
    expect(document.dirty).toBe(false);
    expect(await errorCodes(dir)).toEqual([]);
  });
});
