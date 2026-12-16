/**
 * xlsx 导入：分页 + 单元格值 + 丢弃报告。
 *
 * 不写盘、不碰 fs（路径入口在 filesystem.ts）。样式、主题色不做；导出在 export.ts。
 *
 * 值映射（分界线是"值的类型会不会变"）：
 * - 数字 → 原值（百分比、科学计数法都取底层数值；numFmt 属样式，不导）
 * - 文本 → 文本（前导零保住）
 * - 布尔 → 文本 TRUE / FALSE，记一条丢弃
 * - 日期 → 按 UTC 格式化成本地无时区的文本，记一条丢弃
 * - 错误值 → 显示文本（如 #DIV/0!），记一条丢弃
 * - 富文本 / 超链接 → 显示文本
 * - 公式 → 公式原文（带 =）与缓存值都留下；值不做求值，也不猜
 * - 共享公式 → 从属格按「主格 → 从属格」偏移用 codec 的 rewriteFormulaForFill 重写相对引用；
 *   认不出的写法 / 拿不到主格时丢弃从属格公式并报 `共享公式`
 * - 数组公式 → 不展开，丢弃公式并报 `数组公式`（缓存值照常留下）
 *
 * exceljs 的类型不泄出包外：对外只有 model 里的类型。
 */
import { rewriteFormulaForFill } from '@sheetdown/codec';
import type {
  Cell,
  DiscardFeature,
  DiscardItem,
  FormulaCell,
  ImportedSheet,
  ImportResult,
  SheetData,
} from '@sheetdown/model';
import { colName, isNumberLiteral, numberCell, textCell } from '@sheetdown/model';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { checkImportLimits, MAX_FILE_BYTES, sumDeclaredSizes } from './limits.js';

/** 报告里的固定顺序，保证同内容出同序。 */
const FEATURE_ORDER: readonly DiscardFeature[] = [
  '合并单元格',
  '条件格式',
  '数据验证',
  '批注',
  '图片',
  '图表',
  '隐藏 sheet',
  '样式',
  '布尔值',
  '错误值',
  '超大数值',
  '共享公式',
  '数组公式',
];

/**
 * exceljs 4.x 的 .d.ts 没写全：conditionalFormattings / dataValidations 运行时有、
 * 类型里没有。只在这一个地方做结构转换，别让 cast 散出去。
 */
interface WorksheetInternals {
  readonly model: { merges?: string[] };
  readonly conditionalFormattings?: readonly { ref?: string }[];
  readonly dataValidations?: { model?: Record<string, unknown> };
}

interface Tally {
  count: number;
  first: string;
}

type SheetTally = Map<DiscardFeature, Tally>;

function tallyCase(tally: SheetTally, feature: DiscardFeature, location: string): void {
  const existing = tally.get(feature);
  if (existing === undefined) tally.set(feature, { count: 1, first: location });
  else existing.count += 1;
}

/** 日期：按 UTC 拆，不依赖本机时区与 locale。 */
function formatDate(value: Date): string {
  const iso = value.toISOString();
  const date = iso.slice(0, 10);
  const time = iso.slice(11, 19);
  const millis = iso.slice(20, 23);
  if (time === '00:00:00' && millis === '000') return date;
  return millis === '000' ? `${date} ${time}` : `${date} ${time}.${millis}`;
}

/**
 * 数值字面量就是 `String(n)`。超 2^53 的整数在 xlsx 里本来就是 double，精度丢在 Excel 侧。
 *
 * String() 对 |x| ≥ 1e21 或 < 1e-7 会给指数形式，不匹配 v2 数字语法 → 只能落成文本，
 * 这是**类型降级**，必须报，不能悄悄变。
 */
function numberCellOrText(value: number, tally: SheetTally, where: string): Cell {
  const literal = String(value);
  if (isNumberLiteral(literal)) return numberCell(literal);
  tallyCase(tally, '超大数值', where);
  return textCell(literal);
}

function address(sheet: string, row: number, col: number): string {
  return `${sheet}!${colName(col)}${row}`;
}

/** exceljs 4.x 的公式 value 形状：主格带 formula/ref/shareType，从属格带 sharedFormula。 */
interface FormulaValueShape {
  readonly formula?: unknown;
  readonly sharedFormula?: unknown;
  readonly shareType?: unknown;
  readonly result?: unknown;
}

interface SharedMaster {
  readonly formula: string;
  readonly row: number;
  readonly col: number;
}

type SharedMasters = ReadonlyMap<string, SharedMaster>;

/** 主格地址键（与 exceljs 交出的 sharedFormula 地址同一口径，统一大写去 $）。 */
function normalizeAddress(value: string): string {
  return value.replaceAll('$', '').trim().toUpperCase();
}

/** 按实际存在的主格建索引；不依赖主格的 `ref` 范围（ref 可能过宽或过期）。 */
function collectSharedMasters(
  worksheet: ExcelJS.Worksheet,
  rowCount: number,
  colCount: number,
): SharedMasters {
  const masters = new Map<string, SharedMaster>();
  for (let row = 1; row <= rowCount; row += 1) {
    for (let col = 1; col <= colCount; col += 1) {
      const cell = worksheet.findCell(row, col);
      if (cell === undefined || cell.type !== ExcelJS.ValueType.Formula) continue;
      const value = cell.value as unknown;
      if (value === null || typeof value !== 'object') continue;
      const shape = value as FormulaValueShape;
      if (shape.shareType !== 'shared' || typeof shape.formula !== 'string') continue;
      masters.set(normalizeAddress(`${colName(col)}${row}`), {
        formula: shape.formula,
        row,
        col,
      });
    }
  }
  return masters;
}

/** 公式格缓存值的降级：不求值，只按值类型转成 Cell 并记必要的丢弃。 */
function formulaResultCell(result: unknown, tally: SheetTally, where: string): Cell {
  if (result === undefined || result === null) return textCell('');
  if (result instanceof Date) return textCell(formatDate(result));
  if (typeof result === 'number') return numberCellOrText(result, tally, where);
  if (typeof result === 'boolean') {
    tallyCase(tally, '布尔值', where);
    return textCell(result ? 'TRUE' : 'FALSE');
  }
  if (typeof result === 'object' && 'error' in result) {
    tallyCase(tally, '错误值', where);
    return textCell(String((result as { error: unknown }).error));
  }
  return textCell(String(result));
}

/** 把一个 exceljs 单元格降级成我们的 Cell，顺手记丢弃。 */
function toCell(
  cell: ExcelJS.Cell,
  sheet: string,
  row: number,
  col: number,
  tally: SheetTally,
  masters: SharedMasters,
  formulas: FormulaCell[],
): Cell {
  const where = address(sheet, row, col);
  const value = cell.value;

  if (value === null || value === undefined) return textCell('');

  switch (cell.type) {
    case ExcelJS.ValueType.Number:
      return numberCellOrText(cell.value as number, tally, where);
    case ExcelJS.ValueType.String:
      return textCell(value as string);
    case ExcelJS.ValueType.Date:
      // 日期降级成文本；这条归到“样式 / numFmt”那一条里报，不单独报（同一个格子不报两次）
      return textCell(formatDate(value as Date));
    case ExcelJS.ValueType.Boolean:
      tallyCase(tally, '布尔值', where);
      return textCell(value === true ? 'TRUE' : 'FALSE');
    case ExcelJS.ValueType.Error:
      tallyCase(tally, '错误值', where);
      return textCell(cell.text);
    case ExcelJS.ValueType.RichText:
      return textCell(cell.text);
    case ExcelJS.ValueType.Hyperlink:
      return textCell(String((value as { text?: unknown }).text ?? cell.text));
    case ExcelJS.ValueType.Formula: {
      const raw = value as unknown as FormulaValueShape;
      const result = raw.result;

      // 数组公式语义（整块数组求值）与按偏移重写不同：明确丢弃并报告，不当普通公式展开。
      if (raw.shareType === 'array') {
        tallyCase(tally, '数组公式', where);
        return formulaResultCell(result, tally, where);
      }

      // 普通公式与共享公式主格：原文保留。
      if (typeof raw.formula === 'string') {
        formulas.push({
          coordinate: { row, col },
          source: `=${raw.formula}`,
        });
        return formulaResultCell(result, tally, where);
      }

      // 共享公式从属格：按主格 → 从属格偏移重写相对引用（$ 与绝对端不动）。
      if (typeof raw.sharedFormula === 'string') {
        const master = masters.get(normalizeAddress(raw.sharedFormula));
        if (master !== undefined) {
          const rewritten = rewriteFormulaForFill(master.formula, {
            rowOffset: row - master.row,
            colOffset: col - master.col,
          });
          if (rewritten.ok) {
            formulas.push({
              coordinate: { row, col },
              source: `=${rewritten.source}`,
            });
            return formulaResultCell(result, tally, where);
          }
        }
        // 主格拿不到，或主格写法扫描器不认识 / 偏移越界：宁可不写公式，明确报丢弃。
        tallyCase(tally, '共享公式', where);
        return formulaResultCell(result, tally, where);
      }

      // ValueType.Formula 却既没有 formula 也没有 sharedFormula：exceljs 解析共享公式时
      // 主格缺失 / 顺序异常导致指针丢了。绝不能写成 `=undefined`。
      tallyCase(tally, '共享公式', where);
      return formulaResultCell(result, tally, where);
    }
    default:
      return textCell(cell.text ?? '');
  }
}

function imageLocation(sheet: string, range: unknown): string {
  if (typeof range === 'string') return `${sheet}!${range.split(':')[0]}`;
  if (range !== null && typeof range === 'object' && 'tl' in range) {
    const tl = (range as { tl: { row?: number; col?: number } }).tl;
    return address(sheet, (tl.row ?? 0) + 1, (tl.col ?? 0) + 1);
  }
  return sheet;
}

/** 默认字体名与字号（Excel 的 Calibri 11）；只是默认值不算用户设了样式。 */
const DEFAULT_FONT_NAME = 'Calibri';
const DEFAULT_FONT_SIZE = 11;

/**
 * 这条颜色是不是 Excel 的默认黑（主题色 1、没有显式 argb）。
 *
 * 只写了 numFmt 的单元格也会被解析库物化出一整份默认字体（`{ theme: 1, name: 'Calibri', size: 11 }`），
 * 把 `font.color !== undefined` 当“用户设了颜色”会把默认值误判成样式。
 */
function isDefaultFontColor(color: { argb?: string; theme?: number } | undefined): boolean {
  if (color === undefined) return true;
  return color.argb === undefined && color.theme === 1;
}

/** 单元格是否带样式（任一维度不是默认值）。 */
function isStyledCell(cell: ExcelJS.Cell): boolean {
  const font = cell.font;
  if (font !== undefined) {
    if (
      font.bold === true ||
      font.italic === true ||
      font.underline === true ||
      (font.strike ?? false) === true
    ) {
      return true;
    }
    if (!isDefaultFontColor(font.color)) return true;
    if (font.name !== undefined && font.name !== DEFAULT_FONT_NAME) return true;
    if (font.size !== undefined && font.size !== DEFAULT_FONT_SIZE) return true;
  }

  const fill = cell.fill as { type?: string; pattern?: string } | undefined;
  if (
    fill !== undefined &&
    fill.type !== undefined &&
    fill.type !== 'none' &&
    fill.pattern !== 'none'
  ) {
    return true;
  }

  const border = cell.border;
  if (
    border !== undefined &&
    (border.top !== undefined ||
      border.bottom !== undefined ||
      border.left !== undefined ||
      border.right !== undefined)
  ) {
    return true;
  }

  const alignment = cell.alignment;
  if (
    alignment !== undefined &&
    (alignment.horizontal !== undefined ||
      alignment.vertical !== undefined ||
      alignment.wrapText === true ||
      alignment.indent !== undefined ||
      alignment.textRotation !== undefined)
  ) {
    return true;
  }

  const numFmt = cell.numFmt;
  if (numFmt === undefined || numFmt === 'General') return false;
  // 导出侧给"看起来像数字的文本"写的 `@` 是为了钉住类型（否则往返一圈会变成数字），
  // 不是用户设的格式：文本格 + 恰为 `@` 不算带样式，否则自己写出去的会反过来叮自己。
  // 其余 numFmt（百分比、日期、货币）照旧算样式。
  if (numFmt === '@' && cell.type === ExcelJS.ValueType.String) return false;
  return true;
}

/** 工作表级的特性：合并、条件格式、数据验证、批注、图片、图表。 */
function tallySheetFeatures(
  worksheet: ExcelJS.Worksheet,
  name: string,
  tally: SheetTally,
  noteCount: number,
  notesFirst: string | null,
): void {
  const internals = worksheet as unknown as WorksheetInternals;
  const merges = internals.model.merges ?? [];
  if (merges.length > 0) {
    tally.set('合并单元格', { count: merges.length, first: `${name}!${merges[0]?.split(':')[0]}` });
  }

  const formats = internals.conditionalFormattings ?? [];
  if (formats.length > 0) {
    tally.set('条件格式', {
      count: formats.length,
      first: `${name}!${(formats[0]?.ref ?? '').split(' ')[0]}`,
    });
  }

  const validations = internals.dataValidations?.model ?? {};
  const validationCells = Object.keys(validations);
  if (validationCells.length > 0) {
    const first = validationCells[0] as string;
    tally.set('数据验证', { count: validationCells.length, first: `${name}!${first}` });
  }

  if (noteCount > 0) {
    tally.set('批注', { count: noteCount, first: notesFirst ?? name });
  }

  const images = worksheet.getImages();
  if (images.length > 0) {
    tally.set('图片', { count: images.length, first: imageLocation(name, images[0]?.range) });
  }

  // 图表：exceljs 不解析图表，拿不到也不谎报；见 spec/04。
}

function trimRows(rows: Cell[][]): SheetData {
  // 尾部空行（全空）不产生数据
  let last = rows.length;
  while (last > 0) {
    const row = rows[last - 1] as Cell[];
    if (row.some((cell) => cell.kind !== 'text' || cell.value !== '')) break;
    last -= 1;
  }
  const kept = rows.slice(0, last);

  // 尾部空列同理：宽度取所有行里最后一个非空格的列
  let width = 0;
  kept.forEach((row) => {
    row.forEach((cell, index) => {
      const empty = cell.kind === 'text' && cell.value === '';
      if (!empty) width = Math.max(width, index + 1);
    });
  });

  return kept.map((row) => row.slice(0, width));
}

/** 只读 central directory 里声明的解压后大小，不真正解压。读不到就当 0（交给 exceljs 报错）。 */
async function declaredZipSize(data: Uint8Array): Promise<number> {
  try {
    const zip = await JSZip.loadAsync(data);
    return sumDeclaredSizes(Object.values(zip.files));
  } catch {
    return 0;
  }
}

/**
 * xlsx 里显式的冻结窗格。
 *
 * 只有 `state: 'frozen'` 且至少一个方向大于 0 才算"明确带了冻结"；
 * 0/0 的 frozen 视图与没有视图等价，返回 `undefined`（新建导入不写它，更新时沿用目标）。
 */
function freezeOf(
  worksheet: ExcelJS.Worksheet,
): { readonly rows: number; readonly cols: number } | undefined {
  const view = worksheet.views?.[0];
  if (view === undefined || view.state !== 'frozen') return undefined;
  const rows = view.ySplit ?? 0;
  const cols = view.xSplit ?? 0;
  if (!Number.isInteger(rows) || !Number.isInteger(cols)) return undefined;
  if (rows <= 0 && cols <= 0) return undefined;
  return { rows, cols };
}

export async function importXlsx(data: Uint8Array): Promise<ImportResult> {
  if (data.byteLength > MAX_FILE_BYTES) {
    checkImportLimits({ fileBytes: data.byteLength, uncompressedBytes: 0, sheets: [] });
  }
  const uncompressedBytes = await declaredZipSize(data);

  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(Buffer.from(data) as unknown as ExcelJS.Buffer);

  // 先按声明形状拒，再动手解析：拒就是整份不导，不静默截断
  checkImportLimits({
    fileBytes: data.byteLength,
    uncompressedBytes,
    sheets: workbook.worksheets.map((worksheet) => ({
      rows: worksheet.rowCount,
      cols: worksheet.columnCount,
    })),
  });

  const sheets: ImportedSheet[] = [];
  const discards: DiscardItem[] = [];

  for (const worksheet of workbook.worksheets) {
    const name = worksheet.name;
    const tally: SheetTally = new Map();

    if (worksheet.state !== undefined && worksheet.state !== 'visible') {
      discards.push({
        sheet: name,
        feature: '隐藏 sheet',
        location: name,
        detail: `共 1 处，首个在 ${name}`,
        count: 1,
      });
      continue;
    }

    const rowCount = worksheet.rowCount;
    const colCount = worksheet.columnCount;
    const masters = collectSharedMasters(worksheet, rowCount, colCount);
    const grid: Cell[][] = [];
    const formulas: FormulaCell[] = [];
    let noteCount = 0;
    let notesFirst: string | null = null;
    let styleCount = 0;
    let styleFirst: string | null = null;

    for (let row = 1; row <= rowCount; row += 1) {
      const excelRow = worksheet.getRow(row);
      const cells: Cell[] = [];
      for (let col = 1; col <= colCount; col += 1) {
        const cell = excelRow.getCell(col);
        if (cell.note !== undefined) {
          noteCount += 1;
          if (notesFirst === null) notesFirst = address(name, row, col);
        }
        if (isStyledCell(cell)) {
          styleCount += 1;
          if (styleFirst === null) styleFirst = address(name, row, col);
        }
        cells.push(toCell(cell, name, row, col, tally, masters, formulas));
      }
      grid.push(cells);
    }

    tallySheetFeatures(worksheet, name, tally, noteCount, notesFirst);

    // 显式列宽 / 行高也算“带了样式”
    for (const column of worksheet.columns ?? []) {
      if (column.width === undefined) continue;
      styleCount += 1;
      if (styleFirst === null) {
        const letter = colName(Number(column.number ?? 1));
        styleFirst = `${name}!${letter}1`;
      }
    }
    for (let row = 1; row <= rowCount; row += 1) {
      if (worksheet.getRow(row).height === undefined) continue;
      styleCount += 1;
      if (styleFirst === null) styleFirst = `${name}!A${row}`;
    }

    if (styleCount > 0) {
      tally.set('样式', { count: styleCount, first: styleFirst ?? name });
    }

    for (const feature of FEATURE_ORDER) {
      const item = tally.get(feature);
      if (item === undefined) continue;
      discards.push({
        sheet: name,
        feature,
        location: item.first,
        detail: `共 ${item.count} 处，首个在 ${item.first}`,
        count: item.count,
      });
    }

    const rows = trimRows(grid);
    const height = rows.length;
    const width = rows[0]?.length ?? 0;
    const freeze = freezeOf(worksheet);
    sheets.push({
      name,
      rows,
      // 裁掉的行列里也可能有公式，按最终矩形过滤，坐标不变
      formulas: formulas.filter(
        (formula) => formula.coordinate.row <= height && formula.coordinate.col <= width,
      ),
      ...(freeze === undefined ? {} : { freeze }),
    });
  }

  return { sheets, discards };
}
