# 诊断码

`sd check --json` 靠这张表做对外契约。新实现要**逐字复用**：不重命名、不合并、不新增同义词。
表中还没有实现的码先占位，等对应模块落地。

级别决定退出码：error → 退出码 1；warn → 退出码 0。
分组的唯一依据是各级别列表；某条码的语义与产生点见下面的"已实现的码"与各章规范。

## error（退出码 1）

```
workbook/not-a-directory     workbook/missing-index      workbook/invalid-index
workbook/v1-layout           sheet/missing-data          sheet/invalid-meta
tsv/invalid                  tsv/unknown-escape          tsv/lone-escape
style/invalid-css            style/invalid-decl          style/selector-kind
style/attr-not-allowed       style/width-min             style/invalid-value
formula/bad-row              formula/bad-coord           formula/duplicate-coord
formula/missing-equals
```

## warn（退出码 0）

```
file/bom                     workbook/future-version     workbook/unknown-key
workbook/no-sheets           workbook/legacy-sd-file     sheet/future-version
sheet/unknown-key            tsv/literal-edge-space      tsv/escaped-quote
style/empty-sheet            style/selector-out-of-range formula/empty-file
formula/out-of-range         formula/not-verified        layout/not-canonical
```

## 应用层（不属于格式校验，桌面端使用）

```
save/conflict  save/dir-taken  save/illegal-sheet-dir  save/illegal-sheet-name
save/notice  save/path-outside  save/trash-failed  ipc/session-missing
save/dir-missing  save/external-deleted  save/external-edited
transaction/sheet-not-found  transaction/out-of-range  transaction/bad-op  transaction/bad-cell
transaction/bad-style  transaction/bad-meta  transaction/bad-formula
```

`transaction/*` **只由 Document 的 `apply` 产生**（拒绝一笔事务时随问题列表返回），`sd check` 不会出现，
也不进 `--json` 契约；桌面的 `ipc/*` 同理。它们仍然固定名字、只新增不改名。

三个 `bad-*` 分别对应一类事务输入：`transaction/bad-style`（选择器写法、属性是否能用在该选择器上、
列宽下限）、`transaction/bad-meta`（`meta.toml` 的类型与取值）、`transaction/bad-formula`（坐标写法、
公式必须以 `=` 开头）。判据都复用现有检查层，不另造一套规则；区别只在"这是事务错了，不是文件错了"。

保存路径上的 **patch 自检失败不是诊断**：那是内部不变式被破坏（写下去就是损坏文件），
直接抛 `DocumentSelfCheckError` 并且一个字节不写，不进 `issues`。 `save/notice` 只用来提示
“这一单保存做了什么非平凡的事”（如新建/整文件重写），不要拿它承载自检失败。

### 冲突码（`ExternalChange.code`）

冲突**不走 `CheckIssue`**：它是一份带 base / ours / theirs 三元的清单（`Document.checkExternal()`
的返回值），`sd check` 与 `--json` 契约里不会出现。但每个单元仍固定一个码，只新增不改名：

| code | 含义 |
| --- | --- |
| `save/conflict` | 同一单元双方都改且结果不等（行 / 规则 / 坐标 / meta 键） |
| `save/dir-missing` | 我方要删 / 改名走的目录，磁盘上已经不在了；**也用于 `dir: '.'`**（根结构坏了：`index.sd` 被外部删掉 / 布局变成 v1） |
| `save/dir-taken` | 我方要新建 / 改名到的目录名，磁盘上被占 |
| `save/external-deleted` | 对方删了整张表，而我方在里面还有未保存的改动 |
| `save/external-edited` | 我方删 / 改名走整张表，对方却在里面改了东西 |

`untouched`（只对方改、我方没碰）的单元 `code` 为 `null`：那是要**吸收**的，不是要裁决的。
`resolveMerge()` 漏选一个结果不等的单元抛 `ReconcileChoiceError`，同样不是诊断。

## 已实现的码

| code | 级别 | 产生位置 | 说明 |
| --- | --- | --- | --- |
| `file/bom` | warn | `parseTsv` / `parseStyleCss` / `parseFormulaTsv` | 文件开头有 BOM，已剥离；写出不带 BOM |
| `tsv/unknown-escape` | error | `parseTsv` | 未知转义序列（如 `\q`） |
| `tsv/lone-escape` | error | `parseTsv` | 单元格末尾的孤立反斜杠 |
| `sheet/invalid-meta` | error | `loadMeta` | TOML 不合法，或 `version` / `name` / `order` / `freeze_*` 类型、取值非法 |
| `sheet/unknown-key` | warn | `loadMeta` | 未知字段，逐键一条；保存时原样写回 |
| `sheet/future-version` | warn | `loadMeta` | `version` 高于本版 |
| `workbook/invalid-index` | error | `loadIndex` | index.sd 读不出来、`version` 不是整数、出现 `sheets` 或 `file` |
| `workbook/v1-layout` | error | `openWorkbook` | 目标是 `.sd` 文件；或目录里没有 index.sd 但**同级**有 `X.sd`（只报这一条就返回） |
| `workbook/unknown-key` | warn | `loadIndex` | index.sd 的未知顶层字段，逐键一条；保存时原样写回 |
| `workbook/future-version` | warn | `loadIndex` | index.sd 的 `version` 高于本版 |
| `workbook/missing-index` | error | `openWorkbook` | 目录里没有 index.sd，也不是旧版布局 |
| `workbook/legacy-sd-file` | warn | `openWorkbook` | 已有合法 index.sd，但**同级**还残留 `X.sd`；已不被读取，可以删除 |
| `workbook/no-sheets` | warn | `openWorkbook` | 一个 sheet 都没有 |
| `style/invalid-css` | error | `parseStyleCss` | 文件结构：空选择器、未闭合大括号、规则外杂物、嵌套、注释未闭合 |
| `style/invalid-decl` | error | `parseDecl` | 属性名 / 取值写法非法，未知属性也算 |
| `style/selector-kind` | error | `parseStyleCss`（经 `parseSelector`） | 选择器无法解析、区间颠倒、超出 Excel 行列上限 |
| `style/attr-not-allowed` | error | `checkStyle` | width 非列、height 非行、hidden 用在矩形 |
| `style/width-min` | error | `checkStyle` | 列宽小于 12px |
| `style/empty-sheet` | warn | `checkStyle` | 空表（0 行或 0 列） |
| `style/selector-out-of-range` | warn | `checkStyle` | 选择器超出当前数据范围，已裁剪 |
| `formula/bad-row` | error | `parseFormulaTsv` | 不是正好两列 |
| `formula/bad-coord` | error | `parseFormulaTsv` | 坐标语法非法（小写、非 A1 形状、行号 < 1、超 Excel 上限） |
| `formula/missing-equals` | error | `parseFormulaTsv` | 公式不以 = 开头（含空公式） |
| `formula/duplicate-coord` | error | `parseFormulaTsv` | 同一坐标出现多次（A01 与 A1 同格） |
| `formula/empty-file` | warn | `parseFormulaTsv` | 文件存在但没有内容，应该删掉 |
| `formula/out-of-range` | warn | `checkFormulas` | 坐标超出 sheet 当前数据范围，已裁剪 |
| `formula/not-verified` | warn | `parseFormulaTsv` | 只要有公式就发一条：值以 data.tsv 为准，本工具不验算 |
| `layout/not-canonical` | warn | `checkWorkbook`（原语在 `@sheetdown/check`） | 字节不是规范形态但语义没问题（CRLF、行末多余制表符、TOML 重排或注释、style 多行写法、formula 乱序）；该文件已有 error 时不发 |

`data.tsv` 的非法转义用两个细分码：`tsv/unknown-escape`（未知序列）、`tsv/lone-escape`（结尾孤立反斜杠），
都属于契约。`tsv/invalid` 留给"整个文件解析失败、但说不上具体哪个转义"的情形。

v1 的两个判定点要分清：`workbook/v1-layout` 是 error（旧布局，不读），
`workbook/legacy-sd-file` 是 warn（v2 已能读，只是旁边有个该删的旧文件）。
判定依据的 `X.sd` 是 `dirname(dir)/basename(dir).sd`：**与 workbook 目录同级、在目录外面**。
目录内部的 `*.sd` 只是普通文件，不参与判定。

## 尚未实现的码

`workbook/not-a-directory`、`sheet/missing-data`、`tsv/invalid`、`style/invalid-value`
还没有产生点（`style/invalid-value` 预留给写出侧自检）。

序列化失败不设诊断码：那是调用方构造错了值，直接抛开发错误。

**有意叠加**：带 BOM 的文件会同时得到 `file/bom`（warn，说明 BOM 被剥离）与
`layout/not-canonical`（warn，说明字节不是规范形态）。这是有意行为，不是重复告警，
不要"修"成只发一条：一个说的是编码问题，一个说的是格式问题。
