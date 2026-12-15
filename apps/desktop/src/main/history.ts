/**
 * 主进程持有的**唯一**撤销 / 重做栈（设计见 `docs/design/undo.md`）。
 *
 * 撤销单位是 Document 的不可变快照（"状态逆"），不是手写拼出来的反向 Transaction：
 * Document 的快照本来就是不可变的值，`apply` 每步只产出新快照，换回操作前那份就能
 * 精确覆盖所有 op（值 / 样式 / 行列增删 / 隐藏 / 宽高 / meta / 公式 / sheet 结构），
 * 也不需要为 `rows.delete` 这类会跨表重映射公式的操作手算逆事务。
 *
 * 这个类不 import Electron，也不碰 fs：主进程会话把 `record` / `undo` / `redo` 接到
 * `Document.restoreSnapshot` 上，单测直接用内存 / 临时目录跑同一份逻辑。
 */
import type { DocumentSnapshot, Transaction } from '@sheetdown/model';

/** 历史深度：条数 + 估算字节数双上限（到限丢最旧的；单条超字节上限则不收）。 */
export interface HistoryLimits {
  readonly maxEntries: number;
  readonly maxBytes: number;
}

export const DEFAULT_HISTORY_LIMITS: HistoryLimits = {
  maxEntries: 100,
  maxBytes: 64 * 1024 * 1024,
};

export interface HistoryCounts {
  readonly undo: number;
  readonly redo: number;
}

/** 恢复一份快照时需要的目录名提示：目标快照里的表名 → baseline 里实际占着的目录名。 */
export type RestoreRenames = ReadonlyMap<string, string>;

export interface HistoryRestore {
  readonly snapshot: DocumentSnapshot;
  readonly renames: RestoreRenames;
}

interface CellTarget {
  readonly sheet: string;
  readonly row: number;
  readonly col: number;
}

interface ActionEntry {
  /** 操作前的快照（撤销目标） */
  readonly before: DocumentSnapshot;
  /** 操作后的快照（重做目标） */
  readonly after: DocumentSnapshot;
  /** 撤销时把旧名字指回 baseline 里已改成的目录名（只对 `sheet.rename` 有值） */
  readonly undoRenames: RestoreRenames;
  /** 重做时反向指回去 */
  readonly redoRenames: RestoreRenames;
  readonly bytes: number;
  /** 操作前快照里仍是公式格的坐标（`sheet:row:col`，0 起算）：用来把重算回写并进同一步撤销 */
  readonly beforeFormulas: ReadonlySet<string>;
  /**
   * 敲公式时会自动落成两笔事务（先 `formula.set`，值算回来再 `cells.set`）；
   * 记下第一笔，让紧随其后的同格值事务并进同一条历史项（一次用户动作 = 一步撤销）。
   */
  readonly pendingFormula: CellTarget | null;
}

function addString(size: number, text: string): number {
  // UTF-16 两字节 + 对象头估算；只是上限判据，不追求与 V8 堆完全一致。
  return size + 16 + text.length * 2;
}

function valueBytes(value: unknown): number {
  if (typeof value === 'string') return addString(0, value);
  if (typeof value === 'number' || typeof value === 'boolean') return 8;
  if (value === null || value === undefined) return 8;
  if (Array.isArray(value)) {
    let size = 16;
    for (const item of value) size += valueBytes(item);
    return size;
  }
  if (typeof value === 'object') {
    let size = 16;
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      size = addString(size, key) + valueBytes(item);
    }
    return size;
  }
  return 8;
}

/** 估算一份快照占用的内存字节数（用于字节上限的取舍；共享的不可变表会被重复计入，偏保守）。 */
export function snapshotBytes(snapshot: DocumentSnapshot): number {
  let size = 64;
  for (const [dir, sheet] of snapshot.sheets) {
    size = addString(size, dir) + 128;
    for (const row of sheet.data) {
      size += 24;
      for (const cell of row) {
        size += cell.kind === 'text' ? addString(16, cell.value) : addString(16, cell.literal);
      }
    }
    for (const rule of sheet.rules) {
      size = addString(addString(size + 16, rule.selector), rule.decl);
    }
    if (sheet.metaRaw !== null) size += valueBytes(sheet.metaRaw);
    for (const formula of sheet.formulas) {
      size = addString(size + 24, formula.source);
    }
    size += 64;
  }
  return size;
}

function renamesOf(transaction: Transaction): { undo: RestoreRenames; redo: RestoreRenames } {
  const undo = new Map<string, string>();
  const redo = new Map<string, string>();
  for (const op of transaction.ops) {
    if (op.op !== 'sheet.rename') continue;
    undo.set(op.sheet, op.to);
    redo.set(op.to, op.sheet);
  }
  return { undo, redo };
}

function targetOfCoord(sheet: string, coord: string): CellTarget | null {
  const match = /^([A-Z]+)(\d+)$/u.exec(coord);
  if (match === null) return null;
  const letters = match[1] ?? '';
  const row = Number(match[2]) - 1;
  if (!Number.isInteger(row) || row < 0) return null;
  let col = 0;
  for (const ch of letters) col = col * 26 + (ch.charCodeAt(0) - 64);
  col -= 1;
  if (!Number.isInteger(col) || col < 0) return null;
  return { sheet, row, col };
}

function singleFormulaSet(transaction: Transaction): CellTarget | null {
  if (transaction.ops.length !== 1) return null;
  const op = transaction.ops[0];
  if (op === undefined || op.op !== 'formula.set' || op.source === null) return null;
  return targetOfCoord(op.sheet, op.coord);
}

/** 紧随 `formula.set` 之后的值事务：只碰同一个格子，可能还顺手重写同一条公式源。 */
function completesFormulaInput(transaction: Transaction, target: CellTarget): boolean {
  let hasValue = false;
  for (const op of transaction.ops) {
    if (op.op === 'cells.set') {
      if (op.rows.length !== 1 || (op.rows[0]?.length ?? 0) !== 1) return false;
      if (!sameTarget({ sheet: op.sheet, row: op.row, col: op.col }, target)) return false;
      hasValue = true;
      continue;
    }
    if (op.op === 'cells.clear') {
      if ((op.rows ?? 1) !== 1 || (op.cols ?? 1) !== 1) return false;
      if (!sameTarget({ sheet: op.sheet, row: op.row, col: op.col }, target)) return false;
      hasValue = true;
      continue;
    }
    if (op.op === 'formula.set' && op.source !== null) {
      const coord = targetOfCoord(op.sheet, op.coord);
      if (coord === null || !sameTarget(coord, target)) return false;
      continue;
    }
    return false;
  }
  return hasValue;
}

function sameTarget(left: CellTarget, right: CellTarget): boolean {
  return left.sheet === right.sheet && left.row === right.row && left.col === right.col;
}

function formulasOf(snapshot: DocumentSnapshot): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const [dir, sheet] of snapshot.sheets) {
    for (const formula of sheet.formulas) {
      keys.add(`${dir}:${formula.coordinate.row - 1}:${formula.coordinate.col - 1}`);
    }
  }
  return keys;
}

/** 这次事务是不是只写了若干"原本就是公式格"的值（引擎重算回写，属于上一步用户动作的尾巴）。 */
function isRecalcTail(transaction: Transaction, formulaCells: ReadonlySet<string>): boolean {
  let touched = false;
  for (const op of transaction.ops) {
    if (op.op === 'cells.set') {
      for (let rowOffset = 0; rowOffset < op.rows.length; rowOffset += 1) {
        const row = op.rows[rowOffset] ?? [];
        for (let colOffset = 0; colOffset < row.length; colOffset += 1) {
          touched = true;
          if (!formulaCells.has(`${op.sheet}:${op.row + rowOffset}:${op.col + colOffset}`)) {
            return false;
          }
        }
      }
      continue;
    }
    if (op.op !== 'cells.clear') return false;
    const rows = op.rows ?? 1;
    const cols = op.cols ?? 1;
    for (let rowOffset = 0; rowOffset < rows; rowOffset += 1) {
      for (let colOffset = 0; colOffset < cols; colOffset += 1) {
        touched = true;
        if (!formulaCells.has(`${op.sheet}:${op.row + rowOffset}:${op.col + colOffset}`)) {
          return false;
        }
      }
    }
  }
  return touched;
}

export class UndoHistory {
  readonly #limits: HistoryLimits;
  readonly #undo: ActionEntry[] = [];
  readonly #redo: ActionEntry[] = [];

  constructor(limits: Partial<HistoryLimits> = {}) {
    this.#limits = {
      maxEntries: limits.maxEntries ?? DEFAULT_HISTORY_LIMITS.maxEntries,
      maxBytes: limits.maxBytes ?? DEFAULT_HISTORY_LIMITS.maxBytes,
    };
  }

  counts(): HistoryCounts {
    return { undo: this.#undo.length, redo: this.#redo.length };
  }

  /** 当前栈里估算占用的字节数（单测 / 诊断用）。 */
  bytes(): { undo: number; redo: number } {
    const sum = (list: readonly ActionEntry[]): number =>
      list.reduce((total, entry) => total + entry.bytes, 0);
    return { undo: sum(this.#undo), redo: sum(this.#redo) };
  }

  /**
   * 记一笔已成功落到 Document 上的用户动作：操作前是 `before`，操作后取当前快照 `after`。
   * 新动作清空 redo（标准编辑器语义）。
   */
  record(before: DocumentSnapshot, after: DocumentSnapshot, transaction: Transaction): void {
    const last = this.#undo[this.#undo.length - 1];
    if (last !== undefined) {
      const formulaPair =
        last.pendingFormula !== null && completesFormulaInput(transaction, last.pendingFormula);
      const recalcTail = isRecalcTail(transaction, last.beforeFormulas);
      if (formulaPair || recalcTail) {
        this.#undo[this.#undo.length - 1] = { ...last, after, pendingFormula: null };
        this.#redo.length = 0;
        this.#trim();
        return;
      }
    }
    const renames = renamesOf(transaction);
    const entry: ActionEntry = {
      before,
      after,
      undoRenames: renames.undo,
      redoRenames: renames.redo,
      bytes: snapshotBytes(before),
      beforeFormulas: formulasOf(before),
      pendingFormula: singleFormulaSet(transaction),
    };
    this.#undo.push(entry);
    this.#redo.length = 0;
    this.#trim();
  }

  /** 弹出最近一步并返回要恢复的旧快照；没有历史返回 `null`。 */
  undo(current: DocumentSnapshot): HistoryRestore | null {
    const entry = this.#undo.pop();
    if (entry === undefined) return null;
    this.#redo.push({ ...entry, after: current, pendingFormula: null });
    this.#trim();
    return { snapshot: entry.before, renames: entry.undoRenames };
  }

  /** 重新套用刚刚撤销的一步；没有可重做的返回 `null`。 */
  redo(current: DocumentSnapshot): HistoryRestore | null {
    const entry = this.#redo.pop();
    if (entry === undefined) return null;
    this.#undo.push({ ...entry, before: current, pendingFormula: null });
    this.#trim();
    return { snapshot: entry.after, renames: entry.redoRenames };
  }

  /** 显式失效：重载、外部改动吸收、冲突调和、换 workbook 都清空两边。 */
  clear(): void {
    this.#undo.length = 0;
    this.#redo.length = 0;
  }

  #trim(): void {
    this.#trimStack(this.#undo);
    this.#trimStack(this.#redo);
  }

  #trimStack(stack: ActionEntry[]): void {
    let total = stack.reduce((sum, entry) => sum + entry.bytes, 0);
    while (
      stack.length > 0 &&
      (stack.length > this.#limits.maxEntries || total > this.#limits.maxBytes)
    ) {
      const dropped = stack.shift();
      if (dropped !== undefined) total -= dropped.bytes;
    }
  }
}
