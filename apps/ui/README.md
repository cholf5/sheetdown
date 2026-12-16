# apps/ui — 渲染层（React + Univer）

一个窗口的视图：顶部标签栏（每项是一份 workbook）、左边 sheet 列表、中间 Univer 网格、
底下状态栏与诊断面板。
这一轮起**可以编辑**：改动折成事务交给主进程，保存也由主进程做——渲染层仍然一个字节都不写盘。

```
apps/ui/
  index.html
  src/main.tsx           # React 挂载
  src/App.tsx            # 侧栏 / 工具栏 / 网格 / 状态栏 / 诊断，命令的接线
  src/UpdatePanel.tsx    # 侧栏更新入口：检查 / 有新版 / 下载进度 / 就绪 / 失败（不自动轮询）
  src/grid-projection.ts # toGrid：快照 → 网格
  src/grid-edit.ts       # fromGrid：网格上的一次动作 → 一笔 Transaction
  src/grid-formula.ts    # 重算收尾：引擎算完的值 → 只吸收公式格（纯函数 + 警告）
  src/grid-style.ts      # 样式命令 → style.set Transaction（含取消值与选区边界）
  src/grid-toolbar.ts    # 选区 + 层叠样式 → 工具栏按钮状态（按下 / 未按下 / 混合，纯函数）
  src/grid-visibility.ts # 隐藏 / 取消隐藏行列 → style.set（行 / 列选择器 + 幂等）
  src/grid-filter.ts     # 筛选（视图层）：条件 → 被筛掉的行；与手动隐藏互不相干，永不写盘
  src/grid-sort.ts       # 按列排序：选区 → rows.sort 事务、范围外公式引用预检（纯函数）
  src/grid-resize.ts     # 列宽 / 行高拖拽松手 → style.set（钳位 + 无变化不发）
  src/grid-extent.ts     # 末尾加行（rows.append）/ 加列（视图宽度）：两者为什么不对称
  src/grid-rows.ts       # 行插入 / 删除：选区 → 事务、形状重建后的选区落点
  src/grid-menu.ts       # 网格右键菜单：分段 + 每项的启用判据（纯函数）
  src/grid-columns.ts    # 列插入 / 删除：选区 → 事务、形状重建后的选区落点
  src/grid-fill.ts       # 拖拽填充：平铺取源、公式引用偏移、目标越界拒绝、一笔事务
  src/sheet-names.ts     # 新表默认名 SheetN：跳过快照与磁盘上还占着的目录名
  src/find-replace.ts    # 查找 / 替换：命中、绕回、替换计划（纯函数；公式格跳过、空模式串不发事务）
  src/FilterDialog.tsx   # 筛选面板：列 / 去重值 / 搜索 / 全选反选（纯展示，回调只交条件）
  src/commands.ts        # 命令注册表（run 的渲染层实现 + 快捷键匹配）
  src/shortcuts.ts       # 命令元数据 → 快捷键一览的分组 / 显示 / 搜索（纯函数）
  src/SettingsDialog.tsx # 设置页：自动保存 / 语言 / 只读版本与工作区（写盘在主进程）
  src/ShortcutsDialog.tsx# 快捷键一览：搜索 + 分组列表，条目来自 commands.ts
  src/ConflictDialog.tsx # 冲突面板：纯展示（三元 / 选边）
  src/conflict-panel.ts  # 冲突投影：ExternalChange → 面板条目 + 选边状态机（纯函数）
  src/formula-bar.ts     # 公式栏状态机：显示 / 编辑 / 提交 / 取消 / 选区变化放弃（纯函数）
  src/StyleToolbar.tsx   # 工具栏：已有命令的按钮 + 状态反射；不抢焦点、不新增命令
  src/ReviewDialog.tsx   # 审阅改动面板：纯展示保存前 diff 模型
  src/review-panel.ts    # 审阅投影：同一修改行的单元格合成一项（纯函数）
  src/univer/adapter.ts  # 唯一 import @univerjs/* 的地方（两个方向 + 就地样式同步）
  test/                  # toGrid / fromGrid / grid-style / formula-bar / 快捷键匹配的单测
```

## 三条硬边界

1. **不碰 fs、不 import `node:*`**。所有文件操作走 `window.sheetdown`（preload 暴露的方法）。
2. **不解析格式**。不 import `@sheetdown/codec` 的任何 parse / serialize，不拼 `data.tsv`，
   不读 `style.css`。例外只有 `@sheetdown/codec` 的纯函数：`rewriteFormulaForFill`（公式引用按偏移重写）
   与 `scanFormulaReferences`（排序前扫出引用了被排序行的公式）；它们都不碰任何受管文件，
   和行列编辑重映射共用同一套引用扫描。进来的只有快照类型（`@sheetdown/model` 的 `SheetSnapshot`）与主进程算好的
   层叠样式结果（`ResolvedSheetStyle`）。
3. **不写文件**。编辑只产生 `Transaction`（`@sheetdown/model` 的纯值类型），`apply` / `save` 都在主进程。

单元格的**类型判据只有一处**：`@sheetdown/model` 的 `isNumberLiteral`（就是 `spec/02` 的数字模式
`NUMBER_LITERAL_PATTERN`）。渲染层不重写这条正则、也不"看起来像数字就猜"——`data.tsv` 里 `1` 与 `"1"`
字节不同，第二条判据等于静默改数据。

## 标签与视图状态

标签的**事实**在主进程（`Map<tabId, WorkbookSession>` + 每窗口的顺序 / 活动标签）；渲染层只画标签栏、
存"这一格在哪看"：

| 状态 | 在哪 | 切标签时 |
| --- | --- | --- |
| 快照 / dirty / 撤销栈 / 诊断 | 主进程，每标签一份 | 主进程推 `snapshotChanged { tabId, snapshot }`；渲染层只应用与活动标签一致的那份 |
| 当前表（sheet 目录名） | `TabViewState.sheet` | 切走时存、切回来时恢复（表不在新快照里就回第一张） |
| 选区（左上格） | `TabViewState.selection` + 适配器 | 切回来在下一轮投影前交给 `selectCellAfterRebuild`，重建 / 同步后落上去 |
| 筛选条件 | `TabViewState.filters`（`tabId → sheet → 条件`） | 每标签自己的；同名表在两本书里互不串 |
| 加列宽度 | `TabViewState.draftColumns` | 同上（纯视图状态，永不写盘） |
| 冲突面板 | `TabViewState.conflict` | 条目 / 选边 / 错误恢复；二次确认框与忙碌状态不恢复 |
| 公式栏草稿 | 不保存 | 切走即放弃（不提交）；状态栏说一句"草稿已放弃" |
| 查找 / 替换 | 不按标签保存 | 浮条保留查询词，命中按新网格重算 |

切标签对引擎就是**换文档**：`projectionKey` 带 workbook 目录，跨 workbook 切换走整份 `rebuild`，
同一本里换表仍按形状走 `rebuild` / `sync`。两条路都**不发事务、不改 dirty、不进撤销栈**（值变事件在
`muted` / `baseline` 重置之后才可能被看到，diff 为空；引擎 undo 栈在重建时清空）。

窗口标题与标签栏的脏标记都来自主进程；渲染层不自己判断"脏没脏"。

## toGrid 的形状

`toGrid(source, sheetDir)` → `Grid`：

```ts
interface Grid {
  sheet: string;                              // sheet 目录名（身份）
  title: string;                              // meta.name，缺省是目录名
  rows: readonly (readonly GridCell[])[];     // GridCell = [kind, text]
  rowCount: number;                           // 数据行数（不含草稿区）
  columnCount: number;                        // 数据列数（不含草稿区）
  draftRows: number;                          // 末尾多画的空白行（不是数据）
  draftColumns: number;                       // 末尾多画的空白列（不是数据，见“末尾扩展”）
  columnWidths: readonly (number | null)[];   // 像素；null = 默认列宽
  rowHeights: readonly (number | null)[];     // 像素；null = 默认行高
  hiddenColumns: readonly boolean[];          // 隐藏列
  hiddenRows: readonly boolean[];
  cellStyles: Readonly<Record<string, ResolvedCellStyle>>; // key `row:col`（0 起算）
  freeze: { rows: number; columns: number };  // meta 的 freeze_rows / freeze_cols
}

type GridCell = readonly ['text' | 'number', string];
```

单元格带判别式：`['number', '001']` 与 `['text', '123']` 是两种东西，哪怕显示出来一个是 `001`、
一个是 `123`。类型必须跟着走过投影——`fromGrid` 靠它，而不是靠"看起来像不像数字"。

**值**一律按字面量文本显示（`0012` 不会变成 `12`），显式 `align` 也照常生效。投影按模型的
判别式决定引擎类型：数字格在「引擎 `NUMBER` 读出来仍是同一段字面量」时写 `NUMBER`（如 `50` /
`-1` / `0.5`），其余（`0012` / `+5` / `1.50` / `.5` / `1.` / 超出精度）写 `STRING`；文本格永远
`STRING`。判据只有一处：`grid-projection.ts` 的 `engineValueKind`。所以常见的数字格从磁盘载入
与手敲进去在引擎里都是 `NUMBER`，带前导零 / 正号 / 尾零的写法留在文本里，保住逐字显示。

类型会影响画面的一处：没有显式 `align` 时，Univer 的默认水平对齐把 `NUMBER` 靠右、其余靠左。
这是**显示口径**，不是保存问题：模型里的 `number` / `text` 与落盘字节都由字面量决定（`fromGrid`
不读引擎类型），排序 / 筛选也不看引擎类型。`sync` 不按"类型一致"重写字面量没变的格子：那会重写
用户没改的格子，并把文本 / 数字的类型抖动带进公式取数。**交互以引擎为准，持久化以快照为准**。

样式也只在主进程算：`style.css` 由主进程用 codec 的 `resolveSheetStyle` 按**属性**层叠成
`ResolvedSheetStyle`，`cellStyles` 保留三态——属性不在对象上 = 没提到，`null` = 显式取消，
具体值 = 设上。渲染层只吃这份结果，不遍历规则、不解析 CSS。

## fromGrid：一次动作 = 一笔事务

`fromGrid(sheet, edits)` → `Transaction`。`edits` 是"改前 / 改后"的差值块（`row` / `col` 0 起算 +
现在的字面量文本），由适配器从 Univer 上现算：

- 连续的非空格子拼成一个 `cells.set`（整块矩形一起，粘贴 2×3 就是**一条** op）；
- 连续的空格子拼成一个 `cells.clear`——清空**不能**用"写入空文本"代替：两者的 `data.tsv` 字节一样，
  但只有 `cells.clear` 会连带删 `formula.tsv` 的条目；
- 一块区域里既有空又有非空，就按段拆成几条 op，但仍然在**同一笔事务**里。

动作边界取在"命令栈退完"这一刻：Univer 的值变事件（`SheetValueChanged`）只负责把动作标成"有事发生"，
真正的 diff 排到一个 0ms 宏任务里统一算一次，于是撤销回灌、批量粘贴都不会变成几十笔。
主进程拒了这笔（`apply` 返回 `rejected`），适配器把网格退回原值——界面不显示一个不存在的事实。

样式**这一轮可以编辑，但只走我们自己的命令**：工具栏按钮 → 命令注册表 → `selectorForCells` →
`style.set`（再点一次写取消值，不删 decl）→ 主进程 Document → 快照 → 就地同步回 Univer。
Univer 自带的工具栏与样式快捷键（Ctrl/Cmd+B/I/U、Ctrl+Shift+X、字号增减）被关掉/拦截，
不产生第二条样式通道；样式变更也不进 Univer 的 undo 栈。

**撤销口径**：每个用户动作都能被 `Ctrl/Cmd+Z` 撤回，`Ctrl/Cmd+Shift+Z` 或 `Ctrl/Cmd+Y` 重做
（主进程持有唯一的快照栈；值 / 粘贴 / 样式 / 隐藏 / 宽高 / 行列增删 / 末尾加行 / sheet 新建改名删除
全部覆盖，保存不清历史，引擎自带的 undo 栈始终保持为空；设计见 `docs/design/undo.md`）。
侧栏有「撤销 / 重做」按钮，原生菜单「编辑」有同样入口。

样式编辑这一轮只支持单元格 / 矩形选区；整行 / 整列选区会被拒绝并提示，不降级成矩形。
隐藏 / 取消隐藏行列与列宽 / 行高拖拽各走另一条（见下两节）；精确输入（输入框填宽度）下一轮再做。

公式**可以输入 / 替换 / 删除**了（见下面的"公式：输入与删除"）：`=` 开头的输入走引擎的公式命令，
写进去的是源（`{f}`），值由引擎算出来再由我们吸收；`formula.tsv` 里的源会被注进引擎并在打开时重算一遍。

## 工具栏

网格上方是一条**命令按钮**工具栏（`StyleToolbar.tsx`）——不是 Univer 自带的那条（自带工具栏关着，
避免出现第二条样式通道）。每个按钮都只发**已有的命令 id**，点按钮与菜单 / 快捷键走同一个
`CommandRegistry`；工具栏不新增命令，也没有第二套格式实现。

- **分组**：文字（加粗 / 斜体 / 下划线 / 删除线 / 自动换行）· 字号（减 / 当前值 / 加）·
  颜色（字体色 / 背景色，几档预设小色板，不做调色盘）· 对齐（水平左中右 / 垂直上中下）·
  行列与视图（插入行 / 插入列 / 删除行 / 删除列 / 隐藏行 / 隐藏列 / 冻结 / 筛选 / 升序 / 降序）。
- **状态反射**：`grid-toolbar.ts` 用快照里的层叠样式 + 当前选区算出每个属性的统一值。统一时按钮
  按下；选区里不一致时显示"混合"（`aria-pressed="mixed"` + 虚线小点），不拿左上格冒充。规则没提到
  的格按默认样式参与比较；选区变化复用适配器已有的 150ms 轮询，不另开一条。
- **不抢焦点、不改选区**：按钮在 `mousedown` 上 `preventDefault`，点完由适配器把键盘焦点还给网格；
  多选时命令作用于整个选区（与快捷键一致）。字号输入框按 `Enter` 应用后同样把焦点还回去。
- **窄窗口**：工具栏单行横向滚动，不折行挤压网格；颜色色板是 `position: fixed` 的浮层，
  不会被滚动容器裁掉。
- **可测 / 可读**：每个按钮都有 `aria-label` 与 `data-testid`；命令有快捷键的，tooltip 里带上快捷键。
- 样式类按钮只在单元格 / 矩形选区下可用（整行 / 整列 / 整表选区里样式命令本来就不适用）；
  隐藏行 / 隐藏列分别要求整行 / 整列选区。

## 公式：打开就重算，只吸收公式格

`data.tsv` 存值、`formula.tsv` 存源（spec 05）。所以打开一张表时，网格上的**值**来自快照，
而**公式源**由 `toGrid` 从快照的 `formulas` 投影出来（`row:col` 0 起算），
再由适配器以 `f` 注到对应格上。建工作簿时显式要 `CalculationMode.FORCED`：
引擎默认的 `WHEN_EMPTY` 只算"有公式但没缓存值"的格，而"缓存值陈旧"的表恰恰有缓存值。

重算是异步的，而且引擎把结果**和用户编辑走同一条命令**写回单元格——这是第二条写路径，
所以收尾做成三段：

```
打开 → 注入 f → 重算窗口（值变事件一律不折事务）
                        ↓ 静默：最后一次“结果已应用”之后 120ms 无事件（或 2.5s 兜底）
                   收尾：只认**公式格**的值变化 → 一笔 cells.set
```

- **只吸收公式格**（`recalcResult`，纯函数在 `grid-formula.ts`）：非公式格被引擎改动一律还原，
  并在状态栏报一句警告；引擎算成空值 / 错误值（`#DIV/0!`）时**保留磁盘原值**，同样报一句。
  静默判据用引擎自己的两个信号（`calculationResultApplied` / `calculationEnd`），不是“等一会儿”。
- **收尾后的值算脏**，不改成基线：baseline 是磁盘字节，提前挪到重算值会让第一次保存
  把磁盘上的旧值当成“外部改动”吸收回来（还可能与行级 patch 的自检打架）。
  代价是打开一个缓存值陈旧的项目会看到“未保存 N 处”，所以状态栏必须说清来源：
  `已重算 1 个公式格（值变了，保存时才会写盘）`；保存时再补一句 `N 个公式格的值被重算改动`。
- **整块写值要补 `f`**：`setValues` 会抹掉格子上的 `f`，引擎于是不再认为那是公式、之后改 A2 也不重算 C2。
  所以 `writeValues` 写完立刻 `reapplyFormulas`（源只来自快照里的 `formula.tsv`）。
- 公式栏（`formula-bar`）在表格上方：左边是坐标，右边是**源原文**（无公式就显示值）。
  它**可以编辑**了：点进去就能改，`Enter` 提交、`Esc` 取消，提交走与格内输入完全同一条路径；
  编辑中点网格 / 点侧栏还会**插入引用**（见下面的「公式栏：显示与编辑」）。
  显示跟着 150ms 轮询兜底（引擎的选区事件在程序化选中时不发）。

## 公式栏：显示与编辑

公式栏的状态机在 `formula-bar.ts`（纯函数）：显示 / 编辑 / 提交 / 取消 / 点选插入引用。
`App` 只负责把事件喂给它、把返回值写回 state；**栏的编辑状态是视图状态**——不进快照、
不进 `dirty`、不进撤销栈，只有提交后引擎落下的那笔事务才算改动。

- **显示**：选中一格（矩形选区取左上格）时，有公式源显示源，否则显示值；
  整行 / 整列 / 整表 / 没有选区时不显示、也不能编辑（与之前一致）。
- **编辑与提交**：点进栏即以当前显示文本为草稿。`Enter` 提交，`Esc` 取消。
  提交**不另开写路径**：适配器调引擎自己的格内提交——`startEditing()` → `replaceText(原文)`
  → `endEditingAsync(true)`，与在格子里按 Enter 走同一条
  `sheet.command.set-range-values` → 公式闸门 → 值变事件 → `flush` 折成一笔事务。
  值 / 公式的判定、前导 `'` 的 `t = FORCE_STRING` 标记、`=` 的语法闸门**都来自引擎那条路径**，
  公式栏不重判一次。
- **点选插入引用**：编辑中点网格的格子 → 在**光标处**插入该格引用（同表 `A2`；拖选区间
  `A2:B3`）；点侧栏切到别的表再点格 → 插入 `Sheet2!A2`，需要引号的表名按引擎的 Excel 规则
  写成 `'My Sheet'!A2`。插入**只做文本拼接**（`insertReference`），公式其它部分一个字不改；
  引用串由适配器用引擎自己的 `serializeRange` / `serializeRangeWithSheet` 生成，提交时整段原文
  仍交给引擎解释。点选本身**不发事务、不改 `dirty`**，插入后焦点与光标回到栏里，坐标仍显示
  正在编辑的那一格。
- **跨表点选不重建工作簿**：点侧栏时把目标表按需挂进当前工作簿、只切引擎的活动表
  （`showSheetForPick`），当前投影与 `activeSheet` 都不动；提交 / `Esc` / 放弃时 `endSheetPick()`
  切回原表，所以那笔事务仍落在**原表原格**上。
- **失焦 = 放弃**：只有 `Enter` 会提交。点网格 / 点侧栏是**点选**，不放弃草稿；点其它地方
  （状态栏、菜单、工具栏）→ 草稿丢掉，状态栏说一句「已放弃公式栏里未提交的草稿」。
  编辑中不再"选区一变就放弃"——选区现在是点选的载体。
- **空回车是空动作**：草稿与显示文本相同时不交给引擎。栏里显示的是**值**，而引擎的输入解析
  会剥前导 `'`（文本 `'abc` → `abc`）、把 `=` 开头当公式（文本 `=A2*2` → 200）；不挡这一下，
  一次空回车就会静默改数据。
- **轮询不盖草稿**：编辑期间栏的 `value` 永远是草稿，跟随选区的 150ms 轮询与快照推送只更新
  “显示文本”，碰不到正在敲的字（`formulaBarInputText`）。点选时引擎会切到临时挂的表，适配器的
  选区上报与投影同步都跳过（`activeSheetIsShown()`），草稿与光标原样保留。
- **焦点**：栏不主动抢焦点；提交 / 取消之后焦点还给网格，所以 `Ctrl+S`、方向键立刻可用。
  栏里聚焦时，渲染层的网格快捷键（`Ctrl+Z`、样式键等）与原生菜单发来的命令
  （`Ctrl+F` / `Ctrl+H` 等）一律不跑——键盘归输入框自己。
- **IME**：组合输入期间按 `Enter` 只是选词，不会提交（`isComposing` / `keyCode 229`）；
  组合结束后的 `Enter` 才落盘。`apps/desktop/e2e/formula-bar.test.mjs` 用组合事件真验了一次。
- **公式格**：在栏里改公式与在格内改公式同语义（源一笔 + 值一笔，收尾只吸收公式格）；
  改完重算、保存时仍按 `formula.tsv` 的源写盘。
- **格内编辑器开着时点栏**：栏**不抢**那个编辑器（抢了就会把格内草稿当成栏的提交交出去）。
  这时按 `Enter` 会提示先把格内编辑结束（`Enter` / `Esc`），草稿留在栏里不丢。

## 公式：输入与删除

判断只在 `grid-formula-input.ts` 一处：`=` 开头 = 公式，其余是值。引擎自己也是这么分的
（编辑器提交的是 `{f: '=A2*2'}`），所以"输入公式"**不需要**我们把它从值翻译成公式——
需要做的是三件事：

1. **落盘前的闸门**（`set-range-values` 的 before 监听器，命令与 mutation 两层各挂一道）：
   `=`（`=` 后面没东西）或语法不成立（`=A2*`）→ 抛 `CustomCommandExecutionError` 取消整笔写入。
   格子保持原值、`formula.tsv` 不加条目、**一笔事务都不产生**。语法判据用引擎自己的 lexer
   （`LexerTreeBuilder`），不另写一套正则——引擎一会儿拿同一个语法去算它。
   - 命令层（`sheet.command.set-range-values`，参数在 `value`）：格内提交 / 公式栏 / 清除。
   - mutation 层（`sheet.mutation.set-range-values`，参数在 `cellValue`）：引擎的粘贴管线
     （Ctrl+V / 右键「粘贴」/ 剪贴板）直接写 mutation，**不经过**上面那条命令；不补这一道，
     贴 `=A2*` 就会把非法公式写进 `formula.tsv`。两层之后交给同一个 `inputProblemIn`
     （`cellInputProblem` + 同一个 lexer），拒绝语义也共用 `rejectFormula`。
   - **不误伤引擎回写**：mutation 层先看两个"不是用户输入"的标记——参数里带
     `sourceFormulaData` 的是引擎重算结果回写（`CalculateResultApplyController` 组包）；
     适配器自己发的写入（投影同步 / 填充预写 / 撤销重放 / `healFormulas`）全部经过
     `executeMutation`，同步窗口里 `adapterMutations > 0`。两者以外才是用户粘贴。
2. **值的吸收**：引擎算完之后，网格上的值变了 → `flush` 折成 `cells.set`；源变了 → `formula.set`，
   两者在**同一笔事务**里（`apply` 原子）。新敲一个公式通常是两笔：先 `formula.set`（源先落地，
   这样"收尾分类"认得它是公式格），再 `cells.set`（值回来之后）。
3. **删条目**：用户把一个公式格改成普通值（`5`）→ `formula.set null`；按 Delete → `cells.clear` +
   `formula.set null`（后者幂等）。判据是**用户意图**（从命令参数或粘贴的 mutation 参数里读
   "这一笔写了值还是公式"），不是"引擎此刻读不到 `f`"——引擎的公式矩阵比写入晚一拍，
   靠它判断会漏掉删除、留下一个没人管的 `=A2*2`。

### 前导 `'`：把输入按文本存入（Excel 口径）

键盘输入以单个 `'` 开头时，Excel 约定是"去掉这个引号、剩下的原样存成文本"：

| 键盘输入 | `data.tsv` 里的值 | 说明 |
| --- | --- | --- |
| `'=A2*2` | 文本 `=A2*2` | 不以 `=` 开头即不触发公式；`formula.tsv` 不加条目 |
| `''abc` | 文本 `'abc` | 要字面引号时写两个 |
| `'` | 空文本 | 不是字面引号（单元格模型里空文本就是空单元格） |
| `'123` / `'+1` | 文本 `"123"` / `"+1"` | 数字写法也落成 **text**，不降级成 number |
| `=A2*2`（无引号） | 公式 | 仍走上面的公式路径 |
| `=`（无引号） | 拒绝 | 空公式，不写源、不改值 |

**这层转义做在哪、为什么在那里**：引擎的单元格编辑器（`getCellDataByInput`）在提交命令之前已经按同一套
Excel 规则剥掉了前导 `'`（`'=x` → `=x`、`''x` → `'x`、`'` → 空串），并在
`sheet.command.set-range-values` 的 `value` 上保留 `t = CellValueType.FORCE_STRING`（4）。
我们拿不到带引号的原始输入，但拿得到这个**显式类型标记**，所以判定在命令层
（`beforeCommandExecuted` 里第一个能看到它的地方）完成，是确定性的、不做"像不像公式"的启发式：

- `grid-formula-input.ts` 的 `cellInputProblem` 对 `t === FORCE_STRING` 的格子直接放行——
  `'=A2*`、`'=` 这种以 `=` 开头但语法不成立的文本也不会被公式闸门误杀；
- 同一层的 `markUserIntent` 把坐标记进 `userForcedText`，与 `userIntents` 一并交给 `flush`；
  `fromGrid(..., { forcedText })` 让这些格子即使内容是 `123` / `+1` 也落成 `textCell`；
  覆盖原有公式格时仍在同一笔事务里发 `formula.set null`；
- 渲染层写回引擎只走 `writeCells()` 的 `{v, t}`（不带 `f`；`t` 按 `engineValueKind` 判定，`=` 开头的值
  恒为文本），引擎不会把 `=` 开头的 `v` 当公式算，所以文本 `=A2*2` 在投影 / 重开之后仍是文本。

**只影响键盘输入**：粘贴（引擎自己的粘贴管线直接写 mutation，不带 `FORCE_STRING`）、拖拽填充、导入都不做
引号转义——粘贴 `'abc` 就是字面值 `'abc`。公式栏右侧常驻一句提示（`formula.escapeHint`）说明前导 `'`
的用法，窄窗口自动隐藏。

**写入路径只有一条**：`writeCells()`。它走 `sheet.mutation.set-range-values`（不是 `setValues` 命令），
并且**不碰 `f`**。两条理由都是踩出来的：

- 走命令 = 污染撤销历史，用户按 Ctrl+Z 撤销的是我们自己的"投影同步"，
  而他刚才那次编辑纹丝不动（实测：撤销把另一个公式格的 `f` 抹了）；
- `setValues` 会把普通值规范化成 `{v, p:null, f:null, si:null}`，`f: null` 在
  `overwriteCellPropertiesSet` 里就是"这格不再是公式"——整块写值于是顺手抹掉了公式注册，
  之后改 A2 不再重算 C2。所以整块写值**必须**只写我们真要改的属性，`f` 由 `healFormulas()` 单独补。

`healFormulas()` 是自愈：引擎的 undo 回灌、结果回写都可能让格子上的 `f` 丢掉，每次快照落地后
拿 `formula.tsv` 对一遍、缺了就补（补 `f` 会触发重算，所以走重算窗口，结果仍按"只吸收公式格"处理）。
它**不碰**三种格子：算不出值的（`rejectedFormulas`，否则重算→又错→又被拒，来回抖）、
用户正在写的（`userIntents`）、值已经不是快照里那份的。

## 公式里的点选引用（同表 / 区间 / 跨表）

在格子里编辑公式时，**点格子 / 拖选区 / 切到别的表点格子**都由引擎的格内公式编辑器原生完成，
我们不再自绘一个插入器；适配器只在"切到别的表"这一步做桥接。

- **同表点选**：选中一格敲 `=`，再点另一格（如 A2）→ 光标处插入 `A2`；拖选一块 → 插入区间
  `A2:B3`。点完直接继续打字即可（不用按 F2），Enter 提交仍走同一条
  `sheet.command.set-range-values` 闸门；Esc 取消不产生事务、不改值。
- **跨表点选**：公式编辑中点侧栏另一张表 → 适配器 `pickSheetForFormula` 不重建工作簿，而是把目标表
  按需挂进当前 Univer 工作簿并原生切过去（表名用 **sheet 目录名**，带空格的表名由引擎自动写成
  `'My Sheet'!A1`），引擎的格内编辑器保持打开、草稿不丢，随后在目标表点格 / 拖选就由引擎插入
  `Sheet2!A1` / `Sheet2!A1:B3`；也可以连续切多张表拼出 `='My Sheet'!A2+Sheet2!B2`。
  Enter 提交 / Esc 取消后引擎自己切回原表。
- **切表与点选都不是写盘动作**：不改 dirty、不产生事务、不进撤销栈；提交时公式源与值仍由同一套
  `formula.set` / `cells.set` 事务落账。临时挂进来的表只带 `data.tsv` 的值与行列尺寸
  （不带 style.css 与公式源，不触发重算），下次正常换表整份重建时自然消失。
- **引擎细节与护栏**：跨表能力来自 `UniverSheetsCorePreset` 的格内 `FormulaEditor`
  （`isSupportAcrossSheet: true`）与 `RefSelectionsService`；适配器读
  `IEditorBridgeService` / `IEditorService` 判断是否正在编辑公式（普通文本编辑仍走原来的重建路径），
  点选期间 `schedule/flush` 与选区上报跳过"活动表不是 shown"的中间态，并给新挂的表补一个 A1
  普通选区（引擎往编辑器敲字时会拿普通选区做权限判定，没有选区会误弹无权限提示）。
  `apps/desktop/e2e/formula-click.test.mjs` 用真敲真点钉住这三条路径（同表点选 + 直接打字、
  跨表点选 + 带引号表名、拖选区间）以及 Esc 取消，断言公式栏、`formula.tsv` / `data.tsv` 字节与
  "切表不脏"；升级 Univer 时先跑它，静默退化会立刻红。

## 隐藏 / 取消隐藏行列



四条命令（`view.hide-rows` / `view.hide-columns` / `view.show-rows` / `view.show-columns`）
**只作用于当前选区的行 / 列**，写的还是一笔 `style.set`：

```
选中 B 列 → 隐藏列  →  style.set  B:B  { hidden }
选中 B 列 → 取消隐藏 →  style.set  B:B  { hidden: false }
```

- `hidden` 只出现在**行 / 列选择器**上（`B:C` / `2:4`）：矩形上的 `hidden` 是 spec 03 §6 的
  `style/attr-not-allowed`，所以选区不是整行 / 整列就直接拒绝并提示，不降级成矩形。
  拼选择器的是 `@sheetdown/model` 的 `selectorForRows` / `selectorForColumns`——与 `style.set`
  共用一处实现，写出去的形状只有一种（单列写 `B:B`，不写宽容读的 `B`）。
- **幂等**：目标状态已经成立就不产生事务（连按两次只有第一次有 diff），状态栏说"已经是隐藏的"。
  这也保证了磁盘上不会出现 `hidden: false; hidden` 这种东西。
- **坐标不漂**：隐藏只改可见性（`sheet.mutation.set-col-data` 里的 `hd`），不重建工作簿、不产生值事务；
  `B2` 仍然是 `B2`，`cellStyle` 与诊断位置一个字不变（e2e 钉住）。
- 取消隐藏写的是**取消值** `hidden: false`，不是把规则删掉——与 `bold: false` 同一条口径。

**入口与"隐藏了就点不到"**：被隐藏的列宽为 0、行高为 0，鼠标根本点不到它，而取消隐藏作用于选区。
所以界面在工具栏下面多一条**"已隐藏"提示条**（`hidden-indicator`），按连续区间列出隐藏的行 / 列；
点一下就**先把它选中、再取消隐藏**（`selectColumns` / `selectRows` 用的是同一套选择器构造函数，
所以"选中的"和"写进 style.css 的"一定对得上）。右键菜单与快捷键也能取消隐藏，
作用于当前选区——当隐藏的正是你选中的那一列时它们是一回事。

Univer 自带的隐藏 / 显示行列命令（`sheet.command.set-rows-hidden`、
`set-col-hidden`、`set-specific-rows-visible`、`set-col-visible-on-cols`、
`set-selected-*-visible`、`hide-*-confirm`）在建工作簿时被**注销**，
它的 `Ctrl+9` / `Ctrl+Shift+0` 也由我们的命令接走——否则又是一条"改 Univer 模型、不产生事务"的旁路。

## 筛选（视图层）

入口是工具栏最右边的「筛选」、原生「视图 → 筛选…」与 `Ctrl/Cmd+Shift+L`（同一个命令 id
`view.filter`）。打开的是一个小面板：先点列标（A / B / C…）选列，再勾这一列**要保留**的去重值
（带搜索框、全选 / 反选）；确定后不匹配的行先从视图上消失。

**筛选不是隐藏。** 这是本节最重要的一条：

| | 隐藏 / 取消隐藏行列 | 筛选 |
| --- | --- | --- |
| 真相在哪 | `style.css` 的 `hidden` 规则 | 渲染层的一张条件表 |
| 走什么路径 | `style.set` 事务 | 不进 Document，零事务 |
| 写盘 / dirty / 撤销栈 | 都进 | 都不进（`Ctrl+S` 不会因为筛选写出任何字节） |
| 清除之后 | 写 `hidden: false` | 只是把条件清空，`style.css` 一个字节不动 |

两者在代码里**结构性地分开**：手动隐藏是 `Grid.hiddenRows`（来自 `style.css` 的层叠结果），
筛选是 `Grid.filterHiddenRows`（`grid-filter.ts` 由条件算出来的纯值）。适配器只在出引擎可见性时
用 `isRowHidden` 取并集：

```
引擎可见性 = Grid.hiddenRows ∪ Grid.filterHiddenRows     （isRowHidden）
```

所以「清除筛选只恢复被筛掉的行」不需要额外判断：条件清空后 `filterHiddenRows` 全 false，
手动隐藏那几行在 `hiddenRows` 里仍是 true，引擎不会收到把它们放出来的命令。
反过来说，在筛选状态下再手动隐藏 / 取消隐藏一行，也只动 `hiddenRows` 那一边。

生命周期与重算：

- **条件按 sheet 目录名记**（`App` 的 `sheetFilters`），每张表一份，切表不串；
  切回来时按当前投影重算一遍可见性。筛选条件列号在**插入 / 删除列**时跟着挪
  （删除的正是筛选列就丢掉这条条件）；sheet 改名时条件跟着新目录名走，删除 sheet 时一起清掉。
- **不存盘、不跨窗口**：换个 workbook（新建 / 打开 / 导入）清空；窗口重载（`Ctrl+R`）也清空。
  它是视图状态，不是数据。
- **重投影不会静默清掉它**：条件只存"列号 + 允许值"，每次投影都从当前网格重新算
  `filterHiddenRows`，所以改一格、撤销 / 重做、插入行、加行（形状变化导致整份重建）、
  保存后推快照之后，筛选都还在，而且**不会把筛选隐藏写成真的隐藏规则**。
  多列条件之间是 **AND**（任一列不匹配就藏）。
- **第 0 行是表头，永远可见、不参与匹配**：`data.tsv` 的第一行就是表头
  （schema 的列名、`checkHeaderConsistency`、导入导出都按它算），所以筛选**永不**隐藏第 0 行，
  值清单也只列数据行的值。状态条上的 `M / K` 只数数据行，分母写明「数据行，不含表头」。
- **表头为空 / 不存在的列不能作为筛选依据**：判据与 `header/empty-column` 一致
  （`cellValue(cell).trim() === ''`；数据比表头宽时多出来那几列同理，`header/row-too-wide`）。
  面板里这些列标置灰；已有条件若指向这样的列会被剔掉，状态条注明「N 列因表头为空未生效」，
  **不静默按空值匹配**。

界面：

- 状态条（工具栏下方，与「已隐藏」提示条同一位置）常驻一句
  `筛选：N 列 · 显示 M / 共 K 行（数据行，不含表头）` 和一个「清除筛选」按钮；
  没有筛选条件时整条不出现。`M` 是没被筛掉的数据行数（手动隐藏的行照旧由「已隐藏」提示条负责，
  不算在筛选头上）。
- 面板里的列标右上角有个小点，表示这一列参与了筛选；`全选` 等价于这一列不筛。
- **选中行被筛掉时，选区落到第一个可见的数据行**（同时跳过手动隐藏与筛选隐藏的行），
  不会悬空；表头永远可见，但不拿它当落点。只处理被筛选藏起来的行，手动隐藏的既有行为不变。
- 面板开着时是模态的：`Esc` 关闭，其它快捷键不跑；关闭 = 取消，什么都不改变。

单测在 `test/grid-filter.test.ts`（匹配 / 多列 AND / 表头不参与 / 空表头列被剔除 / 去重值排序 /
清除只恢复筛选行 / 列号映射），e2e 在 `apps/desktop/e2e/filter.test.mjs`（磁盘零变化、筛选下改一格、
手动隐藏与筛选互不影响、切表与重建后仍在、选区落点、表头仍可见 + 多列 AND + 插列后列号重映射），
全部直读磁盘字节。

## 按列排序（文档动作）

入口是工具栏「升序 / 降序」、网格右键菜单与原生「编辑」菜单（命令 `data.sort-ascending` /
`data.sort-descending`）。选中某一列的单元格或整列，执行后：

- **只排数据行**：第 0 行是表头，永远不动；至少要两行数据；
- **整行随数据走**：值、`formula.tsv` 条目、行高 / 隐藏 / 单元格规则一起换位；
- **一笔 `rows.sort` 事务**（进 dirty、进撤销栈，`Ctrl/Cmd+Z` 直接换回旧快照）；
- 完成后选区落到排序列的**第一个数据行**。

**引用语义：不重写，但不静默。** 排序和 Excel 一样不改公式里的 A1 引用；范围之外的公式
（表头 `=SUM(A2:A4)`、别的表 `=items!A2`）排序后仍指向原行号。所以发事务之前
`grid-sort.ts` 会扫一遍所有公式：命中的公式格汇总成确认框（数量 + 最多 5 个
`表!坐标 + 公式片段`），确认才排序，取消则一个字节都不写。公式格自己就在被排序的行里时不弹
（它跟着行走）；整列引用 `A:A` 不报；解析不了的写法单独提示"无法判断"。

**有筛选时禁用**：筛选只改视图、排序改磁盘行序，两者混在一起用户会误以为只排了可见行。
状态栏提示先清除筛选（`sort.filterActive`）。

比较规则（与引擎共用 `@sheetdown/model` 的 `sortRowRange`）：两边都能解析为数字时按数值，
否则按不区分大小写的字符串；**空白永远最后**；相等保持原顺序（稳定）。跨行样式在置换后若
覆盖的行集合变了，会被拆成连续段并**留在原规则的位置**（保存时就地插入，保持层叠顺序）；
规则数超过 1000 条时给警告。完整口径见 [`docs/design/sort.md`](../docs/design/sort.md)。

单测在 `test/grid-sort.test.ts`（选区 → op、引用预检 / 整列 / 跨表 / 无法解析），e2e 在
`apps/desktop/e2e/sort.test.mjs`（升序行序、降序空白、公式坐标与重开值、样式拆分、撤销字节、
筛选拒绝、确认框取消、选区落点）。

## 列宽 / 行高拖拽

把手柄、幽灵线、光标全是**引擎自己的**（没有自叠一层热区：热区得自己复现表头坐标系，
缩放 / 冻结 / 滚动一变就错位）。我们只接管它松手时丢出来的那**一条**命令：

```
拖拽中：引擎只画一根幽灵线，不碰模型           → 0 事务
松手：  DeltaColumnWidthCommand{deltaX, anchorCol}
        ↓ 被我们换成“只记一下”的实现（不写引擎模型）
        style.set  B:B { width: 158 }            → 1 事务
```

- 拖拽期间 **0 事务、也不重建工作簿**：引擎那条 delta 命令被接管（先注销、再用自己的实现注册），
  `style.set` 只会在 pointerup 之后出现一次。
- `style.css` 里的数字就是引擎算的**最终值**（起始 + delta，取整），起止值都在 `grid-resize.ts` 里判：
  拖回原位（起始 == 最终）不发事务，也不产生脏标记。
- **Esc**：只标一个“下一次变化丢掉”的旗，松手时那条命令被丢弃并提示一句；
  旗在下一次 pointerdown 清掉，所以“按了 Esc 却没在拖”不会误伤下一笔。
- **列宽下限 12px**（spec 03 的 `style/width-min` 是 error）：松手时钳到 12 并说一句话，
  绝不写出一个存不进的值再让 check 报错。行高没有下限，但 `<= 0` 直接拒结。
- 范围：单列 / 单行。多列同时拖、双击自适应宽度不在这一轮。

**一条坑（顺手修了上一轮的一个渲染缺陷）**：把宽高 / 隐藏推给引擎时**不能**用
`set-row-data` / `set-col-data`——它们只在上游的 `COMMAND_LISTENER_VALUE_CHANGE` 表里
（只重画值），不在 `COMMAND_LISTENER_SKELETON_CHANGE` 表里（重算骨架）。骨架是脏的却不会重算，
结果就是：列宽在画布上不生效，而且引擎自己的拉伸手柄停在旧位置——**下一笔拖拽根本抓不到**
（e2e 一开始就是这么暴露的：第二笔拖拽引擎不派命令）。现在宽高走
`set-worksheet-col-width` / `set-worksheet-row-height`，隐藏走 `set-col-hidden|visible` /
`set-row-hidden|visible`，它们都在前一张表里。

## 末尾扩展：行能存，列只在有内容时存在

网格只会画到快照的 extent，而录新数据总发生在边界上。所以界面上有两件不同的事：

- **右键菜单的"在末尾加行"**：一笔 `rows.append`。空行**能**被文件表达——一条物理行 = 一行数据，
  行终符就是它，`a\n\n\n` 是 3 行（spec 02 §3）。所以它是脏的、会被保存、重开还在。
  加完之后**光标直接落在第一行新增行上**（`selectCell` 记一个待生效选区，形状重建完再落），
  接下来那一笔就是"录下一行"，不用再自己找。
- **右键菜单的"在末尾加列"**：只把 `draftColumns` 调大（视图状态，不进快照、不进 dirty）。
  空列在 `data.tsv` 里没有任何写法：列数取全表最大列数，而行末空单元格写出时一律省略。
  硬要保留只能写尾随制表符，那是非规范形态（`sd fmt` 会吃掉），所以不做。
  状态栏会直说这件事，不做一个"看起来成功、重开就没了"的按钮。

**录下一行必须先加行**——**这不是 bug，是取舍**。网格只画到快照的 extent，extent 之外没有格子，
所以"点在最后一行下面直接敲"在界面上不存在。正确动作是：右键菜单"在末尾加行"
（`sheet.append-rows`）→ 光标落进新增行 → 接着敲。比 Excel 多一步，这是拿"便利"换
"不扰乱重算时序"的结果，见下一段；捷径（属性栏按钮 / 快捷键）要做也不该改变这条语义。

**为什么没有"末尾常驻一格草稿行"**：本来想让"最后一行下面"直接能点（`draftRows` 默认 1）。
实测那个多余的行会挤动重算收尾的时序——`=A2*2` 那条 e2e 里，改完被引用的格之后
公式格上的 `f` 有一小段时间读不回来（`50` 也会被写成文本 `'50'`）。
所以这一版把它收回成 0，改由"加行 + 光标落位"承担。

## 行 / 列的中间插入 / 删除

右键菜单里多了六项：行的**在上方插入行 / 在下方插入行 / 删除行**（作用于当前选中的单元格或整行，
整列选区置灰；选 2 行插上方就插 2 行）与列的**在左侧插入列 / 在右侧插入列 / 删除列**（作用于当前
选中的单元格或整列，整行选区置灰；选 2 列插左侧就插 2 列）。也可以给命令传数量参数。
引擎自己的插行 / 删行 / 插列 / 删列命令（`sheet.command.insert-row-by-range` /
`remove-row-by-range` / `insert-col-by-range` / `remove-col-by-range`）都在
`beforeCommandExecuted` 里被接管：**取消引擎自己的 mutation**（引擎不先改模型、值也不会回流成
第二次 `cells.set`），换算成 `{ at, count }` 后提交**一笔** `rows.*` / `cols.*` 事务。
非法（例如删除被公式引用的行 / 列、插在表尾的空列）或遇到认不出的公式写法时，状态栏原样显示
Document 的拒绝原因（含公式坐标与原文），网格与磁盘都不动。

- 行与列共用一个前提：**`data.tsv` 能表达中间的空列（连续制表符）与空行，不能表达尾随空列**。
  所以 `cols.insert` 只能插在已有列之前或中间；插在表尾（`at >= 当前最大列数`，含空表）整笔
  拒绝并提示用「末尾加列」（那个按钮只是把编辑范围往右拓，不落盘）。
- 快照回来形状变了会整份重建；选区按 `grid-rows.ts` / `grid-columns.ts` 的规则在重建后落位
  （插入落在新插第一行 / 列或原位，删除后夹到合法行 / 列），不会回到 A1、也不会指向已不存在的
  行列。
- **撤销 / 重做**：统一的唯一栈在主进程（每个用户动作一步；`Ctrl/Cmd+Z` 撤销，
  `Ctrl/Cmd+Shift+Z` / `Ctrl/Cmd+Y` 重做），引擎自带 undo 栈始终保持为空；插入 / 删除行列与
  其它动作一样走快照撤销（不再有渲染层手写反向事务或 `rowUndoStack`）。撤销后快照回到操作前，
  保存写 0 个文件；保存过再撤销后保存字节仍逐字节恢复（详见 `docs/design/undo.md`）。

**后续候选（不在这一轮）**：在**最后一行按 Enter**时自动追加一行（并保持光标在下一行开头），
这样连"点加行"都不用。要落地得先确认两件事：① 它必须走同一笔 `rows.append`（不能是引擎的
"扩行"旁路）；② 引擎的形状变化会整份重建，撤销栈与选区都得接得住。另开一单。

`draftColumns` 按 sheet 记，换 workbook 就清空；`rows.append` 走的是 `Document.apply`，
与其它事务同一条校验（`count` 是 ≥ 1 的整数、行数不越 Excel 上限）。

## 公式 / 值的拖拽填充

拖选区右下角的小方块往下 / 右 / 左 / 上拖，填值与公式。引擎在松手时只丢出一条命令
`sheet.command.auto-fill`（参数形如
`{unitId, subUnitId, sourceRange, targetRange}`，四个角都是 0 起算闭区间；`targetRange` 是拖拽覆盖的
并集矩形，含源选区）。适配器在 `beforeCommandExecuted` 里接管它、取消引擎自己的填充
（不做序列推断、不复制样式、不进引擎 undo），改由 `grid-fill.ts` 构建**一笔** Document 事务：

- **值**逐格复制，不做序列推断（`1,2` 拖下去还是 `1,2`，日期不递增）；源矩形比目标小就按源矩形
  循环平铺取源，值保留源格的文本 / 数字类型。
- **公式**复制源原文，并用 `@sheetdown/codec` 的 `rewriteFormulaForFill` 按「源格 → 目标格」的偏移
  重写相对引用：`$A$1` 这类绝对引用不动，`$A1` / `A$1` 只动相对的那一半，区间两端各自判断，
  整行 / 整列只动对应轴；跨表前缀（`Sheet2!` / `'My Sheet'!`）原样保留、引用本身按同一规则偏移。
  认不出的写法（外部工作簿、命名区域、INDIRECT……）或偏移越界 → 整笔拒绝并说明是哪个公式。
- **语法闸门**：偏移后的公式交给引擎自己的 `LexerTreeBuilder` 判（与公式输入闸门同一个语法），
  过不了就整笔拒绝。
- **目标格原有公式条目被清掉**：`cells.set` 自己不会删 `formula.tsv` 条目（只改值保留条目），
  所以对「目标格以前是公式、这次不是」显式发 `formula.set null`；空源覆盖走 `cells.clear`。
- **一笔事务内的顺序**：先 `formula.set`（新增 / 改源 / 清旧条目），再 `cells.set` / `cells.clear`
  （目标值）。公式目标格的值先由引擎预写公式、等重算静默后读回；因这次填充而变化的其它既有公式格
  的值也一起收进同一笔，避免下一次快照同步把中间态写坏。
- **不复制样式**：填充只带值与公式，`style.css` 一个字节都不动。样式是规则式的，复制「生效样式」
  会把它压成一条条新规则、甚至覆盖目标原有的规则——要带样式得单独设计，这一轮不做。
- **越界整笔拒绝**：目标超出当前数据范围的行数 / 列数 → 不发事务、不自动扩行 / 扩列，状态栏提示
  先「在末尾加行 / 加列」（空列 / 空行不走填充的旁路，仍只由 `rows.append` / 末尾加列承担）。
- **只作用于当前表**：`unitId` / `subUnitId` 不是当前挂着的 sheet 时不处理。向内拖拽缩小、
  斜向拖动也不做（保守拒绝并提示）。
- **选区**：填充后选区落在源 ∪ 目标区（与引擎自身的填充后选区口径一致），不回到 A1；
  事务被接受后继续压住引擎的值变事件直到下一份快照同步落地，避免中间态变成第二笔事务。
- **撤销**：一次拖拽 = 一笔事务 = 一步 `Ctrl/Cmd+Z`；引擎自带 undo 栈始终保持为空。

## 查找 / 替换

`Ctrl/Cmd+F`（`edit.find`）打开浮条，`Ctrl/Cmd+H`（`edit.replace`）打开带替换行的浮条。
浮条浮在网格右上角，**不主动把键盘焦点从网格抢到输入框**：打开后直接打字由 window 捕获阶段
路由进查询框，`Enter` / `Shift+Enter` 跳命中，`Backspace` 删字符；也可以自己点输入框按普通输入框
输入（含中文 IME）。`Esc` 关闭浮条并把焦点还给网格；关闭只收起界面状态，不动文件快照、`dirty` 与磁盘。

- **范围**：只搜**当前 sheet**（不跨表）的快照：**单元格文本**与**公式源原文**都参与子串匹配。
  不读盘、不发 IPC。公式格即使缓存值为空，也能通过公式源被搜到。
- **匹配**：默认不区分大小写，浮条上的「区分大小写」开关打开后区分；只做子串匹配，**不做正则**。
  每个命中**格子**算一个匹配（同一格多处命中仍算一格），顺序按行优先（行 → 列）。
- **导航**：`Enter` → 下一个，`Shift+Enter` → 上一个；命中的格子被选中并滚到可见。
  **两端绕回**：最后一个的下一个回到第一个，第一个的上一个到最后一个；还没有当前命中时
  `Enter` 选第一个、`Shift+Enter` 选最后一个。查询 / 选项 / 当前表内容变化后当前下标复位，
  计数显示为 `当前/总数`（尚未导航时为 `0/总数`）。
- **替换**：单次替换只改当前命中格（尚未导航时按第一个命中），一笔事务；
  「全部替换」把所有改动合成**一笔**事务（一步 `Ctrl/Cmd+Z` 全部回到原样）。
  替换文本按 `fromGrid` 的「值类型由字面量决定」规则落成 `Cell`：数字写法落 `number`、其余落 `text`、
  空串走 `cells.clear`。同一格里的所有命中都替换，替换文本里的模式串不再递归替换。
- **公式格不参与替换**：公式格命中时允许跳过去看，但单次 / 全部替换都**跳过**它并计数，
  状态栏告诉用户「跳过 N 个公式格」（全部替换时 `formula.tsv` 一个字节都不动）。
  公式格被跳过后仍是命中，所以全部替换之后计数可能剩下那些公式格。
- **空模式串不发事务**：查询为空时计数 `0/0`，替换按钮动作直接返回，不产生任何事务。
- **性能**：命中计算只读快照投影（`grid`）；输入停顿 120ms 后才重算（防抖），5000 行的表
  不会每敲一个字符就卡一下。`Enter` / 替换动作会同步重算一次，不依赖防抖计时器。
- **不接管引擎自带查找**：交互全部自己做，改动只走 `set-range-values` 那一笔事务；
  引擎自带的查找 UI（如果未来版本有）不参与写路径。

## 新建 workbook 与 sheet 管理

这一轮把"从零建一个项目"接上了：空状态就能新建 workbook，侧栏能新建 / 重命名 / 删除 sheet，
全程不用命令行。

**新建 workbook 的目录语义**：workbook 就是目录。入口是空状态的「新建 workbook…」与
`CmdOrCtrl+N`（同一个命令 id `workbook.new`）。主进程弹"另存为"式对话框（默认名 `untitled`，
**不设 filters**），返回的路径就是 workbook 目录：

- 不存在 → 建目录；存在且**空** → 允许（与 `sd init` 同口径）；
- 存在且非空 / 是一个文件 → 拒绝，**零字节写入**，说清"这个位置已经有东西，不会覆盖"；
- 名字不合法 → 交给 `sheetNameProblem`（与 sheet 目录名同一套判据）。

目录与 `index.sd` 的字节**只由 `writeWorkbook` 产生**（ADR-003：只有一个写路径），桌面壳不手写
`index.sd`。新建出来的 workbook 有 **0 张表**——`sd init` 的口径；界面会提示去点「新建表」。
新建会**在当前窗口开一个新标签**（`TabInfo` 由主进程推来），原来的标签连同未保存改动原样留着；
所以新建不再需要 dirty 守卫，一个字节都不会被覆盖。

**sheet 的三个动作都只是事务**：`sheet.create` / `sheet.rename` / `sheet.delete` 交给
`Document.apply`，进 dirty，`Ctrl/Cmd+S` 才落盘。界面不为"立即反映"去动磁盘。

- **新建表**：侧栏表列表上方的「新建表」。默认目录名依次 `Sheet1` / `Sheet2` …（`sheet-names.ts`）：
  新建是高频动作，用自动名可以一键完成；不满意就在侧栏重命名，不必多一个模态。
  重名先在本地避开——`WorkbookSnapshot.reservedSheetDirs` 同时包含快照里的 sheet 与**磁盘上还占着
  名字的旧目录**（删掉 / 改名前的名字要等保存完成才腾出来），比较不分大小写。真正的判据仍在
  `Document.apply`（`save/dir-taken`）。
- **重命名**：右键 sheet →「重命名」，就地在侧栏这一行改。改的是**目录名**（sheet 身份），
  有 `meta.name` 时一并同步；公式里的旧名**不自动改**，`sheet.rename` 的 warnings（"有 N 个公式
  可能引用了旧名"）原样显示在状态栏里，不吞。
- **删除**：右键 →「删除」，**确认框**说清"目录移到 `.trash/`，保存后生效，`Ctrl/Cmd+Z` 可撤回"。
  删除可 `Ctrl/Cmd+Z` 把表及内容恢复回来；保存后撤销再保存会把目录与文件建回来（原目录也仍在
  `.trash/`）。`.trash` 靠点开头天然不是 sheet，界面与代码都不为它加特例清单。

新建 / 删除会改变形状，网格整份重建（与加行 / 加列同一条 `projectionKey` 路径）；新建之后焦点
落到新表。**空表**在网格里至少画一格（`renderedRows` / `renderedColumns` 的 `max(..., 1)`），
所以「新建表 → 直接敲」不需要先加行；写进一格之后 extent 才变成 1 行。非空表末尾之外的落点
仍然要先加行（见上一节）。

## 命令注册表

`id / title / shortcut / enabled` 只有一份，在 `apps/desktop/src/shared/commands.ts`
（主进程建菜单也用它）。`run` 按端注册：主进程跑原生动作，渲染层跑状态切换。外壳命令之外还有
清除内容、三个 sheet 结构命令、十个样式命令、四个隐藏行列、一个筛选、两个末尾扩展，以及
四个应用级入口（快速打开 / 工作区搜索 / 设置 / 快捷键一览）：

| id | 标题 | 快捷键 | 渲染层做什么 |
| --- | --- | --- | --- |
| `workbook.new` | 新建 workbook… | CmdOrCtrl+N | `window.sheetdown.newWorkbook()`（空状态按钮与菜单同一个 id） |
| `workbook.open` | 打开 workbook… | CmdOrCtrl+O | `window.sheetdown.open()` |
| `workbook.reload` | 重新加载 | CmdOrCtrl+R | `window.sheetdown.reload()` |
| `workbook.save` | 保存 | CmdOrCtrl+S | `window.sheetdown.save()` |
| `workbook.review` | 审阅改动… | CmdOrCtrl+Shift+S | `window.sheetdown.review()` → 只读审阅面板（不写盘、不改状态） |
| `edit.undo` | 撤销 | CmdOrCtrl+Z | `window.sheetdown.undo()`（主进程唯一快照栈） |
| `edit.redo` | 重做 | CmdOrCtrl+Shift+Z（别名 CmdOrCtrl+Y） | `window.sheetdown.redo()` |
| `edit.clear` | 清除内容 | Delete（归引擎，应用层不抢键） | 转交 `sheet.command.clear-selection-content` → 一笔 `cells.clear` / `formula.set` |
| `edit.find` | 查找 | CmdOrCtrl+F | 打开查找浮条（不抢网格焦点；`Esc` 关闭并还焦点） |
| `edit.replace` | 替换 | CmdOrCtrl+H | 打开带替换行的查找浮条，替换走一笔 `cells.set` / `cells.clear` 事务 |
| `sheet.select` | 切换 sheet | — | 接收 sheet 目录名，切当前表 |
| `sheet.next` | 下一张 sheet | CmdOrCtrl+PageDown | 循环切下一张 |
| `sheet.create` | 新建 sheet | — | `sheet.create` 事务（右键菜单与侧栏同一个 id） |
| `sheet.rename` | 重命名 sheet | — | 接收目录名，进入侧栏的行内重命名（`sheet.rename` 事务） |
| `sheet.delete` | 删除 sheet | — | 接收目录名，先弹确认框，确认后 `sheet.delete` 事务 |
| `workbook.import` | 导入 xlsx… | — | `window.sheetdown.importXlsx()` → 弹"改目录名"→ `importConfirm` |
| `workbook.export` | 导出 xlsx… | — | `window.sheetdown.exportXlsx()`，结论写进状态栏 |
| `style.*` | 十个样式命令 | 部分有 | 工具栏按钮 → `style.set`（见上） |
| `view.hide-rows` | 隐藏行 | CmdOrCtrl+9 | `style.set` `2:4 { hidden }` |
| `view.hide-columns` | 隐藏列 | CmdOrCtrl+0 | `style.set` `B:C { hidden }`（缩放重置是 `CmdOrCtrl+Alt+0`） |
| `view.show-rows` | 取消隐藏行 | CmdOrCtrl+Shift+9 | `style.set` … `{ hidden: false }` |
| `view.show-columns` | 取消隐藏列 | CmdOrCtrl+Shift+0 | `style.set` … `{ hidden: false }` |
| `view.filter` | 筛选… | CmdOrCtrl+Shift+L | 打开筛选面板；只改 `Grid.filterHiddenRows`（零事务、不写盘） |
| `view.quick-open` | 快速打开 | CmdOrCtrl+P | 打开工作区路径索引浮层，选中即按目录去重打开 |
| `view.workspace-search` | 在工作区中搜索 | CmdOrCtrl+Shift+F | 跨 workbook 内容搜索（主进程读盘；纯视图面板） |
| `view.settings` | 设置… | CmdOrCtrl+, | 打开设置页：自动保存 / 语言 / 只读的版本号与工作区路径 |
| `view.shortcuts` | 键盘快捷键 | F1 | 打开从命令元数据生成的快捷键一览（设置页里也有链接） |
| `sheet.append-rows` | 在末尾加行 | — | `rows.append`（空行会存盘，它是一行真的数据） |
| `sheet.append-columns` | 在末尾加列 | — | 只把 `draftColumns` 调大；空列写不进 `data.tsv` |
| `sheet.insert-rows-above` | 在上方插入行 | — | 按选区行数发 `rows.insert`（`at = selection.row`） |
| `sheet.insert-rows-below` | 在下方插入行 | — | 按选区行数发 `rows.insert`（`at = selection.row + rows`） |
| `sheet.delete-rows` | 删除行 | — | 按选区发 `rows.delete`；被公式引用时拒绝并说明是哪个公式 |
| `sheet.insert-columns-left` | 在左侧插入列 | — | 按选区列数发 `cols.insert`（`at = selection.col`） |
| `sheet.insert-columns-right` | 在右侧插入列 | — | 按选区列数发 `cols.insert`（`at = selection.col + cols`；表尾会被拒绝并提示末尾加列） |
| `sheet.delete-columns` | 删除列 | — | 按选区发 `cols.delete`；被公式引用时拒绝并说明是哪个公式 |

导入分两段：先只选（文件 + 父目录），再确认目录名。界面只在第二段出现一个提示框，
不改名字就按"文件名去扩展名"直接导入；导入写进新目录并在**当前窗口开一个新标签**，
其它标签原样不动。丢弃报告按目录记，标签激活后取一次。
失败（目标非空 / 容量超限 / 非法 sheet 名）留在提示框里报 `code` + 一句人话，让用户改个名字重试。

快捷键监听挂在 **window 的捕获阶段**并 `stopImmediatePropagation()`：网格引擎自己也有一批同名键位
（`Ctrl+R` 在表格里是"向右填充"），落在冒泡阶段就已经被它先吃掉了。应用级命令优先。

## 设置页与快捷键一览

两个都是渲染层的模态浮层：`Esc` 关闭，关闭后把焦点还给网格（弹窗不会抢了焦点不还）。

- **设置页**（文件 →「设置…」，`Ctrl/Cmd+,`）v1 只有：自动保存开关（接 `settings.json` 的
  `autoSave`）、主题（`theme: system | light | dark`，与原生菜单同一份状态，走主进程
  `switchTheme`）、界面语言（与原生菜单同一份状态，走主进程的 `switchLocale`）、只读的版本号与
  工作区路径。可改项当场生效，由主进程原子写 `settings.json`；渲染层不自己存一份。
  主题只作用于外壳（`--sd-*` CSS 变量 + `<html data-theme>`），网格画布保持文件真实颜色：
  **深色模式不改表格颜色，屏幕色就是文件色**。详见 [`docs/design/theme.md`](../../docs/design/theme.md)。
- **快捷键一览**（`F1`；视图菜单与设置页里也有入口）从 `commands.ts` 的
  `id / titleKey / shortcut` 生成，**界面里没有第二份快捷键表**。分组按 id 前缀：
  `workbook.*` → 文件，`edit.*` → 编辑，`view.*` → 视图，`style.*` → 格式，其余 → 数据；
  `shortcut === null` 的命令不出现。搜索框按标题（当前语言）/ 按键写法 / 命令 id 过滤。
  `CmdOrCtrl` 显示成 `Ctrl`（macOS 上 `⌘`）。纯函数在 [`src/shortcuts.ts`](src/shortcuts.ts)，
  单测在 `test/shortcuts.test.ts`。
- 主进程只提供设置事实与写入口（`getSettings` / `setAutoSave` / `setTheme` / `setLocale`）；
  工作区路径沿用现成的 `getWorkspace()`。

## 可编辑是怎么放开的

Univer 侧只拆了两道闸：`workbook.setEditable(true)`，以及不渲染工具栏 / 表头菜单 / 右键菜单 /
Univer 自带的公式栏（那是**这次不做**的编辑面，不是"只读"的保证；应用自己的那条公式栏在网格上方，
见「公式栏：显示与编辑」）。仍然成立的约束：每次只挂一张 sheet（切表就换一份
工作簿）、数据源是快照的副本、以及**没有写文件的路径**。

## 网格右键菜单

菜单是**应用层自己的**（Univer 的 `contextMenu` 关着）：一个 `window` 捕获阶段的 `contextmenu`
监听开菜单。挂在捕获阶段的原因与快捷键一样——落在冒泡阶段可能已经被网格引擎挡住。菜单项**只调
已有命令**：标题、快捷键、禁用判据与原生菜单 / 工具栏同源于
[`apps/desktop/src/shared/commands.ts`](../desktop/src/shared/commands.ts)，结构在
[`src/grid-menu.ts`](src/grid-menu.ts)（纯函数，单测在 `test/grid-menu.test.ts`）。

分段（从上往下）：剪切 / 复制 / 粘贴 → 清除内容 → 行 / 列插删 → 排序 / 筛选 → 隐藏 / 取消隐藏 →
冻结 / 取消冻结 → 末尾加行 / 加列 → sheet 新建 / 改名 / 删除（最后一段，与侧栏 sheet 菜单同一批命令）。

- **右键与选区**：点在当前选区**内部** → 保留原选区（多选之后还能继续操作）；点在**外部** →
  选区移到那一格（Excel 行为）。这是引擎在 `pointerdown` 里做的，菜单只记下打开那一刻的选区。
- **禁用态**：整行选区下"插入 / 删除列"和"排序"置灰；整列选区下"插入 / 删除行"置灰；
  隐藏 / 取消隐藏只认对应轴的整行 / 整列选区；A1 不能冻结；没有选区时剪切 / 复制 / 粘贴、
  清除与行 / 列操作都不可点。不交假按钮。每个项有 `data-testid="menu-<命令 id>"`，标题走中英两套词表。
- **焦点**：菜单打开与关闭都不拿焦点（按钮的 `mousedown` 阻止默认行为）；`Esc` 关闭并把焦点还给网格。
- **剪切 / 复制 / 粘贴**：只转交引擎自己的命令（`univer.command.cut|copy|paste`），不接管系统
  剪贴板的读写，也不另写一条粘贴实现。`Ctrl+X / C / V` 仍归引擎（编辑器里也要用），菜单里的
  快捷键只是提示、应用层不抢键。粘贴在引擎里落成 `sheet.mutation.set-range-values`：公式闸门
  在 mutation 层也挂了一道，非法公式整笔取消、零事务、不改值（见上文“公式：输入与删除”）。
  清除内容走的是 `sheet.command.clear-selection-content`（命令入口，`beforeCommandExecuted`
  能看到 ranges），照常折成一笔 `cells.clear` / `formula.set` 事务。
- **验证边界**：真实系统剪贴板没有在本机 / CI 验证（文件会话里 `navigator.clipboard` 不可靠）；
  e2e 用覆盖 `navigator.clipboard` 的内存替身走同一条引擎粘贴管线。

## 脏状态与状态栏

未保存标记只有一个来源：`dirtyUnits().length`（随快照下发）。它同时决定大写意处的三件事——
侧栏的 `未保存 N 处`、窗口标题的 `•`、以及"保存"命令是否可用。保存之后主进程推新快照，标记自动消失。
导出**不另立一套判据**：有未保存改动时主进程先弹"保存并导出"，取消就一个文件都不生成。

状态栏说人话：写了哪些文件、`absorbedExternal` 非空时“已吸收外部改动 N 处”、`save()` 的错误是一句
人话加一个 code。冲突不在这里说，它开面板（见下一节）。

## 视图缩放

入口是**状态栏右侧**那个控件：`−` / 当前百分比 / `＋`。点百分比本身回到 100%——这是主要入口，
快捷键只是补充：`Ctrl/Cmd+=`（或 `Ctrl/Cmd+Alt+=`）放大、`Ctrl/Cmd+-`（或 `Ctrl/Cmd+Alt+-`）缩小、
`Ctrl/Cmd+Alt+0` 回到 100%。

**键位不抢已有含义**：`Ctrl+0` 仍然是 Excel 的「隐藏列」（`view.hide-columns`），缩放重置因此加了 `Alt`；
`Ctrl+=` / `Ctrl+-` 引擎自己也绑着（`ChangeZoomRatioCommand`，±20%）且**含义相同**，我们接过来只是把步进
统一成 10%，并让状态栏与画面共用同一份比例——想完全避开引擎那条绑定时用 `Ctrl+Alt+=` / `Ctrl+Alt+-`。
Windows 上 `Ctrl+Alt` 与 AltGr 等价，某些键盘布局 / 输入法可能截走 `Ctrl+Alt+0`；点状态栏百分比是兜底入口。

- **范围 50%–200%，步进 10 个百分点**；到 50% / 200% 时对应按钮置灰，快捷键按了也不动。
- **用引擎自己的缩放**（worksheet 的 `zoomRatio` 配置 + `SetZoomRatioCommand`），不叠 CSS transform。
  建表时把比例直接写进 worksheet 数据（重建第一帧就对），运行中改比例才发那条命令。
  它缩的是整块 `scene.scale`：行列头、冻结、滚动条、拉伸手柄与命中判定一起按比例算，
  所以"看得清也点得准"由引擎保证，我们一行坐标校正都不写。工具栏 / 公式栏 / 状态栏不跟着缩。
- **纯视图状态**：不写盘、不进 dirty、不进撤销栈、不进快照，关窗口就回到 100%。
  单测在 `test/grid-zoom.test.ts`，e2e 在 `apps/desktop/e2e/zoom.test.mjs`（两端都钉住"三件套字节不变"）。
- **每个标签一份**：一个窗口里能开几份 workbook，列宽与密度各不相同，缩放读的是"这一份文档有多挤"；
  切标签切回来还是自己那份，新开的标签从 100% 开始。同一标签里切 sheet 仍用同一个比例。
- **重建不丢**：换表 / 换形状会 dispose 整个工作簿，适配器把比例记在自己身上，重建之后重新贴上去
  （`adapter.ts` 的 `applyZoom`）；跨表点选临时挂出来的表也按当前比例建。
- `Ctrl/Cmd + 滚轮` 不缩放：引擎自带的滚轮缩放只改引擎里的比例、不经过这份状态，状态栏会与画面打架；
  Chromium 还可能把整个界面一起缩了。入口只有状态栏与上面那几条快捷键，比例永远只有一份。
- 命中精度的证据链（e2e）：150% 下读 `probe.zoom()`、量两条列边界间距（×1.5）、
  点 C4 看选区落在 C4、拖填充柄 C2→C5 看逐行公式与落盘结果。

## 审阅改动（保存前 diff 审阅）

命令 `workbook.review`（菜单「文件 → 审阅改动…」/ `Cmd/Ctrl+Shift+S`）打开一个**只读的审阅面板**，
让用户在保存前看清"这一轮到底改了什么"。**保存的默认行为不变**：`Ctrl/Cmd+S` 仍然直接保存；
审阅不是强制门，关掉面板什么都不发生，面板里的「保存」按钮走的是同一条 `save()` 路径。

- **数据只来自内存**：主进程 `Document.review()` 比较当前快照与 baseline（不读盘、不写盘、
  不推进 revision、不动 dirty、不进撤销栈、不触发重算）；同一快照重复打开得到同一份模型。
  设计见 [`docs/design/review.md`](../../docs/design/review.md) 与 ADR-013。
- **粒度**：按 sheet 分组，组里再分 `data.tsv` / `style.css` / `formula.tsv` / `meta.toml`，
  目录动作（将新建 / 改名 / 移到 `.trash/`）与 `SavePlan` 的结构动作同源。
  - `data.tsv`：行新增 / 删除 / 修改；修改行只列改了的单元格（`B 列（name）：旧 → 新`），不刷整行；
  - `style.css`：规则新增 / 删除 / 改 decl（属性旧 → 新）；
  - `formula.tsv`：公式格新增 / 删除 / 旧式 → 新式；
  - `meta.toml`：键的旧 → 新。
- **上限**：模型层最多带出 500 条（`REVIEW_ITEM_LIMIT`），`total` / `hidden` 仍准确；
  面板底部写「还有 N 处未显示」。投影在 `review-panel.ts`（把同一修改行的单元格合成一项），
  展示组件在 `ReviewDialog.tsx`（`data-testid="review-panel"` / `review-empty` / `review-truncated`）。
- **空状态**是一句「没有未保存的改动」；中英词表齐全；打开时快捷键暂停、`Esc` 关闭。

## 保存冲突面板

`save()` 撞上冲突时**一个字节都没写**，主进程把单元清单推上来（`onSaveConflict`），面板在这里打开。
条目由 `conflict-panel.ts` 从 base / ours / theirs 三元投影出来，是纯函数：

- `key` 由主进程给（`unitKey()`），提交选边时就是它——渲染层不自己拼第二份写法；
- 每个边是 `{ present, empty, summary, detail }`。**`present: false` 与 `empty: true` 是两件事**：
  前者是“这一边没有这一行 / 这条规则 / 这个键 / 这张表”（文件里没有那个字节），后者是“有、但内容是空的”
  （行还在，只有一个行终符）。任何 `?? []` 都会把“对方删了这行”说成“清空这行”，存回去就长出一行空行；
- `whole: true` 的条目（目录级冲突）整份取一边，不逐单元混着拼；根目录单元（`dir: '.'`）不可调和，
  面板照列但不给提交；
- **选边没有默认值**：每一项都要显式点一下，`completeOf()` 为假时“确认并保存”是灰的；
  “全部取我的 / 对方的”只是把每个键显式写上，不是“其余按默认算”；
- 另有两个独立出口，各自要二次确认（同一张卡片里就地确认，不再叠一层系统对话框）：
  `resolveReload()`（丢弃本地、磁盘不变）与 `resolveKeepMine()`（跳过冲突闸门再存一次，仍只覆盖我们脏的区间）。

## 诊断面板

面板只有一套诊断，来源由快照的 `checkSource` 指明：

- **`disk`（干净）**：`checkWorkbook` 的输出原样展示（级别 / code / 文件与位置 / 消息 / 统计），
  与 `sd check` 同一份实现；UI 不新增、不合并、不重新判断任何一条。
- **`memory`（有未保存改动）**：面板按**当前编辑内容**重算，标题旁出现「基于未保存内容」标签。
  编辑停下来 300ms 后更新一次（防抖），并且只重算改动过的那张表；公式引用只在公式或表集合 / 表顺序
  变化时重算。保存成功、或撤销回干净状态后自然变回 `disk`，标签消失，不会出现"保存了但列表还是旧的"
  或两套诊断并存。

两条路径**共用同一套纯函数**（`@sheetdown/check` 的 `checkSnapshotData` / `SnapshotCheckCache`），
不要在 `openWorkbook` 与桌面主进程各写一份校验器。`schema.toml` 只在**打开**与"盘变了"（保存 / 重载）时
读一次，不会在每次改格时读盘；编辑期间改 `schema.toml` 会在下一次保存（或重载）后生效。

进内存路径的码（`SNAPSHOT_CHECK_CODES`）：

```
header/duplicate-column  header/empty-column  header/row-too-wide
schema/bad-file  schema/unknown-sheet  schema/unknown-column  schema/required
schema/type-mismatch  schema/enum  schema/range
formula/ref-sheet-missing  formula/ref-self  formula/ref-cycle  formula/ref-unparsed
```

只属于磁盘路径的码（"关于文件形态"，编辑期无法从快照判断，脏的时候仍显示磁盘那份）：
`formula/not-verified`、`layout/not-canonical`、`workbook/*`、`file/bom`、`tsv/*`、`style/*`、
`sheet/*`，以及 `formula.tsv` / `meta.toml` 的解析诊断（`formula/bad-*`、`formula/duplicate-coord` …）。
脏的时候这些码与内存诊断合并展示；`SNAPSHOT_CHECK_CODES` 里的磁盘条目会被滤掉，同一个问题只出现一遍。

**能从诊断跳过去**：带机器可读格坐标的诊断条目（`formula/ref-*` 与 `schema/*` / `header/*`）在列表里可以点
（或聚焦后按 Enter / 空格）——切到目标 sheet 并选中目标格，跨表引用就跳到被引用的表与格。
坐标直接取 `CheckIssue` 的 `sheet` / `row` / `col`，**不解析人读文案**（判定在 `diagnostic-target.ts`；
其它诊断的 row / col 是文件行列，不当格坐标用）。
目标表不存在（如 `formula/ref-sheet-missing` 引用的表已被删 / 改名）时不跳转，也不假装跳了，状态栏说明是哪张表不存在。
跳转只是视图动作：不产生事务、不改 `dirty`、不推进 revision、不进撤销栈，也一个字节都不写盘。

导入出来的窗口在同一块面板上方多一行**丢弃报告摘要**：`导入丢弃 N 条（合计 M 处）：合并单元格 1 处、样式 2 处`。
不弹几十行明细：完整列表（sheet / 特性 / 首个位置 / 详情）点「查看详情」才展开。
这份报告是**一次性**的（主进程取走即删），不会跟着目录长期留着。

## 编辑回路的粒度约定

1. **一次用户动作 = 一个 Transaction**。粘贴一块、撤销一步、批量填充，都折成一笔事务交出去，
   不是每格一笔。Document 的 `apply` 是原子的：要么全通过、要么整笔拒。
2. **撤销 / 重做栈归主进程，Document 只提供 `restoreSnapshot` 能力（ADR-012）**。
   每个用户动作记一步操作前 / 操作后快照；渲染层只发 `undo()` / `redo()` 命令并重投影结果，
   引擎自带的 undo 栈始终保持为空。撤销后 dirty 由内容比较自动得出，"改了又改回去"自然回到 clean。
3. **脏单元是整行、网格是单元格级，这是有意的分层。** `data.tsv` 的写回就是整行替换（行级
   patch 才能做到"只改该改的字节"、保留未触碰字节），而 UI 需要的是单元格粒度。两者不是缺陷，
   也不要为了让它们一致而在任何一侧加转换层；冲突与吸收的粒度就按行算。

## 开发

渲染层没有独立的 dev server：`npm run dev` 在仓库根目录启动 electron-vite，
它会以 `apps/ui` 为 renderer root。单测：`npm test`（仓库根目录，vitest 会跑 `apps/*/test`）。

## 已知限制（这一轮明确欠着）

1. **选区更新是 150ms 轮询**（`selectionPoller`），不是事件驱动。引擎的 `selectionChanged$` 在
   `activate()` 这种程序化选中、以及一部分画布点击路径上不发，公式栏于是会停在上一格；
   轮询只读一个 range，比"猜哪些路径会发事件"便宜也可靠。代价是最多 150ms 的滞后。
   公式栏编辑期间轮询照常跑，但只影响"显示文本"，碰不到草稿；点选插入读的是 pointerup 之后
   引擎的真实选区，不依赖这条轮询。
2. **前导 `'` 的文本输入只在键盘路径生效**（规则见「前导 `'`：把输入按文本存入」）：现在能在应用里敲
   `'=A2*2`、`'=A2*` 这类以 `=` 开头的文本（spec 05 §1 那种 `session_var("k")>=1` 可以直接录），
   单个 `'` 存成空文本、`''abc` 存成 `'abc`、`'123` / `'+1` 仍是文本。粘贴、拖拽填充、导入不做这层
   引号转义（粘贴 `'abc` 就是字面值 `'abc`）；这层语义依赖引擎编辑器先剥引号并交来
   `t = FORCE_STRING` 标记，换引擎版本时需要重新验证。
3. **行列中间插入 / 删除已做，尾随空列仍然写不了**：行走 `rows.insert` / `rows.delete`、
   列走 `cols.insert` / `cols.delete`，并重映射对应轴的样式选择器、公式坐标 / 引用与
   `freeze_rows` / `freeze_cols`（§8.5）。中间空列用连续制表符可以表达，删列后宽度自然收缩；
   但**尾随空列写不进 `data.tsv`**（列数 = 全表最大列数，行末空单元格写出时一律省略），所以
   **不能插在表尾**（会拒绝并提示用「末尾加列」），GUI 的「末尾加列」仍只是把编辑范围往右拓、
   等真的填了内容才随内容落盘。插入 / 删除行列与其它动作一样都在统一撤销栈里。
4. **新敲一个公式通常是两笔事务**（源、值各一笔；见上）。两笔的含义都说得清，但"一次动作 = 一笔事务"
   在这条路径上不成立。
5. 共享公式展开不做；公式栏**可以编辑、也可以点选引用**（`Enter` 提交 / `Esc` 取消 /
   点网格插入引用，见「公式栏：显示与编辑」）；
   拖拽填充这一轮只做值与公式复制（不做序列推断、不复制样式，向内缩小与斜向拖拽拒绝），
   见上面的「公式 / 值的拖拽填充」。
6. **sheet 的新建 / 改名 / 删除都在统一撤销栈里**：删除要 `Ctrl/Cmd+S` 之后才真的进 `.trash/`，
   `Ctrl/Cmd+Z` 可以把表及内容恢复（已保存的删除撤销后再保存会把目录与文件建回来）；改名 / 删除
   之后，引用旧目录名的公式只收到一条警告，不会自动改。重载 / 换 workbook / 冲突解决 / 外部改动
   吸收会清空历史（见 `docs/design/undo.md`）。

## 拖放打开

从系统文件管理器把 workbook 目录或 `index.sd` 拖进窗口即可打开。渲染层只做两件事：在 window 捕获阶段监听
`dragenter` / `dragover` / `dragleave` / `drop`（只认 `dataTransfer` 带 `Files` 的外部拖入，树内 / 网格内拖拽不碰），
显示 `pointer-events: none` 的「松开打开」覆盖层（`data-testid="drop-overlay"`），并用 preload 的
`pathForFile(file)`（`webUtils.getPathForFile`）把 `File` 换成本地路径交给 `window.sheetdown.openDropped(paths)`。
分类、去重、记最近、提示全在主进程（与「打开」同一条 `openDir`，口径见 [`docs/design/workspace.md`](../../docs/design/workspace.md) §13）。
`dragover` / `drop` 一律 `preventDefault()`，同时挡掉 Electron 默认跳转到 `file://`。

## 界面语言（i18n）

界面 chrome 中英双语，词表在 `apps/desktop/src/shared/i18n/`（`zh-CN.ts` / `en.ts` / `index.ts`），
主进程与渲染层共用；不引第三方依赖。命令元数据只存 `titleKey`（`shared/commands.ts`），菜单与
按钮各自 `t(titleKey)` 解析。启动语言按 `SHEETDOWN_LOCALE` > `userData/settings.json` >
`app.getLocale()` 解析（`zh*` → `zh-CN`，其余 `en`）；`SHEETDOWN_LOCALE` 只用于 e2e 与排查。
菜单「语言 / Language」切换当场生效：重建原生菜单 + 通知渲染层重渲染，不 reload、不丢未保存改动、
不重建文档；应用内提示文案存词表键，状态栏也会跟着换语言。对话框标题 / 按钮 / 过滤器每次弹出时现取。
决定与取舍见 `docs/decisions.md` ADR-009。

### 没翻的例外（只有库层诊断）

界面自身不再硬编码中文文案：在 `apps/ui/src` / `apps/desktop/src` 里搜中文只会命中注释、
词表本身（`shared/i18n/zh-CN.ts`）以及 `App.tsx` 里 `DiscardFeature` 的原始键值映射表。
下列**库层**输出按原样展示，不翻译（下一刀再做）：

- `@sheetdown/check` 的诊断消息（`CheckIssue.message` / `code`），以及 `sd check` 同源的输出；
- `Document` / `@sheetdown/workbook` 的错误与警告：`Document.apply` 拒单的 `problem.message`、
  `DocumentOpenError`、`sheet.rename` 的旧名公式警告、`sheetNameProblem` 的目录名规则原文、
  `save()` 产生的 issues / 错误消息；`save/dir-taken` 等 code 标识本身也保持原样；
- `@sheetdown/xlsx` 的导入 / 导出库层消息：`XlsxImportError.message` / `XlsxExportError.message`
  原文，以及导入丢弃报告里 `DiscardItem.detail` 的原文（`DiscardFeature` 的原始词汇值是中文，
  界面只在显示摘要 / 特性名时映射成当前语言，不改库层类型）；
- 文档（`docs/`、`spec/`）与开发日志不在此列，不做翻译。
