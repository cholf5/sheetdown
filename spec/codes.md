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
formula/ref-sheet-missing    formula/ref-self             formula/ref-cycle
formula/ref-unparsed         header/duplicate-column       header/empty-column
header/row-too-wide          schema/type-mismatch         schema/required
schema/enum                  schema/range                 schema/unknown-column
schema/bad-file              schema/unknown-sheet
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
| `formula/ref-sheet-missing` | warn | `checkFormulaReferences`（由 `openWorkbook` 汇总） | 公式引用了不存在的表（大小写 / 带引号表名归一后仍不存在）；点名公式所在格、公式原文与引用片段 |
| `formula/ref-self` | warn | `checkFormulaReferences` | 公式直接引用了自己所在的格（`A1 = A1`，含区间 / 整行 / 整列 / 带表名前缀覆盖到自己） |
| `formula/ref-cycle` | warn | `checkFormulaReferences` | 公式格之间的循环引用；每条环一条诊断，消息给出完整的 `表!格 → … → 表!格` 闭环路径 |
| `formula/ref-unparsed` | warn | `checkFormulaReferences` | 引用扫描器（`scanFormulaReferences`）遇到确定不认识的写法；点名公式、位置与没验的片段，不猜 |
| `layout/not-canonical` | warn | `checkWorkbook`（原语在 `@sheetdown/check`） | 字节不是规范形态但语义没问题（CRLF、行末多余制表符、TOML 重排或注释、style 多行写法、formula 乱序）；该文件已有 error 时不发 |
| `header/duplicate-column` | warn | `checkHeaderConsistency`（由 `openWorkbook` 汇总） | 表头列名重复（空白归一后比较），报后出现的那一列；位置是表头行（row 1） |
| `header/empty-column` | warn | `checkHeaderConsistency` | 表头列名为空或纯空白；位置是表头行（row 1） |
| `header/row-too-wide` | warn | `checkHeaderConsistency` | 某数据行的有效宽度比表头宽（行末空单元格不算）；位置是超出的第一列 |
| `schema/type-mismatch` | warn | `checkSchemaData` | 单元格值与 schema 列类型不符；位置是单元格 |
| `schema/required` | warn | `checkSchemaData` | schema 必填列的单元格为空（空文本 / 纯空白 / 短行缺列都算空） |
| `schema/enum` | warn | `checkSchemaData` | 值不在 enum 的 values 列表里 |
| `schema/range` | warn | `checkSchemaData` | 数值超出 min / max（闭区间） |
| `schema/unknown-column` | warn | `checkSchemaData` | schema 写了表头里没有的列；`file` 是 `schema.toml`，位置是表头行 |
| `schema/bad-file` | warn | `parseSchema` | `schema.toml` TOML 不合法或字段 / 取值非法；一条诊断后整个 schema 当不存在 |
| `schema/unknown-sheet` | warn | `checkSchemaData` | schema 声明了 workbook 里没有的表；`file` 是 `schema.toml`，不可跳转 |

### schema 与表头一致性（`schema/*`、`header/*`）

- **一律 warn**：schema 与表头问题绝不阻断保存（蹲坑时随时要能存）；桌面端照常展示并可跳转。
  CI / 流水线用 `sd check --strict-schema` 让 `schema/*` 与 `header/*` 返回退出码 1；
  不改诊断的 level、不改 `--json` 契约字段、不影响文档完整性类 error 的既有语义。
- **schema 位置**：`<workbook>/schema.toml` 是普通非受管文件（spec 01 §1 / §10），可选、只读；
  Document 不写它、不参与 dirty，删了就当没有 schema。文件不存在时零 schema 诊断。
- **坏文件**：解析或语义校验失败只发一条 `schema/bad-file`，整个 schema 当不存在，不拿半个 schema 校验数据。
- **位置字段**：数据 / 表头类诊断的 `file` 是出问题的 `data.tsv`，`sheet` / `row` / `col`（1 起算）
  指向单元格或表头列；列级问题（`schema/unknown-column`）落到表头行（row 1）。`schema/bad-file`
  与 `schema/unknown-sheet` 不可跳转。
- **表头一致性不依赖 schema**：有表就跑，检查重复列名、空表头、某行比表头宽；行末空单元格不算宽度。
- **默认宽容**：schema 没提到的列不校验；不检查唯一性、跨表引用、默认值。

### 公式引用校验（`formula/ref-*`）

`formula/ref-*` 只看公式里写出来的 A1 引用是否指向存在的表 / 自己 / 成环，**不求值**：
`formula/not-verified` 的含义不变——值仍以 `data.tsv` 为准，公式只是旁路记录。

- **一律 warn**：`formula.tsv` 的文本本身合法，这些是语义上的坏引用，不阻断保存 / 格式化 / 导出；
  表（sheet 目录）改名后旧引用会暂时悬空，而改名护栏本来也只给 warning。
- **不报**“引用了空格子 / 非公式格”：数据表里指向空白列或待填单元格是常态；也引用合法表上
  但内容为空的区间不报。
- **位置字段**：这四类码的 `file` 仍是公式所在表的 `formula.tsv`；`sheet` / `row` / `col`
  （1 起算）指向**引用目标格**（桌面端跳转落点）。表不存在时 `sheet` 就是那个被引用的表名，
  消息里同时点名公式所在格与公式原文。`formula/ref-unparsed` 没有可验证的目标，落点是公式格本身。
- **`ref-cycle`**：每条环诊断一条，消息写出环上全部格与闭环（如 `A1 → B1 → A2 → A1`）；
  跨表环的格写成 `表!格`。`A1 = A1` 归 `ref-self`，不同时再报一条环。
- **`ref-unparsed`**：扫描器（`packages/codec/src/formula-refs.ts` 的 `scanFormulaReferences`）
  对命名区域、`INDIRECT`、外部工作簿 `[Book]Sheet!A1`、结构化引用、未闭合引号等给出问题；
  该条公式只报 `ref-unparsed`（点名出错位置与片段的原文），不再拿剩下的解析结果去猜别的错。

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
