# 工作区：目录树与从树打开（第一半）

> 状态：已实现（2026-12-16）。决策记录见 ADR-020。
> 本轮只做「侧边栏目录树 + 从树打开」；`Ctrl+P` 快速打开见 [`quick-open.md`](quick-open.md)（ADR-021）。
> 跨工作簿搜索内容见 [`workspace-search.md`](workspace-search.md)（ADR-022）。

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
  `workspace-open-*` testid。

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
- 最近工作区的记录在成功打开时写；刷新不会写任何东西。

## 6. 从树打开 workbook

点击 workbook 叶子走**现有的 `openDir`**：

- 按绝对路径去重（Windows / macOS 大小写不敏感，Linux 敏感；键与最近列表同一口径）。
  已经打开 → 激活那个标签（在别的窗口就先聚焦那个窗口），不重新加载、不丢未保存改动 / 撤销栈；
- 没打开 → `loadSession` 建会话、在当前窗口开新标签并激活；
- 两条路径都记入最近打开列表；
- 打开前再确认一次 `index.sd` 存在：树是几分钟前读的，期间目录可能被删 / 改名。目录没了
  给「这个 workbook 目录已经不在了」，并顺手刷新树；不是 workbook 给「缺少 index.sd」。

## 7. 右键菜单（最小集）

- 刷新：重读工作区；
- 全部折叠：清空展开状态（再展开时重新读一遍，拿到最新内容）；
- 复制路径：把被右键节点的绝对路径写进系统剪贴板（主进程 `clipboard.writeText`）。

不做新建 / 重命名 / 删除文件夹、不做"在文件管理器中显示"、不做 git 操作。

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
workspaceChanged (推送)                 → WorkspaceState
```

- 渲染层不碰 fs，也不认识 `index.sd`：节点上的 `isWorkbook` 由主进程算好。
- `listWorkspaceChildren` 拒绝工作区之外的路径（`code: 'outside'`），避免变成任意目录浏览接口。
- 工作区是**应用级**的（住在 userData 设置里）：所有窗口看到同一棵树；一个窗口打开 workbook，
  另一个窗口如果已经开着同一目录，会走既有的"激活已有标签"路径。

## 10. 只读与性能

- 侧栏只做 `readdir` / `stat` / `watch`：不写工作区里的任何文件、不碰 git、不改格式。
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
