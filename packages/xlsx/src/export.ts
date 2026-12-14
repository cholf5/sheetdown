/**
 * xlsx 导出：把内存里的 sheet 写回 .xlsx。
 *
 * 只写值 + 公式缓存值 + 冻结 + 列宽行高。字体、颜色、填充、边框、合并、条件格式、图片、图表
 * 一律不写（导入侧也没保留它们）。
 *
 * 值的方向是"照 data.tsv 的写法写回"：
 * - 数字格 → 数字
 * - 文本格 → 文本；看起来像数字的文本额外把 numFmt 设成 `@`，否则往返一圈会变成数字
 * - 公式格 → `{ formula, result }` 两个都写：只写公式会让 Excel 打开前显示空/0
 * - `#DIV/0!` 这类错误值当**文本**写，不当公式错误类型写（我们没有公式引擎，写了 Excel 会重算）
 */
import type { Cell, ExportInput, ExportSheetInput, FormulaCell } from '@sheetdown/model';
import { colName, isNumberLiteral, XlsxExportError } from '@sheetdown/model';
import ExcelJS from 'exceljs';
import { columnWidthFromPixels, rowHeightFromPixels } from './units.js';

/** Excel 表名的硬规则：≤ 31 字符，不能含这些字符，不能以单引号开头/结尾。 */
const ILLEGAL_NAME_CHARS = /[[\]:*?/\\]/;

function sheetNameProblem(name: string): string | null {
  if (name.length === 0) return 'sheet 名为空';
  if (name.length > 31) return 'sheet 名超过 31 字符';
  if (ILLEGAL_NAME_CHARS.test(name)) return 'sheet 名含 []:*?/\\ 之一';
  if (name.startsWith("'") || name.endsWith("'")) return 'sheet 名不能以单引号开头或结尾';
  return null;
}

function numberValue(literal: string, where: string): number {
  const value = Number(literal);
  if (!Number.isFinite(value)) {
    throw new XlsxExportError(
      'invalid-value',
      `${where} 的数字 ${literal} 超出双精度范围，无法写入 xlsx。`,
    );
  }
  return value;
}

function resultOf(cell: Cell | undefined): number | string | undefined {
  if (cell === undefined) return undefined;
  if (cell.kind === 'number') {
    const value = Number(cell.literal);
    return Number.isFinite(value) ? value : undefined;
  }
  return cell.value === '' ? undefined : cell.value;
}

function writeValue(sheet: ExcelJS.Worksheet, row: number, col: number, cell: Cell): void {
  const target = sheet.getCell(row, col);
  if (cell.kind === 'number') {
    target.value = numberValue(cell.literal, `${colName(col)}${row}`);
    return;
  }
  target.value = cell.value;
  // 看起来像数字的文本必须显式标成文本格式，否则往返一圈就成了数字
  if (isNumberLiteral(cell.value)) target.numFmt = '@';
}

function writeFormulas(
  sheet: ExcelJS.Worksheet,
  input: ExportSheetInput,
  formulas: readonly FormulaCell[],
): void {
  for (const formula of formulas) {
    const { row, col } = formula.coordinate;
    const source = formula.source.startsWith('=') ? formula.source.slice(1) : formula.source;
    const cell = sheet.getCell(row, col);
    const result = resultOf(input.rows[row - 1]?.[col - 1]);
    cell.value = result === undefined ? { formula: source } : { formula: source, result };
  }
}

export async function exportXlsx(input: ExportInput): Promise<Uint8Array> {
  const workbook = new ExcelJS.Workbook();
  const used = new Set<string>();

  for (const sheetInput of input.sheets) {
    const problem = sheetNameProblem(sheetInput.name);
    if (problem !== null) {
      throw new XlsxExportError('invalid-sheet-name', `${sheetInput.name}：${problem}`);
    }
    const key = sheetInput.name.toLowerCase();
    if (used.has(key)) {
      throw new XlsxExportError(
        'duplicate-sheet-name',
        `sheet 名重复（不分大小写）：${sheetInput.name}`,
      );
    }
    used.add(key);

    const sheet = workbook.addWorksheet(sheetInput.name);

    sheetInput.rows.forEach((row, rowIndex) => {
      row.forEach((cell, colIndex) => {
        writeValue(sheet, rowIndex + 1, colIndex + 1, cell);
      });
    });

    if (sheetInput.formulas !== undefined) writeFormulas(sheet, sheetInput, sheetInput.formulas);

    const freeze = sheetInput.freeze;
    if (freeze !== undefined && (freeze.rows > 0 || freeze.cols > 0)) {
      sheet.views = [
        {
          state: 'frozen',
          xSplit: freeze.cols,
          ySplit: freeze.rows,
          topLeftCell: `${colName(freeze.cols + 1)}${freeze.rows + 1}`,
        },
      ];
    }

    sheetInput.columnWidths?.forEach((pixels, index) => {
      if (pixels === null) return;
      sheet.getColumn(index + 1).width = columnWidthFromPixels(pixels);
    });

    sheetInput.rowHeights?.forEach((pixels, index) => {
      if (pixels === null) return;
      sheet.getRow(index + 1).height = rowHeightFromPixels(pixels);
    });
  }

  const buffer = await workbook.xlsx.writeBuffer();
  return new Uint8Array(buffer);
}
