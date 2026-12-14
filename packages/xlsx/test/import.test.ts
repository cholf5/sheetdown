import type { DiscardItem, ImportedSheet, ImportResult } from '@sheetdown/model';
import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { importXlsx } from '../src/index.js';

async function build(fill: (workbook: ExcelJS.Workbook) => void): Promise<Uint8Array> {
  const workbook = new ExcelJS.Workbook();
  fill(workbook);
  return new Uint8Array(await workbook.xlsx.writeBuffer());
}

const sheetNamed = (result: ImportResult, name: string): ImportedSheet => {
  const sheet = result.sheets.find((candidate) => candidate.name === name);
  if (sheet === undefined) throw new Error(`没有 sheet ${name}`);
  return sheet;
};

const discardOf = (result: ImportResult, feature: string): DiscardItem | undefined =>
  result.discards.find((item) => item.feature === feature);

describe('分页与值', () => {
  it('正常表：表头不当特殊行，数字与文本分开，短行补空格子', async () => {
    const bytes = await build((workbook) => {
      const sheet = workbook.addWorksheet('Heroes');
      sheet.addRow(['id', 'name']);
      sheet.addRow([1, '哥布林']);
      sheet.addRow([2]);
    });

    const result = await importXlsx(bytes);
    expect(result.discards).toEqual([]);
    expect(result.sheets).toHaveLength(1);
    expect(sheetNamed(result, 'Heroes').rows).toEqual([
      [
        { kind: 'text', value: 'id' },
        { kind: 'text', value: 'name' },
      ],
      [
        { kind: 'number', literal: '1' },
        { kind: 'text', value: '哥布林' },
      ],
      [
        { kind: 'number', literal: '2' },
        { kind: 'text', value: '' },
      ],
    ]);
  });

  it('前导零文本保住；百分比与科学计数法都取底层数值（numFmt 归样式那一条）', async () => {
    const bytes = await build((workbook) => {
      const sheet = workbook.addWorksheet('S');
      sheet.getCell('A1').value = '007';
      sheet.getCell('A1').numFmt = '@';
      sheet.getCell('B1').value = 0.5;
      sheet.getCell('B1').numFmt = '0%';
      sheet.getCell('C1').value = 123000;
      sheet.getCell('C1').numFmt = '0.00E+00';
    });

    const result = await importXlsx(bytes);
    expect(result.discards.map((item) => item.feature)).toEqual(['样式']);
    expect(sheetNamed(result, 'S').rows[0]).toEqual([
      { kind: 'text', value: '007' },
      { kind: 'number', literal: '0.5' },
      { kind: 'number', literal: '123000' },
    ]);
  });

  it('中间的空格子保留（不能丢，丢了列就错位）', async () => {
    const bytes = await build((workbook) => {
      const sheet = workbook.addWorksheet('S');
      sheet.getCell('A1').value = 'a';
      sheet.getCell('C1').value = 'c';
    });

    expect(sheetNamed(await importXlsx(bytes), 'S').rows[0]).toEqual([
      { kind: 'text', value: 'a' },
      { kind: 'text', value: '' },
      { kind: 'text', value: 'c' },
    ]);
  });

  it('尾部空行、尾部空列不产生单元格', async () => {
    const bytes = await build((workbook) => {
      const sheet = workbook.addWorksheet('S');
      sheet.addRow(['a', 'b']);
      sheet.getCell('D9').value = 'x';
      sheet.getCell('D9').value = null;
    });

    const sheet = sheetNamed(await importXlsx(bytes), 'S');
    expect(sheet.rows).toEqual([
      [
        { kind: 'text', value: 'a' },
        { kind: 'text', value: 'b' },
      ],
    ]);
  });
});

describe('值类型降级都要报', () => {
  it('日期 → 文本（按 UTC，不靠 locale）；同格不重复报，归到样式那一条', async () => {
    const bytes = await build((workbook) => {
      const sheet = workbook.addWorksheet('S');
      sheet.getCell('A1').value = new Date(Date.UTC(2026, 0, 2));
      sheet.getCell('A2').value = new Date(Date.UTC(2026, 0, 3, 4, 5, 6));
    });

    const result = await importXlsx(bytes);
    expect(sheetNamed(result, 'S').rows).toEqual([
      [{ kind: 'text', value: '2026-01-02' }],
      [{ kind: 'text', value: '2026-01-03 04:05:06' }],
    ]);
    expect(result.discards.map((item) => item.feature)).toEqual(['样式']);
    expect(discardOf(result, '样式')).toMatchObject({
      sheet: 'S',
      location: 'S!A1',
      count: 2,
    });
  });

  it('布尔 → 文本 TRUE / FALSE', async () => {
    const bytes = await build((workbook) => {
      const sheet = workbook.addWorksheet('S');
      sheet.getCell('A1').value = true;
      sheet.getCell('B1').value = false;
    });

    const result = await importXlsx(bytes);
    expect(sheetNamed(result, 'S').rows[0]).toEqual([
      { kind: 'text', value: 'TRUE' },
      { kind: 'text', value: 'FALSE' },
    ]);
    expect(discardOf(result, '布尔值')?.count).toBe(2);
  });

  it('错误值 → 显示文本', async () => {
    const bytes = await build((workbook) => {
      const sheet = workbook.addWorksheet('S');
      sheet.getCell('A1').value = { error: '#DIV/0!' };
    });

    const result = await importXlsx(bytes);
    expect(sheetNamed(result, 'S').rows[0]).toEqual([{ kind: 'text', value: '#DIV/0!' }]);
    expect(discardOf(result, '错误值')?.count).toBe(1);
  });

  it('公式格留下原文与缓存值，不进丢弃报告', async () => {
    const bytes = await build((workbook) => {
      const sheet = workbook.addWorksheet('S');
      sheet.getCell('A1').value = 3;
      sheet.getCell('B1').value = { formula: 'A1*2', result: 6 };
    });

    const result = await importXlsx(bytes);
    expect(sheetNamed(result, 'S').rows[0]).toEqual([
      { kind: 'number', literal: '3' },
      { kind: 'number', literal: '6' },
    ]);
    expect(sheetNamed(result, 'S').formulas).toEqual([
      { coordinate: { row: 1, col: 2 }, source: '=A1*2' },
    ]);
    expect(result.discards.some((item) => item.feature === ('公式' as never))).toBe(false);
  });

  it('富文本与超链接取显示文本', async () => {
    const bytes = await build((workbook) => {
      const sheet = workbook.addWorksheet('S');
      sheet.getCell('A1').value = { richText: [{ text: '加' }, { text: '粗' }] };
      sheet.getCell('B1').value = { text: '官网', hyperlink: 'https://example.com' };
    });

    const result = await importXlsx(bytes);
    expect(sheetNamed(result, 'S').rows[0]).toEqual([
      { kind: 'text', value: '加粗' },
      { kind: 'text', value: '官网' },
    ]);
  });
});

describe('样式：带样式才报一条', () => {
  it('没样式的 sheet 一条不报', async () => {
    const bytes = await build((workbook) => {
      const sheet = workbook.addWorksheet('Plain');
      sheet.addRow(['a', 1]);
    });
    expect((await importXlsx(bytes)).discards).toEqual([]);
  });

  it('字体/填充/边框/对齐/列宽行高都会触发，聚合成一条', async () => {
    const bytes = await build((workbook) => {
      const sheet = workbook.addWorksheet('Styled');
      sheet.addRow(['bold', 'filled', 'bordered']);
      sheet.getCell('A1').font = { bold: true };
      sheet.getCell('B1').fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: 'FFFF0000' },
      };
      sheet.getCell('C1').border = { top: { style: 'thin' } };
      sheet.getColumn(2).width = 30;
      sheet.getRow(1).height = 40;
    });

    const item = discardOf(await importXlsx(bytes), '样式');
    expect(item).toMatchObject({ sheet: 'Styled', location: 'Styled!A1' });
    expect(item?.count).toBe(5);
  });
});

describe('子集外的特性：每 sheet × 每特性一条', () => {
  it('合并单元格', async () => {
    const bytes = await build((workbook) => {
      const sheet = workbook.addWorksheet('S');
      sheet.addRow(['a', 'b']);
      sheet.mergeCells('A2:B2');
      sheet.getCell('A2').value = 'merged';
    });

    const result = await importXlsx(bytes);
    expect(discardOf(result, '合并单元格')).toMatchObject({
      sheet: 'S',
      location: 'S!A2',
      count: 1,
    });
  });

  it('条件格式与数据验证', async () => {
    const bytes = await build((workbook) => {
      const sheet = workbook.addWorksheet('S');
      sheet.addRow(['a']);
      // exceljs 4.x 的 .d.ts 对这两块写得不全：条件格式的规则类型、worksheet.dataValidations。
      sheet.addConditionalFormatting({
        ref: 'A1:A5',
        rules: [
          {
            type: 'expression',
            formulae: ['A1>0'],
            style: { fill: { type: 'pattern', pattern: 'solid', bgColor: { argb: 'FFFF0000' } } },
          },
        ],
      } as never);
      const withValidations = sheet as unknown as {
        dataValidations: { add(range: string, validation: unknown): void };
      };
      withValidations.dataValidations.add('B1:B2', {
        type: 'list',
        allowBlank: true,
        formulae: ['"a,b"'],
      });
    });

    const result = await importXlsx(bytes);
    expect(discardOf(result, '条件格式')?.count).toBe(1);
    expect(discardOf(result, '数据验证')).toMatchObject({ count: 2, location: 'S!B1' });
  });

  it('批注', async () => {
    const bytes = await build((workbook) => {
      const sheet = workbook.addWorksheet('S');
      sheet.getCell('A1').value = 'x';
      sheet.getCell('A1').note = '第一条';
      sheet.getCell('B2').value = 'y';
      sheet.getCell('B2').note = '第二条';
    });

    const result = await importXlsx(bytes);
    expect(discardOf(result, '批注')).toMatchObject({
      location: 'S!A1',
      detail: '共 2 处，首个在 S!A1',
      count: 2,
    });
  });

  it('隐藏 sheet 不导入，但报一条', async () => {
    const bytes = await build((workbook) => {
      const visible = workbook.addWorksheet('Show');
      visible.addRow(['x']);
      const hidden = workbook.addWorksheet('Secret');
      hidden.addRow(['y']);
      hidden.state = 'hidden';
    });

    const result = await importXlsx(bytes);
    expect(result.sheets.map((sheet) => sheet.name)).toEqual(['Show']);
    expect(discardOf(result, '隐藏 sheet')).toMatchObject({
      sheet: 'Secret',
      location: 'Secret',
      count: 1,
    });
  });
});

describe('大一点的表', () => {
  it('2000 × 30 能跑完且保持行数', async () => {
    const bytes = await build((workbook) => {
      const sheet = workbook.addWorksheet('Big');
      for (let row = 1; row <= 2000; row += 1) {
        const values: (number | string)[] = [];
        for (let col = 1; col <= 30; col += 1) values.push(col === 1 ? row : `v${row}-${col}`);
        sheet.addRow(values);
      }
    });

    const started = Date.now();
    const result = await importXlsx(bytes);
    const elapsed = Date.now() - started;

    const sheet = sheetNamed(result, 'Big');
    expect(sheet.rows).toHaveLength(2000);
    expect(sheet.rows[0]).toHaveLength(30);
    expect(result.discards).toEqual([]);
    // 软上限：只是别慢到没法用
    expect(elapsed).toBeLessThan(10_000);
  });
});
