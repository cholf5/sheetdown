import { MAX_COLUMNS, MAX_ROWS, XlsxImportError } from '@sheetdown/model';
import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { importXlsx } from '../src/index.js';
import {
  checkImportLimits,
  MAX_FILE_BYTES,
  MAX_SHEETS,
  MAX_TOTAL_CELLS,
  MAX_UNCOMPRESSED_BYTES,
  sumDeclaredSizes,
} from '../src/limits.js';

const shape = (overrides: Partial<Parameters<typeof checkImportLimits>[0]>) => ({
  fileBytes: 1024,
  uncompressedBytes: 1024,
  sheets: [{ rows: 10, cols: 10 }],
  ...overrides,
});

const reasonOf = (fn: () => void): string | null => {
  try {
    fn();
    return null;
  } catch (error) {
    if (error instanceof XlsxImportError) return error.reason;
    throw error;
  }
};

describe('容量守卫', () => {
  it('正常形状放行', () => {
    expect(reasonOf(() => checkImportLimits(shape({})))).toBeNull();
  });

  it('文件过大', () => {
    expect(reasonOf(() => checkImportLimits(shape({ fileBytes: MAX_FILE_BYTES + 1 })))).toBe(
      'file-too-large',
    );
  });

  it('解压后总量过大（防 zip bomb）', () => {
    expect(
      reasonOf(() => checkImportLimits(shape({ uncompressedBytes: MAX_UNCOMPRESSED_BYTES + 1 }))),
    ).toBe('uncompressed-too-large');
  });

  it('sheet 数过多', () => {
    const sheets = Array.from({ length: MAX_SHEETS + 1 }, () => ({ rows: 1, cols: 1 }));
    expect(reasonOf(() => checkImportLimits(shape({ sheets })))).toBe('too-many-sheets');
  });

  it('单 sheet 声明超过 Excel 上限：直接拒，不截断', () => {
    expect(
      reasonOf(() => checkImportLimits(shape({ sheets: [{ rows: MAX_ROWS + 1, cols: 1 }] }))),
    ).toBe('sheet-too-large');
    expect(
      reasonOf(() => checkImportLimits(shape({ sheets: [{ rows: 1, cols: MAX_COLUMNS + 1 }] }))),
    ).toBe('sheet-too-large');
  });

  it('总单元格数软上限', () => {
    const rows = Math.ceil(MAX_TOTAL_CELLS / MAX_COLUMNS) + 10;
    expect(
      reasonOf(() =>
        checkImportLimits(
          shape({
            sheets: [
              { rows, cols: MAX_COLUMNS },
              { rows, cols: 5 },
            ],
          }),
        ),
      ),
    ).toBe('too-many-cells');
  });
});

describe('极端浮点：类型降级要报', () => {
  it('1e21 会落成文本，并报“超大数值”', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('S');
    sheet.getCell('A1').value = 1e21;
    sheet.getCell('B1').value = 1;
    const bytes = new Uint8Array(await workbook.xlsx.writeBuffer());

    const result = await importXlsx(bytes);
    expect(result.sheets[0]?.rows[0]).toEqual([
      { kind: 'text', value: '1e+21' },
      { kind: 'number', literal: '1' },
    ]);
    expect(result.discards).toContainEqual({
      sheet: 'S',
      feature: '超大数值',
      location: 'S!A1',
      detail: '共 1 处，首个在 S!A1',
      count: 1,
    });
  });
});

describe('解压后大小的读取：读不到就跳过', () => {
  it('没有 _data、没有 uncompressedSize、值非数字 → 不计入且不抛', () => {
    expect(sumDeclaredSizes([{}])).toBe(0);
    expect(sumDeclaredSizes([{ _data: {} }])).toBe(0);
    expect(
      sumDeclaredSizes([
        { _data: { uncompressedSize: Number.NaN } },
        { _data: { uncompressedSize: -5 } },
        { _data: { uncompressedSize: '100' } },
      ]),
    ).toBe(0);
  });

  it('能读到的照常累加', () => {
    expect(
      sumDeclaredSizes([
        { _data: { uncompressedSize: 100 } },
        { _data: { uncompressedSize: 250 } },
        { _data: {} },
      ]),
    ).toBe(350);
  });
});
