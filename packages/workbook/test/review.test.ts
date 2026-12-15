import { colName } from '@sheetdown/model';
import { describe, expect, it } from 'vitest';
import type { Storage } from '../src/index.js';
import { openDocument } from '../src/index.js';
import { memoryStorage } from './helpers.js';

const INDEX = 'version = 2\n';
const ITEMS_DATA = 'id\tname\thp\n1\t史莱姆\t30\n2\t哥布林\t50\n3\t哥布林王\t70\n';

function workbookFiles(extra: Record<string, string> = {}): Record<string, string> {
  return {
    'wb/index.sd': INDEX,
    'wb/items/data.tsv': ITEMS_DATA,
    ...Object.fromEntries(
      Object.entries(extra).map(([relative, text]) => [`wb/${relative}`, text]),
    ),
  };
}

async function open(extra: Record<string, string> = {}, files?: Record<string, string>) {
  const map = files ?? workbookFiles(extra);
  const storage = memoryStorage(map);
  const document = await openDocument(storage, 'wb');
  return { document, map };
}

describe('review：内存快照 vs baseline 的改动模型', () => {
  it('空状态：干净文档没有任何条目（total 0，不是空白列表）', async () => {
    const { document } = await open();
    const model = document.review();
    expect(model).toEqual({
      revision: document.revision,
      sheets: [],
      total: 0,
      shown: 0,
      hidden: 0,
      limit: 500,
      truncated: false,
    });
  });

  it('改一格：data.tsv 只列改了的单元格（列名 + 旧 → 新），不刷整行', async () => {
    const { document } = await open();
    const result = document.apply({
      ops: [
        {
          op: 'cells.set',
          sheet: 'items',
          row: 2,
          col: 1,
          rows: [[{ kind: 'text', value: '哥布林-LOCAL' }]],
        },
      ],
    });
    expect(result.ok).toBe(true);
    const model = document.review();
    expect(model.total).toBe(1);
    expect(model.truncated).toBe(false);
    expect(model.sheets).toEqual([
      {
        sheet: 'items',
        structure: null,
        files: [
          {
            file: 'data.tsv',
            changes: [
              {
                kind: 'cell-modified',
                row: 2,
                column: 'B',
                header: 'name',
                oldValue: '哥布林',
                newValue: '哥布林-LOCAL',
              },
            ],
          },
        ],
      },
    ]);
  });

  it('加一行：新增行列出它的单元格', async () => {
    const { document } = await open();
    expect(document.apply({ ops: [{ op: 'rows.append', sheet: 'items', count: 1 }] }).ok).toBe(
      true,
    );
    expect(
      document.apply({
        ops: [
          {
            op: 'cells.set',
            sheet: 'items',
            row: 4,
            col: 0,
            rows: [
              [
                { kind: 'number', literal: '4' },
                { kind: 'text', value: '新人' },
                { kind: 'number', literal: '90' },
              ],
            ],
          },
        ],
      }).ok,
    ).toBe(true);
    const model = document.review();
    expect(model.total).toBe(1);
    expect(model.sheets[0]?.files).toEqual([
      {
        file: 'data.tsv',
        changes: [
          {
            kind: 'row-added',
            row: 4,
            cells: [
              { column: 'A', value: '4' },
              { column: 'B', value: '新人' },
              { column: 'C', value: '90' },
            ],
          },
        ],
      },
    ]);
  });

  it('删一行：被删的是旧的第 3 行（后面的行上移不算修改）', async () => {
    const { document } = await open();
    expect(
      document.apply({ ops: [{ op: 'rows.delete', sheet: 'items', at: 2, count: 1 }] }).ok,
    ).toBe(true);
    const model = document.review();
    expect(model.total).toBe(1);
    expect(model.sheets[0]?.files).toEqual([
      {
        file: 'data.tsv',
        changes: [
          {
            kind: 'row-deleted',
            row: 2,
            cells: [
              { column: 'A', value: '2' },
              { column: 'B', value: '哥布林' },
              { column: 'C', value: '50' },
            ],
          },
        ],
      },
    ]);
  });

  it('改样式：规则新增 / 改 decl（属性旧 → 新）/ 删除', async () => {
    const { document } = await open({
      'items/style.css': 'A1:C1 { bold }\nB2 { color: #112233 }\n',
    });
    expect(
      document.apply({
        ops: [
          {
            op: 'style.set',
            sheet: 'items',
            selector: 'C3',
            decls: [{ key: 'italic', value: true }],
          },
          {
            op: 'style.set',
            sheet: 'items',
            selector: 'B2',
            decls: [{ key: 'bold', value: true }],
          },
          { op: 'style.clear', sheet: 'items', selector: 'A1:C1', keys: ['bold'] },
        ],
      }).ok,
    ).toBe(true);
    const model = document.review();
    const file = model.sheets[0]?.files[0];
    expect(file?.file).toBe('style.css');
    expect(file?.changes).toEqual([
      {
        kind: 'rule-deleted',
        selector: 'A1:C1',
        decls: [{ key: 'bold', value: 'true' }],
      },
      {
        kind: 'rule-modified',
        selector: 'B2',
        decls: [{ key: 'bold', oldValue: null, newValue: 'true' }],
        oldDecl: 'color: #112233',
        newDecl: 'color: #112233; bold',
      },
      {
        kind: 'rule-added',
        selector: 'C3',
        decls: [{ key: 'italic', value: 'true' }],
      },
    ]);
  });

  it('改公式：坐标级新增 / 删除 / 改写（旧式 → 新式）', async () => {
    const { document } = await open({
      'items/formula.tsv': 'B2\t=A2*1\nC2\t=A2*2\n',
    });
    expect(
      document.apply({
        ops: [
          { op: 'formula.set', sheet: 'items', coord: 'B2', source: '=A2*10' },
          { op: 'formula.set', sheet: 'items', coord: 'C2', source: null },
          { op: 'formula.set', sheet: 'items', coord: 'D2', source: '=A2*3' },
        ],
      }).ok,
    ).toBe(true);
    const model = document.review();
    expect(model.sheets[0]?.files).toEqual([
      {
        file: 'formula.tsv',
        changes: [
          { kind: 'formula-modified', coord: 'B2', oldSource: '=A2*1', newSource: '=A2*10' },
          { kind: 'formula-deleted', coord: 'C2', source: '=A2*2' },
          { kind: 'formula-added', coord: 'D2', source: '=A2*3' },
        ],
      },
    ]);
  });

  it('改 meta：键的旧 → 新（新增 / 改值 / 删除，缺省是 null）', async () => {
    const { document } = await open({
      'items/meta.toml': 'version = 2\norder = 1\nname = "Items"\n',
    });
    expect(
      document.apply({
        ops: [
          {
            op: 'meta.set',
            sheet: 'items',
            name: '清单',
            order: null,
            freezeRows: 1,
          },
        ],
      }).ok,
    ).toBe(true);
    const model = document.review();
    expect(model.sheets[0]?.files).toEqual([
      {
        file: 'meta.toml',
        changes: [
          { kind: 'meta-changed', key: 'freeze_rows', oldValue: null, newValue: '1' },
          { kind: 'meta-changed', key: 'name', oldValue: 'Items', newValue: '清单' },
          { kind: 'meta-changed', key: 'order', oldValue: '1', newValue: null },
        ],
      },
    ]);
  });

  it('新建 sheet：结构动作与 SavePlan 的 createDir 对应，空表没有文件改动', async () => {
    const { document } = await open();
    expect(document.apply({ ops: [{ op: 'sheet.create', sheet: 'notes' }] }).ok).toBe(true);
    const model = document.review();
    expect(model.total).toBe(1);
    expect(model.sheets).toEqual([
      {
        sheet: 'notes',
        structure: { kind: 'sheet-create', sheet: 'notes', from: null, to: 'notes' },
        files: [],
      },
    ]);
  });

  it('删 sheet：条目落在将移进 .trash/ 的目录上，没有逐文件改动', async () => {
    const { document } = await open(
      {},
      {
        ...workbookFiles(),
        'wb/archive/data.tsv': 'a\n1\n',
      },
    );
    expect(document.apply({ ops: [{ op: 'sheet.delete', sheet: 'archive' }] }).ok).toBe(true);
    const model = document.review();
    expect(model.sheets).toEqual([
      {
        sheet: 'archive',
        structure: { kind: 'sheet-trash', sheet: 'archive', from: 'archive', to: null },
        files: [],
      },
    ]);
    expect(model.total).toBe(1);
  });

  it('改名 sheet：结构动作是 renameDir，内容没变时不列文件改动', async () => {
    const { document } = await open();
    expect(
      document.apply({ ops: [{ op: 'sheet.rename', sheet: 'items', to: 'inventory' }] }).ok,
    ).toBe(true);
    expect(document.review().sheets).toEqual([
      {
        sheet: 'inventory',
        structure: { kind: 'sheet-rename', sheet: 'inventory', from: 'items', to: 'inventory' },
        files: [],
      },
    ]);
  });

  it('上限截断：超过 500 条只带出前 500 条，total 仍准确', async () => {
    const { document } = await open();
    const cells = Array.from({ length: 600 }, (_, index) => ({
      kind: 'text' as const,
      value: `v${index}`,
    }));
    expect(
      document.apply({
        ops: [{ op: 'cells.set', sheet: 'items', row: 1, col: 0, rows: [cells] }],
      }).ok,
    ).toBe(true);
    const model = document.review();
    expect(model.total).toBe(600);
    expect(model.shown).toBe(500);
    expect(model.hidden).toBe(100);
    expect(model.limit).toBe(500);
    expect(model.truncated).toBe(true);
    const shown = model.sheets.flatMap((sheet) => sheet.files.flatMap((file) => file.changes));
    expect(shown).toHaveLength(500);
    expect(shown[0]).toMatchObject({ kind: 'cell-modified', row: 1, column: 'A', oldValue: '1' });
    expect(shown[499]).toMatchObject({ kind: 'cell-modified', row: 1, column: colName(500) });
  });

  it('多次计算结果稳定：同一快照打开两次得到同一份模型，且不改状态 / 不碰磁盘', async () => {
    const map = workbookFiles({
      'items/style.css': 'A1:C1 { bold }\n',
      'items/meta.toml': 'version = 2\norder = 1\n',
    });
    const inner = memoryStorage(map);
    let blocked = false;
    const guard = (): void => {
      if (blocked) throw new Error('审阅不应该访问磁盘');
    };
    const storage: Storage = {
      async listDir(dir) {
        guard();
        return inner.listDir(dir);
      },
      async readText(file) {
        guard();
        return inner.readText(file);
      },
      async readBytes(file) {
        guard();
        return inner.readBytes?.(file) ?? null;
      },
      async writeText(file, content) {
        guard();
        return inner.writeText(file, content);
      },
      async createDir(dir) {
        guard();
        return inner.createDir(dir);
      },
      async rename(from, to) {
        guard();
        return inner.rename(from, to);
      },
      async removeFile(file) {
        guard();
        return inner.removeFile(file);
      },
      async removeDir(dir) {
        guard();
        return inner.removeDir(dir);
      },
    };
    const document = await openDocument(storage, 'wb');
    const beforeRevision = document.revision;
    const beforeDirty = [...document.dirtyUnits()];
    const beforeSnapshot = document.snapshot();
    expect(
      document.apply({
        ops: [
          {
            op: 'cells.set',
            sheet: 'items',
            row: 1,
            col: 0,
            rows: [[{ kind: 'text', value: '改' }]],
          },
          {
            op: 'style.set',
            sheet: 'items',
            selector: 'B2',
            decls: [{ key: 'italic', value: true }],
          },
          { op: 'meta.set', sheet: 'items', order: 2 },
        ],
      }).ok,
    ).toBe(true);
    const revision = document.revision;
    const dirty = [...document.dirtyUnits()];
    const snapshot = document.snapshot();
    expect(dirty.length).toBeGreaterThan(0);

    blocked = true;
    const first = document.review();
    const second = document.review();
    expect(second).toEqual(first);
    expect(first.total).toBeGreaterThan(0);
    // 只读：revision / dirty / snapshot / phase 一个都不动。
    expect(document.revision).toBe(revision);
    expect(document.revision).toBe(beforeRevision + 1);
    expect([...document.dirtyUnits()]).toEqual(dirty);
    expect(document.snapshot()).toEqual(snapshot);
    expect(document.snapshot().sheets).toBe(snapshot.sheets);
    expect(beforeSnapshot.revision).toBe(beforeRevision);
    expect(beforeDirty).toEqual([]);
    expect(document.phase).toBe('ready');
  });
});
