/**
 * 非法转义的分类。分类决定诊断码：`unknown` → `tsv/unknown-escape`，
 * `lone`（结尾孤立的反斜杠）→ `tsv/lone-escape`。
 */
export interface InvalidEscape {
  readonly kind: 'unknown' | 'lone';
  /** 原始写法，如 `\q` 或结尾的单个反斜杠 */
  readonly sequence: string;
}
