/**
 * `style.css` 的词汇与硬上限。
 *
 * 只借 CSS 的壳：一条规则一对大括号，没有 @ 规则、嵌套、逗号多选择器、变量、继承、伪类。
 */
import type { DataIssue } from './issue.js';

/** Excel 的列上限（XFD）。超限是非法，不是裁剪。 */
export const MAX_COLUMNS = 16384;
/** Excel 的行上限。 */
export const MAX_ROWS = 1048576;
/** 字号范围（磅，Excel 原生单位）。 */
export const MIN_FONT_SIZE_PT = 6;
export const MAX_FONT_SIZE_PT = 72;
/**
 * 列宽下限（像素）。12 是策略下限：小于 6px 换算后塔成 0，规则会静默消失；
 * 6–11px 也没意义。check 与将来的导出共用这一个常量。
 */
export const MIN_COLUMN_WIDTH_PX = 12;

export type SelectorKind = 'col' | 'row' | 'rect';

export interface ColumnRange {
  readonly kind: 'col';
  /** 1 起算的列号 */
  readonly from: number;
  readonly to: number;
}

export interface RowRange {
  readonly kind: 'row';
  /** 1 起算的行号 */
  readonly from: number;
  readonly to: number;
}

export interface CellPosition {
  readonly row: number;
  readonly col: number;
}

export interface RectRange {
  readonly kind: 'rect';
  readonly from: CellPosition;
  readonly to: CellPosition;
  /** 单格写法（如 `B3`）还是区间（`A1:D2`） */
  readonly single: boolean;
}

export type Selector = ColumnRange | RowRange | RectRange;

export type BooleanStyleKey = 'bold' | 'italic' | 'underline' | 'strike' | 'wrap' | 'hidden';
export type NumericStyleKey = 'size' | 'width' | 'height';
export type ColorStyleKey = 'color' | 'bg';
export type AlignStyleKey = 'align';
export type ValignStyleKey = 'valign';
export type StyleKey =
  BooleanStyleKey | NumericStyleKey | ColorStyleKey | AlignStyleKey | ValignStyleKey;

export type AlignValue = 'left' | 'center' | 'right';
export type ValignValue = 'top' | 'middle' | 'bottom';

/**
 * 一条属性声明。
 *
 * `null` 表示显式取消（`false` / `auto` / `none`）；"这条规则没提这个属性"由
 * **没有这条 decl** 表达，不是 `null`。两者混用会直接导致"取消不了样式"。
 */
export type Decl =
  | { readonly key: BooleanStyleKey; readonly value: boolean }
  | { readonly key: NumericStyleKey; readonly value: number | null }
  | { readonly key: ColorStyleKey; readonly value: string | null }
  | { readonly key: AlignStyleKey; readonly value: AlignValue | null }
  | { readonly key: ValignStyleKey; readonly value: ValignValue | null };

/** 一条样式规则：选择器与 decl 都保留原文（与 v2 一致，不提前拆成对象存进规则）。 */
export interface StyleRule {
  readonly selector: string;
  readonly decl: string;
}

export interface ParsedDecl {
  readonly decl: Decl | null;
  /** 解析失败时的诊断；成功为 `null` */
  readonly issue: DataIssue | null;
}

export interface ParsedSelector {
  readonly selector: Selector | null;
  /** 解析失败时的诊断；成功为 `null` */
  readonly issue: DataIssue | null;
}

export interface ParsedStyle {
  readonly rules: readonly StyleRule[];
  readonly issues: readonly DataIssue[];
}

/** 表的数据范围，检查层用来判 selector 是否越界。 */
export interface SheetExtent {
  readonly rows: number;
  readonly cols: number;
}
