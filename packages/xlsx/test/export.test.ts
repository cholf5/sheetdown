import type { Cell, ExportInput } from '@sheetdown/model';
import { XlsxExportError } from '@sheetdown/model';
import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { exportXlsx, importXlsx } from '../src/index.js';
import {
  columnWidthFromPixels,
  pixelsFromColumnWidth,
  pixelsFromRowHeight,
  rowHeightFromPixels,
} from '../src/units.js';

const text = (value: string): Cell => ({ kind: 'text', value });
const num = (literal: string): Cell => ({ kind: 'number', literal });

async function readBack(bytes: Uint8Array): Promise<ExcelJS.Workbook> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(bytes as unknown as ExcelJS.Buffer);
  return workbook;
}

describe('exportXlsx：值的写法', () => {
  it('数字写数字，文本写文本；看起来像数字的文本标成文本格式', async () => {
    const bytes = await exportXlsx({
      sheets: [
        {
          name: 'A',
          rows: [[num('42'), text('123'), text('007'), text('铁剑')]],
        },
      ],
    });
    const workbook = await readBack(bytes);
    const sheet = workbook.getWorksheet('A');
    expect(sheet?.getCell(1, 1).value).toBe(42);
    expect(sheet?.getCell(1, 2).type).toBe(ExcelJS.ValueType.String);
    expect(sheet?.getCell(1, 2).numFmt).toBe('@');
    expect(sheet?.getCell(1, 3).value).toBe('007');
    expect(sheet?.getCell(1, 4).numFmt).toBeUndefined();
  });

  it('公式格写公式 + 结果两个都写', async () => {
    const bytes = await exportXlsx({
      sheets: [
        {
          name: '公式',
          rows: [[num('1'), num('2'), num('3')]],
          formulas: [{ coordinate: { row: 1, col: 3 }, source: '=A1+B1' }],
        },
      ],
    });
    const worksheet = (await readBack(bytes)).getWorksheet('公式');
    const cell = worksheet?.getCell(1, 3);
    expect(cell?.formula).toBe('A1+B1');
    expect(cell?.result).toBe(3);
    expect(cell?.value).toEqual({ formula: 'A1+B1', result: 3 });
  });

  it('错误值当文本写，不写成公式错误类型', async () => {
    const bytes = await exportXlsx({ sheets: [{ name: 'E', rows: [[text('#DIV/0!')]] }] });
    const cell = (await readBack(bytes)).getWorksheet('E')?.getCell(1, 1);
    expect(cell?.type).toBe(ExcelJS.ValueType.String);
    expect(cell?.value).toBe('#DIV/0!');
  });
});

describe('exportXlsx：冻结与列宽行高', () => {
  it('冻结前 1 行 1 列', async () => {
    const bytes = await exportXlsx({
      sheets: [{ name: 'F', rows: [[text('a')]], freeze: { rows: 1, cols: 1 } }],
    });
    const view = (await readBack(bytes)).getWorksheet('F')?.views?.[0] as
      | { state?: string; xSplit?: number; ySplit?: number }
      | undefined;
    expect(view?.state).toBe('frozen');
    expect(view?.xSplit).toBe(1);
    expect(view?.ySplit).toBe(1);
  });

  it('列宽行高按同一套换算写进去，且能反算回来', async () => {
    const bytes = await exportXlsx({
      sheets: [
        {
          name: 'W',
          rows: [[text('a'), text('b')]],
          columnWidths: [120, null],
          rowHeights: [40, null],
        },
      ],
    });
    const worksheet = (await readBack(bytes)).getWorksheet('W');
    const width = worksheet?.getColumn(1).width ?? 0;
    const height = worksheet?.getRow(1).height ?? 0;
    expect(width).toBeCloseTo(columnWidthFromPixels(120), 10);
    expect(height).toBeCloseTo(rowHeightFromPixels(40), 10);
    // 反算回到像素，误差在 1e-9 内
    expect(pixelsFromColumnWidth(width)).toBeCloseTo(120, 9);
    expect(pixelsFromRowHeight(height)).toBeCloseTo(40, 9);
    // null 表示不写
    expect(worksheet?.getColumn(2).width).toBeUndefined();
  });
});

describe('exportXlsx：单位换算自洽', () => {
  it('像素 → Excel → 像素 是精确往返', () => {
    for (const pixels of [0, 1, 5, 12, 40, 64, 120, 333]) {
      expect(pixelsFromColumnWidth(columnWidthFromPixels(pixels))).toBeCloseTo(pixels, 10);
      expect(pixelsFromRowHeight(rowHeightFromPixels(pixels))).toBeCloseTo(pixels, 10);
    }
  });
});

describe('exportXlsx：sheet 名直接当表名，非法就报错', () => {
  it.each(['a'.repeat(32), 'a/b', '靠*', '', "'x"])('名字 %s 被拒', async (name) => {
    await expect(
      exportXlsx({ sheets: [{ name: name as string, rows: [[text('x')]] }] }),
    ).rejects.toBeInstanceOf(XlsxExportError);
  });

  it('重名（不分大小写）被拒', async () => {
    await expect(
      exportXlsx({
        sheets: [
          { name: 'Sheet1', rows: [[text('a')]] },
          { name: 'SHEET1', rows: [[text('b')]] },
        ],
      }),
    ).rejects.toMatchObject({ reason: 'duplicate-sheet-name' });
  });
});

/**
 * 往返：造 xlsx → 导入 → 导出 → 再导入，逐格相等。
 *
 * 数字格会经过一次双精度表示，所以字面量按 String(double) 规范化（'1.50' → '1.5'）；
 * 文本格（包括 "123"、"007" 和 "1.50"）原样保留。
 */
describe('往返：xlsx → 目录 → xlsx 逐格相等', () => {
  async function fixture(): Promise<Uint8Array> {
    const workbook = new ExcelJS.Workbook();
    const heroes = workbook.addWorksheet('Heroes');
    heroes.addRow(['id', 'name', 'hp', 'score']);
    heroes.addRow([1, '哥布林', 50, '1.50']);
    heroes.addRow([2, '史莱姆', 30, '007']);
    heroes.addRow(['001', '铁剑', 12, 0.5]);
    const notes = workbook.addWorksheet('说明');
    notes.addRow(['这个表只有表头']);
    const empty = workbook.addWorksheet('空表');
    empty.getCell('A1').value = '';
    return new Uint8Array(await workbook.xlsx.writeBuffer());
  }

  async function roundtrip(): Promise<{
    first: Awaited<ReturnType<typeof importXlsx>>;
    second: Awaited<ReturnType<typeof importXlsx>>;
  }> {
    const first = await importXlsx(await fixture());
    const exported = await exportXlsx({
      sheets: first.sheets.map((sheet) => ({
        name: sheet.name,
        rows: sheet.rows,
        formulas: sheet.formulas,
      })),
    });
    const second = await importXlsx(exported);
    return { first, second };
  }

  it('表名、行列、每格值与类型都相等', async () => {
    const { first, second } = await roundtrip();
    expect(second.sheets.map((sheet) => sheet.name)).toEqual(
      first.sheets.map((sheet) => sheet.name),
    );
    for (const [index, sheet] of first.sheets.entries()) {
      const other = second.sheets[index];
      expect(other?.rows).toEqual(sheet.rows);
    }
  });

  it('"123"、"007"、"1.50" 这类文本过一圈还是文本', async () => {
    const { second } = await roundtrip();
    const heroes = second.sheets.find((sheet) => sheet.name === 'Heroes');
    expect(heroes?.rows[3]?.[1]).toEqual({ kind: 'text', value: '铁剑' });
    expect(heroes?.rows[2]?.[3]).toEqual({ kind: 'text', value: '007' });
    expect(heroes?.rows[1]?.[3]).toEqual({ kind: 'text', value: '1.50' });
  });

  it('数字仍然是数字', async () => {
    const { second } = await roundtrip();
    const heroes = second.sheets.find((sheet) => sheet.name === 'Heroes');
    expect(heroes?.rows[1]?.[2]).toEqual({ kind: 'number', literal: '50' });
    expect(heroes?.rows[3]?.[3]).toEqual({ kind: 'number', literal: '0.5' });
  });

  it('公式的条数与坐标不丢', async () => {
    const source = new ExcelJS.Workbook();
    const sheet = source.addWorksheet('F');
    sheet.addRow([1, 2]);
    sheet.getCell('C1').value = { formula: 'A1+B1', result: 3 };
    const first = await importXlsx(new Uint8Array(await source.xlsx.writeBuffer()));
    const exported = await exportXlsx({
      sheets: first.sheets.map((s) => ({ name: s.name, rows: s.rows, formulas: s.formulas })),
    });
    const second = await importXlsx(exported);
    expect(second.sheets[0]?.formulas).toEqual(first.sheets[0]?.formulas);
    expect(second.sheets[0]?.formulas.length).toBe(1);
    expect(second.sheets[0]?.rows[0]?.[2]).toEqual({ kind: 'number', literal: '3' });
  });

  it('中文表名与只有表头的表都不报错', async () => {
    const { second } = await roundtrip();
    expect(second.sheets.map((sheet) => sheet.name)).toContain('说明');
    const notes = second.sheets.find((sheet) => sheet.name === '说明');
    expect(notes?.rows).toEqual([[{ kind: 'text', value: '这个表只有表头' }]]);
  });
});

describe('exportXlsx：值写不进去时明确报错', () => {
  it('超出双精度范围的数字字面量被拒', async () => {
    const input: ExportInput = { sheets: [{ name: 'A', rows: [[num('9'.repeat(400))]] }] };
    await expect(exportXlsx(input)).rejects.toMatchObject({ reason: 'invalid-value' });
  });
});
