import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { numberCell, textCell } from '@sheetdown/model';
import {
  createFileSystemStorage,
  exportInputFromOpened,
  openDocument,
  openWorkbook,
  writeWorkbook,
} from '@sheetdown/workbook';
import { exportXlsx, importXlsx } from '@sheetdown/xlsx';
import ExcelJS from 'exceljs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { exportBytesFromSnapshot, suggestedXlsxPath } from '../src/main/export-xlsx.js';
import {
  defaultDirectoryName,
  directoryNameProblem,
  importXlsxToWorkbook,
  summarizeDiscards,
} from '../src/main/import-xlsx.js';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'sheetdown-xlsx-flow-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** 现造一只 xlsx：两张表、一处合并单元格、一格加粗（样式也会被报一条）。 */
async function writeXlsxFixture(file: string): Promise<void> {
  const workbook = new ExcelJS.Workbook();
  const orders = workbook.addWorksheet('orders');
  orders.mergeCells('A1:B1');
  orders.getCell('A1').value = 'id';
  orders.getCell('A2').value = 1;
  orders.getCell('B2').value = 10;
  orders.getCell('B2').font = { bold: true };
  orders.getCell('C2').value = { formula: 'A2*10', result: 10 };
  const people = workbook.addWorksheet('people');
  people.getCell('A1').value = 'name';
  people.getCell('A2').value = 'Ann';
  await writeFile(file, new Uint8Array(await workbook.xlsx.writeBuffer()));
}

describe('导入：目录名与丢弃摘要', () => {
  it('默认目录名取文件名去扩展名', () => {
    // 用宿主平台的路径形态：`path.basename` 只认本平台的 separator，写死 Windows 路径
    // 在 Linux/macOS 上会把整串当成文件名（这条曾在 CI 上红过）。
    expect(defaultDirectoryName(path.join(tmpdir(), '订单 表.xlsx'))).toBe('订单 表');
    expect(defaultDirectoryName(path.join(tmpdir(), 'BOOK.XLSX'))).toBe('BOOK');
    expect(defaultDirectoryName(path.join(tmpdir(), '.xlsx'))).toBe('imported');
    if (process.platform === 'win32') {
      // 只有 Windows 会收到盘符 + 反斜杠，顺便钉住它。
      expect(defaultDirectoryName('C:\\tmp\\BOOK.XLSX')).toBe('BOOK');
    }
  });

  it('目录名不合法就不写：路径分隔符 / OS 保留字符 / 首尾空白', () => {
    expect(directoryNameProblem('a/b')).toMatch(/路径分隔符/u);
    expect(directoryNameProblem('a:b')).toMatch(/< > :/u);
    expect(directoryNameProblem(' x')).toMatch(/首尾空格/u);
    expect(directoryNameProblem('')).toMatch(/不能为空/u);
    expect(directoryNameProblem('con')).toMatch(/保留名/u);
    expect(directoryNameProblem('正常的表')).toBeNull();
  });

  it('丢弃摘要按特性聚合：条数是 items 的条数，处数是 count 之和', () => {
    const report = summarizeDiscards([
      { sheet: 'a', feature: '合并单元格', location: 'a!A1', detail: '共 1 处', count: 1 },
      { sheet: 'a', feature: '样式', location: 'a!A1', detail: '共 3 处', count: 3 },
      { sheet: 'b', feature: '样式', location: 'b!B2', detail: '共 2 处', count: 2 },
    ]);
    expect(report.items).toHaveLength(3);
    expect(report.total).toBe(6);
    expect(report.features).toEqual([
      { feature: '合并单元格', count: 1 },
      { feature: '样式', count: 5 },
    ]);
  });

  it('丢弃摘要为空时说清楚是空的', () => {
    expect(summarizeDiscards([])).toEqual({ total: 0, features: [], items: [] });
  });
});

describe('导入：真写一棵新目录', () => {
  it('两张表写进新目录；丢弃摘要里有合并单元格', async () => {
    const source = path.join(root, 'fixture.xlsx');
    await writeXlsxFixture(source);

    const outcome = await importXlsxToWorkbook({
      sourceFile: source,
      parentDir: root,
      name: 'imported-book',
    });
    if (outcome.status !== 'ok') throw new Error(`导入失败：${outcome.code} ${outcome.message}`);

    expect(outcome.summary.dir).toBe(path.join(root, 'imported-book'));
    expect(outcome.summary.sheets.map((sheet) => sheet.name)).toEqual(['orders', 'people']);
    expect(outcome.summary.discards.items.length).toBeGreaterThan(0);
    const merged = outcome.summary.discards.features.find(
      (entry) => entry.feature === '合并单元格',
    );
    expect(merged?.count).toBe(1);

    const opened = await openWorkbook(createFileSystemStorage(), path.join(root, 'imported-book'));
    expect(opened.sheets.map((sheet) => sheet.dir)).toEqual(['orders', 'people']);
    expect(opened.sheets[0]?.data[0]?.[0]).toEqual(textCell('id'));
    expect(opened.sheets[0]?.data[1]?.[0]).toEqual(numberCell('1'));
  });

  it('目标目录非空：拒写、code 是 target-not-empty、目标一个字节都不动', async () => {
    const source = path.join(root, 'fixture.xlsx');
    await writeXlsxFixture(source);
    const target = path.join(root, 'taken');
    await mkdir(target);
    await writeFile(path.join(target, 'keep.txt'), 'keep');

    const outcome = await importXlsxToWorkbook({
      sourceFile: source,
      parentDir: root,
      name: 'taken',
    });

    expect(outcome.status).toBe('error');
    if (outcome.status !== 'error') return;
    expect(outcome.code).toBe('target-not-empty');
    expect(outcome.message).toMatch(/换一个目录名/u);
    expect(await readdir(target)).toEqual(['keep.txt']);
    expect(await readFile(path.join(target, 'keep.txt'), 'utf8')).toBe('keep');
  });

  it('目录名不合法：在写第一个字节之前就拒（不留半成品目录）', async () => {
    const source = path.join(root, 'fixture.xlsx');
    await writeXlsxFixture(source);

    const outcome = await importXlsxToWorkbook({
      sourceFile: source,
      parentDir: root,
      name: 'a/b',
    });

    expect(outcome).toMatchObject({ status: 'error', code: 'invalid-name' });
    expect(await readdir(root)).toEqual(['fixture.xlsx']);
  });

  it('源文件不是 xlsx：报错且不建目录', async () => {
    const source = path.join(root, 'not.xlsx');
    await writeFile(source, 'nope');

    const outcome = await importXlsxToWorkbook({
      sourceFile: source,
      parentDir: root,
      name: 'from-bad',
    });

    expect(outcome.status).toBe('error');
    expect(await readdir(root)).toEqual(['not.xlsx']);
  });
});

describe('导出：入参是快照，不是目录', () => {
  it('同一份数据：快照来源与目录来源导出后值一致（表名 / 单元格 / 公式）', async () => {
    const dir = path.join(root, 'book');
    await writeWorkbook(createFileSystemStorage(), dir, {
      sheets: [
        {
          name: 'items',
          rows: [
            [textCell('id'), textCell('name')],
            [numberCell('1'), textCell('史莱姆')],
            [numberCell('2'), textCell('哥布林')],
          ],
          meta: {
            version: null,
            name: null,
            order: null,
            freezeRows: 1,
            freezeCols: 1,
            raw: { freeze_rows: 1, freeze_cols: 1 },
          },
          formulas: [{ coordinate: { row: 3, col: 2 }, source: '=A3' }],
        },
      ],
    });

    const storage = createFileSystemStorage();
    const document = await openDocument(storage, dir);
    const fromSnapshot = await exportBytesFromSnapshot(document.snapshot());

    const opened = await openWorkbook(storage, dir);
    const fromDisk = await exportXlsx(exportInputFromOpened(opened));

    const a = await importXlsx(fromSnapshot.bytes);
    const b = await importXlsx(fromDisk);

    expect(fromSnapshot.sheets.map((sheet) => sheet.name)).toEqual(['items']);
    expect(a.sheets.map((sheet) => sheet.name)).toEqual(b.sheets.map((sheet) => sheet.name));
    expect(a.sheets[0]?.rows).toEqual(b.sheets[0]?.rows);
    expect(a.sheets[0]?.formulas).toEqual(b.sheets[0]?.formulas);
    expect(a.sheets[0]?.rows[1]?.[1]).toEqual(textCell('史莱姆'));
  });

  it('建议的目标路径：与 workbook 同级、用目录名', () => {
    expect(suggestedXlsxPath(path.join(root, 'book'))).toBe(path.join(root, 'book.xlsx'));
  });
});
