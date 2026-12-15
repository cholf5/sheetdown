/**
 * 保存前审阅（diff 审阅）的模型（设计：`docs/design/review.md`）。
 *
 * 这是主进程按"内存快照 vs baseline"算出来的纯值：不读盘、不写盘、不改状态。
 * 渲染层只展示，不重新比较、不重新判断。
 *
 * 一条改动（`total` / `limit` 里的"处"）的定义：
 * - 一个目录结构动作（新建 / 改名 / 移到 `.trash/`）；
 * - `data.tsv`：一行新增、一行删除，或一个被改动的单元格（同一修改行里的多个单元格各算一条）；
 * - `style.css`：一条规则的新增 / 删除 / 改 decl；
 * - `formula.tsv`：一个公式坐标的新增 / 删除 / 改写；
 * - `meta.toml`：一个键的增 / 删 / 改。
 */

/** 审阅面板最多接收 / 渲染的改动条数；超过的部分只计数（`hidden`），不传具体内容。 */
export const REVIEW_ITEM_LIMIT = 500;

/** 一个新行 / 删除行里的一个单元格（1 起算列字母 + 值）。 */
export interface ReviewCellValue {
  readonly column: string;
  readonly value: string;
}

/**
 * 修改行里的一个单元格改动：只列改了的格，不把整行刷出来。
 *
 * `row` 从 0 起算（与快照一致），`header` 是表头行（第 0 行）同列的文本（没有 / 为空时为 `null`）。
 */
export interface ReviewCellChange {
  readonly kind: 'cell-modified';
  readonly row: number;
  readonly column: string;
  readonly header: string | null;
  readonly oldValue: string;
  readonly newValue: string;
}

export interface ReviewRowAdded {
  readonly kind: 'row-added';
  /** 0 起算 */
  readonly row: number;
  readonly cells: readonly ReviewCellValue[];
}

export interface ReviewRowDeleted {
  readonly kind: 'row-deleted';
  /** 0 起算（baseline 里的行号） */
  readonly row: number;
  readonly cells: readonly ReviewCellValue[];
}

export type ReviewDataChange = ReviewCellChange | ReviewRowAdded | ReviewRowDeleted;

/** 一条规则里的一个属性（key + 归一后的值文本）。 */
export interface ReviewDeclValue {
  readonly key: string;
  readonly value: string;
}

/** 规则被修改时的一个属性变化；`null` 表示这一边没有这个属性。 */
export interface ReviewDeclChange {
  readonly key: string;
  readonly oldValue: string | null;
  readonly newValue: string | null;
}

export interface ReviewRuleAdded {
  readonly kind: 'rule-added';
  readonly selector: string;
  readonly decls: readonly ReviewDeclValue[];
}

export interface ReviewRuleDeleted {
  readonly kind: 'rule-deleted';
  readonly selector: string;
  readonly decls: readonly ReviewDeclValue[];
}

export interface ReviewRuleModified {
  readonly kind: 'rule-modified';
  readonly selector: string;
  /** 逐属性的旧 → 新；只有属性顺序变了时为空，由 `oldDecl` / `newDecl` 兜底显示 */
  readonly decls: readonly ReviewDeclChange[];
  readonly oldDecl: string;
  readonly newDecl: string;
}

export type ReviewStyleChange = ReviewRuleAdded | ReviewRuleDeleted | ReviewRuleModified;

export interface ReviewFormulaAdded {
  readonly kind: 'formula-added';
  readonly coord: string;
  readonly source: string;
}

export interface ReviewFormulaDeleted {
  readonly kind: 'formula-deleted';
  readonly coord: string;
  readonly source: string;
}

export interface ReviewFormulaModified {
  readonly kind: 'formula-modified';
  readonly coord: string;
  readonly oldSource: string;
  readonly newSource: string;
}

export type ReviewFormulaChange = ReviewFormulaAdded | ReviewFormulaDeleted | ReviewFormulaModified;

/** 一个 meta 键变化；`null` 表示这一边没有这个键（TOML 没有 null 值，不会与真值混淆）。 */
export interface ReviewMetaChange {
  readonly kind: 'meta-changed';
  readonly key: string;
  readonly oldValue: string | null;
  readonly newValue: string | null;
}

/** 目录层面的动作：与 `SavePlan` 的三种结构动作同构（`to` 在 `.trash/` 下由保存时定名）。 */
export interface ReviewStructureChange {
  readonly kind: 'sheet-create' | 'sheet-rename' | 'sheet-trash';
  readonly sheet: string;
  /** 改名时的旧目录名；新建 / 删除为 `null` */
  readonly from: string | null;
  /** 改名时的新目录名；新建时为目录名；删除为 `null`（目标在保存时由 `.trash/` 分配） */
  readonly to: string | null;
}

export type ReviewChange =
  ReviewDataChange | ReviewStyleChange | ReviewFormulaChange | ReviewMetaChange;

export type ReviewFileName = 'data.tsv' | 'style.css' | 'formula.tsv' | 'meta.toml';

export interface ReviewFileChanges {
  readonly file: ReviewFileName;
  readonly changes: readonly ReviewChange[];
}

/** 按 sheet 分组：目录动作（最多一个）+ 该表各受管文件的改动（只含非空文件）。 */
export interface ReviewSheetChanges {
  readonly sheet: string;
  readonly structure: ReviewStructureChange | null;
  readonly files: readonly ReviewFileChanges[];
}

export interface ReviewModel {
  /** 算这份模型时的 revision（只用于报告） */
  readonly revision: number;
  readonly sheets: readonly ReviewSheetChanges[];
  /** 全部改动条数（含被截断的） */
  readonly total: number;
  /** 模型里实际带出的条数（≤ limit） */
  readonly shown: number;
  /** 因为超过上限而没有带出的条数 */
  readonly hidden: number;
  readonly limit: number;
  readonly truncated: boolean;
}
