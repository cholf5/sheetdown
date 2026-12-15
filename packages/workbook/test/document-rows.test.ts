import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createFileSystemStorage, openDocument } from '../src/index.js';

const storage = createFileSystemStorage();
const INDEX = 'version = 2\n';

async function withWorkbook(
  files: Record<string, string>,
  run: (dir: string, textOf: (file: string) => Promise<string>) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-rows-'));
  const dir = path.join(root, 'wb');
  try {
    for (const [relative, content] of Object.entries(files)) {
      const file = path.join(dir, ...relative.split('/'));
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, content);
    }
    await run(dir, (file) => readFile(path.join(dir, ...file.split('/')), 'utf8'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const DATA = 'h1\th2\n1\ta\n2\tb\n3\tc\n';
const STYLE = `${[
  'A:A { width: 120 }',
  '2:4 { height: 30 }',
  '1:2 { bold }',
  'B2 { italic }',
  'B3:C3 { bg: #FFFFFF }',
  '1:1 { hidden }',
].join('\n')}\n`;
const FORMULA = `${['A1\t=1+1', 'C2\t=1', 'C4\t=C5', 'C5\t=C7'].join('\n')}\n`;

describe('rows.insert', () => {
  it('值：下方整段下移，新行是空行（宽度 = 当前最大列数）', async () => {
    await withWorkbook({ 'index.sd': INDEX, 'items/data.tsv': DATA }, async (dir, textOf) => {
      const document = await openDocument(storage, dir);
      const applied = document.apply({
        ops: [{ op: 'rows.insert', sheet: 'items', at: 1, count: 2 }],
      });
      expect(applied.ok).toBe(true);
      const data = document.snapshot().sheets.get('items')?.data;
      expect(data?.length).toBe(6);
      expect(
        data?.map((row) => row.map((cell) => (cell.kind === 'text' ? cell.value : cell.literal))),
      ).toEqual([
        ['h1', 'h2'],
        ['', ''],
        ['', ''],
        ['1', 'a'],
        ['2', 'b'],
        ['3', 'c'],
      ]);

      const saved = await document.save();
      expect(saved.ok).toBe(true);
      expect(await textOf('items/data.tsv')).toBe('h1\th2\n\n\n1\ta\n2\tb\n3\tc\n');
    });
  });

  it('重映射表：样式（列不动 / 下移 / 跨过增长）+ 公式坐标与引用 + freeze_rows', async () => {
    await withWorkbook(
      {
        'index.sd': INDEX,
        'items/data.tsv': DATA,
        'items/style.css': STYLE,
        'items/formula.tsv': FORMULA,
        'items/meta.toml': 'freeze_rows = 2\n',
      },
      async (dir, textOf) => {
        const document = await openDocument(storage, dir);
        const applied = document.apply({
          ops: [{ op: 'rows.insert', sheet: 'items', at: 1, count: 2 }],
        });
        expect(applied.ok).toBe(true);
        const sheet = document.snapshot().sheets.get('items');
        expect(sheet?.extent).toEqual({ rows: 6, cols: 2 });
        expect(sheet?.rules.map((rule) => rule.selector)).toEqual([
          'A:A',
          '4:6',
          '1:4',
          'B4',
          'B5:C5',
          '1:1',
        ]);
        expect(sheet?.formulas).toEqual([
          { coordinate: { row: 1, col: 1 }, source: '=1+1' },
          { coordinate: { row: 4, col: 3 }, source: '=1' },
          { coordinate: { row: 6, col: 3 }, source: '=C7' },
          { coordinate: { row: 7, col: 3 }, source: '=C9' },
        ]);
        expect(sheet?.meta?.freezeRows).toBe(4);

        const saved = await document.save();
        expect(saved.ok).toBe(true);
        expect(await textOf('items/data.tsv')).toBe('h1\th2\n\n\n1\ta\n2\tb\n3\tc\n');
        expect(await textOf('items/style.css')).toBe(
          `${[
            'A:A { width: 120 }',
            '4:6 { height: 30 }',
            '1:4 { bold }',
            'B4 { italic }',
            'B5:C5 { bg: #FFFFFF }',
            '1:1 { hidden }',
          ].join('\n')}\n`,
        );
        expect(await textOf('items/formula.tsv')).toBe(
          `${['A1\t=1+1', 'C4\t=1', 'C6\t=C7', 'C7\t=C9'].join('\n')}\n`,
        );
        expect(await textOf('items/meta.toml')).toContain('freeze_rows = 4');
      },
    );
  });

  it('列选择器与未动的行逐字节保留（CRLF / 原始排版）', async () => {
    await withWorkbook(
      {
        'index.sd': INDEX,
        'items/data.tsv': 'a\tb\r\n1\t2\r\n3\t4\r\n',
        'items/style.css': 'B:B { width: 140 }\n2:2 { hidden }\n',
      },
      async (dir, textOf) => {
        const document = await openDocument(storage, dir);
        expect(
          document.apply({ ops: [{ op: 'rows.insert', sheet: 'items', at: 1, count: 1 }] }).ok,
        ).toBe(true);
        expect((await document.save()).ok).toBe(true);
        expect(await textOf('items/data.tsv')).toBe('a\tb\r\n\r\n1\t2\r\n3\t4\r\n');
        expect(await textOf('items/style.css')).toBe('B:B { width: 140 }\n3:3 { hidden }\n');
      },
    );
  });
});

describe('rows.delete', () => {
  it('删中间一行：后面上移、样式收缩 / 丢弃、公式引用重指向', async () => {
    await withWorkbook(
      {
        'index.sd': INDEX,
        'items/data.tsv': DATA,
        'items/style.css': STYLE,
        'items/formula.tsv': 'A1\t=1+1\nC3\t=C5\nC5\t=7\n',
        'items/meta.toml': 'freeze_rows = 2\n',
      },
      async (dir, textOf) => {
        const document = await openDocument(storage, dir);
        const applied = document.apply({
          ops: [{ op: 'rows.delete', sheet: 'items', at: 1, count: 1 }],
        });
        expect(applied.ok, JSON.stringify(applied)).toBe(true);
        const sheet = document.snapshot().sheets.get('items');
        // 2:4 删掉第 2 行（index1）→ 0-based[1,3] 减 ondelete [1,2) => [1,2] => 2:3
        // 1:2 → [0,1] 与删除相交左重叠? 1:2 0-based[0,1] delete [1,2) → left overlap? from0<1, to1<2 => [0,0] => 1:1
        // B2 完全被删 → 丢掉
        expect(sheet?.rules.map((rule) => rule.selector)).toEqual([
          'A:A',
          '2:3',
          '1:1',
          'B2:C2',
          '1:1',
        ]);
        expect(sheet?.formulas).toEqual([
          { coordinate: { row: 1, col: 1 }, source: '=1+1' },
          { coordinate: { row: 2, col: 3 }, source: '=C4' },
          { coordinate: { row: 4, col: 3 }, source: '=7' },
        ]);
        expect(sheet?.meta?.freezeRows).toBe(1);

        const saved = await document.save();
        expect(saved.ok).toBe(true);
        expect(await textOf('items/data.tsv')).toBe('h1\th2\n2\tb\n3\tc\n');
        expect(await textOf('items/style.css')).toBe(
          `${[
            'A:A { width: 120 }',
            '2:3 { height: 30 }',
            '1:1 { bold }',
            'B2:C2 { bg: #FFFFFF }',
            '1:1 { hidden }',
          ].join('\n')}\n`,
        );
        expect(await textOf('items/formula.tsv')).toBe(
          `${['A1\t=1+1', 'C2\t=C4', 'C4\t=7'].join('\n')}\n`,
        );
      },
    );
  });

  it('删除被公式引用的行：拒绝整笔事务，快照与磁盘一个字节都不写，并说清是哪个公式', async () => {
    const files = {
      'index.sd': INDEX,
      'items/data.tsv': DATA,
      'items/formula.tsv': 'C3\t=A2*2\n',
      'items/style.css': '2:2 { bold }\n',
    };
    await withWorkbook(files, async (dir, textOf) => {
      const document = await openDocument(storage, dir);
      const revision = document.revision;
      const result = document.apply({
        ops: [{ op: 'rows.delete', sheet: 'items', at: 1, count: 1 }],
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.problems[0]?.message).toContain('items!C3');
      expect(result.problems[0]?.message).toContain('=A2*2');
      expect(result.problems[0]?.message).toContain('A2');
      expect(document.revision).toBe(revision);
      expect(document.dirty).toBe(false);
      expect(await textOf('items/data.tsv')).toBe(DATA);
      expect(await textOf('items/formula.tsv')).toBe('C3\t=A2*2\n');
      expect(await textOf('items/style.css')).toBe('2:2 { bold }\n');
    });
  });

  it('跨表公式引用被删行同样拒绝', async () => {
    await withWorkbook(
      {
        'index.sd': INDEX,
        'items/data.tsv': DATA,
        'other/data.tsv': 'x\n1\n',
        'other/formula.tsv': 'A1\t=items!A2\n',
      },
      async (dir) => {
        const document = await openDocument(storage, dir);
        const result = document.apply({
          ops: [{ op: 'rows.delete', sheet: 'items', at: 1, count: 1 }],
        });
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.problems[0]?.message).toContain('other!A1');
        expect(result.problems[0]?.message).toContain('items!A2');
      },
    );
  });
});

describe('撤销 = 反向事务：插入后删除回去', () => {
  it('插入再反向删除 → dirty 清空，保存后三件套字节与操作前完全相同', async () => {
    const files = {
      'index.sd': INDEX,
      'items/data.tsv': DATA,
      'items/style.css': STYLE,
      'items/formula.tsv': FORMULA,
    };
    await withWorkbook(files, async (dir, textOf) => {
      const before = {
        data: await readFile(path.join(dir, 'items', 'data.tsv')),
        style: await readFile(path.join(dir, 'items', 'style.css')),
        formula: await readFile(path.join(dir, 'items', 'formula.tsv')),
      };
      const document = await openDocument(storage, dir);
      expect(
        document.apply({ ops: [{ op: 'rows.insert', sheet: 'items', at: 1, count: 2 }] }).ok,
      ).toBe(true);
      expect(document.dirty).toBe(true);
      expect(
        document.apply({ ops: [{ op: 'rows.delete', sheet: 'items', at: 1, count: 2 }] }).ok,
      ).toBe(true);
      expect(document.dirty).toBe(false);
      expect(document.dirtyUnits()).toEqual([]);
      const saved = await document.save();
      expect(saved.ok).toBe(true);
      expect(saved.written).toEqual([]);
      expect(await readFile(path.join(dir, 'items', 'data.tsv'))).toEqual(before.data);
      expect(await readFile(path.join(dir, 'items', 'style.css'))).toEqual(before.style);
      expect(await readFile(path.join(dir, 'items', 'formula.tsv'))).toEqual(before.formula);
      expect(await textOf('items/data.tsv')).toBe(DATA);
    });
  });
});
