import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Transaction } from '@sheetdown/model';
import { numberCell, textCell } from '@sheetdown/model';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { snapshotBytes, UndoHistory } from '../src/main/history.js';
import {
  applyTransaction,
  loadSession,
  redoSession,
  reloadSession,
  saveSession,
  undoSession,
  type WorkbookSession,
} from '../src/main/session.js';

const INDEX = 'version = 2\n';
const DATA = 'id\tname\tval\n1\tslime\t30\n2\tgoblin\t50\n3\tking\t70\n';
const STYLE = '/* keep this comment */\nA:A { width: 120 }\nB2 { bold }\n';
const FORMULA = 'C2\t=A2*10\n';
const META = '# keep?\nversion = 2\nname = "Items"\nfreeze_rows = 1\n';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'sheetdown-history-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function makeWorkbook(files: Record<string, string | Buffer>): Promise<string> {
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

async function exists(dir: string, relative: string): Promise<boolean> {
  return stat(fileOf(dir, relative)).then(
    () => true,
    () => false,
  );
}

function basicFiles(): Record<string, string | Buffer> {
  return {
    'index.sd': INDEX,
    'items/data.tsv': DATA,
    'items/style.css': STYLE,
    'items/formula.tsv': FORMULA,
    'items/meta.toml': META,
    'other/data.tsv': 'x\n1\n',
  };
}

async function open(files: Record<string, string | Buffer>): Promise<{
  dir: string;
  session: WorkbookSession;
}> {
  const dir = await makeWorkbook(files);
  const session = await loadSession(dir);
  return { dir, session };
}

function apply(session: WorkbookSession, ops: Transaction['ops']): void {
  const result = applyTransaction(session, { ops });
  expect(result.ok).toBe(true);
}

async function saveAndBytes(dir: string): Promise<Record<string, Buffer>> {
  return {
    data: await bytesOf(dir, 'items/data.tsv'),
    style: await bytesOf(dir, 'items/style.css'),
    formula: await bytesOf(dir, 'items/formula.tsv'),
    meta: await bytesOf(dir, 'items/meta.toml'),
  };
}

describe('每类 op 的撤销：恢复操作前快照，一路回到 baseline 时保存 0 个文件', () => {
  const cases: readonly { readonly name: string; readonly ops: Transaction['ops'] }[] = [
    {
      name: '单元格值 cells.set',
      ops: [
        {
          op: 'cells.set',
          sheet: 'items',
          row: 1,
          col: 1,
          rows: [[textCell('hero')]],
        },
      ],
    },
    {
      name: '清空格子 cells.clear（连带公式条目）',
      ops: [{ op: 'cells.clear', sheet: 'items', row: 1, col: 2 }],
    },
    {
      name: '粘贴块 cells.set（2×2 一笔）',
      ops: [
        {
          op: 'cells.set',
          sheet: 'items',
          row: 1,
          col: 0,
          rows: [
            [textCell('a'), textCell('b')],
            [textCell('c'), textCell('d')],
          ],
        },
      ],
    },
    {
      name: '样式 style.set（加粗）',
      ops: [
        {
          op: 'style.set',
          sheet: 'items',
          selector: 'C2',
          decls: [{ key: 'bold', value: true }],
        },
      ],
    },
    {
      name: '样式 style.clear（摘掉最后一条规则）',
      ops: [{ op: 'style.clear', sheet: 'items', selector: 'B2', keys: ['bold'] }],
    },
    {
      name: '隐藏列（style.set hidden）',
      ops: [
        {
          op: 'style.set',
          sheet: 'items',
          selector: 'B:B',
          decls: [{ key: 'hidden', value: true }],
        },
      ],
    },
    {
      name: '列宽（style.set width）',
      ops: [
        {
          op: 'style.set',
          sheet: 'items',
          selector: 'B:B',
          decls: [{ key: 'width', value: 158 }],
        },
      ],
    },
    {
      name: '行高（style.set height）',
      ops: [
        {
          op: 'style.set',
          sheet: 'items',
          selector: '2:2',
          decls: [{ key: 'height', value: 40 }],
        },
      ],
    },
    {
      name: '插行 rows.insert',
      ops: [{ op: 'rows.insert', sheet: 'items', at: 1, count: 2 }],
    },
    {
      name: '删行 rows.delete（清掉公式条目后）',
      ops: [
        { op: 'formula.set', sheet: 'items', coord: 'C2', source: null },
        { op: 'rows.delete', sheet: 'items', at: 1, count: 1 },
      ],
    },
    {
      name: '插列 cols.insert',
      ops: [{ op: 'cols.insert', sheet: 'items', at: 1, count: 2 }],
    },
    {
      name: '删列 cols.delete（清掉公式条目后）',
      ops: [
        { op: 'formula.set', sheet: 'items', coord: 'C2', source: null },
        { op: 'cols.delete', sheet: 'items', at: 2, count: 1 },
      ],
    },
    {
      name: '末尾加行 rows.append',
      ops: [{ op: 'rows.append', sheet: 'items', count: 2 }],
    },
    {
      name: 'meta.set（freeze_rows）',
      ops: [{ op: 'meta.set', sheet: 'items', freezeRows: 2 }],
    },
    {
      name: '公式条目 formula.set',
      ops: [{ op: 'formula.set', sheet: 'items', coord: 'D4', source: '=SUM(A2:A3)' }],
    },
    {
      name: '新建 sheet',
      ops: [{ op: 'sheet.create', sheet: 'notes' }],
    },
    {
      name: '改名 sheet',
      ops: [{ op: 'sheet.rename', sheet: 'other', to: 'renamed' }],
    },
    {
      name: '删除 sheet',
      ops: [{ op: 'sheet.delete', sheet: 'other' }],
    },
  ];

  for (const item of cases) {
    it(`${item.name}：撤销后 dirty=0，保存写 0 个文件`, async () => {
      const { dir, session } = await open(basicFiles());
      const before = await saveAndBytes(dir);
      apply(session, item.ops);
      expect(session.history.counts().undo).toBe(1);
      expect(session.payload.dirty.length).toBeGreaterThan(0);

      const snapshot = undoSession(session);
      expect(snapshot).not.toBeNull();
      expect(session.payload.dirty).toEqual([]);
      expect(session.history.counts()).toEqual({ undo: 0, redo: 1 });

      const saved = await session.document.save();
      expect(saved.ok).toBe(true);
      expect(saved.written).toEqual([]);
      expect(await saveAndBytes(dir)).toEqual(before);
    });
  }
});

describe('保存之后还能撤销；字节级恢复', () => {
  it('改一格 → 保存 → 撤销 → dirty>0；再保存字节回到操作前（保留 CRLF / BOM）', async () => {
    // BOM + CRLF 的 data.tsv：只看字节，不只看语义。
    const crlf = Buffer.from(`﻿${DATA.replace(/\n/g, '\r\n')}`, 'utf8');
    const files = { ...basicFiles(), 'items/data.tsv': crlf, 'items/formula.tsv': '' };
    const { dir, session } = await open(files);
    const before = await bytesOf(dir, 'items/data.tsv');

    apply(session, [
      { op: 'cells.set', sheet: 'items', row: 1, col: 1, rows: [[textCell('edited')]] },
    ]);
    const detail = await saveSession(session);
    expect(detail.result.ok).toBe(true);
    const afterEdit = await bytesOf(dir, 'items/data.tsv');
    expect(afterEdit.equals(before)).toBe(false);

    // 保存不清历史。
    expect(session.history.counts().undo).toBe(1);
    undoSession(session);
    expect(session.payload.dirty.length).toBeGreaterThan(0);

    const restored = await saveSession(session);
    expect(restored.result.ok).toBe(true);
    expect(await bytesOf(dir, 'items/data.tsv')).toEqual(before);
  });

  it('改样式 → 保存 → 撤销 → 保存：注释、规则顺序与未触碰字节逐字节不变', async () => {
    const { dir, session } = await open(basicFiles());
    const before = await bytesOf(dir, 'items/style.css');

    apply(session, [
      {
        op: 'style.set',
        sheet: 'items',
        selector: 'C2',
        decls: [{ key: 'bold', value: true }],
      },
    ]);
    expect((await saveSession(session)).result.ok).toBe(true);
    expect((await bytesOf(dir, 'items/style.css')).equals(before)).toBe(false);

    undoSession(session);
    expect(session.payload.dirty.length).toBeGreaterThan(0);
    await saveSession(session);
    expect(await bytesOf(dir, 'items/style.css')).toEqual(before);
  });

  it('修改已有规则再撤销：decl 顺序原样回来', async () => {
    const files = {
      ...basicFiles(),
      'items/style.css': '/* c */\nB2 { color: #FF0000; bold }\n',
    };
    const { dir, session } = await open(files);
    const before = await bytesOf(dir, 'items/style.css');

    apply(session, [
      {
        op: 'style.set',
        sheet: 'items',
        selector: 'B2',
        decls: [{ key: 'italic', value: true }],
      },
    ]);
    await saveSession(session);
    undoSession(session);
    await saveSession(session);
    expect(await bytesOf(dir, 'items/style.css')).toEqual(before);
  });

  it('删行 → 保存 → 撤销 → 保存：三件套字节回到操作前', async () => {
    const files = { ...basicFiles(), 'items/formula.tsv': '' };
    const { dir, session } = await open(files);
    const before = await saveAndBytes(dir);

    apply(session, [{ op: 'rows.delete', sheet: 'items', at: 2, count: 1 }]);
    await saveSession(session);
    undoSession(session);
    expect(session.payload.dirty.length).toBeGreaterThan(0);
    await saveSession(session);
    expect(await saveAndBytes(dir)).toEqual(before);
  });

  it('改名 → 保存 → 撤销 → 保存：目录改回去且文件字节不变；重做再改回来', async () => {
    const { dir, session } = await open(basicFiles());
    const beforeOther = await bytesOf(dir, 'other/data.tsv');

    apply(session, [{ op: 'sheet.rename', sheet: 'other', to: 'renamed' }]);
    await saveSession(session);
    expect(await exists(dir, 'other')).toBe(false);
    expect(await exists(dir, 'renamed/data.tsv')).toBe(true);

    undoSession(session);
    expect(session.payload.dirty.length).toBeGreaterThan(0);
    await saveSession(session);
    expect(await exists(dir, 'renamed')).toBe(false);
    expect(await exists(dir, 'other/data.tsv')).toBe(true);
    expect(await bytesOf(dir, 'other/data.tsv')).toEqual(beforeOther);

    redoSession(session);
    await saveSession(session);
    expect(await exists(dir, 'other')).toBe(false);
    expect(await bytesOf(dir, 'renamed/data.tsv')).toEqual(beforeOther);
  });

  it('删表 → 保存（进 .trash）→ 撤销 → 保存：目录和内容都建回来', async () => {
    const files = { ...basicFiles(), 'other/data.tsv': 'x\nhello\nworld\n' };
    const { dir, session } = await open(files);
    const before = await bytesOf(dir, 'other/data.tsv');

    apply(session, [{ op: 'sheet.delete', sheet: 'other' }]);
    expect(session.payload.dirty).toEqual(['sheet:other']);
    await saveSession(session);
    expect(await exists(dir, 'other')).toBe(false);
    expect((await readdir(fileOf(dir, '.trash'))).length).toBe(1);

    undoSession(session);
    expect(session.payload.sheets.some((sheet) => sheet.dir === 'other')).toBe(true);
    expect(session.payload.dirty.length).toBeGreaterThan(0);
    const saved = await saveSession(session);
    expect(saved.result.ok).toBe(true);
    expect(await bytesOf(dir, 'other/data.tsv')).toEqual(before);

    // 撤销删表之前的那次删除本身也能继续撤（保存不清历史）。
    undoSession(session);
    expect(session.payload.dirty).toEqual([]);
  });

  it('连续三步（改格 / 删行 / 改样式）逐步撤销：每一步磁盘与快照一致', async () => {
    const files = { ...basicFiles(), 'items/formula.tsv': '' };
    const { dir, session } = await open(files);
    const s0 = await saveAndBytes(dir);

    apply(session, [
      { op: 'cells.set', sheet: 'items', row: 1, col: 1, rows: [[textCell('one')]] },
    ]);
    await saveSession(session);
    const s1 = await saveAndBytes(dir);

    apply(session, [{ op: 'rows.delete', sheet: 'items', at: 2, count: 1 }]);
    await saveSession(session);
    const s2 = await saveAndBytes(dir);

    apply(session, [
      {
        op: 'style.set',
        sheet: 'items',
        selector: 'C2',
        decls: [{ key: 'italic', value: true }],
      },
    ]);
    await saveSession(session);
    const s3 = await saveAndBytes(dir);
    expect(s3).not.toEqual(s2);

    undoSession(session);
    expect(session.payload.dirty.length).toBeGreaterThan(0);
    await saveSession(session);
    expect(await saveAndBytes(dir)).toEqual(s2);

    undoSession(session);
    await saveSession(session);
    expect(await saveAndBytes(dir)).toEqual(s1);

    undoSession(session);
    expect(session.payload.dirty.length).toBeGreaterThan(0);
    await saveSession(session);
    expect(await saveAndBytes(dir)).toEqual(s0);
  });

  it('重做后新动作清空 redo；redo 也能保存成字节', async () => {
    const { dir, session } = await open(basicFiles());
    const before = await saveAndBytes(dir);
    apply(session, [{ op: 'cells.set', sheet: 'items', row: 1, col: 1, rows: [[textCell('x')]] }]);
    undoSession(session);
    expect(session.history.counts().redo).toBe(1);
    redoSession(session);
    expect(session.payload.dirty.length).toBeGreaterThan(0);
    await saveSession(session);
    expect(await bytesOf(dir, 'items/data.tsv')).not.toEqual(before.data);

    undoSession(session);
    apply(session, [{ op: 'rows.append', sheet: 'items', count: 1 }]);
    expect(session.history.counts().redo).toBe(0);
  });
});

describe('一次用户动作 = 一步撤销（引擎自动尾巴归并）', () => {
  it('敲公式的两笔（formula.set → cells.set + 同源 formula.set）并成一步', async () => {
    const { session } = await open(basicFiles());
    apply(session, [{ op: 'formula.set', sheet: 'items', coord: 'D4', source: '=SUM(A2:A3)' }]);
    apply(session, [
      { op: 'cells.set', sheet: 'items', row: 3, col: 3, rows: [[numberCell('130')]] },
      { op: 'formula.set', sheet: 'items', coord: 'D4', source: '=SUM(A2:A3)' },
    ]);
    expect(session.history.counts().undo).toBe(1);
    undoSession(session);
    expect(session.payload.dirty).toEqual([]);
    expect(
      session.payload.sheets
        .find((sheet) => sheet.dir === 'items')
        ?.formulas.some((formula) => {
          return formula.coordinate.row === 4 && formula.coordinate.col === 4;
        }),
    ).toBe(false);
  });

  it('改被引用格 + 公式格重算回写并成一步', async () => {
    const { session } = await open(basicFiles());
    apply(session, [
      { op: 'cells.set', sheet: 'items', row: 1, col: 0, rows: [[numberCell('2')]] },
    ]);
    apply(session, [
      { op: 'cells.set', sheet: 'items', row: 1, col: 2, rows: [[numberCell('20')]] },
    ]);
    expect(session.history.counts().undo).toBe(1);
    undoSession(session);
    expect(session.payload.dirty).toEqual([]);
    const items = session.payload.sheets.find((sheet) => sheet.dir === 'items');
    expect(items?.data[1]?.[0]).toEqual(numberCell('1'));
    expect(items?.data[1]?.[2]).toEqual(numberCell('30'));
  });
});

describe('历史失效边界', () => {
  it('reloadSession 清空历史', async () => {
    const { dir, session } = await open(basicFiles());
    apply(session, [{ op: 'cells.set', sheet: 'items', row: 1, col: 1, rows: [[textCell('x')]] }]);
    expect(session.history.counts().undo).toBe(1);
    await reloadSession(session);
    expect(session.history.counts()).toEqual({ undo: 0, redo: 0 });
    expect(session.payload.dirty).toEqual([]);
    expect(dir.length).toBeGreaterThan(0);
  });

  it('保存吸收外部改动时清空历史', async () => {
    const { dir, session } = await open(basicFiles());
    apply(session, [
      { op: 'cells.set', sheet: 'items', row: 1, col: 1, rows: [[textCell('mine')]] },
    ]);
    // 外部改另一行（未被我们碰过）：保存时应被吸收，并清空历史。
    await writeFile(
      fileOf(dir, 'items/data.tsv'),
      'id\tname\tval\n1\tslime\t30\n2\texternal\t50\n3\tking\t70\n',
    );
    const saved = await saveSession(session);
    expect(saved.result.ok).toBe(true);
    expect(saved.summary.absorbed.length).toBeGreaterThan(0);
    expect(session.history.counts()).toEqual({ undo: 0, redo: 0 });
  });

  it('普通保存不清历史；冲突调和之后清空', async () => {
    const { dir, session } = await open(basicFiles());
    apply(session, [
      { op: 'cells.set', sheet: 'items', row: 1, col: 1, rows: [[textCell('mine')]] },
    ]);
    expect((await saveSession(session)).result.ok).toBe(true);
    expect(session.history.counts().undo).toBe(1);

    apply(session, [
      { op: 'cells.set', sheet: 'items', row: 1, col: 1, rows: [[textCell('mine2')]] },
    ]);
    // 外部改同一行 → 保存冲突，不写盘；调和之后清空历史。
    await writeFile(
      fileOf(dir, 'items/data.tsv'),
      'id\tname\tval\n1\ttheirs\t30\n2\tgoblin\t50\n3\tking\t70\n',
    );
    const conflict = await saveSession(session);
    expect(conflict.result.ok).toBe(false);
    expect(conflict.result.conflict).not.toBeNull();
    // 走 session 的 mergeSession（而不是直接调 Document）：确认清空发生在真实路径上。
    const { unitKey } = await import('@sheetdown/workbook');
    const { mergeSession } = await import('../src/main/session.js');
    const firstUnit = conflict.result.conflict?.conflicts[0]?.unit;
    expect(firstUnit).toBeDefined();
    if (firstUnit === undefined) return;
    const merged = await mergeSession(session, new Map([[unitKey(firstUnit), 'ours' as const]]));
    expect(merged).toBeDefined();
    expect(session.history.counts()).toEqual({ undo: 0, redo: 0 });
  });
});

describe('UndoHistory 深度与内存上限', () => {
  it('条数上限：丢最旧的；undo 只回到保留的那几步', async () => {
    const dir = await makeWorkbook(basicFiles());
    const { createFileSystemStorage, openDocument } = await import('@sheetdown/workbook');
    const document = await openDocument(createFileSystemStorage(), dir);
    const history = new UndoHistory({ maxEntries: 2, maxBytes: 64 * 1024 * 1024 });
    for (const value of ['a', 'b', 'c', 'd']) {
      const before = document.snapshot();
      expect(
        document.apply({
          ops: [{ op: 'cells.set', sheet: 'items', row: 1, col: 1, rows: [[textCell(value)]] }],
        }).ok,
      ).toBe(true);
      history.record(before, document.snapshot(), {
        ops: [{ op: 'cells.set', sheet: 'items', row: 1, col: 1, rows: [[textCell(value)]] }],
      });
    }
    expect(history.counts().undo).toBe(2);
    const firstUndo = history.undo(document.snapshot());
    expect(firstUndo).not.toBeNull();
    if (firstUndo === null) return;
    document.restoreSnapshot(firstUndo.snapshot, firstUndo.renames);
    // 回到 'c' 之前（'b' 之后）
    expect(document.snapshot().sheets.get('items')?.data[1]?.[1]).toEqual(textCell('c'));
    const secondUndo = history.undo(document.snapshot());
    expect(secondUndo).not.toBeNull();
    if (secondUndo === null) return;
    document.restoreSnapshot(secondUndo.snapshot, secondUndo.renames);
    // 回到 'b' 之前（'a' 之后）；更早的已被丢弃
    expect(document.snapshot().sheets.get('items')?.data[1]?.[1]).toEqual(textCell('b'));
    expect(history.undo(document.snapshot())).toBeNull();
  });

  it('字节上限：单条超过上限不落栈；超限时从最旧开始丢', async () => {
    const dir = await makeWorkbook(basicFiles());
    const { createFileSystemStorage, openDocument } = await import('@sheetdown/workbook');
    const document = await openDocument(createFileSystemStorage(), dir);
    const snapshot = document.snapshot();
    const size = snapshotBytes(snapshot);
    expect(size).toBeGreaterThan(0);

    const tooSmall = new UndoHistory({ maxEntries: 100, maxBytes: Math.max(1, size - 1) });
    tooSmall.record(snapshot, snapshot, { ops: [] });
    expect(tooSmall.counts().undo).toBe(0);

    const two = new UndoHistory({ maxEntries: 100, maxBytes: size * 2 + 10 });
    two.record(snapshot, snapshot, { ops: [] });
    two.record(snapshot, snapshot, { ops: [] });
    expect(two.counts().undo).toBe(2);
    two.record(snapshot, snapshot, { ops: [] });
    expect(two.counts().undo).toBe(2);
    expect(two.bytes().undo).toBeLessThanOrEqual(size * 2 + 10);
  });
});
