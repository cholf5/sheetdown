/**
 * @sheetdown/workbook — workbook 层的读写切片：打开、校验、从 xlsx 新建、规范化（`sd fmt`）。
 *
 * Document 引擎（事务、SavePlan、冲突调和）还没开始。
 */

export { checkWorkbook } from './check-workbook.js';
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
