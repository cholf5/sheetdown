/**
 * `meta.toml` 的词汇与字段表。
 *
 * 已知字段只有下面五个，**不新增同义词、不预留字段**；要加先走 RFC。
 * 未知字段不是错误：读取忽略（校验时逐键 warn），保存时原样写回。
 */
import type { DataIssue } from './issue.js';

export type MetaValue = string | number | boolean | Date | readonly MetaValue[] | MetaTable;

/** TOML 表。未知键也在这里原样保留。 */
export interface MetaTable {
  readonly [key: string]: MetaValue;
}

/**
 * 一个 sheet 的元信息。
 *
 * `raw` 是解析出来的整张表（含未知键），保存时按它写回：缺省的已知字段不补、
 * 未知键不丢。上面五个字段是给调用方用的规范化视图，缺省为 `null`。
 */
export interface SheetMeta {
  /** `version`：缺省 `null`（未写）。高于本版只 warn，不阻断。 */
  readonly version: number | null;
  /** `name`：显示名。缺省 `null`，此时用目录名。 */
  readonly name: string | null;
  /** `order`：排序键。缺省 `null`：排在所有带 order 的 sheet 之后。 */
  readonly order: number | null;
  /** `freeze_rows`：冻结前 N 行。缺省 `null` 表示不冻结（不是 0）。 */
  readonly freezeRows: number | null;
  /** `freeze_cols`：冻结前 N 列。缺省 `null` 表示不冻结（不是 0）。 */
  readonly freezeCols: number | null;
  /** 原样的 TOML 表：保存时按它写回，未知键与缺省状态都靠它保持 */
  readonly raw: MetaTable;
}

/**
 * meta.toml 的解析与校验结果。
 *
 * - `raw` 为 `null`：TOML 本身读不出来；
 * - `meta` 为 `null`：校验没过（`issues` 里必有 error），但 `raw` 仍在，界面可以照常展示给人改。
 */
export interface ParsedSheetMeta {
  readonly raw: MetaTable | null;
  readonly meta: SheetMeta | null;
  readonly issues: readonly DataIssue[];
}
