/**
 * Document 引擎的对外形状（设计：`docs/design/document.md`）。
 *
 * 这里只有类型，没有实现：引擎在 `@sheetdown/workbook`。本切片（v0.1）只做单元格事务
 * （`cells.set` / `cells.clear`）、`data.tsv` 的行级 patch 保存，其余受管文件原样不写。
 *
 * 三条要点（与设计稿一一对应）：
 * 1. `baseline` 是**字节**，不是语义；dirty 由"快照 vs baseline 解析结果"比较得出。
 * 2. 保存是**在最新磁盘字节上做区间替换**（splice），未触碰的字节逐字节保留。
 * 3. 行内容与行终符分开：patch 只写行内容，`\r\n` / 末尾无换行原样继承。
 */

import type { Cell, SheetData } from './cell.js';
import type { CheckIssue } from './check.js';
import type { SheetExtent } from './style.js';

/**
 * 单元格事务的一个 op。`row` / `col` 从 0 起算（与 `SheetData` 一致）。
 *
 * `cells.clear` 与 `cells.set` 写出的 `data.tsv` 字节可以完全一样，区别只在 `formula.tsv`：
 * 必须由 op 显式表达"这是清空"，不能靠"值是不是空"去猜。
 */
export type DocumentOp = CellsSetOp | CellsClearOp;

export interface CellsSetOp {
  readonly op: 'cells.set';
  readonly sheet: string;
  readonly row: number;
  readonly col: number;
  /** 矩形块：`rows[r][c]` 落到 `(row + r, col + c)`；行可以不等长。 */
  readonly rows: readonly (readonly Cell[])[];
}

export interface CellsClearOp {
  readonly op: 'cells.clear';
  readonly sheet: string;
  readonly row: number;
  readonly col: number;
  /** 清零的行数，缺省 1 */
  readonly rows?: number;
  /** 清零的列数，缺省 1 */
  readonly cols?: number;
}

export interface Transaction {
  readonly ops: readonly DocumentOp[];
}

/** 一个 sheet 在内存里的值。`data` 已按全表最大列数补齐（与 `parseTsv` 一致）。 */
export interface SheetSnapshot {
  readonly dir: string;
  readonly data: SheetData;
  readonly extent: SheetExtent;
}

/** 不可变快照：`apply` / `revert` 各产出新的一份；UI 只读它。 */
export interface DocumentSnapshot {
  readonly revision: number;
  /** key = sheet 目录名 */
  readonly sheets: ReadonlyMap<string, SheetSnapshot>;
}

/** dirty 单元。dirty 是**推导出来的集合**，不是布尔标志，也不是操作日志。 */
export interface CellUnit {
  readonly kind: 'cell';
  readonly sheet: string;
  readonly row: number;
  readonly col: number;
}

export type DocumentUnit = CellUnit;

/**
 * `apply` 拒绝一笔事务时给出的问题项。
 *
 * 不带 `sd check` 的诊断码：事务校验是应用层的事，`codes.md` 的应用层码表还没给这一组定名，
 * 这里用 `transaction/` 前缀区分（见实现回执）。
 */
export interface TransactionProblem {
  readonly code: string;
  readonly message: string;
  readonly sheet?: string;
  readonly row?: number;
  readonly col?: number;
}

/** `apply` 是原子的：全部 op 通过才改快照；任何一条不过就整笔拒绝。 */
export type ApplyResult =
  | { readonly ok: true; readonly revision: number }
  | { readonly ok: false; readonly problems: readonly TransactionProblem[] };

/**
 * 一段区间替换。`start` / `end` 是 `base` 的 UTF-16 偏移；`start === end` 表示插入。
 * 多个 splice 两两不重叠，应用顺序从后往前。
 */
export interface Splice {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

/**
 * 一个文件的写盘意图。
 *
 * - `splice`：在保存时重读的磁盘文本 `base` 上做区间替换（`data.tsv` 走这条）；
 * - `whole`：整文件重写（兜底：磁盘字节不是严格 UTF-8，patch 不安全）；
 * - `create`：文件在磁盘上不存在，新建。
 */
export type FileWrite =
  | {
      readonly kind: 'splice';
      readonly file: string;
      readonly base: string;
      readonly splices: readonly Splice[];
    }
  | { readonly kind: 'whole'; readonly file: string; readonly text: string }
  | { readonly kind: 'create'; readonly file: string; readonly text: string };

/** 保存计划。`blocked` 为 true 时 `writes` 必定为空——一个字节都不写。 */
export interface SavePlan {
  /** 算这份计划时的 revision（只用于报告） */
  readonly revision: number;
  /** 只含"文本会变 / 会新增"的文件；本切片只有 `data.tsv` */
  readonly writes: readonly FileWrite[];
  readonly issues: readonly CheckIssue[];
  readonly blocked: boolean;
}

/** `save()` 的结果：必须说清哪些文件already写成功（多文件保存不原子）。 */
export interface SaveResult {
  readonly ok: boolean;
  readonly blocked: boolean;
  /** 已经写成功的文件（workbook 相对路径，按写盘顺序） */
  readonly written: readonly string[];
  /** 写前重读发现磁盘不是计划时的 `base` */
  readonly conflict: { readonly file: string } | null;
  readonly failed: { readonly file: string; readonly message: string } | null;
  readonly issues: readonly CheckIssue[];
  /**
   * 保存时从磁盘"吸收"的外部改动：我们没碰、但磁盘上的值已经不是快照里那份的行。
   *
   * 形如 `[`items:2`, `items:5-6`]`，`sheet 目录名:1 起算的行号[区间]`。它能出现，是因为
   * baseline 前进后这些行会被当成 clean，用户需要知道"这次存盘顺带变了哪几行"。
   *
   * 这是冲突检测落地前的临时口径（设计 §1.1）：将来会变成 reconcile + 可选审阅。
   */
  readonly absorbedExternal: readonly string[];
}

/**
 * 一个 workbook 目录在内存里的唯一权威模型，以及它的唯一写者。
 *
 * 单实例：同时开两个 workbook 就是两个 Document。
 */
export interface Document {
  readonly dir: string;
  /** 快照版本号；`apply` / `revert` 各 +1，保存不 +1（保存只改变 baseline） */
  readonly revision: number;
  /** `dirtyUnits().length === 0` 的便捷读法 */
  readonly dirty: boolean;
  snapshot(): DocumentSnapshot;
  /** 稳定序列化的 dirty 单元，如 `cell:items:2:1` */
  dirtyUnits(): readonly string[];
  apply(transaction: Transaction): ApplyResult;
  /** 丢掉内存里的改动，回到 baseline（重新解析 baseline 字节），revision +1 */
  revert(): void;
  buildSavePlan(): Promise<SavePlan>;
  save(): Promise<SaveResult>;
}
