import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ImportedSheet, SheetMeta } from '@sheetdown/model';
import { numberCell, textCell } from '@sheetdown/model';
import {
  applyWorkbookUpdate,
  createFileSystemStorage,
  openWorkbook,
  planWorkbookUpdate,
  type Storage,
  type WorkbookUpdateError,
  type WorkbookUpdatePlan,
  writeWorkbook,
} from '@sheetdown/workbook';
import ExcelJS from 'exceljs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  backupDirectoryFor,
  confirmImportUpdate,
  previewImportUpdate,
} from '../src/main/import-update.js';

let root: string;
let target: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'sheetdown-import-update-'));
  target = path.join(root, 'book');
  await writeTarget();
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const storage = () => createFileSystemStorage();

function meta(raw: Record<string, unknown>): SheetMeta {
  return {
    version: typeof raw.version === 'number' ? raw.version : null,
    name: typeof raw.name === 'string' ? raw.name : null,
    order: typeof raw.order === 'number' ? raw.order : null,
    freezeRows: typeof raw.freeze_rows === 'number' ? raw.freeze_rows : null,
    freezeCols: typeof raw.freeze_cols === 'number' ? raw.freeze_cols : null,
    raw: raw as SheetMeta['raw'],
  };
}

/** 目标 workbook：orders（带 meta/样式/公式）、legacy（xlsx 里没有）、index 未知键。 */
async function writeTarget(): Promise<void> {
  await writeWorkbook(storage(), target, {
    index: { version: 2, exists: true, raw: { version: 2, team: 'ops' } },
    sheets: [
      {
        name: 'orders',
        rows: [
          [textCell('id'), textCell('total')],
          [numberCell('1'), numberCell('10')],
        ],
        formulas: [{ coordinate: { row: 2, col: 2 }, source: '=A2*10' }],
        meta: meta({
          version: 2,
          name: 'Orders',
          order: 1,
          owner: 'finance',
          freeze_rows: 1,
          freeze_cols: 0,
        }),
      },
      {
        name: 'legacy',
        rows: [[textCell('old')]],
        meta: meta({ version: 2, name: 'Legacy', order: 9 }),
      },
    ],
  });
  await storage().writeText(path.join(target, 'orders', 'style.css'), '.A1 { bold: true; }\n');
}

const importedOrders: ImportedSheet = {
  name: 'orders',
  rows: [
    [textCell('id'), textCell('total')],
    [numberCell('1'), numberCell('12')],
    [numberCell('2'), numberCell('24')],
  ],
  formulas: [
    { coordinate: { row: 2, col: 2 }, source: '=A2*12' },
    { coordinate: { row: 3, col: 2 }, source: '=A3*12' },
  ],
};

const importedPeople: ImportedSheet = {
  name: 'people',
  rows: [[textCell('name')], [textCell('Ann')]],
  formulas: [],
};

async function planFor(imported: readonly ImportedSheet[]): Promise<WorkbookUpdatePlan> {
  const store = storage();
  return planWorkbookUpdate(
    await openWorkbook(store, target),
    imported,
    await store.listDir(target),
  );
}

async function names(dir: string): Promise<string[]> {
  return (await readdir(dir)).sort();
}

describe('差异计算', () => {
  it('新增 / 删除 / 行数 / 改格 / 公式 / 样式 / meta 都给数字', async () => {
    const plan = await planFor([importedOrders, importedPeople]);

    const orders = plan.diff.sheets.find((sheet) => sheet.name === 'orders');
    expect(orders).toMatchObject({
      status: 'updated',
      targetRows: 2,
      sourceRows: 3,
      targetCols: 2,
      sourceCols: 2,
      // B2 值变（1）+ 新增 A3/B3（2）
      cellsChanged: 3,
      formulasAdded: 1,
      formulasChanged: 1,
      formulasRemoved: 0,
      styleRulesKept: 1,
      displayNameKept: true,
      orderKept: true,
      unknownKeysKept: 1,
      freezeSource: 'target',
    });

    const legacy = plan.diff.sheets.find((sheet) => sheet.name === 'legacy');
    expect(legacy).toMatchObject({
      status: 'removed',
      targetRows: 1,
      sourceRows: 0,
      displayNameKept: true,
      orderKept: true,
    });

    const people = plan.diff.sheets.find((sheet) => sheet.name === 'people');
    expect(people).toMatchObject({
      status: 'added',
      targetRows: 0,
      sourceRows: 2,
      freezeSource: 'none',
    });

    expect(plan.diff).toMatchObject({
      added: 1,
      removed: 1,
      updated: 1,
      unchanged: 0,
      cellsChanged: 3,
      formulasAdded: 1,
      formulasChanged: 1,
      styleRulesKept: 1,
      displayNamesKept: 1,
      ordersKept: 1,
      unknownKeysKept: 1,
      freezeKept: 1,
      indexUnknownKeysKept: 1,
      staleSheets: ['legacy'],
    });
  });

  it('xlsx 明确带冻结时覆盖冻结值；没有变化时状态是 unchanged', async () => {
    const plan = await planFor([
      { ...importedOrders, freeze: { rows: 2, cols: 0 } },
      importedPeople,
    ]);
    const orders = plan.diff.sheets.find((sheet) => sheet.name === 'orders');
    expect(orders?.freezeSource).toBe('xlsx');
    expect(orders?.freezeChanged).toBe(true);
    expect(plan.diff.freezeReplaced).toBe(1);

    const same = await planFor([
      {
        name: 'orders',
        rows: [
          [textCell('id'), textCell('total')],
          [numberCell('1'), numberCell('10')],
        ],
        formulas: [{ coordinate: { row: 2, col: 2 }, source: '=A2*10' }],
      },
      { name: 'legacy', rows: [[textCell('old')]], formulas: [] },
    ]);
    expect(same.diff.unchanged).toBe(2);
    expect(same.diff.updated).toBe(0);
    expect(same.diff.staleSheets).toEqual([]);
  });
});

describe('写入：保留目标侧非数据资产', () => {
  it('数据/公式以 xlsx 为准；meta 未知键、显示名、顺序、index 未知键、样式原样保留', async () => {
    const store = storage();
    const backupDir = await backupDirectoryFor(store, target, new Date('2026-12-16T10:00:00Z'));
    const result = await applyWorkbookUpdate(store, target, [importedOrders, importedPeople], {
      backupDir,
      date: new Date('2026-12-16T10:00:00Z'),
    });

    expect(result.plan.diff.staleSheets).toEqual(['legacy']);
    expect(await names(root)).toContain(path.basename(backupDir));

    const opened = await openWorkbook(store, target);
    expect(opened.sheets.map((sheet) => sheet.dir)).toEqual(['orders', 'people']);
    const orders = opened.sheets.find((sheet) => sheet.dir === 'orders');
    expect(orders?.data).toEqual([
      [textCell('id'), textCell('total')],
      [numberCell('1'), numberCell('12')],
      [numberCell('2'), numberCell('24')],
    ]);
    expect(orders?.formulas).toEqual(importedOrders.formulas);

    const metaSource = await readFile(path.join(target, 'orders', 'meta.toml'), 'utf8');
    expect(metaSource).toContain('name = "Orders"');
    expect(metaSource).toContain('order = 1');
    expect(metaSource).toContain('owner = "finance"');
    expect(metaSource).toContain('freeze_rows = 1');

    const indexSource = await readFile(path.join(target, 'index.sd'), 'utf8');
    expect(indexSource).toContain('team = "ops"');

    expect(await readFile(path.join(target, 'orders', 'style.css'), 'utf8')).toBe(
      '.A1 { bold: true; }\n',
    );

    // 陈旧表在 .trash/，原位置不在；备份里有更新前的数据。
    await expect(readFile(path.join(target, 'legacy', 'data.tsv'))).rejects.toThrow();
    const trash = await names(path.join(target, '.trash'));
    expect(trash).toHaveLength(1);
    expect(trash[0]).toMatch(/^legacy-/u);
    expect(
      await readFile(path.join(target, '.trash', trash[0] as string, 'data.tsv'), 'utf8'),
    ).toBe('old\n');
    expect(await readFile(path.join(backupDir, 'orders', 'data.tsv'), 'utf8')).toBe(
      'id\ttotal\n1\t10\n',
    );
    expect(await readFile(path.join(backupDir, 'legacy', 'data.tsv'), 'utf8')).toBe('old\n');
  });

  it('xlsx 显式冻结覆盖目标冻结，其余 meta 键保留', async () => {
    const store = storage();
    const backupDir = await backupDirectoryFor(store, target, new Date('2026-12-16T11:00:00Z'));
    await applyWorkbookUpdate(
      store,
      target,
      [{ ...importedOrders, freeze: { rows: 2, cols: 0 } }, importedPeople],
      { backupDir, date: new Date('2026-12-16T11:00:00Z') },
    );
    const metaSource = await readFile(path.join(target, 'orders', 'meta.toml'), 'utf8');
    expect(metaSource).toContain('freeze_rows = 2');
    expect(metaSource).toContain('freeze_cols = 0');
    expect(metaSource).toContain('owner = "finance"');
    expect(metaSource).toContain('name = "Orders"');
  });

  it('xlsx 无公式时目标旧 formula.tsv 被删掉（备份里还在）', async () => {
    const store = storage();
    const backupDir = await backupDirectoryFor(store, target, new Date('2026-12-16T12:00:00Z'));
    await applyWorkbookUpdate(
      store,
      target,
      [
        {
          name: 'orders',
          rows: importedOrders.rows,
          formulas: [],
        },
        importedPeople,
      ],
      { backupDir, date: new Date('2026-12-16T12:00:00Z') },
    );
    await expect(readFile(path.join(target, 'orders', 'formula.tsv'))).rejects.toThrow();
    expect(await readFile(path.join(backupDir, 'orders', 'formula.tsv'), 'utf8')).toContain(
      '=A2*10',
    );
  });
});

/** 造一只 xlsx：只含 orders 一张表。 */
async function writeXlsx(file: string, value: number): Promise<void> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('orders');
  sheet.getCell('A1').value = 'id';
  sheet.getCell('B1').value = 'total';
  sheet.getCell('A2').value = 1;
  sheet.getCell('B2').value = value;
  await writeFile(file, new Uint8Array(await workbook.xlsx.writeBuffer()));
}

describe('指纹与备份闸门', () => {
  it('预览后 xlsx 被换掉：确认拒绝，磁盘零变化', async () => {
    const source = path.join(root, 'source.xlsx');
    await writeXlsx(source, 12);

    const preview = await previewImportUpdate(source, target);
    if (preview.status !== 'ok') throw new Error(preview.message);
    expect(preview.preview.diff.sheets.some((sheet) => sheet.name === 'legacy')).toBe(true);

    const before = await readFile(path.join(target, 'orders', 'data.tsv'), 'utf8');
    await writeXlsx(source, 99); // 预览之后换包

    const outcome = await confirmImportUpdate({
      sourceFile: source,
      targetDir: target,
      fingerprint: preview.preview.fingerprint,
    });
    expect(outcome.status).toBe('error');
    if (outcome.status !== 'error') return;
    expect(outcome.code).toBe('source-changed');
    expect(await readFile(path.join(target, 'orders', 'data.tsv'), 'utf8')).toBe(before);
    expect(await names(root)).toEqual(['book', 'source.xlsx']);
  });

  it('备份失败就不写：目标原样、没有临时目录', async () => {
    const before = await readFile(path.join(target, 'orders', 'data.tsv'), 'utf8');
    const base = createFileSystemStorage();
    const failing: Storage = {
      ...base,
      async rename(from, to) {
        if (from === target) throw new Error('备份目录被占用');
        await base.rename(from, to);
      },
    };

    const backupDir = path.join(root, 'book.bak-test');
    await expect(
      applyWorkbookUpdate(failing, target, [importedOrders, importedPeople], { backupDir }),
    ).rejects.toMatchObject({ code: 'backup-failed' } satisfies Partial<WorkbookUpdateError>);

    expect(await readFile(path.join(target, 'orders', 'data.tsv'), 'utf8')).toBe(before);
    expect(await names(root)).toEqual(['book']);
  });

  it('备份目录撞车时挑不覆盖的备用名', async () => {
    const date = new Date('2026-12-16T13:00:00Z');
    const first = await backupDirectoryFor(storage(), target, date);
    await writeFile(first, 'taken');
    const second = await backupDirectoryFor(storage(), target, date);
    expect(second).toBe(`${first}-2`);
  });
});
