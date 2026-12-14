/**
 * @sheetdown/workbook — workbook 层的读写切片：打开、校验、从 xlsx 新建、规范化（`sd fmt`）、
 * 以及 Document 引擎（单元格 / 样式 / formula / meta 事务，四个受管文件的 SavePlan）。
 *
 * 还没实现：sheet 结构事务（`trash`）、冲突调和、watch、草稿。
 */

export { checkWorkbook } from './check-workbook.js';
export { DocumentOpenError, DocumentSelfCheckError, openDocument } from './document.js';
export { createFileSystemStorage } from './filesystem.js';
export {
  applyFormat,
  type FormatBlocked,
  type FormatBlockReason,
  type FormatChange,
  type FormatPlan,
  planFormat,
} from './format.js';
export { openWorkbook } from './open.js';
export { type CellRange, selectorForCells } from './selector-for.js';
export {
  compareCodeUnits,
  compareSheetRefs,
  DATA_FILE,
  INDEX_FILE,
  isSheetCandidate,
  listSheetDirs,
  META_FILE,
  type SheetRef,
} from './sheets.js';
export {
  baseName,
  joinPath,
  parentPath,
  type Storage,
  type StorageEntry,
} from './storage.js';
export { sheetNameProblem, WriteWorkbookError, writeWorkbook } from './write.js';
