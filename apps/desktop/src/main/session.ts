/**
 * 把磁盘上的一个 workbook 读成"渲染层能画的东西"。
 *
 * 两件事，都在主进程：`openDocument` 给快照（唯一权威模型），`checkWorkbook` 给诊断
 * （UI 只展示，不重新判断）。中间不做任何格式解析以外的推断。
 */
import { parseDecl, parseSelector } from '@sheetdown/codec';
import type { Document, SheetSnapshot, StyleRule } from '@sheetdown/model';
import {
  baseName,
  checkWorkbook,
  compareSheetRefs,
  createFileSystemStorage,
  openDocument,
} from '@sheetdown/workbook';
import type { WorkbookSnapshot } from '../shared/ipc.js';

export interface WorkbookSession {
  readonly dir: string;
  readonly document: Document;
  readonly payload: WorkbookSnapshot;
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

export async function loadSession(dir: string): Promise<WorkbookSession> {
  const storage = createFileSystemStorage();
  // `openDocument` 对"这不是 workbook"（v1 布局 / 缺 index.sd）抛 DocumentOpenError，
  // 由调用方翻成一句给用户看的话——渲染层不该看到栈。
  const document = await openDocument(storage, dir);
  const check = await checkWorkbook(storage, dir);
  const snapshot = document.snapshot();
  const sheets = sortedSheets(snapshot);

  const columnWidths: Record<string, readonly (number | null)[]> = {};
  for (const sheet of sheets) {
    const columns = sheet.extent.cols;
    columnWidths[sheet.dir] = columnWidthsOf(sheet.rules, columns);
  }

  return {
    dir,
    document,
    payload: {
      dir,
      title: baseName(dir),
      revision: snapshot.revision,
      sheets,
      columnWidths,
      check,
    },
  };
}
