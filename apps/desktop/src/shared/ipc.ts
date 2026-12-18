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
  DiscardFeature,
  DiscardItem,
  ExternalChange,
  ExternalDiffModel,
  MergeSide,
  ResolvedSheetStyle,
  ReviewModel,
  SheetSnapshot,
  Transaction,
  TransactionProblem,
  WorkbookUpdateDiff,
} from '@sheetdown/model';
import type { CommandId } from './commands.js';
import type { Locale } from './i18n/index.js';
import type { StatusMessage } from './status-message.js';
import type { TabCloseScope } from './tab-close.js';
import type { ThemePreference } from './theme.js';
import type { UpdateState } from './updater.js';

/**
 * 一个标签的 id（主进程生成，进程内有效）。
 *
 * 它只标识"这一份打开的会话"，不是 workbook 的身份：目录路径才是。关掉标签再打开同一个目录，
 * 拿到的是新的 tabId、新的撤销栈。
 */
export type TabId = string;

/** 标签栏要画的一项。`dirty` 来自该会话的 `dirtyUnits()`，渲染层不自己推断。 */
export interface TabInfo {
  readonly id: TabId;
  readonly dir: string;
  /** 目录名（与窗口标题同口径） */
  readonly title: string;
  readonly dirty: boolean;
  /** 主动检测到了磁盘上的外部改动（后台 / 脏标签只打标记，不自动加载） */
  readonly externalChange: boolean;
}

/** 一个窗口的标签栏状态：顺序 + 活动标签。 */
export interface TabList {
  readonly tabs: readonly TabInfo[];
  readonly activeId: TabId | null;
}

/** IPC 频道名。主进程与 preload 共用，避免字符串各写一份。 */
export const IPC = {
  /** 渲染层拉当前快照（挂载时用，绕开推送时序） */
  getSnapshot: 'sheetdown:get-snapshot',
  /** 渲染层拉标签栏状态（挂载时用） */
  getTabs: 'sheetdown:get-tabs',
  /** 渲染层请求切到某个标签（主进程换活动标签并推送快照） */
  switchTab: 'sheetdown:switch-tab',
  /** 渲染层请求关掉某个标签（脏守卫在主进程；取消则什么都不变） */
  closeTab: 'sheetdown:close-tab',
  /** 渲染层请求批量关闭标签（关闭其他 / 右侧 / 已保存 / 全部；主进程一次状态变更） */
  closeTabs: 'sheetdown:close-tabs',
  /** 渲染层请求新建 workbook（弹"另存为"式目录框），返回 NewWorkbookOutcome */
  newWorkbook: 'sheetdown:new-workbook',
  /** 渲染层请求打开（弹目录选择框），返回 OpenOutcome */
  open: 'sheetdown:open',
  /** 渲染层 drop 处理器交上来的本地路径（拖放打开），返回 DroppedOpenOutcome */
  dropOpen: 'sheetdown:drop-open',
  /**
   * 只给 e2e 的拖放钩子（见 `docs/design/workspace.md` §13）：Playwright 造不出带本地路径的
   * File，没法走真实 drop。只在 `SHEETDOWN_E2E=1` 时注册（preload 也只在同一开关下暴露
   * `openDroppedPaths`），与 `dropOpen` 共用主进程同一个处理函数。
   */
  e2eDroppedPaths: 'sheetdown:e2e-dropped-paths',
  /**
   * 只给 e2e 的更新状态注入钩子：把假状态塞进同一个更新控制器（走同一条 `updateStateChanged`
   * 推送与 `updateGetState`）。只在 `SHEETDOWN_E2E=1` 时注册 / 暴露。
   */
  e2eSetUpdateState: 'sheetdown:e2e-set-update-state',
  /** preload 同步取一次是否处于 e2e 模式（决定要不要暴露测试钩子）；产品里恒为 false */
  e2eMode: 'sheetdown:e2e-mode',
  /** 渲染层拉最近打开的列表（主进程当场探测每项还在不在） */
  recentList: 'sheetdown:recent-list',
  /** 渲染层点了一个最近项：与「打开」同一条载入路径，返回 RecentOpenOutcome */
  recentOpen: 'sheetdown:recent-open',
  /** 渲染层把一项从最近列表移除（只删记录，不碰磁盘），返回新列表 */
  recentRemove: 'sheetdown:recent-remove',
  /** 主进程推送最近列表变化（打开 / 新建 / 导入 / 移除之后） */
  recentChanged: 'sheetdown:recent-changed',
  /** 渲染层拉当前工作区（启动时用；主进程按设置里的上次工作区自动恢复） */
  workspaceGet: 'sheetdown:workspace-get',
  /** 渲染层请求打开工作区（弹目录框），返回 WorkspacePickOutcome */
  workspacePick: 'sheetdown:workspace-pick',
  /** 渲染层点开目录树里的一个目录，按需读它的直接子项 */
  workspaceList: 'sheetdown:workspace-list',
  /** 渲染层点开目录树里的 workbook（按绝对路径去重，已开则激活） */
  workspaceOpenWorkbook: 'sheetdown:workspace-open-workbook',
  /** 渲染层把某个节点的路径写进剪贴板（只读，不碰工作区） */
  workspaceCopyPath: 'sheetdown:workspace-copy-path',
  /** 渲染层在工作区的某个目录下新建空文件夹 */
  workspaceCreateFolder: 'sheetdown:workspace-create-folder',
  /** 渲染层在工作区的某个目录下新建空白 workbook */
  workspaceCreateWorkbook: 'sheetdown:workspace-create-workbook',
  /** 渲染层重命名工作区里的目录或 workbook */
  workspaceRename: 'sheetdown:workspace-rename',
  /** 主进程推送工作区内容变化（打开 / 刷新 / fs.watch） */
  workspaceChanged: 'sheetdown:workspace-changed',
  /** 刷新按钮：重读根目录并让快速打开的索引失效重建；返回新状态 */
  workspaceRefresh: 'sheetdown:workspace-refresh',
  /** 渲染层拉快速打开的索引（打开浮层时；条目可能还在建） */
  workspaceIndexGet: 'sheetdown:workspace-index-get',
  /** 主进程推送索引状态变化（不含条目本体，够渲染层决定要不要重拉） */
  workspaceIndexChanged: 'sheetdown:workspace-index-changed',
  /** 渲染层发起一次跨 workbook 内容搜索（带自己的 requestId，便于旧请求作废） */
  workspaceSearch: 'sheetdown:workspace-search',
  /** 渲染层取消一次还在跑的搜索（关面板 / 换关键字） */
  workspaceSearchCancel: 'sheetdown:workspace-search-cancel',
  /** 主进程推送一批搜索命中（只发给发起搜索的窗口；按 requestId 归属） */
  workspaceSearchProgress: 'sheetdown:workspace-search-progress',
  /** 渲染层请求重新加载当前 workbook，返回 OpenOutcome */
  reload: 'sheetdown:reload',
  /** 渲染层交上来的一笔事务（一次用户动作），返回 ApplyOutcome */
  apply: 'sheetdown:apply',
  /** 渲染层请求撤销一步（主进程唯一撤销栈），返回 HistoryOutcome */
  undo: 'sheetdown:undo',
  /** 渲染层请求重做一步，返回 HistoryOutcome */
  redo: 'sheetdown:redo',
  /** 渲染层请求保存当前 workbook，返回 SaveOutcome */
  save: 'sheetdown:save',
  /** 渲染层请求保存前审阅模型（只比较内存快照与 baseline，不读盘不写盘） */
  review: 'sheetdown:review',
  /** 渲染层请求磁盘外部改动的行级 diff 模型（只读、不写盘、不改状态） */
  externalDiff: 'sheetdown:external-diff',
  /** 渲染层请求把磁盘上的崩溃草稿注入为未保存改动（不写盘），返回 DraftOutcome */
  draftRestore: 'sheetdown:draft-restore',
  /** 渲染层请求草稿 vs 磁盘的差异模型（临时注入取模型后换回），返回 ReviewOutcome */
  draftReview: 'sheetdown:draft-review',
  /** 渲染层请求丢弃草稿（删文件；会话干净时随后整份重读磁盘），返回 DraftOutcome */
  draftDiscard: 'sheetdown:draft-discard',
  /** 渲染层提交冲突面板的逐项选边，返回 MergeOutcome（调和之后**直接接着保存**） */
  resolveMerge: 'sheetdown:resolve-merge',
  /** 渲染层选“重新加载（丢弃本地）”，返回 ResolveReloadOutcome */
  resolveReload: 'sheetdown:resolve-reload',
  /** 渲染层选“保留本地（覆盖磁盘）”，返回 SaveOutcome */
  resolveKeepMine: 'sheetdown:resolve-keep-mine',
  /** 渲染层请求导入 xlsx（弹选文件 + 选父目录），返回 ImportPlanOutcome */
  importXlsx: 'sheetdown:import-xlsx',
  /** 渲染层确认导入（目录名可改），返回 ImportOutcome（目标是已有 workbook 时回预览，不写盘） */
  importConfirm: 'sheetdown:import-confirm',
  /** 渲染层确认「更新已有 workbook」（带预览时算的指纹），返回 ImportUpdateOutcome */
  importUpdateConfirm: 'sheetdown:import-update-confirm',
  /** 导入完成的那份丢弃报告（新窗口挂载时拉一次） */
  importReport: 'sheetdown:import-report',
  /** 渲染层请求导出 xlsx（先查 check、必要时先存、再选目标文件），返回 ExportOutcome */
  exportXlsx: 'sheetdown:export-xlsx',
  /** 主进程推送**活动标签**的快照（菜单 / 快捷键 / 事务 / 切标签之后）；载荷带 tabId */
  snapshotChanged: 'sheetdown:snapshot-changed',
  /** 主进程推送标签栏变化（打开 / 关闭 / 切换 / 脏标记或标题变化） */
  tabsChanged: 'sheetdown:tabs-changed',
  /** 主进程推送一条结构化状态消息（菜单触发的保存结果、被拦下的操作） */
  notice: 'sheetdown:notice',
  /** 渲染层请求把一段文本写进系统剪贴板（消息历史复制单条 / 全部） */
  copyText: 'sheetdown:copy-text',
  /** 主进程推来一份待确认的导入计划（菜单发起时要让渲染层有机会改目录名） */
  importPlan: 'sheetdown:import-plan',
  /** 主进程推来一份保存冲突（菜单发起的保存没有调用方接返回值，面板得由推送打开） */
  saveConflict: 'sheetdown:save-conflict',
  /** 渲染层拉当前的更新状态（窗口挂载时用） */
  updateGetState: 'sheetdown:update-get-state',
  /** 渲染层请求检查更新（手动触发；没有自动轮询） */
  updateCheck: 'sheetdown:update-check',
  /** 渲染层请求下载已发现的更新（只有 auto 路有） */
  updateDownload: 'sheetdown:update-download',
  /** 渲染层请求重启并安装（只有 auto 路有；主进程先过所有标签的脏闸，不会自动重启） */
  updateInstall: 'sheetdown:update-install',
  /** 渲染层请求打开 Release 页（macOS 手动路的主动作） */
  updateOpenReleasePage: 'sheetdown:update-open-release-page',
  /** 主进程推送更新状态（检查 / 进度 / 就绪 / 失败） */
  updateStateChanged: 'sheetdown:update-state-changed',
  /** 渲染层同步取当前界面语言（preload 挂载时一次） */
  localeGet: 'sheetdown:locale-get',
  /** 主进程推送界面语言变化（菜单切换之后，渲染层就地重渲染） */
  localeChanged: 'sheetdown:locale-changed',
  /** 渲染层同步取当前主题偏好（preload 挂载时一次） */
  themeGet: 'sheetdown:theme-get',
  /** 主进程推送主题偏好变化（菜单 / 设置页切换之后，渲染层只换外壳 CSS 变量） */
  themeChanged: 'sheetdown:theme-changed',
  /** 渲染层拉设置页需要的只读事实（自动保存 / 主题 / 语言 / 版本） */
  settingsGet: 'sheetdown:settings-get',
  /** 渲染层切换自动保存：立即生效，并原子写 userData/settings.json */
  settingsSetAutoSave: 'sheetdown:settings-set-auto-save',
  /** 渲染层切换界面语言：与菜单同一条路径（重建菜单 + 推给所有窗口 + 落盘） */
  settingsSetLocale: 'sheetdown:settings-set-locale',
  /** 渲染层切换主题：与菜单同一条路径（重建菜单 + 推给所有窗口 + 落盘） */
  settingsSetTheme: 'sheetdown:settings-set-theme',
  /** 渲染层把当前视图状态（选区左上格 / 当前表冻结值）同步给主进程：原生菜单可用判据用 */
  viewState: 'sheetdown:view-state',
  /** 主进程把原生菜单触发的命令 id 交给渲染层的命令注册表执行 */
  commandRun: 'sheetdown:command-run',
} as const;

/**
 * 渲染层的视图状态（纯值）：主进程算原生菜单项的 `enabled` 时需要知道选区与当前表。
 *
 * `tabId` 与活动标签对不上时主进程忽略它（切标签的瞬间不拿旧状态判断新文档）。
 */
export interface ViewState {
  readonly tabId: TabId | null;
  readonly sheet: string | null;
  /** 当前选区左上格（0 起算）；没有选区时为 `null` */
  readonly selectionRow: number | null;
  readonly selectionCol: number | null;
  /** 当前表 meta.toml 里显式写着的冻结值（`null` = 没写这个键） */
  readonly freezeRows: number | null;
  readonly freezeCols: number | null;
}

/**
 * 主进程推给渲染层的状态消息。与渲染层状态栏 / 消息历史共用统一形状
 * `{ kind, tone, text, at }`（见 `status-message.ts`）；`tone` 只决定样式，不改内容。
 */
export type Notice = StatusMessage;

/**
 * 一次打开的结果。
 *
 * `error` 带一句给人看的话（不抛异常穿过 IPC：抛出去的栈是主进程的，渲染层拿来没用）。
 */
export type OpenOutcome =
  | { readonly status: 'ok'; readonly tabId: TabId; readonly snapshot: WorkbookSnapshot }
  /** `reason: 'dirty'` = 有未保存改动，用户在确认框里选了取消 */
  | { readonly status: 'canceled'; readonly reason?: 'dirty' }
  | { readonly status: 'error'; readonly message: string };

/**
 * 一次"打开最近项"的结果。
 *
 * `missing` = 点的时候目录已经不在了：主进程已经把它从列表里移除，并给了一句人话。
 * 其余与 `OpenOutcome` 完全一致（走的是同一条 `openDir`）。
 */
export type RecentOpenOutcome =
  | { readonly status: 'ok'; readonly tabId: TabId; readonly snapshot: WorkbookSnapshot }
  | { readonly status: 'missing'; readonly message: string }
  | { readonly status: 'error'; readonly message: string };

/** 拖放打开被拒的原因；`open-failed` = 认出了 workbook 但载入失败（例如 index.sd 损坏）。 */
export type DroppedRejectReason =
  'empty' | 'file' | 'workspace-dir' | 'no-workbook' | 'missing' | 'unreadable' | 'open-failed';

/**
 * 一次拖放打开的结果。
 *
 * 不管哪种结果，主进程都会同时推一条 `notice`（渲染层状态栏显示同一句话）；
 * 返回值给调用方 / e2e 断言分类与去重，不另写一套文案。
 */
export type DroppedOpenOutcome =
  | { readonly status: 'ok'; readonly tabId: TabId; readonly message: string }
  | { readonly status: 'rejected'; readonly reason: DroppedRejectReason; readonly message: string };

/** 最近列表的一项：路径 / 显示名 / 最后打开时间 / 这一刻还在不在（渲染空状态前探测一次）。 */
export interface RecentItem {
  readonly path: string;
  readonly name: string;
  readonly openedAt: string;
  readonly exists: boolean;
}

/* ------------------------------------------------------------------ 工作区 */

/**
 * 目录树里的一个节点。
 *
 * `isWorkbook` 的判据只有一个：这个目录里有 `index.sd`。是 workbook 就是**叶子**
 * （点击 = 打开标签，不再往下展开）。没有 `isWorkbook` 的目录才可展开。
 */
export interface WorkspaceNode {
  /** 绝对路径（主进程 path.resolve 过的根之下） */
  readonly path: string;
  readonly name: string;
  readonly isWorkbook: boolean;
}

/**
 * 工作区根目录的状态。
 *
 * `missing` / `not-directory` / `unreadable` 都带原路径：界面要告诉用户**哪个**目录出了什么问题，
 * 而不是只显示一句"打开失败"。`watching` 是 `fs.watch` 此刻能不能用（不能用不崩，只提示手刷）。
 */
export type WorkspaceStatus = 'ok' | 'missing' | 'not-directory' | 'unreadable';

export interface WorkspaceState {
  /** 当前工作区；没有打开过工作区时为 `null` */
  readonly path: string | null;
  readonly status: WorkspaceStatus;
  /**
   * 工作区根目录自己是不是 workbook（根目录里有 `index.sd`）。
   * 是的话树把根当作一个 workbook 叶子显示，`children` 恒为空（不列出 workbook 内部的 sheet 目录）。
   */
  readonly rootIsWorkbook: boolean;
  /** 根目录的直接子项（懒加载：更深的一层要单独请求） */
  readonly children: readonly WorkspaceNode[];
  /** 主进程的目录监听是否在工作；`false` 时界面提示"改动后点刷新" */
  readonly watching: boolean;
}

/** 一次"打开工作区"的结果。 */
export type WorkspacePickOutcome =
  | { readonly status: 'ok'; readonly state: WorkspaceState }
  | { readonly status: 'canceled' }
  | { readonly status: 'error'; readonly message: string };

/* -------------------------------------------------------------- 快速打开索引 */

/**
 * 快速打开索引里的一条 workbook。
 *
 * `relative` 一律用 `/` 分隔（跨平台稳定，也是面板里显示与高亮的那一条字符串）；
 * 工作区根本身是 workbook 时，唯一的条目 `relative` 用根目录基名（不显示空白）。
 * `path` 是绝对路径，打开时走与目录树相同的 `openWorkspaceWorkbook`。
 */
export interface WorkspaceIndexEntry {
  readonly path: string;
  readonly relative: string;
  /** 最后一段（目录名）；基名命中优先排序靠它 */
  readonly name: string;
}

/**
 * 索引状态：
 * - `idle`：没有工作区；
 * - `indexing`：正在建 / 重建（已有条目在重建期间仍然可用）；
 * - `ready`：条目完整（或已按上限截断，见 `truncated`）；
 * - `error`：根目录读不了，索引不可用。
 */
export type WorkspaceIndexStatus = 'idle' | 'indexing' | 'ready' | 'error';

/** 索引的轻量状态：推送只发这一份，条目由渲染层按需拉。 */
export interface WorkspaceIndexSummary {
  readonly path: string | null;
  readonly status: WorkspaceIndexStatus;
  /** 条目数达到上限、后面还有没收录的 workbook */
  readonly truncated: boolean;
  /** 索引上限（条目数）；界面的截断提示要写清楚 */
  readonly limit: number;
}

/** 渲染层拉到的完整索引（打开 `Ctrl+P` 浮层时拉一次）。 */
export interface WorkspaceIndexState extends WorkspaceIndexSummary {
  readonly entries: readonly WorkspaceIndexEntry[];
}

/* ------------------------------------------------------------ 跨 workbook 搜索 */

/** 命中的是 `data.tsv` 的单元格值，还是 `formula.tsv` 的公式源。 */
export type WorkspaceSearchKind = 'value' | 'formula';

/**
 * 一次搜索的参数。
 *
 * `requestId` 由渲染层生成（随机串，跨窗口唯一）：新查询一发起，旧查询就作废；
 * 主进程把迟到的结果与推送都按它归属，渲染层只认当前那一个。
 */
export interface WorkspaceSearchRequest {
  readonly requestId: string;
  readonly query: string;
  readonly caseSensitive: boolean;
  readonly wholeCell: boolean;
}

/**
 * 一条命中。坐标是 0 起算的 `row` / `column`（选中格子直接用），
 * `coordinate` 是给人看的 A1 记法。片段里 `snippetMatchStart` / `snippetMatchLength`
 * 是**片段内**的高亮范围。
 */
export interface WorkspaceSearchHit {
  /** workbook 目录的绝对路径（打开时与目录树 / 快速打开同一条 IPC） */
  readonly workbookPath: string;
  /** 相对工作区的路径，`/` 分隔；根目录本身是 workbook 时是根目录基名 */
  readonly workbookRelative: string;
  /** sheet 目录名（sheet 的身份） */
  readonly sheet: string;
  readonly row: number;
  readonly column: number;
  readonly coordinate: string;
  readonly kind: WorkspaceSearchKind;
  readonly snippet: string;
  readonly snippetMatchStart: number;
  readonly snippetMatchLength: number;
}

/** 一个被跳过的文件（太大或读不了）；结果区必须点名，不能静默。 */
export interface WorkspaceSearchSkippedFile {
  readonly workbookRelative: string;
  readonly sheet: string;
  readonly file: 'data.tsv' | 'formula.tsv';
  readonly size: number;
  readonly reason: 'too-large' | 'unreadable';
}

/** 搜索过程中推送的一批新命中；`requestId` 用来丢弃旧查询的迟到批次。 */
export interface WorkspaceSearchProgress {
  readonly requestId: string;
  readonly hits: readonly WorkspaceSearchHit[];
  readonly scannedWorkbooks: number;
  readonly scannedFiles: number;
}

/**
 * 一次搜索的最终结论。
 *
 * `canceled` 表示被更新的查询 / 关面板打断了，`hits` 为空（部分结果绝不冒充最终结果）。
 * `truncated` 是**命中数**超过上限；`scanTruncated` 是**工作区里的 workbook 太多**，
 * 只扫描了前 `scanLimit` 个——两者都要在界面上说清楚。
 */
export interface WorkspaceSearchResult {
  readonly requestId: string;
  readonly status: 'ok' | 'canceled' | 'no-workspace' | 'error';
  readonly hits: readonly WorkspaceSearchHit[];
  /** 实际返回的条数（不超过 `limit`） */
  readonly total: number;
  readonly truncated: boolean;
  readonly limit: number;
  readonly scanTruncated: boolean;
  readonly scanLimit: number;
  readonly scannedWorkbooks: number;
  readonly scannedFiles: number;
  readonly skipped: readonly WorkspaceSearchSkippedFile[];
  /** `no-workspace` / `error` 的人话；成功时为 `null` */
  readonly message: string | null;
}

/** 读取目录树一层的结果。 */
export type WorkspaceChildrenOutcome =
  | { readonly status: 'ok'; readonly nodes: readonly WorkspaceNode[] }
  | {
      readonly status: 'error';
      readonly code: 'missing' | 'not-directory' | 'unreadable' | 'outside';
      readonly message: string;
    };

/** 从目录树打开一个 workbook 的结果；`missing` = 点击时目录已经不在了。 */
export type WorkspaceOpenBookOutcome =
  | { readonly status: 'ok'; readonly tabId: TabId; readonly snapshot: WorkbookSnapshot }
  | { readonly status: 'missing'; readonly message: string }
  | { readonly status: 'error'; readonly message: string };

/** 工作区写操作失败的原因码（越界 / 非法名 / 已存在 / 脏 workbook …）。 */
export type WorkspaceOpErrorCode =
  | 'no-workspace'
  | 'outside'
  | 'invalid-name'
  | 'exists'
  | 'missing'
  | 'not-directory'
  | 'symlink'
  | 'inside-workbook'
  | 'dirty'
  | 'write-failed'
  | 'invalid-argument';

/** 在工作区里新建文件夹 / workbook 的结果：成功返回新路径与刷新后的树状态。 */
export type WorkspaceCreateOutcome =
  | { readonly status: 'ok'; readonly state: WorkspaceState; readonly path: string }
  | {
      readonly status: 'error';
      readonly code: WorkspaceOpErrorCode | null;
      readonly message: string;
    };

/** 重命名工作区里的目录 / workbook 的结果。 */
export type WorkspaceRenameOutcome =
  | {
      readonly status: 'ok';
      readonly state: WorkspaceState;
      readonly oldPath: string;
      readonly newPath: string;
    }
  | {
      readonly status: 'error';
      readonly code: WorkspaceOpErrorCode | null;
      readonly message: string;
    };

/**
 * 一次"新建 workbook"的结果。
 *
 * `canceled.reason`：`path` = 用户在保存框里取消了（一个目录都没建）。
 * 新建不再替换当前文档，也不再需要 dirty 守卫（它开的是新标签，原来的标签原样留着）。
 *
 * 失败带一个 code（`target-not-empty` / `target-is-file` / `invalid-name` / `write-failed`）与一句人话；
 * 成功时新目录已经在**发起窗口**开成标签并激活，所以 `snapshot` 就是那个新 workbook 的。
 */
export type NewWorkbookOutcome =
  | { readonly status: 'ok'; readonly tabId: TabId; readonly snapshot: WorkbookSnapshot }
  | { readonly status: 'canceled'; readonly reason?: 'dirty' | 'path' }
  | { readonly status: 'error'; readonly code: string | null; readonly message: string };

/**
 * 渲染层能看到的全部内容。
 *
 * - `sheets` 已经按 spec 的显示顺序排好（`order` 升序在前、没 order 的在后、同值按目录名码元序）；
 * - `styles` 按 `sheet` 目录名索引：主进程用 codec 把 `style.css` 叠成每个格子 / 每行 / 每列
 *   的最终属性（保留缺省 / `null` 取消 / 具体值三态），渲染层只吃这份结果、不解析 `style.css`；
 * - `check` 是诊断面板的唯一来源，UI 只展示、不重新判断。`checkSource` 说明它基于哪份内容：
 *   `disk` = 刚读到的磁盘；`memory` = 当前编辑内容（有未保存改动，面板要标出来）。
 *   脏的时候 `check` = 内存诊断 ∪ 磁盘上的文件级码（`layout/*`、解析诊断…），
 *   同一个问题不会出现两遍；保存成功后自动回到 `disk`。
 * - `dirty` 是 `dirtyUnits()` 的原样列表（单元格粒度的稳定串），UI 只数个数、不看内容。
 * - `reservedSheetDirs` 是**现在不能用的目录名**：快照里的 sheet + 磁盘上还占着名字的那些
 *   （删掉 / 改名前的旧名要等保存完成才腾出来）。UI 用它挑新表的默认名、做重名预检；
 *   真正的判据仍在 `Document.apply`（`save/dir-taken`），这里只是让用户别先撞上。
 */
/** 撤销 / 重做栈的条数（主进程是唯一持有者，这里只告诉渲染层能不能点）。 */
export interface HistoryCounts {
  readonly undo: number;
  readonly redo: number;
}

/** 诊断基于哪份内容：磁盘上的字节，还是当前（未保存的）编辑内容。 */
export type CheckSource = 'disk' | 'memory';

export interface WorkbookSnapshot {
  readonly dir: string;
  /** 窗口标题与界面用的 workbook 名（目录名） */
  readonly title: string;
  readonly revision: number;
  readonly sheets: readonly SheetSnapshot[];
  readonly styles: Readonly<Record<string, ResolvedSheetStyle>>;
  readonly check: CheckReport;
  /** `memory` 只会在 `dirty` 非空时出现；保存成功 / 撤销回干净状态后自然变回 `disk` */
  readonly checkSource: CheckSource;
  readonly dirty: readonly string[];
  readonly reservedSheetDirs: readonly string[];
  /** 当前会话的撤销 / 重做栈条数 */
  readonly history: HistoryCounts;
  /** 磁盘上"比磁盘新"的崩溃草稿；`null` = 没有可提示的草稿 */
  readonly draft: DraftInfo | null;
  /**
   * 主动检测到磁盘受管文件语义变了（后台未加载 / 脏标签不自动加载）。
   * 干净的标签在前台会自动重新加载，不会带着这个标记出现。
   */
  readonly externalChange: boolean;
}

/** 一次撤销 / 重做请求的结果：`empty` = 对应栈是空的（状态不变）。 */
export type HistoryOutcome =
  | {
      readonly status: 'ok';
      readonly direction: 'undo' | 'redo';
      readonly snapshot: WorkbookSnapshot;
    }
  | {
      readonly status: 'empty';
      readonly direction: 'undo' | 'redo';
      readonly snapshot: WorkbookSnapshot | null;
    }
  | {
      readonly status: 'error';
      readonly direction: 'undo' | 'redo';
      readonly snapshot: WorkbookSnapshot | null;
      readonly message: string;
    };

/**
 * 一笔事务的结果。
 *
 * `rejected` 带 `apply` 的问题列表：事务是原子的，拒了就是快照一个字节没变，
 * 渲染层要把网格退回原样（`unexpected` 不该出现，出现就是我们的 bug，只报一句人话）。
 */
export type ApplyOutcome =
  | {
      readonly status: 'ok';
      readonly snapshot: WorkbookSnapshot;
      /**
       * 这笔事务的 warnings（`ApplyResult.warnings` 原样带过来）。
       *
       * 目前只有 `sheet.rename` 会产生：旧目录名仍被公式引用时不自动改，只报数量。
       * 它**不是**诊断（不进 `check`），渲染层要把它显示出来，不能吞。
       */
      readonly warnings: readonly string[];
    }
  | { readonly status: 'rejected'; readonly problems: readonly TransactionProblem[] }
  | { readonly status: 'error'; readonly message: string };

/** 一次审阅请求的结果：成功给纯值模型；没有 workbook 等失败给一句人话。 */
export type ReviewOutcome =
  | { readonly status: 'ok'; readonly model: ReviewModel }
  | { readonly status: 'error'; readonly message: string };

/** 一次外部改动差异请求的结果：成功给行级 diff 模型；没有 workbook 等失败给一句人话。 */
export type ExternalDiffOutcome =
  | { readonly status: 'ok'; readonly model: ExternalDiffModel }
  | { readonly status: 'error'; readonly message: string };

/**
 * 一份待恢复的崩溃草稿（只做横幅的输入，不是文档状态）。
 *
 * 只有"草稿比磁盘新"时才会出现在快照里；`tooLarge` / `diskChanged` 时横幅只给「丢弃」。
 */
export interface DraftInfo {
  /** 草稿写下的时间（ISO；过期按文件 mtime 判，这里只给人看） */
  readonly savedAt: string;
  /** 写草稿时的未保存单元数 */
  readonly dirtyUnits: number;
  /** 超过 20 MB，只存了摘要：不可恢复 */
  readonly tooLarge: boolean;
  /** 磁盘受管文件在草稿之后变过（指纹不一致）：不硬注入 */
  readonly diskChanged: boolean;
}

/** 草稿操作（恢复 / 丢弃）的结果：成功给新快照；失败给一句人话（哪个原因都不编）。 */
export type DraftOutcome =
  | { readonly status: 'ok'; readonly snapshot: WorkbookSnapshot }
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
 * 一个冲突单元：`key` 与三元放在一起。
 *
 * 键**只有一处产生**（`unitKey()`，在主进程），渲染层不再自己拼一份：`resolveMerge()` 的
 * `choices` 就是按这些键认的，两边各拼一遍就有第二种写法。
 */
export interface ConflictUnit {
  readonly key: string;
  readonly change: ExternalChange;
}

/** 一份保存冲突：涉及哪些文件 + 需要裁决的单元清单（每项带 base / ours / theirs 三元）。 */
export interface SaveConflict {
  /** 第一个冲突文件（旧字段，只关心"哪个文件"的调用方用） */
  readonly file: string;
  readonly files: readonly string[];
  readonly units: readonly ConflictUnit[];
}

/**
 * 一次保存的结果。
 *
 * `conflict` 是**没有写任何字节**的那种失败，附带完整的单元清单：渲染层拿它开冲突面板。
 * `units` 为空时（TOCTOU：字节在比较那一瞬间变了）拿不到三元，只能提示重新打开。
 */
export type SaveOutcome =
  | {
      readonly status: 'ok';
      readonly snapshot: WorkbookSnapshot;
      readonly summary: SaveSummary;
    }
  | {
      readonly status: 'conflict';
      readonly snapshot: WorkbookSnapshot;
      readonly conflict: SaveConflict;
      readonly message: string;
      readonly code: string | null;
    }
  | {
      readonly status: 'blocked' | 'failed' | 'error';
      readonly snapshot: WorkbookSnapshot | null;
      readonly message: string;
      readonly code: string | null;
    };

/** 一次按单元调和"顺带"发生了什么：裁决了多少、吸收了多少、还剩多少要写盘。 */
export interface MergeTally {
  readonly conflicts: number;
  readonly absorbed: number;
  readonly dirty: number;
}

/**
 * `resolveMerge()` 的结果：调和之后**直接接着保存**，所以成功时给的是 SaveSummary。
 *
 * 调和之后又撞上冲突是可能的（两次读盘之间文件又变了）：那一条也带着新的单元清单回来，
 * 渲染层重新开面板，而不是把用户刚做的选择静默作废。
 */
export type MergeOutcome =
  | {
      readonly status: 'ok';
      readonly snapshot: WorkbookSnapshot;
      readonly merged: MergeTally;
      readonly summary: SaveSummary;
    }
  | {
      readonly status: 'conflict';
      readonly snapshot: WorkbookSnapshot;
      readonly conflict: SaveConflict;
      readonly message: string;
      readonly code: string | null;
    }
  | {
      readonly status: 'blocked' | 'failed' | 'error';
      readonly snapshot: WorkbookSnapshot | null;
      readonly message: string;
      readonly code: string | null;
    };

/** `resolveReload()` 的结果：成功就是"整份重读磁盘 → clean"。 */
export type ResolveReloadOutcome =
  | { readonly status: 'ok'; readonly snapshot: WorkbookSnapshot }
  | { readonly status: 'error'; readonly message: string; readonly code: string | null };

/** 关一个标签：`canceled` = 那个标签有未保存改动、用户在确认框里选了取消。 */
export type CloseTabOutcome =
  | { readonly status: 'ok'; readonly tabs: TabList }
  | { readonly status: 'canceled'; readonly tabs: TabList }
  | { readonly status: 'error'; readonly message: string };

/** 批量关闭：`tabId` 是右键点中的目标标签，`scope` 决定关闭范围。 */
export interface CloseTabsRequest {
  readonly tabId: TabId;
  readonly scope: TabCloseScope;
}

/** 批量关闭后仍在的脏标签（提示里要点名）。 */
export interface KeptDirtyTab {
  readonly id: TabId;
  readonly title: string;
  readonly count: number;
}

/**
 * 批量关闭结果：
 * - `ok`：`closed` 是这次关掉的标签数；`keptDirty` 是因未保存而保留的标签（点名用）；
 * - `canceled`：`all` 的总确认里选了取消，一个标签都没关。
 */
export type CloseTabsOutcome =
  | {
      readonly status: 'ok';
      readonly tabs: TabList;
      readonly closed: number;
      readonly keptDirty: readonly KeptDirtyTab[];
    }
  | { readonly status: 'canceled'; readonly tabs: TabList }
  | { readonly status: 'error'; readonly message: string };

/**
 * 设置页要展示的事实：三个可改项（自动保存 / 主题 / 语言）与一个只读版本号。
 *
 * 工作区路径不在这里：它已经有 `getWorkspace()`，不需要第二份。
 */
export interface SettingsSnapshot {
  readonly autoSave: boolean;
  readonly theme: ThemePreference;
  readonly locale: Locale;
  readonly version: string;
}

/** preload 通过 `contextBridge` 暴露给渲染层的全部能力。 */
export interface SheetdownApi {
  /** 当前界面语言（preload 同步取一次；之后靠 `onLocaleChanged`） */
  readonly locale: Locale;
  /** 当前主题偏好（preload 同步取一次；之后靠 `onThemeChanged`） */
  readonly theme: ThemePreference;
  /** 标签栏状态（挂载时拉一次；之后靠 `onTabsChanged`） */
  getTabs(): Promise<TabList>;
  /** 切到某个标签；结果里带着新活动标签的快照 */
  switchTab(tabId: TabId): Promise<OpenOutcome>;
  /** 关掉某个标签（脏守卫在主进程；取消则什么都不变） */
  closeTab(tabId: TabId): Promise<CloseTabOutcome>;
  /** 批量关闭标签（脏守卫在主进程；一次状态变更，不逐个刷新） */
  closeTabs(request: CloseTabsRequest): Promise<CloseTabsOutcome>;
  getSnapshot(tabId: TabId): Promise<WorkbookSnapshot | null>;
  /** 新建 workbook：选位置（默认 `untitled`）→ 写 index.sd → 在**当前窗口**开成新标签 */
  newWorkbook(): Promise<NewWorkbookOutcome>;
  open(): Promise<OpenOutcome>;
  /** 把拖入的 File 解析成本地路径（preload 用 webUtils.getPathForFile；合成 File 返回空串） */
  pathForFile(file: File): string;
  /** 拖放打开：drop 处理器把文件路径交上来，主进程分类后打开第一个可打开的 workbook */
  openDropped(paths: readonly string[]): Promise<DroppedOpenOutcome>;
  /**
   * 只给 e2e 的拖放钩子：仅 `SHEETDOWN_E2E=1` 时由 preload 暴露，与 `openDropped` 走主进程
   * 同一个函数。打包产物的正常启动里这个属性不存在。
   */
  openDroppedPaths?(paths: readonly string[]): Promise<DroppedOpenOutcome>;
  /**
   * 只给 e2e 的更新状态注入钩子：仅 `SHEETDOWN_E2E=1` 时由 preload 暴露，把假状态塞进同一个
   * 更新控制器（与真实状态共用推送 / 拉取渲染路径）。打包产物的正常启动里这个属性不存在。
   */
  __setUpdateState?(state: UpdateState): Promise<UpdateState>;
  /** 最近打开的列表（主进程当场 stat 过，`exists` 是这一刻的事实） */
  listRecent(): Promise<readonly RecentItem[]>;
  /** 点一个最近项：与「打开」完全同一条载入路径；目录不在了会移除并将其标成 `missing` */
  openRecent(path: string): Promise<RecentOpenOutcome>;
  /** 从最近列表移除一项（只删记录，不碰磁盘），返回新列表 */
  removeRecent(path: string): Promise<readonly RecentItem[]>;
  /** 当前工作区（启动时自动恢复上次那个；不会自动打开任何 workbook） */
  getWorkspace(): Promise<WorkspaceState>;
  /** 选一个目录作为工作区（设置里记一笔，成功后主进程推 `workspaceChanged`） */
  pickWorkspace(): Promise<WorkspacePickOutcome>;
  /** 懒加载：读一个目录的直接子项（只能读当前工作区之内的目录） */
  listWorkspaceChildren(dir: string): Promise<WorkspaceChildrenOutcome>;
  /** 从目录树打开 workbook（走与「打开」相同的去重 / 最近列表路径） */
  openWorkspaceWorkbook(dir: string): Promise<WorkspaceOpenBookOutcome>;
  /** 把路径写进系统剪贴板；只读，不碰工作区里的文件 */
  copyWorkspacePath(target: string): Promise<boolean>;
  /** 把一段文本写进系统剪贴板（消息历史复制单条 / 全部） */
  copyText(text: string): Promise<boolean>;
  /** 在工作区的某个目录下新建空文件夹（只允许工作区根以内） */
  createWorkspaceFolder(parentDir: string, name: string): Promise<WorkspaceCreateOutcome>;
  /** 在工作区的某个目录下新建空白 workbook（复用 writeWorkbook 的模板） */
  createWorkspaceWorkbook(parentDir: string, name: string): Promise<WorkspaceCreateOutcome>;
  /** 重命名工作区里的目录 / workbook（打开的干净 workbook 标签跟着改；脏的拒绝） */
  renameWorkspaceEntry(target: string, newName: string): Promise<WorkspaceRenameOutcome>;
  /** 工作区变了（打开 / 刷新 / fs.watch）；返回取消订阅的函数 */
  onWorkspaceChanged(listener: (state: WorkspaceState) => void): () => void;
  /** 刷新工作区：重读根目录、让快速打开的索引失效重建；返回新状态 */
  refreshWorkspace(): Promise<WorkspaceState>;
  /** 拉快速打开的索引（全部 workbook 的相对路径；可能是「正在索引」） */
  getWorkspaceIndex(): Promise<WorkspaceIndexState>;
  /** 索引状态变了（开始建 / 建好 / 截断）；条目要重拉一次；返回取消订阅的函数 */
  onWorkspaceIndexChanged(listener: (summary: WorkspaceIndexSummary) => void): () => void;
  /** 跨 workbook 内容搜索（主进程读盘；新请求会取消上一个仍在跑的搜索） */
  searchWorkspace(request: WorkspaceSearchRequest): Promise<WorkspaceSearchResult>;
  /** 取消一次搜索（只取消对得上 requestId 的那个；不存在时什么都不做） */
  cancelWorkspaceSearch(requestId: string): Promise<void>;
  /** 搜索过程中推来一批命中；返回取消订阅的函数 */
  onWorkspaceSearchProgress(listener: (progress: WorkspaceSearchProgress) => void): () => void;
  reload(tabId: TabId): Promise<OpenOutcome>;
  /** 提交一笔事务（一次用户动作）。`true` = 收下了，`false` 或 `rejected` = 快照没变 */
  apply(tabId: TabId, transaction: Transaction): Promise<ApplyOutcome>;
  /** 撤销一步（主进程唯一撤销栈；引擎自带的撤销栈始终为空） */
  undo(tabId: TabId): Promise<HistoryOutcome>;
  /** 重做一步 */
  redo(tabId: TabId): Promise<HistoryOutcome>;
  save(tabId: TabId): Promise<SaveOutcome>;
  /** 保存前审阅（只读内存快照与 baseline 的比较，不读盘、不写盘、不改状态） */
  review(tabId: TabId): Promise<ReviewOutcome>;
  /** 磁盘外部改动的行级 diff（只读、不写盘、不改状态、不产生事务） */
  externalDiff(tabId: TabId): Promise<ExternalDiffOutcome>;
  /** 把磁盘上的崩溃草稿注入为未保存改动（只动内存，不写盘）；失败给一句人话 */
  restoreDraft(tabId: TabId): Promise<DraftOutcome>;
  /** 草稿 vs 磁盘的差异（临时注入取审阅模型后立刻换回；不留下注入状态） */
  reviewDraft(tabId: TabId): Promise<ReviewOutcome>;
  /** 丢弃崩溃草稿（删 userData 里的草稿文件；会话干净时随后整份重读磁盘） */
  discardDraft(tabId: TabId): Promise<DraftOutcome>;
  /** 冲突面板的逐项选边：`choices` 缺一个结果不等的单元就报错，一个字节都不写 */
  resolveMerge(tabId: TabId, choices: Readonly<Record<string, MergeSide>>): Promise<MergeOutcome>;
  /** 冲突面板的"重新加载（丢弃本地）" */
  resolveReload(tabId: TabId): Promise<ResolveReloadOutcome>;
  /** 冲突面板的"保留本地（覆盖磁盘）" */
  resolveKeepMine(tabId: TabId): Promise<SaveOutcome>;
  /** 选 xlsx 文件 + 目标父目录（只选，不写盘）；目录名由用户确认时给 */
  importXlsx(): Promise<ImportPlanOutcome>;
  /** 确认导入：目标是新目录就写新目录；目标是已有 workbook 就**只回预览**，不写盘 */
  importConfirm(request: ImportRequest): Promise<ImportOutcome>;
  /** 确认「更新已有 workbook」；指纹与预览不一致时一个字节都不写 */
  importUpdateConfirm(request: ImportUpdateConfirmRequest): Promise<ImportUpdateOutcome>;
  /** 这个标签是不是刚导入出来的；是的就给一份丢弃报告，否则 null */
  getImportReport(tabId: TabId): Promise<ImportSummary | null>;
  /** 导出：有未保存改动先问一句再存、跑 check、选目标文件、默认拒绝覆盖 */
  exportXlsx(tabId: TabId): Promise<ExportOutcome>;
  /** 当前更新状态（挂载时拉一次；之后靠 `onUpdateStateChanged`） */
  getUpdateState(): Promise<UpdateState>;
  /** 检查更新。检查中 / 下载中重复调用不会发第二个请求 */
  checkForUpdates(): Promise<UpdateState>;
  /** 下载已发现的更新（只有 Windows / Linux 的 auto 路有；macOS 会原样返回） */
  downloadUpdate(): Promise<UpdateState>;
  /** 重启并安装已下载的更新（**用户点才走**；先过所有标签的脏闸，不会自动重启） */
  installUpdate(): Promise<UpdateState>;
  /** 打开 Release 页（macOS 手动路；不自动打开浏览器） */
  openUpdateReleasePage(): Promise<UpdateState>;
  /** 返回取消订阅的函数 */
  onUpdateStateChanged(listener: (state: UpdateState) => void): () => void;
  /** 界面语言切换（菜单里改了语言）；返回取消订阅的函数 */
  onLocaleChanged(listener: (locale: Locale) => void): () => void;
  /** 主题切换（菜单 / 设置页改了主题偏好）；返回取消订阅的函数 */
  onThemeChanged(listener: (theme: ThemePreference) => void): () => void;
  /** 设置页的当前事实（自动保存 / 主题 / 语言 / 版本） */
  getSettings(): Promise<SettingsSnapshot>;
  /** 切换自动保存：立即生效、重建菜单、原子写 settings.json；返回新事实 */
  setAutoSave(enabled: boolean): Promise<SettingsSnapshot>;
  /** 切换界面语言：与菜单同一条路径（重建菜单 + 推给所有窗口 + 落盘）；返回新事实 */
  setLocale(locale: Locale): Promise<SettingsSnapshot>;
  /** 切换主题：与菜单同一条路径（重建菜单 + 推给所有窗口 + 落盘）；返回新事实 */
  setTheme(theme: ThemePreference): Promise<SettingsSnapshot>;
  /** 返回取消订阅的函数 */
  onSnapshotChanged(
    listener: (payload: { tabId: TabId; snapshot: WorkbookSnapshot }) => void,
  ): () => void;
  /** 标签栏变了（打开 / 关闭 / 切换 / 脏标记变化）；返回取消订阅的函数 */
  onTabsChanged(listener: (tabs: TabList) => void): () => void;
  /** 最近列表变了（打开 / 新建 / 导入 / 移除 / 清除之后）；返回取消订阅的函数 */
  onRecentChanged(listener: (items: readonly RecentItem[]) => void): () => void;
  /** 主进程推来的结构化状态消息（菜单触发的保存、被拦下的操作）；返回取消订阅的函数 */
  onNotice(listener: (notice: Notice) => void): () => void;
  /** 菜单发起的导入：主进程挑好文件和父目录，让渲染层改目录名 */
  onImportPlan(listener: (request: ImportRequest) => void): () => void;
  /** 菜单发起的保存撞上冲突：面板由推送打开（那条路径没有调用方接返回值） */
  onSaveConflict(listener: (conflict: SaveConflict) => void): () => void;
  /** 把当前视图状态同步给主进程（原生菜单项的 enabled 判据） */
  setViewState(state: ViewState): void;
  /** 原生菜单触发的命令（视图菜单等）：交给渲染层同一份命令注册表执行 */
  onCommand(listener: (id: CommandId) => void): () => void;
}

/* ------------------------------------------------------------------ 导入 */

/**
 * 一份导入计划：源文件、目标父目录、默认目录名（去扩展名，可改）。
 * 只选不写——真正的写盘在 `importConfirm`。
 */
export interface ImportRequest {
  readonly sourceFile: string;
  readonly parentDir: string;
  readonly name: string;
}

export type ImportPlanOutcome =
  | { readonly status: 'ok'; readonly request: ImportRequest }
  | { readonly status: 'canceled' }
  | { readonly status: 'error'; readonly code: string | null; readonly message: string };

/** 一种被丢弃特性在这份文件里一共多少处（同一个 sheet 内已按特性聚合过，这里再跨 sheet 合计）。 */
export interface DiscardFeatureCount {
  readonly feature: DiscardFeature;
  readonly count: number;
}

/**
 * 丢弃报告的人读形态。
 *
 * `items.length` 是**条数**（每 sheet × 特性一条），`total` 是**处数**（各条 `count` 之和）。
 * 摘要只说聚合数字与特性清单；完整 `items` 留给诊断面板的“查看详情”，不弹几十行。
 */
export interface ImportDiscardReport {
  readonly total: number;
  readonly features: readonly DiscardFeatureCount[];
  readonly items: readonly DiscardItem[];
}

export interface ImportSheetSummary {
  readonly name: string;
  readonly rows: number;
  readonly cols: number;
}

/** 一次成功导入的结论：写到哪、几张表、丢了什么。 */
export interface ImportSummary {
  readonly dir: string;
  readonly title: string;
  readonly sheets: readonly ImportSheetSummary[];
  readonly discards: ImportDiscardReport;
}

/**
 * 导入结果。
 *
 * 失败必带一个 `code`（`target-not-empty` / `file-too-large` / `invalid-sheet-name` …）
 * 与一句人话；不留半成品目录（`writeWorkbook` 保证目标不存在时先临时目录再 rename）。
 */
export type ImportOutcome =
  | { readonly status: 'ok'; readonly tabId: TabId; readonly summary: ImportSummary }
  /** 目标是已有 workbook：只回差异预览，**一个字节都没写**，等 `importUpdateConfirm` */
  | { readonly status: 'update-preview'; readonly preview: ImportUpdatePreview }
  | { readonly status: 'error'; readonly code: string | null; readonly message: string };

/** 一份「更新已有 workbook」预览：数字齐全，指纹用来防止预览后换包。 */
export interface ImportUpdatePreview {
  readonly sourceFile: string;
  readonly targetDir: string;
  /** xlsx 字节的 SHA-256；确认时再算一次，不一致就拒绝 */
  readonly fingerprint: string;
  readonly diff: WorkbookUpdateDiff;
  readonly discards: ImportDiscardReport;
}

/** 确认更新：只带预览时的那三个值，主进程不接受别的目标。 */
export interface ImportUpdateConfirmRequest {
  readonly sourceFile: string;
  readonly targetDir: string;
  readonly fingerprint: string;
}

/**
 * 更新已有 workbook 的结果。
 *
 * `canceled`：用户在脏标签三选一里选了取消，磁盘零变化；
 * `source-changed`：预览后 xlsx 被换过，磁盘零变化。
 */
export type ImportUpdateOutcome =
  | {
      readonly status: 'ok';
      readonly tabId: TabId;
      readonly dir: string;
      /** 旧内容整份搬到了这里（`<dir>.bak-<时间戳>`） */
      readonly backupDir: string;
      readonly diff: WorkbookUpdateDiff;
    }
  | { readonly status: 'canceled'; readonly reason: 'dirty' }
  | { readonly status: 'error'; readonly code: string | null; readonly message: string };

/* ------------------------------------------------------------------ 导出 */

/**
 * 导出结果。
 *
 * - `canceled` 带原因：`dirty` = 先保存那一步用户取消了（**一个文件都不生成**）；
 *   `path` = 没选目标文件；`target-exists` = 目标已存在且用户没确认覆盖。
 * - `blocked` = `check` 有 error，一个字节也不写（与 `sd export` 一致）。
 */
export type ExportOutcome =
  | {
      readonly status: 'ok';
      readonly path: string;
      readonly sheets: readonly ImportSheetSummary[];
    }
  | {
      readonly status: 'canceled';
      readonly reason?: 'dirty' | 'path' | 'target-exists';
    }
  | {
      readonly status: 'blocked';
      readonly code: string;
      readonly message: string;
      readonly issues: readonly CheckIssue[];
    }
  | { readonly status: 'error'; readonly code: string | null; readonly message: string };
