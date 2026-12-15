/**
 * 保存前审阅模型：**内存快照 vs baseline** 的纯函数比较。
 *
 * 三条纪律（每条都有用例钉住）：
 *
 * 1. **不读盘、不写盘、不改任何状态**。输入只有 `Document` 内存里的当前快照、baseline 快照
 *    与 revision；这里没有 `Storage`，也不调用 `buildSavePlan` / `checkExternal`（它们会读盘）。
 * 2. **粒度与保存的语义单位对齐**：`data.tsv` 按行对齐（插入 / 删除不会把后面的行说成改了），
 *    修改行只列改了的单元格；`style.css` 按选择器最后一条规则；`formula.tsv` 按坐标；
 *    `meta.toml` 按键；目录动作来自与 `SavePlan` 同一个 `structureDiff`。
 * 3. **总量有上限**：最多带出 `REVIEW_ITEM_LIMIT` 条具体改动，其余只计数（`hidden`），
 *    避免一次批量粘贴把巨型模型塞进 IPC 与渲染层；`total` 始终是准确的全量条数。
 */
import { declToString } from '@sheetdown/codec';
import type {
  Cell,
  MetaValue,
  ReviewChange,
  ReviewDeclChange,
  ReviewDeclValue,
  ReviewFileChanges,
  ReviewModel,
  ReviewSheetChanges,
  ReviewStructureChange,
  SheetData,
  SheetSnapshot,
} from '@sheetdown/model';
import { cellValue, colName, isEmptyCell, REVIEW_ITEM_LIMIT } from '@sheetdown/model';
import { alignRowSequences, cellsEqual, rowsEqual, trimRow } from './data-patch.js';
import { coordKey } from './formula-patch.js';
import { metaValueEqual } from './meta-patch.js';
import { compareCodeUnits } from './sheets.js';
import { structureDiff } from './structure-diff.js';
import { declOf, declsEqual, declTokens } from './style-patch.js';

interface Collector {
  total: number;
  shown: number;
  readonly limit: number;
}

/** 记一条改动：总数 +1；还没到上限就实际存进去（工厂只在要存时才构造对象）。 */
function emit<T extends ReviewChange>(target: T[], state: Collector, make: () => T): void {
  state.total += 1;
  if (state.shown >= state.limit) return;
  target.push(make());
  state.shown += 1;
}

/* ------------------------------------------------------------------ data.tsv */

function valueOfCell(cell: Cell | undefined): string {
  return cell === undefined ? '' : cellValue(cell);
}

function rowCells(row: readonly Cell[] | undefined): { column: string; value: string }[] {
  if (row === undefined) return [];
  return trimRow(row).map((cell, index) => ({
    column: colName(index + 1),
    value: cellValue(cell),
  }));
}

function headerOf(
  current: SheetSnapshot,
  base: SheetSnapshot | undefined,
  row: number,
  col: number,
): string | null {
  if (row === 0) return null;
  const headerRow = current.data[0] ?? base?.data[0];
  const cell = headerRow?.[col];
  if (cell === undefined || isEmptyCell(cell)) return null;
  const text = cellValue(cell);
  return text === '' ? null : text;
}

function dataChanges(
  current: SheetSnapshot,
  base: SheetSnapshot | undefined,
  target: ReviewChange[],
  state: Collector,
): void {
  const baseRows: SheetData = base?.data ?? [];
  const curRows: SheetData = current.data;
  if (baseRows === curRows) return;

  const matches = alignRowSequences(baseRows, curRows);
  let baseAt = 0;
  let curAt = 0;

  const emitGap = (baseFrom: number, baseTo: number, curFrom: number, curTo: number): void => {
    const baseCount = baseTo - baseFrom;
    const curCount = curTo - curFrom;
    const paired = Math.min(baseCount, curCount);

    for (let offset = 0; offset < paired; offset += 1) {
      const baseRow = baseRows[baseFrom + offset];
      const curRow = curRows[curFrom + offset];
      if (rowsEqual(baseRow, curRow)) continue;
      const oldTrimmed = trimRow(baseRow);
      const newTrimmed = trimRow(curRow);
      const width = Math.max(oldTrimmed.length, newTrimmed.length);
      const rowIndex = curFrom + offset;
      for (let col = 0; col < width; col += 1) {
        if (cellsEqual(oldTrimmed[col], newTrimmed[col])) continue;
        const column = colName(col + 1);
        const oldValue = valueOfCell(oldTrimmed[col]);
        const newValue = valueOfCell(newTrimmed[col]);
        emit(target, state, () => ({
          kind: 'cell-modified',
          row: rowIndex,
          column,
          header: headerOf(current, base, rowIndex, col),
          oldValue,
          newValue,
        }));
      }
    }

    for (let offset = paired; offset < baseCount; offset += 1) {
      const rowIndex = baseFrom + offset;
      const cells = rowCells(baseRows[rowIndex]);
      emit(target, state, () => ({ kind: 'row-deleted', row: rowIndex, cells }));
    }
    for (let offset = paired; offset < curCount; offset += 1) {
      const rowIndex = curFrom + offset;
      const cells = rowCells(curRows[rowIndex]);
      emit(target, state, () => ({ kind: 'row-added', row: rowIndex, cells }));
    }
  };

  for (const match of matches) {
    emitGap(baseAt, match.base, curAt, match.target);
    baseAt = match.base + 1;
    curAt = match.target + 1;
  }
  emitGap(baseAt, baseRows.length, curAt, curRows.length);
}

/* ------------------------------------------------------------------ style.css */

function declValueOf(decl: { readonly key: string; readonly value: unknown }): string {
  if (typeof decl.value === 'boolean') return String(decl.value);
  if (decl.value === null) return decl.key === 'color' || decl.key === 'bg' ? 'none' : 'auto';
  return String(decl.value);
}

function declValues(decl: string): ReviewDeclValue[] {
  return declTokens(decl).map((token) =>
    token.decl === null
      ? { key: token.text, value: token.text }
      : { key: token.decl.key, value: declValueOf(token.decl) },
  );
}

interface DeclEntry {
  /** 归一后的完整声明，用来判断语义是否变了 */
  readonly canonical: string;
  readonly value: string;
}

function declMap(decl: string): Map<string, DeclEntry> {
  const map = new Map<string, DeclEntry>();
  for (const token of declTokens(decl)) {
    if (token.decl === null) {
      map.set(token.text, { canonical: `raw:${token.text}`, value: token.text });
    } else {
      map.set(token.decl.key, {
        canonical: declToString(token.decl),
        value: declValueOf(token.decl),
      });
    }
  }
  return map;
}

function selectorsOf(base: SheetSnapshot | undefined, current: SheetSnapshot): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const rule of [...(base?.rules ?? []), ...current.rules]) {
    if (seen.has(rule.selector)) continue;
    seen.add(rule.selector);
    out.push(rule.selector);
  }
  return out;
}

function styleChanges(
  current: SheetSnapshot,
  base: SheetSnapshot | undefined,
  target: ReviewChange[],
  state: Collector,
): void {
  for (const selector of selectorsOf(base, current)) {
    const oldDecl = declOf(base?.rules ?? [], selector);
    const newDecl = declOf(current.rules, selector);
    if (declsEqual(oldDecl, newDecl)) continue;

    if (oldDecl === '') {
      emit(target, state, () => ({
        kind: 'rule-added',
        selector,
        decls: declValues(newDecl),
      }));
      continue;
    }
    if (newDecl === '') {
      emit(target, state, () => ({
        kind: 'rule-deleted',
        selector,
        decls: declValues(oldDecl),
      }));
      continue;
    }

    const before = declMap(oldDecl);
    const after = declMap(newDecl);
    const changed: ReviewDeclChange[] = [];
    for (const [key, oldEntry] of before) {
      const newEntry = after.get(key);
      if (newEntry !== undefined && newEntry.canonical === oldEntry.canonical) continue;
      changed.push({
        key,
        oldValue: oldEntry.value,
        newValue: newEntry === undefined ? null : newEntry.value,
      });
    }
    for (const [key, newEntry] of after) {
      if (!before.has(key)) changed.push({ key, oldValue: null, newValue: newEntry.value });
    }
    const oldRaw = oldDecl;
    const newRaw = newDecl;
    emit(target, state, () => ({
      kind: 'rule-modified',
      selector,
      decls: changed,
      oldDecl: oldRaw,
      newDecl: newRaw,
    }));
  }
}

/* ------------------------------------------------------------------ formula.tsv */

interface FormulaEntry {
  readonly coord: string;
  readonly source: string;
}

function formulaMap(sheet: SheetSnapshot | undefined): Map<string, FormulaEntry> {
  const map = new Map<string, FormulaEntry>();
  for (const formula of sheet?.formulas ?? []) {
    map.set(coordKey(formula.coordinate), {
      coord: `${colName(formula.coordinate.col)}${formula.coordinate.row}`,
      source: formula.source,
    });
  }
  return map;
}

function compareCoordKeys(left: string, right: string): number {
  const [lr, lc] = left.split(':').map(Number);
  const [rr, rc] = right.split(':').map(Number);
  return (lr as number) - (rr as number) || (lc as number) - (rc as number);
}

function formulaChanges(
  current: SheetSnapshot,
  base: SheetSnapshot | undefined,
  target: ReviewChange[],
  state: Collector,
): void {
  const before = formulaMap(base);
  const after = formulaMap(current);
  const keys = new Set<string>([...before.keys(), ...after.keys()]);
  const sorted = [...keys].sort(compareCoordKeys);
  for (const key of sorted) {
    const oldEntry = before.get(key);
    const newEntry = after.get(key);
    if (oldEntry === undefined && newEntry !== undefined) {
      emit(target, state, () => ({
        kind: 'formula-added',
        coord: newEntry.coord,
        source: newEntry.source,
      }));
    } else if (oldEntry !== undefined && newEntry === undefined) {
      emit(target, state, () => ({
        kind: 'formula-deleted',
        coord: oldEntry.coord,
        source: oldEntry.source,
      }));
    } else if (
      oldEntry !== undefined &&
      newEntry !== undefined &&
      oldEntry.source !== newEntry.source
    ) {
      emit(target, state, () => ({
        kind: 'formula-modified',
        coord: newEntry.coord,
        oldSource: oldEntry.source,
        newSource: newEntry.source,
      }));
    }
  }
}

/* ------------------------------------------------------------------ meta.toml */

function metaText(value: MetaValue): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value instanceof Date) return value.toISOString();
  return JSON.stringify(value);
}

function metaChanges(
  current: SheetSnapshot,
  base: SheetSnapshot | undefined,
  target: ReviewChange[],
  state: Collector,
): void {
  const before = base?.metaRaw ?? null;
  const after = current.metaRaw;
  const keys = new Set<string>([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]);
  for (const key of [...keys].sort(compareCodeUnits)) {
    const inBase = before !== null && Object.hasOwn(before, key);
    const inAfter = after !== null && Object.hasOwn(after, key);
    if (inBase === inAfter && metaValueEqual(before?.[key], after?.[key])) continue;
    const oldValue = inBase && before !== null ? metaText(before[key] as MetaValue) : null;
    const newValue = inAfter && after !== null ? metaText(after[key] as MetaValue) : null;
    emit(target, state, () => ({ kind: 'meta-changed', key, oldValue, newValue }));
  }
}

/* ------------------------------------------------------------------ 全量 */

export interface ReviewInput {
  readonly revision: number;
  /** 当前内存快照（`Document.snapshot().sheets`） */
  readonly current: ReadonlyMap<string, SheetSnapshot>;
  /** baseline 的解析结果（不是磁盘现状；`Document` 只在打开 / 成功写出之后更新它） */
  readonly baseline: ReadonlyMap<string, SheetSnapshot>;
}

export function buildReview(input: ReviewInput): ReviewModel {
  const state: Collector = { total: 0, shown: 0, limit: REVIEW_ITEM_LIMIT };
  const diff = structureDiff(input.current, new Set(input.baseline.keys()));
  const movedFrom = new Set(diff.renamed.values());

  const names = new Set<string>([...input.current.keys(), ...input.baseline.keys()]);
  for (const moved of movedFrom) names.delete(moved);
  const ordered = [...names].sort(compareCodeUnits);

  const sheets: ReviewSheetChanges[] = [];
  for (const name of ordered) {
    const current = input.current.get(name);
    const inBaseline = input.baseline.has(name);

    let structure: ReviewStructureChange | null = null;
    if (current !== undefined && diff.renamed.has(name)) {
      structure = {
        kind: 'sheet-rename',
        sheet: name,
        from: diff.renamed.get(name) as string,
        to: name,
      };
    } else if (current !== undefined && !inBaseline) {
      structure = { kind: 'sheet-create', sheet: name, from: null, to: name };
    } else if (current === undefined && inBaseline) {
      structure = { kind: 'sheet-trash', sheet: name, from: name, to: null };
    }

    let keptStructure: ReviewStructureChange | null = null;
    if (structure !== null) {
      state.total += 1;
      if (state.shown < state.limit) {
        state.shown += 1;
        keptStructure = structure;
      }
    }

    const files: ReviewFileChanges[] = [];
    if (current !== undefined) {
      const base = input.baseline.get(current.diskDir ?? current.dir);
      const collect = (
        file: ReviewFileChanges['file'],
        fill: (target: ReviewChange[]) => void,
      ): void => {
        const changes: ReviewChange[] = [];
        fill(changes);
        if (changes.length > 0) files.push({ file, changes });
      };
      collect('data.tsv', (target) => dataChanges(current, base, target, state));
      collect('style.css', (target) => styleChanges(current, base, target, state));
      collect('formula.tsv', (target) => formulaChanges(current, base, target, state));
      collect('meta.toml', (target) => metaChanges(current, base, target, state));
    }

    if (keptStructure !== null || files.length > 0) {
      sheets.push({ sheet: name, structure: keptStructure, files });
    }
  }

  const hidden = state.total - state.shown;
  return {
    revision: input.revision,
    sheets,
    total: state.total,
    shown: state.shown,
    hidden,
    limit: state.limit,
    truncated: hidden > 0,
  };
}
