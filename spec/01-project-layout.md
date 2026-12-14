# 01 · 项目布局

> 状态：已写（v2）· 本章描述目录结构与两个 TOML 文件的内容字段
> 格式 v2 冻结：本章只描述既有语义；"应用行为"指桌面端约定，不是格式校验规则

## 1. 一个 workbook 就是一个目录

workbook 不是单个文件，而是一个目录：

```
demo/
  index.sd            workbook 发现标记
  items/              sheet：items
    data.tsv          数据（真相源）
    style.css         样式（旁路）
  monsters/           sheet：monsters
    data.tsv
    meta.toml         元信息（旁路）
  .trash/             删除的 sheet 暂存处（应用行为，见第 8 节）
```

- 目录本身没有扩展名要求。
- 目录里有 **`index.sd`** 才算 workbook（见第 5 节）。
- **非受管文件允许存在**：README、图片、`archive/`、`.git/` 之类都可以放在里面，不影响格式。

## 2. 什么算一个 sheet

判定是**结构性的**，不是靠命名字符集：

- sheet = workbook 的**直接子目录**，且该目录里有 `data.tsv`；
- 以 `.` 开头的目录不参与（`.git/`、`.trash/` 因此天然不是 sheet）；
- 只有一级：sheet 就在 workbook 下一级。"分组 / 子分组"是**工作区**（应用）的概念，
  不属于 workbook 内部结构；
- 格式层**不约束目录名的字符集与大小写**。非法目录名是应用侧的事
  （`save/illegal-sheet-dir` / `save/illegal-sheet-name`），等桌面端落地再定。

因为判定靠 `data.tsv`，不需要任何"排除清单"：没有 `data.tsv` 的目录自然被忽略。

读取时一个 sheet 出错（`meta.toml` 坏了、`data.tsv` 有非法转义）**不阻断其他 sheet**：
出错的那个进诊断，其余照常读出来。

## 3. 每个 sheet 一个子目录，名字就是目录名

- **sheet 名 = 目录名**：文件里不写、也不允许重写 sheet 名。
- `meta.toml` 的 `name` 是**显示名**，可以不同；缺省时显示目录名。
- 各 sheet 之间没有共享表定义。

## 4. 受管文件的名字是固定的

| 文件 | 作用 |
| --- | --- |
| `data.tsv` | 数据，唯一真相源 |
| `style.css` | 样式，受管旁路 |
| `meta.toml` | 元信息（字段见第 6 节） |
| `formula.tsv` | 公式，受管旁路 |

- 文件名不携带名称、版本、顺序之类的信息。
- `style.css` / `formula.tsv` 的语义见 03 / 05 章（待补）。

## 5. `index.sd`

workbook 根目录下的 TOML 文件，**首职是"这个目录是 workbook"的发现标记**。

| 键 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `version` | 整数 | 建议 | v2 为 `2` |

规则：

- **允许是空文件**，空文件也是合法 workbook。
- **空进空出**：空文件保存后仍是空文件，不允许凭空多出一行 `version = 2` 制造 diff。
- **文件不存在时才主动创建**，写 `version = 2`——这是 v2 里唯一允许“凭空写文件”的地方。
- **禁止** `sheets` 数组（v1 形状）与 `file` 字段（v2 没有路径语义）：出现即 error。
- `version` 只校验“是整数”；缺省当 2；高于本版只 warn（`workbook/future-version`）。
- 未知顶层键：忽略 + warn（`workbook/unknown-key`，逐键一条），保存时原样写回。
- 写回时**丢掉** `sheets` / `file`：读的时候它们是 error，写的时候不能自己又造一个出来。
- 规范化（`sd fmt`）只重排字节，**不改 version 的值**：v3 文件 fmt 后还是 v3，降级是保存路径的事。
- 不要为未来先占位编字段。

诊断码：`workbook/invalid-index`、`workbook/v1-layout`、`workbook/unknown-key`、
`workbook/future-version`（见 [codes.md](codes.md)）；缺少 index.sd 与旧版标记的判定见第 9 节。

## 6. `meta.toml`

每个 sheet 可选的元信息。字段表是封闭的：

| 键 | 类型 | 必填 | 语义 |
| --- | --- | --- | --- |
| `version` | 整数 | 建议 | v2 为 `2`；只校验整数，高于本版只 warn（`sheet/future-version`） |
| `name` | 非空字符串 | 否 | 显示名；缺省 = 目录名。`name = ""` 是 error，不是空名字 |
| `order` | 整数 | 否 | 排序键，见第 7 节 |
| `freeze_rows` | 非负整数 | 否 | 冻结前 N 行；显式写多少就是多少，缺省不冻结 |
| `freeze_cols` | 非负整数 | 否 | 冻结前 N 列，同上 |

规则：

- **文件不存在 = 全部缺省**，不是错误。
- **缺省的字段不补写**：没写 `freeze_rows` 就别写成 `0`——"不冻结"和"冻结 0 行"看着一样，
  但补写会让每次保存都产生 diff。
- **未知字段不是错误**：读取忽略、校验时逐键 `sheet/unknown-key`（warn），但**写出必须原样写回**。
  保留未知**键**是承诺，**注释不是**。
- **写回只保证值语义**：字面量形式可能被规范化——`0x10` → `16`、`1.0` → `1`、
  内联表 → 表段、日期补全小数位。语义不变，写法可能变。
- 类型或取值不对（`version = "2"`、`order = 1.5`、`freeze_rows = -1` 之类）是
  `sheet/invalid-meta`（error）。
- `version = 1` 不报也不 warn：v1 的判定在目录结构层（见 9 节），meta 里的 version 不承担迁移语义。
- TOML 的 `1.0` 与 `1` 在 JS 层不可区分（解析器都给出 `1`）：落在整数位上的浮点写法按值接受，
  不去原始文本上再扫一遍。`1.5` 这类非整数仍然报错。
- **不要自己加字段**：`hidden`、`width`、`tab_color` 之类都不存在。要加走 RFC。

## 7. sheet 的显示顺序

`order` 只影响显示，不影响数据：

- 带 `order` 的排在前面，按数值升序；
- **没有 `order` 的排在所有带 `order` 的之后**；
- `order` 相同的按目录名比较，用 **UTF-16 码元序**（`a < b ? -1 : a > b ? 1 : 0`）：跨平台、跨 ICU 版本确定，
  不用 `localeCompare`。注意它与 Unicode 码点序在 emoji 这类字符上不同——与存量实现保持一致优先于理论正确。

排序是读取方的行为，不产生诊断码。

## 8. 删除 sheet（应用行为，不是格式语义）

桌面端删 sheet **不 `rm` 目录**，而是把整个目录移到：

```
<workbook>/.trash/<目录名>-<时间戳>/
```

- 恢复 = 手工把目录移回 workbook 根；
- 应用**不自动清理** `.trash/`，也**不改**你的 `.gitignore`（建议你自己把 `.trash/` 加进去）；
- 因为 `.trash/` 以 `.` 开头，它天然不是 sheet（见第 2 节）。

## 9. 格式版本与旧布局

- 当前格式是 **v2**，已冻结。
- 旧布局的判定在**目录结构层**，不在 `meta.toml` / `index.sd` 的 `version` 字段上。
  v1 的 `.sd` 是 `dirname(dir)/basename(dir).sd`：**与 workbook 目录同级、在目录外面**。
  - 目标是 `.sd` 文件 → `workbook/v1-layout`（error）；
  - 目录里没有 `index.sd`，但同级有 `X.sd` → `workbook/v1-layout`（error），**只报这一条就返回**，
    不再叠 `invalid-index` / `no-sheets`；
  - 已有合法 `index.sd`，但同级还残留 `X.sd` → `workbook/legacy-sd-file`（**warn**）：
    v2 照常能读，只是提示那个旧文件已不被读取、可以删。
- 目录**内部**的 `*.sd` 只是普通文件，不参与任何判定（非受管文件允许存在）。
- `index.sd` 里出现 `sheets` 或 `file` 不是"旧布局"：它们是 `workbook/invalid-index`（error），
  只是 `index.sd` 的非法内容。
- **不读 v1**：遇到旧布局只报错并提示，不猜着读，也不自动改写。
- 开源版**不提供迁移器**（见架构文档 §6.1、§8）：v0.1 报错 + 提示手工迁移。

## 10. 没有的东西

工作簿里**没有**这些，出现了也不会被当成语法：

- 名字声明（sheet 名只来自目录名）；
- 顺序声明（sheet 顺序只来自 `meta.toml` 的 `order`，不在 `index.sd` 里）；
- 表头声明（表头就是 `data.tsv` 第一行数据，见 02）；
- 注释（数据文件与布局文件都没有注释语义）；
- 列出 sheet 的清单文件（sheet 就是目录）。
