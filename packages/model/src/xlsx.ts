/**
 * xlsx 导入的词汇。
 *
 * 子集很窄：分页 + 单元格值。样式、主题色、公式旁路、导出都在别处。
 */
import type { SheetData } from './cell.js';

/** 不进子集的特性。未知的、没见过的都不许临时加，先扩这张表。 */
export type DiscardFeature =
  | '合并单元格'
  | '条件格式'
  | '数据验证'
  | '批注'
  | '图片'
  | '图表'
  | '隐藏 sheet'
  | '日期/时间'
  | '布尔值'
  | '错误值'
  | '公式';

/**
 * 一条丢弃报告：按 sheet × 特性聚合，不是一个格子一条。
 *
 * 真实表里同一类特性可能出现几百次，逐格上报会让报告变成垃圾。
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
}

/**
 * 导入结果。
 *
 * 不造 Project：没有 index.sd / meta 语义，写盘是下一轮的事。
 */
export interface ImportResult {
  readonly sheets: readonly ImportedSheet[];
  readonly discards: readonly DiscardItem[];
}
