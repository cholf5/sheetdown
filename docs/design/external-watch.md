# 外部改动的主动检测与行级 diff

> 状态：已实现（2026-12-17）。决策记录见 ADR-024。
> 实现：`apps/desktop/src/main/external-watch.ts`（只读监听 / 300ms 防抖 / 指纹基线）、
> `index.ts`（三种分支处置、写盘前后暂停与恢复、窗口聚焦补检、IPC）、
> `packages/workbook/src/external-diff-view.ts`（`ExternalDiffModel` 投影）、
> `packages/model/src/external-diff.ts`（纯类型）、
> `apps/ui/src/ExternalDiffDialog.tsx`（左右并排 diff）、`App.tsx`（横幅 / 标签标记）。
> 单测 `apps/desktop/test/external-watch.test.ts`、e2e `apps/desktop/e2e/external-watch.test.mjs`。

## 0. 结论先行

1. **只检测受管文件**：`index.sd` 与每张表的 `data.tsv` / `style.css` / `formula.tsv` /
   `meta.toml`；每个打开的 workbook 一个只读递归 `fs.watch`。事件走 **300ms 尾部防抖**；
   窗口重新聚焦也走同一条防抖入口补一次比较。
2. **检测是只读的**：`stat` / `readdir` / `watch` 只是发现"可能变了"，真正的语义判定仍是
   `Document.checkExternal()`（与保存冲突同一份 `diffSnapshots`），不写盘、不改 dirty / revision。
3. **三种情况**（`externalBranchFor`）：
   - 前台标签 + 干净 → **自动重新加载**（与手动「重新加载」同一条 `loadSession` +
     `replaceSession` 路径，撤销栈随新会话换掉），并给一条人话提示；
   - 后台标签 → **不自动加载**，只在标签上打标记；切过去后横幅给「查看差异」与「重新加载」；
   - 标签脏 → **永不自动加载**，打标记并提示「磁盘内容也变了」；保存仍走现有冲突三选。
4. **行级 diff**：`Document.externalDiff()` 复用 `reportOf()` / `diffSnapshots()` 的单元清单，
   只补变更块上下各 `EXTERNAL_DIFF_CONTEXT_LINES = 3` 行上下文；左右两侧是当前内存快照
   （ours）与磁盘（theirs）。打开 / 关闭面板不写盘、不改状态、不产生事务。
5. **自己保存不触发**：写盘 / 重载 / 调和 / 导入更新前 `suspend()` 监听、写完后 `resume()`
   重新计算受管文件指纹（`相对路径:size:mtimeNs`）作为新基线。写盘期间的事件被忽略，
   晚到事件也因指纹相等被挡下；操作失败（冲突 / 拦截 / 读失败）保留旧基线并补排比较。

## 1. 检测与防抖

- 指纹涵盖 workbook 根（`index.sd`）与每个非点开头子目录下的四个受管文件；
  文件删除 / 新增 sheet / 改写都让指纹变化。`.trash` 等点开头目录不监听、不计入。
- 事件先按路径过滤（`isManagedExternalTarget`）；无法判断文件名（`null`）时宁可多查一次。
- 防抖按标签做尾部防抖；窗口 `focus` 调用 `requestCheck` 走同一入口。
- 指纹与基线相等时直接跳过读盘判定；与旧基线不同才调 `checkExternal()`。
- `report.changes` 为空（只换了行尾 / `sd fmt` 等字节变化，或磁盘改回基线）→ 清掉旧标记，
  不重载、不提示。

## 2. 三种分支与状态

| 情况 | 动作 | 标记 / 提示 | 后续 |
| --- | --- | --- | --- |
| 前台 + 干净 | 自动重新加载 | 状态栏「已自动重新加载」 | 新会话干净、无标记；撤销栈清空（同手动重载） |
| 后台（干净 / 脏） | 不加载 | `TabInfo.externalChange = true`，标签显示 `!` | 切过去横幅带「查看差异」「重新加载」 |
| 脏（前台 / 后台） | 不加载 | 标签标记 + 横幅 + 状态栏「磁盘内容也变了」 | 保存撞现有冲突流程；冲突面板不变 |
| 自动重载失败 | 打标记 + 错误提示 | 状态栏说明原因 | 指纹刷新为当前磁盘，避免失败循环 |

- 标记保存在 `WorkbookSession.externalChange`，随 `WorkbookSnapshot.externalChange` 与
  `TabInfo.externalChange` 推给渲染层；`markExternalChange()` 只复制 payload 外壳，不重算网格。
- 保存成功 / 重载 / 调和 / 保留本地 / 导入更新成功后清标记；下载盘改回基线也清标记。

## 3. 行级 diff

- `Document.externalDiff()` 一次读盘、一次 `reportOf()`、一次投影；模型类型在
  `packages/model/src/external-diff.ts`。
- 变更行来自 `ExternalReport.changes` 的 `row` 单元（只对方改 `untouched` 或双方改 `conflicting`）；
  同一 sheet 的变更行按"上下文区间重叠或相邻"合并成块，每块写上行号 + 左右两侧文本。
- 上下文行从 ours / theirs 两份 `SheetSnapshot` 取同一行下标；`null` 表示这一边没有这一行，
  与空行（`[]`）区分。
- 非行级单元（样式 / 公式 / meta / 整表）沿用同一份变更清单，按单元展示左右两侧值。
- 面板只读；关闭后 `revision` / `dirty` / 事务计数不变。

## 4. 边界

- **不做三方合并**：保存时的冲突三选（重载 / 合并 / 覆盖）不变；主动检测只负责"告诉你变了"
  与"干净时帮你重新加载"。
- **不改格式**：不新增受管文件、不动 `spec/`。
- **已知限制**：
  - 自动重新加载在表形状改变时走与手动重载相同的网格重建，选区可能回到默认格；形状不变时保留选区。
  - 自己写盘的短暂暂停窗口内若恰好有外部并发写入，该次写入可能被并入新指纹；
    之后任何事件 / 窗口聚焦仍会通过 `checkExternal()` 与保存冲突闸门兜底。
  - `fs.watch` 在个别文件系统 / 权限下不可用时不崩，降级为只在窗口聚焦时补一次比较。
