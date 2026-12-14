/**
 * `meta.toml` 的词汇。
 *
 * 本层**不定义任何键**：字段语义属于格式规范（spec 03），在字段表定稿前不做推测。
 * 这里只管"一份 TOML 文档"的形状，以及它能承载的值类型。
 */
import type { DataIssue } from './issue.js';

export type MetaValue = string | number | boolean | Date | readonly MetaValue[] | MetaTable;

/** TOML 表。字段名与含义由格式规范决定，本层按原样保留。 */
export interface MetaTable {
  readonly [key: string]: MetaValue;
}

/**
 * 解析结果。
 *
 * `table` 为 `null` 表示文件不合法（此时 `issues` 里必有 error）；空文件是合法的，
 * 解析成空表。
 */
export interface ParsedMeta {
  readonly table: MetaTable | null;
  readonly issues: readonly DataIssue[];
}

/**
 * 写出结果。
 *
 * `text` 为 `null` 表示这份表无法写成 TOML（值类型不支持或出现环），此时 `issues` 里必有 error。
 */
export interface SavedMeta {
  readonly text: string | null;
  readonly issues: readonly DataIssue[];
}
