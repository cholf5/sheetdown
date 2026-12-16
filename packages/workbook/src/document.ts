/**
 * Document 引擎：打开与快照 · 单元格 / 样式 / formula / meta 事务 · sheet 结构事务 · SavePlan。
 *
 * 设计稿：`docs/design/document.md`。这里只实现 v0.1 定下的东西——
 * 打开与快照、事务（`cells.*` / `style.*` / `formula.set` / `meta.set` /
 * `sheet.create` / `sheet.rename` / `sheet.delete`）、dirty、SavePlan、保存。
 *
 * 六条不变量（每条都有用例钉住）：
 *
 * 1. **baseline 是字节**。`baselineFiles` 存的是"打开时读到的字节"+"它的严格 UTF-8 解码"，
 *    并且入账时校验 `encode(text) === bytes`；不成立就标 `patchable: false`，保存退回整文件重写。
 *    每次写成后它被换成"我们刚写下的字节"——只有一个变量，不是两份。
 * 2. **保存 = 在保存时重读的磁盘字节上做区间替换**。`base` 永远是 `buildSavePlan` 那一刻
 *    重读到的文本，不是 baseline 缓存；一次外部 `sd fmt` 之后偏移照样对。
 * 3. **只改 dirty 的区间**：`data.tsv` 是行、`style.css` 是规则、`formula.tsv` 是坐标；
 *    未触碰的字节逐字节保留（行终符、注释、decl 排版都不动）。
 * 4. **`meta.toml` 整文件重写**，但未知键原样带回；内容没变就不写。
 * 5. **sheet 身份 = 目录名**（spec 01 §3）。`sheet.rename` 改的是目录名，不是只改显示名；
 *    有 `meta.name` 时一并改成新名。跨表公式引用**不自动改**（spec 05 的改名护栏），只报数量。
 * 6. **删除只移进 `.trash/`**，永不 `rm`；目标名撞车就换后缀，**绝不覆盖**已存在的条目。
 *
 * 结构动作与文件写的**先后顺序固定**在一个步骤列表里（`SavePlan.steps`）：
 * `.trash/` 目录 → 删除 → 新建 → 改名 → 文件写。删除的 sheet 不会出现在文件写里；
 * 新建的先建目录、再写 `data.tsv`；改名的先改目录名、再按新路径写它需要保存的文件。
 *
 * 外部改动（切片四）：`checkExternal()` 把 base / ours / theirs 逐单元比一遍（纯函数在
 * `external-diff.ts`）；`save()` 先过这道闸门，**冲突时一个字节都不写**；三种出口是
 * `resolveReload()` / `resolveKeepMine()` / `resolveMerge()`（纯函数在 `reconcile.ts`）。
 * 冲突与吸收的单位都是**整行 / 整条规则 / 单个坐标 / 单个 meta 键 / 整张表（目录名）**。
 *
 * 不做：watch、草稿、undo、逐 hunk 的合并 UI。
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
  remapSelectorForColEdit,
  remapSelectorForRowEdit,
  remapSelectorsForRowSort,
  rewriteFormulaForColEdit,
  rewriteFormulaForRowEdit,
  saveMetaTable,
  scanFormulaReferences,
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
  ColsDeleteOp,
  ColsInsertOp,
  Decl,
  Document,
  DocumentOp,
  DocumentSnapshot,
  ExternalChange,
  ExternalDiffModel,
  ExternalReport,
  FileWrite,
  FormulaCell,
  FormulaSetOp,
  IssueLevel,
  MergeChoices,
  MergeResult,
  MetaSetOp,
  MetaTable,
  OpenedWorkbook,
  ReviewModel,
  RowsAppendOp,
  RowsDeleteOp,
  RowsInsertOp,
  RowsSortOp,
  SavePlan,
  SaveResult,
  SaveStep,
  SheetCreateOp,
  SheetData,
  SheetDeleteOp,
  SheetMetaInput,
  SheetRenameOp,
  SheetSnapshot,
  StyleClearOp,
  StyleKey,
  StyleRule,
  StyleSetOp,
  Transaction,
  TransactionProblem,
  WorkbookIssue,
} from '@sheetdown/model';
import {
  colName,
  EMPTY_CELL,
  isNumberLiteral,
  MAX_COLUMNS,
  MAX_ROWS,
  sortRowRange,
} from '@sheetdown/model';
import { checkWorkbook } from './check-workbook.js';
import { cellsEqual, dirtyRows, planDataPatch, rowsEqual, trimRow } from './data-patch.js';
import { conflictsOf, diffSnapshots } from './external-diff.js';
import { buildExternalDiffModel } from './external-diff-view.js';
import {
  coordKey,
  coordName,
  dirtyCoordinates,
  formulaFileShouldBeDeleted,
  mergeFormulas,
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
import { type StructureOverlay, withFiles } from './overlay.js';
import { applySplices } from './patch.js';
import { reconcile } from './reconcile.js';
import { buildReview } from './review.js';
import {
  compareCodeUnits,
  DATA_FILE,
  FORMULA_FILE,
  INDEX_FILE,
  listSheetDirs,
  MANAGED_FILES,
  META_FILE,
  STYLE_FILE,
  TRASH_DIR,
} from './sheets.js';
import { baseName, joinPath, type Storage } from './storage.js';
import {
  actionLabel,
  actionPaths,
  freeTrashPath,
  occupiedBySheet,
  pathExists,
  pathInsideWorkbook,
} from './structure.js';
import { structureDiff } from './structure-diff.js';
import {
  declOf,
  declsEqual,
  dirtySelectors,
  mergeRules,
  planStylePatch,
  rulesWithClear,
  rulesWithSet,
  selectorRenames,
} from './style-patch.js';
import { sheetNameProblem } from './write.js';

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

/**
 * 结构不变量被破坏：**内部状态自相矛盾**，不是诊断，也不是用户的错。
 *
 * 典型来源只有一个："改名意图"被某个地方偷偷维护成了与 baseline 不一致的样子
 * （`sheet.diskDir` 指向一个不存在的目录，或者与目录名相同）。继续保存的后果是把一次改名
 * 走成"新建 + 原目录进 `.trash`"——数据不丢，但用户看到表被复制了一份。所以直接抛。
 */
export class DocumentInvariantError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(`Document 的结构状态自相矛盾：${problems.join('；')}。没有写任何文件。`);
    this.name = 'DocumentInvariantError';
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
      diskDir: null,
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

/** 根结构坏掉的那种错误：出现它就"这个文档现在不可用"，不是"有冲突"。 */
function fatalIssueOf(opened: OpenedWorkbook): WorkbookIssue | undefined {
  return opened.issues.find(
    (issue) => issue.code === 'workbook/v1-layout' || issue.code === 'workbook/missing-index',
  );
}

/**
 * 读磁盘：**不抛**，把"根结构坏了"作为一个值返回。
 *
 * 为什么宽容：一个已经打开的文档遇到 `index.sd` 被外部删掉，正确的反应是**报结构冲突**、
 * 让上层进 Conflict、让用户选怎么处理，而不是把整个 Document 抛崩。只有真的决定不了的时候
 * （`v1-layout`：目录被换成了一个 `.sd` 文件，sheet 一个都读不出来）才允许由调用方抛。
 *
 * `readable` 说"sheets 这张表可不可信"：`workbook/missing-index` 只是缺根文件，
 * sheet 目录照常读得出来；`workbook/v1-layout` 是连布局都不对，读出来的空表不能当成
 * "所有表都被删了"。
 */
interface DiskState extends Baseline {
  readonly fatal: WorkbookIssue | null;
  /** 整轮打开的诊断（`fatal` 时转给 `DocumentOpenError`） */
  readonly issues: readonly WorkbookIssue[];
  readonly readable: boolean;
}

async function readDiskState(storage: Storage, dir: string): Promise<DiskState> {
  const entries = await storage.listDir(dir);
  const sheetDirs = await listSheetDirs(storage, dir, entries);

  const paths: string[] = [INDEX_FILE];
  for (const sheetDir of sheetDirs) {
    for (const file of MANAGED_FILES) {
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
  const fatal = fatalIssueOf(opened) ?? null;
  return {
    files,
    sheets: snapshotSheets(opened, files),
    fatal,
    issues: opened.issues,
    readable: fatal === null || fatal.code !== 'workbook/v1-layout',
  };
}

/** 打开：读字节 → 建快照。根结构坏了就抛（这时它还不是一个 Document）。 */
async function readBaseline(storage: Storage, dir: string): Promise<Baseline> {
  const state = await readDiskState(storage, dir);
  if (state.fatal !== null) {
    throw new DocumentOpenError(state.fatal.code, state.fatal.message, state.issues);
  }
  return { files: state.files, sheets: state.sheets };
}

/* ------------------------------------------------------------------ 值比较 */

/** 快照里这张表对应的**磁盘**目录名：改过名、还没落盘时是旧名字，否则就是它自己。 */
function diskDirOf(sheet: SheetSnapshot): string {
  return sheet.diskDir ?? sheet.dir;
}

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
    const base = baseline.get(diskDirOf(sheet));
    const dirty = dirtyOfSheet(sheet, base);

    for (const row of dirty.rows) {
      const target = trimRow(sheet.data[row]);
      const source = trimRow(base?.data[row]);
      const width = Math.max(target.length, source.length);
      let anyCell = false;
      for (let col = 0; col < width; col += 1) {
        if (!cellsEqual(target[col], source[col])) {
          units.push(`cell:${sheetDir}:${row}:${col}`);
          anyCell = true;
        }
      }
      // **行本身**（存在 / 不存在）也是语义：一行空行只能靠行数表达（spec 02 §3）。
      // 不单列这个单元，"末尾加 3 行空行"就是 0 个 dirty 单元：保存按钮灰着，点了也没反应。
      if (!anyCell) units.push(`row:${sheetDir}:${row}`);
    }
    for (const selector of dirty.selectors) units.push(`style:${sheetDir}:${selector}`);
    for (const coord of dirty.coords) units.push(`formula:${sheetDir}:${coordName(coord)}`);
    for (const key of dirty.keys) units.push(`meta:${sheetDir}:${key}`);
  }

  // sheet 结构：存在 / 不存在都由快照与 baseline 的差集推出（不用操作历史）。
  // 改名 = 旧名字"不存在" + 新名字"存在"，于是两个单位，重试时能一起推进。
  // 注意这里按**名字**判：内容仍算在 `diskDir` 指向的那个目录名下（`diskDirOf` 负责这一点）。
  const structural = new Set<string>();
  for (const sheetDir of current.keys()) {
    if (!baseline.has(sheetDir)) structural.add(`sheet:${sheetDir}`);
  }
  for (const sheetDir of baseline.keys()) {
    if (!current.has(sheetDir)) structural.add(`sheet:${sheetDir}`);
  }
  units.push(...[...structural].sort());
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

/* ------------------------------------------------------------------ 行插入 / 删除 */

type RowsEditOp = RowsInsertOp | RowsDeleteOp;
type RowsPlan =
  | {
      readonly updates: ReadonlyMap<string, SheetSnapshot>;
      /** 成功计划附带的人话提醒（排序的引用提示）；不阻断事务 */
      readonly warnings?: readonly string[];
    }
  | { readonly problems: readonly TransactionProblem[] };

function rowEditOf(op: RowsEditOp): {
  readonly kind: 'insert' | 'delete';
  readonly at: number;
  readonly count: number;
} {
  return { kind: op.op === 'rows.insert' ? 'insert' : 'delete', at: op.at, count: op.count };
}

/**
 * 行插入 / 删除的完整计划：目标表的数据 / 规则 / meta.freeze_rows / 公式，
 * 以及**其它表**里指向这张表的跨表公式引用。校验与执行共用这一份（不写第二套判断）。
 *
 * 删除被任一仍存在的公式引用到的行 → 整笔拒绝（`transaction/bad-formula`），
 * 消息里点名哪个公式（表!坐标 源）引用了哪一段；认不出的公式写法同样拒绝。
 */
function planRowsOp(op: RowsEditOp, sheets: ReadonlyMap<string, SheetSnapshot>): RowsPlan {
  const sheet = sheets.get(op.sheet);
  if (sheet === undefined) {
    return {
      problems: [
        problem('transaction/sheet-not-found', `没有名为 ${op.sheet} 的 sheet。`, {
          sheet: op.sheet,
        }),
      ],
    };
  }
  const problems: TransactionProblem[] = [];
  if (!Number.isInteger(op.at) || !Number.isInteger(op.count) || op.count < 1 || op.at < 0) {
    return {
      problems: [
        problem('transaction/bad-op', `${op.op} 的 at 必须是非负整数、count 必须是 ≥ 1 的整数。`, {
          sheet: sheet.dir,
          row: op.at,
        }),
      ],
    };
  }
  const rowCount = sheet.extent.rows;
  if (op.op === 'rows.insert') {
    if (op.at > rowCount) {
      return {
        problems: [
          problem(
            'transaction/out-of-range',
            `插入位置 ${op.at} 超出当前行数（${rowCount} 行）：at 必须在 0..${rowCount} 之间。`,
            { sheet: sheet.dir, row: op.at },
          ),
        ],
      };
    }
    if (rowCount + op.count > MAX_ROWS) {
      return {
        problems: [
          problem('transaction/out-of-range', '插入后行数超出 Excel 上限。', {
            sheet: sheet.dir,
            row: op.at,
          }),
        ],
      };
    }
  } else if (op.at + op.count > rowCount) {
    return {
      problems: [
        problem(
          'transaction/out-of-range',
          `删除范围 [${op.at}, ${op.at + op.count}) 超出当前行数（${rowCount} 行）。`,
          { sheet: sheet.dir, row: op.at },
        ),
      ],
    };
  }

  const edit = rowEditOf(op);

  // 1. 样式选择器（行维度重映射；纯列选择器原样不动）
  const rules: StyleRule[] = [];
  for (const rule of sheet.rules) {
    const remapped = remapSelectorForRowEdit(rule.selector, edit);
    if (!remapped.ok) {
      problems.push(problem('transaction/bad-style', remapped.message, { sheet: sheet.dir }));
      continue;
    }
    if (remapped.selector === null) continue;
    rules.push(
      remapped.selector === rule.selector ? rule : { selector: remapped.selector, decl: rule.decl },
    );
  }
  if (problems.length > 0) return { problems };

  // 2. 目标表自己的公式坐标 + 所有公式（含跨表引用）的 A1 引用重写
  const nextFormulas: FormulaCell[] = [];
  for (const formula of sheet.formulas) {
    const row0 = formula.coordinate.row - 1;
    let nextRow: number;
    if (edit.kind === 'insert') {
      nextRow = row0 >= edit.at ? formula.coordinate.row + edit.count : formula.coordinate.row;
      if (nextRow > MAX_ROWS) {
        problems.push(
          problem('transaction/out-of-range', '公式坐标重映射后超出 Excel 行上限。', {
            sheet: sheet.dir,
            row: nextRow,
          }),
        );
        continue;
      }
    } else {
      if (row0 >= edit.at && row0 < edit.at + edit.count) continue; // 公式格随行一起删除
      nextRow =
        row0 >= edit.at + edit.count ? formula.coordinate.row - edit.count : formula.coordinate.row;
    }
    const rewritten = rewriteFormulaForRowEdit(formula.source, {
      formulaSheet: sheet.dir,
      targetSheet: sheet.dir,
      edit,
    });
    if (!rewritten.ok) {
      const where = `${sheet.dir}!${coordName(coordKey(formula.coordinate))}`;
      problems.push(
        problem(
          'transaction/bad-formula',
          edit.kind === 'delete'
            ? `删除行被公式引用：${where} 的公式 ${formula.source} ${rewritten.message}。`
            : `无法重映射公式 ${where}（${formula.source}）：${rewritten.message}。`,
          { sheet: sheet.dir, row: formula.coordinate.row, col: formula.coordinate.col },
        ),
      );
      continue;
    }
    nextFormulas.push({
      coordinate: { row: nextRow, col: formula.coordinate.col },
      source: rewritten.source,
    });
  }
  if (problems.length > 0) return { problems };
  nextFormulas.sort(byFormula);

  const updates = new Map<string, SheetSnapshot>();

  // 3. 其它表的公式：只有指向目标表的引用会改
  for (const [otherDir, other] of sheets) {
    if (otherDir === sheet.dir) continue;
    let changed = false;
    const formulas: FormulaCell[] = [];
    let failed = false;
    for (const formula of other.formulas) {
      const rewritten = rewriteFormulaForRowEdit(formula.source, {
        formulaSheet: otherDir,
        targetSheet: sheet.dir,
        edit,
      });
      if (!rewritten.ok) {
        const where = `${otherDir}!${coordName(coordKey(formula.coordinate))}`;
        problems.push(
          problem(
            'transaction/bad-formula',
            edit.kind === 'delete'
              ? `删除行被公式引用：${where} 的公式 ${formula.source} ${rewritten.message}。`
              : `无法重映射公式 ${where}（${formula.source}）：${rewritten.message}。`,
            { sheet: otherDir, row: formula.coordinate.row, col: formula.coordinate.col },
          ),
        );
        failed = true;
        continue;
      }
      if (rewritten.changed) changed = true;
      formulas.push(
        rewritten.changed ? { coordinate: formula.coordinate, source: rewritten.source } : formula,
      );
    }
    if (failed) continue;
    if (changed) updates.set(otherDir, { ...other, formulas });
  }
  if (problems.length > 0) return { problems };

  // 4. 值：插行 = 原样下移 + 空行（宽度 = 当前最大列数）；删行 = 切掉 [at, at+count)
  const width = widthOf(sheet.data);
  let nextData: readonly (readonly Cell[])[];
  if (edit.kind === 'insert') {
    const blanks: Cell[][] = [];
    for (let index = 0; index < edit.count; index += 1) blanks.push(padRow([], width));
    nextData = [...sheet.data.slice(0, edit.at), ...blanks, ...sheet.data.slice(edit.at)];
  } else {
    nextData = [...sheet.data.slice(0, edit.at), ...sheet.data.slice(edit.at + edit.count)];
  }
  const withNewData = withData(sheet, nextData);

  // 5. meta.freeze_rows：插在冻结区内跟着加；删除减去重叠并夹在合法范围
  let metaRaw = sheet.metaRaw;
  let meta = sheet.meta;
  const rawFreeze = metaRaw?.freeze_rows;
  if (typeof rawFreeze === 'number' && Number.isInteger(rawFreeze) && rawFreeze >= 0) {
    let nextFreeze: number;
    if (edit.kind === 'insert') {
      nextFreeze = edit.at < rawFreeze ? rawFreeze + edit.count : rawFreeze;
    } else {
      const overlap = Math.max(
        0,
        Math.min(edit.at + edit.count, rawFreeze) - Math.min(edit.at, rawFreeze),
      );
      nextFreeze = rawFreeze - overlap;
    }
    nextFreeze = Math.max(0, Math.min(nextFreeze, withNewData.extent.rows));
    if (nextFreeze !== rawFreeze && metaRaw !== null) {
      metaRaw = { ...metaRaw, freeze_rows: nextFreeze };
      meta = metaView(metaRaw);
    }
  }

  updates.set(sheet.dir, {
    ...withNewData,
    rules,
    meta,
    metaRaw,
    formulas: nextFormulas,
  });
  return { updates };
}

/* ------------------------------------------------------------------ 按列排序 */

/**
 * 排序把跨行样式拆成多条之后，规则数超过这个值就在 `ApplyResult.warnings` 里提示。
 *
 * 拆分本身是线性的、语义上不可避免（一条 `A2:C10` 只覆盖被排序行的一部分时，拆不开就搬错）；
 * 代价是 `style.css` 的规则数最多涨到"每条被拆的规则 × 覆盖行数"。这里不硬性拦截——
 * 1000 条仍然可读、可 diff；超过就说明这张表的样式写法该换一种（整行单一样式 / 列选择器），
 * 用一句人话提出来，而不是替用户拒绝一次合法的排序。
 */
const SORT_RULE_WARN_LIMIT = 1000;

/**
 * 排序前扫一遍公式：**排序范围之外**的公式有引用落在被排序的行里时，返回一句人话。
 *
 * 排序和 Excel 一样**不重写引用**，所以这些公式会继续指向原来的行号——数据一换位，
 * 指向的就不是原来那行了。这里只报告，不阻断；确认框由渲染层在发事务之前弹。
 *
 * 公式格自己就在被排序的行里时不报：它跟着行走（引用同样不重写，但那是"公式随行走"的
 * Excel 口径，不属于这里要提示的"范围外公式被悄悄改指"）。整列引用（`A:A`）也不报：
 * 它引用整列，换行不改变它指向哪一列。
 */
function sortReferenceWarning(
  sheets: ReadonlyMap<string, SheetSnapshot>,
  sheetDir: string,
  at: number,
  count: number,
): string | null {
  const from = at + 1; // 1 起算、闭区间
  const to = at + count;
  let count0 = 0;
  const examples: string[] = [];
  for (const [dir, sheet] of sheets) {
    for (const formula of sheet.formulas) {
      const row0 = formula.coordinate.row - 1;
      if (dir === sheetDir && row0 >= at && row0 < at + count) continue;
      const scanned = scanFormulaReferences(formula.source);
      let hit = false;
      for (const reference of scanned.references) {
        if ((reference.sheet ?? dir) !== sheetDir) continue;
        if (reference.rowFrom === null || reference.rowTo === null) continue;
        if (reference.rowTo >= from && reference.rowFrom <= to) {
          hit = true;
          break;
        }
      }
      if (!hit) continue;
      count0 += 1;
      if (examples.length < 3) {
        examples.push(
          `${dir}!${colName(formula.coordinate.col)}${formula.coordinate.row} ${formula.source}`,
        );
      }
    }
  }
  if (count0 === 0) return null;
  const more = count0 > examples.length ? ' 等' : '';
  return `排序没有重写公式引用：${count0} 个公式引用了被排序的行（${examples.join('，')}${more}），排序后仍指向原行号。`;
}

/**
 * `rows.sort` 的完整计划：校验比较依据与实际顺序，然后重排值 / 公式条目 / 样式选择器。
 *
 * - 第 0 行（表头）永远不动：`at` 必须 ≥ 1；
 * - `sequence` 必须恰好是 `[at, at + count)` 的一个排列，并且与用快照值重算的结果逐项相同
 *   （渲染层与引擎对同一批数据只能有一种顺序）；
 * - 值整行搬、公式条目随行搬（源不重写）、行维度样式按行置换重映射；
 * - `meta.freeze_rows` / `freeze_cols` 不动：冻结的是屏幕上的前 N 行，不是某几行数据。
 */
function planSortOp(op: RowsSortOp, sheets: ReadonlyMap<string, SheetSnapshot>): RowsPlan {
  const sheet = sheets.get(op.sheet);
  if (sheet === undefined) {
    return {
      problems: [
        problem('transaction/sheet-not-found', `没有名为 ${op.sheet} 的 sheet。`, {
          sheet: op.sheet,
        }),
      ],
    };
  }
  const problems: TransactionProblem[] = [];
  if (
    !Number.isInteger(op.at) ||
    !Number.isInteger(op.count) ||
    !Number.isInteger(op.col) ||
    op.count < 2 ||
    op.at < 1
  ) {
    return {
      problems: [
        problem(
          'transaction/bad-op',
          'rows.sort 要求 at 是 ≥ 1 的整数（第 0 行是表头，永远不参与排序）、count 是 ≥ 2 的整数、col 是非负整数。',
          { sheet: sheet.dir, row: op.at },
        ),
      ],
    };
  }
  if (op.col >= MAX_COLUMNS) {
    return {
      problems: [
        problem('transaction/out-of-range', `排序列 ${op.col} 超出 Excel 列上限。`, {
          sheet: sheet.dir,
          row: op.at,
          col: op.col,
        }),
      ],
    };
  }
  const rowCount = sheet.extent.rows;
  if (op.at + op.count > rowCount) {
    return {
      problems: [
        problem(
          'transaction/out-of-range',
          `排序范围 [${op.at}, ${op.at + op.count}) 超出当前行数（${rowCount} 行）。`,
          { sheet: sheet.dir, row: op.at },
        ),
      ],
    };
  }
  if (op.direction !== 'asc' && op.direction !== 'desc') {
    return {
      problems: [
        problem('transaction/bad-op', `未知的排序方向：${String(op.direction)}。`, {
          sheet: sheet.dir,
          row: op.at,
        }),
      ],
    };
  }

  const expected = sortRowRange(sheet.data, op.at, op.count, op.col, op.direction);
  const sequence = op.sequence;
  if (!Array.isArray(sequence) || sequence.length !== op.count) {
    return {
      problems: [
        problem('transaction/bad-sort', 'rows.sort 的 sequence 长度必须等于 count。', {
          sheet: sheet.dir,
          row: op.at,
        }),
      ],
    };
  }
  const seen = new Set<number>();
  for (const row of sequence) {
    if (!Number.isInteger(row) || row < op.at || row >= op.at + op.count || seen.has(row)) {
      return {
        problems: [
          problem(
            'transaction/bad-sort',
            'rows.sort 的 sequence 必须是排序范围的一个排列（不能重复、不能越界）。',
            { sheet: sheet.dir, row: op.at },
          ),
        ],
      };
    }
    seen.add(row);
  }
  const sameOrder =
    expected.order.length === sequence.length &&
    expected.order.every((row, index) => row === sequence[index]);
  if (!sameOrder || expected.basis !== op.basis) {
    return {
      problems: [
        problem(
          'transaction/bad-sort',
          '排序请求与快照数据不一致（比较依据或顺序对不上），未执行。请重新发起排序。',
          { sheet: sheet.dir, row: op.at },
        ),
      ],
    };
  }

  // 1. 样式：行维度按置换重映射；跨行规则被拆成连续段（最坏一行一条）。
  const mapping = { at: op.at, count: op.count, order: op.sequence };
  const rules: StyleRule[] = [];
  for (const rule of sheet.rules) {
    const remapped = remapSelectorsForRowSort(rule.selector, mapping);
    if (!remapped.ok) {
      problems.push(problem('transaction/bad-style', remapped.message, { sheet: sheet.dir }));
      continue;
    }
    for (const selector of remapped.selectors) {
      rules.push(selector === rule.selector ? rule : { selector, decl: rule.decl });
    }
  }
  if (problems.length > 0) return { problems };

  // 2. 值：整行搬（范围外的行原样）。
  const reordered = op.sequence.map((sourceRow) => sheet.data[sourceRow] as Cell[]);
  const before = sheet.data.slice(0, op.at) as Cell[][];
  const after = sheet.data.slice(op.at + op.count) as Cell[][];
  const withNewData = withData(sheet, [...before, ...reordered, ...after]);

  // 3. 公式条目随行搬：坐标换到新行，源一个字节不动。
  const targetRow = new Map<number, number>();
  for (let position = 0; position < op.sequence.length; position += 1) {
    targetRow.set(op.sequence[position] as number, op.at + position);
  }
  const formulas: FormulaCell[] = sheet.formulas.map((formula) => {
    const nextRow = targetRow.get(formula.coordinate.row - 1);
    if (nextRow === undefined) return formula;
    return {
      coordinate: { row: nextRow + 1, col: formula.coordinate.col },
      source: formula.source,
    };
  });
  formulas.sort(byFormula);

  const warnings: string[] = [];
  const referenceWarning = sortReferenceWarning(sheets, sheet.dir, op.at, op.count);
  if (referenceWarning !== null) warnings.push(referenceWarning);
  if (rules.length > SORT_RULE_WARN_LIMIT && rules.length > sheet.rules.length) {
    warnings.push(
      `排序把样式规则从 ${sheet.rules.length} 条拆成了 ${rules.length} 条；规则太多会让 style.css 变得难读，建议改用整行样式或列选择器。`,
    );
  }
  return {
    updates: new Map([[sheet.dir, { ...withNewData, rules, formulas }]]),
    warnings,
  };
}

/* ------------------------------------------------------------------ 列插入 / 删除 */

type ColsEditOp = ColsInsertOp | ColsDeleteOp;

function colEditOf(op: ColsEditOp): {
  readonly kind: 'insert' | 'delete';
  readonly at: number;
  readonly count: number;
} {
  return { kind: op.op === 'cols.insert' ? 'insert' : 'delete', at: op.at, count: op.count };
}

/**
 * 列插入 / 删除的完整计划：目标表的数据 / 规则 / meta.freeze_cols / 公式，
 * 以及其它表里指向这张表的跨表列引用。校验与执行共用这一份。
 *
 * 列的底层不对称：**中间 / 前面的空列用连续制表符可表达；尾随空列不可表达**。
 * 所以 `cols.insert` 只允许 `at < 当前最大列数`，`at >= 最大列数` 整笔拒绝并点名「末尾加列」。
 * 删除被任一仍存在的公式引用到的列 → 整笔拒绝（`transaction/bad-formula`），消息点名公式与引用。
 */
function planColsOp(op: ColsEditOp, sheets: ReadonlyMap<string, SheetSnapshot>): RowsPlan {
  const sheet = sheets.get(op.sheet);
  if (sheet === undefined) {
    return {
      problems: [
        problem('transaction/sheet-not-found', `没有名为 ${op.sheet} 的 sheet。`, {
          sheet: op.sheet,
        }),
      ],
    };
  }
  const problems: TransactionProblem[] = [];
  if (!Number.isInteger(op.at) || !Number.isInteger(op.count) || op.count < 1 || op.at < 0) {
    return {
      problems: [
        problem('transaction/bad-op', `${op.op} 的 at 必须是非负整数、count 必须是 ≥ 1 的整数。`, {
          sheet: sheet.dir,
          row: 0,
          col: op.at,
        }),
      ],
    };
  }
  const columnCount = sheet.extent.cols;
  if (op.op === 'cols.insert') {
    if (op.at >= columnCount) {
      return {
        problems: [
          problem(
            'transaction/out-of-range',
            `不能在表尾插入空列：插入位置 ${op.at} >= 当前最大列数 ${columnCount}（尾随空列在 data.tsv 里无法表达）。请使用「末尾加列」先把可编辑范围往右拓，或先在某列前插入。`,
            { sheet: sheet.dir, row: 0, col: op.at },
          ),
        ],
      };
    }
    if (columnCount + op.count > MAX_COLUMNS) {
      return {
        problems: [
          problem('transaction/out-of-range', '插入后列数超出 Excel 上限。', {
            sheet: sheet.dir,
            row: 0,
            col: op.at,
          }),
        ],
      };
    }
  } else if (op.at + op.count > columnCount) {
    return {
      problems: [
        problem(
          'transaction/out-of-range',
          `删除范围 [${op.at}, ${op.at + op.count}) 超出当前列数（${columnCount} 列）。`,
          { sheet: sheet.dir, row: 0, col: op.at },
        ),
      ],
    };
  }

  const edit = colEditOf(op);

  // 1. 样式选择器（列维度重映射；纯行选择器原样不动）
  const rules: StyleRule[] = [];
  for (const rule of sheet.rules) {
    const remapped = remapSelectorForColEdit(rule.selector, edit);
    if (!remapped.ok) {
      problems.push(problem('transaction/bad-style', remapped.message, { sheet: sheet.dir }));
      continue;
    }
    if (remapped.selector === null) continue;
    rules.push(
      remapped.selector === rule.selector ? rule : { selector: remapped.selector, decl: rule.decl },
    );
  }
  if (problems.length > 0) return { problems };

  // 2. 目标表自己的公式坐标 + 所有公式（含跨表引用）的 A1 列引用重写
  const nextFormulas: FormulaCell[] = [];
  for (const formula of sheet.formulas) {
    const col0 = formula.coordinate.col - 1;
    let nextCol: number;
    if (edit.kind === 'insert') {
      nextCol = col0 >= edit.at ? formula.coordinate.col + edit.count : formula.coordinate.col;
      if (nextCol > MAX_COLUMNS) {
        problems.push(
          problem('transaction/out-of-range', '公式坐标重映射后超出 Excel 列上限。', {
            sheet: sheet.dir,
            row: formula.coordinate.row,
            col: nextCol,
          }),
        );
        continue;
      }
    } else {
      if (col0 >= edit.at && col0 < edit.at + edit.count) continue; // 公式格随列一起删除
      nextCol =
        col0 >= edit.at + edit.count ? formula.coordinate.col - edit.count : formula.coordinate.col;
    }
    const rewritten = rewriteFormulaForColEdit(formula.source, {
      formulaSheet: sheet.dir,
      targetSheet: sheet.dir,
      edit,
    });
    if (!rewritten.ok) {
      const where = `${sheet.dir}!${coordName(coordKey(formula.coordinate))}`;
      problems.push(
        problem(
          'transaction/bad-formula',
          edit.kind === 'delete'
            ? `删除列被公式引用：${where} 的公式 ${formula.source} ${rewritten.message}。`
            : `无法重映射公式 ${where}（${formula.source}）：${rewritten.message}。`,
          { sheet: sheet.dir, row: formula.coordinate.row, col: formula.coordinate.col },
        ),
      );
      continue;
    }
    nextFormulas.push({
      coordinate: { row: formula.coordinate.row, col: nextCol },
      source: rewritten.source,
    });
  }
  if (problems.length > 0) return { problems };
  nextFormulas.sort(byFormula);

  const updates = new Map<string, SheetSnapshot>();

  // 3. 其它表的公式：只有指向目标表的引用会改
  for (const [otherDir, other] of sheets) {
    if (otherDir === sheet.dir) continue;
    let changed = false;
    const formulas: FormulaCell[] = [];
    let failed = false;
    for (const formula of other.formulas) {
      const rewritten = rewriteFormulaForColEdit(formula.source, {
        formulaSheet: otherDir,
        targetSheet: sheet.dir,
        edit,
      });
      if (!rewritten.ok) {
        const where = `${otherDir}!${coordName(coordKey(formula.coordinate))}`;
        problems.push(
          problem(
            'transaction/bad-formula',
            edit.kind === 'delete'
              ? `删除列被公式引用：${where} 的公式 ${formula.source} ${rewritten.message}。`
              : `无法重映射公式 ${where}（${formula.source}）：${rewritten.message}。`,
            { sheet: otherDir, row: formula.coordinate.row, col: formula.coordinate.col },
          ),
        );
        failed = true;
        continue;
      }
      if (rewritten.changed) changed = true;
      formulas.push(
        rewritten.changed ? { coordinate: formula.coordinate, source: rewritten.source } : formula,
      );
    }
    if (failed) continue;
    if (changed) updates.set(otherDir, { ...other, formulas });
  }
  if (problems.length > 0) return { problems };

  // 4. 值：插列 = 每行在 at 处插 count 个空单元格（有内容在 at 及右侧的行右移）；
  //    删列 = 每行切掉 [at, at+count)、后面的左移；normalizeSheets 负责尾随空格省略与收敛。
  let nextData: readonly (readonly Cell[])[];
  if (edit.kind === 'insert') {
    const blanks: Cell[] = [];
    for (let index = 0; index < edit.count; index += 1) blanks.push(EMPTY_CELL);
    nextData = sheet.data.map((row) =>
      row.length <= edit.at
        ? row.slice()
        : [...row.slice(0, edit.at), ...blanks, ...row.slice(edit.at)],
    );
  } else {
    nextData = sheet.data.map((row) =>
      row.length <= edit.at
        ? row.slice()
        : [...row.slice(0, edit.at), ...row.slice(edit.at + edit.count)],
    );
  }
  const withNewData = withData(sheet, nextData);

  // 5. meta.freeze_cols：插在冻结区内跟着加；删除减去重叠并夹在合法范围
  let metaRaw = sheet.metaRaw;
  let meta = sheet.meta;
  const rawFreeze = metaRaw?.freeze_cols;
  if (typeof rawFreeze === 'number' && Number.isInteger(rawFreeze) && rawFreeze >= 0) {
    let nextFreeze: number;
    if (edit.kind === 'insert') {
      nextFreeze = edit.at < rawFreeze ? rawFreeze + edit.count : rawFreeze;
    } else {
      const overlap = Math.max(
        0,
        Math.min(edit.at + edit.count, rawFreeze) - Math.min(edit.at, rawFreeze),
      );
      nextFreeze = rawFreeze - overlap;
    }
    nextFreeze = Math.max(0, Math.min(nextFreeze, withNewData.extent.cols));
    if (nextFreeze !== rawFreeze && metaRaw !== null) {
      metaRaw = { ...metaRaw, freeze_cols: nextFreeze };
      meta = metaView(metaRaw);
    }
  }

  updates.set(sheet.dir, {
    ...withNewData,
    rules,
    meta,
    metaRaw,
    formulas: nextFormulas,
  });
  return { updates };
}

function validateOp(
  op: DocumentOp,
  sheets: ReadonlyMap<string, SheetSnapshot>,
  onDisk: ReadonlySet<string>,
): TransactionProblem[] {
  if (op.op === 'sheet.create' || op.op === 'sheet.rename' || op.op === 'sheet.delete') {
    return validateStructureOp(op, sheets, onDisk);
  }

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
    case 'rows.append': {
      return validateRowsAppend(op, sheet);
    }
    case 'rows.insert':
    case 'rows.delete': {
      const planned = planRowsOp(op, sheets);
      return 'problems' in planned ? [...planned.problems] : [];
    }
    case 'rows.sort': {
      const planned = planSortOp(op, sheets);
      return 'problems' in planned ? [...planned.problems] : [];
    }
    case 'cols.insert':
    case 'cols.delete': {
      const planned = planColsOp(op, sheets);
      return 'problems' in planned ? [...planned.problems] : [];
    }
    default: {
      const size = sizeProblem(op);
      if (size !== null) return [size];
      return op.op === 'cells.clear' ? validateCellsClear(op) : validateCellsSet(op, sheet);
    }
  }
}

/* ------------------------------------------------------------------ 结构事务 */

/**
 * sheet 名的两道关：先看路径形状（`save/path-outside`），再看字符与保留名
 * （`save/illegal-sheet-name`，判据就是 `sheetNameProblem`，不另写一套）。
 */
function sheetNameProblems(raw: string): TransactionProblem[] {
  if (typeof raw !== 'string' || raw.length === 0) {
    return [problem('save/illegal-sheet-name', 'sheet 名不能为空。', {})];
  }
  if (!pathInsideWorkbook(raw)) {
    return [problem('save/path-outside', `sheet 名不能跑到 workbook 之外：${raw}`, { sheet: raw })];
  }
  const bad = sheetNameProblem(raw);
  if (bad !== null) return [problem('save/illegal-sheet-name', bad, { sheet: raw })];
  return [];
}

/**
 * 目录名被占：快照里有，或**磁盘上还有**（删掉的 sheet 要等保存真的把它移走，名字才能复用）。
 *
 * 快照与 baseline 一起判是故意的：只看快照就会在"删了又新建同名"时直接写同一个目录，
 * 把还没扫进 `.trash/` 的那份东西盖掉。
 */
function sheetTargetProblem(
  name: string,
  sheets: ReadonlyMap<string, SheetSnapshot>,
  onDisk: ReadonlySet<string>,
): TransactionProblem | null {
  if (sheets.has(name) || onDisk.has(name)) {
    return problem(
      'save/dir-taken',
      `目录名已被占用：${name}（删掉的 sheet 要等保存完成，名字才能复用）。`,
      { sheet: name },
    );
  }
  return null;
}

function validateStructureOp(
  op: SheetCreateOp | SheetRenameOp | SheetDeleteOp,
  sheets: ReadonlyMap<string, SheetSnapshot>,
  onDisk: ReadonlySet<string>,
): TransactionProblem[] {
  const missing = (name: string): TransactionProblem =>
    problem('transaction/sheet-not-found', `没有名为 ${name} 的 sheet。`, { sheet: name });

  if (op.op === 'sheet.create') {
    const nameProblems = sheetNameProblems(op.sheet);
    if (nameProblems.length > 0) return nameProblems;
    const taken = sheetTargetProblem(op.sheet, sheets, onDisk);
    if (taken !== null) return [taken];
    const resolved = resolveSheetCreate(op);
    return 'problems' in resolved ? resolved.problems : [];
  }

  if (op.op === 'sheet.delete') {
    return sheets.has(op.sheet) ? [] : [missing(op.sheet)];
  }

  if (!sheets.has(op.sheet)) return [missing(op.sheet)];
  const nameProblems = sheetNameProblems(op.to);
  if (nameProblems.length > 0) return nameProblems;
  if (op.to === op.sheet) {
    return [problem('save/dir-taken', `新名字与旧名字相同：${op.to}。`, { sheet: op.to })];
  }
  const taken = sheetTargetProblem(op.to, sheets, onDisk);
  return taken === null ? [] : [taken];
}

/** 新建的 sheet：空的 `data.tsv`（0 行）+ 可选的 `meta.toml` 已知键。 */
function resolveSheetCreate(
  op: SheetCreateOp,
): { sheet: SheetSnapshot } | { problems: TransactionProblem[] } {
  const created = sheetFromData(op.sheet, []);
  const meta: SheetMetaInput | undefined = op.meta;
  if (meta === undefined) return { sheet: created };
  const resolved = resolveMetaSet({ op: 'meta.set', sheet: op.sheet, ...meta }, created);
  if ('problems' in resolved) return resolved;
  return { sheet: { ...created, meta: metaView(resolved.raw), metaRaw: resolved.raw } };
}

/** 名字边界：ASCII 字母数字下划线或汉字算"同一个词"，其余字符可以当分隔。 */
function isWordChar(character: string): boolean {
  return /[A-Za-z0-9_\u4e00-\u9fff]/u.test(character);
}

function mentionsName(text: string, name: string): boolean {
  if (name.length === 0) return false;
  let from = 0;
  for (;;) {
    const at = text.indexOf(name, from);
    if (at === -1) return false;
    const before = at === 0 ? '' : (text[at - 1] as string);
    const after = text.slice(at + name.length, at + name.length + 1);
    if (!isWordChar(before) && !isWordChar(after)) return true;
    from = at + 1;
  }
}

/** 全工作簿里"可能提到了这个名字"的公式条数（不区分方向：引用的与自引用的都算）。 */
function formulasMentioning(sheets: Iterable<SheetSnapshot>, name: string): number {
  let count = 0;
  for (const sheet of sheets) {
    for (const formula of sheet.formulas) {
      if (mentionsName(formula.source, name)) count += 1;
    }
  }
  return count;
}

/**
 * 结构事务落到快照上。改名连带 `meta.name`：**不留"目录叫 A、显示叫 B"的双真相**。
 *
 * 改名的意图写进 `sheet.diskDir`（"我现在还占着磁盘上的这个目录"），这是**唯一**一处写它。
 * `onDisk` 是磁盘上现在真实存在的目录名：改名到一个磁盘上本来没有的名字（新建的表又改了名），
 * `diskDir` 就归零——那不是改名，是一次新建。
 */
function applyStructural(
  op: SheetCreateOp | SheetRenameOp | SheetDeleteOp,
  sheets: ReadonlyMap<string, SheetSnapshot>,
  onDisk: ReadonlySet<string>,
): { sheets: Map<string, SheetSnapshot>; warnings: string[] } {
  const next = new Map(sheets);
  const warnings: string[] = [];

  if (op.op === 'sheet.create') {
    const resolved = resolveSheetCreate(op);
    if ('sheet' in resolved) next.set(op.sheet, resolved.sheet);
    return { sheets: next, warnings };
  }

  if (op.op === 'sheet.delete') {
    next.delete(op.sheet);
    return { sheets: next, warnings };
  }

  const sheet = next.get(op.sheet);
  if (sheet === undefined) return { sheets: next, warnings };
  const from = diskDirOf(sheet);
  const diskDir = from !== op.to && onDisk.has(from) ? from : null;
  const hasName = sheet.metaRaw !== null && Object.hasOwn(sheet.metaRaw, 'name');
  const metaRaw =
    sheet.metaRaw === null || !hasName ? sheet.metaRaw : { ...sheet.metaRaw, name: op.to };

  next.delete(op.sheet);
  next.set(op.to, {
    ...sheet,
    dir: op.to,
    diskDir,
    metaRaw,
    meta: metaRaw === null ? sheet.meta : metaView(metaRaw),
  });

  // 跨表公式引用不自动改（spec 05 的改名护栏）：只报数量，让上层提示。
  const count = formulasMentioning(next.values(), op.sheet);
  if (count > 0) {
    warnings.push(`有 ${count} 个公式可能引用了旧名「${op.sheet}」；公式不会自动改，请检查。`);
  }
  return { sheets: next, warnings };
}

function validateRowsAppend(op: RowsAppendOp, sheet: SheetSnapshot): TransactionProblem[] {
  if (!Number.isInteger(op.count) || op.count < 1) {
    return [
      problem('transaction/bad-op', 'rows.append 的 count 必须是 ≥ 1 的整数。', {
        sheet: sheet.dir,
        row: sheet.extent.rows,
      }),
    ];
  }
  if (sheet.extent.rows + op.count > MAX_ROWS) {
    return [
      problem('transaction/out-of-range', '追加的行数超出 Excel 上限。', {
        sheet: sheet.dir,
        row: sheet.extent.rows,
      }),
    ];
  }
  return [];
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
    diskDir: null,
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

/**
 * 末尾追加空行。**真的改数据**：一个空行在文件里就是一个行终符（spec 02 §3），
 * dirty 由"行存在与否"比出来（`rowsEqual` / `dirtyRows`），所以它会被保存、也会被重新读回来。
 *
 * 新行按现有宽度补空（`normalizeSheets` 会把所有行补齐到全表最大列数）；
 * 宽度为 0 的空表照样能加行：那是 `0 行 × 0 列 → N 行 × 0 列`，`sd check` 继续报
 * `style/empty-sheet`（0 列就是没列，不是错误）。
 */
function applyRowsAppend(sheet: SheetSnapshot, op: RowsAppendOp): SheetSnapshot {
  const width = widthOf(sheet.data);
  const extra: Cell[][] = [];
  for (let index = 0; index < op.count; index += 1) extra.push(padRow([], width));
  return withData(sheet, [...sheet.data, ...extra]);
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

/** 应用层结构诊断（`save/dir-taken` / `save/path-outside`）：error 就是"这一单保存不动盘"。 */
function structureIssue(file: string, message: string, code: string): CheckIssue {
  return { level: 'error', code, file, message };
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

  /**
   * 结构不变量（运行期断言，不是诊断）。
   *
   * `diskDir` 只有一个合法来源（`applyStructural`），也只有一种合法状态：要么 `null`，
   * 要么指向一个**真的在 baseline 里、且与当前目录名不同**的目录。任何一条不成立都说明
   * 有人在别处偷偷维护了"改名意图"，此时继续保存就是"表被复制一份"这条 bug 的入口——
   * 所以直接抛，不静默往错里走。
   */
  const assertStructure = (): void => {
    const problems: string[] = [];
    for (const sheet of sheets.values()) {
      if (sheet.diskDir === null) continue;
      if (sheet.diskDir === sheet.dir) {
        problems.push(`${sheet.dir}：diskDir 与目录名相同，应该归零`);
      } else if (!baselineSheets.has(sheet.diskDir)) {
        problems.push(`${sheet.dir}：diskDir 指向 ${sheet.diskDir}，但 baseline 里没有这个目录`);
      }
    }
    if (problems.length > 0) throw new DocumentInvariantError(problems);
  };

  /** 把某张表的 `diskDir` 归零（`diskDir` 的唯一"撤销"入口，与 `applyStructural` 成对）。 */
  const clearDiskDir = (name: string): void => {
    const sheet = sheets.get(name);
    if (sheet === undefined || sheet.diskDir === null) return;
    sheets.set(name, { ...sheet, diskDir: null });
  };

  /**
   * 事务：逐条校验、逐条在草稿上试算，全部通过才落到快照上（原子）。
   *
   * 试算过的草稿也能被后面的 op 看见：同一笔里"先新建再填格"才是可行的。
   */
  const apply = (transaction: Transaction): ApplyResult => {
    const problems: TransactionProblem[] = [];
    const warnings: string[] = [];
    const onDisk = new Set(baselineSheets.keys());
    let scratch = new Map(sheets);

    for (const op of transaction.ops) {
      const found = validateOp(op, scratch, onDisk);
      problems.push(...found);
      if (found.length > 0) continue;

      if (op.op === 'sheet.create' || op.op === 'sheet.rename' || op.op === 'sheet.delete') {
        const step = applyStructural(op, scratch, onDisk);
        scratch = step.sheets;
        warnings.push(...step.warnings);
        continue;
      }

      if (op.op === 'rows.insert' || op.op === 'rows.delete' || op.op === 'rows.sort') {
        const planned = op.op === 'rows.sort' ? planSortOp(op, scratch) : planRowsOp(op, scratch);
        if ('problems' in planned) {
          problems.push(...planned.problems);
          continue;
        }
        warnings.push(...(planned.warnings ?? []));
        for (const [name, next] of planned.updates) scratch.set(name, next);
        continue;
      }
      if (op.op === 'cols.insert' || op.op === 'cols.delete') {
        const planned = planColsOp(op, scratch);
        if ('problems' in planned) {
          problems.push(...planned.problems);
          continue;
        }
        for (const [name, next] of planned.updates) scratch.set(name, next);
        continue;
      }

      const sheet = scratch.get(op.sheet);
      if (sheet === undefined) continue;
      scratch.set(op.sheet, applyOne(sheet, op));
    }

    // 全部 op 通过才改快照：任何一条不过就整笔拒绝。
    if (problems.length > 0) return { ok: false, problems };

    sheets = scratch;
    assertStructure();
    revision += 1;
    return { ok: true, revision, warnings };
  };

  const revert = (): void => {
    sheets = new Map(baselineSheets);
    assertStructure();
    revision += 1;
  };

  /**
   * 用一份先前捕获的快照替换当前内存快照（撤销 / 重做）：baseline 不动，dirty 自动重新推导。
   *
   * `diskDir` 必须按**现在的** baseline 重新归一，不能照搬旧快照里的值：保存之后 baseline
   * 可能已经不含那个旧目录了（改过名 / 删过表），照搬会让 `assertStructure` 直接抛。
   * 归一规则：
   * - 目标名字就在 baseline 里 → `diskDir = null`（名字对得上，没有待落盘的改名）；
   * - 目标名字不在 baseline 里 → 优先取 `renames` 给出的源目录（若 baseline 里确实有它、
   *   且目标快照里没有同名表占位），这是撤销一次**已保存的**改名：SavePlan 走目录改名、
   *   不重写文件；否则若旧快照自己带着合法的 `diskDir` 且指向 baseline 里的目录就保留；
   * - 其余一律 `null`（目标快照里的表在 baseline 外，SavePlan 会按新建目录把它建回来）。
   */
  const restoreSnapshot = (
    snapshot: DocumentSnapshot,
    renames: ReadonlyMap<string, string> = new Map(),
  ): void => {
    const restored = new Map<string, SheetSnapshot>();
    for (const [name, sheet] of snapshot.sheets) {
      let diskDir: string | null = null;
      if (!baselineSheets.has(name)) {
        const hinted = renames.get(name);
        if (
          hinted !== undefined &&
          hinted !== name &&
          baselineSheets.has(hinted) &&
          !snapshot.sheets.has(hinted)
        ) {
          diskDir = hinted;
        } else if (
          sheet.diskDir !== null &&
          sheet.diskDir !== name &&
          baselineSheets.has(sheet.diskDir) &&
          !snapshot.sheets.has(sheet.diskDir)
        ) {
          diskDir = sheet.diskDir;
        }
      }
      restored.set(name, diskDir === sheet.diskDir ? sheet : { ...sheet, dir: name, diskDir });
    }
    sheets = restored;
    assertStructure();
    revision += 1;
    phase = 'ready';
  };

  /** 保存前的结构动作：把"快照里有 / 没有"翻译成一个按固定顺序排好的步骤表。 */
  const buildSavePlan = async (): Promise<SavePlan> => {
    assertStructure();
    const writes: FileWrite[] = [];
    const steps: SaveStep[] = [];
    const proposed = new Map<string, string | null>();
    const issues: CheckIssue[] = [];

    const { removed, renamedTo } = await planStructure(steps, issues);

    for (const sheet of sheets.values()) {
      const diskDir = diskDirOf(sheet);
      const baseSheet = baselineSheets.get(diskDir);
      const dirty = dirtyOfSheet(sheet, baseSheet);

      await planData(sheet, diskDir, dirty, writes, proposed, issues);
      await planStyle(sheet, diskDir, baseSheet, dirty, writes, proposed, issues);
      await planFormula(sheet, diskDir, dirty, writes, proposed, issues);
      await planMeta(sheet, diskDir, baseSheet, dirty, writes, proposed, issues);
    }

    for (const write of writes) steps.push({ kind: 'write', write });

    // 结构动作的路径必须在 workbook 内（`save/path-outside`）。动作是我们自己拼的，
    // 这道守卫是为了"下一单的拼路径错误"当场显形，而不是靠人读代码。
    const outside = steps.flatMap((step) =>
      step.kind === 'structure'
        ? actionPaths(step.action).filter((path) => !pathInsideWorkbook(path))
        : [],
    );
    for (const path of outside) {
      issues.push(
        structureIssue(path, `结构动作的路径跑到 workbook 之外：${path}`, 'save/path-outside'),
      );
    }

    if (steps.length === 0) {
      // 没有要写的文件、也没有结构动作：不跑 check、不碰磁盘（保存一份不产生 diff 的文档不该有副作用）。
      // 但结构动作被拒（`save/dir-taken` 之类）不是"没事"：把 issues 带出去，别静默成功。
      const stopped = issues.some((issue) => issue.level === 'error');
      return { revision, writes: [], steps: [], issues: stopped ? issues : [], blocked: stopped };
    }

    const blocked = issues.some((issue) => issue.level === 'error');
    if (blocked) return { revision, writes: [], steps: [], issues, blocked };

    // check 闸门：跑在**拟写出的字节与拟写出的目录结构**上。
    // 结构也必须虚拟出来：否则闸门看到的是"旧目录还在、新目录不存在"，那是在验一份没人会写出的状态。
    const structure: StructureOverlay = {
      hidden: new Set([...removed, ...renamedTo.values()]),
      moved: renamedTo,
    };
    const report = await checkWorkbook(withFiles(storage, dir, proposed, structure), dir);
    issues.push(...report.issues);

    const stopped = issues.some((issue) => issue.level === 'error');
    return {
      revision,
      writes: stopped ? [] : writes,
      steps: stopped ? [] : steps,
      issues,
      blocked: stopped,
    };
  };

  /**
   * 结构步骤。顺序**定死**：`.trash/` 目录 → 删除 → 新建 → 改名。
   *
   * - 删除排在新建前：删掉的名字要腾出来给新建；
   * - 改名排在最后：它可以接管"本单删掉的名字"，但绝不能接管"本单还没搬走的名字"。
   */
  const planStructure = async (
    steps: SaveStep[],
    issues: CheckIssue[],
  ): Promise<{ removed: readonly string[]; renamedTo: ReadonlyMap<string, string> }> => {
    // 结构差分只有这一处产生，其余地方（dirty 推导、写盘时的路径、check 的覆盖层）都是它的读者。
    const { removed, created, renamed } = structureDiff(sheets, new Set(baselineSheets.keys()));
    const renamedTo = renamed;

    const taken = new Set<string>();
    if (removed.length > 0) {
      steps.push({
        kind: 'structure',
        action: { kind: 'createDir', sheet: TRASH_DIR, path: TRASH_DIR },
      });
      for (const name of removed) {
        const to = await freeTrashPath(storage, dir, name, { taken });
        taken.add(to);
        steps.push({
          kind: 'structure',
          action: { kind: 'trashDir', sheet: name, from: name, to },
        });
      }
    }

    for (const name of created) {
      if (await occupiedBySheet(storage, joinPath(dir, name))) {
        issues.push(
          structureIssue(
            name,
            `目录名已被占用：${name}（磁盘上已经有一个 sheet，不覆盖）。`,
            'save/dir-taken',
          ),
        );
        continue;
      }
      steps.push({ kind: 'structure', action: { kind: 'createDir', sheet: name, path: name } });
    }

    for (const name of [...renamedTo.keys()].sort(compareCodeUnits)) {
      const diskDir = renamedTo.get(name) as string;
      if (await occupiedBySheet(storage, joinPath(dir, name))) {
        issues.push(
          structureIssue(
            name,
            `改名目标已被占用：${name}（磁盘上已经有一个 sheet，不覆盖）。`,
            'save/dir-taken',
          ),
        );
        continue;
      }
      steps.push({
        kind: 'structure',
        action: { kind: 'renameDir', sheet: name, from: diskDir, to: name },
      });
    }

    return { removed, renamedTo };
  };

  /** `data.tsv`：行内容替换，行终符继承。`diskDir` 是它现在在磁盘上的目录（改名时是旧名）。 */
  const planData = async (
    sheet: SheetSnapshot,
    diskDir: string,
    dirty: SheetDirty,
    writes: FileWrite[],
    proposed: Map<string, string | null>,
    issues: CheckIssue[],
  ): Promise<void> => {
    // 还没上过盘的新 sheet：即使 0 行也要写出**空文件**（= 0 行，spec 02 §3）。
    if (dirty.rows.size === 0 && baselineSheets.has(diskDir)) return;
    const file = `${sheet.dir}/${DATA_FILE}`;
    const diskFile = `${diskDir}/${DATA_FILE}`;
    const disk = await readFileBytes(storage, joinPath(dir, ...diskFile.split('/')));
    const decoded = disk === null ? null : decodeDiskFile(disk, baselineFiles.get(diskFile));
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
    diskDir: string,
    baseSheet: SheetSnapshot | undefined,
    dirty: SheetDirty,
    writes: FileWrite[],
    proposed: Map<string, string | null>,
    issues: CheckIssue[],
  ): Promise<void> => {
    if (dirty.selectors.size === 0) return;
    const file = `${sheet.dir}/${STYLE_FILE}`;
    const diskFile = `${diskDir}/${STYLE_FILE}`;
    const selectors = [...dirty.selectors];
    const disk = await readFileBytes(storage, joinPath(dir, ...diskFile.split('/')));
    const decoded = disk === null ? null : decodeDiskFile(disk, baselineFiles.get(diskFile));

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

    // 行插入 / 删除后同一批规则只是换了选择器坐标：按 baseline 与目标的规则顺序配对，
    // 让 patch 就地替换选择器那一段（保持 decl、注释与规则顺序），而不是删一条 + 文末加一条。
    const dataChanged =
      baseSheet !== undefined &&
      (baseSheet.data.length !== sheet.data.length ||
        baseSheet.data.some((row, index) => !rowsEqual(row, sheet.data[index])));
    const renames = dataChanged
      ? selectorRenames(baseSheet.rules, sheet.rules)
      : new Map<string, string>();
    const patch = planStylePatch(
      decoded.text,
      parsed.rules,
      sheet.rules,
      baseSheet?.rules ?? [],
      selectors,
      renames,
    );
    if (patch.problems.length > 0) throw new DocumentSelfCheckError(file, patch.problems);
    writes.push({ kind: 'splice', file, base: decoded.text, splices: patch.splices });
    proposed.set(file, patch.text);
  };

  /** `formula.tsv`：按坐标序增 / 删 / 换行；一条不剩就删文件。 */
  const planFormula = async (
    sheet: SheetSnapshot,
    diskDir: string,
    dirty: SheetDirty,
    writes: FileWrite[],
    proposed: Map<string, string | null>,
    issues: CheckIssue[],
  ): Promise<void> => {
    if (dirty.coords.size === 0) return;
    const file = `${sheet.dir}/${FORMULA_FILE}`;
    const diskFile = `${diskDir}/${FORMULA_FILE}`;
    const coords = [...dirty.coords];
    const disk = await readFileBytes(storage, joinPath(dir, ...diskFile.split('/')));
    const decoded = disk === null ? null : decodeDiskFile(disk, baselineFiles.get(diskFile));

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
      wholeFormula('磁盘上的字节不是严格 UTF-8，无法做坐标级 patch；整文件重写。');
      return;
    }

    const parsed = parseFormulaTsv(decoded.text);
    if (parsed.issues.some((issue) => issue.level === 'error')) {
      // 坏行读不出来，也就没法保住它：整文件重写并明说（spec 05 §5 的"写回被拦"在这里落地）。
      wholeFormula('磁盘上的 formula.tsv 解析出 error；整文件重写（读不出来的行会消失）。');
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
    diskDir: string,
    baseSheet: SheetSnapshot | undefined,
    dirty: SheetDirty,
    writes: FileWrite[],
    proposed: Map<string, string | null>,
    issues: CheckIssue[],
  ): Promise<void> => {
    if (dirty.keys.size === 0) return;
    const file = `${sheet.dir}/${META_FILE}`;
    const diskFile = `${diskDir}/${META_FILE}`;
    const diskText = await readDiskText(storage, dir, diskFile);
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
        const source = ours ? current.data[row] : written[row];
        // 磁盘上这行已经没了、我们也没碰：跟着消失。不补一个空行出来，
        // 否则快照会永远比 baseline 多几行 → 永远 dirty，下次保存又把它写回去。
        if (!ours && !rowsEqual(current.data[row], written[row])) absorbed.push(row);
        if (source === undefined) continue;
        rows.push(source.slice());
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

  let phase: 'ready' | 'conflict' = 'ready';

  /** 重读磁盘：**不抛**根结构的错，把它当成一个冲突报出来（见 `readDiskState`）。 */
  const readDisk = (): Promise<DiskState> => readDiskState(storage, dir);

  /**
   * 根结构坏了（`index.sd` 被外部删掉 / 布局变成 v1）算一个**结构冲突**，不是打开失败。
   *
   * 单元是"根目录"（`dir: '.'`）：它不是一个 sheet，但也确实"我方依赖的目录/文件不在了"，
   * 所以沿用 `save/dir-missing`。此时不逐单元比——盘上那份读不全，再比只会报一堆假的删表。
   */
  const rootConflict = (disk: DiskState): ExternalChange | null => {
    if (disk.fatal === null) return null;
    return {
      kind: 'dir',
      category: 'conflicting',
      code: 'save/dir-missing',
      unit: { kind: 'dir', dir: '.' },
      base: true,
      ours: true,
      theirs: false,
    };
  };

  /** 三份快照比一遍，生成报告（纯检测：不改状态、不写盘）。 */
  const reportOf = (disk: DiskState): ExternalReport => {
    const root = rootConflict(disk);
    if (root !== null) return { changes: [root], conflicts: [root], byteChanged: [] };

    const changes = diffSnapshots({ base: baselineSheets, ours: sheets, theirs: disk.sheets });
    const byteChanged: string[] = [];
    for (const [file, known] of baselineFiles) {
      const now = disk.files.get(file);
      if (now !== undefined && !sameBytes(now.bytes, known.bytes)) byteChanged.push(file);
    }
    for (const file of disk.files.keys()) {
      if (!baselineFiles.has(file)) byteChanged.push(file);
    }
    return {
      changes,
      conflicts: conflictsOf(changes),
      byteChanged: [...new Set(byteChanged)].sort(compareCodeUnits),
    };
  };

  const checkExternal = async (): Promise<ExternalReport> => reportOf(await readDisk());

  /** 外部改动的行级 diff 模型：与 `checkExternal()` 同一次读盘、同一份 `reportOf()`。 */
  const externalDiff = async (): Promise<ExternalDiffModel> => {
    const disk = await readDisk();
    const report = reportOf(disk);
    return buildExternalDiffModel({
      dir,
      title: baseName(dir),
      changes: report.changes,
      ours: sheets,
      theirs: disk.sheets,
    });
  };

  /**
   * 结构单元的吸收：外部新建 / 删除了**整张表**时，baseline 与快照一起跟着走。
   *
   * 文件级的吸收还是 `adopt()`（保存写了哪个文件，就吸收那个文件里我们没碰的单元）；
   * 这里只补 `adopt` 覆盖不到的那一层——整张表的进出没有对应的文件写，不吸收就会留下
   * "快照里有、磁盘上没有"的幽灵表，下一次保存把它按新表重建出来（那是真正的复活）。
   */
  const absorbStructure = (disk: DiskState, report: ExternalReport): string[] => {
    const taken: string[] = [];
    for (const change of report.changes) {
      if (change.category !== 'untouched' || change.unit.kind !== 'dir') continue;
      const name = change.unit.dir;
      const arriving = disk.sheets.get(name);
      if (arriving !== undefined) {
        baselineSheets.set(name, arriving);
        for (const file of MANAGED_FILES) {
          const entry = disk.files.get(`${name}/${file}`);
          if (entry !== undefined) baselineFiles.set(`${name}/${file}`, entry);
        }
        if (!sheets.has(name)) sheets.set(name, arriving);
      } else {
        baselineSheets.delete(name);
        for (const file of MANAGED_FILES) baselineFiles.delete(`${name}/${file}`);
        sheets.delete(name);
      }
      taken.push(name);
    }
    assertStructure();
    return taken;
  };

  const runSave = async (options: { readonly force: boolean }): Promise<SaveResult> => {
    const written: string[] = [];
    const applied: string[] = [];
    const absorbed: string[] = [];

    // **外部改动闸门先于计划与写盘**：冲突时磁盘一个字节不动，返回完整清单（含 base/ours/theirs）。
    const disk = await readDisk();
    const report = reportOf(disk);
    if (!options.force && report.conflicts.length > 0) {
      phase = 'conflict';
      const files = [...new Set(report.conflicts.map(conflictFile))].sort(compareCodeUnits);
      return {
        ok: false,
        blocked: false,
        written,
        applied,
        conflict: { file: files[0] ?? '', files, conflicts: report.conflicts },
        failed: null,
        issues: [],
        absorbedExternal: absorbed,
      };
    }

    const plan = await buildSavePlan();
    if (plan.blocked) {
      return {
        ok: false,
        blocked: true,
        written,
        applied,
        conflict: null,
        failed: null,
        issues: plan.issues,
        absorbedExternal: absorbed,
      };
    }

    // 结构单元的吸收排在文件写之前：它只动"没有脏单元、也不在计划里"的表，不会与步骤打架。
    const absorbedDirs = absorbStructure(disk, report);
    if (absorbedDirs.length > 0) {
      absorbed.push(...absorbedDirs);
      revision += 1;
    }

    const empty: SheetDirty = {
      rows: new Set(),
      selectors: new Set(),
      coords: new Set(),
      keys: new Set(),
    };

    /** 每一步都现算：结构步骤会改 baseline，用过期的 dirty 集合去 adopt 会把别人的值写回旧值。 */
    const dirtyOf = (sheetDir: string): SheetDirty => {
      const sheet = sheets.get(sheetDir);
      if (sheet === undefined) return empty;
      return dirtyOfSheet(sheet, baselineSheets.get(diskDirOf(sheet)));
    };

    const fail = (file: string, message: string, code?: string): SaveResult => ({
      ok: false,
      blocked: false,
      written,
      applied,
      conflict: null,
      failed: code === undefined ? { file, message } : { file, message, code },
      issues: plan.issues,
      absorbedExternal: absorbed,
    });

    for (const step of plan.steps) {
      if (step.kind === 'structure') {
        const action = step.action;
        try {
          if (action.kind === 'createDir') {
            // 已存在不算错（上一单在 mkdir 之后失败，重试要能接着走）。
            await storage.createDir(joinPath(dir, ...action.path.split('/')));
          } else if (action.kind === 'trashDir') {
            await storage.createDir(joinPath(dir, TRASH_DIR));
            // 执行时再挑一次空位：计划与落盘之间可能又有人往 .trash/ 里放了东西。绝不覆盖。
            const to = await freeTrashPath(storage, dir, action.sheet);
            await storage.rename(joinPath(dir, action.from), joinPath(dir, ...to.split('/')));
            dropBaselineSheet(action.sheet);
            applied.push(`trash ${action.from} -> ${to}`);
            continue;
          } else {
            if (await pathExists(storage, joinPath(dir, action.to))) {
              throw new Error(`目标已存在：${action.to}`);
            }
            await storage.rename(joinPath(dir, action.from), joinPath(dir, action.to));
            // 盘上已经叫新名字了：baseline 的键跟着走，快照里的 diskDir 归零。
            // 两件事必须在同一处、同时做——只做一半就是"diskDir 指向不存在的目录"。
            rekeyBaselineSheet(action.from, action.to);
            clearDiskDir(action.to);
            assertStructure();
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return fail(actionLabel(action), message, 'save/trash-failed');
        }
        applied.push(actionLabel(action));
        continue;
      }

      const write = step.write;
      const path = joinPath(dir, ...write.file.split('/'));
      const slash = write.file.lastIndexOf('/');
      const sheetDir = slash === -1 ? '' : write.file.slice(0, slash);

      if (write.kind === 'splice' || write.kind === 'delete') {
        // 写前重读：check 看不到的那一层（TOCTOU）靠这一条兜住。
        const now = await readDiskText(storage, dir, write.file);
        if (now !== write.base) {
          // 闸门之后、写盘之前又变了：这一层（TOCTOU）给不出 base/ours/theirs 三元，只报文件。
          phase = 'conflict';
          return {
            ok: false,
            blocked: false,
            written,
            applied,
            conflict: { file: write.file, files: [write.file], conflicts: [] },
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
        return fail(write.file, message);
      }

      written.push(write.file);
      applied.push(write.file);
      if (write.kind === 'delete') {
        baselineFiles.delete(write.file);
        absorbed.push(...adoptDeleted(write.file));
      } else {
        const text = write.kind === 'splice' ? applySplices(write.base, write.splices) : write.text;
        absorbed.push(...adopt(write.file, text, dirtyOf(sheetDir)));
      }
    }

    phase = 'ready';
    return {
      ok: true,
      blocked: false,
      written,
      applied,
      conflict: null,
      failed: null,
      issues: plan.issues,
      absorbedExternal: absorbed,
    };
  };

  const save = (): Promise<SaveResult> => runSave({ force: false });

  /** 本地覆盖磁盘：同一条保存路径，只跳过冲突闸门（仍然只覆盖我们脏的区间）。 */
  const resolveKeepMine = (): Promise<SaveResult> => runSave({ force: true });

  /**
   * 丢弃本地，整份重读磁盘 → `Ready(clean)`。
   *
   * 根结构坏了也能重载：`workbook/missing-index` 只缺根文件，sheet 目录照读得出；重载之后
   * 文档是 clean 的，但 `save()` 会被 check 闸门拦住（`workbook/missing-index` 是 error），
   * 直到用户把 `index.sd` 放回来。**布局都不是 v2 时（`v1-layout`）拒绝**：那时读出来的空表
   * 不能当成"所有表都被删了"，否则一次重载就清空了整份文档。
   */
  const resolveReload = async (): Promise<{ revision: number }> => {
    const disk = await readDisk();
    if (disk.fatal !== null && !disk.readable) {
      throw new DocumentOpenError(disk.fatal.code, disk.fatal.message, disk.issues);
    }
    replaceMap(baselineFiles, disk.files);
    replaceMap(baselineSheets, disk.sheets);
    replaceMap(sheets, disk.sheets);
    assertStructure();
    revision += 1;
    phase = 'ready';
    return { revision };
  };

  /**
   * 按单元调和：磁盘成新 baseline，快照取 merge 结果。
   *
   * 选了 `ours` 的单元于是变成 dirty，等 `save()` 写出去；选了 `theirs` 的直接变 clean。
   * 漏选一个结果不等的单元就抛（`ReconcileChoiceError`）——**在动任何状态之前**，一个字节都不写。
   */
  const resolveMerge = async (choices: MergeChoices): Promise<MergeResult> => {
    const disk = await readDisk();
    // 根结构坏了就不谈合并：盘上那份读不全，任何"三方合一"都是在猜。
    if (disk.fatal !== null) {
      throw new DocumentOpenError(disk.fatal.code, disk.fatal.message, disk.issues);
    }
    const result = reconcile({ base: baselineSheets, ours: sheets, theirs: disk.sheets }, choices);

    replaceMap(baselineFiles, disk.files);
    replaceMap(baselineSheets, disk.sheets);
    replaceMap(sheets, normalizeDiskDirs(result.merged, disk.sheets));
    assertStructure();
    revision += 1;
    phase = 'ready';
    return {
      revision,
      conflicts: result.conflicts,
      absorbed: result.absorbed,
      dirty: dirtyUnits(),
    };
  };

  /**
   * 目录真的移进 `.trash/` 之后：baseline 里这一份不存在了。
   *
   * 顺序是"先落盘、后前进 baseline"：反过来的话移动失败就会留下一份"baseline 说没了、盘上还在"
   * 的幽灵目录（重试会因为 `save/dir-taken` 永远推不下去）。
   */
  const dropBaselineSheet = (sheetDir: string): void => {
    baselineSheets.delete(sheetDir);
    for (const file of MANAGED_FILES) baselineFiles.delete(`${sheetDir}/${file}`);
  };

  /** 目录改名成功之后：baseline 的键跟着搬（否则下一单会把整份当成"磁盘上没有"重建）。 */
  const rekeyBaselineSheet = (from: string, to: string): void => {
    const sheet = baselineSheets.get(from);
    if (sheet !== undefined) {
      baselineSheets.delete(from);
      baselineSheets.set(to, { ...sheet, dir: to });
    }
    for (const file of MANAGED_FILES) {
      const entry = baselineFiles.get(`${from}/${file}`);
      if (entry === undefined) continue;
      baselineFiles.delete(`${from}/${file}`);
      baselineFiles.set(`${to}/${file}`, entry);
    }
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
      case 'rows.append':
        return applyRowsAppend(sheet, op);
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
      default:
        // 结构事务不走这里：它们改的是"有哪些 sheet"，不是某个 sheet 的内容。
        return sheet;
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
    get phase() {
      return phase;
    },
    snapshot(): DocumentSnapshot {
      return { revision, sheets };
    },
    dirtyUnits,
    /**
     * 保存前审阅：只拿内存里的快照与 baselineSheets 现算，**不读盘、不写盘、不改状态**
     * （revision、dirty、phase、撤销栈都不动）。结构动作来自与 `buildSavePlan` 同一个
     * `structureDiff`，所以面板上写的就是保存会执行的那几步（`.trash/` 下的目标目录名
     * 在保存时由 `freeTrashPath` 读盘分配，这里只显示"移到 `.trash/`"）。
     */
    review(): ReviewModel {
      return buildReview({ revision, current: sheets, baseline: baselineSheets });
    },
    apply,
    restoreSnapshot,
    revert,
    buildSavePlan,
    save,
    checkExternal,
    externalDiff,
    resolveReload,
    resolveKeepMine,
    resolveMerge,
  };
}

/** 单元 → 它所在的受管文件；冲突清单与报告都用它把单元翻成人看得懂的路径。 */
const FILE_OF_KIND: Readonly<Record<'row' | 'style' | 'formula' | 'meta', string>> = {
  row: DATA_FILE,
  style: STYLE_FILE,
  formula: FORMULA_FILE,
  meta: META_FILE,
};

/**
 * 调和之后把 `diskDir` 归一：只有"新名字在结果里、旧目录还在磁盘上"的才留（那是一次真改名），
 * 其余归零。这是 `diskDir` 的第二处、也是最后一处写点——基线换了（换成磁盘那份），
 * 所有指向旧基线的意图都必须跟着重判。
 */
function normalizeDiskDirs(
  merged: ReadonlyMap<string, SheetSnapshot>,
  diskSheets: ReadonlyMap<string, SheetSnapshot>,
): Map<string, SheetSnapshot> {
  const out = new Map<string, SheetSnapshot>();
  for (const [name, sheet] of merged) {
    const from = sheet.diskDir;
    const kept = from !== null && from !== name && diskSheets.has(from) ? from : null;
    out.set(name, kept === from ? sheet : { ...sheet, diskDir: kept });
  }
  return out;
}

/** 一个改动属于哪个文件（目录单元就是目录名本身）。 */
function conflictFile(change: ExternalChange): string {
  const unit = change.unit;
  if (unit.kind === 'dir') return unit.dir;
  return `${unit.sheet}/${FILE_OF_KIND[unit.kind]}`;
}

/** 就地换掉一张表的内容：`const` 映射也能整体前进（baseline 前进时不换引用）。 */
function replaceMap<K, V>(target: Map<K, V>, source: ReadonlyMap<K, V>): void {
  target.clear();
  for (const [key, value] of source) target.set(key, value);
}
