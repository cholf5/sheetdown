/**
 * 外部改动检测：把 base（baseline）/ ours（快照）/ theirs（磁盘）逐单元比一遍。
 *
 * 这是**纯函数**层：不读盘、不写盘、不碰 Document 的状态。`Document.checkExternal()` 只负责
 * 拿到三份快照，判定全在这里。
 *
 * 判定口径（设计 §2.3，写死在这里、只有这一份）：
 *
 * - **语义相等就不算改动**。行比单元格（行末空单元格不是语义）、样式比 decl（顺序与归一后的值）、
 *   公式比 `source`、meta 比键值、目录比"在不在"。所以外部跑过 `sd fmt`、换过行尾、被
 *   `git checkout` 过——字节变了、语义没变——**不是冲突，也不是吸收**，一条都不产生。
 * - **只对方改 → `untouched`**（吸收）；**双方都改且结果不等 → `conflicting`**；
 *   **双方改到同一个结果 → 谁都不用管**。
 * - **我方改了又改回**（ours 与 base 相等）自然不算我方改过——dirty 由内容比较得出，不由历史得出。
 *
 * 结构（目录）单位另有三条，都是"目录名就是身份"的直接后果：
 *
 * 1. 我方要删 / 改名走的目录已经不在磁盘上 → `save/dir-missing`（要落盘的 rename / trash 无从下手）；
 * 2. 我方要新建 / 改名到的名字在磁盘上被占 → `save/dir-taken`；
 * 3. **对方删了整张表 / 我方删了整张表，而另一侧在表里还有/改过东西** → `save/external-deleted`
 *    （我们的改动会被磁盘上已经不存在的目录吞掉）/ `save/external-edited`（我们的删除会吞掉对方刚改的）。
 *
 * 整张表的增删由**目录单元一个**代表，子单元不再逐条报：认同一张表要么留要么丢，
 * 逐行列一份清单只会把"你要删的这张表别人改过"这句话说成二十条。
 */
import type {
  Cell,
  ExternalChange,
  ExternalUnit,
  MetaValue,
  ReconcileInput,
  SheetSnapshot,
} from '@sheetdown/model';
import { rowsEqual, trimRow } from './data-patch.js';
import { coordKey } from './formula-patch.js';
import { metaValueEqual } from './meta-patch.js';
import { compareCodeUnits } from './sheets.js';
import { declOf, declsEqual } from './style-patch.js';

/* ------------------------------------------------------------------ 单元键与排序 */

const KIND_ORDER: Readonly<Record<ExternalUnit['kind'], number>> = {
  dir: 0,
  row: 1,
  style: 2,
  formula: 3,
  meta: 4,
};

/** 稳定、可当对象键 / JSON 键的单元标识：`dir:items` / `row:items:2` / `meta:items:name`。 */
export function unitKey(unit: ExternalUnit): string {
  switch (unit.kind) {
    case 'dir':
      return `dir:${unit.dir}`;
    case 'row':
      return `row:${unit.sheet}:${unit.row}`;
    case 'style':
      return `style:${unit.sheet}:${unit.selector}`;
    case 'formula':
      return `formula:${unit.sheet}:${unit.coord}`;
    case 'meta':
      return `meta:${unit.sheet}:${unit.key}`;
  }
}

function unitSheet(unit: ExternalUnit): string {
  return unit.kind === 'dir' ? unit.dir : unit.sheet;
}

function unitPayload(unit: ExternalUnit): string | number {
  switch (unit.kind) {
    case 'dir':
      return '';
    case 'row':
      return unit.row;
    case 'style':
      return unit.selector;
    case 'formula':
      return unit.coord;
    case 'meta':
      return unit.key;
  }
}

/** 排序：目录 → 行 → 样式 → 公式 → meta；同组按 sheet 名、再按单元自身的值。 */
export function compareUnits(a: ExternalUnit, b: ExternalUnit): number {
  const byKind = KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
  if (byKind !== 0) return byKind;
  const bySheet = compareCodeUnits(unitSheet(a), unitSheet(b));
  if (bySheet !== 0) return bySheet;
  const left = unitPayload(a);
  const right = unitPayload(b);
  if (typeof left === 'number' && typeof right === 'number') return left - right;
  return compareCodeUnits(String(left), String(right));
}

/* ------------------------------------------------------------------ 三份快照的取值 */

/**
 * 一行的语义值：行末空单元格裁掉（行末空格不是语义，spec 02 §8.1）。
 *
 * `undefined` = **这一边没有这一行**，与"有一个全空的行"不同（后者在文件里有一个行终符）。
 * 末尾加 / 删空行因此能被判出来，而不是两边的空行看起来一样。
 */
export function rowOf(sheet: SheetSnapshot | undefined, row: number): readonly Cell[] | undefined {
  const line = sheet?.data[row];
  return line === undefined ? undefined : trimRow(line);
}

/** 某个选择器最后一条规则的 decl 原文；没有这条规则就是 `''`。 */
export function declAt(sheet: SheetSnapshot | undefined, selector: string): string {
  return sheet === undefined ? '' : declOf(sheet.rules, selector);
}

/** 某个坐标的公式原文；没有条目就是 `null`。 */
export function sourceAt(sheet: SheetSnapshot | undefined, key: string): string | null {
  if (sheet === undefined) return null;
  for (const formula of sheet.formulas) {
    if (coordKey(formula.coordinate) === key) return formula.source;
  }
  return null;
}

/** 某个 meta 键的值；键不存在就是 `undefined`（TOML 里没有 null 值，所以两者不冲突）。 */
export function metaAt(sheet: SheetSnapshot | undefined, key: string): MetaValue | undefined {
  return sheet?.metaRaw?.[key];
}

function formulaKeys(sheet: SheetSnapshot | undefined): string[] {
  return (sheet?.formulas ?? []).map((formula) => coordKey(formula.coordinate));
}

function metaKeys(sheet: SheetSnapshot | undefined): string[] {
  return Object.keys(sheet?.metaRaw ?? {});
}

function selectorsOf(sheet: SheetSnapshot | undefined): string[] {
  return (sheet?.rules ?? []).map((rule) => rule.selector);
}

function union(...lists: readonly (readonly string[])[]): string[] {
  const all = new Set<string>();
  for (const list of lists) for (const item of list) all.add(item);
  return [...all].sort(compareCodeUnits);
}

/* ------------------------------------------------------------------ 判定 */

/** 一个单元的三态判定：`none` 不用管、`untouched` 只对方改、`conflicting` 双方都改且不等。 */
export type Verdict = 'none' | 'untouched' | 'conflicting';

function verdictOf(oursChanged: boolean, theirsChanged: boolean, sameResult: boolean): Verdict {
  if (!theirsChanged) return 'none'; // 只我方改（含"改了又改回"）→ 没有外部改动可言
  if (!oursChanged) return 'untouched';
  return sameResult ? 'none' : 'conflicting';
}

function rowVerdict(
  base: readonly Cell[] | undefined,
  ours: readonly Cell[] | undefined,
  theirs: readonly Cell[] | undefined,
): Verdict {
  return verdictOf(!rowsEqual(ours, base), !rowsEqual(theirs, base), rowsEqual(ours, theirs));
}

function styleVerdict(base: string, ours: string, theirs: string): Verdict {
  return verdictOf(!declsEqual(ours, base), !declsEqual(theirs, base), declsEqual(ours, theirs));
}

function formulaVerdict(base: string | null, ours: string | null, theirs: string | null): Verdict {
  return verdictOf(ours !== base, theirs !== base, ours === theirs);
}

function metaVerdict(
  base: MetaValue | undefined,
  ours: MetaValue | undefined,
  theirs: MetaValue | undefined,
): Verdict {
  return verdictOf(
    !metaValueEqual(ours, base),
    !metaValueEqual(theirs, base),
    metaValueEqual(ours, theirs),
  );
}

function frame(category: 'untouched' | 'conflicting'): {
  category: 'untouched' | 'conflicting';
  code: ExternalChange['code'];
} {
  return { category, code: category === 'conflicting' ? 'save/conflict' : null };
}

export function rowChange(
  sheet: string,
  row: number,
  base: readonly Cell[] | undefined,
  ours: readonly Cell[] | undefined,
  theirs: readonly Cell[] | undefined,
): ExternalChange | null {
  const verdict = rowVerdict(base, ours, theirs);
  if (verdict === 'none') return null;
  return { kind: 'row', ...frame(verdict), unit: { kind: 'row', sheet, row }, base, ours, theirs };
}

export function styleChange(
  sheet: string,
  selector: string,
  base: string,
  ours: string,
  theirs: string,
): ExternalChange | null {
  const verdict = styleVerdict(base, ours, theirs);
  if (verdict === 'none') return null;
  return {
    kind: 'style',
    ...frame(verdict),
    unit: { kind: 'style', sheet, selector },
    base,
    ours,
    theirs,
  };
}

export function formulaChange(
  sheet: string,
  coord: string,
  base: string | null,
  ours: string | null,
  theirs: string | null,
): ExternalChange | null {
  const verdict = formulaVerdict(base, ours, theirs);
  if (verdict === 'none') return null;
  return {
    kind: 'formula',
    ...frame(verdict),
    unit: { kind: 'formula', sheet, coord },
    base,
    ours,
    theirs,
  };
}

export function metaChange(
  sheet: string,
  key: string,
  base: MetaValue | undefined,
  ours: MetaValue | undefined,
  theirs: MetaValue | undefined,
): ExternalChange | null {
  const verdict = metaVerdict(base, ours, theirs);
  if (verdict === 'none') return null;
  return {
    kind: 'meta',
    ...frame(verdict),
    unit: { kind: 'meta', sheet, key },
    base,
    ours,
    theirs,
  };
}

/** 两张快照在**任何一个**单元上有语义差别吗（结构冲突要靠它判断"对面动没动这张表"). */
export function unitsDiffer(left: SheetSnapshot, right: SheetSnapshot): boolean {
  const rows = Math.max(left.data.length, right.data.length);
  for (let row = 0; row < rows; row += 1) {
    if (!rowsEqual(rowOf(left, row), rowOf(right, row))) return true;
  }
  for (const selector of union(selectorsOf(left), selectorsOf(right))) {
    if (!declsEqual(declAt(left, selector), declAt(right, selector))) return true;
  }
  for (const key of union(formulaKeys(left), formulaKeys(right))) {
    if (sourceAt(left, key) !== sourceAt(right, key)) return true;
  }
  for (const key of union(metaKeys(left), metaKeys(right))) {
    if (!metaValueEqual(metaAt(left, key), metaAt(right, key))) return true;
  }
  return false;
}

/**
 * 目录单元的三态判定（含两条结构冲突）。
 *
 * 这里是"目录名就是身份"的全部落点：没有 inode、没有时间戳、没有改名推断。
 * 外部改名 = 旧名字"没了" + 新名字"多了"，两条各自按名字判——与 git 记 delete + add 一致。
 */
export function dirChangeFor(
  dir: string,
  base: SheetSnapshot | undefined,
  ours: SheetSnapshot | undefined,
  theirs: SheetSnapshot | undefined,
): ExternalChange | null {
  const b = base !== undefined;
  const o = ours !== undefined;
  const t = theirs !== undefined;
  const made = (
    category: 'untouched' | 'conflicting',
    code: ExternalChange['code'] = null,
  ): ExternalChange => ({
    kind: 'dir',
    category,
    code,
    unit: { kind: 'dir', dir },
    base: b,
    ours: o,
    theirs: t,
  });

  if (b && !o && !t) return made('conflicting', 'save/dir-missing');
  if (!b && o && t) return made('conflicting', 'save/dir-taken');
  if (!b && o && !t) return null; // 我方新建 / 改名进来：盘上本来就没有
  if (!b && !o && t) return made('untouched'); // 外部新建了一张表
  if (b && !o && t) {
    // 我方删 / 改名走，盘上还在：对面在里面改过东西才是冲突（我们的删除会吞掉它）。
    return base !== undefined && theirs !== undefined && unitsDiffer(base, theirs)
      ? made('conflicting', 'save/external-edited')
      : null;
  }
  if (b && o && !t) {
    // 外部删了这张表：我方没碰就吸收删除；我方有改动就会被吞掉 → 冲突。
    return base !== undefined && ours !== undefined && unitsDiffer(base, ours)
      ? made('conflicting', 'save/external-deleted')
      : made('untouched');
  }
  return null; // 三边都在：结构没变，逐单元判
}

/** 三边都在的 sheet：逐单元比。 */
export function unitChanges(
  dir: string,
  base: SheetSnapshot | undefined,
  ours: SheetSnapshot | undefined,
  theirs: SheetSnapshot | undefined,
): ExternalChange[] {
  const changes: ExternalChange[] = [];

  const rows = Math.max(base?.data.length ?? 0, ours?.data.length ?? 0, theirs?.data.length ?? 0);
  for (let row = 0; row < rows; row += 1) {
    const found = rowChange(dir, row, rowOf(base, row), rowOf(ours, row), rowOf(theirs, row));
    if (found !== null) changes.push(found);
  }

  for (const selector of union(selectorsOf(base), selectorsOf(ours), selectorsOf(theirs))) {
    const found = styleChange(
      dir,
      selector,
      declAt(base, selector),
      declAt(ours, selector),
      declAt(theirs, selector),
    );
    if (found !== null) changes.push(found);
  }

  for (const key of union(formulaKeys(base), formulaKeys(ours), formulaKeys(theirs))) {
    const found = formulaChange(
      dir,
      key,
      sourceAt(base, key),
      sourceAt(ours, key),
      sourceAt(theirs, key),
    );
    if (found !== null) changes.push(found);
  }

  for (const key of union(metaKeys(base), metaKeys(ours), metaKeys(theirs))) {
    const found = metaChange(dir, key, metaAt(base, key), metaAt(ours, key), metaAt(theirs, key));
    if (found !== null) changes.push(found);
  }

  return changes;
}

/**
 * 全量检测：三份快照进，单元级改动列表出（稳定排序）。
 *
 * 目录的增删改由目录单元代表，其子单元不再逐条列——包括冲突的整张表：
 * 那时清单里只有一条 `dir:X`，理由与三元都够看清是怎么回事。
 */
export function diffSnapshots(input: ReconcileInput): ExternalChange[] {
  const dirs = union([...input.base.keys()], [...input.ours.keys()], [...input.theirs.keys()]);
  const changes: ExternalChange[] = [];

  for (const dir of dirs) {
    const base = input.base.get(dir);
    const ours = input.ours.get(dir);
    const theirs = input.theirs.get(dir);
    const basePresent = base !== undefined;
    const oursPresent = ours !== undefined;
    const theirsPresent = theirs !== undefined;

    if (basePresent !== oursPresent || basePresent !== theirsPresent) {
      // 整张表的增删：目录单元一个就够，子单元（它们在三边里残缺）不再逐条报。
      const structural = dirChangeFor(dir, base, ours, theirs);
      if (structural !== null) changes.push(structural);
      continue;
    }
    changes.push(...unitChanges(dir, base, ours, theirs));
  }

  return changes.sort((left, right) => compareUnits(left.unit, right.unit));
}

/** 冲突子集。 */
export function conflictsOf(changes: readonly ExternalChange[]): ExternalChange[] {
  return changes.filter((change) => change.category === 'conflicting');
}
