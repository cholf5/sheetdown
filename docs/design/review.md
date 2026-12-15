# 保存前审阅（Review）设计（v0.2）

> 状态：已实现（命令 `workbook.review`，`Cmd/Ctrl+Shift+S`）；
> 模型在 `@sheetdown/model` 的 `review.ts`，计算在 `@sheetdown/workbook` 的 `review.ts`，
> 面板在 `apps/ui/src/ReviewDialog.tsx` / `review-panel.ts`。
> 读者：作者与实现者。这里只写结论与边界。

## 0. 结论先行

1. **它是一面镜子，不是保存的门。** 保存命令（`Ctrl/Cmd+S`）的默认行为不变：仍然直接保存；
   审阅是单独入口，面板里提供一个「保存」按钮，用户看完可以自己点。关掉面板什么都不会发生。
2. **数据只来自内存：当前快照 vs baseline 的语义比较。** 审阅不读盘、不写盘、不触碰 dirty、
   不推进 revision、不进撤销栈（`Document.review()` 里的 `buildReview` 是纯函数）。
   "磁盘现在长什么样"由保存时的 `checkExternal()` / `buildSavePlan()` 去回答，不是审阅。
3. **粒度与保存的语义单位对齐**：按 sheet 分组，组里再分 `data.tsv` / `style.css` / `formula.tsv` /
   `meta.toml`，目录层面单列一个结构动作（新建 / 改名 / 移到 `.trash/`）。
4. **总量有硬上限**：`REVIEW_ITEM_LIMIT = 500`。模型只带出前 500 条具体改动，`total` / `shown` /
   `hidden` 始终准确；界面底部写「还有 N 处未显示」。一次批量粘贴不会把巨型模型塞过 IPC
   或把界面卡死。
5. **空状态是一句话**：「没有未保存的改动」。
6. **结构动作与 `SavePlan` 同源**：新建 / 改名 / 删除由 `structureDiff()` 推出（与
   `buildSavePlan()` 是同一个函数）。`.trash/` 下的目标目录名由保存时 `freeTrashPath()` 读盘分配，
   所以审阅只显示「移到 `.trash/`」，不预测时间戳。

## 1. 模型形状

```ts
interface ReviewModel {
  readonly revision: number;
  readonly sheets: readonly ReviewSheetChanges[];
  readonly total: number;   // 全部改动条数（含被截断的）
  readonly shown: number;   // 实际带出的条数（≤ limit）
  readonly hidden: number;  // total - shown
  readonly limit: number;   // 500
  readonly truncated: boolean;
}

interface ReviewSheetChanges {
  readonly sheet: string;                 // 分组身份 = 目录名（改名后用新名）
  readonly structure: ReviewStructureChange | null; // 最多一个目录动作
  readonly files: readonly ReviewFileChanges[];     // 只含非空文件，顺序固定
}

interface ReviewFileChanges {
  readonly file: 'data.tsv' | 'style.css' | 'formula.tsv' | 'meta.toml';
  readonly changes: readonly ReviewChange[];
}
```

`ReviewStructureChange`：

```ts
interface ReviewStructureChange {
  readonly kind: 'sheet-create' | 'sheet-rename' | 'sheet-trash';
  readonly sheet: string;
  readonly from: string | null; // 改名的旧目录名
  readonly to: string | null;   // 新建的目录名；改名的目标；删除为 null（保存时分配）
}
```

### 1.1 一条改动（`total` 的计数单位）

**一条 = 一个结构动作 / 一行新增或删除 / 一个被改的单元格 / 一条样式规则 / 一个公式坐标 /
一个 meta 键。** 同一修改行里改了多个单元格各算一条；界面把它合成一个「第 N 行：修改」块，
块里逐格列「列名 + 旧值 → 新值」。

| 文件 | 条目 | 关键字段 |
| --- | --- | --- |
| `data.tsv` | `cell-modified` | `row`（0 起算）、`column`（`A`/`B`…）、`header`（表头行同列文本或 null）、`oldValue`、`newValue` |
| | `row-added` / `row-deleted` | `row`、`cells: { column, value }[]` |
| `style.css` | `rule-added` / `rule-deleted` | `selector`、`decls: { key, value }[]` |
| | `rule-modified` | `selector`、`decls: { key, oldValue, newValue }[]`（旧/新为 `null` 表示缺这个属性）、`oldDecl` / `newDecl`（属性顺序变了时的兜底） |
| `formula.tsv` | `formula-added` / `formula-deleted` | `coord`（A1 记法）、`source` |
| | `formula-modified` | `coord`、`oldSource`、`newSource` |
| `meta.toml` | `meta-changed` | `key`、`oldValue`、`newValue`（`null` = 这一边没有这个键） |

值的口径与格式一致：文本 / 数字都按 `cellValue()` 的字面量；样式属性值按 `declToString()`
归一（`bold` → `true`，取消值 → `false`/`auto`/`none`，颜色大写）；meta 值按 TOML 语义文本化。
比较一律是**语义**的：改了又改回去 = 没改；`size: 012` 与 `size: 12` 不产生条目。

### 1.2 行对齐（新增 / 删除 / 修改）

`data.tsv` 的比较先按行语义键做公共前后缀 + Myers 对齐（`alignRowSequences()`，与保存路径的
行对齐同一份算法）。命中对齐的行原样跳过；两个对齐点之间的空隙：

- 基线有、目标没有 → `row-deleted`（行号是 baseline 里的旧行号）；
- 目标有、基线没有 → `row-added`（行号是目标里的新行号）；
- 两边都有 → 按位置配对成修改行，逐格比出 `cell-modified`（只列改了的格，不刷整行）。

于是中间插一行 / 删一行不会把后面的行全部说成「改了」。这是审阅与 `dirtyRows()` 的区别：
dirty 按同下标比（它只回答"哪些行脏"），审阅要回答"这一轮到底改了什么"。

### 1.3 样式与公式

- `style.css`：选择器取基线与当前规则的并集；比较单位与 dirty / 冲突一致——**该选择器的最后一条规则**
  的 decl。规则新增 / 删除列出全部属性；规则修改逐属性给旧 → 新（只列变了的属性）。
  行 / 列重映射导致的**选择器改名**目前呈现为「旧选择器删除 + 新选择器新增」，不伪装成"改了一条规则"。
- `formula.tsv`：坐标并集按 `(行, 列)` 排序；源相同跳过；区分新增 / 删除 / 改写（旧式 → 新式）。
- `meta.toml`：键并集按码元序；`metaValueEqual` 比较；缺键为 `null`。

### 1.4 结构动作与 sheet 分组

分组键是 sheet 目录名。改名后的表以**新名**分组，`structure` 写 `sheet-rename`（`from` 是旧目录名）；
被删的表以旧名分组，`structure` 写 `sheet-trash`；新建的表 `sheet-create`。被删的表不再列逐文件改动
（`SavePlan` 不会为它写文件）；改名的表内容按旧目录的 baseline 比，没改内容就只列改名一条。
分组按目录名码元序稳定排序，文件顺序固定为 `data.tsv` → `style.css` → `formula.tsv` → `meta.toml`，
结构动作在该组最前。

## 2. 上限与截断

- `REVIEW_ITEM_LIMIT`（500）是**模型层**的硬上限：超过之后只继续计数（`total`），不再构造 / 带出对象。
  所以 IPC 负载与面板 DOM 都有界。
- 遍历顺序固定（分组序 → 组内结构动作 → 各文件条目），因此截断位置是确定的、可复现的。
- 界面只渲染模型里的内容；`truncated` 为真时底部显示「还有 `hidden` 处未显示」。

## 3. 为什么读内存而不是读盘

- **审阅问的是"我这一轮改了什么"**：答案完全由「当前快照」与「baseline（我们最后认可的字节的解析结果）」
  决定。`Document` 已经握着这两份不可变值；读盘只会引入一个与保存时刻不同的第三份真相
  （且审阅本身可能因为一次 `stat` / 读取失败而报错、甚至被误当成 watcher）。
- **打开审阅必须零副作用**：`Document.review()` 不调用 `buildSavePlan()` / `checkExternal()`
  （它们会读盘、算路径、跑 check）。不写盘、不动 dirty、不推进 revision、不进撤销栈，
  同一快照反复打开得到逐字段相同的模型。
- **磁盘差异归保存路径**：外部改动 / 冲突由 `save()` 的 `checkExternal()` 在真正写盘前判定，
  那里需要的三元（base / ours / theirs）与审阅的语义不同，不混在一起。
- 代价写在明处：`.trash/` 的目标目录名（带时间戳、避撞车）只有保存时知道；审阅显示「移到
  `.trash/`」而不是一个可能与实际落盘不同的预测名。结构动作的**种类与对象**与 `SavePlan` 同源。

## 4. 入口与交互

- 命令 `workbook.review`（菜单「文件 → 审阅改动…」，渲染层快捷键 `Cmd/Ctrl+Shift+S`）。
  **不改保存命令的行为**：`Ctrl/Cmd+S` 仍然直接保存。
- 面板是按 sheet 分组的只读列表；底部「关闭」与「保存」。点「保存」走与 `Ctrl/Cmd+S` 完全相同的
  `save()` 路径（含冲突检测、诊断闸门、审阅完后收起面板）；保存失败 / 冲突时由既有状态栏与冲突面板负责。
- 打开面板时其它快捷键一律不跑（与冲突面板同口径），`Esc` 关闭面板。
- 中英词表齐全；干净文档打开给「没有未保存的改动」的空状态，不是空白面板。

## 5. 明确的边界 / 下一轮候选

- 不做逐条勾选 / 回滚单条改动；审阅是镜子，撤销仍走既有的统一撤销栈。
- 不改写入路径、不改格式、不动 `spec/`。
- 样式选择器因行 / 列重映射改名目前是删除 + 新增两条；公式里跨表引用等的展示也只是源文本前后对比。
- 新增 / 删除行的单元格列表在一行有极多列时仍是一整条条目（上限按"条"计，不拆单元格）；
  批量粘贴到修改行时每个改动的单元格各占一条，会触发上限。
