/**
 * `ExternalReport.changes` → 界面能画的行级 diff 模型。
 *
 * 判定不在这里：变更单元全部来自 `external-diff.ts` 的 `diffSnapshots()`（经
 * `Document.externalDiff()` 走与 `checkExternal()` 同一条 `reportOf()`）。这里只做两件事：
 * 1. 按 sheet 把 `row` 单元合并成变更块，并从 ours / theirs 两份快照补上下各
 *    `EXTERNAL_DIFF_CONTEXT_LINES` 行上下文；
 * 2. 把 style / formula / meta / dir 单元整理成左右两侧的值（不做三方合并）。
 */
import type {
  Cell,
  ExternalChange,
  ExternalDiffModel,
  ExternalDiffRowHunk,
  ExternalDiffRowLine,
  ExternalDiffSheet,
  ExternalDiffSide,
  ExternalDiffUnitHunk,
  MetaValue,
  SheetSnapshot,
} from '@sheetdown/model';
import { cellValue, EXTERNAL_DIFF_CONTEXT_LINES } from '@sheetdown/model';
import { rowOf, unitKey } from './external-diff.js';

type RowChange = Extract<ExternalChange, { kind: 'row' }>;
type UnitChange = Exclude<ExternalChange, RowChange>;

function rowTexts(sheet: SheetSnapshot | undefined, row: number): readonly string[] | null {
  const cells: readonly Cell[] | undefined = rowOf(sheet, row);
  if (cells === undefined) return null;
  return cells.map((cell) => cellValue(cell));
}

function metaText(value: MetaValue): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value instanceof Date) return value.toISOString();
  return JSON.stringify(value);
}

function metaSide(value: MetaValue | undefined): ExternalDiffSide {
  if (value === undefined) return { present: false, text: '' };
  return { present: true, text: metaText(value) };
}

function unitHunk(change: UnitChange): ExternalDiffUnitHunk {
  const base = {
    key: unitKey(change.unit),
    sheet: change.kind === 'dir' ? change.unit.dir : change.unit.sheet,
    category: change.category,
    code: change.code,
  };
  switch (change.kind) {
    case 'style':
      return {
        ...base,
        kind: 'style',
        ours: { present: change.ours !== '', text: change.ours },
        theirs: { present: change.theirs !== '', text: change.theirs },
      };
    case 'formula':
      return {
        ...base,
        kind: 'formula',
        ours: { present: change.ours !== null, text: change.ours ?? '' },
        theirs: { present: change.theirs !== null, text: change.theirs ?? '' },
      };
    case 'meta':
      return {
        ...base,
        kind: 'meta',
        ours: metaSide(change.ours),
        theirs: metaSide(change.theirs),
      };
    case 'dir':
      return {
        ...base,
        kind: 'dir',
        ours: { present: change.ours, text: '' },
        theirs: { present: change.theirs, text: '' },
      };
  }
}

function rowHunks(
  sheet: string,
  changes: readonly RowChange[],
  oursSheet: SheetSnapshot | undefined,
  theirsSheet: SheetSnapshot | undefined,
  context: number,
): ExternalDiffRowHunk[] {
  const changedByRow = new Map<number, RowChange>();
  for (const change of changes) changedByRow.set(change.unit.row, change);
  const changedRows = [...changedByRow.keys()].sort((left, right) => left - right);
  if (changedRows.length === 0) return [];

  const rowCount = Math.max(
    oursSheet?.data.length ?? 0,
    theirsSheet?.data.length ?? 0,
    (changedRows[changedRows.length - 1] ?? 0) + 1,
  );

  interface Block {
    start: number;
    end: number;
    readonly rows: number[];
  }
  const blocks: Block[] = [];
  for (const row of changedRows) {
    const start = Math.max(0, row - context);
    const end = Math.min(rowCount - 1, row + context);
    const last = blocks[blocks.length - 1];
    if (last !== undefined && start <= last.end + 1) {
      last.end = Math.max(last.end, end);
      last.rows.push(row);
    } else {
      blocks.push({ start, end, rows: [row] });
    }
  }

  return blocks.map((block) => {
    const lines: ExternalDiffRowLine[] = [];
    for (let row = block.start; row <= block.end; row += 1) {
      const change = changedByRow.get(row);
      lines.push({
        row,
        changed: change !== undefined,
        ours: rowTexts(oursSheet, row),
        theirs: rowTexts(theirsSheet, row),
        category: change?.category ?? null,
      });
    }
    const conflicting = block.rows.find((row) => changedByRow.get(row)?.category === 'conflicting');
    return {
      kind: 'row',
      sheet,
      changedRows: block.rows,
      category: conflicting !== undefined ? 'conflicting' : 'untouched',
      code:
        conflicting === undefined ? null : (changedByRow.get(conflicting)?.code ?? 'save/conflict'),
      lines,
    };
  });
}

export interface ExternalDiffInput {
  readonly dir: string;
  readonly title: string;
  readonly changes: readonly ExternalChange[];
  readonly ours: ReadonlyMap<string, SheetSnapshot>;
  readonly theirs: ReadonlyMap<string, SheetSnapshot>;
  readonly context?: number;
}

/**
 * 纯函数：把 `diffSnapshots()` 的单元清单投影成带上下文的行级 diff 模型。
 *
 * `ours` 是当前内存快照，`theirs` 是磁盘快照；两侧都缺失的行用 `null` 表示（与空行不同）。
 */
export function buildExternalDiffModel(input: ExternalDiffInput): ExternalDiffModel {
  const context = input.context ?? EXTERNAL_DIFF_CONTEXT_LINES;
  const order: string[] = [];
  const bySheet = new Map<string, ExternalChange[]>();
  for (const change of input.changes) {
    const sheet = change.kind === 'dir' ? change.unit.dir : change.unit.sheet;
    let list = bySheet.get(sheet);
    if (list === undefined) {
      list = [];
      bySheet.set(sheet, list);
      order.push(sheet);
    }
    list.push(change);
  }

  const sheets: ExternalDiffSheet[] = order.map((sheet) => {
    const changes = bySheet.get(sheet) ?? [];
    const hunks: ExternalDiffRowHunk[] = [];
    const rowChanges: RowChange[] = [];
    for (const change of changes) {
      if (change.kind === 'row') rowChanges.push(change);
    }
    hunks.push(
      ...rowHunks(sheet, rowChanges, input.ours.get(sheet), input.theirs.get(sheet), context),
    );
    const unitHunks: ExternalDiffUnitHunk[] = [];
    for (const change of changes) {
      if (change.kind === 'row') continue;
      unitHunks.push(unitHunk(change));
    }
    return { sheet, hunks: [...hunks, ...unitHunks] };
  });

  return {
    dir: input.dir,
    title: input.title,
    total: input.changes.length,
    sheets,
  };
}
