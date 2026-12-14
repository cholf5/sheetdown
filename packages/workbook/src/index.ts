/**
 * @sheetdown/workbook — 打开 workbook 的最小切片：发现 sheet、读 index.sd / data.tsv / meta.toml。
 *
 * 只读不写。Document 引擎（事务、SavePlan、冲突调和）还没开始。
 */

export { checkWorkbook } from './check-workbook.js';
export { createFileSystemStorage } from './filesystem.js';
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
