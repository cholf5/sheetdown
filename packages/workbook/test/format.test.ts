import type { Cell, FormulaCell, SheetData } from '@sheetdown/model';
import { isEmptyCell } from '@sheetdown/model';
import { describe, expect, it } from 'vitest';
import { applyFormat, openWorkbook, planFormat } from '../src/index.js';
import { memoryStorage } from './helpers.js';

/** 公式比集合：规范化会按行列排序，顺序不是语义。 */
function sortFormulas(formulas: readonly FormulaCell[]): FormulaCell[] {
  return [...formulas].sort(
    (a, b) => a.coordinate.row - b.coordinate.row || a.coordinate.col - b.coordinate.col,
  );
}

/** 行末空单元格不是语义：比数据时先去掉，只比真实的值。 */
function trimTrailingEmpties(data: SheetData): (readonly Cell[])[] {
  return data.map((row) => {
    const cells = row.slice();
    while (cells.length > 0 && isEmptyCell(cells[cells.length - 1] as Cell)) cells.pop();
    return cells;
  });
}

const dirty: Record<string, string> = {
  'demo/index.sd': 'version=2\n',
  'demo/readme.md': '不要动我\n',
  'demo/a/data.tsv': '\uFEFFid\tname\r\n1\t哥布林\t\r\n',
  'demo/a/style.css': 'A1 {\n  bold\n}\n',
  'demo/a/meta.toml': '# 注释\nname="英雄表"\n',
  'demo/a/formula.tsv': 'B1\t=2\nA1\t=1\n',
  'demo/b/data.tsv': 'x\n',
  'demo/b/style.css': '',
  'demo/b/formula.tsv': '',
};

describe('planFormat', () => {
  it('只挑需要改的文件，顺序固定，并给出规范文本', async () => {
    const plan = await planFormat(memoryStorage(dirty), 'demo');

    expect(plan.blocked).toEqual([]);
    expect(plan.changes.map((change) => change.file)).toEqual([
      'index.sd',
      'a/data.tsv',
      'a/style.css',
      'a/meta.toml',
      'a/formula.tsv',
    ]);
    expect(plan.changes[0]?.after).toBe('version = 2\n');
    expect(plan.changes[1]?.after).toBe('id\tname\n1\t哥布林\n');
    expect(plan.changes[2]?.after).toBe('A1 { bold }\n');
    expect(plan.changes[3]?.after).toBe('name = "英雄表"\n');
    expect(plan.changes[4]?.after).toBe('A1\t=1\nB1\t=2\n');
    // 空的 style.css / formula.tsv 一个字节都不该动（也不许删）
    expect(plan.changes.some((change) => change.file.startsWith('b/'))).toBe(false);
    expect(plan.changes.some((change) => change.file.endsWith('readme.md'))).toBe(false);
  });

  it('已经规范 → 空计划（这就是「跑一次 fmt，git status 为空」）', async () => {
    const storage = memoryStorage(dirty);
    const plan = await planFormat(storage, 'demo');
    await applyFormat(storage, 'demo', plan.changes);

    expect(await planFormat(storage, 'demo')).toEqual({ changes: [], blocked: [] });
  });

  it('有 error 的文件进 blocked，不发明规范文本', async () => {
    const storage = memoryStorage({
      'demo/index.sd': 'version = 2\n',
      'demo/a/data.tsv': 'x\\q\n',
    });
    const plan = await planFormat(storage, 'demo');

    expect(plan.changes).toEqual([]);
    expect(plan.blocked).toMatchObject([{ file: 'a/data.tsv', reason: 'has-error' }]);
  });
});

describe('applyFormat', () => {
  it('只写计划里的文件；规范化前后读出来的数据一致', async () => {
    const storage = memoryStorage(dirty);
    const before = await openWorkbook(storage, 'demo');

    const plan = await planFormat(storage, 'demo');
    const written = await applyFormat(storage, 'demo', plan.changes);

    expect(written).toEqual(plan.changes.map((change) => change.file));
    // 非受管文件、空的受管文件都保持原样
    expect(await storage.readText('demo/readme.md')).toBe('不要动我\n');
    expect(await storage.readText('demo/b/style.css')).toBe('');
    expect(await storage.readText('demo/b/formula.tsv')).toBe('');

    const after = await openWorkbook(storage, 'demo');
    expect(after.issues).toEqual(before.issues.filter((issue) => issue.code !== 'file/bom'));
    expect(after.sheets.map((sheet) => trimTrailingEmpties(sheet.data))).toEqual(
      before.sheets.map((sheet) => trimTrailingEmpties(sheet.data)),
    );
    const plainRules = (sheet: {
      style?: { rules: readonly { selector: string; decl: string }[] } | null;
    }) => sheet.style?.rules.map(({ selector, decl }) => ({ selector, decl })) ?? null;
    expect(after.sheets.map(plainRules)).toEqual(before.sheets.map(plainRules));
    expect(after.sheets.map((sheet) => sheet.meta?.raw)).toEqual(
      before.sheets.map((sheet) => sheet.meta?.raw),
    );
    expect(after.sheets.map((sheet) => sortFormulas(sheet.formulas))).toEqual(
      before.sheets.map((sheet) => sortFormulas(sheet.formulas)),
    );
  });

  it('什么都不写时是空操作', async () => {
    const storage = memoryStorage({ 'demo/index.sd': 'version = 2\n' });
    expect(await applyFormat(storage, 'demo', [])).toEqual([]);
    expect(await storage.readText('demo/index.sd')).toBe('version = 2\n');
  });
});
