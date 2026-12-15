/**
 * 工具栏的**状态反射**：当前选区里生效的样式是什么，好让按钮显示按下 / 未按下 / 混合。
 *
 * 这是一层纯计算，不碰 Univer、不碰 DOM：
 * - 输入是主进程算好的层叠结果（`Grid.cellStyles`，三态：没提到 / `null` 取消 / 具体值）；
 * - 输出按属性**统一**才算生效：选区里有的格加粗、有的格没加粗 → `'mixed'`，不拿左上格冒充；
 * - 只对单元格 / 矩形选区有意义：整行 / 整列 / 整表选区下样式命令本来就拒绝（spec 03），
 *   这里返回 `applicable: false`，按钮整组置灰。
 *
 * 取消值（`bold: false`）与"没提到"在**显示**上都是默认外观，所以布尔属性只看 `=== true`；
 * 但字号 / 颜色 / 对齐的取消值（`size: auto` 等）就是默认档，按默认值参与比较。
 */
import {
  type AlignValue,
  MAX_FONT_SIZE_PT,
  MIN_FONT_SIZE_PT,
  type ResolvedCellStyle,
  type ValignValue,
} from '@sheetdown/model';
import type { StyleSelection } from './grid-style';

/** 三态：统一按下 / 统一未按下 / 选区里不一致。 */
export type TriState = true | false | 'mixed';

/** 字号在未显式设置时的显示值（与工具栏输入框原来的默认值一致）。 */
export const DEFAULT_FONT_SIZE_PT = 12;

/** 有值且统一时是具体值；`mixed` 时 `value` 为 `null`。 */
export interface UniformValue<T> {
  readonly value: T | null;
  readonly mixed: boolean;
}

export interface ToolbarSizeState extends UniformValue<number> {
  /** 左上格的生效字号（没设置就是默认）：字号加减以它为基准，与右键菜单命令同口径。 */
  readonly base: number;
}

export interface ToolbarStyleState {
  /** 选区能不能用样式命令（单元格 / 矩形）；`false` 时整组样式按钮置灰。 */
  readonly applicable: boolean;
  readonly bold: TriState;
  readonly italic: TriState;
  readonly underline: TriState;
  readonly strike: TriState;
  readonly wrap: TriState;
  readonly size: ToolbarSizeState;
  readonly color: UniformValue<string>;
  readonly bg: UniformValue<string>;
  readonly align: UniformValue<AlignValue>;
  readonly valign: UniformValue<ValignValue>;
}

const BOOLEAN_KEYS = ['bold', 'italic', 'underline', 'strike', 'wrap'] as const;

/** 字体色的几档预设：日常能分得清、又不至于调出一片看不出差别的深色。 */
export const FONT_COLORS = [
  '#111827',
  '#C00000',
  '#ED7D31',
  '#548235',
  '#2F5597',
  '#7030A0',
] as const;

/** 背景色的几档预设：都是浅色，黑字压上去仍然清楚。 */
export const BG_COLORS = [
  '#FFF2CC',
  '#E2EFDA',
  '#DDEBF7',
  '#FCE4E4',
  '#EDEDED',
  '#D9E2F3',
] as const;

function disabledState(): ToolbarStyleState {
  return {
    applicable: false,
    bold: false,
    italic: false,
    underline: false,
    strike: false,
    wrap: false,
    size: { value: DEFAULT_FONT_SIZE_PT, base: DEFAULT_FONT_SIZE_PT, mixed: false },
    color: { value: null, mixed: false },
    bg: { value: null, mixed: false },
    align: { value: null, mixed: false },
    valign: { value: null, mixed: false },
  };
}

export const DISABLED_TOOLBAR_STATE: ToolbarStyleState = disabledState();

function triState(values: readonly boolean[]): TriState {
  let sawTrue = false;
  let sawFalse = false;
  for (const value of values) {
    if (value) sawTrue = true;
    else sawFalse = true;
    if (sawTrue && sawFalse) return 'mixed';
  }
  return sawTrue;
}

function uniform<T>(values: readonly (T | null)[]): UniformValue<T> {
  const first = values[0];
  if (first === undefined) return { value: null, mixed: false };
  for (const value of values) {
    if (value !== first) return { value: null, mixed: true };
  }
  return { value: first, mixed: false };
}

function parseKey(key: string): { row: number; col: number } | null {
  const separator = key.indexOf(':');
  if (separator <= 0) return null;
  const row = Number(key.slice(0, separator));
  const col = Number(key.slice(separator + 1));
  if (!Number.isInteger(row) || !Number.isInteger(col)) return null;
  return { row, col };
}

/**
 * `cellStyles` 是层叠后的稀疏表（只收"被规则提到过"的格）。选区里没被提到的格按默认样式算，
 * 所以不能只看表里有的那几格——`area > matched` 就说明还有默认格参与比较。
 */
export function toolbarStateOf(
  cellStyles: Readonly<Record<string, ResolvedCellStyle>>,
  selection: StyleSelection | null,
): ToolbarStyleState {
  if (selection === null || selection.kind !== 'cells') return DISABLED_TOOLBAR_STATE;
  const rows = Math.max(0, selection.rows);
  const cols = Math.max(0, selection.cols);
  if (rows < 1 || cols < 1) return DISABLED_TOOLBAR_STATE;

  const endRow = selection.row + rows;
  const endCol = selection.col + cols;
  const matched: ResolvedCellStyle[] = [];
  for (const [key, style] of Object.entries(cellStyles)) {
    const cell = parseKey(key);
    if (cell === null) continue;
    if (cell.row < selection.row || cell.row >= endRow) continue;
    if (cell.col < selection.col || cell.col >= endCol) continue;
    matched.push(style);
  }
  const hasUnstyled = rows * cols > matched.length;

  const booleans = {} as Record<(typeof BOOLEAN_KEYS)[number], readonly boolean[]>;
  for (const key of BOOLEAN_KEYS) {
    const values = matched.map((style) => style[key] === true);
    if (hasUnstyled) values.push(false);
    booleans[key] = values;
  }

  const topLeft = cellStyles[`${selection.row}:${selection.col}`];
  const base = topLeft?.size ?? DEFAULT_FONT_SIZE_PT;

  const sizes = matched.map((style) => style.size ?? DEFAULT_FONT_SIZE_PT);
  if (hasUnstyled) sizes.push(DEFAULT_FONT_SIZE_PT);
  const sizeUniform = uniform(sizes);

  const colors = matched.map((style) => style.color ?? null);
  if (hasUnstyled) colors.push(null);

  const backgrounds = matched.map((style) => style.bg ?? null);
  if (hasUnstyled) backgrounds.push(null);

  const aligns = matched.map((style) => style.align ?? null);
  if (hasUnstyled) aligns.push(null);

  const valigns = matched.map((style) => style.valign ?? null);
  if (hasUnstyled) valigns.push(null);

  return {
    applicable: true,
    bold: triState(booleans.bold),
    italic: triState(booleans.italic),
    underline: triState(booleans.underline),
    strike: triState(booleans.strike),
    wrap: triState(booleans.wrap),
    size: { ...sizeUniform, base },
    color: uniform(colors),
    bg: uniform(backgrounds),
    align: uniform(aligns),
    valign: uniform(valigns),
  };
}

/** 字号加减：夹在 spec 03 的合法区间里；已经到边界就返回 `null`（按钮置灰）。 */
export function steppedFontSize(base: number, step: 1 | -1): number | null {
  const next = Math.round(base) + step;
  if (next < MIN_FONT_SIZE_PT || next > MAX_FONT_SIZE_PT) return null;
  return next;
}
