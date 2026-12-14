/**
 * reconcile：**纯函数**的三方调和。base / ours / theirs 进，merged + 冲突清单出。
 *
 * 不读盘、不写盘、不认识 `Storage`——它是可单测的判定内核，
 * `Document.resolveMerge()` 只负责把磁盘读成 `theirs`、把选择落成新的 baseline。
 *
 * 三条纪律（每条都有用例钉住）：
 *
 * 1. **选边规则只有一处**：`sideOf()`。先把新旧放在同一条线上——
 *    「双方结果相同」→ 无所谓；「对方没改」→ 取我方；「我方没改」→ 取对方；否则冲突。
 * 2. **漏选就抛**：双方都改且结果不等的单元必须在 `choices` 里给边，少一个就抛
 *    `ReconcileChoiceError` 并列出缺的键。**不静默取默认值**——那正是"数据静静被吞"的样子。
 * 3. **结构冲突整份取，不逐单元混**：目录单元是 `save/dir-taken` / `save/dir-missing` /
 *    `save/external-deleted` / `save/external-edited` 时，两张同名的表本来就不是一张表，
 *    混着拼只会拼出一张谁也没写过的表。所以按选择整份取一边，子树里的单元不再逐条要求裁决。
 */
import type {
  Cell,
  ExternalChange,
  FormulaCell,
  MergeChoices,
  MergeSide,
  ReconcileInput,
  ReconcileResult,
  SheetSnapshot,
  StyleRule,
} from '@sheetdown/model';
import { EMPTY_CELL } from '@sheetdown/model';
import { rowsEqual } from './data-patch.js';
import {
  compareUnits,
  declAt,
  dirChangeFor,
  formulaChange,
  metaAt,
  metaChange,
  rowChange,
  rowOf,
  sourceAt,
  styleChange,
  unitKey,
} from './external-diff.js';
import { coordKey, mergeFormulas } from './formula-patch.js';
import { mergeMetaTable, metaValueEqual, metaView } from './meta-patch.js';
import { compareCodeUnits } from './sheets.js';
import { declsEqual, mergeRules } from './style-patch.js';

/** `choices` 里少了结果不等的单元时抛这个：**一个字节都不写**，也不猜。 */
export class ReconcileChoiceError extends Error {
  /** 缺边界的单元键（`row:items:2` / `style:items:B2` / `dir:items` …），已排序 */
  readonly missing: readonly string[];

  constructor(missing: readonly string[]) {
    super(
      `有 ${missing.length} 个冲突单元没有选边：${missing.join('、')}。两边结果不等就不能默认取一边，请逐个选 ours / theirs。`,
    );
    this.name = 'ReconcileChoiceError';
    this.missing = missing;
  }
}

function choiceMap(choices: MergeChoices | undefined): ReadonlyMap<string, MergeSide> {
  if (choices === undefined) return new Map();
  if (choices instanceof Map) return choices;
  return new Map(Object.entries(choices));
}

/** 选边的唯一实现。`equal` 是对应单元的语义相等（行 / decl / 公式 / meta 各有一套）。 */
function sideOf<T>(
  base: T,
  ours: T,
  theirs: T,
  equal: (left: T, right: T) => boolean,
): 'ours' | 'theirs' | 'conflict' {
  if (equal(ours, theirs)) return 'theirs'; // 双方结果相同（或都没碰）：取谁都一样
  if (equal(theirs, base)) return 'ours'; // 只我方改
  if (equal(ours, base)) return 'theirs'; // 只对方改
  return 'conflict';
}

function unionKeys(...maps: readonly ReadonlyMap<string, SheetSnapshot>[]): string[] {
  const keys = new Set<string>();
  for (const map of maps) for (const key of map.keys()) keys.add(key);
  return [...keys].sort(compareCodeUnits);
}

function unionStrings(...lists: readonly (readonly string[])[]): string[] {
  const all = new Set<string>();
  for (const list of lists) for (const item of list) all.add(item);
  return [...all].sort(compareCodeUnits);
}

function widthOf(data: readonly (readonly Cell[])[]): number {
  let width = 0;
  for (const row of data) width = Math.max(width, row.length);
  return width;
}

function padRow(row: readonly Cell[], width: number): Cell[] {
  const out = row.slice();
  while (out.length < width) out.push(EMPTY_CELL);
  return out;
}

function extentOf(data: readonly (readonly Cell[])[]): SheetSnapshot['extent'] {
  let cols = 0;
  for (const row of data) cols = Math.max(cols, row.length);
  return { rows: data.length, cols };
}

/** 本次调和要顺手收集的两件事：冲突清单与吸收清单（都只读，调用方负责记账）。 */
interface Sink {
  readonly conflicts: ExternalChange[];
  readonly absorbed: ExternalChange[];
  readonly missing: Set<string>;
  readonly picked: ReadonlyMap<string, MergeSide>;
}

/**
 * 一个冲突单元的裁决：缺边就记进 `missing`（最后统一抛），否则取边。
 * 返回 `true` 表示取 `ours`。
 */
function resolveConflict(sink: Sink, found: ExternalChange): boolean {
  sink.conflicts.push(found);
  const key = unitKey(found.unit);
  const side = sink.picked.get(key);
  if (side === undefined) {
    sink.missing.add(key);
    return false;
  }
  return side === 'ours';
}

/** 同一张表在三边都在时的逐单元合并。 */
function mergeSheet(
  dir: string,
  base: SheetSnapshot | undefined,
  ours: SheetSnapshot,
  theirs: SheetSnapshot,
  sink: Sink,
): SheetSnapshot {
  // 1. 行：单位是**整行**（写回就是整行替换），所以"同一行不同列"也是一条冲突。
  const rows = Math.max(ours.data.length, theirs.data.length);
  const data: Cell[][] = [];
  for (let row = 0; row < rows; row += 1) {
    const b = rowOf(base, row);
    const o = rowOf(ours, row);
    const t = rowOf(theirs, row);
    const side = sideOf(b, o, t, rowsEqual);
    if (side === 'ours') {
      data.push((ours.data[row] ?? []).slice());
      continue;
    }
    if (side === 'conflict') {
      const found = rowChange(dir, row, b, o, t);
      const take = found === null ? false : resolveConflict(sink, found);
      const chosen = take ? ours.data[row] : theirs.data[row];
      if (chosen !== undefined) data.push(chosen.slice());
      continue;
    }
    const found = rowChange(dir, row, b, o, t);
    if (found !== null && found.category === 'untouched') sink.absorbed.push(found);
    // 取对方：对方**没有这一行**（删了末尾的空行）就不补一个空行出来，
    // 否则行数又被我们自己的调和写回去。
    const chosen = theirs.data[row];
    if (chosen !== undefined) data.push(chosen.slice());
  }
  const width = widthOf(data);
  const padded = data.map((row) => padRow(row, width));

  // 2. 样式：单位是一条规则的 decl（选择器字串完全相同的那最后一条）。
  const ourSelectors = new Set<string>();
  const selectors = unionStrings(
    (base?.rules ?? []).map((rule) => rule.selector),
    ours.rules.map((rule) => rule.selector),
    theirs.rules.map((rule) => rule.selector),
  );
  for (const selector of selectors) {
    const b = declAt(base, selector);
    const o = declAt(ours, selector);
    const t = declAt(theirs, selector);
    const side = sideOf(b, o, t, declsEqual);
    if (side === 'ours') {
      ourSelectors.add(selector);
      continue;
    }
    if (side === 'conflict') {
      const found = styleChange(dir, selector, b, o, t);
      if (found !== null && resolveConflict(sink, found)) ourSelectors.add(selector);
      continue;
    }
    const found = styleChange(dir, selector, b, o, t);
    if (found !== null && found.category === 'untouched') sink.absorbed.push(found);
  }
  const rules: StyleRule[] = mergeRules(theirs.rules, ours.rules, ourSelectors);

  // 3. 公式：单位是一个坐标。
  const ourCoords = new Set<string>();
  const coords = unionStrings(
    (base?.formulas ?? []).map((formula) => coordKey(formula.coordinate)),
    ours.formulas.map((formula) => coordKey(formula.coordinate)),
    theirs.formulas.map((formula) => coordKey(formula.coordinate)),
  );
  for (const coord of coords) {
    const b = sourceAt(base, coord);
    const o = sourceAt(ours, coord);
    const t = sourceAt(theirs, coord);
    const side = sideOf(b, o, t, (left, right) => left === right);
    if (side === 'ours') {
      ourCoords.add(coord);
      continue;
    }
    if (side === 'conflict') {
      const found = formulaChange(dir, coord, b, o, t);
      if (found !== null && resolveConflict(sink, found)) ourCoords.add(coord);
      continue;
    }
    const found = formulaChange(dir, coord, b, o, t);
    if (found !== null && found.category === 'untouched') sink.absorbed.push(found);
  }
  const formulas: FormulaCell[] = mergeFormulas(theirs.formulas, ours.formulas, ourCoords);

  // 4. meta：单位是一个键。整文件重写不代表整文件冲突——键才是语义。
  const ourKeys = new Set<string>();
  const keys = unionStrings(
    Object.keys(base?.metaRaw ?? {}),
    Object.keys(ours.metaRaw ?? {}),
    Object.keys(theirs.metaRaw ?? {}),
  );
  for (const key of keys) {
    const b = metaAt(base, key);
    const o = metaAt(ours, key);
    const t = metaAt(theirs, key);
    const side = sideOf(b, o, t, metaValueEqual);
    if (side === 'ours') {
      ourKeys.add(key);
      continue;
    }
    if (side === 'conflict') {
      const found = metaChange(dir, key, b, o, t);
      if (found !== null && resolveConflict(sink, found)) ourKeys.add(key);
      continue;
    }
    const found = metaChange(dir, key, b, o, t);
    if (found !== null && found.category === 'untouched') sink.absorbed.push(found);
  }
  const metaRaw = mergeMetaTable(theirs.metaRaw, ours.metaRaw, [...ourKeys], base?.metaRaw ?? null);

  return {
    dir,
    // 同名目录在两边都存在：这不是改名，磁盘上就是这个名字。改名的意图由 `Document`
    // 在 settle 时按磁盘重判（`normalizeDiskDirs`），纯函数不猜。
    diskDir: null,
    data: padded,
    extent: extentOf(padded),
    rules,
    meta: Object.keys(metaRaw).length === 0 ? null : metaView(metaRaw),
    metaRaw,
    formulas,
  };
}

/**
 * 三方调和：`base` = baseline、`ours` = 快照、`theirs` = 磁盘。
 *
 * `choices` 缺一个"结果不等"的单元就抛 `ReconcileChoiceError`（并列出全部缺的键）。
 * 结构冲突（同名目录的增删）按选择**整份取一边**；其余单元逐个按行 / 规则 / 坐标 / 键裁决。
 */
export function reconcile(input: ReconcileInput, choices?: MergeChoices): ReconcileResult {
  const sink: Sink = {
    conflicts: [],
    absorbed: [],
    missing: new Set(),
    picked: choiceMap(choices),
  };
  const merged = new Map<string, SheetSnapshot>();

  for (const dir of unionKeys(input.base, input.ours, input.theirs)) {
    const base = input.base.get(dir);
    const ours = input.ours.get(dir);
    const theirs = input.theirs.get(dir);
    const structural = dirChangeFor(dir, base, ours, theirs);

    if (structural !== null && structural.category === 'conflicting') {
      // 同名目录的增删：两张表本来就不是一张表，只能整份取一边。
      const takeOurs = resolveConflict(sink, structural);
      const chosen = takeOurs ? ours : theirs;
      if (chosen !== undefined) merged.set(dir, chosen);
      continue;
    }
    if (structural !== null) {
      // 只对方改的结构：按 theirs（吸收）。
      sink.absorbed.push(structural);
      if (theirs !== undefined) merged.set(dir, theirs);
      continue;
    }
    if (ours === undefined) {
      // 结构没变却只剩 theirs：正常不会发生，保守起见按 theirs 收下。
      if (theirs !== undefined) merged.set(dir, theirs);
      continue;
    }
    if (theirs === undefined) {
      // 我方新建 / 改名进来、盘上还没有：取我方整份。
      merged.set(dir, ours);
      continue;
    }
    merged.set(dir, mergeSheet(dir, base, ours, theirs, sink));
  }

  if (sink.missing.size > 0) {
    throw new ReconcileChoiceError([...sink.missing].sort(compareCodeUnits));
  }

  return {
    merged,
    conflicts: sink.conflicts.sort((left, right) => compareUnits(left.unit, right.unit)),
    absorbed: sink.absorbed.sort((left, right) => compareUnits(left.unit, right.unit)),
  };
}
