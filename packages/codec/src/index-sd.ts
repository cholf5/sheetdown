/**
 * `index.sd` 的解析、校验与写回。
 *
 * 它是 workbook 根的标记文件，也是 v2 里唯一"想主动创建"的文件：
 * 文件不存在时保存写 `version = 2`；文件存在但是空的，就还是空的（不凭空多一行只制造 diff）。
 */
import type { DataIssue, IndexFile, MetaTable, ParsedIndexFile } from '@sheetdown/model';
import { CURRENT_FORMAT_VERSION } from '@sheetdown/model';
import { parse, stringify } from 'smol-toml';
import { assertSerializable, errorLocation } from './toml.js';

/**
 * 这两个键不是 v2 的语法：读到时都是 workbook/invalid-index（error），
 * 写回时必须丢掉，不能自己再造一个出来。
 */
const FORBIDDEN_KEYS = ['sheets', 'file'] as const;

function isInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value);
}

function issue(level: 'error' | 'warn', code: string, message: string): DataIssue {
  return { level, code, message };
}

export function loadIndex(source: string | null): ParsedIndexFile {
  // 文件不存在：不是错误。exists = false 让保存路径知道该创建它。
  if (source === null) {
    return { raw: {}, index: { version: null, raw: {}, exists: false }, issues: [] };
  }

  let table: MetaTable;
  try {
    table = parse(source) as MetaTable;
  } catch (error) {
    const message =
      error instanceof Error && error.message.length > 0 ? error.message : '非法 TOML。';
    return {
      raw: null,
      index: null,
      issues: [
        { level: 'error', code: 'workbook/invalid-index', message, ...errorLocation(error) },
      ],
    };
  }

  if (typeof table !== 'object' || table === null || Array.isArray(table)) {
    return {
      raw: null,
      index: null,
      issues: [issue('error', 'workbook/invalid-index', 'index.sd 的顶层必须是表。')],
    };
  }

  const issues: DataIssue[] = [];

  if (Object.hasOwn(table, 'sheets')) {
    issues.push(
      issue(
        'error',
        'workbook/invalid-index',
        'index.sd 里出现 sheets：v2 的 index.sd 不列 sheet，sheet 就是目录。',
      ),
    );
  }

  if (Object.hasOwn(table, 'file')) {
    issues.push(
      issue('error', 'workbook/invalid-index', 'index.sd 里出现 file：v2 没有路径语义。'),
    );
  }

  const version = table.version;
  if (version !== undefined) {
    if (!isInteger(version)) {
      issues.push(issue('error', 'workbook/invalid-index', 'index.sd 的 version 必须是整数。'));
    } else if (version > CURRENT_FORMAT_VERSION) {
      issues.push(
        issue(
          'warn',
          'workbook/future-version',
          `index.sd 的 version = ${version} 高于本版支持的 ${CURRENT_FORMAT_VERSION}；按已知字段读取。`,
        ),
      );
    }
  }

  const known = new Set<string>(['version', ...FORBIDDEN_KEYS]);
  for (const key of Object.keys(table)) {
    if (known.has(key)) continue;
    issues.push(
      issue(
        'warn',
        'workbook/unknown-key',
        `index.sd 的未知顶层字段 ${key}；已忽略，保存时原样写回。`,
      ),
    );
  }

  if (issues.some((item) => item.level === 'error')) {
    return { raw: table, index: null, issues };
  }

  return {
    raw: table,
    index: { version: isInteger(version) ? version : null, raw: table, exists: true },
    issues,
  };
}

/** 按 `index` 写回：丢掉 `sheets` / `file`，缺省不补 version，文件不存在时才创建。 */
export function saveIndex(index: IndexFile): string {
  if (!index.exists) return `version = ${CURRENT_FORMAT_VERSION}\n`;

  const table: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(index.raw)) {
    if ((FORBIDDEN_KEYS as readonly string[]).includes(key)) continue;
    table[key] = value;
  }
  if (Object.keys(table).length === 0) return '';

  assertSerializable(table, new Set(), 'index.sd');
  return stringify(table);
}

/**
 * 规范化（`sd fmt` 用的那一层）：只重排字节，不改 `version` 的值。
 *
 * 一个 v3 文件 fmt 之后还是 v3；降级是保存路径的事，不是 fmt 的事。
 * 解析出 error 时不给文本。
 */
export function canonicalizeIndex(source: string): string | null {
  const { index } = loadIndex(source);
  return index === null ? null : saveIndex(index);
}
