/**
 * 一个单元格文本的编码 / 解码结果。属于格式层共用的词汇，所以放在 model。
 */
export interface DecodedText {
  /** 解码后的文本 */
  readonly value: string;
  /** 无法识别的转义序列原文（如 `\q`），这些片段按原样保留 */
  readonly invalidEscapes: readonly string[];
}
