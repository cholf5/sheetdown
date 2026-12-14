/**
 * `data.tsv` 的行级 patch 计划，以及"行是不是同一行"的语义比较。
 *
 * 与 `patch.ts` 的分工：`patch.ts` 只认字符与区间（切行、拼 splice、应用 splice），
 * 不知道单元格是什么；这里认行与单元格（哪些行脏、写下去读回来对不对）。
 *
 * 自检（verifyPatch）是**内部不变式**，不是诊断：
 * - 我们改过的行读回来必须等于快照；
 * - 没碰的行读回来必须等于 `parse(base)`。
 * 任一不成立说明 patch 构造错了，写下去就是损坏文件——调用方（Document）应当抛错而不是继续保存，
 * 更不该把它降级成一条 issue。
 */
import { parseTsv, serializeRow } from '@sheetdown/codec';
import type { Cell, SheetData, Splice } from '@sheetdown/model';
import { EMPTY_CELL, isEmptyCell } from '@sheetdown/model';
import { appendSplices, applySplices, replaceLineSplice, scanLines } from './patch.js';

/** 行末空单元格不是语义（spec 02 §8.1），比较前一律裁掉。 */
export function trimRow(row: readonly Cell[] | undefined): readonly Cell[] {
  if (row === undefined) return [];
  let end = row.length;
  while (end > 0 && isEmptyCell(row[end - 1] as Cell)) end -= 1;
  return end === row.length ? row : row.slice(0, end);
}

export function cellsEqual(left: Cell | undefined, right: Cell | undefined): boolean {
  const a = left ?? EMPTY_CELL;
  const b = right ?? EMPTY_CELL;
  if (a.kind === 'text' && b.kind === 'text') return a.value === b.value;
  if (a.kind === 'number' && b.kind === 'number') return a.literal === b.literal;
  return false;
}

export function rowsEqual(
  left: readonly Cell[] | undefined,
  right: readonly Cell[] | undefined,
): boolean {
  const a = trimRow(left);
  const b = trimRow(right);
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (!cellsEqual(a[index], b[index])) return false;
  }
  return true;
}

/** 有差别的物理行号（0 起算）。patch 的单位是整行，所以只算到行。 */
export function dirtyRows(target: SheetData, base: SheetData): number[] {
  const count = Math.max(target.length, base.length);
  const rows: number[] = [];
  for (let row = 0; row < count; row += 1) {
    if (!rowsEqual(target[row], base[row])) rows.push(row);
  }
  return rows;
}

export interface DataPatch {
  readonly splices: readonly Splice[];
  readonly text: string;
  /** 非空 = patch 自检失败（内部不变式被破坏），调用方必须抛错、不得写盘 */
  readonly problems: readonly string[];
}

/**
 * 自检：把写出的字节解析回来逐行比。
 *
 * 注意这里**不**把"解析出 error"当自检失败：base 里本来就有的病（比如未触碰行里的非法转义）
 * 该由保存前的 `sd check` 闸门拦住并给出诊断码；自检只回答"patch 是不是按计划落到了行上"。
 */
function verifyPatch(
  baseRows: SheetData,
  nextText: string,
  targetRows: SheetData,
  dirty: ReadonlySet<number>,
): string[] {
  const parsed = parseTsv(nextText);
  const problems: string[] = [];

  const count = Math.max(baseRows.length, targetRows.length, parsed.data.length);
  for (let row = 0; row < count; row += 1) {
    const expected = dirty.has(row) ? targetRows[row] : baseRows[row];
    if (!rowsEqual(parsed.data[row], expected)) {
      const which = dirty.has(row) ? '我们改的行' : '未触碰的行';
      problems.push(`第 ${row + 1} 行（${which}）读回来不是期望值。`);
      if (problems.length >= 3) break;
    }
  }
  return problems;
}

/**
 * 在 `base`（保存时重读的磁盘文本）上构造 patch。
 *
 * - dirty 行 → 只替换该行的 **content**，行终符不动；
 * - 新增行（行号 ≥ base 的行数）→ 按原文件的行终符习惯追加；中间的空行也要补出来，
 *   否则后面的行会错位（行号就是物理行号）。
 */
export function planDataPatch(
  base: string,
  baseRows: SheetData,
  targetRows: SheetData,
  dirty: readonly number[],
): DataPatch {
  const lines = scanLines(base);
  const splices: Splice[] = [];
  const appended: string[] = [];
  let appendedAt = lines.length;

  for (const row of dirty) {
    if (row < lines.length) {
      splices.push(replaceLineSplice(lines, row, serializeRow(targetRows[row] ?? [])));
      continue;
    }
    if (row < appendedAt) continue;
    for (let index = appendedAt; index <= row; index += 1) {
      appended.push(serializeRow(targetRows[index] ?? []));
    }
    appendedAt = row + 1;
  }

  if (appended.length > 0) splices.push(...appendSplices(base, lines, appended));

  const text = applySplices(base, splices);
  return {
    splices,
    text,
    problems: verifyPatch(baseRows, text, targetRows, new Set(dirty)),
  };
}
