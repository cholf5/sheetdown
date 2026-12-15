/**
 * "基于数据"的诊断快照：磁盘路径与内存路径共用的唯一组装点。
 *
 * 磁盘路径：`openWorkbook` 把文件读出来、解析成 `SnapshotCheckSheet`，调 `checkSnapshotData`。
 * 内存路径：桌面端把 Document 的当前快照（同样的 `dir` / `data` / `formulas`）交给
 * `SnapshotCheckCache`，编辑期间按"受影响的那张表"增量重算，再 `composeSnapshotIssues`。
 *
 * 两条路径**只共用这里的纯函数**，没有第二套校验器：
 * - 表头三码 → `checkHeaderConsistency`；
 * - schema 八码 → `parseSchema` + `checkSchemaSheetData` / `checkUnknownSchemaSheets`；
 * - 公式引用四码 → `checkFormulaReferences`（引用扫描本身只在 codec）。
 *
 * 输出顺序与 `openWorkbook` 以来的既有顺序完全一致：公式引用 → 表头（表顺序）→
 * schema（bad-file，或 unknown-sheet + 逐表）。
 */
import type { Cell, CheckIssue, FormulaCell, WorkbookIssue } from '@sheetdown/model';
import { checkFormulaReferences } from './formula-references.js';
import {
  checkHeaderConsistency,
  checkSchemaSheetData,
  checkSchemaSource,
  checkUnknownSchemaSheets,
  parseSchema,
  type SchemaDocument,
} from './schema.js';

/** 公式引用诊断的 `file`：公式所在表的 `formula.tsv`（与 `openWorkbook` 一致）。 */
const FORMULA_FILE = 'formula.tsv';

/**
 * 只由"数据快照"就能算出来的码。
 *
 * 脏的时候面板用内存诊断替换掉磁盘上的这些码；`formula/not-verified`、`layout/*`、
 * 各文件的解析诊断（`tsv/*` / `style/*` / `formula/bad-*` …）说的是**文件形态**，
 * 只属于磁盘路径，不进内存路径（见 `apps/ui/README.md` 的诊断一节）。
 */
export const SNAPSHOT_CHECK_CODES: ReadonlySet<string> = new Set([
  'header/duplicate-column',
  'header/empty-column',
  'header/row-too-wide',
  'schema/bad-file',
  'schema/unknown-sheet',
  'schema/unknown-column',
  'schema/required',
  'schema/type-mismatch',
  'schema/enum',
  'schema/range',
  'formula/ref-sheet-missing',
  'formula/ref-self',
  'formula/ref-cycle',
  'formula/ref-unparsed',
]);

/** 校验需要的最小 sheet 形状：目录名 + 已解析的数据 / 公式（`WorkbookSheet` / `SheetSnapshot` 都满足）。 */
export interface SnapshotCheckSheet {
  readonly dir: string;
  readonly data: readonly (readonly Cell[])[];
  readonly formulas: readonly FormulaCell[];
}

/** 公式引用诊断（原语返回的形状）→ `WorkbookIssue`；映射只有这一份。 */
export function formulaReferenceWorkbookIssues(
  sheets: readonly SnapshotCheckSheet[],
): WorkbookIssue[] {
  return checkFormulaReferences(sheets).map((issue) => ({
    level: issue.level,
    code: issue.code,
    message: issue.message,
    file: `${issue.sourceSheet}/${FORMULA_FILE}`,
    sheet: issue.targetSheet,
    row: issue.targetRow,
    column: issue.targetCol,
  }));
}

/**
 * 一次算完（磁盘路径与内存全量路径共用）。
 *
 * `schemaSource === null` 表示 workbook 根目录没有 `schema.toml`。
 */
export function checkSnapshotData(
  sheets: readonly SnapshotCheckSheet[],
  schemaSource: string | null,
): WorkbookIssue[] {
  return [...formulaReferenceWorkbookIssues(sheets), ...checkSchemaSource(schemaSource, sheets)];
}

/** 增量输入：哪些表自上次以来换了快照对象（`null` = 全量）。 */
export interface SnapshotCheckChange {
  readonly changedSheets: readonly string[] | null;
  /** 有没有表的公式数组换了引用（含新建 / 删除 / 改名导致的表集合变化）。 */
  readonly formulasChanged: boolean;
}

/** 上一次增量算过什么（测试与诊断用，不是 UI 契约）。 */
export interface SnapshotCheckStats {
  /** 这次真的重算了表头 + schema 的 sheet（按传入顺序） */
  readonly checkedSheets: readonly string[];
  readonly formulaRecomputed: boolean;
  readonly schemaRecomputed: boolean;
}

/** 按表缓存的诊断块；不可变，每次 update 返回新的一份。 */
export interface SnapshotCheckCache {
  readonly schemaSource: string | null;
  /** schema 解析成功时为文档；坏文件时为 `null`（`schemaStatic` 里只有一条 bad-file） */
  readonly schema: SchemaDocument | null;
  readonly schemaStatic: readonly WorkbookIssue[];
  /** sheet 目录名 → 表头三码 */
  readonly header: ReadonlyMap<string, readonly WorkbookIssue[]>;
  /** sheet 目录名 → 该表的 schema 数据诊断（含 unknown-column；unknown-sheet 在 `unknownSheet`） */
  readonly schemaBySheet: ReadonlyMap<string, readonly WorkbookIssue[]>;
  readonly unknownSheet: readonly WorkbookIssue[];
  readonly formula: readonly WorkbookIssue[];
  /** 上次的 sheet 目录顺序：顺序变了也要重算公式引用（环的锚点按表顺序编号）。 */
  readonly sheetDirs: readonly string[];
  readonly stats: SnapshotCheckStats;
}

function sameDirList(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

/** schema 只解析一次（内存路径每次改格都读盘就失去意义了）。 */
export function createSnapshotCheckCache(schemaSource: string | null): SnapshotCheckCache {
  const parsed = schemaSource === null ? null : parseSchema(schemaSource);
  return {
    schemaSource,
    schema: parsed?.schema ?? null,
    schemaStatic: parsed !== null && parsed.schema === null ? parsed.issues : [],
    header: new Map(),
    schemaBySheet: new Map(),
    unknownSheet: [],
    formula: [],
    sheetDirs: [],
    stats: { checkedSheets: [], formulaRecomputed: false, schemaRecomputed: false },
  };
}

/**
 * 增量重算：只碰 `changedSheets` 里的表；公式引用只在公式 / 表集合 / 表顺序变了时整块重算。
 *
 * 公式引用天生是跨表的（`ref-sheet-missing` / `ref-cycle`），所以它不按表拆；但它只在
 * "公式写了什么"变化时才需要重跑——普通改值（最常见的热路径）完全不碰它。
 */
export function updateSnapshotCheck(
  cache: SnapshotCheckCache,
  sheets: readonly SnapshotCheckSheet[],
  change: SnapshotCheckChange,
): SnapshotCheckCache {
  const dirs = sheets.map((sheet) => sheet.dir);
  const full = change.changedSheets === null;
  const changed = new Set(change.changedSheets ?? []);
  const structureChanged = !sameDirList(cache.sheetDirs, dirs);
  const checkedSheets: string[] = [];

  const header = new Map<string, readonly WorkbookIssue[]>();
  const schemaBySheet = new Map<string, readonly WorkbookIssue[]>();
  for (const sheet of sheets) {
    const recompute = full || changed.has(sheet.dir) || !cache.header.has(sheet.dir);
    if (recompute) checkedSheets.push(sheet.dir);
    header.set(
      sheet.dir,
      recompute ? checkHeaderConsistency([sheet]) : (cache.header.get(sheet.dir) ?? []),
    );
    if (cache.schema !== null) {
      schemaBySheet.set(
        sheet.dir,
        recompute
          ? checkSchemaSheetData(cache.schema, sheet)
          : (cache.schemaBySheet.get(sheet.dir) ?? []),
      );
    }
  }

  const schemaRecomputed = full || structureChanged || checkedSheets.length > 0;
  const unknownSheet =
    cache.schema === null
      ? []
      : full || structureChanged
        ? checkUnknownSchemaSheets(cache.schema, sheets)
        : cache.unknownSheet;

  const formulaRecomputed = full || structureChanged || change.formulasChanged;
  const formula = formulaRecomputed ? formulaReferenceWorkbookIssues(sheets) : cache.formula;

  return {
    schemaSource: cache.schemaSource,
    schema: cache.schema,
    schemaStatic: cache.schemaStatic,
    header,
    schemaBySheet,
    unknownSheet,
    formula,
    sheetDirs: dirs,
    stats: { checkedSheets, formulaRecomputed, schemaRecomputed },
  };
}

/** 按既有顺序拼出完整列表（与 `checkSnapshotData` 字节级一致）。 */
export function composeSnapshotIssues(
  cache: SnapshotCheckCache,
  sheets: readonly SnapshotCheckSheet[],
): WorkbookIssue[] {
  const issues: WorkbookIssue[] = [...cache.formula];
  for (const sheet of sheets) {
    issues.push(...(cache.header.get(sheet.dir) ?? []));
  }
  issues.push(...cache.schemaStatic);
  if (cache.schema !== null) {
    issues.push(...cache.unknownSheet);
    for (const sheet of sheets) {
      issues.push(...(cache.schemaBySheet.get(sheet.dir) ?? []));
    }
  }
  return issues;
}

/** `WorkbookIssue` → `sd check --json` 的 `CheckIssue`；转换只有这一份（磁盘 / 内存共用）。 */
export function toCheckIssue(issue: WorkbookIssue): CheckIssue {
  return {
    level: issue.level,
    code: issue.code,
    file: issue.file ?? '',
    ...(issue.sheet === undefined ? {} : { sheet: issue.sheet }),
    ...(issue.row === undefined ? {} : { row: issue.row }),
    ...(issue.column === undefined ? {} : { col: issue.column }),
    message: issue.message,
  };
}

/**
 * 脏的时候面板的内容：内存诊断 + 磁盘上的**文件级**码。
 *
 * `SNAPSHOT_CHECK_CODES` 里的码只从内存来（磁盘那份的同名条目被丢掉，避免同一个问题出现两遍）；
 * 其余码（`formula/not-verified`、`layout/*`、解析诊断…）属于文件形态，原样保留。
 *
 * 顺序：内存诊断（与磁盘路径相同的顺序）在前，文件级码按磁盘顺序在后。
 */
export function mergeSnapshotIssues(
  disk: readonly CheckIssue[],
  live: readonly WorkbookIssue[],
): CheckIssue[] {
  const fileLevel = disk.filter((issue) => !SNAPSHOT_CHECK_CODES.has(issue.code));
  return [...live.map(toCheckIssue), ...fileLevel];
}
