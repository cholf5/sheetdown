/**
 * `meta.toml` 的解析与序列化。
 *
 * 纯函数、无 I/O：输入是字符串，输出是表或文本。TOML 语义交给 smol-toml（TOML 1.0）。
 *
 * 本层不定义字段：键名与含义属于格式规范，等字段表定稿后再接。
 *
 * 注意：这里是把整份文档读成表、再整份写回。TOML 注释不是数据，全量重写会丢注释；
 * 所以 Document 的保存路径将来必须走行级 patch，只在需要时整份重写。
 */
import type { DataIssue, MetaTable, ParsedMeta, SavedMeta } from '@sheetdown/model';
import { parse, stringify } from 'smol-toml';

function malformedIssue(error: unknown, code: string, fallback: string): DataIssue {
  const message = error instanceof Error && error.message.length > 0 ? error.message : fallback;
  const location = error as { line?: unknown; column?: unknown } | null;
  const row = typeof location?.line === 'number' ? location.line : undefined;
  const column = typeof location?.column === 'number' ? location.column : undefined;

  if (row !== undefined && column !== undefined) {
    return { level: 'error', code, message, row, column };
  }
  if (row !== undefined) return { level: 'error', code, message, row };
  return { level: 'error', code, message };
}

/** 值能否写成 TOML（同时也是防环检查）。 */
function isSerializable(value: unknown, seen: Set<unknown>): boolean {
  if (value instanceof Date) return !Number.isNaN(value.getTime());
  if (typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((item) => isSerializable(item, seen));
  if (typeof value === 'object' && value !== null) {
    if (seen.has(value)) return false;
    seen.add(value);
    const ok = Object.values(value).every((item) => isSerializable(item, seen));
    seen.delete(value);
    return ok;
  }
  // undefined / null / 函数 / symbol / bigint 都不是 TOML 值。
  return false;
}

export function loadMeta(source: string): ParsedMeta {
  try {
    return { table: parse(source) as MetaTable, issues: [] };
  } catch (error) {
    return {
      table: null,
      issues: [malformedIssue(error, 'meta/parse-error', 'meta.toml 不是合法的 TOML。')],
    };
  }
}

export function saveMeta(table: MetaTable): SavedMeta {
  if (!isSerializable(table, new Set())) {
    return {
      text: null,
      issues: [
        {
          level: 'error',
          code: 'meta/serialize-error',
          message:
            '表中含有无法写成 TOML 的值（undefined / null / NaN / Infinity / 函数 / 循环引用）。',
        },
      ],
    };
  }
  try {
    return { text: stringify(table), issues: [] };
  } catch (error) {
    return {
      text: null,
      issues: [malformedIssue(error, 'meta/serialize-error', '无法把这张表写成 TOML。')],
    };
  }
}
