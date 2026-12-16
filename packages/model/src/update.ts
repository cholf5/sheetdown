/**
 * 「把 xlsx 更新进已有 workbook」的差异词汇。
 *
 * 只描述**将要发生什么**，不含任何 I/O，也不含写盘计划：预览与确认都拿同一份纯计算结果
 * （`planWorkbookUpdate`），渲染层只负责把数字翻成人话。
 *
 * 口径（详见 `docs/design/import-update.md`）：
 * - 数据与公式以 xlsx 为准；目标里没有的表、xlsx 里没有的表都算"结构变化"。
 * - 样式（style.css）、显示名、顺序、未知键、冻结以目标为准；只有 xlsx 显式带了冻结时才覆盖冻结。
 * - 旧表不是删除，是移进 `.trash/`。
 */

/** 一张表在这次更新里的命运。 */
export type UpdateSheetStatus = 'added' | 'removed' | 'updated' | 'unchanged';

/** 冻结值的来源：xlsx 明确带了就 `xlsx`，否则沿用目标（`target`）；两边都没有是 `none`。 */
export type UpdateFreezeSource = 'xlsx' | 'target' | 'none';

/** 一张表的差异。行 / 列 / 格子的数字都按**目标现状 vs xlsx 内容**算。 */
export interface UpdateSheetDiff {
  /** sheet 目录名，也就是 xlsx 里的表名 */
  readonly name: string;
  readonly status: UpdateSheetStatus;
  /** 目标现有行数 / 列数；新增表都是 0 */
  readonly targetRows: number;
  readonly targetCols: number;
  /** xlsx 里的行数 / 列数；删除的表都是 0 */
  readonly sourceRows: number;
  readonly sourceCols: number;
  /** 两边都有这张表时，按最大矩形逐格比较，值或类型不同的格子数 */
  readonly cellsChanged: number;
  readonly formulasAdded: number;
  readonly formulasChanged: number;
  readonly formulasRemoved: number;
  /** 目标 `style.css` 里被原样保留的规则数（xlsx 不带样式，只报保留） */
  readonly styleRulesKept: number;
  /** 目标的 `meta.name` 是否保留（显示名） */
  readonly displayNameKept: boolean;
  /** 目标的 `meta.order` 是否保留（顺序） */
  readonly orderKept: boolean;
  /** 目标 `meta.toml` 里原样保留的未知键数量 */
  readonly unknownKeysKept: number;
  /** 冻结值取自哪边 */
  readonly freezeSource: UpdateFreezeSource;
  /** 冻结值是否真的变了（两边不同才算） */
  readonly freezeChanged: boolean;
}

/** 整份 workbook 的差异汇总。所有计数都是给人看的数字，不是布尔。 */
export interface WorkbookUpdateDiff {
  readonly sheets: readonly UpdateSheetDiff[];
  readonly added: number;
  readonly removed: number;
  readonly updated: number;
  readonly unchanged: number;
  readonly cellsChanged: number;
  readonly formulasAdded: number;
  readonly formulasChanged: number;
  readonly formulasRemoved: number;
  /** 所有保留表里，目标样式规则的总数 */
  readonly styleRulesKept: number;
  readonly displayNamesKept: number;
  readonly ordersKept: number;
  readonly unknownKeysKept: number;
  readonly freezeKept: number;
  readonly freezeReplaced: number;
  /** `index.sd` 里原样保留的未知键数量 */
  readonly indexUnknownKeysKept: number;
  /** 目标里有、xlsx 里没有的表：会被移进 `.trash/`，不是删除 */
  readonly staleSheets: readonly string[];
}
