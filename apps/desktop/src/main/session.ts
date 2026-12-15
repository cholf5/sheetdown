/**
 * 把磁盘上的一个 workbook 读成"渲染层能画的东西"，并把事务 / 保存翻译成快照。
 *
 * 三件事，都在主进程：`openDocument` 给唯一权威模型（快照 + dirty + 唯一的写路径），
 * `checkWorkbook` 给诊断（UI 只展示，不重新判断），`resolveSheetStyle` 把样式叠成最终属性。
 * 渲染层因此一个解析器都不认识。
 */
import { resolveSheetStyle } from '@sheetdown/codec';
import type {
  ApplyResult,
  CheckReport,
  Document,
  MergeChoices,
  MergeResult,
  ResolvedSheetStyle,
  SaveResult,
  SheetSnapshot,
  Transaction,
} from '@sheetdown/model';
import {
  baseName,
  checkWorkbook,
  compareSheetRefs,
  createFileSystemStorage,
  openDocument,
} from '@sheetdown/workbook';
import type { SaveSummary, WorkbookSnapshot } from '../shared/ipc.js';
import { type HistoryCounts, UndoHistory } from './history.js';

export interface WorkbookSession {
  readonly dir: string;
  readonly document: Document;
  /** 本会话唯一的撤销 / 重做栈（主进程持有；换 workbook / 重载 / 外部改动吸收时清空） */
  readonly history: UndoHistory;
  /** 每次事务 / 保存 / 重载之后重建；主进程是唯一写它的人 */
  payload: WorkbookSnapshot;
}

/** 显示顺序：`order` 升序在前、没有 order 的在后、同值按目录名码元序（spec 01 §3）。 */
function sortedSheets(snapshot: { sheets: ReadonlyMap<string, SheetSnapshot> }): SheetSnapshot[] {
  return [...snapshot.sheets.values()].sort((a, b) =>
    compareSheetRefs(
      { dir: a.dir, order: a.meta?.order ?? null },
      {
        dir: b.dir,
        order: b.meta?.order ?? null,
      },
    ),
  );
}

/**
 * 从 Document 现算一份载荷。
 *
 * `check` 是**磁盘**诊断（`checkWorkbook` 读的是文件，不是内存快照），所以事务之后不重跑它——
 * 有未保存改动时它描述的是盘上那份，界面用 `dirty` 提醒这件事。保存 / 重载之后盘变了，调用方重跑。
 */
function payloadOf(
  document: Document,
  dir: string,
  check: CheckReport,
  history: HistoryCounts,
): WorkbookSnapshot {
  const snapshot = document.snapshot();
  const sheets = sortedSheets(snapshot);
  const dirty = [...document.dirtyUnits()];

  const styles: Record<string, ResolvedSheetStyle> = {};
  for (const sheet of sheets) {
    styles[sheet.dir] = resolveSheetStyle(sheet.rules, sheet.extent);
  }

  // 现在不能用的目录名 = 快照里的 sheet + 结构 dirty 里的名字（删掉的、改名前的旧名）。
  // `dirtyUnits()` 的 `sheet:<目录名>` 是这里唯一能看见 baseline 的口子：渲染层看不到磁盘，
  // 而"删了又新建同名"必须撞在 `save/dir-taken` 之前。
  const reserved = new Set(sheets.map((sheet) => sheet.dir));
  for (const unit of dirty) {
    if (unit.startsWith('sheet:')) reserved.add(unit.slice('sheet:'.length));
  }

  return {
    dir,
    title: baseName(dir),
    revision: snapshot.revision,
    sheets,
    styles,
    check,
    dirty,
    reservedSheetDirs: [...reserved].sort(),
    history,
  };
}

export async function loadSession(dir: string): Promise<WorkbookSession> {
  const storage = createFileSystemStorage();
  // `openDocument` 对"这不是 workbook"（v1 布局 / 缺 index.sd）抛 DocumentOpenError，
  // 由调用方翻成一句给用户看的话——渲染层不该看到栈。
  const document = await openDocument(storage, dir);
  const check = await checkWorkbook(storage, dir);
  // 让 `payloadOf` 拿到一份 document 来算，声明式地与事务后的刷新共用同一条路径。
  const history = new UndoHistory();
  return { dir, document, history, payload: payloadOf(document, dir, check, history.counts()) };
}

/** 事务落进快照之后刷新载荷。拒了就一个字节都不动（返回 `ApplyResult` 让调用方决定说什么）。 */
export function applyTransaction(session: WorkbookSession, transaction: Transaction): ApplyResult {
  const before = session.document.snapshot();
  const result = session.document.apply(transaction);
  if (result.ok) {
    session.history.record(before, session.document.snapshot(), transaction);
    session.payload = payloadOf(
      session.document,
      session.dir,
      session.payload.check,
      session.history.counts(),
    );
  }
  return result;
}

/** 撤销一步：换回操作前的快照（baseline 不动），返回新载荷；没有历史返回 `null`。 */
export function undoSession(session: WorkbookSession): WorkbookSnapshot | null {
  const step = session.history.undo(session.document.snapshot());
  if (step === null) return null;
  session.document.restoreSnapshot(step.snapshot, step.renames);
  session.payload = payloadOf(
    session.document,
    session.dir,
    session.payload.check,
    session.history.counts(),
  );
  return session.payload;
}

/** 重做一步：重新套用刚撤销的快照；没有可重做的返回 `null`。 */
export function redoSession(session: WorkbookSession): WorkbookSnapshot | null {
  const step = session.history.redo(session.document.snapshot());
  if (step === null) return null;
  session.document.restoreSnapshot(step.snapshot, step.renames);
  session.payload = payloadOf(
    session.document,
    session.dir,
    session.payload.check,
    session.history.counts(),
  );
  return session.payload;
}

export interface SaveOutcomeDetail {
  readonly result: SaveResult;
  readonly summary: SaveSummary;
}

/** 磁盘变了（保存 / 调和 / 重载之后）：重新算诊断与载荷。**唯一**重建载荷的地方。 */
export async function refreshSession(session: WorkbookSession): Promise<WorkbookSnapshot> {
  const storage = createFileSystemStorage();
  const check = await checkWorkbook(storage, session.dir);
  session.payload = payloadOf(session.document, session.dir, check, session.history.counts());
  return session.payload;
}

/**
 * 保存，然后按"盘变了"重算载荷（重新 `checkWorkbook`：诊断读的是磁盘）。
 *
 * `force: true` 走 `resolveKeepMine()`：同一条保存路径，只跳过冲突闸门（"保留本地"那个出口）。
 * 不做结论翻译（那是主进程给渲染层写人话的事），只把结构化结果交出去。
 */
export async function saveSession(
  session: WorkbookSession,
  options: { readonly force?: boolean } = {},
): Promise<SaveOutcomeDetail> {
  const result =
    options.force === true
      ? await session.document.resolveKeepMine()
      : await session.document.save();
  // 历史不因普通保存清空：保存只把 baseline 推到刚写下的字节，旧快照仍能套回去。
  // 只有"保存时吸收了语义外部改动"或"保留本地跳过冲突闸门"才让旧快照不再安全 → 清空。
  if (result.ok && (result.absorbedExternal.length > 0 || options.force === true)) {
    session.history.clear();
  }
  await refreshSession(session);
  return {
    result,
    summary: {
      written: result.written,
      absorbed: result.absorbedExternal,
      issues: result.issues,
    },
  };
}

/**
 * 按单元调和：磁盘成新 baseline，快照取 merge 结果。
 *
 * 漏选一个结果不等的单元会抛 `ReconcileChoiceError`（**在动任何状态之前**），调用方翻成人话。
 */
export async function mergeSession(
  session: WorkbookSession,
  choices: MergeChoices,
): Promise<MergeResult> {
  const merged = await session.document.resolveMerge(choices);
  session.history.clear();
  await refreshSession(session);
  return merged;
}

/** 丢弃本地、整份重读磁盘。布局坏到读不出来时抛（同 `resolveReload()`）。 */
export async function reloadSession(session: WorkbookSession): Promise<{ revision: number }> {
  const result = await session.document.resolveReload();
  session.history.clear();
  await refreshSession(session);
  return result;
}
