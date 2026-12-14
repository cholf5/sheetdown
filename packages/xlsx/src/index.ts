/**
 * @sheetdown/xlsx — xlsx 导入。
 *
 * 导入：分页 + 单元格值 + 丢弃报告。导出：值 + 公式缓存值 + 冻结 + 列宽行高。
 * 样式（字体/颜色/填充/边框）、合并、条件格式、图片、图表：两边都不做。
 * exceljs 的类型不出这个包：`importXlsx` 对外只收 `Uint8Array`、只给 model 的类型。
 */

export { exportXlsx } from './export.js';
export { importXlsxFile } from './filesystem.js';
export { importXlsx } from './import.js';
export {
  COLUMN_PADDING_PX,
  columnWidthFromPixels,
  PIXELS_PER_WIDTH_UNIT,
  pixelsFromColumnWidth,
  pixelsFromRowHeight,
  rowHeightFromPixels,
} from './units.js';
