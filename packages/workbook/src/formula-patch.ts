/**
 * `formula.tsv` 的坐标级 patch：按 (行, 列) 序插入 / 删除 / 替换**整行**，一条不剩就删文件。
 *
 * 为什么整行是单位：一条物理行就是一个公式条目（spec 05 §2）。行内再拆就是第二份转义与
 * 序列化实现——`encodeCell` / `decodeCell` 只能有一个走法。
 *
 * 三条纪律：
 *
 * 1. 未触碰的行逐字节保留（坐标写法、列宽、行终符都不动）；
 * 2. 我们改的行写成规范形态（`A01` → `A1`），因为那一行的原文本来就是我们要替换的东西；
 * 3. 结构坏掉的行（不是两列 / 坐标坏了 / 少了 `=`）不碰：读不出来的东西不能写得更坏。
 */
import { encodeCell, parseFormulaTsv, serializeFormulaTsv } from '@sheetdown/codec';
import type { FormulaCell, ParsedFormula, Splice } from '@sheetdown/model';
import { colName, textCell } from '@sheetdown/model';
import {
  appendSplices,
  applySplices,
  eolHabit,
  replaceLineSplice,
  scanLines,
  spliceProblems,
} from './patch.js';

/** 坐标的稳定键（事务与比较都用它）：`2:1` = 第 2 行第 1 列。 */
export function coordKey(coordinate: { readonly row: number; readonly col: number }): string {
  return `${coordinate.row}:${coordinate.col}`;
}

/** 把坐标键还原成 A1 记法（`2:1` → `A2`）。 */
export function coordName(key: string): string {
  const [row, col] = key.split(':').map(Number);
  return `${colName(col as number)}${row}`;
}

function byCoord(a: FormulaCell, b: FormulaCell): number {
  return a.coordinate.row - b.coordinate.row || a.coordinate.col - b.coordinate.col;
}

/** 有哪些坐标的公式变了（新增 / 删除 / 换了原文）。 */
export function dirtyCoordinates(
  current: readonly FormulaCell[],
  base: readonly FormulaCell[],
): string[] {
  const keys = new Set<string>();
  const currentByKey = new Map(
    current.map((formula) => [coordKey(formula.coordinate), formula] as const),
  );
  const baseByKey = new Map(
    base.map((formula) => [coordKey(formula.coordinate), formula] as const),
  );
  for (const [key, formula] of currentByKey) {
    if (baseByKey.get(key)?.source !== formula.source) keys.add(key);
  }
  for (const key of baseByKey.keys()) {
    if (!currentByKey.has(key)) keys.add(key);
  }
  return [...keys];
}

/** 一行的规范内容：`坐标<TAB>公式`，不含行终符。 */
function lineContent(formula: FormulaCell): string {
  return `${colName(formula.coordinate.col)}${formula.coordinate.row}\t${encodeCell(textCell(formula.source))}`;
}

export interface FormulaPatch {
  readonly splices: readonly Splice[];
  readonly text: string;
  /** 非空 = 自检失败（内部不变式被破坏），调用方必须抛错、不得写盘 */
  readonly problems: readonly string[];
}

/**
 * 在 `base`（保存时重读的磁盘文本）上构造 `formula.tsv` 的 patch。
 *
 * `baseParsed` 必须是 `parseFormulaTsv(base)` 的结果：`lines` 里的物理行号是插入位的唯一依据。
 * 目标里一条都不剩、且 base 没有结构坏行时，返回 `text: ''`；删文件由调用方决定（spec 05 §3）。
 */
export function planFormulaPatch(
  base: string,
  baseParsed: ParsedFormula,
  target: readonly FormulaCell[],
  dirty: readonly string[],
): FormulaPatch {
  const lines = scanLines(base);
  const splices: Splice[] = [];
  const targetByKey = new Map(
    target.map((formula) => [coordKey(formula.coordinate), formula] as const),
  );
  const dirtySet = new Set(dirty);

  const entries = baseParsed.lines
    .filter((entry) => entry.formula !== null)
    .map((entry) => ({ line: entry.line, formula: entry.formula as FormulaCell }));
  const entryByKey = new Map(
    entries.map((entry) => [coordKey(entry.formula.coordinate), entry] as const),
  );

  for (const key of dirty) {
    const line = entryByKey.get(key);
    const wanted = targetByKey.get(key);
    if (line === undefined) continue;
    if (wanted === undefined) {
      const span = lines[line.line];
      if (span === undefined) continue;
      splices.push({ start: span.start, end: span.next, text: '' });
      continue;
    }
    splices.push(replaceLineSplice(lines, line.line, lineContent(wanted)));
  }

  // 插入：按坐标序落到"第一条比它大的条目"之前；比所有条目都大就追加到文末。
  const inserts = [...targetByKey]
    .filter(([key]) => dirtySet.has(key) && !entryByKey.has(key))
    .map(([, formula]) => formula)
    .sort(byCoord);

  const habit = eolHabit(lines);
  let pending: { at: number; contents: string[] } | null = null;
  const flush = (): void => {
    if (pending === null || pending.contents.length === 0) return;
    const text = pending.contents.map((content) => `${content}${habit}`).join('');
    splices.push({ start: pending.at, end: pending.at, text });
    pending = null;
  };

  for (const formula of inserts) {
    const before = entries.find((entry) => byCoord(entry.formula, formula) > 0);
    if (before === undefined) continue; // 文末追加走下面那一段
    const span = lines[before.line];
    if (span === undefined) continue;
    if (pending !== null && pending.at !== span.start) flush();
    if (pending === null) pending = { at: span.start, contents: [] };
    pending.contents.push(lineContent(formula));
  }
  flush();

  const atEnd = inserts.filter((formula) =>
    entries.every((entry) => byCoord(entry.formula, formula) < 0),
  );
  if (atEnd.length > 0) {
    splices.push(...appendSplices(base, lines, atEnd.map(lineContent)));
  }

  const problems = spliceProblems(base, splices);
  const text = problems.length === 0 ? applySplices(base, splices) : base;
  if (problems.length === 0) problems.push(...verifyFormulaPatch(text, baseParsed, target, dirty));
  return { splices, text, problems };
}

/** 目标一条都没有、base 也没有结构坏行：这时候该删文件，而不是留一个空文件。 */
export function formulaFileShouldBeDeleted(
  baseParsed: ParsedFormula,
  target: readonly FormulaCell[],
): boolean {
  return target.length === 0 && baseParsed.lines.every((entry) => entry.formula !== null);
}

/**
 * 自检：写出的文本读回来，改过的坐标是目标值，没碰的坐标一个都没变，且没引入新的 error。
 */
export function verifyFormulaPatch(
  nextText: string,
  baseParsed: ParsedFormula,
  target: readonly FormulaCell[],
  dirty: readonly string[],
): string[] {
  const problems: string[] = [];
  const written = parseFormulaTsv(nextText);
  const dirtySet = new Set(dirty);
  const writtenByKey = new Map(
    written.formulas.map((formula) => [coordKey(formula.coordinate), formula] as const),
  );
  const targetByKey = new Map(
    target.map((formula) => [coordKey(formula.coordinate), formula] as const),
  );

  for (const key of dirty) {
    const wanted = targetByKey.get(key);
    const got = writtenByKey.get(key);
    if (wanted === undefined) {
      if (got !== undefined) problems.push(`坐标 ${coordName(key)} 本该被删掉，读回来还在。`);
      continue;
    }
    if (got === undefined) problems.push(`坐标 ${coordName(key)} 读回来不见了。`);
    else if (got.source !== wanted.source) {
      problems.push(`坐标 ${coordName(key)} 的公式读回来不是期望值。`);
    }
  }

  const baseByKey = new Map(
    baseParsed.formulas.map((formula) => [coordKey(formula.coordinate), formula] as const),
  );
  for (const [key, formula] of baseByKey) {
    if (dirtySet.has(key)) continue;
    const got = writtenByKey.get(key);
    if (got?.source !== formula.source)
      problems.push(`未触碰的坐标 ${coordName(key)} 读回来变了。`);
  }

  const before = new Set(
    baseParsed.issues.filter((issue) => issue.level === 'error').map((issue) => issue.code),
  );
  for (const issue of written.issues) {
    if (issue.level === 'error' && !before.has(issue.code)) {
      problems.push(`写出的 formula.tsv 多了 ${issue.code}。`);
    }
  }

  return problems.slice(0, 3);
}

/** 目标文本（贴边显示用）：规范形态，排序稳定。 */
export function formulaText(target: readonly FormulaCell[]): string {
  return serializeFormulaTsv(target);
}

/**
 * 合并两份公式表：起点是 `written`（磁盘现状），`overrides` 里的坐标取 `current` 的那条。
 *
 * 与 `mergeRules` 同一个口径（包括那条：遍历 `overrides` 而不是 `current`）：
 * 我们可能把某个坐标的条目删掉了，那在 `current` 里没有对应条目——只遍历 `current`
 * 会让"我们删掉的公式"在合并结果里复活。没被覆盖的坐标一律以磁盘为准。
 */
export function mergeFormulas(
  written: readonly FormulaCell[],
  current: readonly FormulaCell[],
  overrides: ReadonlySet<string>,
): FormulaCell[] {
  const byKey = new Map(written.map((formula) => [coordKey(formula.coordinate), formula] as const));
  const currentByKey = new Map(
    current.map((formula) => [coordKey(formula.coordinate), formula] as const),
  );
  for (const key of overrides) {
    const want = currentByKey.get(key);
    if (want === undefined) {
      byKey.delete(key);
      continue;
    }
    if (byKey.get(key)?.source === want.source) continue;
    byKey.set(key, want);
  }
  return [...byKey.values()].sort(byCoord);
}
