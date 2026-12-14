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

/**
 * 一条规则在**原文**里的区间。`parseStyleCss` 交出来，是"就地改这条规则"的唯一权威。
 *
 * 偏移是传给 `parseStyleCss` 的那个字符串（含 BOM 时含 BOM：首条规则的 `start` 会跳过它）的
 * UTF-16 偏移。四个位置的写法：
 *
 * - `start`：选择器第一个字符（跳过前导空白与块注释）；
 * - `end`：闭括号 `}` 之后**一个字符的位置**（`}` 属于规则，其后一个字符不属于）；
 *   不包含 `}` 之后的空白、注释与行终符。
 * - `bodyStart` / `bodyEnd`：`{` 与 `}` 之间的区间（不含两个括号本身）。
 *   改 decl 只替换 `[bodyStart, bodyEnd)` 里被 trim 掉空白后的那一段。
 *
 * 为什么不让调用方自己扫：解析器剥注释时把注释字符换成了等长空格，偏移看着能对齐，
 * 但那是实现细节，不是承诺。span 由解析器直接给出，调用方不必做任何推断。
 */
export interface RuleSpan {
  readonly start: number;
  readonly end: number;
  readonly bodyStart: number;
  readonly bodyEnd: number;
}

/** 解析出来的规则：`selector` / `decl` 加上它在原文里的区间。 */
export interface ParsedStyleRule extends StyleRule {
  readonly span: RuleSpan;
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
  readonly rules: readonly ParsedStyleRule[];
  readonly issues: readonly DataIssue[];
}

/**
 * 表的数据范围，检查层用来判 selector 是否越界。
 *
 * 两个轴在文件里的地位**不对称**，这决定了"末尾加行 / 加列"只能是两种东西：
 * - **行**：一条物理行 = 一行数据，空行就是它的行终符（spec 02 §3）。加一行空行真的换了字节，
 *   能保存、能重新读回来，所以是一次数据改动。
 * - **列**：列数 = 全文件最大列数，而行末空单元格写出时一律省略（spec 02 §8.1）。
 *   所以"某列存在但全空"在 `data.tsv` 里**无法表达**：谁也没有内容，也就没有那一格。
 *   列只随内容出现，因此加列只可能先在界面上腾出位置，等真的写进内容才落到文件。
 */
export interface SheetExtent {
  readonly rows: number;
  readonly cols: number;
}

/* ------------------------------------------------------------------ 层叠结果 */

/** 单元格属性键（列 / 行 / 矩形三种选择器都能用）。 */
export type CellStyleKey =
  | 'bold'
  | 'italic'
  | 'underline'
  | 'strike'
  | 'wrap'
  | 'size'
  | 'color'
  | 'bg'
  | 'align'
  | 'valign';

/**
 * 一个格子叠层后的最终属性（spec 03 §5 的三态）：
 *
 * - 属性**不在对象上** = 没有任何规则提到它（`undefined`）；
 * - `null` = 显式取消（`bold: false` / `size: auto` / `bg: none`）；
 * - 具体值 = 设上。
 *
 * 取消值与"没提"在渲染上都是默认外观，但语义不同：下一轮样式编辑靠它区分
 * "这里不要加粗"与"这里没人管"。所以取消值必须留在结果里，不能折叠成缺省。
 */
export interface ResolvedCellStyle {
  readonly bold?: boolean | null;
  readonly italic?: boolean | null;
  readonly underline?: boolean | null;
  readonly strike?: boolean | null;
  readonly wrap?: boolean | null;
  readonly size?: number | null;
  readonly color?: string | null;
  readonly bg?: string | null;
  readonly align?: AlignValue | null;
  readonly valign?: ValignValue | null;
}

/** 一列叠层后的最终行列属性：同样保留三态（缺省 / `null` 取消 / 具体值）。 */
export interface ResolvedColumnStyle {
  readonly width?: number | null;
  readonly hidden?: boolean | null;
}

export interface ResolvedRowStyle {
  readonly height?: number | null;
  readonly hidden?: boolean | null;
}

/**
 * 一张表把所有 `style.css` 规则按属性层叠之后的最终状态。
 *
 * `cells` 只出现在规则里被提到过的格子（含显式取消的格子），key 是 `row:col`（0 起算）。
 * 渲染层只吃这份结果，不遍历规则数组；规则解析与层叠在格式层的纯函数里算完。
 */
export interface ResolvedSheetStyle {
  readonly rows: number;
  readonly columns: number;
  readonly columnStyles: readonly ResolvedColumnStyle[];
  readonly rowStyles: readonly ResolvedRowStyle[];
  readonly cells: Readonly<Record<string, ResolvedCellStyle>>;
}
