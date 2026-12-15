/**
 * 按列排序：渲染层这一半的纯函数——选区 → 排序目标、公式引用预检、一笔 `rows.sort` 事务。
 *
 * 比较规则与引擎共用 `@sheetdown/model` 的 `sortRowRange`：渲染层算出的 `sequence` / `basis`
 * 会原样写进 op，Document 再用同一份快照重算并逐项核对；对不上就整笔拒绝。
 *
 * 引用预检也在这里：排序**不重写引用**（与 Excel 一致），所以发事务之前必须把"范围外的公式
 * 引用了被排序的行"这件事说给用户。这里只产出报告，确认框与是否继续由 `App` 决定。
 */
import { scanFormulaReferences } from '@sheetdown/codec';
import {
  colName,
  type SheetSnapshot,
  type SortBasis,
  type SortDirection,
  sortRowRange,
  type Transaction,
} from '@sheetdown/model';
import type { StyleSelection } from './grid-style';

/** 一次排序的落点：第 0 行（表头）永远不动，数据行从第 1 行（0 起算）开始。 */
export interface SortTarget {
  readonly sheet: string;
  readonly at: number;
  readonly count: number;
  readonly col: number;
  readonly direction: SortDirection;
  readonly basis: SortBasis;
  /** 原绝对行号（0 起算），新顺序 */
  readonly sequence: readonly number[];
}

export type SortTargetResult =
  | { readonly ok: true; readonly target: SortTarget }
  | { readonly ok: false; readonly reason: 'no-selection' | 'not-enough-rows' };

/**
 * 选区 → 排序目标：按选区所在的列排序**整张表的数据行**（第 1 行起）。
 *
 * 整行 / 整表选区没有"哪一列"这回事，由调用方按 `selection.kind` 拦下；这里只处理
 * "没有选区"与"数据行少于 2 行"。
 */
export function sortTargetFor(
  sheet: SheetSnapshot,
  selection: StyleSelection | null,
  direction: SortDirection,
): SortTargetResult {
  if (selection === null) return { ok: false, reason: 'no-selection' };
  const count = sheet.extent.rows - 1;
  if (count < 2) return { ok: false, reason: 'not-enough-rows' };
  const result = sortRowRange(sheet.data, 1, count, selection.col, direction);
  return {
    ok: true,
    target: {
      sheet: sheet.dir,
      at: 1,
      count,
      col: selection.col,
      direction,
      basis: result.basis,
      sequence: result.order,
    },
  };
}

/** 一笔 `rows.sort` 事务：比较依据与实际顺序都带上，Document 用它核对。 */
export function sortTransaction(target: SortTarget): Transaction {
  return {
    ops: [
      {
        op: 'rows.sort',
        sheet: target.sheet,
        at: target.at,
        count: target.count,
        col: target.col,
        direction: target.direction,
        basis: target.basis,
        sequence: [...target.sequence],
      },
    ],
  };
}

/** 预检报告里的一条例子：`items!D4` 的 `=A2*10`（引用片段 `A2`）。 */
export interface SortReferenceExample {
  /** `表!坐标`（公式格自己） */
  readonly where: string;
  readonly source: string;
  /** 命中的引用原文（如 `A2` / `A2:A5`） */
  readonly reference: string;
}

export interface SortReferenceReport {
  /** 排序范围**之外**、引用了被排序行的公式格数量 */
  readonly count: number;
  /** 最多几条例子（确认框只列几个） */
  readonly examples: readonly SortReferenceExample[];
  /** 引用写法解析不了、因此无法判断是否受影响的公式格数量（范围之外） */
  readonly unparsedCount: number;
  readonly unparsedExamples: readonly SortReferenceExample[];
}

/**
 * 扫一遍所有公式，找出"排序范围之外、却引用了被排序行"的公式格。
 *
 * 与 Document 的提示同一口径（`sortReferenceWarning`）：
 * - 公式格自己在被排序的行里 → 跳过（它跟着行走，源不重写是 Excel 口径）；
 * - 整列引用（`A:A`）→ 不算：它指向整列，行换位不改变它指向哪一列；
 * - 认不出的写法 → 记进 `unparsedCount`（不知道引用了什么，也不静默说"没事"）；
 * - 计数单位是**公式格**，不是引用条数。
 */
export function sortReferenceReport(
  sheets: readonly SheetSnapshot[],
  target: SortTarget,
  limit = 5,
): SortReferenceReport {
  const from = target.at + 1; // 1 起算、闭区间
  const to = target.at + target.count;
  let count = 0;
  let unparsedCount = 0;
  const examples: SortReferenceExample[] = [];
  const unparsedExamples: SortReferenceExample[] = [];

  for (const sheet of sheets) {
    for (const formula of sheet.formulas) {
      const row0 = formula.coordinate.row - 1;
      if (sheet.dir === target.sheet && row0 >= target.at && row0 < target.at + target.count) {
        continue;
      }
      const scanned = scanFormulaReferences(formula.source);
      let hit: string | null = null;
      for (const reference of scanned.references) {
        if ((reference.sheet ?? sheet.dir) !== target.sheet) continue;
        if (reference.rowFrom === null || reference.rowTo === null) continue;
        if (reference.rowTo >= from && reference.rowFrom <= to) {
          hit = reference.text;
          break;
        }
      }
      const where = `${sheet.dir}!${colName(formula.coordinate.col)}${formula.coordinate.row}`;
      if (hit !== null) {
        count += 1;
        if (examples.length < limit)
          examples.push({ where, source: formula.source, reference: hit });
        continue;
      }
      if (scanned.problems.length > 0) {
        unparsedCount += 1;
        if (unparsedExamples.length < limit) {
          unparsedExamples.push({
            where,
            source: formula.source,
            reference: scanned.problems[0]?.message ?? '',
          });
        }
      }
    }
  }

  return { count, examples, unparsedCount, unparsedExamples };
}
