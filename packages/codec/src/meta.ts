/**
 * `meta.toml` 的解析、校验与写回。
 *
 * 纯函数、无 I/O。TOML 语义交给 smol-toml（TOML 1.0）。
 *
 * 三条规矩：
 * - 已知字段只有 version / name / order / freeze_rows / freeze_cols，类型或取值不对是
 *   `sheet/invalid-meta`（error）；
 * - 未知字段不是错误，逐键 `sheet/unknown-key`（warn），保存时原样写回；
 * - 缺省的已知字段不补写（空文件保存后仍是空文件）。
 *
 * 写回只保证值语义：字面量形式可能被规范化（`0x10` → `16`、`1.0` → `1`、内联表 → 表段），
 * 注释不保留（注释不是数据；Document 保存要走行级 patch）。
 */
import type { DataIssue, MetaTable, ParsedSheetMeta, SheetMeta } from '@sheetdown/model';
import { CURRENT_FORMAT_VERSION } from '@sheetdown/model';
import { parse, stringify } from 'smol-toml';

/** 已知字段，顺序只影响文档阅读，不影响语义。 */
const KNOWN_KEYS = ['version', 'name', 'order', 'freeze_rows', 'freeze_cols'] as const;

function isKnownKey(key: string): boolean {
  return (KNOWN_KEYS as readonly string[]).includes(key);
}

function invalidIssue(message: string): DataIssue {
  return { level: 'error', code: 'sheet/invalid-meta', message };
}

function parseFailureIssue(error: unknown): DataIssue {
  const message =
    error instanceof Error && error.message.length > 0
      ? error.message
      : 'meta.toml 不是合法的 TOML。';
  const location = error as { line?: unknown; column?: unknown } | null;
  const row = typeof location?.line === 'number' ? location.line : undefined;
  const column = typeof location?.column === 'number' ? location.column : undefined;

  if (row !== undefined && column !== undefined) {
    return { level: 'error', code: 'sheet/invalid-meta', message, row, column };
  }
  if (row !== undefined) return { level: 'error', code: 'sheet/invalid-meta', message, row };
  return invalidIssue(message);
}

function isInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value);
}

export function loadMeta(source: string): ParsedSheetMeta {
  let table: MetaTable;
  try {
    table = parse(source) as MetaTable;
  } catch (error) {
    return { raw: null, meta: null, issues: [parseFailureIssue(error)] };
  }

  const issues: DataIssue[] = [];
  const read = (key: string): unknown => table[key];

  const version = read('version');
  const name = read('name');
  const order = read('order');
  const freezeRows = read('freeze_rows');
  const freezeCols = read('freeze_cols');

  if (version !== undefined) {
    if (!isInteger(version) || version < 1) {
      issues.push(invalidIssue('version 必须是不小于 1 的整数（v2 为 2）。'));
    } else if (version > CURRENT_FORMAT_VERSION) {
      issues.push({
        level: 'warn',
        code: 'sheet/future-version',
        message: `version = ${version} 高于本版支持的 ${CURRENT_FORMAT_VERSION}；按已知字段读取，其余忽略。`,
      });
    }
  }

  if (name !== undefined && typeof name !== 'string') {
    issues.push(invalidIssue('name 必须是字符串。'));
  }

  if (order !== undefined && !isInteger(order)) {
    issues.push(invalidIssue('order 必须是整数。'));
  }

  if (freezeRows !== undefined && (!isInteger(freezeRows) || freezeRows < 0)) {
    issues.push(invalidIssue('freeze_rows 必须是非负整数。'));
  }

  if (freezeCols !== undefined && (!isInteger(freezeCols) || freezeCols < 0)) {
    issues.push(invalidIssue('freeze_cols 必须是非负整数。'));
  }

  for (const key of Object.keys(table)) {
    if (isKnownKey(key)) continue;
    issues.push({
      level: 'warn',
      code: 'sheet/unknown-key',
      message: `未知字段 ${key}；已忽略，但保存时会原样写回。`,
    });
  }

  const hasError = issues.some((issue) => issue.level === 'error');
  if (hasError) return { raw: table, meta: null, issues };

  return {
    raw: table,
    meta: {
      version: isInteger(version) ? version : null,
      name: typeof name === 'string' ? name : null,
      order: isInteger(order) ? order : null,
      freezeRows: isInteger(freezeRows) ? freezeRows : null,
      freezeCols: isInteger(freezeCols) ? freezeCols : null,
      raw: table,
    },
    issues,
  };
}

/** 值能否写成 TOML（同时也是防环检查）。写不出来是开发错误，不是数据错误。 */
function assertSerializable(value: unknown, seen: Set<unknown>, path: string): void {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new TypeError(`meta 的 ${path} 是无效日期。`);
    return;
  }
  if (typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError(`meta 的 ${path} 不是有限数值。`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      assertSerializable(item, seen, `${path}[${index}]`);
    });
    return;
  }
  if (typeof value === 'object' && value !== null) {
    if (seen.has(value)) throw new TypeError(`meta 的 ${path} 出现循环引用。`);
    seen.add(value);
    for (const [key, item] of Object.entries(value)) {
      assertSerializable(item, seen, `${path}.${key}`);
    }
    seen.delete(value);
    return;
  }
  throw new TypeError(`meta 的 ${path} 不是 TOML 值（${typeof value}）。`);
}

/**
 * 按 `raw` 原样写回：缺省字段不补、未知键保留。
 *
 * 写不出来（undefined / NaN / 循环引用之类）属于调用方构造错了，抛 `TypeError`。
 */
export function saveMeta(meta: SheetMeta): string {
  assertSerializable(meta.raw, new Set(), 'raw');
  // 空表要写成空文件：smol-toml 对空表会吐一个换行，凭空多出一行就没法"空进空出"。
  if (Object.keys(meta.raw).length === 0) return '';
  return stringify(meta.raw);
}
