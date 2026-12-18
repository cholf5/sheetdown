# 工作区：目录树与从树打开（第一半）

> 状态：已实现（2026-12-16）。决策记录见 ADR-020。
> 本轮只做「侧边栏目录树 + 从树打开」；`Ctrl+P` 快速打开见 [`quick-open.md`](quick-open.md)（ADR-021）。
> 跨工作簿搜索内容见 [`workspace-search.md`](workspace-search.md)（ADR-022）。
> 2026-12-17 追加工作区写操作（新建文件夹 / 新建空白 workbook / 重命名目录与 workbook）：
> 见本文 §12 与 ADR-025；删除（`.trash` 语义）仍不做。
> 2026-12-17 追加拖放打开（从外部拖 workbook 目录 / `index.sd` 进窗口）：见本文 §13 与 ADR-026。
> 2026-12-18 补充「工作区根目录本身是 workbook」的口径（根作为 workbook 叶子、索引 / 搜索 / 写操作防御）：见 §2、§4、§12 与 ADR-028。

## 1. 目标

真实项目里有几十到上百个 workbook（每个是一个目录，带 `index.sd`）。之前桌面壳只能一个
一个"打开"，看不到整个项目有什么。这一轮加一个**只读**的工作区视图：

- 选一个目录作为工作区，侧栏列出它下面（含子目录）的 workbook；
- 点树里的 workbook 等于按现有「打开」路径开标签；
- 磁盘变了能刷新，一个刷新按钮 + `fs.watch`。

**不做的**（下一单 / 明确不做）：

- `Ctrl+P` 快速打开、跨工作簿搜索；
- 在树里新建 / 重命名 / 删除文件夹（右键最小集之外的动作）；
- git 状态、文件内容编辑、任何写工作区文件的能力；
- 展开状态持久化（重启后树回到折叠，只恢复工作区根目录）；
- 深层新建目录的自动发现（见 §5）。

## 2. 工作区是什么

**工作区 = 一个目录**。它可以直接包含 workbook，也可以包含多层子目录，workbook 在任意深度。

**workbook 的判据只有一条**：目录里有 `index.sd`（且是文件）。是 workbook 的节点就是**叶子**：
点击打开标签，不再往下展开。不是 workbook 的目录才显示展开箭头。

**工作区根目录自己可以是 workbook**：根目录里有 `index.sd` 时，工作区就是这一个 workbook 本身。
`WorkspaceState` 带 `rootIsWorkbook: true` 且 `children: []`；树里只显示一个 workbook 叶子
（名称是根目录基名，如 `showcase`，带 `▦` 图标），不把内部的 sheet 子目录当普通文件夹列出来，
也不显示「（空）」。根 workbook 被删掉（或新增）`index.sd` 后，刷新 / 监听推送会把它退回普通目录列表
（或切换成 workbook 叶子）。

跳过规则（目录名）：

- `.git`
- `node_modules`
- 任何点开头的目录（这一条覆盖 `.trash` 和 `.git`；三条都写出来是为了规则可读、可测）
- 文件（除了 `index.sd` 的判据，其它文件都不进树）

跳过项**不会**被 stat / 读子项：目录大时也不会为 `.git` / `node_modules` 付代价。

## 3. 入口与持久化

- 文件菜单：「打开工作区…」（`workspace-open`），选目录。
- 侧栏工作区面板右上角的「…」也能打开同一个选择框；空状态 / 错误状态里还有「打开…」按钮。
- 最近用过的工作区记在 `userData/settings.json`：
  ```json
  {
    "version": 1,
    "locale": "zh-CN",
    "workspace": "C:\\work\\project",
    "recentWorkspaces": ["C:\\work\\project", "C:\\work\\other"]
  }
  ```
  - 原子写（临时文件 + rename），与 `recent-workbooks.json` 同一条纪律；
  - 读坏了（坏 JSON / 形状不对 / 不是绝对路径）当没有工作区，绝不阻止启动；
  - `workspace` 是上次打开的那个；`recentWorkspaces` 最新在前、上限 10、按平台大小写策略去重。
- **启动时自动恢复** `workspace`：只恢复目录树，**不自动打开任何 workbook**。启动后仍然停在
  欢迎 / 空状态。
- 选目录失败（不存在 / 是普通文件 / 读不了）时**不动**当前工作区：这次打开失败，已经展开的树
  原样留着。

## 4. 侧栏布局

侧栏上下的固定结构，两栏同时可见、各自滚动：

```
┌ sidebar ───────────────┐
│ workbook 标题 / 动作    │  （现状）
│ 表                     │  flex 1 1 38%，min-height 48px
│  · sheet 1             │
│  · sheet 2             │
├ 工作区 ─────── ↻  … ───┤
│ C:\work\project        │  路径一行，窄时省略
│ ▾ nested               │  flex 1 1 62%，min-height 64px
│   ▦ beta               │
│ ▸ plain                │
└────────────────────────┘
```

- 窄到 132px 时仍然两栏都在：路径 / 名字用省略号，不换行；箭头与图标固定 16px。
- 目录在前、workbook 在后；同组按名字码元序（与系统语言无关，结果稳定）。
- 每个节点都带 `data-testid="workspace-node-<相对路径>"`（相对路径用 `/` 分隔）与
  `data-workspace-path`；展开箭头、workbook 标签各有自己的 `workspace-toggle-*` /
  `workspace-open-*` testid。根目录本身是 workbook 时，根叶子的相对路径 testid 用根目录基名
  （`workspace-node-<根目录名>` / `workspace-open-<根目录名>`）。

## 5. 懒加载与刷新

- 打开工作区 / 启动恢复时只读**根目录一层**。每点开一个目录才读它的直接子项；读的时候显示
  「读取中…」，空目录显示「（空）」。
- `fs.watch(workspaceRoot, { recursive: true })`，**事件深度限制 2**（根的直接子项及再下一层），
  防抖 **300ms**。收到事件后主进程重新读根并把状态推给所有窗口；渲染层只重读**已经展开**的
  那几层，不会把整棵树重新扫一遍。
- 为什么是"事件深度"而不是 watch 的深度：Node 的 `fs.watch` 递归模式会把整棵子树都报上来，
  没有 depth 参数。我们对超过两层的事件直接忽略；更深的目录变化不保证自动出现，**手动刷新**。
- 监听失败（目录不可 watch / 权限不够 / 文件系统不支持递归）**不能让应用崩**：
  - 创建时抛异常 → `watching = false`；
  - 运行期 `error` 事件 → 停掉监听、`watching = false`；
  - 界面在树底显示「目录监听不可用；磁盘有变化时请点刷新」。
- 刷新按钮 / 右键「刷新」都走同一个入口：主进程重新探测根 + 重读根子项，渲染层重读已展开层。
  根是 workbook 时仍监听根目录：sheet 子目录内文件变化可能触发一次幂等刷新（树状态仍是根 workbook 叶子），
  不产生错误或怪异提示；`index.sd` 的删除 / 新增会让根在 workbook 叶子与普通目录列表之间切换。
- 最近工作区的记录在成功打开时写；刷新不会写任何东西。

## 6. 从树打开 workbook

点击 workbook 叶子走**现有的 `openDir`**：

- 按绝对路径去重（Windows / macOS 大小写不敏感，Linux 敏感；键与最近列表同一口径）。
  已经打开 → 激活那个标签（在别的窗口就先聚焦那个窗口），不重新加载、不丢未保存改动 / 撤销栈；
- 没打开 → `loadSession` 建会话、在当前窗口开新标签并激活；
- 两条路径都记入最近打开列表；
- 打开前再确认一次 `index.sd` 存在：树是几分钟前读的，期间目录可能被删 / 改名。目录没了
  给「这个 workbook 目录已经不在了」，并顺手刷新树；不是 workbook 给「缺少 index.sd」。

## 7. 右键菜单（最初的最小集）

- 刷新：重读工作区；
- 全部折叠：清空展开状态（再展开时重新读一遍，拿到最新内容）；
- 复制路径：把被右键节点的绝对路径写进系统剪贴板（主进程 `clipboard.writeText`）。

不做新建 / 重命名 / 删除文件夹、不做"在文件管理器中显示"、不做 git 操作。
（2026-12-17 追加：新建文件夹 / 新建 workbook / 重命名已落地，见 §12；原有三项顺序与分组保持不变。）

## 8. 空状态与错误

| 状态 | 界面 |
| --- | --- |
| 没有工作区 | 「还没有打开工作区。」+ 一句说明 +「打开…」 |
| 目录不存在 | 「工作区目录不存在：{path}」+「打开…」 |
| 不是目录 | 「这个路径不是目录：{path}」+「打开…」 |
| 读不了 | 「读不了这个目录：{path}」+「打开…」 |
| 子目录读失败 | 该目录下面一句红色错误，其它节点照常可用 |
| 选目录失败 | 面板顶部一行 `role="alert"` 的错误；当前工作区不变 |
| 监听不可用 | 树底一行提示；刷新仍然可用 |

## 9. IPC 面

频道名见 `apps/desktop/src/shared/ipc.ts`：

```
getWorkspace()                         → WorkspaceState { path, status, children, watching }
pickWorkspace()                        → WorkspacePickOutcome
listWorkspaceChildren(dir)             → WorkspaceChildrenOutcome（只允许工作区之内）
openWorkspaceWorkbook(dir)             → WorkspaceOpenBookOutcome（复用 openDir）
copyWorkspacePath(path)                → boolean
createWorkspaceFolder(parentDir, name) → WorkspaceCreateOutcome
createWorkspaceWorkbook(parentDir, name) → WorkspaceCreateOutcome
renameWorkspaceEntry(target, newName)  → WorkspaceRenameOutcome
workspaceChanged (推送)                 → WorkspaceState
```

- 渲染层不碰 fs，也不认识 `index.sd`：节点上的 `isWorkbook` 由主进程算好。
- `listWorkspaceChildren` 拒绝工作区之外的路径（`code: 'outside'`），避免变成任意目录浏览接口。
- 工作区是**应用级**的（住在 userData 设置里）：所有窗口看到同一棵树；一个窗口打开 workbook，
  另一个窗口如果已经开着同一目录，会走既有的"激活已有标签"路径。

## 10. 读取路径与性能

- 读取路径（打开 / 刷新 / 目录树列表 / 监听）只做 `readdir` / `stat` / `watch`：不碰 git、不改格式；
  唯一的写操作是 §12 明确列出的三个动作。
- 启动代价只有根目录一层：`readdir` + 每个子目录一次 `stat index.sd`（并发 16）。
  一百个 workbook 是"一次目录读 + 一百次 stat"，不会在启动时遍历整棵子树。
- 目录很大时靠懒加载：没点开的目录不读、不 stat 子项；跳过项连 stat 都不做。
- 树只在内存里（渲染层）保存展开状态与每层结果；关窗即丢。没有额外持久化。

## 11. 验收与测试

- 单测（`apps/desktop/test/workspace.test.ts`）：树构建、跳过规则、workbook 识别、路径判重、
  监听深度过滤、真实目录的一层读取、服务只允许工作区之内。
- 设置单测（`apps/desktop/test/settings.test.ts`）：工作区原子写、最近列表去重 / 上限、
  坏条目丢弃、`setLocale` 不丢工作区。
- e2e（`apps/desktop/e2e/workspace.test.mjs`）：
  1. 打开含嵌套目录的工作区 → 预期节点在、跳过项不在、懒加载未展开看不到子项；
  2. 展开目录 → 点 workbook 开标签且内容对；同一路径再点不重复开；
  3. 运行中在磁盘新建 workbook 目录 → 刷新后出现；
  4. 选普通文件 / 不存在的路径 → 明确报错，仍能继续打开好目录；
  5. 重启后自动恢复工作区，但不自动打开 workbook。
- 本机验证只跑 Windows；e2e 只跑相关文件（workspace + 涉及侧栏布局的 tabs / 最近列表）。
- 写操作追加的测试：`test/workspace-ops.test.ts`（名字校验、越界 / 已存在 / 脏 workbook 拒绝）、
  `test/recent.test.ts` 与 `test/workspace-index.test.ts`（改名后的最近列表 / 索引同步函数）、
  `e2e/workspace-mutations.test.mjs`（新建文件夹 / workbook、名字已存在拒绝、改普通目录、
  改已打开的干净 workbook 后仍能保存到新路径、脏 workbook 拒绝且磁盘零变化，全部直读磁盘）。
- 根 workbook 追加的测试（ADR-028）：`test/workspace.test.ts`（`rootIsWorkbook` 状态、不列 sheet 子目录、
  删除 / 加回 `index.sd` 在 workbook 叶子与普通目录树之间切换）、`test/workspace-index.test.ts`
  （根 workbook 只收录自身一条且 `relative` / `name` 用根目录基名；删除 `index.sd` 后重建退回普通遍历）、
  `test/workspace-search.test.ts`（根 workbook 命中、`workbookRelative` 为基名、`workbookPath` 为根路径）、
  `test/workspace-ops.test.ts`（根 workbook / 嵌套 workbook 内部新建与改名被 `inside-workbook` 拒绝）、
  `e2e/workspace.test.mjs`（根 workbook 树/右键/开标签、删 `index.sd` 退回普通树）、
  `e2e/quick-open.test.mjs` 与 `e2e/workspace-search.test.mjs`（根 workbook 命中、展示可读、打开/跳转）。

## 12. 工作区写操作：新建文件夹 / 新建 workbook / 重命名（2026-12-17）

右键菜单在原有三项（刷新 / 全部折叠 / 复制路径）之后追加一组：

- 目录节点 / 空白处（根）：新建文件夹、新建 workbook；
- 目录节点（非根）：新建文件夹、新建 workbook、重命名；
- 非根 workbook 叶子：重命名；
- 空白处与根不提供重命名（工作区根不通过树改名）。
- 根目录本身是 workbook 时，根叶子与树背景（`rootNode`）都只提供刷新 / 全部折叠 / 复制路径：
  不提供新建文件夹、新建 workbook 或重命名；主进程 `workspace-ops` 对任何位于 workbook 内部
  （含根 workbook 与其 sheet 子目录）的新建 / 重命名一律以 `inside-workbook` 拒绝。

所有动作都走模态名字输入框（Enter 确认，Esc 取消，失败原因留在框里）；成功后树立即刷新，
新建时自动展开父目录。所有写操作在 `apps/desktop/src/main/workspace-ops.ts` 里先校验再动盘：

1. **只在工作区根以内**：`path.resolve` 后用 `isInsideWorkspace` 按路径段校验，越界 / 改根自己一律拒。
2. **不跟符号链**：从根往下逐段 `lstat`；路径上（或目标自己）出现符号链接直接拒。
3. **名字校验**复用导入目录的 `directoryNameProblem`，再拒掉树会跳过的名字（如 `node_modules`）；
   非法名 / 目标已存在（文件、目录、空目录都算）在写第一个字节前就拒。
4. **新建文件夹**：`mkdir` 只建一层；**新建 workbook**：复用 `createWorkbookDir` → `writeWorkbook({ sheets: [] })`，
   只产生 `index.sd`（`version = 2`），桌面壳不手写字节；建完不自动开标签，刷新树即可看到。
5. **重命名**：
   - 被改目标（或它下面）开着任意脏 workbook → 拒（`dirty`），磁盘零变化，提示先保存；
   - 打开的干净 workbook → 磁盘目录改名后，用新路径 `loadSession` 准备新会话，
     保留同一个 `tabId` 与窗口内标签顺序，`replaceSession` 换掉会话，所以标签标题 / `dir` 跟着改、
     不用关开；保存自然写到新路径。外部改动监听在改名窗口期暂停并改挂新目录；
   - 最近列表 `recent.renamePath` 与快速打开索引 `workspaceIndex.renamePath` 同步改前缀
     （目录改名带动下面所有 workbook 路径）；随后刷新菜单 / 推送最近列表，并广播新树状态。
6. **失败回滚**：先完成全部校验再做原子 `rename`；改名之后若新会话加载或最近列表写盘失败，
   把目录 `rename` 回旧名，标签 / 树 / 索引保持原样。提交阶段只有同步状态更新。
7. **删除不做**：`.trash` 语义与 workbook 内部的 sheet 删除不同，另开一单。

## 13. 拖放打开（2026-12-17）

从系统文件管理器把路径拖进窗口直接打开；只读启动，不写盘、不碰工作区以外的文件。

### 13.1 分类口径

| 拖进来的路径 | 分类 | 行为 |
| --- | --- | --- |
| 含 `index.sd`（是文件）的目录 | `workbook`（`dir`） | 按现有 `openDir` 打开标签（绝对路径去重、记最近列表） |
| `index.sd` 文件 | `workbook`（`index`） | 打开它所在的目录，同上 |
| 没有 `index.sd` 的目录，**在当前工作区里** | `workspace-dir` | 不打开；提示「这是一个目录，不是 workbook：{name}」 |
| 没有 `index.sd` 的目录，**不在当前工作区里** | `no-workbook` | 不打开；提示「这个目录里没有 workbook：{name}」 |
| 普通文件（非 `index.sd`） | `file` | 点名拒绝：「只能打开 workbook 目录或 index.sd，不能打开文件：{name}」 |
| 路径不存在 / 读不了 | `missing` / `unreadable` | 明确提示，不崩溃 |

- 分类只 `stat` 与检查 `index.sd` 是否文件（与工作区树同一判据 `isWorkbookDir`），不读受管文件内容、不写盘。
- 空字符串不算 cwd（按不存在处理）；Windows / macOS 上 `Index.SD` 大小写不敏感地认作 `index.sd`。
- 选中之后走的是与菜单 / 目录树完全相同的 `openDir`：已有标签只激活不重开，未打开则新建标签并记入最近列表。

### 13.2 多路径与上限

- 按拖入顺序逐个分类，**命中第一个可打开项就停**；后面的路径不再检查、不打开。
- 最多检查 `DROPPED_PATHS_LIMIT = 20` 个路径；第 21 个及以后一律忽略。
- 其余路径忽略时在提示里说清：「其余 N 个路径已忽略」；被上限截断时再补「只检查了前 20 个路径（共 M 个）」。
- 一个都不可打开时，按**第一个**检查过的路径给出上面的具体提示，同样补上忽略 / 上限说明。

### 13.3 界面与入口

- 渲染层在 window 捕获阶段监听 `dragenter` / `dragover` / `dragleave` / `drop`，只处理 `dataTransfer` 带 `Files` 的外部拖入；树内 / 网格内的拖拽（不带 `Files`）一概不碰。
- `dragover` / `drop` 一律 `preventDefault()`：既允许 drop，也挡掉 Electron 默认「把文件拖进窗口就导航到 file://」。
- 拖到窗口上时显示覆盖层（`data-testid="drop-overlay"`，文案「松开打开」，`pointer-events: none` 不挡操作）；离开或放下后收起。
- 路径由 preload 的 `pathForFile(file)` 用 `webUtils.getPathForFile` 解析，再交给主进程 `openDropped(paths)`；渲染层不碰 fs。

### 13.4 IPC 与测试钩子

```
pathForFile(file)         preload 本地函数（无 IPC）：webUtils.getPathForFile；合成 File 返回空串
openDropped(paths)        → DroppedOpenOutcome（产品通道 sheetdown:drop-open）
openDroppedPaths?(paths)  → DroppedOpenOutcome（仅 e2e；sheetdown:e2e-dropped-paths）
```

- `openDropped` 与 `openDroppedPaths` 在**主进程共用同一个函数** `openDroppedPathsIn`（分类 → `openDir` → 推 `notice`），测试不走旁路。
- `openDroppedPaths` 是**只给 e2e 的钩子**：Playwright 造不出带本地路径的 `File`，没法通过真实 drop 事件拿到本地路径。
  主进程只在 `SHEETDOWN_E2E=1` 时注册 `sheetdown:e2e-dropped-paths` 并让 `sheetdown:e2e-mode` 同步返回 true；
  preload 只在同一开关下把 `openDroppedPaths` 挂到 `window.sheetdown`。打包产物正常启动时这个属性不存在、对应 IPC 也没有处理器
  （`e2e-mode.test.mjs` 断言产品模式为 `undefined`、e2e 模式为 `function`）。
- 真实验收边界：自动化只验分类 / 去重 / 覆盖层 / 提示；**真实 OS 拖放的 `File` → 本地路径**依赖 Electron
  `webUtils.getPathForFile`，e2e 无法合成，只能手工验证（拖一个真实目录 / `index.sd` / 普通文件进窗口）。

### 13.5 测试

- 单测 `apps/desktop/test/dropped-paths.test.ts`：路径分类（workbook 目录 / `index.sd` / 普通文件 / 不存在 / 工作区内外的普通目录 /
  同名目录 / 大小写）、多路径取第一个可打开项且命中即停、上限 20（第 21 个不检查、第 20 个可打开）、忽略与上限提示文案。
- e2e `apps/desktop/e2e/drop-open.test.mjs`：拖 workbook 目录开标签 + 重复 / 拖 `index.sd` 不重开 + 记最近列表；
  普通文件点名拒绝 + 工作区内 / 外无 `index.sd` 目录分别提示；不存在路径不崩且之后仍能打开；多路径只开第一个并提示忽略数；
  `dragover` 出现覆盖层（「松开打开」、`pointer-events: none`）、`dragleave` 与 `drop` 收起。