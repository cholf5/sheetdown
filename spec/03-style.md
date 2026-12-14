# 03 · 样式 `style.css`

> 状态：已写（v2）· 适用于 `@sheetdown/codec` 的 `parseStyleCss` / `serializeStyleCss` / `checkStyle`
> 格式 v2 冻结：本章只描述既有语义；属性表是封闭的，要加属性走 RFC

## 1. 文件形态

一个 sheet 目录里的 `style.css`，写法只借用 CSS 的壳：

```
A1 { bold; size: 12 }
A1:C1 { bg: #DDEBF7; align: center }
A { width: 100 }
```

- 一条规则 = `selector { decl; decl; }`，**一对大括号一条规则**。
- 规则之间只允许空白；出现别的东西（多余的 `}`、只写一半的规则、规则外的杂字）→ `style/invalid-css`。
- 空选择器、未闭合的 `{`、结尾多余内容 → `style/invalid-css`。
- **块注释 `/* … */` 读取时剥离**（存量文件里有注释），写出不产生注释。
- **没有** @ 规则、嵌套、逗号多选择器、变量、继承、伪类。这不是 CSS 方言，只是长得像。

序列化：每条 `selector { decl }\n`；没有规则就是空字符串。

`decl` **原样写出**：不删尾随 `;`、不改颜色大小写、不重排属性。规范化只发生在“事务产生新
`decl` 时”（那时走 `declToString`）——打开一个文件、什么都没改就保存，`style.css` 必须一个字节不变。
空 `decl` 也照模板写，即 `A {  }`（两个空格）：不特判，因为将来 conformance 要逐字节对拍。

**尾随 `;` 属于规范形态**：`A { bold; }` 与 `A { bold }` 都合法、都算规范形态，`sd fmt` **不动**前者。
规范化只收拢规则之间与括号外的空白（多行写法 → 一条一行），不做等价改写。压缩与重排（合并规则、
删“设置后又取消”的冗余、统一颜色大小写）是一个存在的显式动作，v0.1 不实现——要做得先走 RFC，
因为它会改变 `sd check` 的 `layout/not-canonical` 契约。

## 2. 选择器

| 写法 | 类别 | 含义 |
| --- | --- | --- |
| `A:A` / `A:C` / `A` | col | A 列 / A 到 C 列 |
| `2:4` / `34` | row | 第 2–4 行 / 第 34 行 |
| `B3` / `A1:D2` | rect | 单元格 / 矩形 |

- **单列字母 `A` 等价 `A:A`，必须宽容读**。这是存量写法，spec 当年没登记；
  读不了就等于把老表打不开。
- 列字母必须**大写**（`a1` 无法解析）。行号从 **1** 开始。
- 硬上限：列 ≤ 16384（XFD）、行 ≤ 1048576。**超限是非法，不是裁剪**——`A:ZZZZ`、
  `2:1000000000` 这种根本写不出合法表格文件。
- 三种选择器错误**不能混报**（混报会把修的人引错方向），都归 `style/selector-kind`（error）：
  - 行号 < 1（`A0`、`A1:A0`、`0:2`）或形状认不出 → "无法解析的选择器"；
  - 两端倒序（`C:A`、`4:2`、`D2:A1`）→ "区间颠倒"。**两个轴都要判**：
    `D2:A2` 只倒了列，一样是颠倒；
  - 超 Excel 行列上限 → "超出 Excel 行列上限"。

## 3. 属性

**单元格属性（三种选择器都能用）**

| 属性 | 值 | 取消值 |
| --- | --- | --- |
| `bold` `italic` `underline` `strike` `wrap` | 裸写 | `false` |
| `size` | 6–72 的整数（**磅**，Excel 原生单位） | `auto` |
| `color` `bg` | `#RRGGBB` | `none` |
| `align` | `left` / `center` / `right` | `auto` |
| `valign` | `top` / `middle` / `bottom` | `auto` |

**行列属性**

| 属性 | 值 | 取消值 | 限制 |
| --- | --- | --- | --- |
| `width` | 正整数（**像素**） | `auto` | 只能用在**列**选择器 |
| `height` | 正整数（**像素**） | `auto` | 只能用在**行**选择器 |
| `hidden` | 裸写 | `false` | 只能用在**行 / 列**选择器 |

单位不要搞混：`size` 是**磅**（Excel 原生），`width` / `height` 是**像素**（与编辑器 1:1）。

## 4. decl 的写法

- 按 `;` 切，每段去首尾空白，空的跳过（所以尾随 `;` 合法）。
- 每段是 `key` 或 `key: value`；key 为空、或有冒号但值为空（`bold:`）→ `style/invalid-decl`。
- 布尔键：裸写 = 设上；`false` = 取消；**其他任何值都是错**（`bold: true` 非法）。
- `color` / `bg`：必须带值；`#RRGGBB` 大小写都收，**规范成大写**；`none` = 取消。
- `size` / `width` / `height` / `align` / `valign`：必须带值，`auto` = 取消，其余按第 3 节校验。
- 未知键 → `style/invalid-decl`。未知属性**不给**"宽容忽略"的待遇：打错的属性静默丢掉，
  比报错可怕得多。

## 5. 取消语义（最重要的一条）

模型必须分清三态：

| 状态 | 含义 | 写法 |
| --- | --- | --- |
| `undefined` | 这条规则**没提**这个属性 | 没有这条 decl |
| `null` | **显式取消** | `bold: false` / `size: auto` / `bg: none` |
| 具体值 | 设上 | `size: 12` |

为什么非要有 `null`：编辑器里把一处加粗去掉，**必须能在文本里表达"这里不要加粗"**。
没有取消值，只能删掉那条 decl，而删掉之后下层或更早的规则又会把它加回来——用户会觉得
"这个加粗去不掉"。三态混用（比如用 `null` 表示"没提"）会直接导致取消不了样式。

配套的三条规矩：

- **取消值只能出现在带冒号的写法里**：`bold: false` 合法，裸写 `bold` 恒为"设上"。
- 应用时以**属性**为单位、后写覆盖先写，**不是以规则为单位**。所以
  `A1 { bold }` 后跟 `A1 { bold: false }` 是合法的覆盖用法。
- **序列化不做等价改写**：不合并规则、不删除"设置后又取消"的冗余、不重排选择器、不排序属性。
  文本是真相源；压缩是单独的显式动作（v0.1 不实现），不能发生在保存路径上。
- `sd check` 也不对"设置后又取消"告警。

## 6. 校验（检查层，不在解析器里）

解析器只管"这行文本写对了没有"；下面这些是"写对了但不合理"，由检查层按固定顺序判，
**命中就换下一条 decl**。选择器本身的语法错误不在这里：它们在第 2 节就定了性，属于解析层
（`style/selector-kind`，带规则所在行号），检查层不重复报。

1. `width` 用在非列选择器 → `style/attr-not-allowed`（error）
2. `height` 用在非行选择器 → `style/attr-not-allowed`（error）
3. `hidden` 用在矩形 / 单元格 → `style/attr-not-allowed`（error）
4. `width` 小于 **12px** → `style/width-min`（error）
5. 空表（0 行或 0 列）→ `style/empty-sheet`（warn）
6. 选择器超出当前数据范围 → `style/selector-out-of-range`（warn，已裁剪）

两条细节：

- 第 5 条必须排在前四条之后：`A1 { width }` 写在空表上，选择器本身依然是错的。
- **判类别看的是解析结果，不是文本匹配**：`width: auto`、`hidden: false` 也算"用了该属性"，
  一样要判类别。

12px 为什么是下限：它是**策略下限**，不是换算下限。小于 6px 换算后塔成 0，规则会静默消失；
6–11px 也没有实际意义。这个常量只能有一处定义，check 与将来的导出共用。

## 7. 诊断码

- error：`style/invalid-css`（文件结构）、`style/invalid-decl`（属性与取值写法）、
  `style/selector-kind`（选择器形状 / 颠倒 / 超上限）、`style/attr-not-allowed`、`style/width-min`
- warn：`style/empty-sheet`、`style/selector-out-of-range`
- `style/invalid-value` 预留给**写出侧自检**（`declToString` 吐出了不合法值），解析路径不产生它。

## 8. 不做什么

- 不把样式应用到单元格（那是 grid / xlsx 的事）。
- 不做导出。
- 不发明属性：没有 `border` / `font` / `numfmt` / `tab_color` / 边框颜色。要加走 RFC。
- 不为了"好看"合并规则、合并选择器、重排属性。
