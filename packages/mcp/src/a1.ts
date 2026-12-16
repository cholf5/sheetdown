/**
 * A1 解析器已下沉到 `@sheetdown/model`（渲染层与 MCP 共用同一份，不写第二套）。
 * 这里保留原路径导出，MCP 内部与既有测试的 import 不用改。
 */
export {
  type A1Problem,
  type A1ProblemCode,
  type A1Result,
  type CellCoord,
  type CellRef,
  type ColAnchorRef,
  type ColRangeRef,
  formatCell,
  formatRect,
  parseCellRef,
  parseColAnchor,
  parseColRangeRef,
  parseRectRef,
  parseRowAnchor,
  parseRowRangeRef,
  type RectRef,
  type RowAnchorRef,
  type RowRangeRef,
} from '@sheetdown/model';
