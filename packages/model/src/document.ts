/**
 * Document 引擎的对外形状（设计：`docs/design/document.md`）。
 *
 * 这里只有类型，没有实现：引擎在 `@sheetdown/workbook`。切片一、二覆盖单元格 / 样式 / formula /
 * meta 事务，以及 `data.tsv`（行级）/ `style.css`（规则级）/ `formula.tsv`（坐标级）/ `meta.toml`
 * （整文件）四种 SavePlan；切片三补上 sheet 的结构事务（新建 / 改名 / 删除）与 SavePlan 里的结构步骤。
 * 冲突调和还没做。
 *
 * 三条要点（与设计稿一一对应）：
 * 1. `baseline` 是**字节**，不是语义；dirty 由"快照 vs baseline 解析结果"比较得出。
 * 2. 保存是**在最新磁盘字节上做区间替换**（splice），未触碰的字节逐字节保留。
 * 3. 行内容与行终符分开：patch 只写行内容，`\r\n` / 末尾无换行原样继承。
 * 4. 冲突单位 = 会被整块重写的区间：`data.tsv` 是行、`style.css` 是规则、`formula.tsv` 是坐标、
 *    `meta.toml` 是整份文件。
 */

import type { Cell, SheetData } from './cell.js';
import type { CheckIssue } from './check.js';
import type { FormulaCell } from './formula.js';
import type { MetaTable, SheetMeta } from './meta.js';
import type { Decl, SheetExtent, StyleKey, StyleRule } from './style.js';

/**
 * 单元格事务的一个 op。`row` / `col` 从 0 起算（与 `SheetData` 一致）。
 *
 * `cells.clear` 与 `cells.set` 写出的 `data.tsv` 字节可以完全一样，区别只在 `formula.tsv`：
 * 必须由 op 显式表达"这是清空"，不能靠"值是不是空"去猜。
 */
export type DocumentOp =
  | CellsSetOp
  | CellsClearOp
  | StyleSetOp
  | StyleClearOp
  | MetaSetOp
  | FormulaSetOp
  | SheetCreateOp
  | SheetRenameOp
  | SheetDeleteOp;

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

/**
 * 给一个选择器设属性。
 *
 * - `decls` 里的 `null` 值是**取消值**（`bold: false` / `size: auto` / `bg: none`），不是"删掉这条 decl"：
 *   取消必须能在文本里表达，否则下层或更早的规则会把属性又加回来。
 * - 选择器**必须**用 `selectorForCells(range)`（`@sheetdown/workbook`）产出，不要自己拼字串：
 *   同一个格子被写成 `B2` / `B2:B2` / 误写成 `B:B`，最后那种不是笔误，是"一次单元格级操作
 *   造成一列级后果"（设计 §8.1 决定 1）。
 * - 选择器字符串与现有规则完全相同 → 就地改那条规则的 decl（保持原 decl 顺序，改值或追加）；
 *   没有 → 文末追加一条。
 */
export interface StyleSetOp {
  readonly op: 'style.set';
  readonly sheet: string;
  readonly selector: string;
  readonly decls: readonly Decl[];
}

/**
 * 把某些属性从规则的 decl 列表里**摘掉**（与 `style.set` 写取消值是两件事）。
 *
 * 摘完这条规则就空了 → 整条规则删掉，不留 `A1 {  }`。留一个空规则比删掉更坏：
 * 它会永远占着一行、和"没设过"看起来一样，但 `sd check` 拿它没任何意见。
 */
export interface StyleClearOp {
  readonly op: 'style.clear';
  readonly sheet: string;
  readonly selector: string;
  readonly keys: readonly StyleKey[];
}

/**
 * 改 `meta.toml` 的已知键：`null` = 删掉这个键（回到缺省），`undefined` = 不动。
 *
 * `version` 不开放修改（格式版本不是内容）。未知键由 Document 原样带回。
 */
export interface MetaSetOp {
  readonly op: 'meta.set';
  readonly sheet: string;
  readonly name?: string | null;
  readonly order?: number | null;
  readonly freezeRows?: number | null;
  readonly freezeCols?: number | null;
}

/** `source` 为 `null` = 删掉该坐标的公式条目（不是空字符串）。 */
export interface FormulaSetOp {
  readonly op: 'formula.set';
  readonly sheet: string;
  /** A1 记法，大写列字母 + 1 起始行号 */
  readonly coord: string;
  readonly source: string | null;
}

export interface SheetMetaInput {
  readonly name?: string | null;
  readonly order?: number | null;
  readonly freezeRows?: number | null;
  readonly freezeCols?: number | null;
}

/**
 * 新建一个 sheet：`sheet` 就是**目录名**（= sheet 身份，spec 01 §3）。
 *
 * `data.tsv` 写成**空文件**（= 0 行，spec 02 §3）：不凭空造一行，也不凭空写 `version = 2`。
 * 名字不合法 / 目录名已被占用（快照或磁盘上）→ 整笔拒绝，一个字节不写。
 */
export interface SheetCreateOp {
  readonly op: 'sheet.create';
  /** 新 sheet 的目录名 */
  readonly sheet: string;
  /** 可选：同时写 `meta.toml` 的已知键（判据与 `meta.set` 相同） */
  readonly meta?: SheetMetaInput;
}

/**
 * 改**目录名**（不是只改显示名）：`sheet` = 旧目录名，`to` = 新目录名。
 *
 * 该 sheet 有 `meta.toml` 的 `name` 时一并改成新名——不留"目录叫 A、显示叫 B"的双真相。
 * 跨表公式引用**不自动改**（spec 05 的改名护栏）：旧名仍被公式提到的数量在
 * `ApplyResult.warnings` 里报出，由上层提示用户。
 */
export interface SheetRenameOp {
  readonly op: 'sheet.rename';
  readonly sheet: string;
  readonly to: string;
}

/**
 * 删除一个 sheet：**不 rm**，整目录移到 `<workbook>/.trash/<目录名>-<时间戳>/`（spec 01 §8）。
 *
 * 事务一提交它就从快照里消失；磁盘上的移动在保存时发生。移动失败 → 目录留在原地，
 * 该 sheet 仍是 dirty（`save/trash-failed`），可重试。
 */
export interface SheetDeleteOp {
  readonly op: 'sheet.delete';
  readonly sheet: string;
}

export interface Transaction {
  readonly ops: readonly DocumentOp[];
}

/** 一个 sheet 在内存里的值。`data` 已按全表最大列数补齐（与 `parseTsv` 一致）。 */
export interface SheetSnapshot {
  readonly dir: string;
  readonly data: SheetData;
  readonly extent: SheetExtent;
  /** `style.css` 的规则原文（`decl` 原样）；定位用的 `span` 在保存时从磁盘原文现取 */
  readonly rules: readonly StyleRule[];
  /** `meta.toml` 的规范化视图；文件不存在或读不出来为 `null` */
  readonly meta: SheetMeta | null;
  /** `meta.toml` 的整张表（含未知键）；文件不存在或 TOML 读不出来为 `null` */
  readonly metaRaw: MetaTable | null;
  readonly formulas: readonly FormulaCell[];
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

/** 冲突单位是**规则**：只算该选择器的最后一条规则（同选择器的前面几条原样不动）。 */
export interface StyleUnit {
  readonly kind: 'style';
  readonly sheet: string;
  readonly selector: string;
}

/** 冲突单位是**坐标**（`formula.tsv` 的一行）。 */
export interface FormulaUnit {
  readonly kind: 'formula';
  readonly sheet: string;
  readonly coord: string;
}

/** 冲突单位是**键**；`meta.toml` 整文件重写靠它把变化说成人话。 */
export interface MetaUnit {
  readonly kind: 'meta';
  readonly sheet: string;
  readonly key: string;
}

export type SheetUnit = {
  readonly kind: 'sheet';
  /** 目录名；存在 / 不存在都由快照与 baseline 的差集推出 */
  readonly dir: string;
};

export type DocumentUnit = CellUnit | StyleUnit | FormulaUnit | MetaUnit | SheetUnit;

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
  | { readonly ok: true; readonly revision: number; readonly warnings: readonly string[] }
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
 * - `splice`：在保存时重读的磁盘文本 `base` 上做区间替换（`data.tsv` / `style.css` / `formula.tsv` 走这条）；
 * - `whole`：整文件重写（`meta.toml` 的固定做法，也是"规则定位不出来"时的兜底）；
 * - `create`：文件在磁盘上不存在，新建；
 * - `delete`：删掉**受管文件本身**（只用于"公式条目删光"）。`base` 是计划时读到的磁盘文本，
 *   写前重读必须仍等于它；删除永远不作用于目录。
 */
export type FileWrite =
  | {
      readonly kind: 'splice';
      readonly file: string;
      readonly base: string;
      readonly splices: readonly Splice[];
    }
  | { readonly kind: 'whole'; readonly file: string; readonly text: string }
  | { readonly kind: 'create'; readonly file: string; readonly text: string }
  | { readonly kind: 'delete'; readonly file: string; readonly base: string };

/** 保存计划。`blocked` 为 true 时 `writes` 必定为空——一个字节都不写。 */
/**
 * 一个**结构动作**：目录的新建 / 改名 / 移进 `.trash/`。
 *
 * 路径都是 workbook 相对路径（`/` 分隔）。`from` / `to` 经过 workbook 边界检查：
 * 任何一段是 `..`、绝对路径或盘符的一律拒（`save/path-outside`）。
 */
export type StructureAction =
  | { readonly kind: 'createDir'; readonly sheet: string; readonly path: string }
  | {
      readonly kind: 'renameDir';
      readonly sheet: string;
      readonly from: string;
      readonly to: string;
    }
  | {
      readonly kind: 'trashDir';
      readonly sheet: string;
      readonly from: string;
      readonly to: string;
    };

/**
 * SavePlan 的一步：结构动作或一次文件写。
 *
 * 顺序**由 `buildSavePlan` 定死**，调用方照着顺序执行、不要自己拼：
 * `.trash/` 目录 → 删除（腾出名字）→ 新建（占名字）→ 改名 → 文件写。
 * 删除的 sheet 不会出现在文件写里；新建的 sheet 先建目录、再写 `data.tsv`；
 * 改名的 sheet 先改目录名、再按新路径写它需要保存的文件。
 */
export type SaveStep =
  | { readonly kind: 'structure'; readonly action: StructureAction }
  | { readonly kind: 'write'; readonly write: FileWrite };

/** 保存计划。`blocked` 为 true 时 `writes` 与 `steps` 必定为空——一个字节都不写。 */
export interface SavePlan {
  /** 算这份计划时的 revision（只用于报告） */
  readonly revision: number;
  /** 只含"文本会变 / 会新增 / 该删掉"的文件；`data.tsv` 没有 dirty 单元就不在里面 */
  readonly writes: readonly FileWrite[];
  /** 按固定顺序排好的执行步骤（结构动作在前，文件写在后） */
  readonly steps: readonly SaveStep[];
  readonly issues: readonly CheckIssue[];
  readonly blocked: boolean;
}

/** `save()` 的结果：必须说清哪些文件already写成功（多文件保存不原子）。 */
export interface SaveResult {
  readonly ok: boolean;
  readonly blocked: boolean;
  /** 已经写成功的文件（workbook 相对路径，按写盘顺序） */
  readonly written: readonly string[];
  /**
   * 已经成功执行的**全部步骤**（与 `written` 同构、但含结构动作），按执行顺序。
   *
   * 结构动作的写法：`mkdir items`、`rename items -> rows`、
   * `trash items -> .trash/items-20260101T120000Z`；文件写就是它的路径本身。
   */
  readonly applied: readonly string[];
  /** 写前重读发现磁盘不是计划时的 `base` */
  readonly conflict: { readonly file: string } | null;
  /**
   * 第一个失败的步骤。`file` 是步骤标签（结构动作与 `applied` 同构）。
   *
   * 结构动作失败带 `code: 'save/trash-failed'`（改名与移进 `.trash` 通常是同一个原因：
   * 目标位置被占、磁盘拒绝），文件写失败沿用原有的 `{ file, message }`。
   */
  readonly failed: {
    readonly file: string;
    readonly message: string;
    readonly code?: string;
  } | null;
  readonly issues: readonly CheckIssue[];
  /**
   * 保存时从磁盘"吸收"的外部改动：我们没碰、但磁盘上的值已经不是快照里那份的单位。
   *
   * 形如 `items:2` / `items:5-6`（行）、`items/style.css:3`（规则所在行号）、
   * `items/formula.tsv:B2`（坐标）、`items/meta.toml:name`（键）。它能出现，是因为 baseline
   * 前进后那些单位会被当成 clean，用户需要知道"这次存盘顺带变了什么"。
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
