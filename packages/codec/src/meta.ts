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
 * 注释不保留（注释不是数据，也不是承诺，见 spec/01 §6）；Document 保存 `meta.toml` 走整文件重写，
 * 因此同样不保留注释，也不做键行 patch（见 docs/design/document.md 决定 3）。
 *
 * TOML 的 `1.0` 与 `1` 在 JS 层都是 `1`：落在整数位上的浮点写法按值接受，不去原始文本上再扫一遍。
 */
import type { DataIssue, MetaTable, ParsedSheetMeta, SheetMeta } from '@sheetdown/model';
import { CURRENT_FORMAT_VERSION } from '@sheetdown/model';
import { parse, stringify } from 'smol-toml';
import { assertSerializable, errorLocation } from './toml.js';

function invalidIssue(message: string): DataIssue {
  return { level: 'error', code: 'sheet/invalid-meta', message };
}

function parseFailureIssue(error: unknown): DataIssue {
  const message =
    error instanceof Error && error.message.length > 0
      ? error.message
      : 'meta.toml 不是合法的 TOML。';
  return { level: 'error', code: 'sheet/invalid-meta', message, ...errorLocation(error) };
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
  const version = table.version;
  const name = table.name;
  const order = table.order;
  const freezeRows = table.freeze_rows;
  const freezeCols = table.freeze_cols;

  if (version !== undefined) {
    if (!isInteger(version)) {
      issues.push(invalidIssue('version 必须是整数（v2 为 2）。'));
    } else if (version > CURRENT_FORMAT_VERSION) {
      issues.push({
        level: 'warn',
        code: 'sheet/future-version',
        message: `version = ${version} 高于本版支持的 ${CURRENT_FORMAT_VERSION}；按已知字段读取，其余忽略。`,
      });
    }
  }

  if (name !== undefined && (typeof name !== 'string' || name.length === 0)) {
    issues.push(invalidIssue('name 必须是非空字符串。'));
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

  const known = new Set(['version', 'name', 'order', 'freeze_rows', 'freeze_cols']);
  for (const key of Object.keys(table)) {
    if (known.has(key)) continue;
    issues.push({
      level: 'warn',
      code: 'sheet/unknown-key',
      message: `未知字段 ${key}；已忽略，但保存时会原样写回。`,
    });
  }

  const hasError = issues.some((item) => item.level === 'error');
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

/**
 * 按 `raw` 原样写回：缺省字段不补、未知键保留。
 *
 * 写不出来（undefined / NaN / 循环引用之类）属于调用方构造错了，抛 `TypeError`。
 */
export function saveMeta(meta: SheetMeta): string {
  return saveMetaTable(meta.raw);
}

/**
 * 直接写一张表（`meta.set` 只拿到表，没有 `SheetMeta` 那张规范化视图）。
 *
 * 空表写成空文件：smol-toml 对空表会吐一个换行，凭空多出一行就没法"空进空出"。
 */
export function saveMetaTable(raw: MetaTable): string {
  assertSerializable(raw, new Set(), 'meta');
  if (Object.keys(raw).length === 0) return '';
  return stringify(raw);
}
