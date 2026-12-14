/**
 * 规范形态的单一实现。
 *
 * "规范形态"只有一个定义：按 v2 语法解析，再按写出规则输出。`sd fmt` 显式调用这里；
 * 保存路径不隐式规范化（保存只改该改的字节）。
 *
 * 存在 error 级诊断时不给文本（`text: null`）：宁可失败，也不交出可保存的带病内容。
 */
import type { CanonicalTsv } from '@sheetdown/model';
import { hasError } from '@sheetdown/model';
import { parseTsv } from './parse.js';
import { serializeTsv } from './serialize.js';

export function canonicalizeTsv(source: string): CanonicalTsv {
  const { data, issues } = parseTsv(source);
  return { text: hasError(issues) ? null : serializeTsv(data), data, issues };
}

/** 文本是否已经是规范形态。有 error 时永远为 false。 */
export function isCanonicalTsv(source: string): boolean {
  const { text } = canonicalizeTsv(source);
  return text !== null && text === source;
}
