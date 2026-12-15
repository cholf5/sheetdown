# schema 适配器（第一版）

> 状态：已实现（2026-12-15，ADR-015）· schema 不进 workbook 格式语义（ADR-004）

## 1. 放在哪里

schema 是 workbook 根目录下的可选文件 `<workbook>/schema.toml`：

- **只读、非受管文件**：它是仓库里的普通文件（spec 01 §1 / §10）。`Document` 不写它、`SavePlan`
  不管它、它不参与 dirty；它不干扰 sheet 发现（sheet 仍只认「直接子目录 + `data.tsv`」），
  也不进 `layout/not-canonical`。
- **删了就当没有 schema**：文件不存在 = 不校验 schema，行为与没有这个能力时完全一致
  （表头一致性仍会跑，但正常表头零诊断）。
- **解析失败就整个不用**：任何 TOML 语法错误或字段 / 取值不合法只产生一条 `schema/bad-file`
  （带行号或说清字段路径），整个 schema 当不存在，绝不拿半个 schema 去校验数据。

## 2. 文件形状

```toml
version = 1

[sheets.items]
id = { type = "int", required = true }
name = { type = "string", required = true }
rarity = { type = "enum", values = ["common", "rare", "epic"], required = true }
hp = { type = "int", min = 0, max = 100 }
drop_rate = { type = "float", min = 0, max = 1 }
boss = { type = "bool" }
```

- 顶层只允许 `version`（可选，写了必须是整数 `1`）与 `sheets`。
- `[sheets.<目录名>]` 的键是 sheet **目录名**（sheet 名 = 目录名）。**不兼容 `meta.name` 显示名**：spec 01 §3 已写死 sheet 身份 = 目录名，`meta.name` 只是显示；兼容两套名字会造出“两个表匹配同一个键”或“改了显示名 schema 突然失效”的双真相。
- 列定义是内联表（也可以写成 `[sheets.items.hp]` 子表），允许的键只有：
  - `type`（必填）：`string` / `int` / `float` / `bool` / `enum`
  - `required`（可选，布尔，默认 `false`）：非空；空白（纯空格）算空，短行缺列也算空
  - `values`（仅 `enum` 必填）：非空、无重复的字符串数组
  - `min` / `max`（仅 `int` / `float` 可选）：有限数值，闭区间，`min <= max`
- 未知顶层字段、未知列字段、类型不匹配等一律 `schema/bad-file`。

## 3. 校验语义

- **默认宽容**：schema 没提到的列、没提到的 sheet 不校验。
- 空单元格（空文本 / 纯空白）只检查 `required`；非必填的空值跳过类型与范围检查。
- 类型：
  - `string`：必须是**文本格**；未加引号的数字格是数字，不满足 string（想存 `"007"` 请加引号）
  - `int`：必须是整数数字字面量（`[+-]?\d+`，允许前导零）；`1.5`、`1.0`、文本都不满足
  - `float`：必须是数字格且能解析为有限数值（整数也可以）
  - `bool`：文本格且值严格是 `true` 或 `false`
  - `enum`：值的字符串形式必须在 `values` 列表里（精确匹配，区分大小写）
- 数值范围：对 `int` / `float` 在类型检查通过后比较 `min <= value <= max`；类型不匹配时不叠报范围。
- 未知列：schema 声明了表头里没有的列 → `schema/unknown-column`（`file` 是 `schema.toml`，跳转落到表头行）。
- 未知表：schema 声明了 workbook 里没有的 sheet → `schema/unknown-sheet`（warn，不可跳转）。

### 表头一致性（不依赖 schema，有表就跑）

即使没有 `schema.toml`，也会对每张表检查（行号列号按 `data.tsv` 物理行列，1 起算，表头是第 1 行）：

- `header/duplicate-column`：表头重名（去首尾空白后比较），报后出现的那一列；
- `header/empty-column`：表头列名为空（含纯空白）；
- `header/row-too-wide`：某数据行的有效宽度比表头宽。

有效宽度会忽略行末空单元格（spec 02 §3：行末制表符与没写这一列等价），所以规范形态里的尾随制表符
不会误报超宽。

## 4. 诊断码、位置与消息

新码都登记在 `spec/codes.md`（契约）：

| code | 含义 | 跳转目标 |
| --- | --- | --- |
| `schema/type-mismatch` | 类型不符 | 单元格 |
| `schema/required` | 必填为空 | 单元格 |
| `schema/enum` | 不在枚举里 | 单元格 |
| `schema/range` | 超出 min/max | 单元格 |
| `schema/unknown-column` | schema 列不在表头 | 表头行 |
| `schema/bad-file` | schema.toml 非法（整个不用） | 不可跳 |
| `schema/unknown-sheet` | schema 表不在 workbook | 不可跳 |
| `header/duplicate-column` | 表头重名 | 表头列 |
| `header/empty-column` | 空表头 | 表头列 |
| `header/row-too-wide` | 行比表头宽 | 多出来的第一列 |

每条位置类诊断都带 `sheet` / `row` / `col`（1 起算，与现有约定一致），桌面端诊断面板据此跳转
（`apps/ui/src/diagnostic-target.ts` 的白名单，不解析人读文案）。消息写明列名 + 坐标 + 值 + 期望，例如：

```
items!C2：rarity 的值 “legendary” 不在枚举 common/rare/epic 里。
items!B2：hp 的值 -5 超出范围（应 0..100）。
items!A2：id 的值 x 类型不对（期望 int（整数），实际是文本）。
items!B2：name 是必填列，不能为空。
```

`sd check --json` 的 v1 字段形状不变（`level` / `code` / `file` / `sheet` / `row` / `col` / `message`）。

## 5. 严重级别：为什么绝不阻断保存

**所有 `schema/*` 与 `header/*` 诊断默认都是 `warn`。**

`Document` 的 `buildSavePlan` 把 `error` 当保存闸门。如果 schema 违规是 error，策划蹲坑时改了一半的表
或暂时不合规的数据就存不下去，等于把"辅助质检"变成"锁死编辑器"。所以：

- 桌面端：诊断面板照常展示、支持点击跳转；`Ctrl/Cmd+S` 永远能保存，schema 违规只是 warn；
- 文档完整性类错误（`tsv/*` / `style/*` / `formula/*` 等的 error）语义完全不变；
- CI / 流水线需要硬失败时用下一节的显式开关。

## 6. strict 开关：`sd check --strict-schema`

```bash
sd check demo                 # schema/header 是 warn → 退出码 0
sd check demo --strict-schema # 存在任何 schema/* 或 header/* → 退出码 1
sd check demo --json --strict-schema  # JSON 字段不变，level 仍是 warn，只有进程退出码变
```

- 只把 `schema/*` 与 `header/*` 类诊断提升为非零退出；普通 warn（如 `formula/not-verified`）仍退出 0；
  文档 error 本来就退出 1，不受影响。
- 其它命令（`fmt` / `init` / `import` / `export`）不接受 `--strict-schema`（用法错 → 退出码 2）。

**为什么选 CLI 开关而不是 schema 文件里 `strict = true`**：

- schema 描述数据形状，可能被多个项目 / 本机与 CI 共用，而且它是只读外部文件；
- "要不要把警告当失败"是调用场景（CI vs 蹲坑）的策略，不该混进共享数据契约，也不该逼 CI 去改 schema 文件；
- 同一份 schema 在本地是提示、在 CI 加一个参数就硬失败，最不容易出现"本地绿 CI 红"的口径分叉。

## 7. 性能与边界

- schema 每轮 `checkWorkbook` 只解析一次；每张表先建一次「表头列名 → 列下标」映射，再逐行逐列线性扫描，
  整体与单元格数成线性；不会为每一格重新解析 schema。
- 不改 `data.tsv` / `style.css` / `formula.tsv` / `meta.toml` 的语义，不改 `spec/02`–`05`。
- 第一版不做：列引用其他表、跨表约束、唯一性约束、默认值填充、从表推导 schema、Luban 直读。留给下一轮。
