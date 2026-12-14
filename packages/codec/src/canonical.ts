/**
 * 规范形态的单一实现。
 *
 * "规范形态"只有一个定义：按 v2 语法解析，再按写出规则输出。`sd fmt` 显式调用这里；
 * 保存路径不隐式规范化（保存只改该改的字节）。
 */
import type { CanonicalTsv } from '@sheetdown/model';
import { parseTsv } from './parse.js';
import { serializeTsv } from './serialize.js';

export function canonicalizeTsv(source: string): CanonicalTsv {
  const { data, issues } = parseTsv(source);
  return { text: serializeTsv(data), data, issues };
}

/** 文本是否已经是规范形态。 */
export function isCanonicalTsv(source: string): boolean {
  return canonicalizeTsv(source).text === source;
}
