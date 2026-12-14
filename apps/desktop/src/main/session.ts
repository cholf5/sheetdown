/**
 * 把磁盘上的一个 workbook 读成"渲染层能画的东西"，并把事务 / 保存翻译成快照。
 *
 * 三件事，都在主进程：`openDocument` 给唯一权威模型（快照 + dirty + 唯一的写路径），
 * `checkWorkbook` 给诊断（UI 只展示，不重新判断），`columnWidthsOf` 把样式算成数字。
 * 渲染层因此一个解析器都不认识。
 */
import { parseDecl, parseSelector } from '@sheetdown/codec';
import type {
  ApplyResult,
  CheckReport,
  Document,
  SaveResult,
  SheetSnapshot,
  StyleRule,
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

export interface WorkbookSession {
  readonly dir: string;
  readonly document: Document;
  /** 每次事务 / 保存 / 重载之后重建；主进程是唯一写它的人 */
  payload: WorkbookSnapshot;
}

/**
 * 一条规则里的 decl 按 `;` 切开，逐段交给 codec 的 `parseDecl`（spec 03 §4：按 `;` 切、
 * 每段去首尾空白、空段跳过）。切分这一步是规范原文的一行，解析本身没有第二份实现。
 */
function declsOf(rule: StyleRule): readonly ReturnType<typeof parseDecl>[] {
  return rule.decl
    .split(';')
    .map((segment) => parseDecl(segment))
    .filter((parsed) => parsed.decl !== null);
}

/**
 * 列宽（像素）→ 每列一个 `number | null`，`null` = 用默认列宽。
 *
 * 样式这轮不渲染，**只有列宽**要落到网格上，因为列宽决定"看不看得见表头"。规则的应用顺序
 * 与 spec 03 §5 一致：后写覆盖先写，所以按文件顺序扫一遍、后来的直接盖掉。`width: auto`
 * 是取消值，盖成 `null`。
 */
export function columnWidthsOf(
  rules: readonly StyleRule[],
  columnCount: number,
): (number | null)[] {
  const widths = Array.from({ length: columnCount }, () => null as number | null);
  for (const rule of rules) {
    const parsed = parseSelector(rule.selector);
    const selector = parsed.selector;
    if (selector === null || selector.kind !== 'col') continue;

    let width: number | null | undefined;
    for (const parsedDecl of declsOf(rule)) {
      const decl = parsedDecl.decl;
      if (decl === null || decl.key !== 'width') continue;
      width = decl.value;
    }
    if (width === undefined) continue;

    for (let column = selector.from; column <= selector.to; column += 1) {
      const index = column - 1;
      if (index < 0 || index >= widths.length) continue;
      widths[index] = width;
    }
  }
  return widths;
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
function payloadOf(document: Document, dir: string, check: CheckReport): WorkbookSnapshot {
  const snapshot = document.snapshot();
  const sheets = sortedSheets(snapshot);

  const columnWidths: Record<string, readonly (number | null)[]> = {};
  for (const sheet of sheets) {
    columnWidths[sheet.dir] = columnWidthsOf(sheet.rules, sheet.extent.cols);
  }

  return {
    dir,
    title: baseName(dir),
    revision: snapshot.revision,
    sheets,
    columnWidths,
    check,
    dirty: [...document.dirtyUnits()],
  };
}

export async function loadSession(dir: string): Promise<WorkbookSession> {
  const storage = createFileSystemStorage();
  // `openDocument` 对"这不是 workbook"（v1 布局 / 缺 index.sd）抛 DocumentOpenError，
  // 由调用方翻成一句给用户看的话——渲染层不该看到栈。
  const document = await openDocument(storage, dir);
  const check = await checkWorkbook(storage, dir);
  // 让 `payloadOf` 拿到一份 document 来算，声明式地与事务后的刷新共用同一条路径。
  return { dir, document, payload: payloadOf(document, dir, check) };
}

/** 事务落进快照之后刷新载荷。拒了就一个字节都不动（返回 `ApplyResult` 让调用方决定说什么）。 */
export function applyTransaction(session: WorkbookSession, transaction: Transaction): ApplyResult {
  const result = session.document.apply(transaction);
  if (result.ok) {
    session.payload = payloadOf(session.document, session.dir, session.payload.check);
  }
  return result;
}

export interface SaveOutcomeDetail {
  readonly result: SaveResult;
  readonly summary: SaveSummary;
}

/**
 * 保存，然后按"盘变了"重算载荷（重新 `checkWorkbook`：诊断读的是磁盘）。
 *
 * 不做结论翻译（那是主进程给渲染层写人话的事），只把结构化结果交出去。
 */
export async function saveSession(session: WorkbookSession): Promise<SaveOutcomeDetail> {
  const storage = createFileSystemStorage();
  const result = await session.document.save();
  const check = await checkWorkbook(storage, session.dir);
  session.payload = payloadOf(session.document, session.dir, check);
  return {
    result,
    summary: {
      written: result.written,
      absorbed: result.absorbedExternal,
      issues: result.issues,
    },
  };
}
