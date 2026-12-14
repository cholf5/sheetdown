/**
 * 主进程 ⇄ 渲染层的最小 IPC 面。
 *
 * 这里只有**纯 JSON**能出现：没有类实例、没有 `Buffer`、没有 `Map`。渲染层不碰 fs，
 * 打开 / 重载 / 提交事务 / 保存都在主进程做完，渲染层只收一份快照与一句结论。
 *
 * `SheetSnapshot` 直接沿用 `@sheetdown/model` 的快照类型（那份类型本来就是纯值）：
 * 渲染层因此**只认识快照**，不认识 codec，也不需要任何格式知识。
 */
import type {
  CheckIssue,
  CheckReport,
  ResolvedSheetStyle,
  SheetSnapshot,
  Transaction,
  TransactionProblem,
} from '@sheetdown/model';

/** IPC 频道名。主进程与 preload 共用，避免字符串各写一份。 */
export const IPC = {
  /** 渲染层拉当前快照（挂载时用，绕开推送时序） */
  getSnapshot: 'sheetdown:get-snapshot',
  /** 渲染层请求打开（弹目录选择框），返回 OpenOutcome */
  open: 'sheetdown:open',
  /** 渲染层请求重新加载当前 workbook，返回 OpenOutcome */
  reload: 'sheetdown:reload',
  /** 渲染层交上来的一笔事务（一次用户动作），返回 ApplyOutcome */
  apply: 'sheetdown:apply',
  /** 渲染层请求保存当前 workbook，返回 SaveOutcome */
  save: 'sheetdown:save',
  /** 主进程推送快照（菜单 / 快捷键 / 打开完成之后） */
  snapshotChanged: 'sheetdown:snapshot-changed',
  /** 主进程推送一句人话（菜单触发的保存结果、被拦下的操作） */
  notice: 'sheetdown:notice',
} as const;

/** 主进程推给渲染层的一句话。`level` 只决定用哪种颜色，不改内容。 */
export interface Notice {
  readonly level: 'info' | 'error';
  readonly message: string;
}

/**
 * 一次打开的结果。
 *
 * `error` 带一句给人看的话（不抛异常穿过 IPC：抛出去的栈是主进程的，渲染层拿来没用）。
 */
export type OpenOutcome =
  | { readonly status: 'ok'; readonly snapshot: WorkbookSnapshot }
  /** `reason: 'dirty'` = 有未保存改动，用户在确认框里选了取消 */
  | { readonly status: 'canceled'; readonly reason?: 'dirty' }
  | { readonly status: 'error'; readonly message: string };

/**
 * 渲染层能看到的全部内容。
 *
 * - `sheets` 已经按 spec 的显示顺序排好（`order` 升序在前、没 order 的在后、同值按目录名码元序）；
 * - `styles` 按 `sheet` 目录名索引：主进程用 codec 把 `style.css` 叠成每个格子 / 每行 / 每列
 *   的最终属性（保留缺省 / `null` 取消 / 具体值三态），渲染层只吃这份结果、不解析 `style.css`；
 * - `check` 就是 `checkWorkbook` 的原样输出，UI 只展示，不重新判断。它读的是**磁盘**，
 *   所以有未保存改动时它描述的是"盘上那份"（`dirty` 非空就是在提醒这件事）；
 * - `dirty` 是 `dirtyUnits()` 的原样列表（单元格粒度的稳定串），UI 只数个数、不看内容。
 */
export interface WorkbookSnapshot {
  readonly dir: string;
  /** 窗口标题与界面用的 workbook 名（目录名） */
  readonly title: string;
  readonly revision: number;
  readonly sheets: readonly SheetSnapshot[];
  readonly styles: Readonly<Record<string, ResolvedSheetStyle>>;
  readonly check: CheckReport;
  readonly dirty: readonly string[];
}

/**
 * 一笔事务的结果。
 *
 * `rejected` 带 `apply` 的问题列表：事务是原子的，拒了就是快照一个字节没变，
 * 渲染层要把网格退回原样（`unexpected` 不该出现，出现就是我们的 bug，只报一句人话）。
 */
export type ApplyOutcome =
  | { readonly status: 'ok'; readonly snapshot: WorkbookSnapshot }
  | { readonly status: 'rejected'; readonly problems: readonly TransactionProblem[] }
  | { readonly status: 'error'; readonly message: string };

/** 一次保存里"顺带发生了什么"的人话材料。 */
export interface SaveSummary {
  /** 写成功的文件（workbook 相对路径，按写盘顺序） */
  readonly written: readonly string[];
  /** 从磁盘吸收的外部改动（`items:2` / `items/style.css:3` …），空数组 = 没有 */
  readonly absorbed: readonly string[];
  /** `save()` 带出来的诊断（通常是 warning 级的 `save/notice`） */
  readonly issues: readonly CheckIssue[];
}

/**
 * 一次保存的结果。
 *
 * `ok:false` 时只给**一句人话 + 一个 code**：冲突阶段不做三选 UI，本轮只提示
 * "文件被外部修改，请重新打开或稍后处理"。技术细节留在 `code` 里，不糊满界面。
 */
export type SaveOutcome =
  | {
      readonly status: 'ok';
      readonly snapshot: WorkbookSnapshot;
      readonly summary: SaveSummary;
    }
  | {
      readonly status: 'blocked' | 'conflict' | 'failed' | 'error';
      readonly snapshot: WorkbookSnapshot | null;
      readonly message: string;
      readonly code: string | null;
    };

/** preload 通过 `contextBridge` 暴露给渲染层的全部能力。 */
export interface SheetdownApi {
  getSnapshot(): Promise<WorkbookSnapshot | null>;
  open(): Promise<OpenOutcome>;
  reload(): Promise<OpenOutcome>;
  /** 提交一笔事务（一次用户动作）。`true` = 收下了，`false` 或 `rejected` = 快照没变 */
  apply(transaction: Transaction): Promise<ApplyOutcome>;
  save(): Promise<SaveOutcome>;
  /** 返回取消订阅的函数 */
  onSnapshotChanged(listener: (snapshot: WorkbookSnapshot | null) => void): () => void;
  /** 主进程推来的一句话（菜单触发的保存、被拦下的操作）；返回取消订阅的函数 */
  onNotice(listener: (notice: Notice) => void): () => void;
}
