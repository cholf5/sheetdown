/**
 * @sheetdown/mcp — `sd mcp`：把 workbook 以 MCP server（stdio）的形式交给 AI。
 *
 * 只做 CLI 侧（stdio）；所有写入经 Document 事务，默认只读（`--allow-write` 显式开启）。
 * 设计：docs/design/mcp.md；决策：docs/decisions.md ADR-016 / ADR-017。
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
} from './a1.js';
export {
  LATEST_PROTOCOL_VERSION,
  SERVER_NAME,
  SERVER_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
} from './protocol.js';
export { type McpSession, type OpenMcpSessionOptions, openMcpSession } from './session.js';
export type {
  JsonSchema,
  McpProblem,
  ToolAnnotations,
  ToolOutcome,
  ToolSpec,
} from './tools.js';
