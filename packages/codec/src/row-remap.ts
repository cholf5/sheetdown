/**
 * 行插入 / 删除的重映射原语：样式选择器的行维度 + 公式 A1 引用的行维度走同一套区间规则。
 *
 * 坐标口径：
 * - 事务的 `at` / `count` 与 `SheetData` 一致，`at` 从 **0** 起算，插入的新行落在 `[at, at+count)`；
 * - 这里的区间（`RowInterval`）统一是 **0 起算、闭区间** `[from, to]`；
 * - 选择器与 A1 记法里的行号是 1 起算，调用方负责减 1 / 加 1（只在边界处做一次）。
 *
 * 插入：
 * - 区间完全在插入点上方（`to < at`）→ 不动；
 * - 区间整体在插入点下方（`from >= at`）→ 整体下移 `count`；
 * - 跨过插入点（`from < at <= to`）→ 终点增长 `count`（Excel 行为）。
 *
 * 删除 `[at, at+count)`：
 * - 完全在上方 → 不动；
 * - 完全在下方 → 上移 `count`；
 * - 完全被删（`from >= at && to < at+count`）→ 丢掉（返回 `null`）；
 * - 部分重叠 → 收缩：左侧被削到 `at-1`，右侧起点拉到 `at`，包住整段删除的缩掉 `count`。
 */
import type { Selector } from '@sheetdown/model';
import { colName, MAX_COLUMNS, MAX_ROWS } from '@sheetdown/model';
import { parseSelector } from './selector.js';

export interface RowInterval {
  /** 0 起算、闭区间 */
  readonly from: number;
  readonly to: number;
}

export type RowEdit =
  | { readonly kind: 'insert'; readonly at: number; readonly count: number }
  | { readonly kind: 'delete'; readonly at: number; readonly count: number };

export function remapRowIntervalOnInsert(
  interval: RowInterval,
  at: number,
  count: number,
): RowInterval {
  if (interval.to < at) return interval;
  if (interval.from >= at) {
    return { from: interval.from + count, to: interval.to + count };
  }
  return { from: interval.from, to: interval.to + count };
}

export function remapRowIntervalOnDelete(
  interval: RowInterval,
  at: number,
  count: number,
): RowInterval | null {
  const end = at + count; // 被删区间 [at, end)
  if (interval.to < at) return interval;
  if (interval.from >= end) {
    return { from: interval.from - count, to: interval.to - count };
  }
  if (interval.from >= at && interval.to < end) return null; // 完全被删
  if (interval.from < at && interval.to >= end) {
    return { from: interval.from, to: interval.to - count }; // 包住整段删除
  }
  if (interval.from < at) {
    // 左侧重叠：右端落在被删区间里
    return { from: interval.from, to: at - 1 };
  }
  // 右侧重叠：起点落在被删区间里（且终点在删除区间之后）
  return { from: at, to: interval.to - count };
}

export function remapRowInterval(interval: RowInterval, edit: RowEdit): RowInterval | null {
  return edit.kind === 'insert'
    ? remapRowIntervalOnInsert(interval, edit.at, edit.count)
    : remapRowIntervalOnDelete(interval, edit.at, edit.count);
}

/**
 * 解析结果 → 规范选择器字串。
 *
 * - `rect`：单格写 `B2`，区间写 `A1:D2`（保留 `single` 判据）；
 * - `row`：永远写显式两端 `2:4`（spec 03：读宽容的 `34`，写唯一形态）；
 * - `col`：`A:A` / `A:C`。
 */
export function serializeSelector(selector: Selector): string {
  if (selector.kind === 'row') return `${selector.from}:${selector.to}`;
  if (selector.kind === 'col') return `${colName(selector.from)}:${colName(selector.to)}`;
  const from = `${colName(selector.from.col)}${selector.from.row}`;
  if (selector.single) return from;
  return `${from}:${colName(selector.to.col)}${selector.to.row}`;
}

export type SelectorRemapResult =
  | {
      readonly ok: true /** `null` = 整条规则被删除（区间完全落在被删行里） */;
      readonly selector: string | null;
    }
  | { readonly ok: false; readonly message: string };

/**
 * 把样式选择器按行编辑重映射。纯列选择器原样返回（连字串都不变）。
 */
export function remapSelectorForRowEdit(selectorText: string, edit: RowEdit): SelectorRemapResult {
  const parsed = parseSelector(selectorText);
  if (parsed.issue !== null || parsed.selector === null) {
    return {
      ok: false,
      message: `无法重映射选择器 ${selectorText}：${parsed.issue?.message ?? '无法解析'}`,
    };
  }
  const selector = parsed.selector;
  if (selector.kind === 'col') return { ok: true, selector: selectorText };

  if (selector.kind === 'row') {
    const remapped = remapRowInterval({ from: selector.from - 1, to: selector.to - 1 }, edit);
    if (remapped === null) return { ok: true, selector: null };
    if (remapped.to >= MAX_ROWS) {
      return {
        ok: false,
        message: `重映射后的选择器 ${selectorText} 超出 Excel 行上限（${MAX_ROWS}）。`,
      };
    }
    return {
      ok: true,
      selector: serializeSelector({
        kind: 'row',
        from: remapped.from + 1,
        to: remapped.to + 1,
      }),
    };
  }

  const remapped = remapRowInterval({ from: selector.from.row - 1, to: selector.to.row - 1 }, edit);
  if (remapped === null) return { ok: true, selector: null };
  if (remapped.to >= MAX_ROWS) {
    return {
      ok: false,
      message: `重映射后的选择器 ${selectorText} 超出 Excel 行上限（${MAX_ROWS}）。`,
    };
  }
  return {
    ok: true,
    selector: serializeSelector({
      kind: 'rect',
      from: { row: remapped.from + 1, col: selector.from.col },
      to: { row: remapped.to + 1, col: selector.to.col },
      single: selector.single && remapped.from === remapped.to,
    }),
  };
}

/**
 * 把样式选择器按列编辑重映射。纯行选择器原样返回（连字串都不变）；
 * 列选择器与矩形只改列维度，与行那边共用同一张区间规则表。
 */
export function remapSelectorForColEdit(selectorText: string, edit: RowEdit): SelectorRemapResult {
  const parsed = parseSelector(selectorText);
  if (parsed.issue !== null || parsed.selector === null) {
    return {
      ok: false,
      message: `无法重映射选择器 ${selectorText}：${parsed.issue?.message ?? '无法解析'}`,
    };
  }
  const selector = parsed.selector;
  if (selector.kind === 'row') return { ok: true, selector: selectorText };

  if (selector.kind === 'col') {
    const remapped = remapRowInterval({ from: selector.from - 1, to: selector.to - 1 }, edit);
    if (remapped === null) return { ok: true, selector: null };
    if (remapped.to >= MAX_COLUMNS) {
      return {
        ok: false,
        message: `重映射后的选择器 ${selectorText} 超出 Excel 列上限（${MAX_COLUMNS}）。`,
      };
    }
    return {
      ok: true,
      selector: serializeSelector({
        kind: 'col',
        from: remapped.from + 1,
        to: remapped.to + 1,
      }),
    };
  }

  const remapped = remapRowInterval({ from: selector.from.col - 1, to: selector.to.col - 1 }, edit);
  if (remapped === null) return { ok: true, selector: null };
  if (remapped.to >= MAX_COLUMNS) {
    return {
      ok: false,
      message: `重映射后的选择器 ${selectorText} 超出 Excel 列上限（${MAX_COLUMNS}）。`,
    };
  }
  return {
    ok: true,
    selector: serializeSelector({
      kind: 'rect',
      from: { row: selector.from.row, col: remapped.from + 1 },
      to: { row: selector.to.row, col: remapped.to + 1 },
      single: selector.single,
    }),
  };
}

/**
 * 按列排序时样式选择器的行维度重映射。
 *
 * 排序是一个**行置换**：范围内的行按 `order` 重排，范围外的行不动。一个选择器覆盖的行
 * 可能因此变成若干段不连续的行——这时只能拆成多条选择器（同一份 decl），否则样式会留在
 * 错的行上。规则：
 *
 * - 列选择器（`A:C`）与排序无关，原文返回；
 * - 选择器覆盖的**行集合**在置换后仍是同一集合 → 原文返回（全范围覆盖的规则不动，
 *   逐字节保留，包括 `34` 这种写法）；
 * - 否则把映射后的行按**升序**合并成连续段，每段一条选择器；最坏情况是一行一条；
 * - 单格矩形保持单格写法（`B2` → `B7`），区间保持区间写法。
 *
 * `order` 是绝对行号（0 起算）的一个排列，必须恰好覆盖 `[at, at + count)`。
 */
export interface RowSortMapping {
  readonly at: number;
  readonly count: number;
  readonly order: readonly number[];
}

/** 成功时至少一条；恰好等于原文说明这一条规则不用动。 */
export type SelectorSortResult =
  | { readonly ok: true; readonly selectors: readonly string[] }
  | { readonly ok: false; readonly message: string };

export function remapSelectorsForRowSort(
  selectorText: string,
  mapping: RowSortMapping,
): SelectorSortResult {
  const parsed = parseSelector(selectorText);
  if (parsed.issue !== null || parsed.selector === null) {
    return {
      ok: false,
      message: `无法重映射选择器 ${selectorText}：${parsed.issue?.message ?? '无法解析'}`,
    };
  }
  const selector = parsed.selector;
  if (selector.kind === 'col') return { ok: true, selectors: [selectorText] };

  const from = selector.kind === 'row' ? selector.from - 1 : selector.from.row - 1;
  const to = selector.kind === 'row' ? selector.to - 1 : selector.to.row - 1;
  const end = mapping.at + mapping.count;
  const targetOf = new Map<number, number>();
  for (let position = 0; position < mapping.order.length; position += 1) {
    targetOf.set(mapping.order[position] as number, mapping.at + position);
  }

  const mapped: number[] = [];
  for (let row = from; row <= to; row += 1) {
    const target = row >= mapping.at && row < end ? targetOf.get(row) : row;
    if (target === undefined) {
      return {
        ok: false,
        message: `排序顺序没有覆盖第 ${row + 1} 行，无法重映射选择器 ${selectorText}。`,
      };
    }
    mapped.push(target);
  }

  // 集合不变 → 规则原样保留（逐字节，不把 `34` 改写成 `34:34`）。
  const unique = [...new Set(mapped)].sort((a, b) => a - b);
  const original = Array.from({ length: to - from + 1 }, (_, index) => from + index);
  if (unique.length === original.length && unique.every((row, index) => row === original[index])) {
    return { ok: true, selectors: [selectorText] };
  }

  const runs: { from: number; to: number }[] = [];
  for (const row of unique) {
    const last = runs[runs.length - 1];
    if (last !== undefined && row === last.to + 1) last.to = row;
    else runs.push({ from: row, to: row });
  }
  if (runs.some((run) => run.to >= MAX_ROWS)) {
    return {
      ok: false,
      message: `重映射后的选择器 ${selectorText} 超出 Excel 行上限（${MAX_ROWS}）。`,
    };
  }

  if (selector.kind === 'row') {
    return {
      ok: true,
      selectors: runs.map((run) =>
        serializeSelector({ kind: 'row', from: run.from + 1, to: run.to + 1 }),
      ),
    };
  }
  return {
    ok: true,
    selectors: runs.map((run) =>
      serializeSelector({
        kind: 'rect',
        from: { row: run.from + 1, col: selector.from.col },
        to: { row: run.to + 1, col: selector.to.col },
        single: selector.single && run.from === run.to,
      }),
    ),
  };
}

/** 列上限的再导出判据（测试用）：解析器与公式引用共用同一份 `MAX_COLUMNS`。 */
export { MAX_COLUMNS, MAX_ROWS };
