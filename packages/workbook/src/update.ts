/**
 * 「把 xlsx 更新进已有 workbook」的纯差异计算。
 *
 * 输入是**已经读出来的**目标 workbook（`openWorkbook`）与 xlsx 导入结果，输出一份纯值差异。
 * 不读盘、不写盘；预览与确认走同一个函数，保证"看到的"和"写下去的"是同一份判断。
 *
 * 保留 / 覆盖清单见 `docs/design/import-update.md`：
 * - 数据 `data.tsv`、公式 `formula.tsv` 以 xlsx 为准；
 * - 样式 `style.css`、显示名、顺序、未知键以目标为准；
 * - 冻结只有 xlsx **明确带了**（`frozen` 视图且 split > 0）才覆盖目标；
 * - 目标有、xlsx 没有的表进 `.trash/`，不是删除。
 */
import type {
  Cell,
  FormulaCell,
  ImportedSheet,
  OpenedWorkbook,
  SheetMeta,
  UpdateSheetDiff,
  UpdateSheetStatus,
  WorkbookSheet,
  WorkbookUpdateDiff,
  WriteSheetInput,
} from '@sheetdown/model';
import { openWorkbook } from './open.js';
import { INDEX_FILE, TRASH_DIR } from './sheets.js';
import { baseName, joinPath, parentPath, type Storage, type StorageEntry } from './storage.js';
import { freeTrashPath } from './structure.js';
import { buildWorkbookFiles, sheetNameProblem } from './write.js';

export type WorkbookUpdateFailure =
  | 'target-invalid-index'
  | 'target-invalid-meta'
  | 'target-dir-taken'
  | 'invalid-sheet-name'
  | 'duplicate-sheet-name'
  | 'update-copy-unsupported'
  | 'backup-exists'
  | 'backup-failed'
  | 'staging-failed'
  | 'swap-failed'
  | 'rollback-failed';

export class WorkbookUpdateError extends Error {
  readonly code: WorkbookUpdateFailure;

  constructor(code: WorkbookUpdateFailure, message: string) {
    super(message);
    this.name = 'WorkbookUpdateError';
    this.code = code;
  }
}

/** meta.toml 的已知键：其余的都算"未知键"，更新时原样保留。 */
const META_KNOWN_KEYS = new Set(['version', 'name', 'order', 'freeze_rows', 'freeze_cols']);
/** index.sd 的已知键；`sheets` / `file` 是 v1 禁用键，合法 workbook 里不会出现。 */
const INDEX_KNOWN_KEYS = new Set(['version', 'sheets', 'file']);

function cellKey(cell: Cell | undefined): string {
  if (cell === undefined) return 'text:';
  return cell.kind === 'text' ? `text:${cell.value}` : `number:${cell.literal}`;
}

function cellAt(data: readonly (readonly Cell[])[], row: number, col: number): Cell | undefined {
  return data[row]?.[col];
}

/** 按最大矩形逐格比较；行/列数量的变化会体现在"多出来 / 少掉"的格子上。 */
function countChangedCells(
  target: readonly (readonly Cell[])[],
  targetCols: number,
  source: readonly (readonly Cell[])[],
  sourceCols: number,
): number {
  const rows = Math.max(target.length, source.length);
  const cols = Math.max(targetCols, sourceCols);
  let changed = 0;
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      if (cellKey(cellAt(target, row, col)) !== cellKey(cellAt(source, row, col))) changed += 1;
    }
  }
  return changed;
}

function formulaMap(formulas: readonly FormulaCell[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const formula of formulas) {
    map.set(`${formula.coordinate.row}:${formula.coordinate.col}`, formula.source);
  }
  return map;
}

function countFormulaChanges(
  target: readonly FormulaCell[],
  source: readonly FormulaCell[],
): { added: number; changed: number; removed: number } {
  const before = formulaMap(target);
  const after = formulaMap(source);
  let added = 0;
  let changed = 0;
  let removed = 0;
  for (const [key, value] of after) {
    const previous = before.get(key);
    if (previous === undefined) added += 1;
    else if (previous !== value) changed += 1;
  }
  for (const key of before.keys()) {
    if (!after.has(key)) removed += 1;
  }
  return { added, changed, removed };
}

function unknownKeys(table: Readonly<Record<string, unknown>> | null, known: Set<string>): number {
  if (table === null) return 0;
  let count = 0;
  for (const key of Object.keys(table)) {
    if (!known.has(key)) count += 1;
  }
  return count;
}

function hasFreeze(rows: number | null, cols: number | null): boolean {
  return rows !== null || cols !== null;
}

interface SheetFacts {
  readonly rows: number;
  readonly cols: number;
}

function factsOf(sheet: WorkbookSheet): SheetFacts {
  return { rows: sheet.data.length, cols: sheet.extent.cols };
}

function factsOfImported(sheet: ImportedSheet): SheetFacts {
  return { rows: sheet.rows.length, cols: sheet.rows[0]?.length ?? 0 };
}

function sheetDiff(
  name: string,
  status: UpdateSheetStatus,
  target: WorkbookSheet | undefined,
  source: ImportedSheet | undefined,
): UpdateSheetDiff {
  const targetFacts = target === undefined ? { rows: 0, cols: 0 } : factsOf(target);
  const sourceFacts = source === undefined ? { rows: 0, cols: 0 } : factsOfImported(source);

  const cellsChanged =
    target === undefined || source === undefined
      ? 0
      : countChangedCells(target.data, targetFacts.cols, source.rows, sourceFacts.cols);

  const formulas =
    target === undefined || source === undefined
      ? { added: 0, changed: 0, removed: 0 }
      : countFormulaChanges(target.formulas, source.formulas);

  const meta = target?.meta ?? null;
  const targetFreezeRows = target?.freezeRows ?? null;
  const targetFreezeCols = target?.freezeCols ?? null;
  const xlsxFreeze = source?.freeze;
  const freezeSource =
    xlsxFreeze !== undefined
      ? ('xlsx' as const)
      : hasFreeze(targetFreezeRows, targetFreezeCols)
        ? ('target' as const)
        : ('none' as const);
  const freezeChanged =
    xlsxFreeze !== undefined &&
    (xlsxFreeze.rows !== (targetFreezeRows ?? 0) || xlsxFreeze.cols !== (targetFreezeCols ?? 0));

  const significantlyChanged =
    status === 'added' ||
    status === 'removed' ||
    targetFacts.rows !== sourceFacts.rows ||
    targetFacts.cols !== sourceFacts.cols ||
    cellsChanged > 0 ||
    formulas.added > 0 ||
    formulas.changed > 0 ||
    formulas.removed > 0 ||
    freezeChanged;

  return {
    name,
    status: significantlyChanged ? status : 'unchanged',
    targetRows: targetFacts.rows,
    targetCols: targetFacts.cols,
    sourceRows: sourceFacts.rows,
    sourceCols: sourceFacts.cols,
    cellsChanged,
    formulasAdded: formulas.added,
    formulasChanged: formulas.changed,
    formulasRemoved: formulas.removed,
    styleRulesKept: target?.style?.rules.length ?? 0,
    displayNameKept: meta?.name !== null && meta?.name !== undefined,
    orderKept: meta?.order !== null && meta?.order !== undefined,
    unknownKeysKept: unknownKeys(meta?.raw ?? null, META_KNOWN_KEYS),
    freezeSource,
    freezeChanged,
  };
}

export interface WorkbookUpdatePlan {
  readonly diff: WorkbookUpdateDiff;
  /** 目标里有、xlsx 里没有的 sheet（目录名，显示顺序） */
  readonly staleSheets: readonly string[];
}

/**
 * 计算一份更新计划。
 *
 * 目标本身读不出来（index 非法、meta 非法）或结构上会撞车时**抛 `WorkbookUpdateError`**，
 * 调用方据此在写第一个字节之前拒绝；预览阶段就会暴露，不会等到确认。
 */
export function planWorkbookUpdate(
  opened: OpenedWorkbook,
  imported: readonly ImportedSheet[],
  entries: readonly StorageEntry[],
): WorkbookUpdatePlan {
  if (opened.issues.some((issue) => issue.code === 'workbook/invalid-index')) {
    throw new WorkbookUpdateError(
      'target-invalid-index',
      `目标 workbook 的 index.sd 读不出来：${opened.project.dir}（更新不覆盖一个坏 workbook）`,
    );
  }
  const importedNames = new Set(imported.map((sheet) => sheet.name));
  if (
    opened.issues.some(
      (issue) =>
        issue.code === 'sheet/invalid-meta' &&
        (issue.sheet === undefined || importedNames.has(issue.sheet)),
    )
  ) {
    throw new WorkbookUpdateError(
      'target-invalid-meta',
      `目标 workbook 有读不出来的 meta.toml：${opened.project.dir}（先在编辑器里修好再更新，避免丢掉未知键）`,
    );
  }

  const targetByDir = new Map(opened.sheets.map((sheet) => [sheet.dir, sheet]));
  const seen = new Set<string>();
  for (const sheet of imported) {
    const problem = sheetNameProblem(sheet.name);
    if (problem !== null) {
      throw new WorkbookUpdateError('invalid-sheet-name', `${sheet.name}：${problem}`);
    }
    if (seen.has(sheet.name)) {
      throw new WorkbookUpdateError('duplicate-sheet-name', `sheet 名重复：${sheet.name}`);
    }
    seen.add(sheet.name);
  }

  // 目标根目录下同名但**不是 sheet** 的东西（没有 data.tsv 的目录 / 文件）：写进去就是覆盖未知内容。
  // `.trash` 以及别的点开头目录不参与 sheet 判定，也不会与合法 sheet 名撞车。
  for (const entry of entries) {
    if (!seen.has(entry.name) || targetByDir.has(entry.name)) continue;
    if (entry.name.startsWith('.')) continue;
    throw new WorkbookUpdateError(
      'target-dir-taken',
      `目标里已有同名${entry.kind === 'directory' ? '目录' : '文件'}：${entry.name}（不是 sheet，更新不覆盖）`,
    );
  }

  const sourceByName = new Map(imported.map((sheet) => [sheet.name, sheet]));
  const staleSheets = opened.sheets
    .filter((sheet) => !sourceByName.has(sheet.dir))
    .map((sheet) => sheet.dir);

  const sheets: UpdateSheetDiff[] = [];
  for (const target of opened.sheets) {
    const source = sourceByName.get(target.dir);
    sheets.push(
      sheetDiff(target.dir, source === undefined ? 'removed' : 'updated', target, source),
    );
  }
  for (const source of imported) {
    if (targetByDir.has(source.name)) continue;
    sheets.push(sheetDiff(source.name, 'added', undefined, source));
  }

  const count = (status: UpdateSheetStatus): number =>
    sheets.filter((sheet) => sheet.status === status).length;
  // 保留类汇总只算**留在原位**的表：删除的表整目录进 .trash/，它的样式 / meta 不算"保留"。
  const kept = sheets.filter((sheet) => sheet.status !== 'removed');

  const diff: WorkbookUpdateDiff = {
    sheets,
    added: count('added'),
    removed: count('removed'),
    updated: count('updated'),
    unchanged: count('unchanged'),
    cellsChanged: sheets.reduce((sum, sheet) => sum + sheet.cellsChanged, 0),
    formulasAdded: sheets.reduce((sum, sheet) => sum + sheet.formulasAdded, 0),
    formulasChanged: sheets.reduce((sum, sheet) => sum + sheet.formulasChanged, 0),
    formulasRemoved: sheets.reduce((sum, sheet) => sum + sheet.formulasRemoved, 0),
    styleRulesKept: kept.reduce((sum, sheet) => sum + sheet.styleRulesKept, 0),
    displayNamesKept: kept.filter((sheet) => sheet.displayNameKept).length,
    ordersKept: kept.filter((sheet) => sheet.orderKept).length,
    unknownKeysKept: kept.reduce((sum, sheet) => sum + sheet.unknownKeysKept, 0),
    freezeKept: kept.filter(
      (sheet) =>
        sheet.freezeSource === 'target' || (sheet.freezeSource === 'xlsx' && !sheet.freezeChanged),
    ).length,
    freezeReplaced: sheets.filter((sheet) => sheet.freezeSource === 'xlsx' && sheet.freezeChanged)
      .length,
    indexUnknownKeysKept: unknownKeys(opened.project.index.raw, INDEX_KNOWN_KEYS),
    staleSheets,
  };

  return { diff, staleSheets };
}

export interface UpdateWorkbookOptions {
  /** 覆盖前把旧目录整个搬到这个位置；调用方负责挑一个不存在的同级路径。 */
  readonly backupDir: string;
  /** 测试用：固定 `.trash/` 时间戳与临时目录后缀。 */
  readonly date?: Date;
}

export interface UpdateWorkbookResult {
  readonly plan: WorkbookUpdatePlan;
  readonly backupDir: string;
  /** 真正改写的相对路径（内容一样的文件不动） */
  readonly written: readonly string[];
  /** 被删掉的相对路径（只有 xlsx 无公式时的 `formula.tsv`） */
  readonly removed: readonly string[];
  /** 旧表移进 `.trash/` 的相对路径对 */
  readonly trashed: readonly { readonly from: string; readonly to: string }[];
}

/** 路径（文件或目录）是否存在：问父目录，别拿 `listDir` 对文件抛错当"不存在"。 */
async function existsAny(storage: Storage, target: string): Promise<boolean> {
  try {
    const entries = await storage.listDir(parentPath(target));
    return entries.some((entry) => entry.name === baseName(target));
  } catch {
    return false;
  }
}

function stagingDir(dir: string, date: Date): string {
  const suffix = `${date.getTime().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  return `${dir}.sheetdown-update-${suffix}`;
}

/**
 * 合并目标 `meta.toml`：显示名、顺序、未知键原样保留，只改冻结。
 *
 * 返回 `undefined` 表示"不要写 meta.toml"——更新路径刻意不重写没变化的 meta，
 * 以免把注释 / 字面量写法洗掉（`saveMeta` 会规范化文本）。
 */
function metaWithFreeze(
  meta: SheetMeta | null,
  freeze: { readonly rows: number; readonly cols: number } | undefined,
): SheetMeta | undefined {
  if (freeze === undefined) return undefined;
  if (meta === null) {
    return {
      version: null,
      name: null,
      order: null,
      freezeRows: freeze.rows,
      freezeCols: freeze.cols,
      raw: { freeze_rows: freeze.rows, freeze_cols: freeze.cols },
    };
  }
  return {
    ...meta,
    freezeRows: freeze.rows,
    freezeCols: freeze.cols,
    raw: { ...meta.raw, freeze_rows: freeze.rows, freeze_cols: freeze.cols },
  };
}

async function writeIfChanged(
  storage: Storage,
  target: string,
  relative: string,
  content: string,
  written: string[],
): Promise<void> {
  if ((await storage.readText(target)) === content) return;
  await storage.writeText(target, content);
  written.push(relative);
}

/**
 * 把一个 workbook 更新成 xlsx 的内容：**全成功或全不动**。
 *
 * 1. 规划（与预览同一个 `planWorkbookUpdate`），目标读不出来 / 会撞车就一个字节不写；
 * 2. 整个目标复制到同级临时目录，所有改动只发生在副本上（陈旧表在副本里移进 `.trash/`）；
 * 3. 目标 rename 成备份，副本 rename 成目标；副本换入失败就把备份换回来。
 *
 * 目录换入之后不存在"写一半"：文件写入全部在换入之前完成。万一两次 rename 之间进程被杀，
 * 目录会短暂缺席——旧目录还在 `<dir>.bak-*`，手工改回名字即可（见设计文档 §5）。
 */
export async function applyWorkbookUpdate(
  storage: Storage,
  dir: string,
  imported: readonly ImportedSheet[],
  options: UpdateWorkbookOptions,
): Promise<UpdateWorkbookResult> {
  if (storage.copyDir === undefined) {
    throw new WorkbookUpdateError(
      'update-copy-unsupported',
      '当前存储不支持目录复制，更新已有 workbook 需要“先复制、再换入”。',
    );
  }

  const target = dir.replace(/[\\/]+$/u, '');
  const entries = await storage.listDir(target);
  const opened = await openWorkbook(storage, target);
  const plan = planWorkbookUpdate(opened, imported, entries);

  if (await existsAny(storage, options.backupDir)) {
    throw new WorkbookUpdateError('backup-exists', `备份目录已经存在：${options.backupDir}`);
  }

  const targetByDir = new Map(opened.sheets.map((sheet) => [sheet.dir, sheet]));
  const inputs: WriteSheetInput[] = imported.map((sheet) => {
    const existing = targetByDir.get(sheet.name);
    const meta = metaWithFreeze(existing?.meta ?? null, sheet.freeze);
    return {
      name: sheet.name,
      rows: sheet.rows,
      formulas: sheet.formulas,
      ...(meta === undefined ? {} : { meta }),
    };
  });

  // index.sd 永远不重写：复制过来的那份原字节就是目标侧的非数据资产。
  const files = buildWorkbookFiles({ sheets: inputs }).filter((file) => file.path !== INDEX_FILE);
  const date = options.date ?? new Date();
  const temp = stagingDir(target, date);

  const written: string[] = [];
  const removed: string[] = [];
  const trashed: { from: string; to: string }[] = [];

  try {
    await storage.copyDir(target, temp);

    // 旧表：不是删除，是移进副本里的 .trash/；目标目录本身稍后整体变成备份。
    const taken = new Set<string>();
    if (plan.staleSheets.length > 0) await storage.createDir(joinPath(temp, TRASH_DIR));
    for (const name of plan.staleSheets) {
      const trashRelative = await freeTrashPath(storage, temp, name, { date, taken });
      taken.add(trashRelative.slice(TRASH_DIR.length + 1));
      const to = joinPath(temp, ...trashRelative.split('/'));
      await storage.rename(joinPath(temp, name), to);
      trashed.push({ from: `${name}/`, to: trashRelative });
    }

    for (const file of files) {
      const segments = file.path.split('/');
      const destination = joinPath(temp, ...segments);
      await writeIfChanged(storage, destination, file.path, file.content, written);
    }

    // xlsx 里这张表没有公式：目标侧旧的 formula.tsv 必须消失，不能把旧公式留在数据旁边。
    for (const sheet of imported) {
      if (sheet.formulas.length > 0) continue;
      const relative = `${sheet.name}/formula.tsv`;
      const destination = joinPath(temp, ...relative.split('/'));
      if ((await storage.readText(destination)) === null) continue;
      await storage.removeFile(destination);
      removed.push(relative);
    }
  } catch (error) {
    await storage.removeDir(temp).catch(() => undefined);
    if (error instanceof WorkbookUpdateError) throw error;
    throw new WorkbookUpdateError(
      'staging-failed',
      `准备更新副本时失败，目标没有改动：${error instanceof Error ? error.message : String(error)}`,
    );
  }

  try {
    await storage.rename(target, options.backupDir);
  } catch (error) {
    await storage.removeDir(temp).catch(() => undefined);
    throw new WorkbookUpdateError(
      'backup-failed',
      `备份失败（目标未被改动）：${error instanceof Error ? error.message : String(error)}`,
    );
  }

  try {
    await storage.rename(temp, target);
  } catch (error) {
    try {
      await storage.rename(options.backupDir, target);
    } catch (rollbackError) {
      throw new WorkbookUpdateError(
        'rollback-failed',
        `换入新内容失败，且备份换回也失败。旧内容在 ${options.backupDir}；新内容在 ${temp}。原始错误：${
          error instanceof Error ? error.message : String(error)
        }；回滚错误：${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`,
      );
    }
    await storage.removeDir(temp).catch(() => undefined);
    throw new WorkbookUpdateError(
      'swap-failed',
      `换入新内容失败，已把旧内容换回：${error instanceof Error ? error.message : String(error)}`,
    );
  }

  return { plan, backupDir: options.backupDir, written, removed, trashed };
}
