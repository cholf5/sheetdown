/**
 * Document 引擎的第一个切片：单元格事务 + `data.tsv` 的行级 patch 保存。
 *
 * 设计稿：`docs/design/document.md`。本文件只实现 v0.1 定下的四件事——
 * 打开与快照、单元格事务（`cells.set` / `cells.clear`）、dirty、`data.tsv` 的 SavePlan。
 *
 * 三条不变量（每条都有用例钉住）：
 *
 * 1. **baseline 是字节**。`baselineFiles` 存的是"打开时读到的字节"+"它的严格 UTF-8 解码"，
 *    并且入账时校验 `encode(text) === bytes`；不成立就标 `patchable: false`，保存退回整文件重写。
 *    每次写成后它被换成"我们刚写下的字节"——只有一个变量，不是两份。
 * 2. **保存 = 在保存时重读的磁盘字节上做区间替换**。`base` 永远是 `buildSavePlan` 那一刻
 *    重读到的文本，不是 baseline 缓存；一次外部 `sd fmt` 之后偏移照样对。
 * 3. **只改 dirty 的行内容**，行终符原样继承（`patch.ts`）。未触碰行的字节逐字节保留。
 *
 * 不做：样式 / meta / formula / sheet 结构操作、冲突检测与 3-way merge、watch、草稿。
 */
import { parseTsv, serializeRow, serializeTsv } from '@sheetdown/codec';
import type {
  ApplyResult,
  Cell,
  CellsClearOp,
  CellsSetOp,
  CheckIssue,
  Document,
  DocumentOp,
  DocumentSnapshot,
  FileWrite,
  IssueLevel,
  OpenedWorkbook,
  SavePlan,
  SaveResult,
  SheetData,
  SheetSnapshot,
  Splice,
  Transaction,
  TransactionProblem,
  WorkbookIssue,
} from '@sheetdown/model';
import { EMPTY_CELL, isEmptyCell, isNumberLiteral, MAX_COLUMNS, MAX_ROWS } from '@sheetdown/model';
import { checkWorkbook } from './check-workbook.js';
import { openWorkbook } from './open.js';
import { withFiles } from './overlay.js';
import { appendSplices, applySplices, replaceLineSplice, scanLines } from './patch.js';
import {
  DATA_FILE,
  FORMULA_FILE,
  INDEX_FILE,
  listSheetDirs,
  META_FILE,
  STYLE_FILE,
} from './sheets.js';
import { joinPath, type Storage } from './storage.js';

/**
 * 打开失败：目标不是 v2 workbook（v1 布局、缺 `index.sd`），或存储本身抛错。
 *
 * `code` 取自 `openWorkbook` 已有的诊断码（`workbook/v1-layout` / `workbook/missing-index`），
 * 不新造码。error 级诊断本身**不阻止**打开（设计 §1.2）：只有上面这两条是"用不了"。
 */
export class DocumentOpenError extends Error {
  readonly code: string;
  readonly issues: readonly WorkbookIssue[];

  constructor(code: string, message: string, issues: readonly WorkbookIssue[]) {
    super(message);
    this.name = 'DocumentOpenError';
    this.code = code;
    this.issues = issues;
  }
}

/** baseline 的一个条目：字节 + 严格解码，以及"这文件能不能安全 patch"。 */
interface BaselineFile {
  readonly bytes: Uint8Array;
  readonly text: string;
  /** `encode(text) === bytes` 是否成立；不成立只许整文件重写 */
  readonly patchable: boolean;
}

/** 打开一次读到的全部东西：逐文件字节，以及它们的解析结果（快照）。 */
interface Baseline {
  readonly files: ReadonlyMap<string, BaselineFile>;
  readonly sheets: ReadonlyMap<string, SheetSnapshot>;
}

async function readFileBytes(storage: Storage, path: string): Promise<Uint8Array | null> {
  if (storage.readBytes !== undefined) return storage.readBytes(path);
  // 没有字节能力的实现只能退化为"读文本 + 认为可逆"；这时 patchable 的意义只剩"别崩"。
  const text = await storage.readText(path);
  return text === null ? null : new TextEncoder().encode(text);
}
/**
 * 严格解码。`ignoreBOM: true` 是必须的：默认行为会吃掉 BOM，那样 `encode(text)` 就少三个字节，
 * "字节相等"这条安全论证直接失效。
 */
function decodeBaselineFile(bytes: Uint8Array): BaselineFile {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    return { bytes, text, patchable: true };
  } catch {
    // 非法 UTF-8：读得回来（U+FFFD），但不许据此 patch——写回去就是静默数据损坏。
    return {
      bytes,
      text: new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes),
      patchable: false,
    };
  }
}

/** 字节相等：baseline 就是"我们最后认可的字节"，相等就不必再解码一次。 */
function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function decodeDiskFile(bytes: Uint8Array, known: BaselineFile | undefined): BaselineFile {
  return known !== undefined && sameBytes(known.bytes, bytes) ? known : decodeBaselineFile(bytes);
}

function snapshotSheets(opened: OpenedWorkbook): Map<string, SheetSnapshot> {
  const sheets = new Map<string, SheetSnapshot>();
  for (const sheet of opened.sheets) {
    sheets.set(sheet.dir, { dir: sheet.dir, data: sheet.data, extent: sheet.extent });
  }
  return sheets;
}

/** 磁盘上现在这份文件的文本（读不到返回 `null`）。严格性交给 `decodeBaselineFile`。 */
async function readDiskText(storage: Storage, dir: string, file: string): Promise<string | null> {
  const bytes = await readFileBytes(storage, joinPath(dir, ...file.split('/')));
  return bytes === null ? null : decodeBaselineFile(bytes).text;
}

function extentOf(data: SheetData): SheetSnapshot['extent'] {
  let cols = 0;
  for (const row of data) cols = Math.max(cols, row.length);
  return { rows: data.length, cols };
}

/** 打开：读字节 → 建快照。所有受管文件都读，但本切片只有 `data.tsv` 会被写。 */
async function readBaseline(storage: Storage, dir: string): Promise<Baseline> {
  const entries = await storage.listDir(dir);
  const sheetDirs = await listSheetDirs(storage, dir, entries);

  const paths: string[] = [INDEX_FILE];
  for (const sheetDir of sheetDirs) {
    for (const file of [DATA_FILE, META_FILE, STYLE_FILE, FORMULA_FILE]) {
      paths.push(`${sheetDir}/${file}`);
    }
  }

  const files = new Map<string, BaselineFile>();
  const overrides = new Map<string, string>();
  for (const file of paths) {
    const bytes = await readFileBytes(storage, joinPath(dir, ...file.split('/')));
    if (bytes === null) continue;
    const decoded = decodeBaselineFile(bytes);
    files.set(file, decoded);
    overrides.set(file, decoded.text);
  }

  // 解析与 baseline 必须来自同一份字节：所以让 openWorkbook 从这张内存表读，
  // 而不是再读一遍磁盘（两次读之间文件可能已经变了）。
  const opened = await openWorkbook(withFiles(storage, dir, overrides), dir);
  const fatal = opened.issues.find(
    (issue) => issue.code === 'workbook/v1-layout' || issue.code === 'workbook/missing-index',
  );
  if (fatal !== undefined) {
    throw new DocumentOpenError(fatal.code, fatal.message, opened.issues);
  }

  return { files, sheets: snapshotSheets(opened) };
}

/* ------------------------------------------------------------------ 值比较 */

/** 行末空单元格不是语义（spec 02 §8.1），比较前一律裁掉。 */
function trimRow(row: readonly Cell[] | undefined): readonly Cell[] {
  if (row === undefined) return [];
  let end = row.length;
  while (end > 0 && isEmptyCell(row[end - 1] as Cell)) end -= 1;
  return end === row.length ? row : row.slice(0, end);
}

function cellsEqual(left: Cell | undefined, right: Cell | undefined): boolean {
  const a = left ?? EMPTY_CELL;
  const b = right ?? EMPTY_CELL;
  if (a.kind === 'text' && b.kind === 'text') return a.value === b.value;
  if (a.kind === 'number' && b.kind === 'number') return a.literal === b.literal;
  return false;
}

function rowsEqual(left: readonly Cell[] | undefined, right: readonly Cell[] | undefined): boolean {
  const a = trimRow(left);
  const b = trimRow(right);
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (!cellsEqual(a[index], b[index])) return false;
  }
  return true;
}

/** 有差别的物理行号（0 起算）。patch 的单位是整行，所以只算到行。 */
function dirtyRows(target: SheetData, base: SheetData): number[] {
  const count = Math.max(target.length, base.length);
  const rows: number[] = [];
  for (let row = 0; row < count; row += 1) {
    if (!rowsEqual(target[row], base[row])) rows.push(row);
  }
  return rows;
}

function dirtyUnitsOf(
  current: ReadonlyMap<string, SheetSnapshot>,
  baseline: ReadonlyMap<string, SheetSnapshot>,
): string[] {
  const units: string[] = [];
  for (const [sheetDir, sheet] of current) {
    const base = baseline.get(sheetDir)?.data ?? [];
    for (const row of dirtyRows(sheet.data, base)) {
      const target = trimRow(sheet.data[row]);
      const source = trimRow(base[row]);
      const width = Math.max(target.length, source.length);
      for (let col = 0; col < width; col += 1) {
        if (!cellsEqual(target[col], source[col])) units.push(`cell:${sheetDir}:${row}:${col}`);
      }
    }
  }
  return units;
}

/* ------------------------------------------------------------------ 事务校验 */

function problem(
  code: string,
  message: string,
  where: { sheet?: string; row?: number; col?: number },
): TransactionProblem {
  return {
    code,
    message,
    ...(where.sheet === undefined ? {} : { sheet: where.sheet }),
    ...(where.row === undefined ? {} : { row: where.row }),
    ...(where.col === undefined ? {} : { col: where.col }),
  };
}

function cellProblem(
  raw: unknown,
  sheet: string,
  row: number,
  col: number,
): TransactionProblem | null {
  if (typeof raw !== 'object' || raw === null) {
    return problem('transaction/bad-cell', '单元格必须是对象。', { sheet, row, col });
  }
  const record = raw as Record<string, unknown>;
  if (record.kind === 'text') {
    return typeof record.value === 'string'
      ? null
      : problem('transaction/bad-cell', '文本单元格的 value 必须是字符串。', { sheet, row, col });
  }
  if (record.kind === 'number') {
    // 数字字面量必须是数字（文本想当数字得自己加引号）：否则写回去会被读成文本。
    return typeof record.literal === 'string' && isNumberLiteral(record.literal)
      ? null
      : problem(
          'transaction/bad-cell',
          `数字字面量不合法：${JSON.stringify(record.literal)}（文本请用 text 单元格）。`,
          { sheet, row, col },
        );
  }
  return problem('transaction/bad-cell', '单元格只能是 text 或 number。', {
    sheet,
    row,
    col,
  });
}

function sizeProblem(op: DocumentOp): TransactionProblem | null {
  if (!Number.isInteger(op.row) || !Number.isInteger(op.col) || op.row < 0 || op.col < 0) {
    return problem('transaction/out-of-range', 'row / col 必须是 ≥ 0 的整数（从 0 起算）。', {
      sheet: op.sheet,
    });
  }
  if (op.row >= MAX_ROWS || op.col >= MAX_COLUMNS) {
    return problem('transaction/out-of-range', 'row / col 超出 Excel 上限。', {
      sheet: op.sheet,
      row: op.row,
      col: op.col,
    });
  }
  return null;
}

function validateOp(
  op: DocumentOp,
  sheets: ReadonlyMap<string, SheetSnapshot>,
): TransactionProblem[] {
  if (!sheets.has(op.sheet)) {
    return [
      problem('transaction/sheet-not-found', `没有名为 ${op.sheet} 的 sheet。`, {
        sheet: op.sheet,
      }),
    ];
  }

  const size = sizeProblem(op);
  if (size !== null) return [size];

  if (op.op === 'cells.clear') {
    const rows = op.rows ?? 1;
    const cols = op.cols ?? 1;
    if (!Number.isInteger(rows) || rows < 1 || !Number.isInteger(cols) || cols < 1) {
      return [
        problem('transaction/out-of-range', 'rows / cols 必须是 ≥ 1 的整数。', {
          sheet: op.sheet,
          row: op.row,
          col: op.col,
        }),
      ];
    }
    if (op.row + rows > MAX_ROWS || op.col + cols > MAX_COLUMNS) {
      return [
        problem('transaction/out-of-range', '清空范围超出 Excel 上限。', {
          sheet: op.sheet,
          row: op.row,
          col: op.col,
        }),
      ];
    }
    return [];
  }

  const problems: TransactionProblem[] = [];
  if (!Array.isArray(op.rows) || op.rows.length === 0) {
    problems.push(
      problem('transaction/bad-op', 'cells.set 至少要给一行。', { sheet: op.sheet, row: op.row }),
    );
    return problems;
  }
  if (op.row + op.rows.length > MAX_ROWS) {
    problems.push(
      problem('transaction/out-of-range', '写入的行数超出 Excel 上限。', {
        sheet: op.sheet,
        row: op.row,
      }),
    );
  }

  let widest = 0;
  for (let offset = 0; offset < op.rows.length; offset += 1) {
    const row = op.rows[offset];
    if (!Array.isArray(row)) {
      problems.push(
        problem('transaction/bad-cell', 'cells.set 的 rows 必须是二维数组。', {
          sheet: op.sheet,
          row: op.row + offset,
        }),
      );
      continue;
    }
    widest = Math.max(widest, row.length);
    for (let column = 0; column < row.length; column += 1) {
      const found = cellProblem(row[column], op.sheet, op.row + offset, op.col + column);
      if (found !== null) problems.push(found);
    }
  }

  if (op.col + widest > MAX_COLUMNS) {
    problems.push(
      problem('transaction/out-of-range', '写入的列数超出 Excel 上限。', {
        sheet: op.sheet,
        row: op.row,
        col: op.col,
      }),
    );
  }

  return problems;
}

/* ------------------------------------------------------------------ 事务执行 */

function widthOf(data: SheetData): number {
  let width = 0;
  for (const row of data) width = Math.max(width, row.length);
  return width;
}

function padRow(row: readonly Cell[], width: number): Cell[] {
  const out = row.slice();
  while (out.length < width) out.push(EMPTY_CELL);
  return out;
}

/** 行末空单元格不丢信息（解析会补齐），所以内存里的行也按"裁掉 → 统一补齐"收敛。 */
function normalizeSheets(data: readonly (readonly Cell[])[]): SheetData {
  const stripped = data.map((row) => trimRow(row).slice());
  const width = widthOf(stripped);
  return stripped.map((row) => padRow(row, width));
}

function sheetWith(sheet: SheetSnapshot, data: readonly (readonly Cell[])[]): SheetSnapshot {
  const normalized = normalizeSheets(data);
  return { dir: sheet.dir, data: normalized, extent: extentOf(normalized) };
}

function sheetFromData(dir: string, data: readonly (readonly Cell[])[]): SheetSnapshot {
  const normalized = normalizeSheets(data);
  return { dir, data: normalized, extent: extentOf(normalized) };
}

function applySet(sheet: SheetSnapshot, op: CellsSetOp): SheetSnapshot {
  const rows = Math.max(sheet.data.length, op.row + op.rows.length);
  let widest = 0;
  for (const row of op.rows) widest = Math.max(widest, row.length);
  const width = Math.max(widthOf(sheet.data), op.col + widest);

  const next: Cell[][] = [];
  for (let row = 0; row < rows; row += 1) {
    const line = padRow(sheet.data[row] ?? [], width);
    const patch = op.rows[row - op.row];
    if (patch !== undefined) {
      for (let column = 0; column < patch.length; column += 1) {
        line[op.col + column] = patch[column] ?? EMPTY_CELL;
      }
    }
    next.push(line);
  }
  return sheetWith(sheet, next);
}

function applyClear(sheet: SheetSnapshot, op: CellsClearOp): SheetSnapshot {
  const rows = op.rows ?? 1;
  const cols = op.cols ?? 1;
  const width = widthOf(sheet.data);

  const next: Cell[][] = [];
  for (let row = 0; row < sheet.data.length; row += 1) {
    const line = padRow(sheet.data[row] ?? [], width);
    // 清空不扩张 worksheet：范围落在现有数据之外就是空操作。
    if (row >= op.row && row < op.row + rows) {
      for (let column = op.col; column < Math.min(op.col + cols, line.length); column += 1) {
        line[column] = EMPTY_CELL;
      }
    }
    next.push(line);
  }
  return sheetWith(sheet, next);
}

/* ------------------------------------------------------------------ patch 计划 */

function notice(file: string, message: string, level: IssueLevel): CheckIssue {
  // 应用层码：`save/notice`（codes.md 的"应用层"一栏），不进 `sd check --json` 契约。
  return { level, code: 'save/notice', file, message };
}

/**
 * 自检（设计 §4.4）：把写出的字节解析回来，
 * - 我们改过的行必须等于快照里的值；
 * - 没碰的行必须等于 `parse(base)` 的值。
 *
 * 第二条就是"没动未触碰字节"的语义侧证明（字节侧的证明靠 patch 构造：只覆盖 dirty 行的
 * content 区间，偏移来自 base）。
 */
function verifyPatch(
  baseRows: SheetData,
  nextText: string,
  targetRows: SheetData,
  dirty: ReadonlySet<number>,
): string[] {
  const parsed = parseTsv(nextText);
  const errors = parsed.issues.filter((issue) => issue.level === 'error');
  if (errors.length > 0) {
    return [`patch 写出的字节解析出了 error：${errors.map((item) => item.code).join(', ')}`];
  }

  const problems: string[] = [];
  const count = Math.max(baseRows.length, targetRows.length, parsed.data.length);
  for (let row = 0; row < count; row += 1) {
    const expected = dirty.has(row) ? targetRows[row] : baseRows[row];
    if (!rowsEqual(parsed.data[row], expected)) {
      const which = dirty.has(row) ? '我们改的行' : '未触碰的行';
      problems.push(`patch 自检失败：第 ${row + 1} 行（${which}）读回来不是期望值。`);
      if (problems.length >= 3) break;
    }
  }
  return problems;
}

interface DataPatch {
  readonly splices: readonly Splice[];
  readonly text: string;
  readonly problems: readonly string[];
}

/**
 * 在 `base`（保存时重读的磁盘文本）上构造 patch。
 *
 * - dirty 行 → 只替换该行的 **content**，行终符不动；
 * - 新增行（行号 ≥ base 的行数）→ 按原文件的行终符习惯追加；中间的空行也要补出来，
 *   否则后面的行会错位（行号就是物理行号）。
 */
function planDataPatch(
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

/* ------------------------------------------------------------------ Document */

/**
 * 打开一个 workbook 目录，得到一个 Document。
 *
 * 打开时**不写盘**；error 级诊断（除了 v1 布局 / 缺 index.sd）不阻止进入 Ready。
 */
export async function openDocument(storage: Storage, dir: string): Promise<Document> {
  const baseline: Baseline = await readBaseline(storage, dir);

  const baselineFiles = new Map(baseline.files);
  const baselineSheets = new Map(baseline.sheets);
  let sheets = new Map(baseline.sheets);
  let revision = 0;

  const dirtyUnits = (): string[] => dirtyUnitsOf(sheets, baselineSheets);

  const apply = (transaction: Transaction): ApplyResult => {
    const problems: TransactionProblem[] = [];
    for (const op of transaction.ops) problems.push(...validateOp(op, sheets));
    if (problems.length > 0) return { ok: false, problems };

    // 全部 op 通过才改快照：任何一条不过就整笔拒绝，快照一个字节不改。
    const next = new Map(sheets);
    for (const op of transaction.ops) {
      const sheet = next.get(op.sheet);
      if (sheet === undefined) continue;
      next.set(op.sheet, op.op === 'cells.set' ? applySet(sheet, op) : applyClear(sheet, op));
    }
    sheets = next;
    revision += 1;
    return { ok: true, revision };
  };

  const revert = (): void => {
    sheets = new Map(baselineSheets);
    revision += 1;
  };

  const buildSavePlan = async (): Promise<SavePlan> => {
    const writes: FileWrite[] = [];
    const proposed = new Map<string, string>();
    const issues: CheckIssue[] = [];
    let selfCheckFailed = false;

    for (const sheet of sheets.values()) {
      const baseSheet = baselineSheets.get(sheet.dir)?.data ?? [];
      const dirty = dirtyRows(sheet.data, baseSheet);
      if (dirty.length === 0) continue;

      const file = `${sheet.dir}/${DATA_FILE}`;
      const disk = await readFileBytes(storage, joinPath(dir, ...file.split('/')));
      const decoded = disk === null ? null : decodeDiskFile(disk, baselineFiles.get(file));
      if (decoded === null) {
        // 文件在磁盘上没了：新建（整份按规范形态写出）。
        const text = serializeTsv(sheet.data);
        writes.push({ kind: 'create', file, text });
        proposed.set(file, text);
        issues.push(notice(file, '磁盘上没有 data.tsv，将按快照新建。', 'warn'));
        continue;
      }

      if (!decoded.patchable) {
        // 非法 UTF-8：不许 patch，只能整文件重写（并且要显式提示）。
        const text = serializeTsv(sheet.data);
        writes.push({ kind: 'whole', file, text });
        proposed.set(file, text);
        issues.push(
          notice(file, '磁盘上的字节不是严格 UTF-8，无法做行级 patch；整文件重写。', 'warn'),
        );
        continue;
      }

      const patch = planDataPatch(decoded.text, parseTsv(decoded.text).data, sheet.data, dirty);
      if (patch.problems.length > 0) {
        selfCheckFailed = true;
        for (const message of patch.problems) issues.push(notice(file, message, 'error'));
        continue;
      }
      writes.push({ kind: 'splice', file, base: decoded.text, splices: patch.splices });
      proposed.set(file, patch.text);
    }

    if (selfCheckFailed) {
      // 写之前就发现"写下去会不对"：一个字节都不写。
      return { revision, writes: [], issues, blocked: true };
    }

    if (writes.length === 0) {
      // 没有要写的文件：不跑 check、不碰磁盘（保存一份不产生 diff 的文档不该有副作用）。
      return { revision, writes: [], issues: [], blocked: false };
    }

    // check 闸门：跑在**拟写出的字节**上（改动的文件用目标文本，其余用磁盘现状）。
    const report = await checkWorkbook(withFiles(storage, dir, proposed), dir);
    issues.push(...report.issues);

    const blocked = issues.some((issue) => issue.level === 'error');
    return { revision, writes: blocked ? [] : writes, issues, blocked };
  };

  /**
   * 写成之后：baseline 前进到"我们刚写下的字节"。
   *
   * 快照也顺带吸收 base 里我们没碰的行（外部改动）：不吸收的话，那些行会立刻变成 dirty，
   * 下一次保存就会把它们写回旧值——那才是真正的吞数据。保存期间的新编辑留在 dirty 里。
   */
  const adopt = (file: string, text: string, dirty: ReadonlySet<number>): void => {
    const bytes = new TextEncoder().encode(text);
    baselineFiles.set(file, { bytes, text, patchable: true });

    const slash = file.lastIndexOf('/');
    if (slash === -1 || file.slice(slash + 1) !== DATA_FILE) return;
    const sheetDir = file.slice(0, slash);
    const written = normalizeSheets(parseTsv(text).data);
    baselineSheets.set(sheetDir, sheetFromData(sheetDir, written));

    const current = sheets.get(sheetDir);
    if (current === undefined) return;

    const rows: Cell[][] = [];
    const count = Math.max(current.data.length, written.length);
    for (let row = 0; row < count; row += 1) {
      rows.push((dirty.has(row) ? current.data[row] : written[row])?.slice() ?? []);
    }
    sheets.set(sheetDir, sheetWith(current, rows));
  };

  const save = async (): Promise<SaveResult> => {
    const plan = await buildSavePlan();
    if (plan.blocked) {
      return {
        ok: false,
        blocked: true,
        written: [],
        conflict: null,
        failed: null,
        issues: plan.issues,
      };
    }

    const dirtyBySheet = new Map<string, Set<number>>();
    for (const sheet of sheets.values()) {
      const base = baselineSheets.get(sheet.dir)?.data ?? [];
      dirtyBySheet.set(sheet.dir, new Set(dirtyRows(sheet.data, base)));
    }

    const written: string[] = [];
    for (const write of plan.writes) {
      const path = joinPath(dir, ...write.file.split('/'));

      if (write.kind === 'splice') {
        // 写前重读：check 看不到的那一层（TOCTOU）靠这一条兜住。
        const now = await readDiskText(storage, dir, write.file);
        if (now !== write.base) {
          return {
            ok: false,
            blocked: false,
            written,
            conflict: { file: write.file },
            failed: null,
            issues: plan.issues,
          };
        }
      }

      const text = write.kind === 'splice' ? applySplices(write.base, write.splices) : write.text;
      try {
        await storage.writeText(path, text);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          ok: false,
          blocked: false,
          written,
          conflict: null,
          failed: { file: write.file, message },
          issues: plan.issues,
        };
      }

      written.push(write.file);
      const slash = write.file.lastIndexOf('/');
      const sheetDir = slash === -1 ? '' : write.file.slice(0, slash);
      adopt(write.file, text, dirtyBySheet.get(sheetDir) ?? new Set());
    }

    return { ok: true, blocked: false, written, conflict: null, failed: null, issues: plan.issues };
  };

  return {
    dir,
    get revision() {
      return revision;
    },
    get dirty() {
      return dirtyUnits().length > 0;
    },
    snapshot(): DocumentSnapshot {
      return { revision, sheets };
    },
    dirtyUnits,
    apply,
    revert,
    buildSavePlan,
    save,
  };
}
