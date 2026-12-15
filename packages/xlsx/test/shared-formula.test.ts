import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  createFileSystemStorage,
  exportInputFromOpened,
  openWorkbook,
  writeWorkbook,
} from '@sheetdown/workbook';
import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { exportXlsx, importXlsx } from '../src/index.js';
import {
  arrayFormulaXlsx,
  patchSheet1,
  replaceCell,
  sharedFormulaXlsx,
  sharedMasterCell,
  sharedSlaveCell,
} from './xlsx-fixture.js';

describe('共享公式展开', () => {
  it('每个从属格都有自己的公式：相对引用按偏移走，$ 与绝对端不动，区间跟着走', async () => {
    const result = await importXlsx(await sharedFormulaXlsx());
    const sheet = result.sheets[0];
    if (sheet === undefined) throw new Error('没有导入 sheet');

    expect(result.discards).toEqual([]);
    expect(sheet.name).toBe('Calc');
    expect(sheet.formulas).toEqual([
      { coordinate: { row: 1, col: 3 }, source: '=A1*B1+$A$1+SUM($A$1:B1)' },
      { coordinate: { row: 2, col: 3 }, source: '=A2*B2+$A$1+SUM($A$1:B2)' },
      { coordinate: { row: 3, col: 3 }, source: '=A3*B3+$A$1+SUM($A$1:B3)' },
      { coordinate: { row: 4, col: 3 }, source: '=A4*B4+$A$1+SUM($A$1:B4)' },
      { coordinate: { row: 5, col: 3 }, source: '=A5*B5+$A$1+SUM($A$1:B5)' },
    ]);
    expect(sheet.formulas.some((formula) => formula.source.includes('undefined'))).toBe(false);
    expect(sheet.rows.map((row) => row[2])).toEqual([
      { kind: 'number', literal: '22' },
      { kind: 'number', literal: '74' },
      { kind: 'number', literal: '157' },
      { kind: 'number', literal: '271' },
      { kind: 'number', literal: '416' },
    ]);
  });

  it('横向填充：列偏移重写相对列，行绝对与 $ 列不动', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Row');
    sheet.addRow([1, 2, 3, 4, 5, 6, 7]);
    for (const [col, result] of [
      ['D', 3],
      ['E', 7],
      ['F', 12],
      ['G', 18],
    ] as const) {
      sheet.getCell(`${col}2`).value = result;
    }
    const bytes = await patchSheet1(workbook, (xml) => {
      let out = replaceCell(xml, 'D2', sharedMasterCell('D2', 'D2:G2', 'A$1*2+SUM($A$1:A$1)', 3));
      out = replaceCell(out, 'E2', sharedSlaveCell('E2', 7));
      out = replaceCell(out, 'F2', sharedSlaveCell('F2', 12));
      out = replaceCell(out, 'G2', sharedSlaveCell('G2', 18));
      return out;
    });

    const result = await importXlsx(bytes);
    expect(result.discards).toEqual([]);
    expect(result.sheets[0]?.formulas).toEqual([
      { coordinate: { row: 2, col: 4 }, source: '=A$1*2+SUM($A$1:A$1)' },
      { coordinate: { row: 2, col: 5 }, source: '=B$1*2+SUM($A$1:B$1)' },
      { coordinate: { row: 2, col: 6 }, source: '=C$1*2+SUM($A$1:C$1)' },
      { coordinate: { row: 2, col: 7 }, source: '=D$1*2+SUM($A$1:D$1)' },
    ]);
  });

  it('主格的 ref 过宽也不当展开范围：只展开真正带 sharedFormula 的从属格', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Ref');
    sheet.addRow([1, 2, 2]);
    sheet.addRow([2, 4, 4]);
    sheet.addRow([3, 6, 6]);
    sheet.addRow([4, 8, 999]);
    const bytes = await patchSheet1(workbook, (xml) => {
      let out = replaceCell(xml, 'C1', sharedMasterCell('C1', 'C1:C5', 'A1*2', 2));
      out = replaceCell(out, 'C2', sharedSlaveCell('C2', 4));
      out = replaceCell(out, 'C3', sharedSlaveCell('C3', 6));
      // C4 是普通数字、但落在 ref 范围里：不能被编出一条公式。
      return out;
    });

    const result = await importXlsx(bytes);
    expect(result.discards).toEqual([]);
    expect(result.sheets[0]?.formulas).toEqual([
      { coordinate: { row: 1, col: 3 }, source: '=A1*2' },
      { coordinate: { row: 2, col: 3 }, source: '=A2*2' },
      { coordinate: { row: 3, col: 3 }, source: '=A3*2' },
    ]);
    expect(result.sheets[0]?.rows[3]).toEqual([
      { kind: 'number', literal: '4' },
      { kind: 'number', literal: '8' },
      { kind: 'number', literal: '999' },
    ]);
  });
});

describe('展开不了 / 数组公式：丢弃并报告，不写坏数据', () => {
  it('主格写法扫描器不认识（INDIRECT）：从属格公式整批丢弃并报共享公式', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Bad');
    sheet.addRow([1, 11, 2]);
    sheet.addRow([2, 22, 22]);
    sheet.addRow([3, 33, 33]);
    const bytes = await patchSheet1(workbook, (xml) => {
      let out = replaceCell(xml, 'C1', sharedMasterCell('C1', 'C1:C3', 'INDIRECT("A1")*2', 2));
      out = replaceCell(out, 'C2', sharedSlaveCell('C2', 22));
      out = replaceCell(out, 'C3', sharedSlaveCell('C3', 33));
      return out;
    });

    const result = await importXlsx(bytes);
    const sheetOut = result.sheets[0];
    expect(sheetOut?.formulas).toEqual([
      { coordinate: { row: 1, col: 3 }, source: '=INDIRECT("A1")*2' },
    ]);
    expect(result.discards).toEqual([
      {
        sheet: 'Bad',
        feature: '共享公式',
        location: 'Bad!C2',
        detail: '共 2 处，首个在 Bad!C2',
        count: 2,
      },
    ]);
    // 缓存值照常留下，不写 =undefined，也不编公式
    expect(sheetOut?.rows.map((row) => row[1])).toEqual([
      { kind: 'number', literal: '11' },
      { kind: 'number', literal: '22' },
      { kind: 'number', literal: '33' },
    ]);
    expect(sheetOut?.formulas.some((formula) => formula.source.includes('undefined'))).toBe(false);
  });

  it('从属格拿不到主格：报共享公式，不写 =undefined', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Orphan');
    sheet.getCell('A1').value = 1;
    sheet.getCell('C2').value = 42;
    const bytes = await patchSheet1(workbook, (xml) =>
      replaceCell(xml, 'C2', '<c r="C2"><f t="shared" si="7"/><v>42</v></c>'),
    );

    const result = await importXlsx(bytes);
    expect(result.sheets[0]?.formulas).toEqual([]);
    expect(result.sheets[0]?.rows[1]?.[2]).toEqual({ kind: 'number', literal: '42' });
    expect(result.discards).toEqual([
      {
        sheet: 'Orphan',
        feature: '共享公式',
        location: 'Orphan!C2',
        detail: '共 1 处，首个在 Orphan!C2',
        count: 1,
      },
    ]);
  });

  it('数组公式：丢弃报告点名，formula.tsv 不留坏条目，普通公式不受影响', async () => {
    const result = await importXlsx(await arrayFormulaXlsx());
    const sheet = result.sheets[0];

    expect(sheet?.formulas).toEqual([{ coordinate: { row: 1, col: 3 }, source: '=SUM(A1:A4)' }]);
    expect(result.discards).toEqual([
      {
        sheet: 'Array',
        feature: '数组公式',
        location: 'Array!B1',
        detail: '共 1 处，首个在 Array!B1',
        count: 1,
      },
    ]);
    expect(sheet?.rows).toEqual([
      [
        { kind: 'number', literal: '1' },
        { kind: 'number', literal: '2' },
        { kind: 'number', literal: '10' },
      ],
      [
        { kind: 'number', literal: '2' },
        { kind: 'number', literal: '4' },
        { kind: 'text', value: '' },
      ],
      [
        { kind: 'number', literal: '3' },
        { kind: 'number', literal: '6' },
        { kind: 'text', value: '' },
      ],
      [
        { kind: 'number', literal: '4' },
        { kind: 'number', literal: '8' },
        { kind: 'text', value: '' },
      ],
    ]);
  });
});

describe('往返：xlsx → workbook → xlsx', () => {
  it('展开后的公式与值逐格相等，不丢也不变', async () => {
    const first = await importXlsx(await sharedFormulaXlsx());
    const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-shared-roundtrip-'));
    try {
      const storage = createFileSystemStorage();
      const dir = path.join(root, 'book');
      await writeWorkbook(storage, dir, {
        sheets: first.sheets.map((sheet) => ({
          name: sheet.name,
          rows: sheet.rows,
          formulas: sheet.formulas,
        })),
      });
      const opened = await openWorkbook(storage, dir);
      const exported = await exportXlsx(exportInputFromOpened(opened));
      const second = await importXlsx(exported);

      expect(second.discards).toEqual([]);
      expect(second.sheets.map((sheet) => sheet.name)).toEqual(
        first.sheets.map((sheet) => sheet.name),
      );
      for (const [index, sheet] of first.sheets.entries()) {
        expect(second.sheets[index]?.rows).toEqual(sheet.rows);
        expect(second.sheets[index]?.formulas).toEqual(sheet.formulas);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
