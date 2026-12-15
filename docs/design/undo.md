# 撤销 / 重做设计（统一撤销口径）

> 状态：已实现（2026-12-15）。对应 [ADR-012](../decisions.md)、`apps/desktop/src/main/history.ts`、
> `Document.restoreSnapshot`。读者：作者与实现者。
>
> **一句话口径：每个用户动作都能被 `Ctrl/Cmd+Z` 撤回；主进程持有唯一的快照栈，引擎自带的
> undo 栈始终保持为空；普通保存不清空历史。**

## 1. 栈归谁

- **唯一栈在主进程**：每个 `WorkbookSession` 持有一个 `UndoHistory`
  （`apps/desktop/src/main/history.ts`），随会话创建 / 销毁；换 workbook、重载、重开窗口都是新会话。
- **渲染层不持有撤销状态**：`Ctrl/Cmd+Z` / `Ctrl/Cmd+Y` / `Ctrl/Cmd+Shift+Z`、工具栏「撤销 / 重做」、
  原生菜单「编辑 → 撤销 / 重做」全部走 `window.sheetdown.undo()` / `redo()`，由主进程
  `undoSession()` / `redoSession()` 改 Document 快照，再推新载荷回来重投影。
- **引擎（Univer）自带的 undo 栈禁用、始终保持空**：
  1. `CommandExecuted` 之后清空 `IUndoRedoService`（`clearUndoRedo(unitId)`），重建工作簿时也清；
  2. `univer.command.undo` / `univer.command.redo` 在 `beforeCommandExecuted` 里一律拦截并取消，
     转给主进程栈（兜底：任何非快捷键入口、`univerAPI.undo()` 也不会走引擎自己的历史）；
  3. 应用快捷键在 window 捕获阶段先被我们的命令层吃掉，不进引擎；
  4. e2e 探针 `engineUndoDepth()` 断言它为 0。
- **为什么不能两个栈交替**：引擎栈只按 Univer 命令记值单元格，单元格以外（样式 / 行列增删 /
  sheet 结构 / 列宽 / meta）都不会进它的历史；两个栈的"上一步"指向不同动作，用户按一次
  `Ctrl+Z` 撤掉哪一步取决于哪一个栈非空——这是无法解释给用户的。所以只留一个栈，引擎栈清空。

## 2. 撤销单位：状态逆（快照），不是手写逆事务

Document 的快照（`DocumentSnapshot`：`sheets` 映射到不可变 `SheetSnapshot`）本来就是不可变值；
每次成功的 `apply` 产出新快照、共享未改动的表对象。历史项记的是**操作前 / 操作后的快照**：

```ts
interface ActionEntry {
  readonly before: DocumentSnapshot; // 撤销目标
  readonly after: DocumentSnapshot;  // 重做目标
  readonly undoRenames: ReadonlyMap<string, string>; // 改名回退提示
  readonly redoRenames: ReadonlyMap<string, string>;
  readonly bytes: number;            // 估算内存，用于字节上限
  readonly beforeFormulas: ReadonlySet<string>; // 操作前哪些格子是公式格
  readonly pendingFormula: CellTarget | null;   // 公式输入配对
}
```

`Document.restoreSnapshot(snapshot, renames?)` 只做三件事：换回快照对应的 sheets 映射、
按当前 baseline 归一新表的 `diskDir`、`revision + 1`、`phase = 'ready'`。**baseline 不动**，
dirty 仍由"快照 vs baseline"比较推导。

### 每类 op 的"逆"落到哪

| op | 操作前快照里被保留的东西 | 撤销 / 重做恢复方式 |
| --- | --- | --- |
| `cells.set` / `cells.clear`（单格 / 粘贴块 / 清空） | `data` 全表、`formulas`（清空连带删条目） | 整个 `SheetSnapshot` 换回；dirty 由内容差重新算出 |
| `style.set` / `style.clear`（加粗等样式、隐藏/取消隐藏行列、列宽/行高） | `rules` 原文（选择器、decl 原文与顺序、整表规则顺序） | 换回 `rules`；保存时 Document 的规则级 patch 只动该规则 |
| `rows.insert` / `rows.delete` | 所有表的 `data`、`rules`、`formulas`、`metaRaw`（跨表引用也一起） | 快照整体换回；不需要手算坐标重映射的逆 |
| `cols.insert` / `cols.delete` | 同上（列轴） | 同上 |
| `rows.append` | `data` 的行数组 / extent | 快照整体换回 |
| `meta.set` | `meta` / `metaRaw`（整张表） | 快照换回；`meta.toml` 保存时整文件重写 |
| `formula.set` | `formulas` 坐标与源 | 快照换回 |
| `sheet.create` / `sheet.delete` | 快照的 sheet 映射（含被删表的完整内容快照） | 映射换回；保存输出由 `structureDiff` 推出建目录 / 进 `.trash` |
| `sheet.rename` | 旧目录名与旧 `meta.name` 的快照 | `restoreSnapshot(snapshot, renames)` 把旧名字的 `diskDir` 指回 baseline 里已改成的目录，SavePlan 走目录改名而不是"删旧建新"，字节保持 |

**为什么不手写逆 Transaction**：

- `rows.delete` / `cols.delete` 会重映射**所有表**的样式选择器、公式坐标与 A1 引用、`freeze_*`；
  手工构造逆事务要把被删行/列、被丢弃规则、被删公式条目、跨表引用全算对，任何一条漏掉都会
  在"删除后撤销"时错位或丢数据；
- `style.clear` 删掉的 decl（甚至整条规则）再用 `style.set` 写回去会改变 decl 顺序 / 规则位置；
- `sheet.delete` 没有可逆的事务 op（被删表的分隔 metadata / 公式 / 规则要用多笔 op 重建，且会丢
  原始写法）；快照直接保留完整内容；
- `apply` 本来就是纯函数、快照不可变，换回旧快照是最小实现的逆。

## 3. 字节级可逆

- **一路撤到 baseline**：撤销后的快照与 baseline 语义相等 → dirty 归零 → `save()` 写 0 个文件，
  磁盘三个受管文件与操作前逐字节相同。
- **单步撤销（未保存）**：baseline 没动，所以撤销只是内存换快照；CRLF / BOM / 注释 / decl 顺序
  原样（保存不写任何文件）。行 / 列插入撤销也一样（原来自定义反向事务经过的路径被快照恢复取代）。
- **保存后再撤销**：普通保存不把 baseline 推回磁盘之外的东西，也不清历史；撤销让快照回到操作前，
  dirty > 0；再保存时走 Document 的既有 patch 路径，把行内容 / 规则 decl / 公式条目改回去，
  未触碰的字节、行终符、BOM、注释与 decl 顺序逐字节保留（单测与 e2e 钉住）。
- **保存后再撤销改名**：`renames` 提示把旧名字映回 baseline 的新目录，SavePlan 做目录改回，
  不重写文件；重做反之。字节与目录名都恢复。
- **已知边界（如实记录）**：
  - **删表已保存后再撤销**：快照保留的是解析后的语义内容（data / rules / formulas / meta 值），
    重新保存时 Document 按规范形态把目录与文件建回来。若被删表的 `style.css` 带注释或 CRLF/BOM
    这类非规范字节，已保存删除撤销后再保存**不会逐字节复刻原文件**；原始目录仍完整留在
    `.trash/` 下。未保存的删表撤销走 baseline 不动，逐字节精确。语义内容（值 / 样式 / 公式 / meta）
    完整恢复，测试覆盖。
  - **`meta.toml`**：它本身就是整文件重写（设计决定 3），保存一次 meta 就会丢注释 / 重排键；
    这是旧口径，撤销恢复值和语义，但不能把第一次保存时已经丢掉的注释找回来。

## 4. 保存与历史的关系

- **普通成功保存不清历史**：保存只把 baseline 推进到刚写下的字节，操作前快照仍可套回，dirty 由
  内容比较重新给出。用户"刚保存就发现改错"可以立刻 `Ctrl+Z`，再保存把磁盘改回去。
- **外部改动吸收后清空**：`save()` 返回 `absorbedExternal` 非空说明磁盘上别人的改动被吸收进了
  快照 / baseline；旧快照不含这些单位，再套用会把它们冲掉 → 清空。
- **冲突解决后清空**：`resolveReload` / `resolveMerge` / `resolveKeepMine`（force 成功）都会换
  baseline 或覆盖冲突区域 → 清空。单纯 `save()` 撞冲突不写盘、不改状态，历史暂时保留；解决时清。

## 5. 历史失效边界（显式）

| 场景 | 历史 | 理由 |
| --- | --- | --- |
| 打开另一个 workbook / 新建 workbook / 导入新窗口 | 新会话，天然清空 | 每个会话一个栈，没有跨 workbook 全局撤销 |
| 重新加载（菜单 / `reloadWindow`） | 清空（新 session） | baseline 重读磁盘 |
| 冲突面板「重新加载（丢弃本地）」`resolveReload` | 清空 | 同上 |
| 冲突调和 `resolveMerge` | 清空 | 磁盘成新 baseline，三方合一 |
| 冲突面板「保留本地」`resolveKeepMine` | 成功即清空 | 跳过闸门覆盖冲突区域，旧快照不再安全 |
| 保存时吸收外部语义改动（`absorbedExternal` 非空） | 清空 | 快照 / baseline 被外部单位前进 |
| 保存只发生字节变化（外部 `sd fmt`、换行尾） | **不清**（语义未变） | Document 以新字节重算 patch；旧快照仍成立 |
| 普通成功保存 | **不清** | 见 §4 |
| 事务被 `apply` 拒绝 | 不入栈、不变 | 快照一个字节没变 |
| 切换到另一张 sheet | **不清** | 切表是视图状态，不是 baseline 变更；栈是文档级（跨表）。删除当前表时 UI 会自动切到别的表，若这时清历史就立刻撤不回来了 |
| 撤销后做新动作 | redo 清空 | 标准编辑器语义 |
| 栈超上限（条数 / 字节） | 丢最旧 | 见 §6 |

## 6. 深度与内存上限

- **条数上限**：`DEFAULT_HISTORY_LIMITS.maxEntries = 100`。
- **字节上限**：`DEFAULT_HISTORY_LIMITS.maxBytes = 64 MiB`（`snapshotBytes` 估算快照的字符串 / 单元格 /
  规则 / meta / 公式占用，共享表对象会被重复计入，偏保守）。
- 超限时从**最旧**的开始丢；单条估算超过字节上限的那条不入栈（不无限增长）。undo 与 redo
  两条栈分别受同样的上限约束。
- 因为 `SheetSnapshot` 不可变且跨快照共享未改表，实际内存通常远小于估算值。

## 7. Redo

- **已实现**（成本很低：历史项同时保留 `before` / `after` 两个快照）。
- 快捷键：`Ctrl/Cmd+Shift+Z` 与 `Ctrl/Cmd+Y`（后者是 Windows/Linux 常见习惯，作为 redo 别名）。
- 入口：侧栏「撤销 / 重做」按钮（无可用项时灰）、原生菜单「编辑 → 撤销 / 重做」。
- 重做后再做新动作清空 redo 栈；redo 结果与撤销一样支持保存与字节级恢复。

## 8. 一次用户动作 = 一步撤销（引擎自动尾巴的归并）

引擎对"敲公式"和"公式重算回写"会拆成多笔 flush：

- 敲公式典型是两笔：先 `formula.set`（源），随后 `cells.set` + 同源 `formula.set`（算回来的值）；
- 改一个被引用的格子后，可能先 `cells.set` 输入格，再 `cells.set` 公式格的重算结果。

主进程历史在 `record` 时把这两种**紧邻的引擎自动尾巴**并进上一条历史项（`before` 不变、`after`
更新为最新）：
- 上一条是单格 `formula.set` 且本条只写同一格的值（可带同一条公式源）→ 合为一步；
- 本条只写若干**操作前快照里原本就是公式格的坐标**的值 → 视作上一步的重算尾巴并入。

这样一次输入 / 一次改格只占一步撤销，不会出现"撤销一半留下有源无值"或"只撤了输入格、公式格
还停在新值"。渲染层同形状同步（`sync`）也把公式增删改写回引擎，撤销公式改动时不需要重建工作簿。

## 9. 验证口径

- 单测 `apps/desktop/test/history.test.ts`：18 类 op 的撤销（值 / 粘贴 / 样式 / 隐藏 / 宽高 /
  行列增删 / 末尾加行 / meta / 公式 / sheet 新建改名删除）→ dirty=0 且保存写 0 文件；
  保存后撤销的字节级恢复（CRLF/BOM、注释、decl 顺序、删行、改名、删表）；失效边界（reload、
  外部吸收、冲突调和）；条数与字节上限。
- e2e `apps/desktop/e2e/undo.test.mjs` 五条直读磁盘三件套：删行撤销、改样式撤销、删表撤销、
  三动作逐步撤销、保存后撤销 / 重做（`Ctrl+Shift+Z` 与 `Ctrl+Y`）；探针断言引擎 undo 栈为空。
- 仍在界面上覆盖不到的动作：冻结行列（`meta.set` 有 Document 单测）、`style.clear`（Document 单测，
  界面只走 `style.set` 取消值）、通过拖拽改列宽/行高的界面撤销路径（底层同 `style.set`，单测覆盖、
  e2e 既有 resize 测实时生效，撤销路径由统一栈隐式覆盖，没有单独 e2e 用例）。

## 10. 明确不做

- 跨 workbook 全局撤销、协同编辑。
- 持久化撤销历史到磁盘（关掉窗口即丢弃）。
- 跨保存 / 跨 session 的撤销（历史在内存，会话级）。
