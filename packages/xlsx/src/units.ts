/**
 * 像素 ↔ Excel 单位。换算只在这里定义一处，导出与将来的导入共用。
 *
 * 列宽：Excel 的 `width` 单位约等于默认字体下的字符数。Calibri 11 时 1 字符 ≈ 7px，
 * 另有 5px 的单元格内边距：
 *
 *   px = width × 7 + 5        width = (px − 5) ÷ 7
 *
 * 行高：Excel 用磅（point），屏幕 96 DPI，1pt = 96/72 px：
 *
 *   px = pt × 4 ÷ 3           pt = px × 3 ÷ 4
 *
 * 两组互为逆运算（浮点上是精确往返）。
 */
export const PIXELS_PER_WIDTH_UNIT = 7;
export const COLUMN_PADDING_PX = 5;

export function columnWidthFromPixels(pixels: number): number {
  return (pixels - COLUMN_PADDING_PX) / PIXELS_PER_WIDTH_UNIT;
}

export function pixelsFromColumnWidth(width: number): number {
  return width * PIXELS_PER_WIDTH_UNIT + COLUMN_PADDING_PX;
}

export function rowHeightFromPixels(pixels: number): number {
  return (pixels * 3) / 4;
}

export function pixelsFromRowHeight(points: number): number {
  return (points * 4) / 3;
}
