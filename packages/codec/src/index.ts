/**
 * @sheetdown/codec — 受管文本文件的解析与序列化。
 *
 * 纯函数、无 I/O：不 import Node 内置模块，可以跑在 Node、浏览器与 Worker 里。
 * 类型的定义不在这里（见 `@sheetdown/model`），本包只放函数。
 *
 * 目前实现 `data.tsv`、`meta.toml`、`index.sd`、`style.css`、`formula.tsv`。
 */

export { canonicalizeTsv, isCanonicalTsv } from './canonical.js';
export { declToString, parseDecl } from './decl.js';
export { decodeCell, decodeCellText, encodeCell, escapeText, isQuotedCell } from './escape.js';
export {
  canonicalizeFormula,
  checkFormulas,
  parseFormulaCoordinate,
  parseFormulaTsv,
  serializeFormulaTsv,
} from './formula.js';
export {
  type FormulaColEdit,
  type FormulaColumnSpan,
  type FormulaFillOffset,
  type FormulaFillRewriteResult,
  type FormulaReference,
  type FormulaReferenceScan,
  type FormulaRewriteResult,
  type FormulaRowEdit,
  type FormulaRowSpan,
  type FormulaScanProblem,
  rewriteFormulaForColEdit,
  rewriteFormulaForFill,
  rewriteFormulaForRowEdit,
  scanFormulaReferences,
} from './formula-refs.js';
export { canonicalizeIndex, loadIndex, saveIndex } from './index-sd.js';
export { loadMeta, saveMeta, saveMetaTable } from './meta.js';
export { parseTsv } from './parse.js';
export {
  type RowEdit,
  type RowInterval,
  type RowSortMapping,
  remapRowInterval,
  remapRowIntervalOnDelete,
  remapRowIntervalOnInsert,
  remapSelectorForColEdit,
  remapSelectorForRowEdit,
  remapSelectorsForRowSort,
  type SelectorRemapResult,
  type SelectorSortResult,
  serializeSelector,
} from './row-remap.js';
export { colIndex, colName, parseSelector, selectorKind } from './selector.js';
export { serializeRow, serializeTsv } from './serialize.js';
export { parseStyleCss, serializeStyleCss } from './style.js';
export { checkStyle } from './style-check.js';
export { resolveSheetStyle } from './style-resolve.js';
