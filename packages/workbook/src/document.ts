/**
 * Document 引擎：打开与快照 · 单元格 / 样式 / formula / meta 事务 · 四个受管文件的 SavePlan。
 *
 * 设计稿：`docs/design/document.md`。这里只实现 v0.1 定下的东西——
 * 打开与快照、事务（`cells.*` / `style.*` / `formula.set` / `meta.set`）、dirty、SavePlan、保存。
 *
 * 四条不变量（每条都有用例钉住）：
 *
 * 1. **baseline 是字节**。`baselineFiles` 存的是"打开时读到的字节"+"它的严格 UTF-8 解码"，
 *    并且入账时校验 `encode(text) === bytes`；不成立就标 `patchable: false`，保存退回整文件重写。
 *    每次写成后它被换成"我们刚写下的字节"——只有一个变量，不是两份。
 * 2. **保存 = 在保存时重读的磁盘字节上做区间替换**。`base` 永远是 `buildSavePlan` 那一刻
 *    重读到的文本，不是 baseline 缓存；一次外部 `sd fmt` 之后偏移照样对。
 * 3. **只改 dirty 的区间**：`data.tsv` 是行、`style.css` 是规则、`formula.tsv` 是坐标；
 *    未触碰的字节逐字节保留（行终符、注释、decl 排版都不动）。
 * 4. **`meta.toml` 整文件重写**，但未知键原样带回；内容没变就不写。
 *
 * 不做：sheet 结构操作、冲突检测与 3-way merge、watch、草稿、undo。
 */
import {
  checkStyle,
  declToString,
  loadMeta,
  parseDecl,
  parseFormulaCoordinate,
  parseFormulaTsv,
  parseSelector,
  parseStyleCss,
  parseTsv,
  saveMetaTable,
  serializeFormulaTsv,
  serializeStyleCss,
  serializeTsv,
} from '@sheetdown/codec';
import type {
  ApplyResult,
  Cell,
  CellsClearOp,
  CellsSetOp,
  CheckIssue,
  Decl,
  Document,
  DocumentOp,
  DocumentSnapshot,
  FileWrite,
  FormulaCell,
  FormulaSetOp,
  IssueLevel,
  MetaSetOp,
  MetaTable,
  OpenedWorkbook,
  SavePlan,
  SaveResult,
  SheetData,
  SheetSnapshot,
  StyleClearOp,
  StyleKey,
  StyleRule,
  StyleSetOp,
  Transaction,
  TransactionProblem,
  WorkbookIssue,
} from '@sheetdown/model';
import { EMPTY_CELL, isNumberLiteral, MAX_COLUMNS, MAX_ROWS } from '@sheetdown/model';
import { checkWorkbook } from './check-workbook.js';
import { cellsEqual, dirtyRows, planDataPatch, rowsEqual, trimRow } from './data-patch.js';
import {
  coordKey,
  coordName,
  dirtyCoordinates,
  formulaFileShouldBeDeleted,
  planFormulaPatch,
} from './formula-patch.js';
import {
  absorbedMetaKeys,
  dirtyMetaKeys,
  mergeMetaTable,
  metaTableEqual,
  metaView,
} from './meta-patch.js';
import { openWorkbook } from './open.js';
import { withFiles } from './overlay.js';
import { applySplices } from './patch.js';
import {
  DATA_FILE,
  FORMULA_FILE,
  INDEX_FILE,
  listSheetDirs,
  META_FILE,
  STYLE_FILE,
} from './sheets.js';
import { joinPath, type Storage } from './storage.js';
import {
  declOf,
  declsEqual,
  dirtySelectors,
  planStylePatch,
  rulesWithClear,
  rulesWithSet,
} from './style-patch.js';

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

/**
 * patch 自检失败：**内部不变式被破坏**，不是诊断。
 *
 * 这意味着"写下去的文件读回来不是我们算的那份"。把它降级成一条 issue 再继续，就是带着已知
 * 损坏去写盘。所以直接抛错，并且不写任何文件：`file` 是受影响的 workbook 相对路径，
 * `problems` 是具体到规则 / 坐标 / 行的说明。
 */
export class DocumentSelfCheckError extends Error {
  readonly file: string;
  readonly problems: readonly string[];

  constructor(file: string, problems: readonly string[]) {
    super(`patch 自检失败（${file}）：${problems.join('；')}。没有写任何文件。`);
    this.name = 'DocumentSelfCheckError';
    this.file = file;
    this.problems = problems;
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

/** 一个 sheet 当前的脏单位（保存期间也要用：决定哪些单位从磁盘吸收、哪些保留）。 */
interface SheetDirty {
  readonly rows: Set<number>;
  readonly selectors: Set<string>;
  readonly coords: Set<string>;
  readonly keys: Set<string>;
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

/** 从打开结果与原文建快照：规则 / meta / formula 都要带上，否则它们永远 dirty 不了，也保存不出去。 */
function snapshotSheets(
  opened: OpenedWorkbook,
  files: ReadonlyMap<string, BaselineFile>,
): Map<string, SheetSnapshot> {
  const sheets = new Map<string, SheetSnapshot>();
  for (const sheet of opened.sheets) {
    const metaText = files.get(`${sheet.dir}/${META_FILE}`)?.text;
    const metaRaw = metaText === undefined ? null : loadMeta(metaText).raw;
    sheets.set(sheet.dir, {
      dir: sheet.dir,
      data: sheet.data,
      extent: sheet.extent,
      // 区间是 baseline 解析的产物，不进快照：快照里的规则只有原文
      rules: (sheet.style?.rules ?? []).map(({ selector, decl }) => ({ selector, decl })),
      meta: sheet.meta,
      metaRaw,
      formulas: sheet.formulas,
    });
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

/** 打开：读字节 → 建快照。四个受管文件都读，但只有脏的那些会被写。 */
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

  return { files, sheets: snapshotSheets(opened, files) };
}

/* ------------------------------------------------------------------ 值比较 */

function keyText(key: { row: number; col: number }): string {
  return `${key.row}:${key.col}`;
}

function dirtyOfSheet(current: SheetSnapshot, base: SheetSnapshot | undefined): SheetDirty {
  const rows = new Set(dirtyRows(current.data, base?.data ?? []));
  const selectors = new Set(dirtySelectors(current.rules, base?.rules ?? []));
  const coords = new Set(dirtyCoordinates(current.formulas, base?.formulas ?? []));
  const keys = new Set(dirtyMetaKeys(current.metaRaw, base?.metaRaw ?? null));
  return { rows, selectors, coords, keys };
}

function dirtyUnitsOf(
  current: ReadonlyMap<string, SheetSnapshot>,
  baseline: ReadonlyMap<string, SheetSnapshot>,
): string[] {
  const units: string[] = [];
  for (const [sheetDir, sheet] of current) {
    const base = baseline.get(sheetDir);
    const dirty = dirtyOfSheet(sheet, base);

    for (const row of dirty.rows) {
      const target = trimRow(sheet.data[row]);
      const source = trimRow(base?.data[row]);
      const width = Math.max(target.length, source.length);
      for (let col = 0; col < width; col += 1) {
        if (!cellsEqual(target[col], source[col])) units.push(`cell:${sheetDir}:${row}:${col}`);
      }
    }
    for (const selector of dirty.selectors) units.push(`style:${sheetDir}:${selector}`);
    for (const coord of dirty.coords) units.push(`formula:${sheetDir}:${coordName(coord)}`);
    for (const key of dirty.keys) units.push(`meta:${sheetDir}:${key}`);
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

function isObject(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === 'object' && raw !== null;
}

/**
 * 把一个"事务给的 Decl"捋成规范的 Decl：值走 `declToString` → `parseDecl` 这一圈，
 * 于是合法性判定只有一处（codec），Document 不另写一套取值规则。
 */
function canonicalDecl(raw: unknown): Decl | null {
  if (!isObject(raw) || typeof raw.key !== 'string' || !('value' in raw)) return null;
  const candidate = raw as unknown as Decl;
  let text: string;
  try {
    text = declToString(candidate);
  } catch {
    return null; // 键不认识
  }
  const parsed = parseDecl(text);
  return parsed.decl;
}

/** 样式属性能不能用在这个选择器上：判据复用 `checkStyle`（spec 03 §6 的唯一实现）。 */
function styleAttrProblem(
  selector: string,
  decl: string,
  extent: SheetSnapshot['extent'],
): string | null {
  const issues = checkStyle({ rules: [{ selector, decl }] }, extent).filter(
    (issue) => issue.level === 'error',
  );
  return issues.length === 0 ? null : (issues[0] as { message: string }).message;
}

/** 计算一条样式事务落到规则表上的样子；同时给出问题（校验与执行共用一份判断）。 */
function resolveStyleSet(
  op: StyleSetOp,
  sheet: SheetSnapshot,
): { rules: StyleRule[] } | { problems: TransactionProblem[] } {
  const problems: TransactionProblem[] = [];
  const parsed = parseSelector(op.selector);
  if (parsed.issue !== null) {
    problems.push(problem('transaction/bad-style', parsed.issue.message, { sheet: sheet.dir }));
    return { problems };
  }
  if (!Array.isArray(op.decls) || op.decls.length === 0) {
    problems.push(
      problem('transaction/bad-style', 'style.set 至少要给一条 decl。', { sheet: sheet.dir }),
    );
    return { problems };
  }

  const decls: Decl[] = [];
  for (const raw of op.decls) {
    const decl = canonicalDecl(raw);
    if (decl === null) {
      problems.push(
        problem('transaction/bad-style', `不认识的属性声明：${JSON.stringify(raw)}。`, {
          sheet: sheet.dir,
        }),
      );
      continue;
    }
    decls.push(decl);
  }
  if (problems.length > 0) return { problems };

  const candidate = declOf(rulesWithSet(sheet.rules, op.selector, decls), op.selector);
  const attr = styleAttrProblem(op.selector, candidate, sheet.extent);
  if (attr !== null) {
    problems.push(problem('transaction/bad-style', attr, { sheet: sheet.dir }));
    return { problems };
  }
  return { rules: rulesWithSet(sheet.rules, op.selector, decls) };
}

function resolveStyleClear(
  op: StyleClearOp,
  sheet: SheetSnapshot,
): { rules: StyleRule[] } | { problems: TransactionProblem[] } {
  const parsed = parseSelector(op.selector);
  if (parsed.issue !== null) {
    return {
      problems: [problem('transaction/bad-style', parsed.issue.message, { sheet: sheet.dir })],
    };
  }
  if (!Array.isArray(op.keys) || op.keys.length === 0) {
    return {
      problems: [
        problem('transaction/bad-style', 'style.clear 至少要给一个属性。', { sheet: sheet.dir }),
      ],
    };
  }
  const keys = new Set<string>(op.keys.map((key) => String(key)));
  const rules = rulesWithClear(sheet.rules, op.selector, [...keys] as StyleKey[]);
  return { rules };
}

/** `meta.set` 落到整张表上：`null` 删键、`undefined` 不动；`version` 不开放。 */
function resolveMetaSet(
  op: MetaSetOp,
  sheet: SheetSnapshot,
): { raw: MetaTable } | { problems: TransactionProblem[] } {
  const raw: Record<string, unknown> = { ...(sheet.metaRaw ?? {}) };
  const set = (key: string, value: unknown): void => {
    if (value === undefined) return;
    if (value === null) delete raw[key];
    else raw[key] = value;
  };
  set('name', op.name);
  set('order', op.order);
  set('freeze_rows', op.freezeRows);
  set('freeze_cols', op.freezeCols);

  // 判据只走 `loadMeta`：序列化再解析一圈，等价于"写出之后 sd check 会不会红"。
  let text: string;
  try {
    text = saveMetaTable(raw as MetaTable);
  } catch (error) {
    return {
      problems: [
        problem(
          'transaction/bad-meta',
          `这个值写不成 TOML：${error instanceof Error ? error.message : String(error)}。`,
          { sheet: sheet.dir },
        ),
      ],
    };
  }
  const parsed = loadMeta(text);
  const errors = parsed.issues.filter((issue) => issue.level === 'error');
  if (errors.length > 0) {
    return {
      problems: errors.map((issue) =>
        problem('transaction/bad-meta', issue.message, { sheet: sheet.dir }),
      ),
    };
  }
  return { raw: raw as MetaTable };
}

function validateCellsSet(op: CellsSetOp, sheet: SheetSnapshot): TransactionProblem[] {
  const problems: TransactionProblem[] = [];
  if (!Array.isArray(op.rows) || op.rows.length === 0) {
    problems.push(
      problem('transaction/bad-op', 'cells.set 至少要给一行。', { sheet: sheet.dir, row: op.row }),
    );
    return problems;
  }
  if (op.row + op.rows.length > MAX_ROWS) {
    problems.push(
      problem('transaction/out-of-range', '写入的行数超出 Excel 上限。', {
        sheet: sheet.dir,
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
          sheet: sheet.dir,
          row: op.row + offset,
        }),
      );
      continue;
    }
    widest = Math.max(widest, row.length);
    for (let column = 0; column < row.length; column += 1) {
      const found = cellProblem(row[column], sheet.dir, op.row + offset, op.col + column);
      if (found !== null) problems.push(found);
    }
  }

  if (op.col + widest > MAX_COLUMNS) {
    problems.push(
      problem('transaction/out-of-range', '写入的列数超出 Excel 上限。', {
        sheet: sheet.dir,
        row: op.row,
        col: op.col,
      }),
    );
  }
  return problems;
}

function validateOp(
  op: DocumentOp,
  sheets: ReadonlyMap<string, SheetSnapshot>,
): TransactionProblem[] {
  const sheet = sheets.get(op.sheet);
  if (sheet === undefined) {
    return [
      problem('transaction/sheet-not-found', `没有名为 ${op.sheet} 的 sheet。`, {
        sheet: op.sheet,
      }),
    ];
  }

  switch (op.op) {
    case 'style.set': {
      const resolved = resolveStyleSet(op, sheet);
      return 'problems' in resolved ? resolved.problems : [];
    }
    case 'style.clear': {
      const resolved = resolveStyleClear(op, sheet);
      return 'problems' in resolved ? resolved.problems : [];
    }
    case 'meta.set': {
      const resolved = resolveMetaSet(op, sheet);
      return 'problems' in resolved ? resolved.problems : [];
    }
    case 'formula.set': {
      if (parseFormulaCoordinate(op.coord) === null) {
        return [
          problem(
            'transaction/bad-formula',
            `坐标不合法：${op.coord}（要写成 A1 那样的大写列字母 + 1 起始行号）。`,
            { sheet: sheet.dir },
          ),
        ];
      }
      if (op.source !== null && (typeof op.source !== 'string' || !op.source.startsWith('='))) {
        return [
          problem('transaction/bad-formula', '公式必须以 = 开头；删除公式请传 null。', {
            sheet: sheet.dir,
          }),
        ];
      }
      return [];
    }
    default: {
      const size = sizeProblem(op);
      if (size !== null) return [size];
      return op.op === 'cells.clear' ? validateCellsClear(op) : validateCellsSet(op, sheet);
    }
  }
}

function sizeProblem(op: CellsSetOp | CellsClearOp): TransactionProblem | null {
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

function validateCellsClear(op: CellsClearOp): TransactionProblem[] {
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

function withData(sheet: SheetSnapshot, data: readonly (readonly Cell[])[]): SheetSnapshot {
  const normalized = normalizeSheets(data);
  return { ...sheet, data: normalized, extent: extentOf(normalized) };
}

function sheetFromData(dir: string, data: readonly (readonly Cell[])[]): SheetSnapshot {
  const normalized = normalizeSheets(data);
  return {
    dir,
    data: normalized,
    extent: extentOf(normalized),
    rules: [],
    meta: null,
    metaRaw: null,
    formulas: [],
  };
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
  return withData(sheet, next);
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

  // 清空格子连带删 formula.tsv 的条目（设计决定 4）；只改值的公式格保留条目，由调用方用 cells.set。
  const formulas = sheet.formulas.filter((formula) => {
    const row = formula.coordinate.row - 1;
    const col = formula.coordinate.col - 1;
    return !(row >= op.row && row < op.row + rows && col >= op.col && col < op.col + cols);
  });

  return { ...withData(sheet, next), formulas };
}

function applyFormulaSet(sheet: SheetSnapshot, op: FormulaSetOp): SheetSnapshot {
  const coordinate = parseFormulaCoordinate(op.coord);
  if (coordinate === null) return sheet;
  const key = keyText(coordinate);
  const rest = sheet.formulas.filter((formula) => keyText(formula.coordinate) !== key);
  const formulas =
    op.source === null ? rest : [...rest, { coordinate, source: op.source }].sort(byFormula);
  return { ...sheet, formulas };
}

function byFormula(a: FormulaCell, b: FormulaCell): number {
  return a.coordinate.row - b.coordinate.row || a.coordinate.col - b.coordinate.col;
}

/* ------------------------------------------------------------------ patch 计划 */

function notice(file: string, message: string, level: IssueLevel): CheckIssue {
  // 应用层码：`save/notice`（codes.md 的"应用层"一栏），不进 `sd check --json` 契约。
  return { level, code: 'save/notice', file, message };
}

/** 把行号（0 起算）合成 1 起算的连续区间：`items:2`、`items:5-6`。 */
function absorbedRanges(sheetDir: string, rows: readonly number[]): string[] {
  if (rows.length === 0) return [];
  const out: string[] = [];
  let start = rows[0] as number;
  let previous = start;
  for (const row of rows.slice(1)) {
    if (row === previous + 1) {
      previous = row;
      continue;
    }
    out.push(`${sheetDir}:${start + 1}${previous === start ? '' : `-${previous + 1}`}`);
    start = row;
    previous = row;
  }
  out.push(`${sheetDir}:${start + 1}${previous === start ? '' : `-${previous + 1}`}`);
  return out;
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
      next.set(op.sheet, applyOne(sheet, op));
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
    const proposed = new Map<string, string | null>();
    const issues: CheckIssue[] = [];

    for (const sheet of sheets.values()) {
      const baseSheet = baselineSheets.get(sheet.dir);
      const dirty = dirtyOfSheet(sheet, baseSheet);

      await planData(sheet, dirty, writes, proposed, issues);
      await planStyle(sheet, baseSheet, dirty, writes, proposed, issues);
      await planFormula(sheet, dirty, writes, proposed, issues);
      await planMeta(sheet, baseSheet, dirty, writes, proposed, issues);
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

  /** `data.tsv`：行内容替换，行终符继承。 */
  const planData = async (
    sheet: SheetSnapshot,
    dirty: SheetDirty,
    writes: FileWrite[],
    proposed: Map<string, string | null>,
    issues: CheckIssue[],
  ): Promise<void> => {
    if (dirty.rows.size === 0) return;
    const file = `${sheet.dir}/${DATA_FILE}`;
    const disk = await readFileBytes(storage, joinPath(dir, ...file.split('/')));
    const decoded = disk === null ? null : decodeDiskFile(disk, baselineFiles.get(file));
    if (decoded === null) {
      // 文件在磁盘上没了：新建（整份按规范形态写出）。
      const text = serializeTsv(sheet.data);
      writes.push({ kind: 'create', file, text });
      proposed.set(file, text);
      issues.push(notice(file, '磁盘上没有 data.tsv，将按快照新建。', 'warn'));
      return;
    }
    if (!decoded.patchable) {
      // 非法 UTF-8：不许 patch，只能整文件重写（并且要显式提示）。
      const text = serializeTsv(sheet.data);
      writes.push({ kind: 'whole', file, text });
      proposed.set(file, text);
      issues.push(
        notice(file, '磁盘上的字节不是严格 UTF-8，无法做行级 patch；整文件重写。', 'warn'),
      );
      return;
    }

    const patch = planDataPatch(decoded.text, parseTsv(decoded.text).data, sheet.data, [
      ...dirty.rows,
    ]);
    if (patch.problems.length > 0) {
      // 内部不变式被破坏：不许降级成一条 issue，也不许写盘。
      throw new DocumentSelfCheckError(file, patch.problems);
    }
    writes.push({ kind: 'splice', file, base: decoded.text, splices: patch.splices });
    proposed.set(file, patch.text);
  };

  /** `style.css`：只换被改那条规则的 decl 区间，新规则追加在文末。 */
  const planStyle = async (
    sheet: SheetSnapshot,
    baseSheet: SheetSnapshot | undefined,
    dirty: SheetDirty,
    writes: FileWrite[],
    proposed: Map<string, string | null>,
    issues: CheckIssue[],
  ): Promise<void> => {
    if (dirty.selectors.size === 0) return;
    const file = `${sheet.dir}/${STYLE_FILE}`;
    const selectors = [...dirty.selectors];
    const disk = await readFileBytes(storage, joinPath(dir, ...file.split('/')));
    const decoded = disk === null ? null : decodeDiskFile(disk, baselineFiles.get(file));

    const whole = (why: string): void => {
      const text = serializeStyleCss(sheet.rules);
      // 整文件重写也要过自检：写出去读回来必须还是快照里的那些规则。
      const back = parseStyleCss(text).rules;
      const problems =
        back.length === sheet.rules.length
          ? back.flatMap((rule, index) =>
              declsEqual(rule.decl, (sheet.rules[index] as StyleRule).decl)
                ? []
                : [`第 ${index + 1} 条规则（${rule.selector}）读回来不是期望值。`],
            )
          : [`重写后有 ${back.length} 条规则，快照有 ${sheet.rules.length} 条。`];
      if (problems.length > 0) throw new DocumentSelfCheckError(file, problems);
      writes.push({ kind: 'whole', file, text });
      proposed.set(file, text);
      issues.push(notice(file, why, 'warn'));
    };

    if (decoded === null) {
      const text = serializeStyleCss(sheet.rules);
      if (text === '') return;
      writes.push({ kind: 'create', file, text });
      proposed.set(file, text);
      issues.push(notice(file, '磁盘上没有 style.css，将按快照新建。', 'warn'));
      return;
    }
    if (!decoded.patchable) {
      whole('磁盘上的字节不是严格 UTF-8，无法做规则级 patch；整文件重写。');
      return;
    }

    const parsed = parseStyleCss(decoded.text);
    if (parsed.issues.some((issue) => issue.level === 'error')) {
      // 规则定位不出来（一行多规则、结构坏）：整文件重写是设计给的兜底。
      whole('磁盘上的 style.css 解析出 error，无法定位规则；整文件重写。');
      return;
    }

    const patch = planStylePatch(
      decoded.text,
      parsed.rules,
      sheet.rules,
      baseSheet?.rules ?? [],
      selectors,
    );
    if (patch.problems.length > 0) throw new DocumentSelfCheckError(file, patch.problems);
    writes.push({ kind: 'splice', file, base: decoded.text, splices: patch.splices });
    proposed.set(file, patch.text);
  };

  /** `formula.tsv`：按坐标序增 / 删 / 换行；一条不剩就删文件。 */
  const planFormula = async (
    sheet: SheetSnapshot,
    dirty: SheetDirty,
    writes: FileWrite[],
    proposed: Map<string, string | null>,
    issues: CheckIssue[],
  ): Promise<void> => {
    if (dirty.coords.size === 0) return;
    const file = `${sheet.dir}/${FORMULA_FILE}`;
    const coords = [...dirty.coords];
    const disk = await readFileBytes(storage, joinPath(dir, ...file.split('/')));
    const decoded = disk === null ? null : decodeDiskFile(disk, baselineFiles.get(file));

    const wholeFormula = (why: string): void => {
      const text = serializeFormulaTsv(sheet.formulas);
      const back = parseFormulaTsv(text).formulas;
      const same =
        back.length === sheet.formulas.length &&
        back.every(
          (formula, index) =>
            coordKey(formula.coordinate) ===
              coordKey((sheet.formulas[index] as FormulaCell).coordinate) &&
            formula.source === (sheet.formulas[index] as FormulaCell).source,
        );
      if (!same) {
        throw new DocumentSelfCheckError(file, ['整文件重写后读回来的公式不是快照里的那些。']);
      }
      writes.push({ kind: 'whole', file, text });
      proposed.set(file, text);
      issues.push(notice(file, why, 'warn'));
    };

    if (decoded === null) {
      if (sheet.formulas.length === 0) return;
      const text = serializeFormulaTsv(sheet.formulas);
      writes.push({ kind: 'create', file, text });
      proposed.set(file, text);
      issues.push(notice(file, '磁盘上没有 formula.tsv，将按快照新建。', 'warn'));
      return;
    }
    if (!decoded.patchable) {
      const text = serializeFormulaTsv(sheet.formulas);
      writes.push({ kind: 'whole', file, text });
      proposed.set(file, text);
      issues.push(
        notice(file, '磁盘上的字节不是严格 UTF-8，无法做坐标级 patch；整文件重写。', 'warn'),
      );
      return;
    }

    const parsed = parseFormulaTsv(decoded.text);
    if (parsed.issues.some((issue) => issue.level === 'error')) {
      // 坏行读不出来，也就没法保住它：整文件重写并明说（spec 05 §5 的"写回被拦"在这里落地）。
      const text = serializeFormulaTsv(sheet.formulas);
      writes.push({ kind: 'whole', file, text });
      proposed.set(file, text);
      issues.push(
        notice(
          file,
          '磁盘上的 formula.tsv 解析出 error；整文件重写（读不出来的行会消失）。',
          'warn',
        ),
      );
      return;
    }

    if (formulaFileShouldBeDeleted(parsed, sheet.formulas)) {
      writes.push({ kind: 'delete', file, base: decoded.text });
      proposed.set(file, null);
      return;
    }

    const patch = planFormulaPatch(decoded.text, parsed, sheet.formulas, coords);
    if (patch.problems.length > 0) throw new DocumentSelfCheckError(file, patch.problems);
    writes.push({ kind: 'splice', file, base: decoded.text, splices: patch.splices });
    proposed.set(file, patch.text);
  };

  /** `meta.toml`：整文件重写；未知键原样带回；内容没变就不写。 */
  const planMeta = async (
    sheet: SheetSnapshot,
    baseSheet: SheetSnapshot | undefined,
    dirty: SheetDirty,
    writes: FileWrite[],
    proposed: Map<string, string | null>,
    issues: CheckIssue[],
  ): Promise<void> => {
    if (dirty.keys.size === 0) return;
    const file = `${sheet.dir}/${META_FILE}`;
    const diskText = await readDiskText(storage, dir, file);
    const diskRaw = diskText === null ? null : loadMeta(diskText).raw;
    const baselineRaw = baseSheet?.metaRaw ?? null;
    const merged = mergeMetaTable(diskRaw, sheet.metaRaw, [...dirty.keys], baselineRaw);

    if (metaTableEqual(merged, baselineRaw)) return; // 内容没变：不写文件
    const text = saveMetaTable(merged);
    // 整文件重写同样要自检：写出去读回来必须还是我们算出的那张表。
    const back = loadMeta(text);
    if (back.raw === null || !metaTableEqual(back.raw, merged)) {
      throw new DocumentSelfCheckError(file, ['重写后读回来的 meta 表不是期望值。']);
    }
    if (diskText === null && Object.keys(merged).length === 0) return;

    if (diskText === null) {
      writes.push({ kind: 'create', file, text });
      proposed.set(file, text);
      issues.push(notice(file, '磁盘上没有 meta.toml，将按快照新建。', 'warn'));
      return;
    }
    if (diskRaw === null) {
      issues.push(
        notice(file, '磁盘上的 meta.toml 读不出来；按快照整文件重写（原内容会消失）。', 'warn'),
      );
    }
    writes.push({ kind: 'whole', file, text });
    proposed.set(file, text);
  };

  /**
   * 写成之后：baseline 前进到"我们刚写下的字节"，并把磁盘上我们没碰的单位吸收进快照。
   *
   * 不吸收的话，那些单位会立刻变成 dirty，下一次保存就会把别人的值写回旧值——那才是真正的吞数据。
   * 保存期间的新编辑留在 dirty 里（快照与写出的一致就不必动，不一致就保留快照那份）。
   *
   * 返回被吸收的单位（`items:2` / `items/style.css:3` / `items/formula.tsv:B2` / `items/meta.toml:name`）。
   */
  const adopt = (file: string, text: string, dirty: SheetDirty): readonly string[] => {
    const bytes = new TextEncoder().encode(text);
    baselineFiles.set(file, { bytes, text, patchable: true });

    const slash = file.lastIndexOf('/');
    if (slash === -1) return [];
    const sheetDir = file.slice(0, slash);
    const name = file.slice(slash + 1);
    const base = baselineSheets.get(sheetDir) ?? sheetFromData(sheetDir, []);
    const current = sheets.get(sheetDir);
    if (current === undefined) return [];

    if (name === DATA_FILE) {
      const written = normalizeSheets(parseTsv(text).data);
      baselineSheets.set(sheetDir, { ...base, data: written, extent: extentOf(written) });
      const rows: Cell[][] = [];
      const absorbed: number[] = [];
      const count = Math.max(current.data.length, written.length);
      for (let row = 0; row < count; row += 1) {
        const ours = dirty.rows.has(row);
        rows.push((ours ? current.data[row] : written[row])?.slice() ?? []);
        // 我们没碰、但磁盘上这一行已经不是快照里的值：这就是吸收进来的外部改动。
        if (!ours && !rowsEqual(current.data[row], written[row])) absorbed.push(row);
      }
      sheets.set(sheetDir, withData(current, rows));
      return absorbedRanges(sheetDir, absorbed);
    }

    if (name === STYLE_FILE) {
      const written = parseStyleCss(text).rules;
      baselineSheets.set(sheetDir, { ...base, rules: written });
      const absorbed: string[] = [];
      for (const rule of written) {
        if (dirty.selectors.has(rule.selector)) continue;
        if (declsEqual(declOf(current.rules, rule.selector), rule.decl)) continue;
        const line = text.slice(0, rule.span.start).split('\n').length;
        absorbed.push(`${file}:${line}`);
      }
      sheets.set(sheetDir, {
        ...current,
        rules: mergeRules(written, current.rules, dirty.selectors),
      });
      return absorbed;
    }

    if (name === FORMULA_FILE) {
      const written = parseFormulaTsv(text).formulas;
      baselineSheets.set(sheetDir, { ...base, formulas: written });
      const absorbed: string[] = [];
      const currentByKey = new Map(
        current.formulas.map((formula) => [coordKey(formula.coordinate), formula] as const),
      );
      for (const formula of written) {
        const key = coordKey(formula.coordinate);
        if (dirty.coords.has(key)) continue;
        if (currentByKey.get(key)?.source === formula.source) continue;
        absorbed.push(`${file}:${coordName(key)}`);
      }
      sheets.set(sheetDir, {
        ...current,
        formulas: mergeFormulas(written, current.formulas, dirty.coords),
      });
      return absorbed;
    }

    if (name === META_FILE) {
      const parsed = loadMeta(text);
      const writtenRaw = parsed.raw ?? {};
      const meta = parsed.meta;
      baselineSheets.set(sheetDir, { ...base, meta, metaRaw: writtenRaw });
      const absorbed = absorbedMetaKeys(base.metaRaw, writtenRaw, [...dirty.keys]).map(
        (key) => `${file}:${key}`,
      );
      // 只把本次真正改过的键留在快照里；没碰的键一律取磁盘现状（吸收别人的修改）。
      const mergedRaw = mergeMetaTable(writtenRaw, current.metaRaw, [...dirty.keys]);
      sheets.set(sheetDir, {
        ...current,
        meta: metaView(mergedRaw),
        metaRaw: mergedRaw,
      });
      return absorbed;
    }

    return [];
  };

  const save = async (): Promise<SaveResult> => {
    const written: string[] = [];
    const absorbed: string[] = [];

    const plan = await buildSavePlan();
    if (plan.blocked) {
      return {
        ok: false,
        blocked: true,
        written,
        conflict: null,
        failed: null,
        issues: plan.issues,
        absorbedExternal: absorbed,
      };
    }

    const dirtyBySheet = new Map<string, SheetDirty>();
    for (const sheet of sheets.values()) {
      dirtyBySheet.set(sheet.dir, dirtyOfSheet(sheet, baselineSheets.get(sheet.dir)));
    }
    const empty: SheetDirty = {
      rows: new Set(),
      selectors: new Set(),
      coords: new Set(),
      keys: new Set(),
    };

    for (const write of plan.writes) {
      const path = joinPath(dir, ...write.file.split('/'));
      const slash = write.file.lastIndexOf('/');
      const sheetDir = slash === -1 ? '' : write.file.slice(0, slash);
      const dirty = dirtyBySheet.get(sheetDir) ?? empty;

      if (write.kind === 'splice' || write.kind === 'delete') {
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
            absorbedExternal: absorbed,
          };
        }
      }

      try {
        if (write.kind === 'delete') await storage.removeFile(path);
        else {
          const text =
            write.kind === 'splice' ? applySplices(write.base, write.splices) : write.text;
          await storage.writeText(path, text);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          ok: false,
          blocked: false,
          written,
          conflict: null,
          failed: { file: write.file, message },
          issues: plan.issues,
          absorbedExternal: absorbed,
        };
      }

      written.push(write.file);
      if (write.kind === 'delete') {
        baselineFiles.delete(write.file);
        absorbed.push(...adoptDeleted(write.file));
      } else {
        const text = write.kind === 'splice' ? applySplices(write.base, write.splices) : write.text;
        absorbed.push(...adopt(write.file, text, dirty));
      }
    }

    return {
      ok: true,
      blocked: false,
      written,
      conflict: null,
      failed: null,
      issues: plan.issues,
      absorbedExternal: absorbed,
    };
  };

  /** 删掉 `formula.tsv`：baseline 里条目清空；快照没被碰过，所以保持原样（有编辑就仍在 dirty）。 */
  const adoptDeleted = (file: string): readonly string[] => {
    const slash = file.lastIndexOf('/');
    if (slash === -1) return [];
    const sheetDir = file.slice(0, slash);
    const base = baselineSheets.get(sheetDir);
    if (base !== undefined) baselineSheets.set(sheetDir, { ...base, formulas: [] });
    return [];
  };

  function applyOne(sheet: SheetSnapshot, op: DocumentOp): SheetSnapshot {
    switch (op.op) {
      case 'cells.set':
        return applySet(sheet, op);
      case 'cells.clear':
        return applyClear(sheet, op);
      case 'style.set': {
        const resolved = resolveStyleSet(op, sheet);
        return 'rules' in resolved ? { ...sheet, rules: resolved.rules } : sheet;
      }
      case 'style.clear': {
        const resolved = resolveStyleClear(op, sheet);
        return 'rules' in resolved ? { ...sheet, rules: resolved.rules } : sheet;
      }
      case 'meta.set': {
        const resolved = resolveMetaSet(op, sheet);
        if (!('raw' in resolved)) return sheet;
        return { ...sheet, meta: metaView(resolved.raw), metaRaw: resolved.raw };
      }
      case 'formula.set':
        return applyFormulaSet(sheet, op);
    }
  }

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

/**
 * 写出后快照怎么接：写出的规则是磁盘现状，快照里与之不同的（保存期间的新编辑）留在快照里。
 *
 * 与 `data.tsv` 的行合并同一个口径：被吸收的是"我们没碰"的那些，不是"我们正在改"的那些。
 */
function mergeRules(
  written: readonly StyleRule[],
  current: readonly StyleRule[],
  dirty: ReadonlySet<string>,
): StyleRule[] {
  const next = written.map((rule) => ({ selector: rule.selector, decl: rule.decl }));
  const seen = new Set<string>();
  for (const rule of current) {
    if (!dirty.has(rule.selector)) continue;
    if (seen.has(rule.selector)) continue;
    seen.add(rule.selector);
    if (declsEqual(declOf(written, rule.selector), rule.decl)) continue;
    let index = -1;
    for (let cursor = next.length - 1; cursor >= 0; cursor -= 1) {
      if ((next[cursor] as StyleRule).selector === rule.selector) {
        index = cursor;
        break;
      }
    }
    if (index === -1) next.push({ selector: rule.selector, decl: rule.decl });
    else next[index] = { selector: rule.selector, decl: rule.decl };
  }
  return next;
}

function mergeFormulas(
  written: readonly FormulaCell[],
  current: readonly FormulaCell[],
  dirty: ReadonlySet<string>,
): FormulaCell[] {
  const byKey = new Map(written.map((formula) => [coordKey(formula.coordinate), formula] as const));
  for (const formula of current) {
    const key = coordKey(formula.coordinate);
    if (!dirty.has(key)) continue;
    if (byKey.get(key)?.source === formula.source) continue;
    byKey.set(key, formula);
  }
  return [...byKey.values()].sort(byFormula);
}

/** 未使用的选择器类别导出，留给上层做属性归类用。 */
