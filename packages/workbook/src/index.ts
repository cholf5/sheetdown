/**
 * @sheetdown/workbook — workbook 层的读写切片：打开、校验、从 xlsx 新建、规范化（`sd fmt`）、
 * 以及 Document 引擎（单元格 / 样式 / formula / meta 事务、sheet 的新建 / 改名 / 删除、SavePlan、
 * 外部改动检测与三方调和）。
 *
 * 还没实现：watch、草稿。
 */

export { type CellRange, selectorForCells } from '@sheetdown/model';
export { checkWorkbook } from './check-workbook.js';
export {
  DocumentInvariantError,
  DocumentOpenError,
  DocumentSelfCheckError,
  openDocument,
} from './document.js';
export {
  type ExportableSheet,
  exportInputFromOpened,
  exportInputFromSnapshot,
  exportSheetInputOf,
} from './export-input.js';
export {
  compareUnits,
  diffSnapshots,
  unitChanges,
  unitKey,
  type Verdict,
} from './external-diff.js';
export { buildExternalDiffModel, type ExternalDiffInput } from './external-diff-view.js';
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
export { ReconcileChoiceError, reconcile } from './reconcile.js';
export {
  compareCodeUnits,
  compareSheetRefs,
  DATA_FILE,
  INDEX_FILE,
  isSheetCandidate,
  listSheetDirs,
  MANAGED_FILES,
  META_FILE,
  type SheetRef,
  STYLE_FILE,
} from './sheets.js';
export {
  baseName,
  joinPath,
  parentPath,
  type Storage,
  type StorageEntry,
} from './storage.js';
export {
  applyWorkbookUpdate,
  planWorkbookUpdate,
  type UpdateWorkbookOptions,
  type UpdateWorkbookResult,
  WorkbookUpdateError,
  type WorkbookUpdateFailure,
  type WorkbookUpdatePlan,
} from './update.js';
export { sheetNameProblem, WriteWorkbookError, writeWorkbook } from './write.js';
