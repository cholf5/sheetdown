# 多标签页（一个窗口里的多份 workbook）

> 状态：已实现（2026-12-16）。决策记录见 ADR-018；它取代 ADR-008 第 3 条"新建替换当前窗口、
> 打开另开窗口"那一整段。

## 1. 目标

原版有"大表多标签"的用法：一个窗口里同时挂着几张工作簿，来回切。之前桌面壳是
**一个窗口一个 workbook**，打开 / 导入都另开窗口，新建直接替换当前文档。

这一轮改成：**一个窗口 = 一个标签栏**。打开、导入、新建都进当前窗口的新标签；
已经打开的 workbook 再"打开"只激活已有标签，不重复加载。

明确不做（下一轮再谈）：

- 标签拖拽排序、标签分组；
- 会话持久化（重启恢复上次的标签）；
- 多窗口 + 标签混合（窗口之间不能把标签拖过去）。

## 2. 归属：会话在主进程，标签栏是渲染层的视图

| 东西 | 归谁 | 为什么 |
| --- | --- | --- |
| `WorkbookSession`（Document、baseline、dirty、撤销栈、诊断缓存、payload） | 主进程 `Map<tabId, WorkbookSession>` | 唯一事实源。渲染层连 codec 都不认识，不能成为第二份文档状态 |
| 标签顺序、活动标签 | 主进程（按窗口） | 菜单 / 快捷键 / 关窗守卫都要知道"活动的是哪张"，这些都在主进程 |
| 标签栏 UI、每标签的视图状态（选区、筛选、加列宽度、冲突面板） | 渲染层，按 `tabId` 分开存 | 这些是"看哪一格 / 筛哪些行"，不是文档事实；主进程不需要为它跑引擎 |

**没有"当前 session"这种隐式状态**：主进程里凡是碰工作簿的入口都先拿 `tabId`。
`sessionOf(win)` 这种按窗口取会话的写法已经删掉，只剩 `sessionOfTab(tabId)`。
渲染层也拿不到"帮我作用于当前文档"的 API——每个方法都显式传 `tabId`。

`tabId` 是主进程生成的 UUID 串，只在本次进程内有效；它不出现在 workbook 目录、不进磁盘。

## 3. IPC 形状

频道名见 `apps/desktop/src/shared/ipc.ts`。两类：

**带 `tabId` 的工作簿操作**（第一个参数永远是 `tabId`）：

```
getSnapshot(tabId)
reload(tabId)
apply(tabId, transaction)
undo(tabId) / redo(tabId)
save(tabId)
review(tabId)
resolveMerge(tabId, choices) / resolveReload(tabId) / resolveKeepMine(tabId)
exportXlsx(tabId)
getImportReport(tabId)
```

`tabId` 认不出来（标签已经关了）时统一返回 `error.noWorkbook` 形状的结果，不猜一个会话。

**标签本身**：

```
getTabs()            → TabList { tabs: TabInfo[], activeId }
switchTab(tabId)     → TabList            （同时会把该标签的快照推送过去）
closeTab(tabId)      → CloseTabOutcome    （脏守卫在主进程；取消则什么都不变）
newWorkbook() / open() / openRecent(path) / importConfirm(...) → 结果里带 tabId
tabsChanged (推送)    → TabList            （开 / 关 / 切 / 标题名或脏标记变化）
snapshotChanged (推送)→ { tabId, snapshot }（只推**活动标签**的快照）
```

`TabInfo = { id, dir, title, dirty }`。`title` 是目录名（与窗口标题同口径），`dirty` 是
`dirtyUnits().length > 0`，不是渲染层自己猜的。

**好处的代价**：渲染层每次动作都要带上它正在显示的那个 `tabId`。如果用户点完按钮、
主进程还没回，又切到了别的标签，渲染层拿回来的结果属于旧标签——所有"应用结果"的地方
都先比对 `tabId`，对不上就丢掉（新标签的快照会由推送补上）。

**视图状态同步**（菜单 enabled 判据）也带 `tabId`：`setViewState({ tabId, sheet, selectionRow, … })`。
主进程只认活动标签那一份，别的直接忽略。

## 4. 切标签时引擎怎么换文档

切标签与切 sheet 走**同一条投影路径**：`App` 的 `snapshot` 换掉 → `toGrid` 重算 →
适配器 `project(grid)`：

- `projectionKey` 变了（表名 / 行数 / 列数 / 冻结 / 草稿区不同）→ `rebuild()`：dispose 旧工作簿、
  `createWorkbook` 新的一份、`baseline` 重置、引擎 undo 栈清空、`applyPendingSelection`；
- key 相同（两张表同名同形状）→ `sync()`：只把变了的值 / 样式 / 公式写进引擎，`muted`
  期间不产生事务。

两条路都**不会**：

- 发 `apply` 事务（值变事件在 `muted` / `baseline` 重置之后才可能被看到，diff 为空）；
- 改 dirty（dirty 来自 `Document.dirtyUnits()`，只有事务会动它）；
- 进撤销栈（引擎栈重建时清空，主进程栈只在事务 / undo / redo 时动）。

切标签前渲染层会把公式栏的草稿丢掉（不提交、不写盘）；正在进行的"公式栏跨表点选"
会先 `endSheetPick()` 再切，避免把引用插到另一张工作簿的活动表上。

## 5. 状态怎么分

每个 `tabId` 一个 `TabViewState`（渲染层内存里，关标签即丢）：

```ts
interface TabViewState {
  sheet: string | null;                                  // 当前表（目录名）
  selection: { row: number; col: number } | null;        // 选区左上格（0 起算）
  filters: Record<string, readonly ColumnFilter[]>;      // 每张表自己的筛选条件
  draftColumns: Record<string, number>;                  // "加列"拓出来的宽度（视图状态）
  conflict: { unit… } | null;                            // 冲突面板（见下）
}
```

| 状态 | 归属 | 切标签的行为 |
| --- | --- | --- |
| 撤销 / 重做栈 | 每个 `WorkbookSession` 一个 | 各是各的；A 的栈不会被 B 看到 |
| dirty / revision / baseline | `Document`（每标签一个） | 各是各的 |
| 诊断（磁盘 / 内存） | `WorkbookSession.payload` | 每标签自己那份缓存，后台标签的防抖刷新只更新自己的 payload |
| 筛选条件 | 渲染层，`tabId → sheet → 条件` | 切回来恢复；同名表在不同 workbook 里互不串 |
| 选区 | 渲染层 + 适配器 | 切回来**恢复选区**（`selectCellAfterRebuild`，重建 / 同步后落到该格）。只恢复左上格，不恢复整个矩形 |
| 冲突面板 | 渲染层，按 `tabId` 存 | 切走时收起、切回时恢复条目 / 已选项 / 错误；二次确认框与"正在提交"状态不恢复 |
| 公式栏草稿 | 不保存 | 切标签即放弃（不提交）；状态栏说一句"草稿已放弃" |
| 查找 / 替换 | 不按标签保存 | 浮条保留查询词，但命中按新网格重算（`sourceGrid` 判据） |
| "加列"宽度 | 渲染层，按标签 | 与筛选同口径 |

**没做到的**：选区只恢复左上格；整块拖选、滚动位置、列宽拖拽中的临时状态都不恢复。
这是有意的——恢复更多就得把引擎的选区 / 滚动服务也做成每标签一份，收益不值这个复杂度。
写在这里，不假装。

## 6. 窗口标题与关闭语义

- **窗口标题**始终跟**活动标签**：`<目录名> — Sheetdown`，有未保存改动时 `<目录名> • — Sheetdown`。
  标记的唯一来源是那份会话的 `dirtyUnits()`；后台标签脏不会改窗口标题。
- **标签栏**每个脏标签自己带 ` •`（`TabInfo.dirty`），活动标签高亮，不做未读 / 提示点。
- **关单个标签**：该标签脏 → 确认框（`<标题> 还有 N 处未保存的改动。关掉标签会丢掉它们。`），
  取消则标签、会话、快照一个都不动。关掉活动标签 → 激活右邻；没有右邻取左邻；最后一个关掉 → 空状态。
- **关窗口**：把所有**脏标签**列进同一个确认框（`以下工作簿还有未保存的改动：A（3 处）、B（1 处）。`），
  一次确认才关；取消则一个标签都不关。以前只看当前一个，现在是全查。
- **退出**（菜单 / Cmd+Q / 系统关闭）：走的是同一条 `close` 事件，所以同样会列出所有脏标签。
- **重新加载**只作用于**活动标签**，脏守卫也只问这一个（它不碰别的标签）。
- **导入**不再另开窗口：导出的新目录在当前窗口开成新标签并激活，原标签原样留着。
  导入丢弃报告按目录记，标签激活后由渲染层取一次（取完即删）。

## 7. 打开去重

`openDir(dir)` 先按绝对路径查 `tabByDir`：

- 已打开 → 激活那个标签（如果它在别的窗口，先聚焦那个窗口），更新最近列表，返回同一个 `tabId`；
- 没打开 → `loadSession` 建新会话、开新标签、激活。

所以同一个目录永远不会有两个标签。新建 / 导入写出来的目录名如果已经被打开，也会走到
"激活"，但两条路径写盘前都会拒绝非空目录，不会出现"标签显示旧内容、磁盘是新内容"。

## 8. 内存代价

每个打开的标签都完整持有一份：

- `Document` 的快照 + baseline（单元格矩阵，最大的那块；400–500 MB 的极限大表就是它）；
- 撤销 / 重做快照栈（最多 100 条、估算 64 MiB，超出丢最旧）；
- 内存诊断缓存（按表）+ 一份 IPC payload（`sheets` / `styles` 的纯值拷贝）。

所以 n 个标签的常驻内存大致是 n × 单本的量级，**没有跨标签共享、也没有 LRU 驱逐**。
本轮的取舍是：标签是用户显式打开的——开一张 400 MB 的表然后再开一张，就是两份 400 MB；
想省内存就关掉标签（关标签会 `unbind` 诊断、释放会话）。

不做的：把后台标签的快照换出到磁盘、或只保留一份"当前活动文档"的共享缓存。
前者会把"切回来等于重新打开"（慢且丢撤销栈），后者在脏标签之间同步会引入第二套合并逻辑。

## 9. 边界与不变量

1. **任何碰工作簿的 IPC 都带 `tabId`**。`tabId` 找不到 → 报错，不落到"当前会话"。
2. 主进程不保存"哪个窗口有哪个 session"以外的隐式选择；窗口只保存标签顺序与活动标签。
3. 后台标签的诊断刷新不推快照；只更新自己的 payload，切回来时发的是最新那份。
4. 引擎在切标签时不发事务、不改 dirty、不进撤销栈；切回来恢复选区左上格与筛选。
5. 脏守卫看**所有**标签（关窗）或**该标签**（关标签 / 重新加载 / 新建不参与守卫）。
6. 关掉的标签从 `Map` 里删除，`tabByDir` 同步清掉；再打开同一个目录是一条新会话、新撤销栈。
