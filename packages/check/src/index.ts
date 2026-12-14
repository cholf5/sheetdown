/**
 * @sheetdown/check — 把一个 workbook 校验成 `sd check --json` 的形状。
 *
 * 这里不做读取（`@sheetdown/workbook` 负责），也不输出（CLI 负责）。
 */

export { checkWorkbook } from './check-workbook.js';
