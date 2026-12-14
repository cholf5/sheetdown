/**
 * @sheetdown/codec — 受管文本文件的解析与序列化。
 *
 * 纯函数、无 I/O：不 import Node 内置模块，可以跑在 Node、浏览器与 Worker 里。
 * 类型的定义不在这里（见 `@sheetdown/model`），本包只放函数。
 *
 * 目前实现 `data.tsv` 与 `meta.toml`；`style.css` / `formula.tsv` 尚未开始。
 */

export { canonicalizeTsv, isCanonicalTsv } from './canonical.js';
export { decodeCell, decodeCellText, encodeCell, escapeText, isQuotedCell } from './escape.js';
export { loadMeta, saveMeta } from './meta.js';
export { parseTsv } from './parse.js';
export { serializeTsv } from './serialize.js';
