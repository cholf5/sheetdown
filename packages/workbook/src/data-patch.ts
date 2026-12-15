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
import { applySplices, eolHabit, type LineSpan, scanLines } from './patch.js';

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
  // **行存在与否本身就是语义**：没有这一行 = 文件里没有那一份字节；
  // 有一个全空的行 = 一个行终符（spec 02 §3：`a\n\n` 是 2 行）。
  // 两者不能当相等，否则"末尾加一行空行"会静默不落盘（dirty 永远是 0）。
  if (left === undefined || right === undefined) return left === right;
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
 * `materialized` 是**这次 patch 自己造出来的行**（行号 ≥ 原文件行数的追加行，包括为了对上
 * 行号而补出来的中间空行）。它们不在 dirty 里，期望值却必须从快照拿：拿 `base` 比就永远误报。
 * 这个集合由 `planDataPatch` 边造边记，**不靠猜**（"base 里没有、快照里有" 也可能是别人删了一行）。
 *
 * 注意这里**不**把"解析出 error"当自检失败：base 里本来就有的病（比如未触碰行里的非法转义）
 * 该由保存前的 `sd check` 闸门拦住并给出诊断码；自检只回答"patch 是不是按计划落到了行上"。
 */
function verifyPatch(
  baseRows: SheetData,
  nextText: string,
  targetRows: SheetData,
  dirty: ReadonlySet<number>,
  materialized: ReadonlySet<number>,
): string[] {
  const parsed = parseTsv(nextText);
  const problems: string[] = [];

  const count = Math.max(baseRows.length, targetRows.length, parsed.data.length);
  for (let row = 0; row < count; row += 1) {
    // 我们改的行 / 我们自己补出来的行 → 快照值；其余 → base 值（缺失就是缺失）。
    const expected = dirty.has(row) || materialized.has(row) ? targetRows[row] : baseRows[row];
    if (!rowsEqual(parsed.data[row], expected)) {
      const which = dirty.has(row) ? '我们改的行' : '未触碰的行';
      problems.push(`第 ${row + 1} 行（${which}）读回来不是期望值。`);
      if (problems.length >= 3) break;
    }
  }
  return problems;
}

/** 一行的语义键：行末空单元格裁掉后逐格区分文本 / 数字。 */
function rowKey(row: readonly Cell[] | undefined): string {
  if (row === undefined) return '\u0000absent';
  const trimmed = trimRow(row);
  if (trimmed.length === 0) return '';
  const parts: string[] = [];
  for (const cell of trimmed) {
    if (cell.kind === 'text') parts.push(`t${cell.value.length}:${cell.value}`);
    else parts.push(`n:${cell.literal}`);
  }
  return parts.join('\u0001');
}

interface Match {
  readonly base: number;
  readonly target: number;
}

/** 两份行键序列的最短编辑对齐（公共前后缀 + 中段 Myers）。 */
function alignKeys(baseKeys: readonly string[], targetKeys: readonly string[]): Match[] {
  let prefix = 0;
  while (
    prefix < baseKeys.length &&
    prefix < targetKeys.length &&
    baseKeys[prefix] === targetKeys[prefix]
  ) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < baseKeys.length - prefix &&
    suffix < targetKeys.length - prefix &&
    baseKeys[baseKeys.length - 1 - suffix] === targetKeys[targetKeys.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const matches: Match[] = [];
  for (let index = 0; index < prefix; index += 1) matches.push({ base: index, target: index });

  const n = baseKeys.length - prefix - suffix;
  const m = targetKeys.length - prefix - suffix;
  if (n > 0 && m > 0) {
    const middle = myersMatches(
      baseKeys.slice(prefix, prefix + n),
      targetKeys.slice(prefix, prefix + m),
    );
    for (const match of middle) {
      matches.push({ base: prefix + match.base, target: prefix + match.target });
    }
  }

  for (let index = 0; index < suffix; index += 1) {
    matches.push({
      base: baseKeys.length - suffix + index,
      target: targetKeys.length - suffix + index,
    });
  }
  return matches;
}

/**
 * 纯比较用行对齐：按行语义键对齐两份行序列。
 * 审阅（`review.ts`）用它区分"新增 / 删除"与"修改"——插行不会把后面每一行都说成改了。
 */
export function alignRowSequences(
  baseRows: SheetData,
  targetRows: SheetData,
): readonly { readonly base: number; readonly target: number }[] {
  return alignKeys(
    baseRows.map((row) => rowKey(row)),
    targetRows.map((row) => rowKey(row)),
  );
}

/**
 * 行级对齐：**未碰过的行按同一个下标钉死**，其余（dirty）行在钉子之间的空隙里做 Myers 对齐。
 *
 * 为什么钉死：`dirtyRows` 只比较同一行号下的内容。普通的格编辑 / 插删行里，没碰过的行
 * 要么在本次保存中逐字节原样保留（外部改动吸收也靠它），要么整段平移；这两种都能用
 * "同下标 == 未碰过" 表达。**排序不一样**：整行换位之后，第 i 行还是我们碰过的（值来自别的行号），
 * 而某个下标恰好内容相同不代表它没参与换位。所以先把未碰过的下标钉成 `(i, i)` 锚点，
 * 再把锚点之间的 dirty 行单独对齐；这样无论行怎么置换，锚点外的字节不动、锚点内的行按目标
 * 重写，不会出现"保留了一条磁盘行、又漏掉一条目标行"的错位。
 */
function alignedRows(
  baseRows: SheetData,
  targetRows: SheetData,
  dirty: ReadonlySet<number>,
): Match[] {
  const baseKeys = baseRows.map((row) => rowKey(row));
  const targetKeys = targetRows.map((row) => rowKey(row));
  const matches: Match[] = [];
  const shared = Math.min(baseRows.length, targetRows.length);

  const alignGap = (
    baseFrom: number,
    baseTo: number,
    targetFrom: number,
    targetTo: number,
  ): void => {
    if (baseFrom >= baseTo || targetFrom >= targetTo) return;
    for (const match of myersMatches(
      baseKeys.slice(baseFrom, baseTo),
      targetKeys.slice(targetFrom, targetTo),
    )) {
      matches.push({ base: baseFrom + match.base, target: targetFrom + match.target });
    }
  };

  // 未碰过的下标：同一个下标既是基准行、也是目标行，钉死。
  let cursor = 0;
  for (let index = 0; index < shared; index += 1) {
    if (dirty.has(index)) continue;
    alignGap(cursor, index, cursor, index);
    matches.push({ base: index, target: index });
    cursor = index + 1;
  }
  alignGap(cursor, baseRows.length, cursor, targetRows.length);
  return matches;
}

/**
 * 中间段的 Myers diff（O((N+M)·D)）。D 太大时退回"中段整体替换"——
 * 语义仍然正确（那本来就是一整段都变了），也不会把 5000 行重写拖成全表平方。
 */
function myersMatches(baseKeys: readonly string[], targetKeys: readonly string[]): Match[] {
  const n = baseKeys.length;
  const m = targetKeys.length;
  const max = n + m;
  const cap = 4000;
  if (max === 0) return [];
  if (n * m > 4_000_000 && max > cap) return [];

  const offset = max;
  const v = new Int32Array(2 * max + 2);
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= Math.min(max, cap); d += 1) {
    if (d > 0) trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && (v[offset + k - 1] as number) < (v[offset + k + 1] as number))) {
        x = v[offset + k + 1] as number;
      } else {
        x = (v[offset + k - 1] as number) + 1;
      }
      let y = x - k;
      while (x < n && y < m && baseKeys[x] === targetKeys[y]) {
        x += 1;
        y += 1;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
    if (found >= 0) break;
  }
  if (found < 0) return [];

  const matches: Match[] = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d -= 1) {
    const previous = trace[d - 1] as Int32Array;
    const k = x - y;
    let prevK: number;
    if (
      k === -d ||
      (k !== d && (previous[offset + k - 1] as number) < (previous[offset + k + 1] as number))
    ) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }
    const prevX = previous[offset + prevK] as number;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x -= 1;
      y -= 1;
      matches.push({ base: x, target: y });
    }
    x = prevX;
    y = prevY;
  }
  while (x > 0 && y > 0) {
    x -= 1;
    y -= 1;
    matches.push({ base: x, target: y });
  }
  matches.reverse();
  return matches;
}

/**
 * 在 `base`（保存时重读的磁盘文本）上构造 patch。
 *
 * - 行内容语义没变的行（包括因为插行 / 删行整体平移的行）**逐字节保留**：
 *   对齐之后只在"被插入 / 被删除 / 被改写"的行段上做 splice；
 * - 改写单行时只替换 **content**，行终符继承（CRLF / 末尾无换行原样保留）；
 * - 新增行沿用原文件的行终符习惯；末尾空行按 spec 02 §3 补终符。
 */
export function planDataPatch(
  base: string,
  baseRows: SheetData,
  targetRows: SheetData,
  dirty: readonly number[],
): DataPatch {
  if (dirty.length === 0) {
    return {
      splices: [],
      text: base,
      problems: verifyPatch(baseRows, base, targetRows, new Set(), new Set()),
    };
  }

  const lines = scanLines(base);
  const n = lines.length;
  const m = targetRows.length;
  const habit = eolHabit(lines);
  const dirtySet = new Set(dirty);
  const matches = alignedRows(baseRows, targetRows, dirtySet);
  const splices: Splice[] = [];
  const materialized = new Set<number>();

  const emittedTargetRows = (targetFrom: number, targetTo: number): number[] => {
    let lastDirty = -1;
    for (let index = targetFrom; index < targetTo; index += 1) {
      if (dirtySet.has(index)) lastDirty = index;
    }
    const emitted: number[] = [];
    for (let index = targetFrom; index <= lastDirty; index += 1) emitted.push(index);
    return emitted;
  };

  const serializeGap = (
    baseFrom: number,
    baseTo: number,
    targetFrom: number,
    targetTo: number,
    final: boolean,
  ): string => {
    const baseCount = baseTo - baseFrom;
    // 目标里未被我们碰过的行（外部改动 / 已被外部删掉的快照残留）不进 patch；
    // 磁盘上未被我们碰过的行（外部新增 / 外部改动）原样保留。
    const emitted = emittedTargetRows(targetFrom, targetTo);
    const preserved: number[] = [];
    for (let index = baseFrom; index < baseTo; index += 1) {
      if (!dirtySet.has(index)) preserved.push(index);
    }
    const preservedBytes = (): string =>
      preserved
        .map((index) =>
          base.slice((lines[index] as LineSpan).start, (lines[index] as LineSpan).next),
        )
        .join('');

    const targetCount = emitted.length;
    if (targetCount === 0) return preservedBytes();

    const rows: string[] = [];
    for (const index of emitted) rows.push(serializeRow(targetRows[index] ?? []));

    if (preserved.length === 0 && baseCount === targetCount) {
      let text = '';
      for (let offset = 0; offset < targetCount; offset += 1) {
        const line = lines[baseFrom + offset] as LineSpan;
        const content = rows[offset] as string;
        let eol = line.eol;
        if (final && offset === targetCount - 1 && eol === '' && content === '') eol = habit;
        text += content + eol;
      }
      return text;
    }

    const baseEndsWithEol = n > 0 && (lines[n - 1] as LineSpan).eol !== '';
    const baseLastNoEol = n > 0 && (lines[n - 1] as LineSpan).eol === '';
    const pureAppend = baseCount === 0 && baseFrom === n && n > 0 && baseLastNoEol;
    let text = pureAppend ? habit : '';
    const hasPreservedAfter = preserved.length > 0;
    for (let offset = 0; offset < targetCount; offset += 1) {
      const content = rows[offset] as string;
      const last = offset === targetCount - 1;
      if (!final || hasPreservedAfter) {
        text += content + habit;
      } else if (last) {
        const terminator = baseEndsWithEol ? habit : content === '' ? habit : '';
        text += content + terminator;
      } else {
        text += content + habit;
      }
    }
    return text + preservedBytes();
  };

  const emitGap = (
    baseFrom: number,
    baseTo: number,
    targetFrom: number,
    targetTo: number,
    final: boolean,
  ): void => {
    const start = baseFrom < n ? (lines[baseFrom] as LineSpan).start : base.length;
    const end = baseTo > baseFrom ? (lines[baseTo - 1] as LineSpan).next : start;
    const text = serializeGap(baseFrom, baseTo, targetFrom, targetTo, final);
    if (text === base.slice(start, end)) return;
    splices.push({ start, end, text });
    for (const index of emittedTargetRows(targetFrom, targetTo)) materialized.add(index);
  };

  let previousBase = 0;
  let previousTarget = 0;
  for (const match of matches) {
    const final = false;
    if (match.base > previousBase || match.target > previousTarget) {
      emitGap(previousBase, match.base, previousTarget, match.target, final);
    }
    previousBase = match.base + 1;
    previousTarget = match.target + 1;
  }
  if (previousBase < n || previousTarget < m) {
    emitGap(previousBase, n, previousTarget, m, true);
  }

  const text = applySplices(base, splices);
  return {
    splices,
    text,
    problems: verifyPatch(baseRows, text, targetRows, dirtySet, materialized),
  };
}
