/**
 * 外部 schema（`<workbook>/schema.toml`）校验与表头一致性检查。
 *
 * 纯函数：不读文件、不认识 workbook 结构；调用方把文件文本与解析好的 sheet 数据传进来。
 * schema 是**普通非受管文件**（spec 01 §1 / §10）：不进格式语义，Document 不写它，
 * SavePlan 不管它，删了就当没有 schema。
 *
 * 级别一律 `warn`：schema / 表头问题绝不能阻断保存。CI 需要硬失败时由 `sd check --strict-schema`
 * 把 `schema/*` 与 `header/*` 提升为非零退出（JSON 里仍是 warn，不改 v1 契约字段）。
 */
import type { Cell, WorkbookIssue } from '@sheetdown/model';
import { cellValue, colName, EMPTY_CELL, isEmptyCell } from '@sheetdown/model';
import { parse } from 'smol-toml';

export const SCHEMA_FILE = 'schema.toml';

export type SchemaColumnType = 'string' | 'int' | 'float' | 'bool' | 'enum';

export interface SchemaColumnRule {
  readonly type: SchemaColumnType;
  readonly required: boolean;
  /** 仅 enum 有；顺序即文件里写的顺序 */
  readonly values?: readonly string[];
  readonly min?: number;
  readonly max?: number;
}

export interface SchemaSheetRules {
  /** 列名 → 规则，按文件里的顺序 */
  readonly columns: ReadonlyMap<string, SchemaColumnRule>;
}

export interface SchemaDocument {
  readonly sheets: ReadonlyMap<string, SchemaSheetRules>;
}

export interface ParsedSchema {
  /** 解析或校验失败时为 `null`：整个 schema 当不存在，不拿半个 schema 去校验 */
  readonly schema: SchemaDocument | null;
  readonly issues: readonly WorkbookIssue[];
}

/** 校验需要的最小 sheet 形状（`WorkbookSheet` 满足它）。 */
export interface SchemaSheetData {
  readonly dir: string;
  readonly data: readonly (readonly Cell[])[];
}

const COLUMN_TYPES = new Set<string>(['string', 'int', 'float', 'bool', 'enum']);
const COLUMN_KEYS = new Set<string>(['type', 'required', 'values', 'min', 'max']);
const TOP_KEYS = new Set<string>(['version', 'sheets']);

function isTable(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date)
  );
}

function badFile(message: string, location: { row?: number; column?: number } = {}): ParsedSchema {
  return {
    schema: null,
    issues: [
      {
        level: 'warn',
        code: 'schema/bad-file',
        file: SCHEMA_FILE,
        ...location,
        message: `schema.toml：${message}`,
      },
    ],
  };
}

/**
 * 解析并校验 schema 文本。
 *
 * 只要有任何一处不合法，就只发一条 `schema/bad-file`（说清行号或字段路径）并交回 `schema: null`：
 * 半个 schema 去校验比不校验更危险。
 */
export function parseSchema(source: string): ParsedSchema {
  let raw: unknown;
  try {
    raw = parse(source);
  } catch (error) {
    const detail =
      error instanceof Error && error.message.length > 0 ? error.message : '不是合法的 TOML。';
    const location = error as { line?: unknown; column?: unknown } | null;
    const row = typeof location?.line === 'number' ? location.line : undefined;
    const column = typeof location?.column === 'number' ? location.column : undefined;
    return badFile(
      row === undefined
        ? `TOML 解析失败：${detail}`
        : `第 ${row}${column === undefined ? '' : ` 行第 ${column} 列`}解析失败：${detail}`,
      { ...(row === undefined ? {} : { row }), ...(column === undefined ? {} : { column }) },
    );
  }

  if (!isTable(raw)) return badFile('顶层必须是表。');

  for (const key of Object.keys(raw)) {
    if (!TOP_KEYS.has(key)) return badFile(`未知顶层字段 ${key}（只允许 version / sheets）。`);
  }

  const version = raw.version;
  if (version !== undefined) {
    if (typeof version !== 'number' || !Number.isInteger(version) || version !== 1) {
      return badFile('version 必须是整数 1（当前 schema 契约只支持 1）。');
    }
  }

  const rawSheets = raw.sheets;
  if (rawSheets !== undefined && !isTable(rawSheets)) {
    return badFile('sheets 必须是表（[sheets.<sheet>]）。');
  }

  const sheets = new Map<string, SchemaSheetRules>();
  for (const [sheetName, rawSheet] of Object.entries(rawSheets ?? {})) {
    if (sheetName.length === 0) return badFile('sheets 下的表名不能为空。');
    if (!isTable(rawSheet)) {
      return badFile(`sheets.${sheetName} 必须是表（[sheets.${sheetName}]）。`);
    }

    const columns = new Map<string, SchemaColumnRule>();
    for (const [columnName, rawColumn] of Object.entries(rawSheet)) {
      const path = `sheets.${sheetName}.${columnName}`;
      if (columnName.trim().length === 0) return badFile(`${path}：列名不能为空。`);
      if (!isTable(rawColumn)) {
        return badFile(`${path} 必须是表（列定义，如 { type = "string" }）。`);
      }
      for (const key of Object.keys(rawColumn)) {
        if (!COLUMN_KEYS.has(key)) {
          return badFile(
            `${path}.${key}：未知字段（只允许 type / required / values / min / max）。`,
          );
        }
      }

      const type = rawColumn.type;
      if (typeof type !== 'string' || !COLUMN_TYPES.has(type)) {
        return badFile(`${path}.type 必须是 string / int / float / bool / enum 之一。`);
      }
      const columnType = type as SchemaColumnType;

      const required = rawColumn.required;
      if (required !== undefined && typeof required !== 'boolean') {
        return badFile(`${path}.required 必须是 true 或 false。`);
      }

      let values: readonly string[] | undefined;
      if (columnType === 'enum') {
        const rawValues = rawColumn.values;
        if (
          !Array.isArray(rawValues) ||
          rawValues.length === 0 ||
          !rawValues.every((item) => typeof item === 'string' && item.length > 0)
        ) {
          return badFile(`${path}.values 必须是非空的字符串数组（enum 列必填）。`);
        }
        if (new Set(rawValues).size !== rawValues.length) {
          return badFile(`${path}.values 不能有重复值。`);
        }
        values = rawValues as string[];
      } else if (rawColumn.values !== undefined) {
        return badFile(`${path}.values 只能用在 enum 列上。`);
      }

      let min: number | undefined;
      let max: number | undefined;
      if (rawColumn.min !== undefined || rawColumn.max !== undefined) {
        if (columnType !== 'int' && columnType !== 'float') {
          return badFile(`${path}.min / max 只能用在 int / float 列上。`);
        }
        if (rawColumn.min !== undefined) {
          if (typeof rawColumn.min !== 'number' || !Number.isFinite(rawColumn.min)) {
            return badFile(`${path}.min 必须是有限数值。`);
          }
          min = rawColumn.min;
        }
        if (rawColumn.max !== undefined) {
          if (typeof rawColumn.max !== 'number' || !Number.isFinite(rawColumn.max)) {
            return badFile(`${path}.max 必须是有限数值。`);
          }
          max = rawColumn.max;
        }
        if (min !== undefined && max !== undefined && min > max) {
          return badFile(`${path}：min (${min}) 不能大于 max (${max})。`);
        }
      }

      columns.set(columnName, {
        type: columnType,
        required: required === true,
        ...(values === undefined ? {} : { values }),
        ...(min === undefined ? {} : { min }),
        ...(max === undefined ? {} : { max }),
      });
    }
    sheets.set(sheetName, { columns });
  }

  return { schema: { sheets }, issues: [] };
}

/** 一行的有效宽度：末尾空单元格不算（spec 02 §3，行末制表符与没写等价）。 */
function trimmedWidth(row: readonly Cell[] | undefined): number {
  if (row === undefined) return 0;
  for (let index = row.length - 1; index >= 0; index -= 1) {
    if (!isEmptyCell(row[index] as Cell)) return index + 1;
  }
  return 0;
}

function headerText(cell: Cell | undefined): string {
  return cell === undefined ? '' : cellValue(cell).trim();
}

/**
 * 表头一致性检查（不依赖 schema，有表就跑）：
 * - `header/duplicate-column`：表头重名（后出现的那个报一条）；
 * - `header/empty-column`：表头列名为空（空白算空）；
 * - `header/row-too-wide`：某数据行的有效宽度比表头宽。
 *
 * 位置都在 `data.tsv` 的物理行 / 列（1 起算，表头是第 1 行）。
 */
export function checkHeaderConsistency(sheets: readonly SchemaSheetData[]): WorkbookIssue[] {
  const issues: WorkbookIssue[] = [];
  for (const sheet of sheets) {
    if (sheet.data.length === 0) continue;
    const header = sheet.data[0] ?? [];
    const headerWidth = trimmedWidth(header);
    const file = `${sheet.dir}/data.tsv`;

    if (headerWidth === 0) {
      issues.push({
        level: 'warn',
        code: 'header/empty-column',
        file,
        sheet: sheet.dir,
        row: 1,
        column: 1,
        message: `${sheet.dir}：表头为空（第 1 列为空）。`,
      });
    }

    const firstColumn = new Map<string, number>();
    for (let col = 0; col < headerWidth; col += 1) {
      const name = headerText(header[col]);
      if (name === '') {
        issues.push({
          level: 'warn',
          code: 'header/empty-column',
          file,
          sheet: sheet.dir,
          row: 1,
          column: col + 1,
          message: `${sheet.dir}!${colName(col + 1)}1：表头列名为空。`,
        });
        continue;
      }
      const earlier = firstColumn.get(name);
      if (earlier !== undefined) {
        issues.push({
          level: 'warn',
          code: 'header/duplicate-column',
          file,
          sheet: sheet.dir,
          row: 1,
          column: col + 1,
          message: `${sheet.dir}!${colName(col + 1)}1：表头列名 “${name}” 与第 ${earlier + 1} 列重名。`,
        });
      } else {
        firstColumn.set(name, col);
      }
    }

    for (let rowIndex = 1; rowIndex < sheet.data.length; rowIndex += 1) {
      const width = trimmedWidth(sheet.data[rowIndex]);
      if (width > headerWidth) {
        issues.push({
          level: 'warn',
          code: 'header/row-too-wide',
          file,
          sheet: sheet.dir,
          row: rowIndex + 1,
          column: headerWidth + 1,
          message: `${sheet.dir}!${colName(headerWidth + 1)}${rowIndex + 1}：这一行有 ${width} 列，比表头（${headerWidth} 列）宽。`,
        });
      }
    }
  }
  return issues;
}

function mismatchMessage(
  prefix: string,
  columnName: string,
  cell: Cell,
  value: string,
  expected: string,
): string {
  const actual = cell.kind === 'number' ? '数字' : '文本';
  return `${prefix}：${columnName} 的值 ${value} 类型不对（期望 ${expected}，实际是${actual}）。`;
}

function rangeText(min: number | undefined, max: number | undefined): string {
  if (min !== undefined && max !== undefined) return `${min}..${max}`;
  if (min !== undefined) return `≥ ${min}`;
  return `≤ ${max}`;
}

const INT_LITERAL = /^[+-]?\d+$/u;

/**
 * schema 里声明了、但 workbook 里没有的表（一张一条）。
 *
 * 单独一个函数：内存路径按表缓存 schema 诊断，只有表集合变了才需要重算这一块。
 */
export function checkUnknownSchemaSheets(
  schema: SchemaDocument,
  sheets: readonly { readonly dir: string }[],
): WorkbookIssue[] {
  const issues: WorkbookIssue[] = [];
  const dirs = new Set(sheets.map((sheet) => sheet.dir));

  for (const sheetName of schema.sheets.keys()) {
    if (!dirs.has(sheetName)) {
      issues.push({
        level: 'warn',
        code: 'schema/unknown-sheet',
        file: SCHEMA_FILE,
        message: `schema.toml：声明了表 “${sheetName}”，但 workbook 里没有这张表。`,
      });
    }
  }

  return issues;
}

/**
 * 按已解析的 schema 校验**一张**表（不检查 schema 声明的表是否存在）。
 *
 * 这是 `checkSchemaData` 的逐表实现，也是内存路径按表缓存的单元：表头变了只需要重跑这一张表。
 */
export function checkSchemaSheetData(
  schema: SchemaDocument,
  sheet: SchemaSheetData,
): WorkbookIssue[] {
  const issues: WorkbookIssue[] = [];
  const rules = schema.sheets.get(sheet.dir);
  if (rules === undefined) return issues; // schema 没提到的表不校验（默认宽容）

  const header = sheet.data[0] ?? [];
  const headerWidth = trimmedWidth(header);
  const columnIndex = new Map<string, number>();
  for (let col = 0; col < headerWidth; col += 1) {
    const name = headerText(header[col]);
    if (name !== '' && !columnIndex.has(name)) columnIndex.set(name, col);
  }

  const resolved: { name: string; index: number; rule: SchemaColumnRule }[] = [];
  for (const [columnName, rule] of rules.columns) {
    const index = columnIndex.get(columnName);
    if (index === undefined) {
      issues.push({
        level: 'warn',
        code: 'schema/unknown-column',
        file: SCHEMA_FILE,
        sheet: sheet.dir,
        row: 1,
        column: 1,
        message: `schema.toml：${sheet.dir} 的 schema 声明了列 “${columnName}”，但表头里没有这一列。`,
      });
      continue;
    }
    resolved.push({ name: columnName, index, rule });
  }

  // 逐行逐列线性扫一遍（O(单元格)）：schema 已在循环外解析好，每格只做 O(1) 查表。
  for (let rowIndex = 1; rowIndex < sheet.data.length; rowIndex += 1) {
    const row = sheet.data[rowIndex] ?? [];
    for (const { name, index, rule } of resolved) {
      const cell = row[index] ?? EMPTY_CELL;
      const value = cellValue(cell);
      const prefix = `${sheet.dir}!${colName(index + 1)}${rowIndex + 1}`;

      if (value.trim() === '') {
        if (rule.required) {
          issues.push({
            level: 'warn',
            code: 'schema/required',
            file: `${sheet.dir}/data.tsv`,
            sheet: sheet.dir,
            row: rowIndex + 1,
            column: index + 1,
            message: `${prefix}：${name} 是必填列，不能为空。`,
          });
        }
        continue;
      }

      let numeric: number | null = null;
      switch (rule.type) {
        case 'string':
          if (cell.kind !== 'text') {
            issues.push({
              level: 'warn',
              code: 'schema/type-mismatch',
              file: `${sheet.dir}/data.tsv`,
              sheet: sheet.dir,
              row: rowIndex + 1,
              column: index + 1,
              message: mismatchMessage(prefix, name, cell, value, 'string（文本）'),
            });
          }
          continue;
        case 'int':
          if (cell.kind !== 'number' || !INT_LITERAL.test(cell.literal)) {
            issues.push({
              level: 'warn',
              code: 'schema/type-mismatch',
              file: `${sheet.dir}/data.tsv`,
              sheet: sheet.dir,
              row: rowIndex + 1,
              column: index + 1,
              message: mismatchMessage(prefix, name, cell, value, 'int（整数）'),
            });
            continue;
          }
          numeric = Number(cell.literal);
          if (!Number.isFinite(numeric)) {
            issues.push({
              level: 'warn',
              code: 'schema/type-mismatch',
              file: `${sheet.dir}/data.tsv`,
              sheet: sheet.dir,
              row: rowIndex + 1,
              column: index + 1,
              message: mismatchMessage(prefix, name, cell, value, 'int（整数）'),
            });
            continue;
          }
          break;
        case 'float':
          if (cell.kind !== 'number') {
            issues.push({
              level: 'warn',
              code: 'schema/type-mismatch',
              file: `${sheet.dir}/data.tsv`,
              sheet: sheet.dir,
              row: rowIndex + 1,
              column: index + 1,
              message: mismatchMessage(prefix, name, cell, value, 'float（数值）'),
            });
            continue;
          }
          numeric = Number(cell.literal);
          if (!Number.isFinite(numeric)) {
            issues.push({
              level: 'warn',
              code: 'schema/type-mismatch',
              file: `${sheet.dir}/data.tsv`,
              sheet: sheet.dir,
              row: rowIndex + 1,
              column: index + 1,
              message: mismatchMessage(prefix, name, cell, value, 'float（数值）'),
            });
            continue;
          }
          break;
        case 'bool':
          if (cell.kind !== 'text' || (cell.value !== 'true' && cell.value !== 'false')) {
            issues.push({
              level: 'warn',
              code: 'schema/type-mismatch',
              file: `${sheet.dir}/data.tsv`,
              sheet: sheet.dir,
              row: rowIndex + 1,
              column: index + 1,
              message: mismatchMessage(prefix, name, cell, value, 'bool（true / false）'),
            });
          }
          continue;
        case 'enum': {
          const allowed = rule.values ?? [];
          if (!allowed.includes(value)) {
            issues.push({
              level: 'warn',
              code: 'schema/enum',
              file: `${sheet.dir}/data.tsv`,
              sheet: sheet.dir,
              row: rowIndex + 1,
              column: index + 1,
              message: `${prefix}：${name} 的值 “${value}” 不在枚举 ${allowed.join('/')} 里。`,
            });
          }
          continue;
        }
      }

      if (numeric !== null && (rule.min !== undefined || rule.max !== undefined)) {
        const below = rule.min !== undefined && numeric < rule.min;
        const above = rule.max !== undefined && numeric > rule.max;
        if (below || above) {
          issues.push({
            level: 'warn',
            code: 'schema/range',
            file: `${sheet.dir}/data.tsv`,
            sheet: sheet.dir,
            row: rowIndex + 1,
            column: index + 1,
            message: `${prefix}：${name} 的值 ${value} 超出范围（应 ${rangeText(rule.min, rule.max)}）。`,
          });
        }
      }
    }
  }

  return issues;
}

/** 按已解析的 schema 校验各表数据。 */
export function checkSchemaData(
  schema: SchemaDocument,
  sheets: readonly SchemaSheetData[],
): WorkbookIssue[] {
  const issues = checkUnknownSchemaSheets(schema, sheets);
  for (const sheet of sheets) issues.push(...checkSchemaSheetData(schema, sheet));
  return issues;
}

/**
 * 一次跑完：表头一致性（不依赖 schema）+ schema 校验（`source === null` 表示没有 schema 文件）。
 * 行为与没有 schema 文件之前完全一致——只多出表头一致性诊断。
 */
export function checkSchemaSource(
  source: string | null,
  sheets: readonly SchemaSheetData[],
): WorkbookIssue[] {
  const headerIssues = checkHeaderConsistency(sheets);
  if (source === null) return headerIssues;
  const parsed = parseSchema(source);
  if (parsed.schema === null) return [...headerIssues, ...parsed.issues];
  return [...headerIssues, ...checkSchemaData(parsed.schema, sheets)];
}
