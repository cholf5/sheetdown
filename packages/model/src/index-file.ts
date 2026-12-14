/**
 * `index.sd`（workbook 根的标记文件）的词汇。
 */
import type { DataIssue } from './issue.js';
import type { MetaTable } from './meta.js';

export interface IndexFile {
  /** `version`：缺省 `null`（未写）。文件不存在时也是 `null`，`exists` 为 `false`。 */
  readonly version: number | null;
  /** 原样的 TOML 表（未知键保留） */
  readonly raw: MetaTable;
  /** 文件是否存在；只有文件不存在时保存才会主动写 `version = 2` */
  readonly exists: boolean;
}

/** 解析与校验结果。`raw` 为 `null` 表示 TOML 读不出来；`index` 为 `null` 表示校验没过。 */
export interface ParsedIndexFile {
  readonly raw: MetaTable | null;
  readonly index: IndexFile | null;
  readonly issues: readonly DataIssue[];
}
