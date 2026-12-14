/**
 * @sheetdown/conformance — 语言无关的黄金用例与 runner。
 *
 * 用例格式见 `spec/conformance.md`；`cases/` 是唯一数据源，runner 可替换。
 */

export {
  type CaseExpect,
  CaseFormatError,
  type ConformanceCase,
  type ConformanceCommand,
  type ExpectedIssue,
  type LoadedCase,
  loadCases,
  parseCase,
} from './case.js';
export { compareIssues, compareTrees, diffValues, readTree } from './compare.js';
export { formatResults, formatSummary } from './report.js';
export { type CaseResult, runAll, runCase } from './runner.js';
