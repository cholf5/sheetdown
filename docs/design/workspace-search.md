# 跨 workbook 内容搜索（工作区导航第三半）

> 状态：已实现（2026-12-16）。决策记录见 ADR-022。
> 工作区树见 [`workspace.md`](workspace.md)（ADR-020），快速打开见 [`quick-open.md`](quick-open.md)（ADR-021）。

## 1. 目标

一个工作区里有几十到上百个 workbook。要回答"**哪个 workbook / sheet / 格子**里有这个关键字"，
只能逐个打开太慢。`Ctrl/Cmd+Shift+F` 打开一个搜索面板：

- 搜整个工作区（不只是已打开的 workbook）；
- 搜每张 sheet 的 `data.tsv` 单元格文本（含表头行）与 `formula.tsv` 的公式源；
- 结果按相对路径 / sheet / 坐标 / 片段显示，命中高亮；点一条直接开 workbook、切 sheet、选格子。

**明确不做**：

- 不做正则。正则的灾难性回溯护栏本身是一个大问题，需要时另开一单。
- 不做替换、不做跨文件批量修改：搜索是只读的。
- v1 **只读磁盘**，不读已打开标签的内存快照——未保存的改动可能搜不到，面板上明写。
  （下一步才考虑"已打开标签用内存快照"。）
- 不改格式、不动 `spec/`、不新增依赖。

## 2. 搜什么

- workbook 的判据与目录树 / 快速打开一致：目录里有 `index.sd`（是文件）。
- **工作区根目录本身是 workbook** 时同样收录（`buildWorkspaceIndex` 先判根再遍历）：只搜这一个
  workbook 的 sheet 子目录；命中里的 `workbookRelative` 是根目录基名（如 `showcase`），
  `workbookPath` 是根绝对路径。结果展示为 `根目录名 · sheet · 坐标`，跳过文件展示为
  `根目录名/sheet/data.tsv`，不会出现空白路径或开头的 `/`；跳转仍以 `workbookPath` 为准。
- sheet 的判据与 spec 01 一致：workbook 的直接子目录里有 `data.tsv`（是文件）。
- 值：`data.tsv` 解析后的每个单元格文本；第一行（表头）也参与搜索。
- 公式：`formula.tsv` 解析出的公式源（带 `=` 的原文）。同一个格子可以同时有值命中与公式命中，
  结果里用 `kind: 'value' | 'formula'` 区分。
- 解析走 `@sheetdown/codec` 的 `parseTsv` / `parseFormulaTsv`：主进程是唯一读文件的地方，
  渲染层不认识 TSV。

## 3. 调度与取消

搜索在**主进程**跑（`apps/desktop/src/main/workspace-search.ts`），渲染层只发请求、收结果：

1. 输入 / 选项变化后防抖 **250ms**（`WORKSPACE_SEARCH_DEBOUNCE_MS`）才发请求。
2. 每次请求带一个渲染层生成的随机 `requestId`；同一时间只跑一个搜索。
   新请求一来，旧请求立刻被标成 aborted：
   - 旧搜索在下一个 workbook / sheet / 让出点返回 `canceled`，**不带部分结果**；
   - 旧搜索不再推送任何批次；
   - 渲染层只接受 `requestId` 对得上的推送与最终结论，迟到的结果不会把新结果覆盖掉。
3. 关面板、清空关键字也会取消当前请求。
4. 每处理完一张 sheet 推一批命中、每处理完一个 workbook 让出一次事件循环：
   首批结果不必等整个工作区读完，主进程也不会被大工作区闷住而收不到取消。

## 4. 匹配规则

只有两个选项：

- **区分大小写**：默认不区分，按 `toLowerCase()` 折叠后比较（不做 locale 特判）；
- **整格匹配**：整个单元格文本必须等于关键字（同样受大小写选项约束）。

匹配实现是一次 `indexOf` / 一次全串比较，**没有正则**、没有回溯。空关键字不搜索。

## 5. 结果、上限与明示

一条结果：

```
相对路径 / sheet / 坐标(A1) / 命中片段（高亮）
kind: value | formula
```

`row` / `column` 是 0 起算（选中格子直接用），`coordinate` 另给 A1 记法。

上限三条，都必须在界面上说清楚：

| 上限 | 默认 | 行为 |
| --- | --- | --- |
| 结果条数 | 500 | 收到第 501 条时截断，只返回前 500 条，显示"还有更多，请细化关键字" |
| 单个文件大小 | 16 MB | 跳过该文件，在结果区逐个点名（`workbook/sheet/data.tsv · 超过 16 MB`） |
| workbook 数量 | 5000 | 只搜前 5000 个（枚举与快速打开同一份上限），显示"只搜索了前 5000 个" |

被跳过的文件（太大或读不了）进入 `skipped` 列表，在结果区点名；不会静默丢。

## 6. 缓存与它会被什么骗

- 按 **`mtimeMs + size`** 认文件：签名没变就复用上次解析出的可搜索文本（值行 / 公式源），
  不再读盘、不再解析。
- 缓存是进程内 LRU，按字符数封顶（默认 32M 字符），关应用即丢，不落盘。
- **它会被"保时间戳同步"骗**：同步工具只改内容、同时保留 mtime 且文件大小不变时，签名看起来没变，
  这里会继续用旧内容，直到下一次真正的改动。这是缓存换速度的代价；面板上"搜的是磁盘内容"
  的提示也顺带提醒了"看到的可能不是最新"。
- 另一个**无解**的边界：磁盘上确实还没保存的界面改动，搜不到。v1 明确只读磁盘，
  下一步才做"已打开标签用内存快照"。

## 7. 点击跳转

点击一条结果：

1. 走与目录树 / 快速打开相同的 `openWorkspaceWorkbook`：按绝对路径去重；已打开则激活原标签，
   不重新加载、不丢未保存改动 / 撤销栈。
2. 打开结果里已经带着目标快照；如果目标标签与快照还没就位（新标签要经过
   `tabsChanged` → `snapshotChanged` 两跳），先把"要切到哪张表、选哪一格"记在
   `pendingSearchJumpRef` 里，等活动标签与快照都对上再落。
3. 切到 sheet（快照里的 `dir` 身份）并选中格子；sheet 不存在时状态栏说清楚、不跳。

跳转是**视图动作**：不产生事务、不改 dirty、不进撤销栈。

## 8. 界面与无障碍

- 面板是模态浮层：输入框自动聚焦；`↑↓` 移动、`Enter` 打开、`Esc` 关闭；
- 选项是两个复选框：区分大小写、整格匹配；
- 底部常驻"搜的是磁盘内容，未保存的改动可能搜不到"；
- 状态：空查询（怎么用）、搜索中、空工作区、无命中、错误、截断、跳过文件；
- 所有控件带 `data-testid`（`workspace-search`、`workspace-search-input`、
  `workspace-search-case`、`workspace-search-whole`、`workspace-search-hit-<n>`、
  `workspace-search-none`、`workspace-search-empty-workspace`、`workspace-search-truncated`、
  `workspace-search-skipped` …）；中英两套词表。

## 9. IPC 面

```
searchWorkspace(request)      → WorkspaceSearchResult
cancelWorkspaceSearch(id)     → void
workspaceSearchProgress (推送) → { requestId, hits, scannedWorkbooks, scannedFiles }
```

- `WorkspaceSearchRequest`：`requestId / query / caseSensitive / wholeCell`。
- `WorkspaceSearchResult`：命中、条数、`truncated` / `scanTruncated`、计数、`skipped`、人话消息。
- 推送只发给**发起搜索的窗口**；`canceled` 的结论不带命中。
- 渲染层没有 `fs` / 任意频道入口；主进程是唯一读盘者。

## 10. 性能

- 索引 / 枚举沿用 `buildWorkspaceIndex`：逐层 `readdir`，跳过 `.git` / `node_modules` / 点开头目录。
- 每个 workbook 只在搜索时读它自己的 `data.tsv` / `formula.tsv`；workbook 是叶子，不往里面递归找别的东西。
- 缓存命中时只付 `stat` 的钱；一次搜索在"上百个 workbook、文件不大"的工作区里
  首批结果在首个 workbook 处理完就出现。
- 主进程每个 sheet / workbook 让出事件循环：取消、其它 IPC、窗口重绘都还能跑。

## 11. 验收与测试

- 单测（`apps/desktop/test/workspace-search.test.ts`）：
  匹配（大小写 / 整格）、片段截取与高亮（含代理对、省略号）、结果上限与截断、
  文件大小跳过与点名、新查询取消旧查询且旧结果不污染、缓存按签名失效、空工作区 / 无工作区 / 空查询、
  根目录本身是 workbook（命中且 `workbookRelative` 为根目录基名、`workbookPath` 为根绝对路径）。
- e2e（`apps/desktop/e2e/workspace-search.test.mjs`，5 条）：
  1. 两个 workbook 都含某词 → 搜出 3 条、分别点击能跳到 `alpha!B2` 与 `beta!B3`；
  2. 区分大小写开关让命中数从 3 变 2；搜不到时有人话；
  3. 520 个命中 → 只列 500、出现截断文案，`Esc` 能关面板、应用不卡死；
  4. 没有工作区只给状态栏提示；空工作区给"还没有 workbook"；
  5. 工作区根本身是 workbook → 搜索命中、路径展示是根目录名不空白、点击跳到对应 sheet / 格子。
- 本机只验 Windows；`npm run verify` 全绿；e2e 只跑 `workspace-search.test.mjs`（必要时连同
  workspace / quick-open 回归）。
