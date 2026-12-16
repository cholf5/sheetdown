/**
 * Document 引擎的对外形状（设计：`docs/design/document.md`）。
 *
 * 这里只有类型，没有实现：引擎在 `@sheetdown/workbook`。切片一、二覆盖单元格 / 样式 / formula /
 * meta 事务，以及 `data.tsv`（行级）/ `style.css`（规则级）/ `formula.tsv`（坐标级）/ `meta.toml`
 * （整文件）四种 SavePlan；切片三补上 sheet 的结构事务（新建 / 改名 / 删除）与 SavePlan 里的结构步骤；
 * 切片四补上外部改动检测（`ExternalChange`）、`Conflict` 状态与三种解决方式（重载 / 覆盖 / 按单元调和）。
 *
 * 三条要点（与设计稿一一对应）：
 * 1. `baseline` 是**字节**，不是语义；dirty 由"快照 vs baseline 解析结果"比较得出。
 * 2. 保存是**在最新磁盘字节上做区间替换**（splice），未触碰的字节逐字节保留。
 * 3. 行内容与行终符分开：patch 只写行内容，`\r\n` / 末尾无换行原样继承。
 * 4. 冲突单位 = 会被整块重写的区间：`data.tsv` 是**行**（不是单元格）、`style.css` 是规则、
 *    `formula.tsv` 是坐标、`meta.toml` 是**键**（文件整份重写，但语义单位是键）、目录是**目录名**。
 */

import type { Cell, SheetData } from './cell.js';
import type { CheckIssue } from './check.js';
import type { ExternalDiffModel } from './external-diff.js';
import type { FormulaCell } from './formula.js';
import type { MetaTable, MetaValue, SheetMeta } from './meta.js';
import type { ReviewModel } from './review.js';
import type { SortBasis, SortDirection } from './sort.js';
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
  | RowsAppendOp
  | RowsInsertOp
  | RowsDeleteOp
  | RowsSortOp
  | ColsInsertOp
  | ColsDeleteOp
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
 * 在末尾追加 `count` 个**空行**（记录新数据的第一格落点）。
 *
 * 不搬动任何已有坐标，所以不触发重映射；中间 / 任意位置的插入与删除见 `RowsInsertOp` /
 * `RowsDeleteOp`。空行是**能被文件表达**的（spec 02 §3：一条物理行 = 一行数据，
 * `a\n\n\n` 是 3 行），所以这是一笔真正的数据改动、会进 dirty、会落盘——空列则相反。
 */
export interface RowsAppendOp {
  readonly op: 'rows.append';
  readonly sheet: string;
  /** 追加的空行数，≥ 1 */
  readonly count: number;
}

/**
 * 在任意位置插入 `count` 个空行（`at` 从 0 起算，新行落在 `[at, at + count)`）。
 *
 * 会同时重映射：样式选择器的行维度、所有公式的 A1 引用与公式坐标、`meta.freeze_rows`。
 * 新行是空行，宽度等于当前全表最大列数。
 */
export interface RowsInsertOp {
  readonly op: 'rows.insert';
  readonly sheet: string;
  /** 插入点（0 起算）：新行插在旧的第 `at` 行之前；`at === extent.rows` 等价于末尾追加 */
  readonly at: number;
  /** 插入行数，≥ 1 */
  readonly count: number;
}

/**
 * 删除 `[at, at + count)` 这些行，后面的行上移。
 *
 * 若任一仍存在的公式引用了被删的行，整笔事务拒绝（不写一个字节、不留 `#REF!`）。
 * 样式选择器按行区间收缩 / 丢弃，完全落在被删行里的公式条目随之删除，
 * `meta.freeze_rows` 减去与被删行的重叠并夹到合法范围。
 */
export interface RowsDeleteOp {
  readonly op: 'rows.delete';
  readonly sheet: string;
  /** 删除起点（0 起算） */
  readonly at: number;
  /** 删除行数，≥ 1 */
  readonly count: number;
}

/**
 * 按列排序一个数据行区间。
 *
 * 口径（设计见 `docs/design/sort.md`）：
 * - **第 0 行（表头）永远不动**：`at` 必须 ≥ 1，排序范围只含数据行；
 * - **整行随数据走**：值、该行的公式条目、行维度的样式（行高 / 隐藏 / 单元格规则）一起重排；
 * - **引用不重写**（与 Excel 一致）：公式源一个字节不动，排序后仍指向原行号；调用方必须在
 *   执行前把"被引用"的事实告诉用户；
 * - 比较规则由 `@sheetdown/model` 的 `sortRowRange` 定义（数字 / 字符串 / 空白最后 / 稳定）。
 *
 * `basis` 与 `sequence` 是**比较依据与最终顺序**：`sequence` 是绝对行号（0 起算）的一个排列，
 * 必须恰好覆盖 `[at, at + count)`；Document 会用快照里的值重算一遍并逐项核对，对不上就整笔拒绝
 * （防止渲染层与引擎对同一批数据算出两种顺序）。
 */
export interface RowsSortOp {
  readonly op: 'rows.sort';
  readonly sheet: string;
  /** 排序范围起点（0 起算，必须 ≥ 1：第 0 行是表头） */
  readonly at: number;
  /** 参与排序的数据行数，≥ 2 */
  readonly count: number;
  /** 比较依据列（0 起算） */
  readonly col: number;
  readonly direction: SortDirection;
  /** 这次排序实际用到的比较依据 */
  readonly basis: SortBasis;
  /** 最终顺序：原绝对行号（0 起算）的排列 */
  readonly sequence: readonly number[];
}

/**
 * 在任意位置插入 `count` 个空列（`at` 从 0 起算，新列落在 `[at, at + count)`）。
 *
 * **只能插在已有列之前或中间（`at < 当前最大列数`）**：中间的空列用连续制表符表达；
 * 插在表尾（`at >= 当前最大列数`）等于尾随空列，`data.tsv` 无法表达，整笔拒绝并提示用「末尾加列」。
 * 会同时重映射样式选择器的列维度、公式的列坐标与 A1 列引用、`meta.freeze_cols`。
 */
export interface ColsInsertOp {
  readonly op: 'cols.insert';
  readonly sheet: string;
  /** 插入点（0 起算）：新列插在旧的第 `at` 列之前；必须 < 当前最大列数 */
  readonly at: number;
  /** 插入列数，≥ 1 */
  readonly count: number;
}

/**
 * 删除 `[at, at + count)` 这些列，后面的列左移（每行宽度自然收缩，尾随空单元格仍省略）。
 *
 * 若任一仍存在的公式引用了被删的列，整笔事务拒绝（不写一个字节、不留 `#REF!`）。
 * 样式选择器按列区间收缩 / 丢弃，完全落在被删列里的公式条目随之删除，
 * `meta.freeze_cols` 减去与被删列的重叠并夹到合法范围。
 */
export interface ColsDeleteOp {
  readonly op: 'cols.delete';
  readonly sheet: string;
  /** 删除起点（0 起算） */
  readonly at: number;
  /** 删除列数，≥ 1 */
  readonly count: number;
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
  /**
   * 这张表现在占着磁盘上的哪个目录；`null` = 就是 `dir` 自己。
   *
   * 只在 `sheet.rename` 之后、目录真的改名前有意义（`dir` 变了、磁盘上还叫旧名字）。
   * 它不是一个可以各处随手维护的旁路状态：**只有一处写**（事务执行器），保存 / 重载 /
   * 调和各自在“磁盘真的变了”的那一刻把它归零，并且有一道运行期不变量守着。
   *
   * 为什么把它放进快照而不是旁边一张隐射表：改了名字这件事必须**不可变地跟着值走**，
   * 否则“快照里叫 B、磁盘上叫 A”这种对应关系会散落在四个地方，漏一处就把一次改名走成
   * "新建 + 原目录进 `.trash`"（表看起来被复制了一份，数据不丢但界面错）。
   */
  readonly diskDir: string | null;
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

/**
 * 行本身的存在 / 不存在也是一个 dirty 单元。
 *
 * 末尾的空行在 `data.tsv` 里就是它的行终符，所以"加了一行空行"是**真的换了字节**；
 * 但它的每一格都是空的，没有任何 `cell:` 单元可报。不单列这个单元，加行之后 dirty 会是 0，
 * 保存按钮就会灰着——一个点了没反应的按钮。
 */
export type DocumentUnit = CellUnit | RowUnit | StyleUnit | FormulaUnit | MetaUnit | SheetUnit;

/* ------------------------------------------------------------------ 外部改动 */

/**
 * 冲突单位是**整行**：`data.tsv` 的写回就是整行替换，所以两个人改同一行的不同列也算冲突。
 *
 * 注意它和 `CellUnit` 不同：dirty 的粒度是单元格，冲突与吸收的粒度是行。
 */
export interface RowUnit {
  readonly kind: 'row';
  readonly sheet: string;
  /** 0 起算 */
  readonly row: number;
}

/**
 * 目录单位：**身份就是目录名**（spec 01 §3）。
 *
 * 不看 inode、不看时间戳：这份格式活在 git 里（改名记成 delete + add）、跨平台没有可靠 inode、
 * 而 inode 也解不了"两张表同名互换"。结构冲突的判据只有一个——基线里那些目录现在还在不在、
 * 名字对不对。
 */
export interface DirUnit {
  readonly kind: 'dir';
  readonly dir: string;
}

export type ExternalUnit = RowUnit | StyleUnit | FormulaUnit | MetaUnit | DirUnit;

/**
 * 冲突码（应用层，见 `spec/codes.md`；`sd check` 不会输出它们）。
 *
 * - `save/conflict`：同一单元双方都改且结果不等；
 * - `save/dir-missing`：我方要删 / 改名走的目录，磁盘上已经不在了；
 * - `save/dir-taken`：我方要新建 / 改名到的目录名，磁盘上被占；
 * - `save/external-deleted`：对方删了这张表，而我方还有未保存的改动；
 * - `save/external-edited`：我方才删 / 改名走这张表，对方却在里面改了东西。
 */
export type ConflictCode =
  | 'save/conflict'
  | 'save/dir-missing'
  | 'save/dir-taken'
  | 'save/external-deleted'
  | 'save/external-edited';

/**
 * 一个外部改动 / 冲突，带**单元级**粒度与 base / ours / theirs 三元。
 *
 * 顶层 `kind` 与 `unit.kind` 恒等，写两遍是故意的：TypeScript 只按**顶层**判别式收窄联合类型，
 * 靠 `change.unit.kind` 判断的话 `change.base` 永远是五个值的并集，调用方每次都得断言。
 *
 * 值的形状随 `kind` 定：行是裁掉行末空单元格的整行，样式是那条规则的 decl 原文，
 * 公式是 `source`（没有条目为 `null`），meta 是键值（键不存在为 `undefined`），目录是"存在与否"。
 * 比较一律是**语义**的：只是字节变了（`sd fmt`）不会产生任何一项。
 */
interface ChangeBase {
  /** `untouched` = 我方没碰、只有磁盘变了；`conflicting` = 双方都碰了且结果不等 */
  readonly category: 'untouched' | 'conflicting';
  /** `conflicting` 时是冲突码；`untouched` 时是 `null` */
  readonly code: ConflictCode | null;
}

export interface RowChange extends ChangeBase {
  readonly kind: 'row';
  readonly unit: RowUnit;
  /**
   * 行末空单元格已裁掉；`undefined` = **这一边没有这一行**。
   *
   * "没有这一行"与"有一个全空的行"不是一回事：前者在文件里没有字节，后者有一个行终符。
   * 所以末尾加 / 删空行是语义改动，必须能被判出来（否则外部删掉末行会静默写坏）。
   */
  readonly base: readonly Cell[] | undefined;
  readonly ours: readonly Cell[] | undefined;
  readonly theirs: readonly Cell[] | undefined;
}

export interface RuleChange extends ChangeBase {
  readonly kind: 'style';
  readonly unit: StyleUnit;
  /** 那条规则最后一条的 decl 原文（没有这条规则是 `''`） */
  readonly base: string;
  readonly ours: string;
  readonly theirs: string;
}

export interface FormulaChange extends ChangeBase {
  readonly kind: 'formula';
  readonly unit: FormulaUnit;
  /** 公式原文；没有这个坐标的条目是 `null` */
  readonly base: string | null;
  readonly ours: string | null;
  readonly theirs: string | null;
}

export interface MetaChange extends ChangeBase {
  readonly kind: 'meta';
  readonly unit: MetaUnit;
  /** 键值；键不存在是 `undefined` */
  readonly base: MetaValue | undefined;
  readonly ours: MetaValue | undefined;
  readonly theirs: MetaValue | undefined;
}

export interface DirChange extends ChangeBase {
  readonly kind: 'dir';
  readonly unit: DirUnit;
  /** 目录存在与否（身份就是目录名，没有 inode） */
  readonly base: boolean;
  readonly ours: boolean;
  readonly theirs: boolean;
}

export type ExternalChange = RowChange | RuleChange | FormulaChange | MetaChange | DirChange;

/** `checkExternal()` 的返回值。 */
export interface ExternalReport {
  /** 语义不等的单元（含冲突），按 `unitKey()` 稳定排序 */
  readonly changes: readonly ExternalChange[];
  /** `changes` 里的冲突子集（`category === 'conflicting'`） */
  readonly conflicts: readonly ExternalChange[];
  /**
   * 字节变了、语义没变的文件（外部跑过 `sd fmt`、换过行尾、被 `git checkout` 过）。
   *
   * 它们**不是冲突，也不是吸收**：保存会以重读的字节为新底稿重算 patch，谁的数据都不会丢。
   */
  readonly byteChanged: readonly string[];
}

/* ------------------------------------------------------------------ reconcile */

/** `reconcile()` 的三个输入：baseline / 快照 / 磁盘，全是"sheet 目录名 → 快照"。 */
export interface ReconcileInput {
  readonly base: ReadonlyMap<string, SheetSnapshot>;
  readonly ours: ReadonlyMap<string, SheetSnapshot>;
  readonly theirs: ReadonlyMap<string, SheetSnapshot>;
}

/** 一个单元取哪一边。 */
export type MergeSide = 'ours' | 'theirs';

/** key 是 `unitKey()`（`row:items:2` / `style:items:B2` / `meta:items:name` / `dir:items`）。 */
export type MergeChoices = ReadonlyMap<string, MergeSide> | Readonly<Record<string, MergeSide>>;

export interface ReconcileResult {
  /** 合成后的一份完整快照（sheet 目录名 → 快照）。纯函数，不碰盘 */
  readonly merged: ReadonlyMap<string, SheetSnapshot>;
  /** 这次需要裁决的冲突单元，每项带 base / ours / theirs；已按 choices 解决 */
  readonly conflicts: readonly ExternalChange[];
  /** 只对方改、按 theirs 吸收的单元 */
  readonly absorbed: readonly ExternalChange[];
}

/** `resolveMerge()` 的返回值：磁盘已成新 baseline，选了 `ours` 的单元变成 dirty 等 `save()`。 */
export interface MergeResult {
  readonly revision: number;
  readonly conflicts: readonly ExternalChange[];
  readonly absorbed: readonly ExternalChange[];
  /** 还需要 `save()` 写出去的脏单元 */
  readonly dirty: readonly string[];
}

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
  /**
   * 冲突：**一个字节都没写**（冲突在计划与写盘之前就挡下）。
   *
   * `file` 是第一个冲突文件（旧字段，兼容只关心"哪个文件"的调用方）；
   * `files` 是全部有冲突的文件；`conflicts` 是单元级完整清单，每项带 base / ours / theirs 三元。
   *
   * 只有一个例外：`files` 也可能是"写前重读发现文件刚被改过"的那一个（TOCTOU，最后一层兜底），
   * 那时 `conflicts` 为空——字节在比较的瞬间就变了，给不出单元级的三元。这种情况要用
   * `checkExternal()` 再探一次才能拿到清单。
   */
  readonly conflict: {
    readonly file: string;
    readonly files: readonly string[];
    readonly conflicts: readonly ExternalChange[];
  } | null;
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
  /**
   * 保存前审阅：内存快照 vs baseline 的改动模型（只读、不读盘、不写盘、不改任何状态）。
   * 粒度与上限见 `docs/design/review.md` 与 `ReviewModel`。
   */
  review(): ReviewModel;
  apply(transaction: Transaction): ApplyResult;
  /**
   * 用一份先前捕获的不可变快照替换当前内存快照（撤销 / 重做用）。
   *
   * **baseline 不动**，`revision + 1`；dirty 仍由"快照 vs baseline"比较推导。
   * `renames` 是目标快照里某张表在 baseline 里实际占着的目录名（撤销一次已保存的改名时
   * 把旧名字指回新目录，让 SavePlan 走目录改名而不是"删旧建新"）；不成立时会被忽略。
   */
  restoreSnapshot(snapshot: DocumentSnapshot, renames?: ReadonlyMap<string, string>): void;
  /** 丢掉内存里的改动，回到 baseline（重新解析 baseline 字节），revision +1 */
  revert(): void;
  buildSavePlan(): Promise<SavePlan>;
  /**
   * 保存。**冲突时一个字节都不写**：先做 `checkExternal()`，有 `conflicting` 就返回完整清单。
   * 只对方改的单元沿用 `absorbedExternal`（`data.tsv` 的行、`style.css` 的规则、`formula.tsv`
   * 的坐标、`meta.toml` 的键，以及"整张表"＝目录名）。
   */
  save(): Promise<SaveResult>;
  /**
   * 状态机里的 `Conflict`（设计 §1.2）。`save()` 撞上冲突后为 `'conflict'`，
   * 三种解决方式之一成功之后回到 `'ready'`。它只是**报告**，不是闸门：读快照、`apply` 都照旧可用。
   */
  readonly phase: 'ready' | 'conflict';
  /**
   * 检测外部改动：重读磁盘，与 baseline（base）和快照（ours）逐单元比。
   *
   * **不改状态、不写盘**。只对方改的单元 → `untouched`；双方都改且结果不等 → `conflicting`；
   * 语义相等只是字节不同（外部跑过 `sd fmt`）→ 既不是冲突也不是吸收，只出现在 `byteChanged` 里。
   */
  checkExternal(): Promise<ExternalReport>;
  /**
   * 外部改动的行级 diff 模型（只读、不写盘、不改状态）。
   *
   * 复用 `checkExternal()` 同一份 `diffSnapshots` 结果，只在外面补上变更块上下
   * `EXTERNAL_DIFF_CONTEXT_LINES` 行上下文；左右两侧是当前快照（ours）与磁盘（theirs）。
   */
  externalDiff(): Promise<ExternalDiffModel>;
  /** 丢弃本地改动，整份重读磁盘 → `Ready(clean)`。唯一的"什么都不保留"的出口。 */
  resolveReload(): Promise<{ readonly revision: number }>;
  /** 本地覆盖磁盘：走正常保存路径（只覆盖我们脏的区间），但**跳过冲突闸门**。 */
  resolveKeepMine(): Promise<SaveResult>;
  /**
   * 按单元调和：`reconcile()` 的落地版。
   *
   * 磁盘成为新 baseline，快照取 merge 结果；选了 `ours` 的单元于是变成 dirty，等 `save()` 写出去。
   * **漏选任何一个结果不等的单元就抛 `ReconcileChoiceError`，且一个字节都不写**——
   * 静默取默认值正是这条要防的事。
   */
  resolveMerge(choices: MergeChoices): Promise<MergeResult>;
}
