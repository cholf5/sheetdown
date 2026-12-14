/**
 * 导入前的容量守卫。
 *
 * 拒就是不导：截断后的表看起来正常，错在哪没人查得到，所以宁可整份拒绝。
 * 逻辑做成纯函数，方便用极端数字直接测，不必真造 200MB 的文件。
 */
import { MAX_COLUMNS, MAX_ROWS, XlsxImportError } from '@sheetdown/model';

/** 50 MB：真实配置表远到不了这个量级。 */
export const MAX_FILE_BYTES = 50 * 1024 * 1024;
/** 解压后总量 200 MB：防 zip bomb（只看 central directory 里的声明大小，不解压）。 */
export const MAX_UNCOMPRESSED_BYTES = 200 * 1024 * 1024;
export const MAX_SHEETS = 200;
/** 总单元格数 500 万：超了不是慢，是内存会炸。 */
export const MAX_TOTAL_CELLS = 5_000_000;

export interface ImportShape {
  readonly fileBytes: number;
  /** zip 里声明的解压后总大小；拿不到就给 0 */
  readonly uncompressedBytes: number;
  /** 每个 sheet 的声明行列数（1 起算的最大行列） */
  readonly sheets: readonly { readonly rows: number; readonly cols: number }[];
}

export function checkImportLimits(shape: ImportShape): void {
  if (shape.fileBytes > MAX_FILE_BYTES) {
    throw new XlsxImportError(
      'file-too-large',
      `文件 ${Math.round(shape.fileBytes / 1024 / 1024)} MB 超过上限 ${MAX_FILE_BYTES / 1024 / 1024} MB。`,
    );
  }

  if (shape.uncompressedBytes > MAX_UNCOMPRESSED_BYTES) {
    throw new XlsxImportError(
      'uncompressed-too-large',
      `解压后约 ${Math.round(shape.uncompressedBytes / 1024 / 1024)} MB，超过上限 ${
        MAX_UNCOMPRESSED_BYTES / 1024 / 1024
      } MB（可能是 zip bomb）。`,
    );
  }

  if (shape.sheets.length > MAX_SHEETS) {
    throw new XlsxImportError(
      'too-many-sheets',
      `sheet 数 ${shape.sheets.length} 超过上限 ${MAX_SHEETS}。`,
    );
  }

  for (const sheet of shape.sheets) {
    if (sheet.rows > MAX_ROWS || sheet.cols > MAX_COLUMNS) {
      throw new XlsxImportError(
        'sheet-too-large',
        `有 sheet 声明 ${sheet.rows} 行 × ${sheet.cols} 列，超过 Excel 上限 ${MAX_ROWS} 行 × ${MAX_COLUMNS} 列。`,
      );
    }
  }

  const cells = shape.sheets.reduce((sum, sheet) => sum + sheet.rows * sheet.cols, 0);
  if (cells > MAX_TOTAL_CELLS) {
    throw new XlsxImportError(
      'too-many-cells',
      `总单元格数约 ${cells}，超过上限 ${MAX_TOTAL_CELLS}。`,
    );
  }
}

/**
 * 累加 zip 条目声明的解压后大小。
 *
 * 只读元数据、不解压。**读不到就跳过**：条目没有 `_data` 或其中没有 `uncompressedSize`（jszip 内部字段），
 * 就当这条不计入——文件大小与单元格上限这两道仍然会拦。
 */
export function sumDeclaredSizes(entries: Iterable<unknown>): number {
  let total = 0;
  for (const raw of entries) {
    // jszip 的内部字段：形状不做类型承诺，运行时校验
    const entry = raw as { readonly _data?: { readonly uncompressedSize?: unknown } } | null;
    const size = entry?._data?.uncompressedSize;
    if (typeof size === 'number' && Number.isFinite(size) && size > 0) total += size;
  }
  return total;
}
