/**
 * xlsx 导入的词汇。
 *
 * 子集很窄：分页 + 单元格值。样式、主题色、公式旁路、导出都在别处。
 */
import type { SheetData } from './cell.js';
import type { FormulaCell } from './formula.js';

/** 不进子集的特性。未知的、没见过的都不许临时加，先扩这张表。 */
export type DiscardFeature =
  | '合并单元格'
  | '条件格式'
  | '数据验证'
  | '批注'
  | '图片'
  | '图表'
  | '隐藏 sheet'
  | '样式'
  | '布尔值'
  | '错误值'
  | '超大数值'
  | '共享公式'
  | '数组公式';

/**
 * 一条丢弃报告：按 sheet × 特性聚合，不是一个格子一条。
 *
 * 真实表里同一类特性可能出现几百次，逐格上报会让报告变成垃圾。
 *
 * `样式` 是“带样式的 sheet 才报一条”：字体/颜色/填充/边框/对齐、非 General 的 numFmt
 * （百分比、日期格式化都算）、显式列宽行高。日期降级成文本也归在这一条里，不再单独报——
 * 同一个格子报两次比不报还糟。
 */
export interface DiscardItem {
  readonly sheet: string;
  readonly feature: DiscardFeature;
  /** 首个出现位置：`Sheet2!B4`，或 sheet 级特性的 sheet 名 */
  readonly location: string;
  /** 共 N 处，首个在 … */
  readonly detail: string;
  readonly count: number;
}

/** 一张导进来的 sheet：内存里的行，不写盘。 */
export interface ImportedSheet {
  readonly name: string;
  readonly rows: SheetData;
  /** 公式原文（带 =）+ 坐标；值仍然是 Excel 最后的缓存值，我们不做求值 */
  readonly formulas: readonly FormulaCell[];
  /**
   * xlsx 里的冻结窗格（显式带 `frozen` 视图且至少一个方向大于 0）。
   *
   * 新建导入（`writeWorkbook`）**不写**它——spec/04 的口径是导入不做冻结；
   * 只有「更新已有 workbook」用它判断"xlsx 是否明确带了冻结"。
   */
  readonly freeze?: { readonly rows: number; readonly cols: number };
}

/**
 * 导入结果。
 *
 * 不造 Project：没有 index.sd / meta 语义，写盘是下一轮的事。
 */
/**
 * 导入被拒（不是数据问题，是容量/形状问题）。
 *
 * 拒就是不导，不做静默截断：截断后的表看起来正常，错在哪没人查得到。
 */
export type ImportRejectReason =
  | 'file-too-large'
  | 'uncompressed-too-large'
  | 'too-many-sheets'
  | 'sheet-too-large'
  | 'too-many-cells';

export class XlsxImportError extends Error {
  readonly reason: ImportRejectReason;

  constructor(reason: ImportRejectReason, message: string) {
    super(message);
    this.name = 'XlsxImportError';
    this.reason = reason;
  }
}

/** 导出被拒：sheet 名不合 Excel 规则，或者值写不进去。 */
export type ExportRejectReason = 'invalid-sheet-name' | 'duplicate-sheet-name' | 'invalid-value';

export class XlsxExportError extends Error {
  readonly reason: ExportRejectReason;

  constructor(reason: ExportRejectReason, message: string) {
    super(message);
    this.name = 'XlsxExportError';
    this.reason = reason;
  }
}

export interface ExportSheetInput {
  /** 直接用作 Excel 表名：超过 31 字符或含 []:*?/\ 的，导出时直接报错，不改名 */
  readonly name: string;
  readonly rows: SheetData;
  /** 公式旁路：坐标 + 带 = 的原文；值仍然来自 rows */
  readonly formulas?: readonly FormulaCell[];
  /** 冻结前 N 行 / N 列 */
  readonly freeze?: { readonly rows: number; readonly cols: number };
  /** 每列宽（像素），null 表示不写 */
  readonly columnWidths?: readonly (number | null)[];
  /** 每行高（像素），null 表示不写 */
  readonly rowHeights?: readonly (number | null)[];
}

export interface ExportInput {
  readonly sheets: readonly ExportSheetInput[];
}

export interface ImportResult {
  readonly sheets: readonly ImportedSheet[];
  readonly discards: readonly DiscardItem[];
}
