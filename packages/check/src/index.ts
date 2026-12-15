/**
 * @sheetdown/check — 诊断原语。
 *
 * 只依赖 `codec` 与 `model`：不认识 workbook 结构、不读文件。
 * 上层（`@sheetdown/workbook`）负责把文件读出来，再调这里的纯函数。
 */

export { buildReport } from './build-report.js';
export {
  canonicalizeManagedFile,
  checkCanonical,
  type ManagedFileKind,
  managedFileKind,
} from './canonical.js';
export {
  checkFormulaReferences,
  type FormulaReferenceIssue,
  type FormulaReferenceIssueCode,
  type FormulaReferenceSheet,
} from './formula-references.js';
export {
  checkHeaderConsistency,
  checkSchemaData,
  checkSchemaSheetData,
  checkSchemaSource,
  checkUnknownSchemaSheets,
  type ParsedSchema,
  parseSchema,
  SCHEMA_FILE,
  type SchemaColumnRule,
  type SchemaColumnType,
  type SchemaDocument,
  type SchemaSheetData,
  type SchemaSheetRules,
} from './schema.js';
export { managedFileSemanticsEqual } from './semantics.js';
export {
  checkSnapshotData,
  composeSnapshotIssues,
  createSnapshotCheckCache,
  formulaReferenceWorkbookIssues,
  mergeSnapshotIssues,
  SNAPSHOT_CHECK_CODES,
  type SnapshotCheckCache,
  type SnapshotCheckChange,
  type SnapshotCheckSheet,
  type SnapshotCheckStats,
  toCheckIssue,
  updateSnapshotCheck,
} from './snapshot.js';
