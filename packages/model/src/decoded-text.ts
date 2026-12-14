/**
 * 一个单元格文本的解码结果。属于格式层共用的词汇，所以放在 model。
 */
import type { InvalidEscape } from './invalid-escape.js';

export interface DecodedText {
  /** 解码后的文本 */
  readonly value: string;
  /** 无法识别的转义序列，按写法原样保留；存在任何一项都意味着这条数据不合法 */
  readonly invalidEscapes: readonly InvalidEscape[];
}
