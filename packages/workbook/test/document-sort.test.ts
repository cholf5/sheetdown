import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseTsv } from '@sheetdown/codec';
import { sortRowRange } from '@sheetdown/model';
import { describe, expect, it } from 'vitest';
import { createFileSystemStorage, openDocument } from '../src/index.js';

const storage = createFileSystemStorage();
const INDEX = 'version = 2\n';

async function withWorkbook(
  files: Record<string, string>,
  run: (dir: string, textOf: (file: string) => Promise<string>) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-sort-'));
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

const DATA = 'id\tname\tval\n3\tC\t30\n1\tA\t10\n2\tB\t20\n';
const STYLE = `${[
  'A:A { width: 120 }',
  '2:2 { height: 30 }',
  'B2:B3 { italic }',
  'A2:C4 { bg: #FFFFFF }',
  '3:3 { hidden }',
].join('\n')}\n`;
const FORMULA = `${['C2\t=A2*10', 'C3\t=A3*10', 'C4\t=A4*10', 'D4\t=SUM(A2:A4)'].join('\n')}\n`;

function sortOp(sheetDataText: string, direction: 'asc' | 'desc' = 'asc', col = 0) {
  const data = parseTsv(sheetDataText).data;
  const result = sortRowRange(data, 1, data.length - 1, col, direction);
  return {
    op: 'rows.sort' as const,
    sheet: 'items',
    at: 1,
    count: data.length - 1,
    col,
    direction,
    basis: result.basis,
    sequence: result.order,
  };
}

describe('rows.sort', () => {
  it('按数字列升序：表头不动、整行搬（值 / 公式条目 / 行样式 / 拆分的跨行规则）', async () => {
    await withWorkbook(
      {
        'index.sd': INDEX,
        'items/data.tsv': DATA,
        'items/style.css': STYLE,
        'items/formula.tsv': FORMULA,
        'items/meta.toml': 'freeze_rows = 1\n',
      },
      async (dir, textOf) => {
        const document = await openDocument(storage, dir);
        const op = sortOp(DATA);
        const applied = document.apply({ ops: [op] });
        expect(applied.ok, JSON.stringify(applied)).toBe(true);
        if (!applied.ok) return;
        expect(applied.warnings).toEqual([]);

        const sheet = document.snapshot().sheets.get('items');
        expect(
          sheet?.data.map((row) =>
            row.map((cell) => (cell.kind === 'text' ? cell.value : cell.literal)),
          ),
        ).toEqual([
          ['id', 'name', 'val'],
          ['1', 'A', '10'],
          ['2', 'B', '20'],
          ['3', 'C', '30'],
        ]);
        expect(sheet?.rules).toEqual([
          { selector: 'A:A', decl: 'width: 120' },
          { selector: '4:4', decl: 'height: 30' },
          { selector: 'B2:B2', decl: 'italic' },
          { selector: 'B4:B4', decl: 'italic' },
          { selector: 'A2:C4', decl: 'bg: #FFFFFF' },
          { selector: '2:2', decl: 'hidden' },
        ]);
        // 公式条目随行走；源一个字节不动（包括引用）。
        expect(sheet?.formulas).toEqual([
          { coordinate: { row: 2, col: 3 }, source: '=A3*10' },
          { coordinate: { row: 3, col: 3 }, source: '=A4*10' },
          { coordinate: { row: 3, col: 4 }, source: '=SUM(A2:A4)' },
          { coordinate: { row: 4, col: 3 }, source: '=A2*10' },
        ]);
        expect(sheet?.meta?.freezeRows).toBe(1);

        const saved = await document.save();
        expect(saved.ok).toBe(true);
        expect(await textOf('items/data.tsv')).toBe(
          'id\tname\tval\n1\tA\t10\n2\tB\t20\n3\tC\t30\n',
        );
        expect(await textOf('items/style.css')).toBe(
          `${[
            'A:A { width: 120 }',
            '4:4 { height: 30 }',
            'B2:B2 { italic }',
            'B4:B4 { italic }',
            'A2:C4 { bg: #FFFFFF }',
            '2:2 { hidden }',
          ].join('\n')}\n`,
        );
        expect(await textOf('items/formula.tsv')).toBe(
          `${['C2\t=A3*10', 'C3\t=A4*10', 'D3\t=SUM(A2:A4)', 'C4\t=A2*10'].join('\n')}\n`,
        );
        expect(await textOf('items/meta.toml')).toContain('freeze_rows = 1');
      },
    );
  });

  it('跨行规则拆开后仍排在后续覆盖规则之前（层叠顺序不变）', async () => {
    const style = 'A2:C3 { bold }\nB2 { bold: false }\n';
    await withWorkbook(
      { 'index.sd': INDEX, 'items/data.tsv': DATA, 'items/style.css': style },
      async (dir, textOf) => {
        const document = await openDocument(storage, dir);
        expect(document.apply({ ops: [sortOp(DATA)] }).ok).toBe(true);
        const saved = await document.save();
        expect(saved.ok).toBe(true);
        // 老的第 2 行落到第 4 行、第 3 行落到第 2 行 → A2:C2 / A4:C4；B2 落到 B4。
        // 拆出来的 A4:C4 必须在 B4 的取消规则**之前**，否则 bold: false 会被盖掉。
        expect(await textOf('items/style.css')).toBe(
          'A2:C2 { bold }\nA4:C4 { bold }\nB4 { bold: false }\n',
        );
      },
    );
  });

  it('降序 + 空白排最后：空白行稳定留在末尾', async () => {
    const data = 'h\nb\n10\n\na\n2\n';
    await withWorkbook({ 'index.sd': INDEX, 'items/data.tsv': data }, async (dir, textOf) => {
      const document = await openDocument(storage, dir);
      const op = sortOp(data, 'desc');
      expect(document.apply({ ops: [op] }).ok).toBe(true);
      const rows = document
        .snapshot()
        .sheets.get('items')
        ?.data.map((row) => (row[0]?.kind === 'text' ? row[0].value : row[0]?.literal));
      // 非空白降序：b > a > 10 > 2；空白（第 4 行，0 起算 3）最后
      expect(rows).toEqual(['h', 'b', 'a', '10', '2', '']);
      const saved = await document.save();
      expect(saved.ok, JSON.stringify(saved)).toBe(true);
      expect(await textOf('items/data.tsv')).toBe('h\nb\na\n10\n2\n\n');
    });
  });

  it('空白行夹在中间时也能保存（两列、空白在第 2 个数据行）', async () => {
    const data = 'id\tname\nb\tB\n\t\n10\tTen\na\tA\n2\tTwo\n';
    await withWorkbook({ 'index.sd': INDEX, 'items/data.tsv': data }, async (dir, textOf) => {
      const document = await openDocument(storage, dir);
      expect(document.apply({ ops: [sortOp(data, 'desc')] }).ok).toBe(true);
      const saved = await document.save();
      expect(saved.ok, JSON.stringify(saved)).toBe(true);
      expect(await textOf('items/data.tsv')).toBe('id\tname\nb\tB\na\tA\n10\tTen\n2\tTwo\n\n');
    });
  });

  it('空表 / 单行表 / 越界 / 表头参与 / 顺序对不上：整笔拒绝，零改动', async () => {
    await withWorkbook(
      {
        'index.sd': INDEX,
        'empty/data.tsv': '',
        'one/data.tsv': 'h\n',
        'single/data.tsv': 'h\n1\n',
        'items/data.tsv': DATA,
      },
      async (dir) => {
        const document = await openDocument(storage, dir);
        const revision = document.revision;

        const empty = document.apply({
          ops: [
            {
              op: 'rows.sort',
              sheet: 'empty',
              at: 1,
              count: 0,
              col: 0,
              direction: 'asc',
              basis: 'text',
              sequence: [],
            },
          ],
        });
        expect(empty.ok).toBe(false);

        const one = document.apply({
          ops: [
            {
              op: 'rows.sort',
              sheet: 'one',
              at: 1,
              count: 0,
              col: 0,
              direction: 'asc',
              basis: 'text',
              sequence: [],
            },
          ],
        });
        expect(one.ok).toBe(false);

        const single = document.apply({
          ops: [
            {
              op: 'rows.sort',
              sheet: 'single',
              at: 1,
              count: 1,
              col: 0,
              direction: 'asc',
              basis: 'text',
              sequence: [1],
            },
          ],
        });
        expect(single.ok).toBe(false);
        if (!single.ok) expect(single.problems[0]?.message).toContain('count 是 ≥ 2');

        const outOfRange = document.apply({
          ops: [sortOp(DATA, 'asc', 0)].map((op) => ({
            ...op,
            count: op.count + 10,
            sequence: op.sequence,
          })),
        });
        expect(outOfRange.ok).toBe(false);

        const header = document.apply({
          ops: [{ ...sortOp(DATA), at: 0 }],
        });
        expect(header.ok).toBe(false);

        const sequence = sortOp(DATA).sequence;
        const wrong = document.apply({
          ops: [{ ...sortOp(DATA), sequence: [...sequence].reverse() }],
        });
        expect(wrong.ok).toBe(false);
        if (!wrong.ok) expect(wrong.problems[0]?.code).toBe('transaction/bad-sort');

        expect(document.revision).toBe(revision);
        expect(document.dirty).toBe(false);
        expect(document.snapshot().sheets.get('items')?.rules).toEqual([]);
      },
    );
  });

  it('排序 → 保存 → 恢复操作前快照 → 保存：三个文件字节完全回到排序前', async () => {
    await withWorkbook(
      {
        'index.sd': INDEX,
        'items/data.tsv': DATA,
        'items/style.css': STYLE,
        'items/formula.tsv': FORMULA,
      },
      async (dir) => {
        const file = (name: string) => path.join(dir, 'items', name);
        const before = {
          data: await readFile(file('data.tsv')),
          style: await readFile(file('style.css')),
          formula: await readFile(file('formula.tsv')),
        };
        const document = await openDocument(storage, dir);
        const snapshot = document.snapshot();
        expect(document.apply({ ops: [sortOp(DATA)] }).ok).toBe(true);
        expect((await document.save()).ok).toBe(true);

        document.restoreSnapshot(snapshot);
        expect(document.dirty).toBe(true);
        const saved = await document.save();
        expect(saved.ok).toBe(true);
        expect(await readFile(file('data.tsv'))).toEqual(before.data);
        expect(await readFile(file('style.css'))).toEqual(before.style);
        expect(await readFile(file('formula.tsv'))).toEqual(before.formula);
      },
    );
  });

  it('范围外的公式引用了被排序的行：成功但给出人话提醒（引用不重写）', async () => {
    await withWorkbook(
      {
        'index.sd': INDEX,
        'items/data.tsv': DATA,
        'items/formula.tsv': 'D1\t=SUM(A2:A4)\nC2\t=A2*10\n',
      },
      async (dir) => {
        const document = await openDocument(storage, dir);
        const applied = document.apply({ ops: [sortOp(DATA)] });
        expect(applied.ok).toBe(true);
        if (!applied.ok) return;
        expect(applied.warnings.join('\n')).toContain('1 个公式');
        expect(applied.warnings.join('\n')).toContain('items!D1');
        expect(applied.warnings.join('\n')).toContain('=SUM(A2:A4)');
        const formulas = document.snapshot().sheets.get('items')?.formulas;
        expect(formulas?.find((formula) => formula.coordinate.row === 1)).toEqual({
          coordinate: { row: 1, col: 4 },
          source: '=SUM(A2:A4)',
        });
      },
    );
  });

  it('跨表公式引用被排序的行同样计入提醒；排序本身不改它', async () => {
    await withWorkbook(
      {
        'index.sd': INDEX,
        'items/data.tsv': DATA,
        'other/data.tsv': 'x\n1\n',
        'other/formula.tsv': 'A1\t=items!A2\n',
      },
      async (dir) => {
        const document = await openDocument(storage, dir);
        const applied = document.apply({ ops: [sortOp(DATA)] });
        expect(applied.ok).toBe(true);
        if (!applied.ok) return;
        expect(applied.warnings.join('\n')).toContain('other!A1');
        expect(applied.warnings.join('\n')).toContain('items!A2');
        expect(document.snapshot().sheets.get('other')?.formulas).toEqual([
          { coordinate: { row: 1, col: 1 }, source: '=items!A2' },
        ]);
      },
    );
  });
});
