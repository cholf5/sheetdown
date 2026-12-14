/**
 * @sheetdown/xlsx — xlsx 导入。
 *
 * 这一轮只有：分页 + 单元格值 + 丢弃报告。没有样式、没有主题色、没有导出。
 * exceljs 的类型不出这个包：`importXlsx` 对外只收 `Uint8Array`、只给 model 的类型。
 */

export { importXlsxFile } from './filesystem.js';
export { importXlsx } from './import.js';
