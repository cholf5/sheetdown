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
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-cols-'));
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

const DATA = 'h1\th2\th3\n1\ta\t10\n2\tb\t20\n3\tc\t30\n';
const STYLE = `${[
  'A:A { width: 120 }',
  'B:C { width: 90 }',
  '2:4 { height: 30 }',
  'B2 { italic }',
  'C2 { bold }',
  'A1:C4 { bg: #FFFFFF }',
].join('\n')}\n`;
const FORMULA = `${['A1\t=1+1', 'C2\t=C3*10', 'A4\t=C2'].join('\n')}\n`;

describe('cols.insert', () => {
  it('中间插列：每行在中间补空单元格，样式列选择器、公式列坐标、freeze_cols 跟着重映射', async () => {
    await withWorkbook(
      {
        'index.sd': INDEX,
        'items/data.tsv': DATA,
        'items/style.css': STYLE,
        'items/formula.tsv': FORMULA,
        'items/meta.toml': 'freeze_cols = 2\n',
      },
      async (dir, textOf) => {
        const document = await openDocument(storage, dir);
        const applied = document.apply({
          ops: [{ op: 'cols.insert', sheet: 'items', at: 1, count: 2 }],
        });
        expect(applied.ok, JSON.stringify(applied)).toBe(true);
        const sheet = document.snapshot().sheets.get('items');
        expect(sheet?.extent).toEqual({ rows: 4, cols: 5 });
        expect(sheet?.rules.map((rule) => rule.selector)).toEqual([
          'A:A',
          'D:E',
          '2:4',
          'D2',
          'E2',
          'A1:E4',
        ]);
        expect(sheet?.formulas).toEqual([
          { coordinate: { row: 1, col: 1 }, source: '=1+1' },
          { coordinate: { row: 2, col: 5 }, source: '=E3*10' },
          { coordinate: { row: 4, col: 1 }, source: '=E2' },
        ]);
        expect(sheet?.meta?.freezeCols).toBe(4);

        const saved = await document.save();
        expect(saved.ok).toBe(true);
        expect(await textOf('items/data.tsv')).toBe(
          'h1\t\t\th2\th3\n1\t\t\ta\t10\n2\t\t\tb\t20\n3\t\t\tc\t30\n',
        );
        expect(await textOf('items/style.css')).toBe(
          `${[
            'A:A { width: 120 }',
            'D:E { width: 90 }',
            '2:4 { height: 30 }',
            'D2 { italic }',
            'E2 { bold }',
            'A1:E4 { bg: #FFFFFF }',
          ].join('\n')}\n`,
        );
        expect(await textOf('items/formula.tsv')).toBe(
          `${['A1\t=1+1', 'E2\t=E3*10', 'A4\t=E2'].join('\n')}\n`,
        );
        expect(await textOf('items/meta.toml')).toContain('freeze_cols = 4');
        // 重新打开仍是同一份语义
        const reopened = await openDocument(storage, dir);
        expect(reopened.snapshot().sheets.get('items')?.extent).toEqual({ rows: 4, cols: 5 });
        expect(reopened.dirty).toBe(false);
      },
    );
  });

  it('表尾插入（at >= 当前最大列数）被拒且提示「末尾加列」；空表同样拒绝', async () => {
    await withWorkbook({ 'index.sd': INDEX, 'items/data.tsv': DATA }, async (dir) => {
      const document = await openDocument(storage, dir);
      const revision = document.revision;
      const atTail = document.apply({
        ops: [{ op: 'cols.insert', sheet: 'items', at: 3, count: 1 }],
      });
      expect(atTail.ok).toBe(false);
      if (atTail.ok) return;
      expect(atTail.problems[0]?.message).toMatch(/末尾加列/u);
      expect(atTail.problems[0]?.message).toMatch(/尾随空列/u);
      expect(document.revision).toBe(revision);
      expect(document.dirty).toBe(false);

      const beyond = document.apply({
        ops: [{ op: 'cols.insert', sheet: 'items', at: 9, count: 1 }],
      });
      expect(beyond.ok).toBe(false);
    });

    await withWorkbook({ 'index.sd': INDEX, 'empty/data.tsv': '' }, async (dir) => {
      const document = await openDocument(storage, dir);
      const result = document.apply({
        ops: [{ op: 'cols.insert', sheet: 'empty', at: 0, count: 1 }],
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.problems[0]?.message).toMatch(/末尾加列/u);
    });
  });

  it('宽度不足的行不受中间插列影响；CRLF 与未触碰行字节保持', async () => {
    await withWorkbook(
      { 'index.sd': INDEX, 'items/data.tsv': 'a\tb\tc\r\nx\r\n1\t2\t3\r\n' },
      async (dir, textOf) => {
        const document = await openDocument(storage, dir);
        expect(
          document.apply({ ops: [{ op: 'cols.insert', sheet: 'items', at: 1, count: 1 }] }).ok,
        ).toBe(true);
        expect((await document.save()).ok).toBe(true);
        expect(await textOf('items/data.tsv')).toBe('a\t\tb\tc\r\nx\r\n1\t\t2\t3\r\n');
      },
    );
  });
});

describe('cols.delete', () => {
  it('删中间一列：后面左移、样式收缩 / 丢弃、公式列坐标与引用重指向', async () => {
    await withWorkbook(
      {
        'index.sd': INDEX,
        'items/data.tsv': DATA,
        'items/style.css': STYLE,
        'items/formula.tsv': FORMULA,
        'items/meta.toml': 'freeze_cols = 2\n',
      },
      async (dir, textOf) => {
        const document = await openDocument(storage, dir);
        const applied = document.apply({
          ops: [{ op: 'cols.delete', sheet: 'items', at: 1, count: 1 }],
        });
        expect(applied.ok, JSON.stringify(applied)).toBe(true);
        const sheet = document.snapshot().sheets.get('items');
        expect(sheet?.extent).toEqual({ rows: 4, cols: 2 });
        expect(sheet?.rules.map((rule) => rule.selector)).toEqual([
          'A:A',
          'B:B',
          '2:4',
          'B2',
          'A1:B4',
        ]);
        expect(sheet?.formulas).toEqual([
          { coordinate: { row: 1, col: 1 }, source: '=1+1' },
          { coordinate: { row: 2, col: 2 }, source: '=B3*10' },
          { coordinate: { row: 4, col: 1 }, source: '=B2' },
        ]);
        expect(sheet?.meta?.freezeCols).toBe(1);

        const saved = await document.save();
        expect(saved.ok).toBe(true);
        expect(await textOf('items/data.tsv')).toBe('h1\th3\n1\t10\n2\t20\n3\t30\n');
        expect(await textOf('items/style.css')).toBe(
          `${[
            'A:A { width: 120 }',
            'B:B { width: 90 }',
            '2:4 { height: 30 }',
            'B2 { bold }',
            'A1:B4 { bg: #FFFFFF }',
          ].join('\n')}\n`,
        );
        expect(await textOf('items/formula.tsv')).toBe(
          `${['A1\t=1+1', 'B2\t=B3*10', 'A4\t=B2'].join('\n')}\n`,
        );
        expect(await textOf('items/meta.toml')).toContain('freeze_cols = 1');
      },
    );
  });

  it('删列后一行被删空 → 空行仍然存在（可表达）', async () => {
    await withWorkbook(
      { 'index.sd': INDEX, 'items/data.tsv': 'a\tb\n\tx\n' },
      async (dir, textOf) => {
        const document = await openDocument(storage, dir);
        expect(
          document.apply({ ops: [{ op: 'cols.delete', sheet: 'items', at: 1, count: 1 }] }).ok,
        ).toBe(true);
        expect((await document.save()).ok).toBe(true);
        expect(await textOf('items/data.tsv')).toBe('a\n\n');
      },
    );
  });

  it('删除被公式引用的列：拒绝整笔事务、磁盘零变化、消息点名公式与引用', async () => {
    const files = {
      'index.sd': INDEX,
      'items/data.tsv': DATA,
      'items/formula.tsv': 'C2\t=B2*10\n',
      'items/style.css': 'B:B { hidden }\n',
    };
    await withWorkbook(files, async (dir, textOf) => {
      const document = await openDocument(storage, dir);
      const revision = document.revision;
      const result = document.apply({
        ops: [{ op: 'cols.delete', sheet: 'items', at: 1, count: 1 }],
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.problems[0]?.message).toContain('items!C2');
      expect(result.problems[0]?.message).toContain('=B2*10');
      expect(result.problems[0]?.message).toContain('B2');
      expect(result.problems[0]?.message).toContain('删除列被公式引用');
      expect(document.revision).toBe(revision);
      expect(document.dirty).toBe(false);
      expect(await textOf('items/data.tsv')).toBe(DATA);
      expect(await textOf('items/formula.tsv')).toBe('C2\t=B2*10\n');
      expect(await textOf('items/style.css')).toBe('B:B { hidden }\n');
    });
  });

  it('跨表公式引用被删列同样拒绝；整列区间引用被删列也拒绝', async () => {
    await withWorkbook(
      {
        'index.sd': INDEX,
        'items/data.tsv': DATA,
        'other/data.tsv': 'x\n1\n',
        'other/formula.tsv': 'A1\t=items!B2\n',
      },
      async (dir) => {
        const document = await openDocument(storage, dir);
        const result = document.apply({
          ops: [{ op: 'cols.delete', sheet: 'items', at: 1, count: 1 }],
        });
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.problems[0]?.message).toContain('other!A1');
        expect(result.problems[0]?.message).toContain('items!B2');
      },
    );

    await withWorkbook(
      {
        'index.sd': INDEX,
        'items/data.tsv': DATA,
        'items/formula.tsv': 'A1\t=SUM(B:B)\n',
      },
      async (dir) => {
        const document = await openDocument(storage, dir);
        const result = document.apply({
          ops: [{ op: 'cols.delete', sheet: 'items', at: 1, count: 1 }],
        });
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.problems[0]?.message).toContain('B:B');
      },
    );
  });
});

describe('撤销 = 反向事务：插列后删除回去', () => {
  it('插列再反向删除 → dirty 清空，保存后三件套字节与操作前完全相同', async () => {
    const files = {
      'index.sd': INDEX,
      'items/data.tsv': DATA,
      'items/style.css': STYLE,
      'items/formula.tsv': FORMULA,
    };
    await withWorkbook(files, async (dir) => {
      const before = {
        data: await readFile(path.join(dir, 'items', 'data.tsv')),
        style: await readFile(path.join(dir, 'items', 'style.css')),
        formula: await readFile(path.join(dir, 'items', 'formula.tsv')),
      };
      const document = await openDocument(storage, dir);
      expect(
        document.apply({ ops: [{ op: 'cols.insert', sheet: 'items', at: 1, count: 2 }] }).ok,
      ).toBe(true);
      expect(
        document.apply({ ops: [{ op: 'cols.delete', sheet: 'items', at: 1, count: 2 }] }).ok,
      ).toBe(true);
      expect(document.dirty).toBe(false);
      expect(document.dirtyUnits()).toEqual([]);
      const saved = await document.save();
      expect(saved.ok).toBe(true);
      expect(saved.written).toEqual([]);
      expect(await readFile(path.join(dir, 'items', 'data.tsv'))).toEqual(before.data);
      expect(await readFile(path.join(dir, 'items', 'style.css'))).toEqual(before.style);
      expect(await readFile(path.join(dir, 'items', 'formula.tsv'))).toEqual(before.formula);
    });
  });
});
