/**
 * 查找 / 替换（纯函数）。
 *
 * 口径见 `apps/ui/README.md` 的「查找 / 替换」一节：
 * - 范围是**当前 sheet** 的快照：单元格文本 + 公式源原文（都按子串匹配，不做正则）；
 * - 默认不区分大小写，`caseSensitive` 打开后区分；
 * - 每个命中的**格子**算一个匹配（同一格命中多处也只算一个），顺序按行优先（行 → 列）；
 * - 公式格可以被搜到、跳过去看，但**不参与替换**（跳过并计数）；
 * - 替换文本落成 `Cell` 时沿用 `fromGrid` / `isNumberLiteral` 那一条“值类型由字面量决定”的规则。
 */
import type { Transaction } from '@sheetdown/model';
import { fromGrid, type GridEdit } from './grid-edit';

/** 查找只需要网格的这三样（`Grid` 天然满足）。 */
export interface FindSource {
  readonly sheet: string;
  readonly rows: readonly (readonly (readonly [string, string])[])[];
  readonly formulas: Readonly<Record<string, string>>;
}

export interface FindOptions {
  readonly caseSensitive: boolean;
}

export interface FindMatch {
  readonly row: number;
  readonly col: number;
  /** 命中的是公式格（公式源或它的缓存值命中）；替换时跳过 */
  readonly formula: boolean;
}

export type FindDirection = 'next' | 'previous';

export interface ReplaceTarget {
  readonly row: number;
  readonly col: number;
}

export interface ReplacePlan {
  /** 没有可改的格子 / 空模式串时为 `null`（**不发事务**） */
  readonly transaction: Transaction | null;
  /** 实际改了值的格子数 */
  readonly replaced: number;
  /** 命中但因是公式格而跳过的格子数 */
  readonly skippedFormulas: number;
}

function fold(text: string, caseSensitive: boolean): string {
  return caseSensitive ? text : text.toLowerCase();
}

/** 单元格文本 / 公式源是否包含模式串。空模式串不命中任何东西。 */
export function containsPattern(text: string, pattern: string, options: FindOptions): boolean {
  if (pattern === '') return false;
  return fold(text, options.caseSensitive).includes(fold(pattern, options.caseSensitive));
}

/**
 * 当前 sheet 的全部命中格，按行优先（row 升序、同 row 按 col 升序）。
 *
 * 坐标取“单元格矩阵 ∪ 公式源键”的并集：公式格即使缓存值为空、或者坐标在行尾被省略也搜得到。
 */
export function findMatches(
  source: FindSource,
  pattern: string,
  options: FindOptions,
): readonly FindMatch[] {
  if (pattern === '') return [];
  const needle = fold(pattern, options.caseSensitive);
  const coordinates = new Map<string, { readonly row: number; readonly col: number }>();

  source.rows.forEach((line, row) => {
    line.forEach((_, col) => {
      coordinates.set(`${row}:${col}`, { row, col });
    });
  });
  for (const key of Object.keys(source.formulas)) {
    const [rowText = '', colText = ''] = key.split(':');
    const row = Number(rowText);
    const col = Number(colText);
    if (!Number.isInteger(row) || !Number.isInteger(col) || row < 0 || col < 0) continue;
    coordinates.set(key, { row, col });
  }

  const sorted = [...coordinates.values()].sort((a, b) => a.row - b.row || a.col - b.col);
  const matches: FindMatch[] = [];
  for (const { row, col } of sorted) {
    const key = `${row}:${col}`;
    const text = source.rows[row]?.[col]?.[1] ?? '';
    const formula = source.formulas[key];
    const formulaCell = formula !== undefined;
    const textHit = text !== '' && fold(text, options.caseSensitive).includes(needle);
    const formulaHit =
      formulaCell && formula !== '' && fold(formula, options.caseSensitive).includes(needle);
    if (textHit || formulaHit) matches.push({ row, col, formula: formulaCell });
  }
  return matches;
}

/**
 * 上一个 / 下一个命中下标，**两端绕回**：
 * - `next`：最后一个 → 第一个；`previous`：第一个 → 最后一个；
 * - 还没有当前命中（`-1`）时：`next` 选第一个，`previous` 选最后一个；
 * - 没有命中返回 `-1`。
 */
export function stepMatchIndex(current: number, count: number, direction: FindDirection): number {
  if (count <= 0) return -1;
  if (current < 0 || current >= count) return direction === 'next' ? 0 : count - 1;
  return direction === 'next' ? (current + 1) % count : (current - 1 + count) % count;
}

/** 把 `text` 里的每一个 `pattern` 换成 `replacement`（子串替换，无正则；不递归替换刚写入的内容）。 */
export function replaceOccurrences(
  text: string,
  pattern: string,
  replacement: string,
  options: FindOptions,
): string {
  if (pattern === '') return text;
  const haystack = fold(text, options.caseSensitive);
  const needle = fold(pattern, options.caseSensitive);
  let out = '';
  let from = 0;
  while (true) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) {
      out += text.slice(from);
      return out;
    }
    out += text.slice(from, at) + replacement;
    from = at + needle.length;
  }
}

/**
 * 单次替换（给了 `target`）或全部替换（没给 `target`）。
 *
 * - 空模式串 / 没有匹配 / 替换后文本没变 → `transaction: null`；
 * - 全部替换把所有改动合成**一笔** `Transaction`（一步撤销回到原样）；
 * - 公式格在两种模式下都跳过并计入 `skippedFormulas`；
 * - 值的类型由 `fromGrid` 按字面量判定（数字写法 → number，其余 → text，空串 → cells.clear）。
 */
export function planReplace(
  source: FindSource,
  pattern: string,
  replacement: string,
  options: FindOptions,
  target?: ReplaceTarget,
): ReplacePlan {
  if (pattern === '') return { transaction: null, replaced: 0, skippedFormulas: 0 };
  const matches = findMatches(source, pattern, options);

  if (target !== undefined) {
    const matched = matches.find((match) => match.row === target.row && match.col === target.col);
    if (matched === undefined) return { transaction: null, replaced: 0, skippedFormulas: 0 };
    if (matched.formula) return { transaction: null, replaced: 0, skippedFormulas: 1 };
    const before = source.rows[target.row]?.[target.col]?.[1] ?? '';
    const after = replaceOccurrences(before, pattern, replacement, options);
    if (after === before) return { transaction: null, replaced: 0, skippedFormulas: 0 };
    const transaction = fromGrid(source.sheet, [
      { row: target.row, col: target.col, values: [[after]] },
    ]);
    return { transaction, replaced: 1, skippedFormulas: 0 };
  }

  const edits: GridEdit[] = [];
  let skippedFormulas = 0;
  for (const match of matches) {
    if (match.formula) {
      skippedFormulas += 1;
      continue;
    }
    const before = source.rows[match.row]?.[match.col]?.[1] ?? '';
    const after = replaceOccurrences(before, pattern, replacement, options);
    if (after === before) continue;
    edits.push({ row: match.row, col: match.col, values: [[after]] });
  }
  if (edits.length === 0) return { transaction: null, replaced: 0, skippedFormulas };
  return { transaction: fromGrid(source.sheet, edits), replaced: edits.length, skippedFormulas };
}
