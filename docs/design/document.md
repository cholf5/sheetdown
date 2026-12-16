# Document 引擎设计（v0.1）

> 状态：切片一至五已实现（打开与快照 · 单元格 / 样式 / formula / meta 事务 ·
> sheet 的新建 / 改名 / 删除 · 四类受管文件与结构动作的 SavePlan · 外部改动检测与三种解决方式 ·
> 行 / 列的中间插入 / 删除与其重映射）；
> 其余见 §7 · 决定见第 8 节 · 对应 [architecture.md](../architecture.md) §5.2 / §6 / §7
> 读者：作者与实现者。这里给结论，不给菜单；决定与规范落差集中在第 8 节。

## 0. 结论先行

1. **baseline 是字节**，不是语义。它等于"打开时从磁盘读到的原始字节"，并在每次成功写文件之后被替换成"我们刚写下的字节"。`managedFileSemanticsEqual` 只回答"语义没变"，永远是辅助判据，不是 baseline。
2. **保存 = 在最新磁盘字节上做区间替换（splice）**，不是"重新序列化整份文件"。未变字节逐字节保留，包括 CRLF、BOM、行末制表符、TOML 注释、style 的多行排版。
3. **`sd fmt` 是唯一有权改"语义相同、字节不同"的文件的东西。** 保存路径永不隐式规范化。
4. **dirty 由内容比较得出，不由操作历史得出。** 改了又改回去 = clean，用户不会被要求保存一个不产生 diff 的文件。
5. **冲突单位 = 会被整块重写的那个区间**，不是逻辑单元。`data.tsv` 是**行**，`style.css` 是规则，
   `formula.tsv` 是坐标，`meta.toml` 是**键**（文件整份重写，但语义单位是键），目录是**目录名**。
   同一行里两个人改不同列也算冲突——因为写回是整行替换。
6. **有 error 不写**，闸门在 `buildSavePlan` 里，跑在"拟写出的字节"上（不是磁盘现状）。写盘阶段再用"写前重读"兜住 check 看不到的那一层。
7. **样式事务按单元格粒度产生选择器**：字符串完全相同的最后一条规则就地改 decl，没有就追加一条（追加天然赢）。绝不去改 `B:B` 这种整列规则来表达"取消 B2 的加粗"。
8. **清空格子 / 删行时连带删 `formula.tsv` 的条目**，条目删光就删文件；只改值的公式格保留条目。
9. **冲突 = 单元级的三方比较，盘上零变化。** `save()` 先跑 `checkExternal()`：双方都改且结果不等就
   返回完整清单（每项带 base / ours / theirs）并**一个字节都不写**；语义相等只是字节不同（`sd fmt`）
   既不是冲突也不是吸收。出口只有三个：`resolveReload` / `resolveKeepMine` / `resolveMerge`。
10. **目录身份只有目录名，不看 inode、不看时间戳。** 外部改名 = 旧名"没了" + 新名"多了"（与 git 记
    delete + add 一致）；跨平台没有可靠 inode，而 inode 也解不了"两张表同名互换"。
11. **`reconcile` 是纯函数**：base / ours / theirs 进，merged + 冲突清单出，不读盘不写盘；
    `resolveMerge(choices)` 漏选任何一个结果不等的单元就**抛错并不写盘**，没有"静默默认"。
12. **Document 自己不持有 undo/redo 栈；撤销 / 重做栈归主进程（ADR-012）。** Document 只提供
   不可变快照与 `restoreSnapshot(snapshot, renames?)`（换回旧快照、baseline 不动、revision +1）；
   唯一的快照栈在桌面主进程 `WorkbookSession.history`，引擎自带的 undo 栈始终为空。
   不做 watcher 自动重载、不做逐 hunk 的合并 UI。理由见 §3.4、§6、§7 与
   [`docs/design/undo.md`](undo.md)。
13. 多文件保存**不原子**，只保证单文件原子。失败即停，已写文件的 baseline 前进，未写的留在 dirty 里重试，返回结果必须列出"哪些文件已经写成功"。

## 1. Document 是什么、不是什么

**是**：

- 一个 workbook 目录在内存里的**唯一权威模型**（快照），以及它的**唯一写者**。
- 事务的校验者与执行者（`apply`），保存计划的生成者（`buildSavePlan`），保存前 `check` 的执行者。
- UI / CLI / MCP 之上的那一层：谁想改文件，都得先变成事务交给它。

**不是**：

- 不是编辑器：没有选区、剪贴板、公式栏、网格投影（那是 `GridProjection` 的事）。
- 不是格式定义者：规范形态来自 `@sheetdown/codec`（`canonicalizeManagedFile`），Document 只调用，不另立一套。
- 不是 watcher：不轮询、不自动重载。
- 不是 xlsx 层：`writeWorkbook` / `importXlsx` 是**新建**路径，与 Document 无关（见 §6.5）。
- 不是冲突合并 UI：只提供"重载 / 覆盖 / 按单元调和"三个出口，不提供逐 hunk 的编辑界面（见 §2.5）。

一个 Document 实例绑定一个 workbook 目录，且是单实例。同时开两个 workbook = 两个 Document，互不感知。

### 1.1 快照 / revision / dirty

```ts
// 草图，未编译
interface Snapshot {
  readonly index: IndexFile;                      // 只有读，不参与编辑
  readonly sheets: ReadonlyMap<string, SheetSnap>; // key = sheet 目录名
}

interface SheetSnap {
  readonly dir: string;                   // 目录名 = sheet 身份
  readonly diskDir: string | null;        // 还占着磁盘上的哪个目录；null = 就叫 dir
  readonly data: SheetData;               // 已按全局列宽补齐（parseTsv 的结果）
  readonly rules: readonly StyleRule[];   // 原文 selector/decl，不改写
  readonly meta: SheetMeta | null;
  readonly formulas: readonly FormulaCell[];
  readonly extent: SheetExtent;
}
```

- **快照**：内存里"现在的内容"。不可变；每次 `apply` 产出新快照。UI 只读它。
- **revision**：快照的版本序号。`apply` / `reload` / 外部 rebase 各 +1。**保存不 +1**——保存不改变快照，只改变 baseline。它的用途只有一个：让 UI 丢掉过期的投影、让 SavePlan 能被标记出"这是哪一版算出来的"。
- **dirty**：**推导出来的集合**，不是布尔标志：

```ts
// 草图，未编译
type UnitKey =
  | { kind: 'cell';    sheet: string; row: number; col: number }
  | { kind: 'style';   sheet: string; selector: string }   // 只算该 selector 最后一条规则
  | { kind: 'meta';    sheet: string; key: string }        // name / order / freeze_rows / freeze_cols
  | { kind: 'formula'; sheet: string; coord: string }
  | { kind: 'sheet';   dir: string };                      // 存在 / 不存在

// dirty(unit) ⇔ !equal(snapshot 里该 unit, baseline 解析后该 unit)
type DirtySet = ReadonlySet<string>;  // UnitKey 的稳定序列化
```

`clean ⇔ dirty.size === 0`。没有单独的 dirty 布尔值，也没有"操作日志"。

一个例外要写死：`cell` 的比较单位是 `(row, col)`，但**patch 的单位是整行**——两者不同，见 §4.2。
`dirtyUnits()` 是单元格粒度（UI 需要）；**冲突与吸收是行粒度**（写回就是整行替换）。这两个粒度
不是一个东西，不要合并。

**保存时吸收外部改动**：写成之后 baseline 前进到"我们刚写下的字节"，
磁盘上那些**我们没碰、但值已经不是快照那份**的单位会被快照吸收——不吸收它们会立刻变成 dirty，
下一次保存就把别人的值写回旧值，那才是真正的吞数据。但吸收必须**看得见**：`save()` 的返回值带
`absorbedExternal`，形如 `['items:2', 'items:5-6']`（1 起算行号，同 sheet 连续行合成区间）、
`['items/style.css:3']`（那条规则在写出的文件里的行号）、`['items/formula.tsv:B2']`（坐标）、
`['items/meta.toml:name']`（键），以及 `['items']`（**整张表**的进出：外部新建 / 删除了这个目录）。
UI 要告诉用户"这次存盘顺带变了什么"。只有语义不等才算吸收
（CRLF → LF、`size: 012` → `size: 12` 这类写法变化不算）。

整张表的进出没有对应的文件写，`adopt()` 覆盖不到，所以 `save()` 里另有一段"结构吸收"：
外部新增的表进快照与 baseline，外部删掉的表从两边一起拿掉（否则会留下"快照里有、磁盘上没有"的
幽灵表，下一次保存把它当新表重建出来——那是真正的复活）。

### 1.2 状态机

```
Loading ──ok──> Ready(clean) ⇄ Ready(dirty)
  │                  │  ↑            │
  │                  └──┘ apply()    │ save()
  │                                  ↓
  └──fail──> Error            Saving ──冲突──> Conflict
                ↑                  │              │
                └── reload() ──────┘              ├─ resolveReload()   → Ready(clean)
                                                  ├─ resolveKeepMine() → Saving
                                                  └─ resolveMerge()    → Ready(dirty | clean)
```

| 从 | 事件 | 到 | 条件与副作用 |
| --- | --- | --- | --- |
| Loading | `openWorkbook` 成功 | `Ready(clean)` | 建立快照与 baseline（逐文件字节）；**error 级诊断不阻止进入 Ready** |
| Loading | `workbook/v1-layout`、`workbook/missing-index`、存储抛错 | `Error` | 不是可用 workbook；只能 `reload` |
| Ready | `apply(tx)` 校验通过 | `Ready(dirty \| clean)` | `revision + 1`；dirty 重新推导（可能仍是 clean） |
| Ready | `apply(tx)` 校验失败 | Ready（不变） | 返回问题列表，快照一个字节不改 |
| Ready | `save()` | `Saving` | 先 `checkExternal()`，再 `buildSavePlan()` |
| Saving | 有 `conflicting` 单元 | `Conflict` | **不写任何文件**；返回完整冲突清单（每项带 base / ours / theirs）|
| Saving | check 有 error | `Ready(dirty)` | **不写任何文件**，返回 issues |
| Saving | patch 自检失败 | 抛 `DocumentSelfCheckError` | 内部不变式被破坏：**不写任何文件、不进 issues**；调用方应当上报而不是重试 |
| Saving | 全部写成功 | `Ready(clean \| dirty)` | 每写成一个文件就前进它的 baseline；保存期间的编辑留在 dirty；外部只改没碰的单元进 `absorbedExternal` |
| Saving | 中途写失败 | `Ready(dirty)` | 已写文件的 baseline 前进，报告已写 / 未写；**不进 Error** |
| Saving | 写前重读发现刚变了 | `Conflict` | 闸门看不见的那一层（TOCTOU）；已写的不回滚 |
| Conflict | `resolveReload()` | `Ready(clean)` | 丢弃本地，以磁盘为新 baseline |
| Conflict | `resolveKeepMine()` | `Saving` | 跳过冲突闸门再跑一次保存（仍然只覆盖我们脏的区间）|
| Conflict | `resolveMerge(choices)` | `Ready(dirty \| clean)` | 磁盘成新 baseline，快照取 merge 结果；漏选就抛错、什么都不写 |
| Error | `reload()` | `Loading` | — |

`Error` 只表示"这个文档现在不可用"，不表示"上一次保存失败"——后者是 `Ready(dirty)` + 报告。

`phase` 只是**报告**：`'conflict'` 之后读快照、`apply` 都照旧可用（它们不碰盘）；
只有三种解决方式会把 `phase` 推回 `'ready'`。不把 `apply` 挡在冲突外面是故意的：
"解决之前还想再改一刀"是正常需求，挡它会逼出一个新的状态码。

Ready 状态下，非脏文件在磁盘上变了：**不改快照、不写**，只把文件标 `stale` 并在 UI 提示"磁盘上有新版本，可重载"。自动拉取等于监听回滚，本轮不做。

## 2. baseline

### 2.1 定义

```ts
// 草图，未编译
interface Baseline {
  // key = workbook 相对路径（'index.sd' / 'items/data.tsv'）
  readonly files: ReadonlyMap<string, { bytes: Uint8Array; text: string }>;
  // key = sheet 目录名；null 表示打开时磁盘上没有
  readonly sheetDirs: ReadonlyMap<string, null>;
}
```

三条硬规定：

1. **baseline 是原始字节**。`text` 是它的严格 UTF-8 解码，且入账时必须校验 `encode(text) === bytes`；不成立（非法 UTF-8）就**不许 patch 该文件**，只允许整文件重写并显式提示。理由：`readText` 会把非法字节换成 U+FFFD，写回去就是静默数据损坏——而"字节相等"正是我们全部安全性论证的地基。
2. **包含 BOM**。`parseTsv` 会在解析时剥 BOM，但 baseline 保留它：splice 的偏移是在**带 BOM 的原文**上算的，剥了就会错一位。
3. **每个文件一个条目，只由"我们读到"或"我们写下"产生**。没有任何其它来源（不来自解析结果、不来自 `openWorkbook` 的模型）。

打开时它是"磁盘原始字节"，保存成功后变成"我们刚写出的字节"。**只有一个变量，不是两份**——这就是"打开时字节"和"上次写出字节"的统一：每次成功写出，我们就把 baseline 换成写出的那份，于是它恒等于"磁盘上我们最后认可的字节"。

### 2.2 三者的关系

| | 是什么 | 谁写 | 干什么用 |
| --- | --- | --- | --- |
| snapshot | 内存模型（已解析、已补齐） | `apply` | 投影到网格、生成目标文本 |
| baseline | 磁盘字节 + 其解析结果 | 打开 / 每次写成 | 定 dirty、定冲突、算 splice 偏移 |
| disk | 现在的磁盘 | 任何人 | 保存前重读，只用于判定与取 `base` |

保存时**不用 baseline 的字节做 patch 底稿**，而是重读磁盘拿 `base`。baseline 只用来回答"这是不是我认可的那份"。这样偏移永远不会过期。

### 2.3 外部改动：字节不等 vs 语义不等

- **字节不等**：文件在磁盘上已经不是我们看过的那份。只说明"有外部写"，不说明冲突在哪。CRLF 被编辑器改成 LF、跑了 `sd fmt`、`git checkout`、另一个进程保存过——都会字节不等。
- **语义不等**：把磁盘内容解析出来，与 baseline 的解析结果比单元。说明**数据真的变了**。

判定分两层：

**第一层：保存前（`checkExternal()`，纯检测，不改状态不写盘）。** 重读磁盘得 `theirs`，与 `base`（baseline）
和 `ours`（快照）逐单元比：

| 对比结果 | 结论 |
| --- | --- |
| 语义相等（只是字节变了，`sd fmt` / 换行尾 / `git checkout`） | **不是冲突，也不是吸收**；只出现在 `byteChanged` 里 |
| 只对方改 | `untouched` → **吸收**（`absorbedExternal`） |
| 只我方改（含"改了又改回"：`ours == base`） | 不报；这是我们的脏单元 |
| 双方都改、结果相等 | 谁都不用管 |
| 双方都改、结果不等 | `conflicting`（`save/conflict`）→ 保存停手，一个字节不写 |

冲突清单里的每一项都带 **base / ours / theirs 三元**——"哪里冲突"不够，用户要看到三个值才能选。

**第二层：保存时（写前重读）。** `checkExternal()` 与写盘之间还有一段窗口（TOCTOU），每个 `splice` /
`delete` 写前要再读一次，字节不等就中止整单。两层合起来的保证是：**最坏情况是"没写全"，不会是"写坏"或"吞数据"**。

冲突粒度是**会被整块重写的区间**：`data.tsv` 是行（同一行不同列也算冲突，因为写回是整行替换）、
`style.css` 是规则、`formula.tsv` 是坐标、`meta.toml` 是键、目录是目录名。

### 2.5 三个出口与 reconcile

冲突之后**只能三选一**（不做逐 hunk 的合并 UI）：

| 出口 | 做什么 | 结果 |
| --- | --- | --- |
| `resolveReload()` | 丢弃本地，整份重读磁盘 | `Ready(clean)` |
| `resolveKeepMine()` | 跳过冲突闸门再跑同一条保存路径（仍只覆盖我们脏的区间，对方的其他改动保留） | `Ready` |
| `resolveMerge(choices)` | 按单元选 ours / theirs | `Ready(dirty \| clean)` |

`reconcile(base, ours, theirs, choices)` 是**纯函数**（base / ours / theirs 进，merged + 冲突清单出，
不读盘不写盘），选边规则只有一句：

```
双方结果相同      → 取谁都一样
对方没改（theirs==base） → 取我方
我方没改（ours==base）   → 取对方
否则                → 冲突，必须在 choices 里给边
```

**漏选就抛**（`ReconcileChoiceError`，列出全部缺的键）：两边结果不等时没有"默认值"这种安全选项，
静默取一边就是静静吞掉另一边。抛错发生在动任何状态之前，所以**磁盘与 `revision` 都不动**。

两个结构性的例外：

- **结构冲突（同名目录的增删）整份取一边**，不逐单元混——`save/dir-taken` 时那本来就是两张不相干的表，
  混着拼只会拼出一张谁也没写过的表。所以那种情形下子树里的单元不再逐条要求裁决。
- **`data.tsv` 的裁决单位是行**：选了 `ours` 就整行取本地，对方在同一行另一列改的东西也会被替换掉。
  这是"写回是整行替换"的直接后果，不是缺陷；用户选之前应当看到三元。

`resolveMerge()` 落地后：磁盘成为新 baseline，快照取 merge 结果；选了 `ours` 的单元于是变成 dirty，
等下一次 `save()` 写出去（于是"我保留我的"与"只写我的区间"是同一套机制，没有第二条写路径）。

### 2.4 检测时机

**只在保存时判定**，watcher 只做提示。watcher 事件会漏、会重、会晚，不能当真相；重读一次文件是毫秒级的事。自写抑制因此自然成立：写完后 baseline 已是新字节，事件到达时"字节相等"，什么都不会发生。

## 3. Transaction

### 3.1 形状

```ts
// 草图，未编译
type Op =
  // 单元格：单格或矩形块（粘贴）。row / col 从 0 起算（与 SheetData 一致），写入时 +1
  | { op: 'cells.set';   sheet: string; row: number; col: number; rows: Cell[][] }
  // 清空：写空单元格，并且"这个位置不再有格"——两者的字节一样，差别只在 formula.tsv
  | { op: 'cells.clear'; sheet: string; row: number; col: number; rows?: number; cols?: number }
  // 样式：把若干属性落到 (selector) 上；null = 取消值（false / auto / none）
  | { op: 'style.set';   sheet: string; selector: string; decls: readonly Decl[] }
  // 样式：把若干属性从这条规则里摘掉；摘空则删整条规则
  | { op: 'style.clear'; sheet: string; selector: string; keys: readonly StyleKey[] }
  // meta：值 null = 删掉这个键（回到缺省），undefined = 不动
  | { op: 'meta.set';    sheet: string; name?: string | null; order?: number | null;
      freezeRows?: number | null; freezeCols?: number | null }
  // 公式
  | { op: 'formula.set'; sheet: string; coord: string; source: string | null }
  // sheet：新建写 0 字节 data.tsv（0 行）；删除是移进 .trash（spec 01 §8）；改名改的是目录名
  | { op: 'sheet.create'; sheet: string; meta?: SheetMetaInput }
  | { op: 'sheet.rename'; sheet: string; to: string }
  | { op: 'sheet.delete'; sheet: string }
  // 末尾加 N 行空行（N ≥ 1）。没有加列——空列在 data.tsv 里没有写法（§8.4）
  | { op: 'rows.append'; sheet: string; count: number }
  // 中间 / 任意位置插入或删除行 / 列（at 从 0 起算）；重映射语义见 §8.5
  | { op: 'rows.insert'; sheet: string; at: number; count: number }
  | { op: 'rows.delete'; sheet: string; at: number; count: number }
  | { op: 'cols.insert'; sheet: string; at: number; count: number }
  | { op: 'cols.delete'; sheet: string; at: number; count: number };

interface Transaction { readonly ops: readonly Op[]; }
```

**结构事务的名字就是目录名**（spec 01 §3：sheet 身份 = 目录名）。`meta.name` 只是显示名，
缺省 = 目录名；`sheet.rename` 改目录名，并在该 sheet 有 `meta.name` 时一并改成新名——
不留"目录叫 A、显示叫 B"的双真相。跨表公式引用**不自动改**（spec 05 的改名护栏）：
`apply` 的返回值里用 `warnings` 报"有 N 个公式可能引用了旧名"，由上层提示。

名字规则复用现有校验（`sheetNameProblem`：路径分隔符、控制字符、Windows 保留名、首尾空格 / 点；
外加路径形状检查 `save/path-outside`）。重名（快照里有，或磁盘上还有）直接拒（`save/dir-taken`）。

四类编辑（单元格 / 样式 / meta / sheet）外加公式条目、末尾加行与行 / 列的中间插入 / 删除，一个 `apply`。
**行 / 列的中间插入 / 删除已做**（`rows.insert` / `rows.delete` / `cols.insert` / `cols.delete`，
语义与重映射见 §8.5）：行操作搬动 `data.tsv`、`style.css` 的行选择器、`formula.tsv` 的行坐标 /
行引用、`meta.freeze_rows`；列操作对称地搬动列选择器、列坐标 / 列引用、`meta.freeze_cols`。
**尾随空列仍然不可表达**（§8.4）：中间空列用连续制表符可以写，所以 `cols.insert` 只能插在已有列之前或
中间，`at >= extent.cols`（表尾）拒绝并提示用「末尾加列」。
**末尾扩展是分开的一件事**（`rows.append` + §8.4）：它不搬动任何已有坐标，所以不需要重映射。

**样式事务的落点（已定）**：事务按**单元格粒度**产生选择器——就是那个单元格（`B2`）、或同一次操作的那块矩形（`B2:C3`），不产生 `B:B` 这种整行整列选择器。

选择器字串只有一个生产者：`selectorForCells(range)`（`@sheetdown/workbook`，输入 0 起算的行列区间，
输出 `B2` / `B2:C3`）。调用方**必须**用它，不要自己拼：同一次操作被写成 `B2`、`B2:B2` 或误写成 `B:B`
就是三种不同的规则，最后一种是"一次单元格级操作造成一列级后果"。

- 存在**选择器字符串完全相同**的最后一条规则 → 就地改它的 decl：保持原 decl 顺序，改值或追加；取消写成取消值，**永不删 decl**（spec 03 §5）；
- 不存在 → 追加一条新规则。追加天然赢，因为"应用以属性为单位、后写覆盖先写"（spec 03 §5）。

为什么不能去改 `B:B` 那条：B2 的加粗可能来自用户手写的 `B:B { bold }`。用户取消 B2 的加粗时若去改 `B:B`，**整列都不加粗了**——一次单元格级操作造成一列级后果。反过来，追加一条 `B2 { bold: false }` 只影响 B2，这正是三态取消值存在的理由。

手写文件里同 selector 的多条规则，前面那些原样不动：Document 只维护最后一条。

`cells.clear` 与 `cells.set` 写出的 `data.tsv` 字节完全相同，区别只在 `formula.tsv`——后者保留该格的公式条目，前者删掉（§6.7）。所以"是不是清空"**必须由事务显式表达**，不能靠"值是不是空"去猜。

### 3.2 校验（validate）

`apply` 原子：**全部 op 校验通过才改快照**，任何一个不过就整笔拒绝。校验全部复用现有判据，不另造一套：

| 检查 | 用谁 |
| --- | --- |
| 行列 ≥ 1、≤ Excel 上限 | `MAX_ROWS` / `MAX_COLUMNS` |
| 数字字面量必须是数字（文本想当数字得自己加引号） | `isNumberLiteral` |
| 选择器可解析、不颠倒、不超限 | `parseSelector` |
| 属性能否用在该选择器上、列宽下限 | `checkStyle` 的同一条判定 |
| meta 类型与取值 | `loadMeta` 的同一套（对构造出的值直接判） |
| sheet 名 | `sheetNameProblem` + 路径形状（`save/path-outside`） |
| sheet 已存在 / 不存在 | 快照；新建与改名还要看磁盘（`save/dir-taken`） |

### 3.3 "一次编辑" 与 "一次保存" 的边界

- **一次编辑** = 一个 Transaction = 一次 `apply` = revision +1。它是内存上的原子单位，与文件无关。
- **一次保存** = 一个 SavePlan = 一批步骤（结构动作 + 文件写）。它是磁盘上的单位，**不保证原子**（§4.5）。
- 两者之间没有一一对应：多笔事务攒在一次保存里是常态。这也是 dirty 必须按 unit 记而不是按事务记的原因。

### 3.4 撤销 / 重做：栈归主进程，Document 只提供快照恢复（ADR-012）

**这一节推翻了旧版"Document 不做 undo 栈、undo 由 Univer 负责"的说法**：旧口径导致撤销矩阵
碎片化（单元格式走引擎栈、插行/插列走渲染层手写反向事务、样式 / 删除行列 / 结构动作 / 隐藏 /
宽高都不可撤销），同一组按键在不同动作上行为不一致。现行口径（详见
[`docs/design/undo.md`](undo.md) 与 ADR-012）：

1. **唯一的撤销 / 重做栈在主进程**（`WorkbookSession.history`，`UndoHistory`）；每个用户动作的
   成功 `apply` 记一步操作前 / 操作后快照。引擎（Univer）自带的 undo 栈禁用并始终保持为空：
   命令执行后清空、重载重建时清空，引擎的 undo / redo 命令在拦截层转给主进程栈。
2. **撤销单位是状态逆（快照），不是手写逆事务**：Document 新增 `restoreSnapshot(snapshot, renames?)`
   ——换回旧快照的 sheets 映射、按当前 baseline 归一新表 `diskDir`（改名回退走目录改名）、
   baseline 不动、`revision + 1`、`phase = 'ready'`；dirty 仍由内容比较推导。值 / 样式 / 行列增删 /
   隐藏 / 宽高 / meta / 公式 / sheet 结构全部走同一条路径，不需要为跨表重映射手写逆事务。
3. **撤销之后 dirty 自动退化**：一路撤到 baseline 时快照与 baseline 语义相等 → dirty 归零 →
   保存写 0 个文件，字节与操作前相同。普通保存不清历史；保存后撤销让 dirty 重新 > 0，再保存走
   既有 patch 把字节改回去。只有外部语义吸收、冲突调和 / 保留本地 / 重载才清空历史。
4. 原 §3.4 的三条理由里，"换回上一个快照并 revision +1"被保留为 Document 的能力；"栈交给 UI /
   引擎、两套栈必然分叉"正是不再采用旧口径的原因；"撤销得自己解释 dirty"不需要额外机制——
   dirty 本来就是内容比较推导的。

## 4. SavePlan

### 4.1 形状

```ts
// 草图，未编译
interface SavePlan {
  readonly revision: number;             // 算这份计划时的 revision（只用于报告）
  readonly writes: readonly FileWrite[]; // 只含"文本会变 / 会新增 / 该删掉"的文件
  readonly steps: readonly SaveStep[];   // 按固定顺序排好的执行步骤（结构动作在前）
  readonly issues: readonly CheckIssue[];// 保存前的诊断
  readonly blocked: boolean;             // issues 里有 error → true，一个字节都不写
}

type SaveStep =
  | { kind: 'structure'; action: StructureAction }
  | { kind: 'write'; write: FileWrite };

type StructureAction =
  | { kind: 'createDir'; sheet: string; path: string }             // 新 sheet 的目录、还有 .trash/
  | { kind: 'renameDir'; sheet: string; from: string; to: string }
  | { kind: 'trashDir';  sheet: string; from: string; to: string };

type FileWrite =
  | { kind: 'splice'; file: string; base: string; splices: readonly Splice[] }
  | { kind: 'whole';  file: string; text: string }          // 兜底 / `meta.toml` / 用户选覆盖
  | { kind: 'create'; file: string; text: string }
  | { kind: 'delete'; file: string; base: string }           // 只有"公式条目删光"会用到

interface Splice { readonly start: number; readonly end: number; readonly text: string }
// start / end 是 base 字符串的 UTF-16 偏移；start === end 表示插入
```

**顺序固定，由 `buildSavePlan` 定死，调用方照着走、不要自己拼：**

```
`.trash/` 目录 → 删除（腾出名字）→ 新建（占名字）→ 改名 → 文件写
```

三条由此推出的结论：

- 删除的 sheet 的受管文件**不出现在写入列表里**（它不在快照里了，文件跟着目录一起走）；
- 新建的 sheet：先 `createDir`、再写 0 字节 `data.tsv`（写文件在结构动作之后）；
- 改名的 sheet：先 `renameDir`、再按**新路径**写它需要保存的文件；计划阶段读的是**旧路径**的字节，
  执行到写文件时目录已经改名，写前重读自然拿到同一份。

`base` 是**保存时重读的磁盘文本**，不是 baseline。不变量：

- **不重叠**：按 `start` 升序、两两不交；应用顺序从后往前，避免偏移漂移。
  同一点的两条插入不算重叠（排在前面的先落地），于是"就地改一条规则 + 文末追加一条"能共存。
  这个检查在**构造计划时**做（`spliceProblems`），不是写盘时才炸。
- **不越界**：`0 ≤ start ≤ end ≤ base.length`；应用后必须能重新解析通过（§4.4 自检）。
- `delete` 也带 `base`：删之前同样要重读，字节不等就按冲突处理；删除只作用于**受管文件本身**，
  永远不删目录。

### 4.2 哪些文件能 patch

| 文件 | 可寻址单元 | 怎么做 | 兜底 |
| --- | --- | --- | --- |
| `data.tsv` | 物理行（= 一个数据行，1:1） | 只替换行**内容**，行终符单独保留 | 无（行就是最小的可安全单位） |
| `formula.tsv` | 物理行（= 一个坐标） | 按 `(行, 列)` 序找插入位，增 / 删 / 换行；条目删光 → `delete` 整个文件 | 无 |
| `style.css` | 一条规则 `selector { … }` 的字符区间 | 换该规则的 decl / 在文末追加一条 | 规则定位不出来（一行多规则等）→ 整文件重写 |
| `meta.toml` | **没有可寻址单元：整文件重写** | `saveMeta(meta)` | 这就是它的做法（决定 3）：不保留注释、不保留手写排版 |
| `index.sd` | 不写 | v0.1 没有可编辑键 | — |

为什么不是全都整文件重写：

- `data.tsv` 的行是**格式红线**（spec 05 §1：一条物理行 = 一个表格行）。按行 patch 才有"只改该改的字节"。
- `style.css` 的 `decl` **原文原样写出**（spec 03 §1），所以"改一条规则"必须是"替换那一段文字"，而不是"用 model 重新生成文件"——后者会吞掉注释、多行 decl 排版。解析器**直接给每条规则的区间**（`RuleSpan`：`start` 选择器首字符、`end` 闭括号之后一个字符、`bodyStart` / `bodyEnd` 是两个括号之间），偏移是在**传给解析器的原文**上算的（含 BOM 时含 BOM）。不要在保存路径上再扫一遍原文，也不要用"剥注释时注释被换成等长空格所以偏移一致"去做推断：那是解析器的实现细节，span 才是承诺。
- `meta.toml` 是唯一整文件重写的受管文件：为一个**明确不承诺**的东西（spec 01 §6：注释不是承诺）写一个 TOML span 扫描器，代码量与出错面都大，收益接近零（决定 3）。代价要说清：保存一次 meta，该文件按键重排、注释消失——UI 得让人知道这个文件会被重排，而不是假装什么都没发生。

### 4.3 splice 的构造规则

**行内容与行终符分开。** 把 `base` 切成 `[{ content, eol }]`，`eol ∈ { '\n', '\r\n', '' }`（最后一行可能没有）。patch 只写 `content`：

- 改一行 → `splice` 覆盖该行的 `content` 区间，`eol` 一个字节不动。
- 追加一行 → 先按"原文件的 EOL 习惯"（`base` 里出现过 `\r\n` 就用 `\r\n`，否则 `\n`）补上行终符，再插入新行内容；**末尾是否带行终符，跟原文件一致**（原文件末尾没换行，写完也没有）。
- 删一行 → 覆盖 `[lineStart, nextLineStart)` 整段。

于是：

- CRLF 文件改一行，改出来的行也是 CRLF，**全文没有混合行尾**；
- 末尾没有 LF 的文件改一行，**不会凭空多出一个换行**；
- 文件继续是"非规范形态"，`layout/not-canonical` 继续报——这是对的，`sd fmt` 才是收敛写法的那个。

行内容怎么生成：`serializeRow(row)`（行末空单元格省略，spec 02 §8.1）。它是 `serialize.ts` 里的导出
函数（切片一导出了它），否则 Document 会复制一份转义逻辑，那就是第二条序列化路径。

**行数优先于末尾字节。** 一条物理行 = 一行数据，所以"空内容 + 没有行终符"等于**这一行不存在**。
当末尾没有换行的文件里最后一行内容变空、或往这种文件追加一条空行时，允许在 EOF 补一个行终符：
宁可多一个换行，也不能吞掉一行（事务没请求过行删除）。这与 spec 02 §8 是同一口径。

**样式规则**：`selector { <decl> }`。`<decl>` 由 `declToString` 生成（spec 03 §1 已经规定"事务产生新 decl 时走 `declToString`"）。就地改只替换该规则 `{ }` 里**被 trim 掉空白后的那段 decl 区间**，选择器文字与大括号不动；追加时按文末新行插入，同样遵守"末尾是否有行终符"。

同一选择器的最后一条规则被改写时，**磁盘上那条规则的其他属性能留则留**：只覆盖我们改过的 key
（baseline 与目标的差异），这样别人同时改了同一条规则里的另一个属性也不会被吞。

规则被取消到一条 decl 都不剩（`style.clear` 把属性摘光）→ **整条规则删掉**，不留 `A1 {  }`：
空规则会永远占着一行、看起来和"没设过"一样，`sd check` 又对它没意见。注意这与
"取消写成取消值、永不删 decl"不矛盾：`style.set` 的取消写 `bold: false`（保留表达力），
`style.clear` 才是"这条规则不再提这个属性"。

### 4.4 自检（这一节是 §0-1 的落地）

写之前，对每个 `splice` 计划做**两个方向的断言**：

1. **dirty 单元 == 期望**：把 `applySplices(base, splices)` 解析回来，我们改过的每个 unit 必须等于快照里的值。
2. **未变单元 == 原样**：所有**不在** patch 区间内的 unit，必须与 `parse(base)` 的对应值逐项相等。

任一不过就**直接抛 `DocumentSelfCheckError`**（带文件与行号），一个字节不写，**不进 `issues`**：
自检失败说明 patch 构造错了，写下去就是损坏文件；把它降级成一条诊断等于带着已知损坏去写盘。
base 里本来就有的病（比如未触碰行里的非法转义）**不算**自检失败——那是 §5 的 check 闸门该报的诊断。

第 2 条就是"没碰未变字节"的语义侧证明；字节侧的证明靠 patch 构造（只覆盖 dirty 区间、偏移来自 `base`）加一条 property test：随机文档 + 随机改一格 → 应用 patch 后，**所有非目标行的字节片段与 `base` 逐字节相同**。

**"patch 自己造出来的行"不算未变单元。** 往第 5 行写值时，第 4 行是被顺手补出来的空行；
末尾加行时，那几行也是 patch 造的。它们不在 dirty 里，期望值必须从快照拿，拿 `base` 比就永远误报。
这个集合由 `planDataPatch` 边造边记（`materialized`）并交给自检，**不靠"base 里没有、快照里有"去猜**：
那也可能只是别人删了一行，猜错的代价是一次假的 `DocumentSelfCheckError`。

`managedFileSemanticsEqual` 在这里**不能用**：它回答"两份文本语义相同"，而我们的 patch 意图就是"语义要变"。它只适合 `sd fmt` 那个方向。

### 4.5 commit 与 baseline 前进

逐文件顺序执行：

1. **再读一次**，字节仍等于 `base`？不等 → 中止整单（已写的保留，后续都不写），报 `save/conflict`。
2. `writeText`（单文件原子替换，`Storage` 的契约已经保证）。
3. **立刻** `baseline[file] = 写出的文本`。不等全部写完。

第 3 条是重点：部分失败时，已写文件的基线必须前进，否则下一次保存会把它当成"外部改动"，冲突判定会全错。

结构步骤穿插在同一条循环里，同样"成功一步、baseline 前进一步"：

- `trashDir` 成功 → 该 sheet 从 baseline 消失（**先落盘、后前进**；反了会留下"baseline 说没了、盘上还在"
  的幽灵目录，重试永远被 `save/dir-taken` 挡住）；
- `renameDir` 成功 → baseline 的四个文件键与 sheet 键整体从旧名搬到新名；
- `createDir` 幂等（已存在不算错），所以"mkdir 成功、写 data.tsv 失败"的中间态下一次 `save()` 能接着走。

返回结构必须带**已写成功的文件清单**（决定 5）和**已执行的步骤清单**（`applied`，与文件写同构：
`mkdir notes` / `rename items -> rows` / `trash items -> .trash/items-…`；文件写就是它的路径）。
只报"保存失败"，用户会以为什么都没写，实际磁盘上已经改了一半。

多文件不原子：`data.tsv` 写成功、`style.css` 失败，磁盘上是"值新、样式旧"。这是可见的、可重试的，不是损坏——因为每个文件各自自洽（值以 `data.tsv` 为准）。不做跨文件回滚：那要备份，v0.1 不做。

## 5. check 闸门

两道闸门，都在写盘之前：

1. **格式闸门（codec）**：`canonicalizeX` 对 error 返回 `null`。Document 不用 `canonicalize` 生成文本（那会规范化），但用它做同一件事的判据——带病内容不存在"可保存的形态"。
2. **Document 闸门**：对**拟写出的字节**跑一遍完整 check（语法 + 范围 + 跨文件一致性），有 error → `blocked`，返回 issues，一个字节不写。

关键实现点：`checkWorkbook(storage, dir)` 现在读磁盘，**不能直接用在保存前**——它看到的是旧字节。要把它拆成"读层"与"检查层"：检查函数接受一张只读的 `Map<相对路径, 文本>`（拟写出的文件用目标文本，其它用磁盘现状），`openWorkbook` 也从这张表读。这是下一单的必要重构，不是可选项。

**拦不住的地方**：

- check 只看受管文件的内容，看不到并发写（TOCTOU）、磁盘满、权限、`.trash` 目标已存在。
- 兜底就是 §4.5 第 1 步的"写前重读 + 单文件原子替换 + 失败即停"。它们保证：**最坏情况是"没写全"，不会是"写坏"**。
- `.trash` 移动失败 → 该 sheet 留在磁盘上、仍在快照之外，报 `save/trash-failed`；用户可重试，或重载让 sheet 回来。
- **改名失败用同一个码**（`save/trash-failed`）：失败原因几乎总是同一类（目标位置被占、磁盘拒绝），
  分成两个码只会让上层多写一个分支，而它们的处置完全一样：原目录还在原地、sheet 仍 dirty、可重试。

### 5.1 结构动作在 check 里怎么成立

闸门跑在"拟写出的字节"上，而结构动作也让"哪些目录存在"变了，所以 `withFiles` 多了一个
`StructureOverlay`（`{ hidden, moved }`）：删掉 / 改名前的顶层名字对 `listDir` 隐藏，改名的旧名字
按新名字可读。不然闸门验的是"旧目录还在、新目录不存在"——一份没人会写出的状态。

## 6. 边界案例（每条一个结论）

### 6.1 文件末尾不是 LF，或整份是 CRLF，用户又改了一行

**只改行内容，行终符继承**（§4.3）。CRLF 文件改出来的行仍是 CRLF；末尾无换行的文件改完仍然无换行。文件保持非规范形态，`layout/not-canonical` 继续报，只有 `sd fmt` 能收拢。混合行尾的文件：以"出现过 `\r\n` 就用 `\r\n`"定一种，不在保存路径上做统一。
例外见 §4.3：末行变空（或追加空行）时**行数优先于末尾字节**，会补一个行终符。

### 6.2 外部手改了同一行，Document 里也有未保存修改

**`save/conflict`，不写。** 冲突单位是**会被整块重写的区间**：`data.tsv` 是行，`style.css` 是规则，
`formula.tsv` 是坐标，`meta.toml` 是键（文件整份重写，但语义单位是键）。所以同一行里两个人改不同列
也算冲突——我们写回是整行替换，放行就等于吞掉对方那一列。

外部改的是**别的行**：放行，只写我们的行，对方原样保留（§2.3）。被保留的那些行会随后**被快照吸收**，
并在 `save()` 的 `absorbedExternal` 里报出（§1.1）；不吸收它们下一次保存就会把对方的值洗回去。

冲突之后 UI 三选（§2.5）：重载（丢本地）/ 覆盖（跳过闸门再存一次，仍只覆盖我们脏的区间）/
按单元调和（漏选就抛错——没有"默默地全取一边"这种选项）。

### 6.3 只改了样式，`data.tsv` 一个字节都不改

**`data.tsv` 不出现在 SavePlan 里。** SavePlan 只收"文本会变"的文件；`data.tsv` 没有 dirty unit，根本不参与构造。`style.css` 从不存在到存在 = `create`，同样不会顺带写 `data.tsv`。

### 6.4 删掉一个 sheet / 新建一个 sheet / 改一个 sheet 的名字

- **删**：不是删文件，是 `rename` 整个目录到 `<workbook>/.trash/<dir>-<时间戳>/`（spec 01 §8）。SavePlan 里是 `trashDir`，不是 `delete`。事务立即从快照移除（用户马上看到它消失）；保存失败则目录还在、sheet 仍在 dirty 里，重试即可。**撤销（ADR-012）**：删除动作前快照保留在内存历史里，`Ctrl/Cmd+Z` 把表及其内容恢复回来；已保存的删除撤销后再保存会重新建目录与文件（原目录同时留在 `.trash/`）。
  - 时间戳形如 `20260101T120000Z`；目标名撞车（同一秒删了两次同名 sheet，或有人手工造过同名条目）就 `-2` / `-3` … 直到空位。**绝不覆盖已存在的 `.trash/` 条目**：覆盖等于静默毁掉上一次删除。
  - `.trash/` 以点开头，所以它天然不是 sheet（spec 01 §2）；**不加任何排除清单**，也不因为任何操作变成 sheet。
- **新建**：`createDir` + 写 **0 字节** `data.tsv`（= 0 行，spec 02 §3）。不凭空造一行，也不凭空往 `meta.toml` 写 `version = 2`。保存前别指望 `listDir` 能看到它——重读只用于冲突判定，不用来发现文件。
- **改名**：`rename` 目录 + 按新路径写变了的文件；`meta.name` 存在就同步成新名。公式一个字不改（spec 05 的改名护栏），只报"有 N 个公式可能引用了旧名"。改名到已存在的名字 → 拒（`save/dir-taken`），disk 不动。
- 新建与删除同名撞车（删了又新建同一目录，同一笔事务里）：`validate` 直接拒（`save/dir-taken`）——磁盘上那份还没搬进 `.trash/`，此时写同一个目录就是盖掉它。分成两次保存就能做（删先落盘、再新建）。

### 6.5 导入覆盖一个已存在的 workbook

**不覆盖，也不经过 Document。** `writeWorkbook` 只在目标不存在、或"只有 `index.sd` 的空 workbook"时写（已有 conformance 用例钉住）。已打开的 workbook 被外部整目录替换 → 每个受管文件都"字节不等 + 语义不等" → 走 §6.2 的冲突路径。把 xlsx 导进一个**已打开**的 workbook 是"文档级导入事务"，v0.2 的事，本轮明确不做。

### 6.6 `sd fmt` 与保存的关系

**`sd fmt` 是唯一有权改"语义相同、字节不同"的文件的东西。** 保存路径永不隐式规范化：不改行尾、不剥 BOM、不删行末制表符、不收拢 style 排版、不重排 TOML 键。两者只共享两件东西：规范形态的唯一定义（`canonicalizeManagedFile`）和"有 error 不写"这个闸门。

接口只有一条：fmt 在外部跑过 → 字节变、语义不变 → 保存不冲突，以新字节重算 patch（§2.3 第 2 步的"语义相等"分支）。这样"用户手改的那一行"永远不会被某次 fmt 或某次保存悄悄吞掉。

### 6.7 清空一个带公式的单元格 / 删行

**看事务表达的是哪个动作，不看值是不是空：**

- **只改值**（公式格还在）→ `formula.tsv` 的条目**保留**；值以 `data.tsv` 为准，`sd check` 的 `formula/not-verified` 会提示"不验算"。
- **清空格子（`cells.clear`）/ 删行** → 该坐标的条目**删掉**；条目删光 → `formula.tsv` 整个删掉（`formula/empty-file` 那条 warn 说的就是"应该删掉"）。

依据是 spec 05 §3"新增/删除公式是 Document 的事；codec 不管文件是否存在、该不该删"，以及 §4"一条都不剩时返回空字符串，删文件由调用方决定"：codec 保留能力，Document 是那个调用方。

两种动作写出的 `data.tsv` 字节完全一样，所以**必须由 op 区分**（§3.1 的 `cells.clear`）；靠"值是不是空"猜，会把"把值改成空文本"也当成删除。

## 7. 明确不做

- **逐 hunk 的合并 UI / revision 协商**：冲突本身已经做（切片四：单元级检测 + 三种出口），
  没做的是"给每个 hunk 一个可选可叠的编辑器"。那种界面需要 diff3 式的区间拼装，是编辑器的事。
- **协同**（多人同时编辑同一份文档）。
- **watcher 触发的自动重载 / 回滚**：只做 `stale` 提示。
- **草稿与崩溃恢复**：草稿不是第二真相（architecture §6.6），本轮不实现。
- **尾随空列的插入**（包括"在表尾插一个空列"）：行 / 列的中间插入与删除已做（§8.5），
  但尾随空列在 `data.tsv` 里无法表达（§8.4），所以 `cols.insert` 在表尾会被拒绝并提示用「末尾加列」。
  **末尾扩展**（§8.4）：末尾加行只是一笔 `rows.append` + 一段追加的 splice，没有任何已有坐标被搬动；
  末尾加列不是一个文档动作（空列写不进 `data.tsv`，GUI 的「末尾加列」只把可编辑范围往右拓）。
- **sheet 目录重命名**：**已做（切片三）**：`sheet.rename` 改目录名 + 同步 `meta.name`；
  公式只报不改（spec 05 的改名护栏）。详见 §8.3。
- **`index.sd` 的编辑**：v0.1 它没有可编辑键；缺 `index.sd` 是打开失败（`workbook/missing-index`），Document 不创建它。
- **Document 自己持有 undo/redo 栈**：不做；唯一的栈在主进程（ADR-012，§3.4），Document 只提供
  `restoreSnapshot` 能力。

## 8. 决定

### 8.1 定稿

**1. 样式事务按单元格粒度落点。**
按 `(sheet, selector)` 取**单元格粒度**的选择器（`B2` / `B2:C3`）；选择器字符串完全相同的最后一条规则就地改 decl，没有就追加一条。**不**去改用户手写的 `B:B` 这类整列规则。

理由（这条是对初稿的修正）：初稿写的是"找该 selector 的最后一条规则"，却没约束 selector 从哪来。若事务沿用网格上的整列规则，"取消 B2 的加粗"会变成"取消整列加粗"——一次单元格级操作造成一列级后果。追加天然赢，所以"没有相同选择器就追加"既安全又不膨胀：重复点同一个格只会改同一条。

**2. 别人跑过 `sd fmt`：保存照样写，不进 Conflict。**
重读磁盘拿 `base`，patch 打在新字节上，fmt 的差异自然被吸收，谁的数据都不丢。

**3. `meta.toml` 整文件重写，不做键行 patch。**
理由：为一个**明确不承诺**的东西（spec 01 §6：注释不保留）写一个 TOML span 扫描器，代码量与出错面都大，收益接近零——`meta.toml` 里手写注释的策划几乎不存在。spec 01 §6 保持不变。

`packages/codec/src/meta.ts` 里那句与 spec 相反的注释已改掉：代码注释里写着与规范相反的承诺，比没写更坏。

代价写在明处：保存一次 meta，该文件按键重排、注释消失。UI 要让人知道这个文件会被重排，而不是假装什么都没发生。

**4. 清空格子 / 删行时，连带删 `formula.tsv` 的条目；条目删光则删文件。**
理由（这条是对初稿的修正）：初稿答"不删"，把 spec 05 的定位读反了。spec 05 §3 说"新增/删除公式是 Document 的事"，§4 说"一条都不剩时返回空字符串，删文件由调用方决定"——codec 保留能力，Document 是那个调用方。"公式是旁路记录"不等于"可以留一个用户以为已经删掉的条目"。

只改值（公式格还在）时保留条目，靠 `formula/not-verified` 提示工具不验算。两种动作在 `data.tsv` 上字节相同，所以必须由 op 区分（`cells.clear`，见 §3.1、§6.7）。

**5. 部分保存失败：不加新码，但结果必须列出"哪些文件已经写成功"。**
只报"保存失败"，用户会以为什么都没写，实际磁盘上已经改了一半。`save/notice` + 结构化返回够用；应用层码不属于 `sd check --json` 契约，不为它长期维护一个新码。

**6. 冲突粒度：行 / 规则 / 坐标 / meta 键 / 目录名。**
粒度就是"会被整块重写的区间"：`data.tsv` 写回是整行替换，所以同一行不同列也算一条冲突；
`meta.toml` 虽然整文件重写，但语义单位是键——改不同键不该停手（这修正了 §8.3 那条落差）。
冲突清单每项带 **base / ours / theirs** 三元：只说"哪里冲突"不够，用户要看到三个值才能选。

**7. 结构冲突只靠目录名认身份，不看 inode、不看时间戳。**
三条理由任一条就够：① 这份格式活在 git 里，git 把改名记成 delete + add，clone 后 inode 必然不同；
② 跨平台没有可靠 inode（Windows / 网络盘 / WSL 各不相同）；③ inode 解不了真问题（两张表同名互换、
删了又建），反而给人"还是同一张表"的假安全感。判据只有一句：**基线里那些目录现在还在不在、名字对不对**。
外部改名于是自然是"旧名没了 + 新名多了"，与 git 一致。

**8. `reconcile` 是纯函数，漏选就抛错。**
base / ours / theirs 进，merged + 冲突清单出，不读盘不写盘（`external-diff.ts` / `reconcile.ts`），
所以它可以单独跑用例、也可以直接供未来的编辑器层用。`resolveMerge(choices)` 只是
"读一次磁盘 + 调 reconcile + 把磁盘当新 baseline" 三件事。漏选一个结果不等的单元 → `ReconcileChoiceError`，
且在动任何状态之前抛出：**不静默默认**是这条比"能合并"更重要的部分。

### 8.2 本轮一并落地的规范文字

- **spec 02 §8**：补了限定——"写出一律 `\n`"只管整份文件的序列化（`serializeTsv` / `sd fmt`）；行级 patch 不改未触碰行的行终符，新增行沿用该文件原有的行终符。不补这句，§6.1（CRLF 文件改一行）在文字上没有依据。
- **`packages/codec/src/meta.ts`**：把"Document 保存要走行级 patch"改成与 spec 01 §6 一致的口径（整文件重写、不保留注释）。
- **spec 02 §8 / §4.3**：补了"**行数优先于末尾字节**"——空内容 + 没有行终符等于这一行不存在，必要时在 EOF 补一个行终符。
- **spec codes.md 应用层**：补了 `transaction/*`（只由 `apply` 产生，`sd check` 不会出现），并写明 patch 自检失败是抛错、不是诊断。
- **spec codes.md 应用层（切片四）**：补了三个冲突码 `save/dir-missing` / `save/external-deleted` /
  `save/external-edited`，并写明冲突**不走 `CheckIssue`**（它是带 base / ours / theirs 的清单）
  以及 `ReconcileChoiceError` 同样不是诊断。

### 8.3 仍然存在的落差（只记录，不改）

- **“取消”有两个动作，设计稿只写了一个。** §3.1 说样式事务“取消写成取消值、永不删 decl”，
  可同一份设计的要求里又有“取消到没属性就把规则删掉”。两条同时成立就会有一个不可达的分支。
  落地时拆成两个 op：`style.set` 写取消值（`bold: false`，保留表达力，适配“下层还有 `B:B { bold }`”），
  `style.clear` 摘掉 decl、摘空则删整条规则。前者是默认路径，后者只用于“清空这条规则”。
- **`meta.toml` 的冲突单位是整文件，但未知键又要"原样带回"**：切片三落地时取的是
  "重读磁盘为起点、只盖我们改过的键，差异进 `absorbedExternal`"。切片四把它改成了**键级真冲突**：
  双方改同一个键才停，改不同键各走各的。`meta.toml` 仍然整文件重写，但**冲突的语义单位是键**。
- **“样式事务按单元格粒度产生选择器”是两层：Document 给函数，上层给选区。** `style.set` / `style.clear`
  收的是显式 `selector` 字串（Document 不猜用户意图），但字串只由 `selectorForCells(range)` 产出：
  拼法只有一份实现，1×1 输出 `B2`、矩形输出 `B2:C3`、永远不输出 `B:B`。上层只负责把选区换算成行列区间。

- **spec 01 §5「`index.sd` 文件不存在时才主动创建」× `openWorkbook` 把缺 `index.sd` 判成 error。** 两条一起看，Document 永远走不到"创建 `index.sd`"那一步。建议把 spec 那条限定为 `sd init` / `writeWorkbook`，免得实现者以为保存也该创建它。
- **spec 05 §6「不做'删公式时同步删条目'：那是保存路径的事」措辞容易被读成"谁都不做"。** 实际口径是 codec 不做、Document（= 保存路径）做（决定 4）。将来改这句话时把主语写出来。
- **裸 CR 不是行尾**：`splitLines` 只认 `\r\n` / `\n`，单元格里的裸 `\r` 会被当成内容，`sd fmt` 会把它写成 `\r` 转义（语义相同，字节变了）。行级 patch 不碰未变的行，所以保存不会引发这个问题——它正好是“为什么必须 patch 而不是整份重写”的活例子。
- **实现缺口已补齐（切片二）**：`parseStyleCss` 现在交出每条规则的 `RuleSpan`（注释、多行 decl、BOM 都在解析器里解决）；
  `parseFormulaTsv` 交出每个非空物理行的条目（`lines`），保存路径靠它按坐标序插行 / 删行 / 换行；
  `FileWrite` 有了 `delete`；`saveMetaTable` 让只有一张表的调用方也能整文件重写。
- **sheet 改名从"不做"转正（切片三）**：§7 原本把"sheet 目录重命名"列为不做。落地口径是
  "改目录名 + 同步 `meta.name` + 公式只报不改"——三者一起才没有双真相，也才不会偷偷改数据。
- **冲突检测的粒度与 dirty 的粒度不同（切片四定稿）**：dirty 是单元格（UI 需要），
  冲突与吸收是**行**（写回就是整行替换）。`ExternalChange` 的顶层 `kind`
  与 `unit.kind` 恒等，写两遍是故意的：TypeScript 只按顶层判别式收窄联合类型。
- **`index.sd` 被外部删掉是冲突，不是打不开（切片四收尾修正）**：`checkExternal()` 读盘用的
  `readDiskState()` **不抛**，把"根结构坏了"当成一个值返回；报告里是**一条**结构冲突
  （`dir: '.'`、`save/dir-missing`），`save()` 因此拒绝且磁盘零变化。
  `resolveReload()` 在 `workbook/missing-index` 下仍然可用（sheet 目录照读得出，重载后文档 clean，
  但 `save()` 继续被 check 闸门拦住，直到 `index.sd` 回来）；`workbook/v1-layout` 与
  `resolveMerge()` 仍然抛 `DocumentOpenError`——那时盘上那份读不全，任何"三方合一"都是在猜。
- **改名意图不是旁路状态（切片四收尾）**：`SheetSnapshot.diskDir` 记住"这张表现在还占着磁盘上的哪个
  目录"，只有 `applyStructural` 写它、只有保存落地改名 / 重载 / 调和三处把它归零，
  `structureDiff()` 从"快照 vs 磁盘"现算 `{removed, created, renamed}`，其余四个读者只读。
  `assertStructure()` 是运行期断言（`DocumentInvariantError`）：`diskDir` 指向 baseline 里没有的目录、
  或与目录名相同，就抛——那正是"一次改名走成新建 + 原目录进 `.trash`"这条退化的入口。
- **`sheet.create` 收的是名字，不是 `dir` + `SheetMeta`**：`sheet` 就是目录名，可选 `meta` 只开放已知键
  （判据复用 `meta.set`）。名字加了两道关：路径形状（`save/path-outside`）与 `sheetNameProblem`
  （`save/illegal-sheet-name`）。
- **"被占"有两个来源，判据必须都看**：快照（内存里已经有这个 sheet）与磁盘（`save/dir-taken`）。
  只看快照会在"删了又新建同名"时直接写同一个目录。
- **结构动作的失败只有两个码**：`save/dir-taken`（计划阶段就发现名字被占，error，一个字节不写）
  与 `save/trash-failed`（落盘时被拒；改名与移进 `.trash/` 共用）。不新造 "rename-failed"。
- **公式重算的结果算脏，不做"打开即 clean"（公式轮）**：桌面端打开 workbook 时用引擎重算，
  把值变了的公式格折成**一笔** `cells.set` 交给 `apply`。它**不**推进 baseline——baseline 是磁盘字节，
  提前挪到重算值之后，第一次保存的 `checkExternal()` 会把公式格判成"只对方改了"，
  于是把磁盘上那份旧值当外部改动**吸收回来**，把刚算好的值洗回旧值；
  而同一次保存若还要 patch `data.tsv`，行级自检（"未触碰的行必须等于 `parse(base)`"）也会因为
  快照与磁盘不一致而抛 `DocumentSelfCheckError`。所以口径是：**重算算脏**，状态栏说清来源
  （"已重算 N 个公式格"、"N 个公式格的值被重算改动"），值要用户保存才落盘。
- **重算只吸收公式格，且不接受"算不出值"**：非公式格被引擎改动一律还原 + 警告（引擎不许成为
  第二个写者）；空值 / `#DIV/0!` 这类错误值 / 引擎把公式原文当值吐回来，都保留磁盘原值并报一句。
  另有一条实现层面的坑：整块 `setValues` 会抹掉格子上的 `f`，所以每次整块写值之后要把
  `f` 重新注回去（源的唯一来源是快照里的 `formula.tsv`），否则之后再改 A2 引擎不会重算 C2，
  界面就静默停在旧值上。
- **公式的输入 / 删除按"用户意图"落地，不按推断（公式轮）**：桌面端从 `set-range-values` 的
  命令参数（`value`）与 mutation 参数（`cellValue`，粘贴走这条）里读"这一笔写的是值还是公式"，
  折成 `formula.set`（记源 / 删源）与 `cells.set|clear`，两者在**同一笔事务**里。不用"引擎读不到
  `f`"去推断删除：引擎的公式矩阵比写入晚一拍，靠它判断会漏掉"把公式改成普通值"这条删除，
  最后留下一个没人管的条目。写回网格也只走一条路（`sheet.mutation.set-range-values`，不进任何
  undo 栈、不碰 `f`）：走 `setValues` 命令/值命令会污染撤销历史（用户 Ctrl+Z 撤销的是我们的
  投影同步，而不是自己的动作）且把 `f` 归一化成 `null`（公式注册被抹掉，之后改引用格不再重算）。
- **公式闸门也挂在 mutation 上（粘贴轮）**：引擎的粘贴管线直接写
  `sheet.mutation.set-range-values`，不经过 `sheet.command.set-range-values`；只在命令层拦会漏掉
  `=A2*` 这类非法公式。mutation 层用同一个判据（`cellInputProblem` + 引擎 lexer）与同一条拒绝
  语义（整笔取消、零事务、不改值）。区分"用户粘贴"与"引擎自己的写入"只看两个标记：参数带
  `sourceFormulaData` 的是重算结果回写；适配器自己发的写入全部经过 `executeMutation` 的同步窗口。
  两者以外才是用户输入。

### 8.4 末尾扩展：行能表达，列不能（这一节决定了 UI 为什么不对称）

**结论：末尾加行是数据改动，末尾加列只是把可编辑范围往右拓。**

- **行能表达。** 一条物理行 = 一行数据，空行就是它的行终符：`a\n` 是 1 行、`a\n\n` 是 2 行、
  `a\n\n\n` 是 3 行；`serializeTsv([[], [], []])` 就是 `\n\n\n`，再解析回来仍是 3 行。
  于是 `rows.append` 进 dirty、能保存、能重新读回来，这也是历史保存路径已经守着的
  "行数优先于末尾字节"（§4.3）。三条实验事实已写进 spec 02 §3。
- **列不能表达。** 列数取全文件最大列数，而行末空单元格写出时**一律省略**（spec 02 §8.1）。
  "某列存在但全空"在 `data.tsv` 里没有任何写法，`sd fmt` 也会把它消掉（它确实不是语义）。
  若要强行保留，只能写出尾随制表符——那是非规范形态，违反 spec 02 §8.1，不能那么做。
  所以"加 2 列"不能是一笔数据事务：它只是把可编辑范围往右拓，等真的有一格写进内容，
  那两列才作为那些字节的一部分出现在文件里。界面上必须把这件事说出口（状态栏），
  不做一个"看起来成功、重开就没了"的按钮。

由这条事实推出的三处实现：

1. **`rows.append` 不搬动任何已有坐标**：`{ op: 'rows.append'; sheet; count }`，`count` 是 ≥ 1 的整数，
   上界 `MAX_ROWS`。所以它不需要重映射公式 / 样式；`formula.tsv` / `style.css` 一个字节不动
   （有用例钉住）。中间 / 任意位置的插行与删行是另一组 op（`rows.insert` / `rows.delete`，见 §8.5），
   它们才需要重映射。
2. **行存在与否参与比较**：`rowsEqual(undefined, [])` 是 `false`——"没有这一行"（没有字节）
   与"有一个全空的行"（一个行终符）不是一回事。它同时管到四处：`dirtyRows`（否则加 3 行空行
   是 0 个 dirty 单元，保存按钮灰着）、`dirtyUnitsOf`（`row:items:N` 单元，末尾空行没有
   `cell:` 单元可报）、`external-diff` 的 `rowOf`（`undefined` = 这一边没有这行，
   外部加 / 删末尾空行才看得见）、`reconcile`（取对方删掉的行时不再补一个空行回来）。
3. **界面上的末尾草稿区默认是 0 格**（`Grid.draftRows` / `draftColumns`），加行 / 加列都是显式命令：
   - 加行是一笔 `rows.append`，落完把**光标送到第一行新增行**（`selectCell` 记一个待生效选区，
     形状重建之后才落得上）——接着那一笔输入就是"录下一行"。
   - 加列只是把 `draftColumns` 调大（视图状态，不进快照、不进 dirty）：空列写不进文件，
     等真的填了内容才随内容出现在 `data.tsv` 里。

   **曾经想让草稿行默认留一格**（"最后一行下面"直接能点），实测代价是：引擎侧凭空多一行，
   会挤动重算收尾的时序——改完被引用的格之后，公式格上的 `f` 有一小段时间读不回来
   （`=A2*2` 那条 e2e 直接暴露）。所以这一版把它收回 0，用"加行 + 光标落位"承担。
   要做"常驻一行"得先把那段时序收敛干净（另开一单）。

**取舍的代价，写在明处：录下一行必须先加行。** 网格只画到快照的 extent，extent 之外没有格子，
所以"点在最后一行下面直接敲"在界面上根本不存在（不是没做，是当前结构下没有那个格）。
正确动作：加行 → 光标落进新增行（`selectCell`）→ 接着敲。后续候选是"**末行按 Enter 自动追加一行**"，
它必须走同一笔 `rows.append`、且要接得住"形状变了会整份重建"对选区与撤销栈的影响（另开一单）。

#### 这条不对称以后还会在哪咬人（不是这一轮的问题，但每次都得回答同一句）

行有"存在"，列没有——凡是"边界上有没有东西"的问题，都要先回到这一句：

| 场景 | 会发生什么 | 口径 |
| --- | --- | --- |
| 导入 xlsx | `packages/xlsx/src/import.ts` 的 `trimRows` 把尾部空行**和**尾部空列一起裁掉 | xlsx 本来就没有"空行 / 空列"这种数据；`data.tsv` 能表达行、不能表达列 |
| 导出 xlsx | 只写有内容的格子，末尾空行 / 空列不落表 | 于是"加 3 行 → 导出 → 导入"会丢那 3 行；这是往返的代价，不是保存丢了 |
| 冲突 / 吸收 | `data.tsv` 的冲突单位是**行**，所以"行存在与否"是三元的一部分（`RowChange` 的 `base` / `ours` / `theirs` 可能是 `undefined` = 这一边没有这一行） | 列没有这个维度：列的变化只体现为"某行尾随空格子多少"，那不是语义，永远不冲突 |
| 样式 / 公式范围 | `checkStyle` / `checkFormulas` 按 extent 裁：`rows` 随加行变，`cols` 只随"某格真的有内容"变 | `D:D { hidden }` 在 D 列还没有内容时会报 `style/selector-out-of-range`；`D2` 同理 |
| `sd fmt` | 尾随空列被消掉、末尾空行完整保留 | 规范形态的唯一定义（spec 02 §9），两边都按同一份 parse→serialize |

要"空列也可表达"只有两条路：**等有内容**（现状）或**改 spec 02 §8.1 允许尾随制表符**。
后者是一次**格式变更**——`canonicalizeTsv` 的定义、`sd fmt`、下游导表工具全都得跟着动，
不能当功能顺手加。

**行 / 列的中间插入 / 删除已做（§8.5）**；中间空列用连续制表符可以表达，**仍然无法表达的只有尾随
空列**（表尾插列会被拒绝，见 §8.5）。要让它也可表达只能改 spec 02 §8.1 允许尾随制表符——那是
一次**格式变更**，`sd fmt` 与下游导表工具都得跟着变，不能当功能顺手加。


### 8.5 行 / 列的中间插入 / 删除（`rows.*` / `cols.*`）

事务形状：`rows.insert` / `rows.delete` / `cols.insert` / `cols.delete` 都是
`{ op, sheet, at, count }`。`at` 从 **0** 起算（与 `SheetData` 一致），`count` 是 ≥ 1 的整数。
`rows.insert` 要求 `0 ≤ at ≤ extent.rows` 且插入后不超过 `MAX_ROWS`；`rows.delete` 要求
`at + count ≤ extent.rows`；`cols.delete` 要求 `at + count ≤ extent.cols`；`cols.insert` 要求
**`at < extent.cols`** 且插入后不超过 `MAX_COLUMNS`（见下面"列独有的边界"）。校验失败或任一公式
拒绝时**整笔事务拒绝**：revision 不变、快照不变、磁盘一个字节不写。行列共用同一套区间重映射
原语（`@sheetdown/codec` 的 `row-remap.ts` 与 `formula-refs.ts`），只是作用在不同轴上。

#### 值

- **插行**：`>= at` 的行整体下移 `count`；`[at, at+count)` 是新空行，宽度等于该表当前最大列数。
- **删行**：切掉 `[at, at+count)`，后面的行上移；列数按剩余内容重新收敛（`normalizeSheets`）。
- **插列**：每行在 `at` 处插 `count` 个空单元格；有内容在 `at` 及右侧的单元格右移。中间的空单元格
  用连续制表符表达（`a\t\tb\tc`），所以**中间 / 前面的空列是能表达的**。
- **删列**：每行切掉 `[at, at+count)`，后面的单元格左移；每行宽度自然收缩，尾随空单元格照旧省略；
  被删空的一行就是一条空行（可表达）。

#### 列独有的边界（与行不对称）

- `cols.insert` 的 `at >= extent.cols`（插在表尾或更后）**明确拒绝**并提示用现有的「末尾加列」：
  尾随空列在 `data.tsv` 里没有任何写法（列数取全表最大列数、行末空单元格省略，§8.4）。
  不要静默成功——"插了两列、保存后什么都没有"正是要避免的假按钮。空表（0 列）上任何 `cols.insert`
  都满足 `at >= 0`，同样拒绝。
- `rows.append` / 末尾加列是另一条路径：末尾加列只是把界面可编辑范围往右拓（视图状态，不落盘），
  真的在某列里填了内容，那一列才随内容出现在 `data.tsv`。
- 列宽 / 隐藏列只对**有内容的列**存在（`checkStyle` 按 extent 裁）；行那边每行都有"存在"（行终符），
  没有这层不对称。

#### 样式选择器（只重映射对应轴）

把选择器的行区间 / 列区间写成 **0 起算闭区间** `[s, e]`（1 起算的选择器行号 / 列号统一减 1；
公式引用同理）。**行操作不改列选择器、列操作不改行选择器**（连字串都不改写）：

- 行操作：纯列选择器（`B:B` / `A:C`）原样不动；纯行选择器（`2:2` / `2:4`）与矩形（`B2` / `A2:C3`）
  只改行号；行高 / 隐藏行走同一张表。
- 列操作：纯行选择器（`2:2` / `2:4`）原样不动；纯列选择器（`B:B` / `A:C`）与矩形只改列号；
  列宽 / 隐藏列走同一张表。

| 操作 | 区间与插入 / 删除点的关系 | 结果 |
| --- | --- | --- |
| 插入 `[at, at+count)` | `e < at`（完全在插入点前 / 上方） | 不变 |
| 插入 | `s >= at`（在插入点及其后 / 下方） | `[s+count, e+count]`（整体后移 / 下移） |
| 插入 | `s < at ≤ e`（跨过插入点） | `[s, e+count]`（终点增长 `count`，Excel 行为） |
| 删除 `[at, at+count)` | `e < at`（完全在前 / 上方） | 不变 |
| 删除 | `s >= at+count`（完全在后 / 下方） | `[s-count, e-count]`（前移 / 上移） |
| 删除 | `[s, e] ⊆ [at, at+count)`（完全被删） | 丢掉整条规则（不留空规则） |
| 删除 | `s < at` 且 `e ≥ at+count`（包住整段删除） | `[s, e-count]`（收缩） |
| 删除 | `s < at ≤ e < at+count`（左侧重叠） | `[s, at-1]`（右端收缩） |
| 删除 | `at ≤ s < at+count ≤ e`（右侧重叠） | `[at, e-count]`（起点收缩 + 前移 / 上移） |

矩形对应轴的区间被完全删掉时整条规则丢弃。写回选择器用规范形态：行选择器永远 `from:to`，列选择器
`A:A` / `A:C`，矩形单格 `B2`、区间 `A1:D2`；原有 decl、注释与规则顺序在保存时逐字节保留（只替换
选择器那一段）。无法解析的现有选择器（本来就让 `sd check` 报 error）会让事务整笔拒绝并说明是哪个
选择器，而不是猜一个位置。重映射后超 Excel 上限（`MAX_ROWS` / `MAX_COLUMNS`）也拒绝。

#### 公式坐标与引用

- **公式格自己的坐标**：行操作改行号、列操作改列号——插入时 `>= at` 的坐标 +count；删除时落在被删
  行 / 列里的公式条目**随行 / 列一起删除**（它的引用不再构成阻断），后面的整体 -count。
- **引用**：所有仍存在的公式里的 A1 引用按上面的区间表重映射（公式格被移动时，它自己的引用也改）。
  - 不带表名的引用指向公式所在表；带表名（`Sheet2!A1`、`'My Sheet'!B2:C3`）的引用指向命名表；
    因此对某张表做行 / 列操作时，**所有表里指向它的跨表引用**一起重映射，指向别的表的引用不动。
  - 行操作只改行维度：单元格 / 区间 / 整行引用（`2:4`）按行区间重映射，**整列引用（`A:C`）不受
    行编辑影响**。列操作只改列维度：单元格 / 区间 / 整列引用（`A:C`）按列区间重映射，**整行引用
    （`2:4`）不受列编辑影响**。
  - 单格 / 区间（含 `$` 绝对引用）：插入时下方 / 右方移动、跨过插入点的区间终点增长 `count`；
    删除时下方 / 右方移动。
  - **删除被公式引用的行 / 列必须拒绝整条命令**：任一仍存在的引用区间与 `[at, at+count)` 相交 →
    整笔拒绝，问题消息点名 `表!坐标`、公式原文与被引用的片段，行 / 列形状一致：
    `删除行被公式引用：items!D4 的公式 =A2*10 引用了被删除的行：A2。` /
    `删除列被公式引用：items!D4 的公式 =COUNTA(B1:B4) 引用了被删除的列：B1:B4。`。
    不静默改成错位目标，也不引入 `#REF!`（`data.tsv` 的错误值在导入时本来就被丢弃，格式里没有这个值）。
  - **保守拒绝不认识的写法**：外部工作簿引用（方括号 `[Book]...`）、结构化引用、命名区域 /
    裸标识符、`INDIRECT`（引用藏在字符串里）、颠倒或越界的区间，一律拒绝并说明是哪个公式
    与哪段写法（`transaction/bad-formula`），不猜它指的是哪一行 / 列。
- 行重写只替换行号数字那一段；列重写只替换列字母那一段（全小写原引用保持小写，其余大写）。
  `$`、函数名、字符串字面量、空格及其余文本逐字节保留。

#### `meta.freeze_rows` / `meta.freeze_cols`

同一套规则，互不串轴：

- 行插入点 `at < freeze_rows`（插在冻结区内部）→ `freeze_rows + count`；列插入同理 `freeze_cols`。
- 删除 → 减去被删区间与 `[0, freeze_*)` 的重叠数量；
- 结果夹在 `[0, 新行数 / 新列数]`；原来有该键就保留该键（哪怕变成 0），不凭空新增键。

#### 保存与字节

`data.tsv` 先在磁盘行与目标行之间做行对齐（按行语义键的最短编辑脚本），**语义没变但整体平移的行
逐字节保留**（CRLF、BOM、行末多余制表符、混合行尾都不动），只有插入 / 删除 / 改写的行段进 splice；
列插入 / 删除会改写有内容在右侧 / 被删列的行的整行内容（中间空列写成连续制表符、尾随空单元格省略），
宽度不足、不受影响的行原样保留；未触碰的外部改动行仍按磁盘保留。`style.css` 按 baseline 与目标的
规则顺序配对，就地重命名选择器（保留 decl / 注释 / 顺序），被完全删除的规则整条删除；`formula.tsv`
走坐标级插入 / 删除 / 替换；`meta.toml` 只在 `freeze_rows` / `freeze_cols` 改了时整文件重写。
check 闸门仍跑在拟写出的字节上。

#### 引擎接线与撤销

- 引擎的插行 / 删行 / 插列 / 删列最终都汇到 `sheet.command.insert-row-by-range` /
  `sheet.command.remove-row-by-range` / `sheet.command.insert-col-by-range` /
  `sheet.command.remove-col-by-range`。适配器在 `beforeCommandExecuted` 里拦住这四条命令：取消引擎
  自己的 mutation（不产生值回流与 `cells.set` 双写），把 `range` 换算成 `{ at, count }`，提交**一笔**
  `rows.*` / `cols.*` 事务；被拒时（删除被公式引用的行 / 列、表尾插空列等）状态栏原样显示问题消息，
  网格与磁盘不动。
- 快照回来形状变了会整份重建；选区按"插入落在新插第一行 / 列（选区在插入点之后时）/ 删除后夹到
  合法行 / 列"在重建后落位，不回 A1，也不指向不存在的位置。
- **撤销 / 重做（ADR-012，取代旧"渲染层反向事务、删除不可撤销、redo 不做"口径）**：
  唯一的撤销 / 重做栈在主进程 `WorkbookSession.history`（`UndoHistory`，快照栈），引擎自带的
  undo 栈保持为空；应用快捷键与引擎 undo/redo 命令都路由到主进程栈。撤销 = Document
  `restoreSnapshot` 换回操作前快照（baseline 不动），插入 / 删除行列、删除 / 新建 / 改名 sheet、
  单元格值、样式、隐藏、宽高、末尾加行等全部可 `Ctrl/Cmd+Z`，并支持 redo
  （`Ctrl/Cmd+Shift+Z` / `Ctrl/Cmd+Y`）。可逆性：一路撤到 baseline 时 dirty=0 且保存写 0 个文件；
  保存过再撤销后，保存会把字节逐字节改回（未触碰字节 / CRLF / BOM / 注释 / decl 顺序保留），
  改名撤销走目录改回；已保存的删表撤销重建目录时是按快照语义重建（详见
  [`docs/design/undo.md`](undo.md)）。

#### 尾随空列仍然不可表达

`data.tsv` 能表达"中间的空列"（连续制表符），不能表达"尾随的空列"（列数取全表最大列数，行末空
单元格一律省略，§8.4）。所以行可以任意插（末尾插空行 = 行终符），列只能插在已有列之前或中间；
"在末尾加列"仍只是把界面的可编辑范围往右拓（视图状态），等真的填了内容才随内容落盘。要改变这一点
只能改 spec 02 §8.1 允许尾随制表符——那是一次格式变更，不是功能顺手加。
