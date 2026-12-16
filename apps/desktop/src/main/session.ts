/**
 * 把磁盘上的一个 workbook 读成"渲染层能画的东西"，并把事务 / 保存翻译成快照。
 *
 * 四件事，都在主进程：`openDocument` 给唯一权威模型（快照 + dirty + 唯一的写路径），
 * `checkWorkbook` 给**磁盘**诊断，`@sheetdown/check` 的 `SnapshotCheckCache` 给**未保存内容**的诊断
 * （同一套纯函数，见 `packages/check/src/snapshot.ts`），`resolveSheetStyle` 把样式叠成最终属性。
 * 渲染层因此一个解析器都不认识。
 *
 * 诊断的两条路径：
 * - 干净（`dirty` 为空）→ 面板就是磁盘诊断 `checkWorkbook` 的原样输出；
 * - 脏 → 面板 = 内存诊断（基于当前快照，300ms 防抖 + 只重算受影响表）+ 磁盘上的**文件级**码。
 *   同一套码只出现一次（内存覆盖的码会把磁盘那份同名条目滤掉）。
 */
import {
  buildReport,
  composeSnapshotIssues,
  createSnapshotCheckCache,
  mergeSnapshotIssues,
  SCHEMA_FILE,
  type SnapshotCheckCache,
  type SnapshotCheckSheet,
  updateSnapshotCheck,
} from '@sheetdown/check';
import { resolveSheetStyle } from '@sheetdown/codec';
import type {
  ApplyResult,
  CheckReport,
  Document,
  DocumentSnapshot,
  MergeChoices,
  MergeResult,
  ResolvedSheetStyle,
  ReviewModel,
  SaveResult,
  SheetSnapshot,
  Transaction,
  WorkbookIssue,
} from '@sheetdown/model';
import {
  baseName,
  checkWorkbook,
  compareSheetRefs,
  createFileSystemStorage,
  joinPath,
  openDocument,
} from '@sheetdown/workbook';
import type { DraftInfo, SaveSummary, WorkbookSnapshot } from '../shared/ipc.js';
import { type HistoryCounts, UndoHistory } from './history.js';
import { LiveDiagnostics } from './live-diagnostics.js';

export interface WorkbookSession {
  readonly dir: string;
  readonly document: Document;
  /** 本会话唯一的撤销 / 重做栈（主进程持有；换 workbook / 重载 / 外部改动吸收时清空） */
  readonly history: UndoHistory;
  /**
   * workbook 根目录 `schema.toml` 的原文。
   *
   * schema 是外部只读文件、不在快照里；**只在打开与"盘变了"（保存 / 重载）时读**，
   * 不在每次改格时读盘。编辑期间改 `schema.toml` 会在下一次保存（或重载）后生效。
   */
  schemaSource: string | null;
  /** 300ms 尾部防抖：编辑停下来之后才重算内存诊断并推给渲染层 */
  readonly live: LiveDiagnostics;
  /** 磁盘诊断（`checkWorkbook` 原样）：干净时就是面板内容 */
  diskCheck: CheckReport;
  /** 内存诊断的按表缓存；只有"受影响的那张表"会被重算 */
  liveCheck: SnapshotCheckCache;
  /** 上一次内存诊断对应的快照：按 `SheetSnapshot` 的对象身份比出改动的表 */
  liveBase: DocumentSnapshot | null;
  /**
   * 磁盘上那份"待恢复的崩溃草稿"（没有就是 `null`）。
   *
   * 只由主进程的 `DraftService` 写：打开时发现"草稿比磁盘新"就把它挂上，恢复 / 丢弃 / 保存 /
   * 用户开始新编辑时清掉。它只是**横幅的输入**，不是文档状态——不会自己改快照、不写盘。
   */
  draftNotice: DraftInfo | null;
  /**
   * 主动检测到的外部改动标记：磁盘受管文件与当前 baseline 语义不同（只读检测的结果）。
   *
   * 前台干净标签会自动重新加载（不置标记）；后台标签与脏标签只置标记并展示横幅 / 标签标记。
   * 保存成功、重载 / 调和成功或磁盘改回与 baseline 一致时清掉；不清除 dirty、不改文档。
   */
  externalChange: boolean;
  /** 每次事务 / 保存 / 重载之后重建；主进程是唯一写它的人 */
  payload: WorkbookSnapshot;
}

/** 显示顺序：`order` 升序在前、没有 order 的在后、同值按目录名码元序（spec 01 §3）。 */
function sortedSheets(snapshot: { sheets: ReadonlyMap<string, SheetSnapshot> }): SheetSnapshot[] {
  return [...snapshot.sheets.values()].sort((a, b) =>
    compareSheetRefs(
      { dir: a.dir, order: a.meta?.order ?? null },
      { dir: b.dir, order: b.meta?.order ?? null },
    ),
  );
}

/** 诊断只看这三项；顺序必须是显示顺序（`openWorkbook` 也是先排序再校验）。 */
function snapshotCheckSheets(snapshot: DocumentSnapshot): SnapshotCheckSheet[] {
  return sortedSheets(snapshot).map((sheet) => ({
    dir: sheet.dir,
    data: sheet.data,
    formulas: sheet.formulas,
  }));
}

/** 用当前快照的 sheet 列表拼出缓存里的诊断（缓存里可能还缺新建表的条目）。 */
function currentLiveIssues(session: WorkbookSession): WorkbookIssue[] {
  return composeSnapshotIssues(session.liveCheck, snapshotCheckSheets(session.document.snapshot()));
}

/**
 * 从 Document 现算一份载荷。
 *
 * 诊断只有一处判断：`dirty` 为空就是磁盘诊断；非空就是内存诊断 + 文件级码。
 * `liveIssues` 是上一次防抖窗口算出来的那份（最多落后一个防抖窗，面板会标"基于未保存内容"）。
 */
function payloadOf(
  document: Document,
  dir: string,
  diskCheck: CheckReport,
  liveIssues: readonly WorkbookIssue[],
  history: HistoryCounts,
  draft: DraftInfo | null,
  externalChange: boolean,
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

  const { check, checkSource } = checkOf(diskCheck, dirty.length, liveIssues);

  return {
    dir,
    title: baseName(dir),
    revision: snapshot.revision,
    sheets,
    styles,
    check,
    checkSource,
    dirty,
    reservedSheetDirs: [...reserved].sort(),
    history,
    draft,
    externalChange,
  };
}

/** 面板内容的唯一判断：干净 = 磁盘诊断；脏 = 内存诊断 + 磁盘上的文件级码。 */
function checkOf(
  diskCheck: CheckReport,
  dirtyCount: number,
  liveIssues: readonly WorkbookIssue[],
): Pick<WorkbookSnapshot, 'check' | 'checkSource'> {
  if (dirtyCount === 0) return { check: diskCheck, checkSource: 'disk' };
  return {
    check: buildReport(mergeSnapshotIssues(diskCheck.issues, liveIssues)),
    checkSource: 'memory',
  };
}

/**
 * 下一份内存诊断需要重算什么。
 *
 * 快照是不可变的：`apply` / `restoreSnapshot` 只替换真正改过的那几张表，其余 `SheetSnapshot`
 * 保持同一个对象引用。所以按引用比较就能得到"受影响的那张表"，不用看操作日志。
 */
function changeOf(base: DocumentSnapshot | null, next: DocumentSnapshot) {
  if (base === null) return { changedSheets: null, formulasChanged: true };
  const changed: string[] = [];
  let formulasChanged = false;
  for (const [dir, sheet] of next.sheets) {
    const before = base.sheets.get(dir);
    if (before === undefined) {
      changed.push(dir);
      formulasChanged = true;
      continue;
    }
    if (before === sheet) continue;
    changed.push(dir);
    if (before.formulas !== sheet.formulas) formulasChanged = true;
  }
  return { changedSheets: changed, formulasChanged };
}

/** 全量重建内存诊断缓存（打开 / 存盘之后：baseline 换了，按表增量的基点也要一起换）。 */
function rebuildLiveCheck(
  session: Pick<WorkbookSession, 'document' | 'schemaSource'>,
): SnapshotCheckCache {
  return updateSnapshotCheck(
    createSnapshotCheckCache(session.schemaSource),
    snapshotCheckSheets(session.document.snapshot()),
    { changedSheets: null, formulasChanged: true },
  );
}

export async function loadSession(dir: string): Promise<WorkbookSession> {
  const storage = createFileSystemStorage();
  // `openDocument` 对"这不是 workbook"（v1 布局 / 缺 index.sd）抛 DocumentOpenError，
  // 由调用方翻成一句给用户看的话——渲染层不该看到栈。
  const document = await openDocument(storage, dir);
  const check = await checkWorkbook(storage, dir);
  // schema 不进快照（它不是受管文件）：打开时读一次；保存 / 重载时跟着 checkWorkbook 再读一次。
  const schemaSource = await storage.readText(joinPath(dir, SCHEMA_FILE));
  const history = new UndoHistory();
  const session: WorkbookSession = {
    dir,
    document,
    history,
    schemaSource,
    live: new LiveDiagnostics(),
    diskCheck: check,
    liveCheck: createSnapshotCheckCache(schemaSource),
    liveBase: null,
    draftNotice: null,
    externalChange: false,
    payload: undefined as unknown as WorkbookSnapshot,
  };
  session.liveCheck = rebuildLiveCheck(session);
  session.liveBase = document.snapshot();
  session.payload = payloadOf(
    document,
    dir,
    check,
    currentLiveIssues(session),
    history.counts(),
    null,
    false,
  );
  return session;
}

/**
 * 防抖窗到时：只重算受影响的表，重建载荷并（由 `LiveDiagnostics`）推给渲染层。
 *
 * 同步、不读盘、不写盘。5000 行的表连续改格时，只有改动的那一张表会被重新校验。
 */
export function refreshLiveDiagnostics(session: WorkbookSession): void {
  const next = session.document.snapshot();
  session.liveCheck = updateSnapshotCheck(
    session.liveCheck,
    snapshotCheckSheets(next),
    changeOf(session.liveBase, next),
  );
  session.liveBase = next;
  // 只换诊断字段，**复用** sheets / styles / revision / dirty 的引用：
  // 诊断更新不该让渲染层重算整张网格（5000 行的表上那是实打实的开销），
  // 也不该在"跨表点选公式"期间触发一次网格投影。
  session.payload = {
    ...session.payload,
    ...checkOf(session.diskCheck, session.payload.dirty.length, currentLiveIssues(session)),
  };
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
      session.diskCheck,
      currentLiveIssues(session),
      session.history.counts(),
      session.draftNotice,
      session.externalChange,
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
    session.diskCheck,
    currentLiveIssues(session),
    session.history.counts(),
    session.draftNotice,
    session.externalChange,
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
    session.diskCheck,
    currentLiveIssues(session),
    session.history.counts(),
    session.draftNotice,
    session.externalChange,
  );
  return session.payload;
}

/**
 * 只重建载荷（不改文档）：草稿横幅的挂上 / 收起走这里。
 *
 * 之所以要一个独立入口：`draftNotice` 不是 Document 的状态，但界面的横幅必须跟着它变；
 * 其余字段（诊断 / 修订号 / dirty）一律现算。
 */
export function rebuildPayload(session: WorkbookSession): void {
  session.payload = payloadOf(
    session.document,
    session.dir,
    session.diskCheck,
    currentLiveIssues(session),
    session.history.counts(),
    session.draftNotice,
    session.externalChange,
  );
}

/**
 * 置 / 清外部改动标记（只改载荷里的一个字，不写盘、不动 dirty / 撤销栈）。
 *
 * 返回 `true` 表示标记真的变了（调用方据此推送快照与标签栏）。只复制 payload 外壳：
 * `sheets` / `styles` 的引用保持不变，渲染层不会因为"打了个标记"重算整张网格。
 */
export function markExternalChange(session: WorkbookSession, marked: boolean): boolean {
  if (session.externalChange === marked) return false;
  session.externalChange = marked;
  session.payload = { ...session.payload, externalChange: marked };
  return true;
}

/**
 * 把一份草稿快照注入为**未保存改动**：与撤销 / 重做同一个 `restoreSnapshot`，baseline 不动。
 * 不写盘；`dirty` 由"快照 vs baseline"重新推导。草稿横幅在这一刻收起（它已经是文档本身了）。
 */
export function restoreDraftSnapshot(session: WorkbookSession, snapshot: DocumentSnapshot): void {
  session.live.cancel();
  session.document.restoreSnapshot(snapshot);
  session.draftNotice = null;
  rebuildPayload(session);
}

/**
 * 「查看差异」：临时注入草稿快照 → `review()` → **立刻换回原快照**，只把模型交出去。
 * 全程同步，文档 / dirty / 撤销栈在返回值之后与调用前一致；不会留下"看了一眼就被恢复"的状态。
 */
export function reviewDraftSnapshot(
  session: WorkbookSession,
  snapshot: DocumentSnapshot,
): ReviewModel {
  const original = session.document.snapshot();
  session.document.restoreSnapshot(snapshot);
  try {
    return session.document.review();
  } finally {
    session.document.restoreSnapshot(original);
    rebuildPayload(session);
  }
}

export interface SaveOutcomeDetail {
  readonly result: SaveResult;
  readonly summary: SaveSummary;
}

/** 磁盘变了（保存 / 调和 / 重载之后）：重新算诊断与载荷。**唯一**重建载荷的地方。 */
export async function refreshSession(session: WorkbookSession): Promise<WorkbookSnapshot> {
  // 先取消待执行的防抖：旧内存诊断不能再盖在新磁盘诊断上。
  session.live.cancel();
  const storage = createFileSystemStorage();
  const check = await checkWorkbook(storage, session.dir);
  // `checkWorkbook` 每次都会重读 schema.toml；这里跟着重读一次，让"脏"时的内存诊断
  // 与刚显示的磁盘诊断用同一份 schema（仍然不在每次改格时读盘）。
  session.schemaSource = await storage.readText(joinPath(session.dir, SCHEMA_FILE));
  session.diskCheck = check;
  session.liveCheck = rebuildLiveCheck(session);
  session.liveBase = session.document.snapshot();
  session.payload = payloadOf(
    session.document,
    session.dir,
    check,
    currentLiveIssues(session),
    session.history.counts(),
    session.draftNotice,
    session.externalChange,
  );
  return session.payload;
}

/**
 * 保存，然后按"盘变了"重算载荷（重新 `checkWorkbook`：诊断读的是磁盘）。
 *
 * `force: true` 走 `resolveKeepMine()`：同一条保存路径，只跳过冲突闸门（"保留本地"那个出口）。
 * 不做结论翻译（那是主进程给渲染层写人话的事），只把结构化结果交出去。
 *
 * **保存闸门不变**：`document.save()` 仍然对拟写出的字节跑磁盘检查；这里只是保存前后
 * 停掉/重建"未保存内容"的诊断。
 */
export async function saveSession(
  session: WorkbookSession,
  options: { readonly force?: boolean } = {},
): Promise<SaveOutcomeDetail> {
  session.live.cancel();
  const result =
    options.force === true
      ? await session.document.resolveKeepMine()
      : await session.document.save();
  // 历史不因普通保存清空：保存只把 baseline 推到刚写下的字节，旧快照仍能套回去。
  // 只有"保存时吸收了语义外部改动"或"保留本地跳过冲突闸门"才让旧快照不再安全 → 清空。
  if (result.ok) {
    // 盘上字节已经与我们刚写下的一致：之前的"磁盘变了"标记到此为止。
    session.externalChange = false;
    if (result.absorbedExternal.length > 0 || options.force === true) {
      session.history.clear();
    }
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
  session.live.cancel();
  const merged = await session.document.resolveMerge(choices);
  session.history.clear();
  session.externalChange = false;
  await refreshSession(session);
  return merged;
}

/** 丢弃本地、整份重读磁盘。布局坏到读不出来时抛（同 `resolveReload()`）。 */
export async function reloadSession(session: WorkbookSession): Promise<{ revision: number }> {
  session.live.cancel();
  const result = await session.document.resolveReload();
  session.history.clear();
  session.externalChange = false;
  await refreshSession(session);
  return result;
}
