/**
 * 网格投影：**快照 → 网格**，只做这一个方向。
 *
 * 三条约束（架构 §5.4）：
 * 1. 只吃快照类型，不认识 codec、不认识 `data.tsv` 的语法——这里没有一个字节的解析。
 * 2. 只有 `toGrid`；`fromGrid` 要等编辑回路，这轮没有。
 * 3. 单元格带**判别式**：`['number', '001']` 与 `['text', '123']` 是两种东西，哪怕显示出来
 *    一个是 `001`、一个是 `123`。类型必须跟着走过投影——否则下一轮的 `fromGrid` 只能靠
 *    "看起来像不像数字"去猜，那是第二条序列化路径（`data.tsv` 里 `1` 与 `"1"` 字节不同，
 *    猜错就静默改数据）。
 */
import {
  type Cell,
  cellValue,
  isNumberLiteral,
  type ResolvedCellStyle,
  type ResolvedSheetStyle,
  type SheetSnapshot,
} from '@sheetdown/model';
import { t } from '../../desktop/src/shared/i18n';

/** `[类型, 字面量文本]`。文本取 `value`，数字取原始字面量（`001` / `1.50` 逐字保留）。 */
export type GridCell = readonly [kind: Cell['kind'], text: string];

/**
 * 这一格交给引擎时用哪种值类型（`'number'` / `'text'`）。
 *
 * 模型的判别式是权威，但引擎的 `NUMBER` 会先把 `v` 读成 `Number(v)` 再显示：`0012` 会变 `12`、
 * `+5` 会变 `5`、`1.50` 会变 `1.5`、`.5` 会变 `0.5`、`1.` 会变 `1`。投影只许改类型、不许改字面量，
 * 所以只有"数字写法经引擎一转还是同一段文本"时才用 `NUMBER`；其余仍是 number 格（`data.tsv`
 * 语义与保存字节不变），只是引擎里按文本落，保住逐字显示。
 *
 * 引擎的默认水平对齐跟着这个类型走：`NUMBER` 右对齐，其余左对齐（`apps/ui/README.md`）。
 */
export function engineValueKind(kind: Cell['kind'], text: string): 'number' | 'text' {
  if (kind !== 'number' || !isNumberLiteral(text)) return 'text';
  return String(Number(text)) === text ? 'number' : 'text';
}

/** 冻结的前 N 行 / N 列；`0` 表示不冻结。 */
export interface GridFreeze {
  readonly rows: number;
  readonly columns: number;
}

export interface Grid {
  /** workbook 目录（绝对路径）。切标签时用它区分"同名同形状的另一本"，逼出整份重建。 */
  readonly workbook: string;
  /** sheet 目录名（身份） */
  readonly sheet: string;
  /** 显示名：`meta.name`，缺省是目录名 */
  readonly title: string;
  /** 值矩阵；空单元格是 `['text', '']`，行可以不等长 */
  readonly rows: readonly (readonly GridCell[])[];
  /** 数据行数（不含草稿区） */
  readonly rowCount: number;
  /** 数据列数（不含草稿区） */
  readonly columnCount: number;
  /**
   * 末尾多画出来的**空白行**数（不是数据；默认 0）。
   *
   * 它是给"不先加行、直接往边界外敲"留的落点。现在默认关着：凭空多一行会挤动引擎重算收尾的
   * 时序（见 `DEFAULT_DRAFT_ROWS` 的注释）。打开它时，值会以 extent 之外的 `cells.set`
   * 交给主进程，Document 再把行扩出来。
   */
  readonly draftRows: number;
  /**
   * 末尾多画出来的**空白列**数（不是数据；默认 0，"加列"命令会把它调大）。
   *
   * 列与行不一样：**空列在 `data.tsv` 里无法表达**（列数 = 全文件最大列数，行末空单元格写出时
   * 一律省略，spec 02 §3 / §8.1）。所以"加 N 列"只把可编辑范围往右拓到能录东西，本身不落盘；
   * 真的有一格写进了内容，那两列才随着那些字节出现在文件里。
   */
  readonly draftColumns: number;
  /** 每列宽度（像素）；`null` = 用默认列宽 */
  readonly columnWidths: readonly (number | null)[];
  /** 每行高度（像素）；`null` = 用默认行高 */
  readonly rowHeights: readonly (number | null)[];
  /** 列是否隐藏（来自隐藏列规则；不是把宽度设成 0） */
  readonly hiddenColumns: readonly boolean[];
  readonly hiddenRows: readonly boolean[];
  /**
   * 筛选（视图层）排除掉的行：`true` = 被当前筛选条件隐藏。
   *
   * 与上面的 `hiddenRows` 是**两件事**，不要合并：
   * - `hiddenRows` 来自 `style.css` 的真实隐藏规则，写盘、进 dirty、进撤销栈；
   * - 这里只是临时视图状态，由 `App` 用 `grid-filter.ts` 算出来再叠到网格上，永不写盘。
   *
   * `toGrid` 产出的网格里它恒为空数组；适配器只在算引擎可见性时把它与 `hiddenRows`
   * 取并集（`isRowHidden`），所以清除筛选只会放回被筛掉的行，手动隐藏的行原样保持。
   */
  readonly filterHiddenRows: readonly boolean[];
  /** 稀疏的单元格最终属性（key `row:col`，0 起算；含显式取消 `null`） */
  readonly cellStyles: Readonly<Record<string, ResolvedCellStyle>>;
  /**
   * 公式源原文（key `row:col`，0 起算；没有公式的格子不在表里）。
   *
   * 只用于**显示**（公式栏）与**注入引擎**（`formula.tsv` 是源、`data.tsv` 是值，spec 05 §1）。
   * 它不参与脏判定：脏是值的比较，公式条目自己的脏由主进程的 `dirtyUnits()` 报。
   */
  readonly formulas: Readonly<Record<string, string>>;
  readonly freeze: GridFreeze;
}

/** `toGrid` 需要的最小输入：快照 + 主进程算好的层叠样式。`WorkbookSnapshot` 天然满足它。 */
export interface GridSource {
  /** workbook 目录（绝对路径）；只有切标签判定需要它，单测可以不给。 */
  readonly dir?: string;
  readonly sheets: readonly SheetSnapshot[];
  readonly styles: Readonly<Record<string, ResolvedSheetStyle>>;
}

/** 侧栏 / 标题用的显示名。 */
export function sheetTitle(sheet: SheetSnapshot): string {
  return sheet.meta?.name ?? sheet.dir;
}

/** `formula.tsv` 的坐标是 1 起算，网格的 key 是 0 起算：换算只在这一处做。 */
export function formulasOf(sheet: SheetSnapshot): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const formula of sheet.formulas) {
    out[`${formula.coordinate.row - 1}:${formula.coordinate.col - 1}`] = formula.source;
  }
  return out;
}

/** `toGrid` 要的草稿区大小：末尾多画几格空白（不是数据）。 */
export interface GridDraft {
  readonly rows?: number;
  readonly columns?: number;
}

/**
 * 默认草稿区：**零格**（不凭空多画行 / 列）。
 *
 * 一开始的设想是行、列各留一格，让"最后一行下面"直接能点。实测发现代价太大：
 * 引擎侧凭空多一行会挤动重算收尾的时序——`=A2*2` 那条 e2e 里，改完被引用的格之后
 * 公式格上的 `f` 有一小段时间读不回来（没人要求这条，也没人受得起它）。
 * 所以这一版：**加行 / 加列都是显式命令**，加完之后光标落在第一行新增行上，
 * 接下来那一笔输入就是"录下一行"。要做"常驻草稿行"得先把那段时序收敛干净（另开一单）。
 */
export const DEFAULT_DRAFT_ROWS = 0;
export const DEFAULT_DRAFT_COLUMNS = 0;

/**
 * 当前活动 sheet 的投影；当前快照里没有这张表时返回 `null`，不抛错。
 *
 * 切标签时 `tabsChanged`（恢复新标签的活动 sheet / 草稿宽度）与 `snapshotChanged`（新标签快照）
 * 是两条独立推送，React 可能在两者之间先渲染一帧：那一帧里 `activeSheet` 已经是新标签的、
 * `snapshot` 还是旧标签的。旧快照里不一定有这张表（例如从一个刚新建、还没有表的 workbook
 * 切回别的标签），渲染期调用 `toGrid` 会直接抛 `snapshotMissingSheet` 把整棵树卸掉。
 * 这里返回 `null` 让界面只是一帧没有网格，等新快照落地再投影；`applyTabSnapshot` 随后会把
 * 失效的 `activeSheet` 修正到新快照的真实表上。
 */
export function gridForActiveSheet(
  source: GridSource,
  sheet: string | null,
  draft: GridDraft = {},
): Grid | null {
  if (sheet === null) return null;
  if (!source.sheets.some((candidate) => candidate.dir === sheet)) return null;
  return toGrid(source, sheet, draft);
}

export function toGrid(source: GridSource, sheet: string, draft: GridDraft = {}): Grid {
  const found = source.sheets.find((candidate) => candidate.dir === sheet);
  if (found === undefined) {
    throw new Error(t('common.snapshotMissingSheet', { sheet }));
  }

  const rows = found.data.map((row) => row.map((cell): GridCell => [cell.kind, cellValue(cell)]));
  const widest = rows.reduce((max, row) => Math.max(max, row.length), 0);
  const columnCount = Math.max(found.extent.cols, widest);
  const rowCount = Math.max(found.extent.rows, rows.length);
  const resolved = source.styles[sheet];
  const declaredColumns = resolved?.columnStyles ?? [];
  const declaredRows = resolved?.rowStyles ?? [];
  const columnWidths = Array.from(
    { length: columnCount },
    (_, index) => declaredColumns[index]?.width ?? null,
  );
  const hiddenColumns = Array.from(
    { length: columnCount },
    (_, index) => declaredColumns[index]?.hidden === true,
  );
  const rowHeights = Array.from(
    { length: rowCount },
    (_, index) => declaredRows[index]?.height ?? null,
  );
  const hiddenRows = Array.from(
    { length: rowCount },
    (_, index) => declaredRows[index]?.hidden === true,
  );

  return {
    workbook: source.dir ?? '',
    sheet: found.dir,
    title: sheetTitle(found),
    rows,
    rowCount,
    columnCount,
    draftRows: Math.max(draft.rows ?? DEFAULT_DRAFT_ROWS, 0),
    draftColumns: Math.max(draft.columns ?? DEFAULT_DRAFT_COLUMNS, 0),
    columnWidths,
    rowHeights,
    hiddenColumns,
    hiddenRows,
    // 筛选是视图状态，不属于快照投影：由 App 用 `withFilterHidden` 叠一份再交给引擎。
    filterHiddenRows: [],
    cellStyles: resolved?.cells ?? {},
    formulas: formulasOf(found),
    freeze: {
      rows: found.meta?.freezeRows ?? 0,
      columns: found.meta?.freezeCols ?? 0,
    },
  };
}
