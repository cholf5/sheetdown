/**
 * MCP 工具集（第一版）：13 个写 / 审阅 / 保存工具 + 4 个只读工具。
 *
 * 铁律（docs/design/mcp.md）：
 * 1. 所有写入只经 `Document.apply` 的一笔事务，保存只经 `Document.save()`（含 check 闸门与冲突检测）。
 * 2. 写工具仅在 `--allow-write` 时暴露；只读模式下调用写工具直接被拒（`mcp/read-only`）。
 * 3. 对外参数与返回值坐标一律 A1（`packages/mcp/src/a1.ts`），内部再转 0 起算。
 * 4. 事务被 Document 拒绝时原样返回 `problems`，不吞成一句话。
 */
import { parseSchema, SCHEMA_FILE, type SchemaDocument } from '@sheetdown/check';
import type { Cell, Document, DocumentOp, ReviewModel, SheetSnapshot } from '@sheetdown/model';
import {
  cellValue,
  colName,
  EMPTY_CELL,
  MAX_COLUMNS,
  MAX_ROWS,
  numberCell,
  textCell,
} from '@sheetdown/model';
import { checkWorkbook, joinPath, type Storage } from '@sheetdown/workbook';
import {
  type A1Result,
  formatCell,
  formatRect,
  parseCellRef,
  parseColAnchor,
  parseColRangeRef,
  parseRectRef,
  parseRowAnchor,
  parseRowRangeRef,
} from './a1.js';

export type ToolGroup = 'read' | 'write';

export interface JsonSchema {
  readonly type: 'object';
  readonly properties: Record<string, unknown>;
  readonly required?: readonly string[];
  readonly additionalProperties: false;
}

export interface ToolAnnotations {
  readonly readOnlyHint: boolean;
  readonly destructiveHint?: boolean;
  readonly openWorldHint: false;
}

export interface ToolSpec {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonSchema;
  readonly annotations: ToolAnnotations;
}

export interface McpProblem {
  readonly code: string;
  readonly message: string;
  readonly sheet?: string;
  readonly a1?: string;
  readonly range?: string;
}

export interface ToolOutcome {
  readonly isError: boolean;
  readonly payload: Record<string, unknown>;
}

export interface ToolContext {
  readonly document: Document;
  readonly storage: Storage;
  readonly dir: string;
}

interface ToolDefinition extends ToolSpec {
  readonly group: ToolGroup;
  readonly run: (
    context: ToolContext,
    args: Record<string, unknown>,
  ) => ToolOutcome | Promise<ToolOutcome>;
}

class ToolReject extends Error {
  readonly problem: McpProblem;

  constructor(problem: McpProblem) {
    super(problem.message);
    this.name = 'ToolReject';
    this.problem = problem;
  }
}

function fail(problem: McpProblem): never {
  throw new ToolReject(problem);
}

function badArgument(
  message: string,
  extra: { sheet?: string; a1?: string; range?: string } = {},
): never {
  return fail({ code: 'mcp/bad-argument', message, ...extra });
}

const A1_CONVENTION =
  '坐标约定：参数与返回值一律用 A1 写法——单元格 "B2"、范围 "B2:D10"、跨表 "items!B2"（表名带空格或 ! 时用单引号，如 \'My Sheet\'!B2，引号内 \'\' 表示一个 \'）；内部再转 0 起算。';

function describe(text: string): string {
  return `${text}\n${A1_CONVENTION}`;
}

const SHEET_PROP = {
  type: 'string',
  description:
    'sheet 目录名（如 items）。若 range / cell / at 已带跨表前缀（如 items!B2），sheet 可省略；两者都给时必须一致。',
} as const;

function schema(properties: Record<string, unknown>, required?: readonly string[]): JsonSchema {
  return {
    type: 'object',
    properties,
    ...(required === undefined ? {} : { required }),
    additionalProperties: false,
  };
}

const READ_ANNOTATIONS: ToolAnnotations = { readOnlyHint: true, openWorldHint: false };
const WRITE_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  openWorldHint: false,
};
const NON_DESTRUCTIVE_WRITE: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  openWorldHint: false,
};

/* ------------------------------------------------------------------ 参数与 A1 工具 */

function argsObject(raw: unknown): Record<string, unknown> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    badArgument('arguments 必须是对象（键值对）。');
  }
  return raw as Record<string, unknown>;
}

function requireString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== 'string') {
    badArgument(`缺少字符串参数 ${key}。`);
  }
  return value;
}

function sheetArg(args: Record<string, unknown>): string {
  const value = args.sheet;
  if (typeof value !== 'string' || value.length === 0) {
    badArgument('缺少 sheet（sheet 目录名，如 items）。');
  }
  return value;
}

function resolveSheet(sheetParameter: unknown, prefix: string | null): string {
  if (sheetParameter !== undefined && typeof sheetParameter !== 'string') {
    badArgument('sheet 必须是字符串。');
  }
  if (prefix !== null) {
    if (
      typeof sheetParameter === 'string' &&
      sheetParameter.length > 0 &&
      sheetParameter !== prefix
    ) {
      badArgument(
        `sheet 参数「${sheetParameter}」与坐标里的跨表前缀「${prefix}」不一致；只留一个或改成一致。`,
        { sheet: prefix },
      );
    }
    return prefix;
  }
  if (typeof sheetParameter !== 'string' || sheetParameter.length === 0) {
    badArgument('缺少 sheet：请传 sheet 参数，或在坐标里写跨表前缀（如 items!B2）。');
  }
  return sheetParameter;
}

function a1OrThrow<T>(result: A1Result<T>): T {
  if (!result.ok) fail(result.problem);
  return result.value;
}

function requireSheetSnapshot(context: ToolContext, sheetName: string): SheetSnapshot {
  const sheet = context.document.snapshot().sheets.get(sheetName);
  if (sheet === undefined) {
    const names = [...context.document.snapshot().sheets.keys()].sort().join('、') || '（无）';
    fail({
      code: 'mcp/sheet-not-found',
      message: `没有名为 ${sheetName} 的 sheet。现有 sheet：${names}。`,
      sheet: sheetName,
    });
  }
  return sheet;
}

/* ------------------------------------------------------------------ 通用结果 */

function rejected(problems: readonly unknown[]): ToolOutcome {
  return { isError: true, payload: { ok: false, problems } };
}

function errorOutcome(problem: McpProblem): ToolOutcome {
  return rejected([problem]);
}

function applyOp(context: ToolContext, op: DocumentOp, info: Record<string, unknown>): ToolOutcome {
  const result = context.document.apply({ ops: [op] });
  if (!result.ok) {
    // Document 拒单的 problems 原样返回（code / message / sheet / row / col 都不动）。
    return rejected(result.problems);
  }
  return {
    isError: false,
    payload: {
      ok: true,
      revision: result.revision,
      dirty: context.document.dirty,
      warnings: result.warnings,
      ...info,
    },
  };
}

function issueWithA1<T extends object>(issue: T): T & { a1?: string } {
  const record = issue as Record<string, unknown>;
  const row = record.row;
  const col = record.col ?? record.column;
  const copy: Record<string, unknown> = { ...record };
  if (
    typeof row === 'number' &&
    typeof col === 'number' &&
    Number.isInteger(row) &&
    Number.isInteger(col) &&
    row >= 1 &&
    row <= MAX_ROWS &&
    col >= 1 &&
    col <= MAX_COLUMNS
  ) {
    const cell = `${colName(col)}${row}`;
    copy.a1 =
      typeof record.sheet === 'string' && record.sheet.length > 0
        ? `${record.sheet}!${cell}`
        : cell;
  }
  return copy as T & { a1?: string };
}

function summarizeIssues(issues: readonly unknown[]): { errors: number; warnings: number } {
  let errors = 0;
  let warnings = 0;
  for (const issue of issues) {
    const level = (issue as { level?: unknown }).level;
    if (level === 'error') errors += 1;
    else if (level === 'warn') warnings += 1;
  }
  return { errors, warnings };
}

/* ------------------------------------------------------------------ 只读工具 */

function listSheets(context: ToolContext): ToolOutcome {
  const snapshot = context.document.snapshot();
  const sheets = [...snapshot.sheets.values()]
    .sort((a, b) => (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0))
    .map((sheet) => {
      const rows = sheet.extent.rows;
      const cols = sheet.extent.cols;
      const end = rows > 0 && cols > 0 ? formatCell(rows, cols) : '';
      const range = end === '' ? null : end === 'A1' ? 'A1' : `A1:${end}`;
      return {
        dir: sheet.dir,
        name: sheet.meta?.name ?? sheet.dir,
        rows,
        cols,
        range,
        hasMeta: sheet.metaRaw !== null,
      };
    });
  return {
    isError: false,
    payload: {
      ok: true,
      revision: context.document.revision,
      dirty: context.document.dirty,
      sheets,
    },
  };
}

function readRange(context: ToolContext, args: Record<string, unknown>): ToolOutcome {
  const rect = a1OrThrow(parseRectRef(requireString(args, 'range')));
  const sheetName = resolveSheet(args.sheet, rect.sheet);
  const sheet = requireSheetSnapshot(context, sheetName);
  const rangeText = formatRect(rect.from, rect.to);
  const { rows, cols } = sheet.extent;
  if (rect.from.row > rows || rect.to.row > rows || rect.from.col > cols || rect.to.col > cols) {
    const extent =
      rows > 0 && cols > 0
        ? `${rows} 行 × ${cols} 列（A1:${formatCell(rows, cols)}）`
        : `${rows} 行 × ${cols} 列`;
    fail({
      code: 'mcp/out-of-range',
      message: `范围 ${rangeText} 超出 sheet ${sheetName} 的当前数据范围：${extent}。`,
      sheet: sheetName,
      range: rangeText,
    });
  }

  const formulas = new Map<string, string>();
  for (const formula of sheet.formulas) {
    formulas.set(`${formula.coordinate.row}:${formula.coordinate.col}`, formula.source);
  }

  const cells: Record<string, unknown>[][] = [];
  for (let row = rect.from.row; row <= rect.to.row; row += 1) {
    const line: Record<string, unknown>[] = [];
    for (let col = rect.from.col; col <= rect.to.col; col += 1) {
      const cell = sheet.data[row - 1]?.[col - 1] ?? EMPTY_CELL;
      const item: Record<string, unknown> = {
        coord: formatCell(row, col),
        type: cell.kind,
        value: cellValue(cell),
      };
      const formula = formulas.get(`${row}:${col}`);
      if (formula !== undefined) {
        item.formula = formula;
        item.valueIsCached = true;
      }
      line.push(item);
    }
    cells.push(line);
  }

  return {
    isError: false,
    payload: {
      ok: true,
      sheet: sheetName,
      range: rangeText,
      rows: rect.to.row - rect.from.row + 1,
      cols: rect.to.col - rect.from.col + 1,
      cells,
      note: 'value 取自 data.tsv（真相源）。带 formula 的格同时返回公式原文，value 是 data.tsv 里的缓存值（valueIsCached: true）；Sheetdown 不在读取时验算公式。',
    },
  };
}

function serializeSchema(schemaDocument: SchemaDocument): Record<string, unknown> {
  const sheets: Record<string, unknown> = {};
  for (const [sheetName, rules] of schemaDocument.sheets) {
    const columns: Record<string, unknown> = {};
    for (const [columnName, rule] of rules.columns) {
      columns[columnName] = {
        type: rule.type,
        required: rule.required,
        ...(rule.values === undefined ? {} : { values: [...rule.values] }),
        ...(rule.min === undefined ? {} : { min: rule.min }),
        ...(rule.max === undefined ? {} : { max: rule.max }),
      };
    }
    sheets[sheetName] = { columns };
  }
  return { sheets };
}

async function getSchema(context: ToolContext): Promise<ToolOutcome> {
  const source = await context.storage.readText(joinPath(context.dir, SCHEMA_FILE));
  if (source === null) {
    return {
      isError: false,
      payload: {
        ok: true,
        present: false,
        file: SCHEMA_FILE,
        message: '这个 workbook 没有 schema.toml（没有可用的外部 schema）。',
      },
    };
  }
  const parsed = parseSchema(source);
  return {
    isError: false,
    payload: {
      ok: true,
      present: true,
      file: SCHEMA_FILE,
      valid: parsed.schema !== null,
      source,
      schema: parsed.schema === null ? null : serializeSchema(parsed.schema),
      issues: parsed.issues.map((issue) => issueWithA1(issue)),
      note: 'schema.toml 是只读外部文件，不属于受管文件；有 error 级事务问题时由 save/check 返回。',
    },
  };
}

async function checkWorkbookTool(context: ToolContext): Promise<ToolOutcome> {
  let issues: readonly unknown[];
  let source: 'pending' | 'disk';
  let blocked: boolean;
  if (context.document.dirty) {
    // 有未保存改动时检查"拟保存的字节"（保存前闸门看到的同一份诊断），不写盘。
    const plan = await context.document.buildSavePlan();
    issues = plan.issues;
    source = 'pending';
    blocked = plan.blocked;
  } else {
    const report = await checkWorkbook(context.storage, context.dir);
    issues = report.issues;
    source = 'disk';
    blocked = report.summary.errors > 0;
  }
  return {
    isError: false,
    payload: {
      ok: true,
      source,
      blocked,
      summary: summarizeIssues(issues),
      issues: issues.map((issue) => issueWithA1(issue as object)),
      note: '诊断沿用 sd check 的 code / level / file / sheet / row / col（row、col 1 起算）；a1 是换算后的 A1 定位（跨表时带 sheet! 前缀）。有未保存改动时 source = "pending"，检查的是保存前闸门将看到的字节。',
    },
  };
}

/* ------------------------------------------------------------------ 写工具 */

const CELL_INPUT_SCHEMA = {
  oneOf: [
    { type: 'string', description: '文本值（"123" 也是文本）' },
    { type: 'number', description: '数字（按 JSON 数字的字符串形式作为数字字面量）' },
    { type: 'null', description: '空文本单元格' },
    {
      type: 'object',
      properties: {
        type: { enum: ['text', 'number'] },
        value: { type: 'string' },
      },
      required: ['type', 'value'],
      additionalProperties: false,
      description: '显式单元格：number 用字符串保留原始字面量（如 "1.50" / "001"）',
    },
  ],
} as const;

function toCell(raw: unknown, where: string): Cell {
  if (typeof raw === 'string') return textCell(raw);
  if (typeof raw === 'number') return numberCell(String(raw));
  if (raw === null) return textCell('');
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    const type = record.type;
    const value = record.value;
    if ((type === 'text' || type === 'number') && typeof value === 'string') {
      return type === 'text' ? textCell(value) : numberCell(value);
    }
  }
  return badArgument(
    `${where}：单元格只能是 string、number、null 或 {"type":"text"|"number","value":"..."}。`,
  );
}

function valueMatrix(raw: unknown, rows: number, cols: number, rangeText: string): unknown[][] {
  const isSingle = rows === 1 && cols === 1;
  if (!Array.isArray(raw)) {
    if (isSingle) return [[raw]];
    badArgument(`values 必须是二维数组（${rows} 行 × ${cols} 列，对应 ${rangeText}）。`, {
      range: rangeText,
    });
  }
  const outer = raw as unknown[];
  if (outer.length === 0) {
    badArgument(`values 不能为空（需要 ${rows} 行 × ${cols} 列，对应 ${rangeText}）。`, {
      range: rangeText,
    });
  }
  const matrix: unknown[][] = [];
  for (let index = 0; index < outer.length; index += 1) {
    const line = outer[index];
    if (!Array.isArray(line)) {
      badArgument(`values[${index}] 必须是数组：values 是二维数组（${rows} 行 × ${cols} 列）。`, {
        range: rangeText,
      });
    }
    matrix.push(line as unknown[]);
  }
  if (matrix.length !== rows) {
    badArgument(`values 有 ${matrix.length} 行，与范围 ${rangeText} 的 ${rows} 行不一致。`, {
      range: rangeText,
    });
  }
  for (let index = 0; index < matrix.length; index += 1) {
    const length = (matrix[index] as unknown[]).length;
    if (length !== cols) {
      badArgument(`values[${index}] 有 ${length} 列，与范围 ${rangeText} 的 ${cols} 列不一致。`, {
        range: rangeText,
      });
    }
  }
  return matrix;
}

function setCells(context: ToolContext, args: Record<string, unknown>): ToolOutcome {
  const rect = a1OrThrow(parseRectRef(requireString(args, 'range')));
  const sheet = resolveSheet(args.sheet, rect.sheet);
  if (!('values' in args) || args.values === undefined) {
    badArgument('缺少 values（二维数组，尺寸与 range 一致）。');
  }
  const rangeText = formatRect(rect.from, rect.to);
  const rows = rect.to.row - rect.from.row + 1;
  const cols = rect.to.col - rect.from.col + 1;
  const matrix = valueMatrix(args.values, rows, cols, rangeText);
  const cellRows: Cell[][] = matrix.map((line, rowIndex) =>
    line.map((raw, colIndex) => toCell(raw, `values[${rowIndex}][${colIndex}]`)),
  );
  return applyOp(
    context,
    {
      op: 'cells.set',
      sheet,
      row: rect.from.row - 1,
      col: rect.from.col - 1,
      rows: cellRows,
    },
    { sheet, range: rangeText, cellsSet: rows * cols },
  );
}

function setFormula(context: ToolContext, args: Record<string, unknown>): ToolOutcome {
  const cell = a1OrThrow(parseCellRef(requireString(args, 'cell')));
  const sheet = resolveSheet(args.sheet, cell.sheet);
  const formula = requireString(args, 'formula');
  const coord = formatCell(cell.row, cell.col);
  return applyOp(
    context,
    { op: 'formula.set', sheet, coord, source: formula },
    { sheet, cell: coord },
  );
}

function clearCells(context: ToolContext, args: Record<string, unknown>): ToolOutcome {
  const rect = a1OrThrow(parseRectRef(requireString(args, 'range')));
  const sheet = resolveSheet(args.sheet, rect.sheet);
  const rangeText = formatRect(rect.from, rect.to);
  return applyOp(
    context,
    {
      op: 'cells.clear',
      sheet,
      row: rect.from.row - 1,
      col: rect.from.col - 1,
      rows: rect.to.row - rect.from.row + 1,
      cols: rect.to.col - rect.from.col + 1,
    },
    { sheet, range: rangeText },
  );
}

function appendRows(context: ToolContext, args: Record<string, unknown>): ToolOutcome {
  const sheet = sheetArg(args);
  const count = args.count as number;
  return applyOp(context, { op: 'rows.append', sheet, count }, { sheet, count });
}

function insertRows(context: ToolContext, args: Record<string, unknown>): ToolOutcome {
  const anchor = a1OrThrow(parseRowAnchor(requireString(args, 'at')));
  const sheet = resolveSheet(args.sheet, anchor.sheet);
  const count = args.count === undefined ? 1 : (args.count as number);
  return applyOp(
    context,
    { op: 'rows.insert', sheet, at: anchor.row - 1, count },
    { sheet, atRow: anchor.row, count },
  );
}

function deleteRows(context: ToolContext, args: Record<string, unknown>): ToolOutcome {
  const range = a1OrThrow(parseRowRangeRef(requireString(args, 'range')));
  const sheet = resolveSheet(args.sheet, range.sheet);
  const count = range.to - range.from + 1;
  return applyOp(
    context,
    { op: 'rows.delete', sheet, at: range.from - 1, count },
    { sheet, fromRow: range.from, toRow: range.to, count },
  );
}

function insertCols(context: ToolContext, args: Record<string, unknown>): ToolOutcome {
  const anchor = a1OrThrow(parseColAnchor(requireString(args, 'at')));
  const sheet = resolveSheet(args.sheet, anchor.sheet);
  const count = args.count === undefined ? 1 : (args.count as number);
  return applyOp(
    context,
    { op: 'cols.insert', sheet, at: anchor.col - 1, count },
    { sheet, atColumn: colName(anchor.col), count },
  );
}

function deleteCols(context: ToolContext, args: Record<string, unknown>): ToolOutcome {
  const range = a1OrThrow(parseColRangeRef(requireString(args, 'range')));
  const sheet = resolveSheet(args.sheet, range.sheet);
  const count = range.to - range.from + 1;
  return applyOp(
    context,
    { op: 'cols.delete', sheet, at: range.from - 1, count },
    { sheet, fromColumn: colName(range.from), toColumn: colName(range.to), count },
  );
}

function createSheet(context: ToolContext, args: Record<string, unknown>): ToolOutcome {
  const sheet = sheetArg(args);
  return applyOp(context, { op: 'sheet.create', sheet }, { sheet });
}

function renameSheet(context: ToolContext, args: Record<string, unknown>): ToolOutcome {
  const sheet = sheetArg(args);
  const to = requireString(args, 'to');
  return applyOp(context, { op: 'sheet.rename', sheet, to }, { sheet, to });
}

function deleteSheet(context: ToolContext, args: Record<string, unknown>): ToolOutcome {
  const sheet = sheetArg(args);
  return applyOp(context, { op: 'sheet.delete', sheet }, { sheet });
}

function reviewForMcp(model: ReviewModel, dirty: boolean): Record<string, unknown> {
  const sheets = model.sheets.map((sheet) => ({
    ...sheet,
    files: sheet.files.map((file) => ({
      ...file,
      changes: file.changes.map((change) => {
        if (change.kind === 'cell-modified') {
          return { ...change, a1: `${change.column}${change.row + 1}` };
        }
        if (change.kind === 'row-added' || change.kind === 'row-deleted') {
          return { ...change, a1: `A${change.row + 1}` };
        }
        return change;
      }),
    })),
  }));
  return { ok: true, dirty, ...model, sheets };
}

function reviewChanges(context: ToolContext): ToolOutcome {
  const model = context.document.review();
  return { isError: false, payload: reviewForMcp(model, context.document.dirty) };
}

async function save(context: ToolContext): Promise<ToolOutcome> {
  let result = await context.document.save();
  if (result.conflict !== null && result.conflict.conflicts.length === 0) {
    // TOCTOU 兜底撞上的冲突（写前重读发现文件刚变了）没有单元级三元，再探一次拿完整清单。
    try {
      const report = await context.document.checkExternal();
      if (report.conflicts.length > 0) {
        result = {
          ...result,
          conflict: { ...result.conflict, conflicts: report.conflicts },
        };
      }
    } catch {
      // 探测失败就保留原来的冲突结果；绝不因此重试写盘。
    }
  }
  const payload: Record<string, unknown> = {
    ...result,
    ok: result.ok,
    issues: result.issues.map((issue) => issueWithA1(issue)),
    dirty: context.document.dirty,
    revision: context.document.revision,
  };
  return { isError: !result.ok, payload };
}

/* ------------------------------------------------------------------ 工具清单 */

export const TOOL_DEFINITIONS: readonly ToolDefinition[] = [
  {
    name: 'list_sheets',
    group: 'read',
    annotations: READ_ANNOTATIONS,
    description: describe(
      '列出 workbook 里的 sheet：目录名 dir、显示名 name、行列范围（rows / cols 与 A1 range）、是否有 meta.toml（hasMeta）。读取的是当前内存快照（包含尚未 save 的改动）。',
    ),
    inputSchema: schema({}),
    run: (context) => listSheets(context),
  },
  {
    name: 'read_range',
    group: 'read',
    annotations: READ_ANNOTATIONS,
    description: describe(
      '读取一个 sheet 里指定 A1 范围的每格值。range 写单元格 "B2"、范围 "B2:D10" 或跨表 "items!B2:D10"；也可用 sheet 参数。带公式的格会同时返回 formula（公式原文）与 valueIsCached: true——value 取自 data.tsv，是缓存值，不是实时重算结果。范围必须落在该 sheet 当前数据范围内。',
    ),
    inputSchema: schema(
      {
        sheet: SHEET_PROP,
        range: {
          type: 'string',
          description: 'A1 单元格或矩形范围："B2"、"B2:D10"，或带跨表前缀 "items!B2:D10"。',
        },
      },
      ['range'],
    ),
    run: (context, args) => readRange(context, args),
  },
  {
    name: 'get_schema',
    group: 'read',
    annotations: READ_ANNOTATIONS,
    description: describe(
      '读取 workbook 根目录的可选外部 schema（schema.toml）：返回原文 source、解析后的 schema 与校验问题；没有 schema.toml 时 present: false。schema 是只读非受管文件，本工具不会写它。',
    ),
    inputSchema: schema({}),
    run: (context) => getSchema(context),
  },
  {
    name: 'check_workbook',
    group: 'read',
    annotations: READ_ANNOTATIONS,
    description: describe(
      '运行诊断（与 sd check 同源的 code / level / message），每条带可定位的 sheet / row / col（1 起算）与换算好的 A1 定位 a1（跨表为 "items!B2"）。有未保存改动时检查的是保存前闸门将看到的字节（source: "pending"）；否则检查磁盘（source: "disk"）。本工具只读，不写盘。',
    ),
    inputSchema: schema({}),
    run: (context) => checkWorkbookTool(context),
  },
  {
    name: 'set_cells',
    group: 'write',
    annotations: NON_DESTRUCTIVE_WRITE,
    description: describe(
      '写入单元格值（一笔 Document 事务）。range 是 "B2" 或矩形 "B2:D10"；values 是 rows×cols 的二维数组（单格范围也接受直接给一个值），尺寸必须与 range 完全一致。单元格可为 string（文本，"=" 开头也只是文本，不是公式）、number（数字）、null（空）或 {"type":"text"|"number","value":"..."}（number 用字符串保留 "1.50"/"001" 之类原始字面量）。只改内存快照，要 save 才落盘。被 Document 拒绝时原样返回 problems。',
    ),
    inputSchema: schema(
      {
        sheet: SHEET_PROP,
        range: {
          type: 'string',
          description: 'A1 单元格或矩形范围："B2"、"B2:D10"，或跨表 "items!B2:D10"。',
        },
        values: {
          description: '二维数组 rows×cols（与 range 尺寸一致）；单格范围可直接给一个值。',
          oneOf: [
            { type: 'array', items: { type: 'array', items: CELL_INPUT_SCHEMA } },
            CELL_INPUT_SCHEMA,
          ],
        },
      },
      ['range', 'values'],
    ),
    run: (context, args) => setCells(context, args),
  },
  {
    name: 'set_formula',
    group: 'write',
    annotations: NON_DESTRUCTIVE_WRITE,
    description: describe(
      '给单格设置公式（一笔 formula.set 事务）。cell 是 A1 单元格（"B2" 或 "items!B2"）；formula 必须以 = 开头，原文逐字保存。只写 formula.tsv 的旁路条目，不计算也不改 data.tsv 的值——值请用 set_cells 写。',
    ),
    inputSchema: schema(
      {
        sheet: SHEET_PROP,
        cell: { type: 'string', description: 'A1 单格坐标："B2" 或跨表 "items!B2"。' },
        formula: { type: 'string', description: '以 = 开头的公式原文，如 "=A2*2"。' },
      },
      ['cell', 'formula'],
    ),
    run: (context, args) => setFormula(context, args),
  },
  {
    name: 'clear_cells',
    group: 'write',
    annotations: WRITE_ANNOTATIONS,
    description: describe(
      '清空一组单元格（一笔 cells.clear 事务）：值清为空，同时删除该范围内 formula.tsv 的公式条目（与 set_cells 写空文本不同）。range 是 "B2" 或 "B2:D10"（可跨表 "items!B2:D10"）。范围落在现有数据之外是空操作。',
    ),
    inputSchema: schema(
      {
        sheet: SHEET_PROP,
        range: {
          type: 'string',
          description: 'A1 单元格或矩形范围："B2"、"B2:D10"，或跨表 "items!B2:D10"。',
        },
      },
      ['range'],
    ),
    run: (context, args) => clearCells(context, args),
  },
  {
    name: 'append_rows',
    group: 'write',
    annotations: NON_DESTRUCTIVE_WRITE,
    description: describe(
      '在 sheet 末尾追加 count 个空行（一笔 rows.append 事务，count ≥ 1）。不搬动已有坐标；空行会真实落盘（每个空行是一个行终符）。',
    ),
    inputSchema: schema(
      {
        sheet: { type: 'string', description: 'sheet 目录名，如 items。' },
        count: { type: 'integer', minimum: 1, description: '追加的空行数（≥ 1）。' },
      },
      ['sheet', 'count'],
    ),
    run: (context, args) => appendRows(context, args),
  },
  {
    name: 'insert_rows',
    group: 'write',
    annotations: NON_DESTRUCTIVE_WRITE,
    description: describe(
      '在指定行之前插入 count 个空行（一笔 rows.insert 事务，count 默认 1）。at 是 A1 锚点：单元格 "A3"（或 "items!A3"）或行号 "3"，新行插在第 3 行之前；at 为当前行数 + 1 等价于末尾追加。会重映射样式选择器、公式坐标 / 引用与 freeze_rows。',
    ),
    inputSchema: schema(
      {
        sheet: SHEET_PROP,
        at: {
          type: 'string',
          description: 'A1 锚点单元格（"A3" / "items!A3"）或行号（"3"）；新行插在它之前。',
        },
        count: { type: 'integer', minimum: 1, description: '插入行数，默认 1。' },
      },
      ['at'],
    ),
    run: (context, args) => insertRows(context, args),
  },
  {
    name: 'delete_rows',
    group: 'write',
    annotations: WRITE_ANNOTATIONS,
    description: describe(
      '删除一段行（一笔 rows.delete 事务，range 用行范围写法："2:4"、"2" 或跨表 "items!2:4"）。删除被仍存在的公式引用的行会被 Document 整笔拒绝并原样返回 problems（消息点名公式与引用片段），不会改错位引用。',
    ),
    inputSchema: schema(
      {
        sheet: SHEET_PROP,
        range: {
          type: 'string',
          description: 'A1 行范围："2:4"、"2"，或跨表 "items!2:4"（1 起算，闭区间）。',
        },
      },
      ['range'],
    ),
    run: (context, args) => deleteRows(context, args),
  },
  {
    name: 'insert_cols',
    group: 'write',
    annotations: NON_DESTRUCTIVE_WRITE,
    description: describe(
      '在指定列之前插入 count 个空列（一笔 cols.insert 事务，count 默认 1）。at 是 A1 锚点：单元格 "B1"（或 "items!B1"）或列字母 "B"，新列插在 B 列之前。只能在已有列之前或中间插；表尾插空列会被 Document 拒绝（尾随空列在 data.tsv 里无法表达）。',
    ),
    inputSchema: schema(
      {
        sheet: SHEET_PROP,
        at: {
          type: 'string',
          description: 'A1 锚点单元格（"B1" / "items!B1"）或列字母（"B"）；新列插在它之前。',
        },
        count: { type: 'integer', minimum: 1, description: '插入列数，默认 1。' },
      },
      ['at'],
    ),
    run: (context, args) => insertCols(context, args),
  },
  {
    name: 'delete_cols',
    group: 'write',
    annotations: WRITE_ANNOTATIONS,
    description: describe(
      '删除一段列（一笔 cols.delete 事务，range 用列范围写法："B:D"、"B" 或跨表 "items!B:D"）。删除被仍存在的公式引用的列会被 Document 整笔拒绝并原样返回 problems。',
    ),
    inputSchema: schema(
      {
        sheet: SHEET_PROP,
        range: {
          type: 'string',
          description: 'A1 列范围："B:D"、"B"，或跨表 "items!B:D"（1 起算，闭区间）。',
        },
      },
      ['range'],
    ),
    run: (context, args) => deleteCols(context, args),
  },
  {
    name: 'create_sheet',
    group: 'write',
    annotations: NON_DESTRUCTIVE_WRITE,
    description: describe(
      '新建一个空 sheet（一笔 sheet.create 事务）：sheet 就是目录名（= sheet 身份）。新 sheet 的 data.tsv 是 0 字节（0 行），保存时建目录并写文件。名字不合法或目录名已被占用（快照或磁盘）会被 Document 拒绝。',
    ),
    inputSchema: schema(
      { sheet: { type: 'string', description: '新 sheet 的目录名（如 items）。' } },
      ['sheet'],
    ),
    run: (context, args) => createSheet(context, args),
  },
  {
    name: 'rename_sheet',
    group: 'write',
    annotations: WRITE_ANNOTATIONS,
    description: describe(
      '重命名 sheet 目录（一笔 sheet.rename 事务）：sheet 是旧目录名，to 是新目录名。有 meta.name 时一并更新；公式里的旧表名不会自动改，warnings 会提示可能受影响的公式数。',
    ),
    inputSchema: schema(
      {
        sheet: { type: 'string', description: '旧 sheet 目录名。' },
        to: { type: 'string', description: '新 sheet 目录名。' },
      },
      ['sheet', 'to'],
    ),
    run: (context, args) => renameSheet(context, args),
  },
  {
    name: 'delete_sheet',
    group: 'write',
    annotations: WRITE_ANNOTATIONS,
    description: describe(
      '删除一个 sheet（一笔 sheet.delete 事务）。保存时整个目录移到 <workbook>/.trash/<目录名>-<时间戳>/，永不直接 rm；保存前 sheet 立即从内存快照消失。',
    ),
    inputSchema: schema({ sheet: { type: 'string', description: '要删除的 sheet 目录名。' } }, [
      'sheet',
    ]),
    run: (context, args) => deleteSheet(context, args),
  },
  {
    name: 'review_changes',
    group: 'write',
    annotations: READ_ANNOTATIONS,
    description: describe(
      '预审尚未保存的改动（复用 Document.review() 的保存前审阅模型）：按 sheet 分组列出 data.tsv / style.css / formula.tsv / meta.toml 的语义改动与目录结构动作（新建 / 改名 / 移到 .trash/），带 total / shown / hidden / truncated（上限 500 条）。每条单元格 / 行改动附 A1 定位 a1；不读盘、不写盘、不改文档状态。',
    ),
    inputSchema: schema({}),
    run: (context) => reviewChanges(context),
  },
  {
    name: 'save',
    group: 'write',
    annotations: NON_DESTRUCTIVE_WRITE,
    description: describe(
      '把内存里的未保存改动写盘（Document.save()，经过 check 闸门，只改该改的字节）。成功返回 written（实际写出的 workbook 相对路径列表）、applied（结构动作与文件写）、absorbedExternal、issues 等。若磁盘上有外部改动撞车，返回 conflict（每项带 base / ours / theirs 三元）且一个字节都不写；本工具不提供 force / 覆盖。',
    ),
    inputSchema: schema({}),
    run: (context) => save(context),
  },
];

export function toolSpecs(allowWrite: boolean): ToolSpec[] {
  return TOOL_DEFINITIONS.filter((definition) => allowWrite || definition.group === 'read').map(
    (definition) => ({
      name: definition.name,
      description: definition.description,
      inputSchema: definition.inputSchema,
      annotations: definition.annotations,
    }),
  );
}

export function findTool(name: string): ToolDefinition | undefined {
  return TOOL_DEFINITIONS.find((definition) => definition.name === name);
}

export async function runTool(
  context: ToolContext,
  definition: ToolDefinition,
  rawArgs: unknown,
): Promise<ToolOutcome> {
  try {
    const args = argsObject(rawArgs);
    return await definition.run(context, args);
  } catch (error) {
    if (error instanceof ToolReject) return errorOutcome(error.problem);
    return errorOutcome({
      code: 'mcp/internal-error',
      message: `工具 ${definition.name} 执行出错：${error instanceof Error ? error.message : String(error)}`,
    });
  }
}
