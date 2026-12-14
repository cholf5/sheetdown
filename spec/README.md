# spec — Sheetdown 格式规范

这里是**公开格式规范**的落点：格式 v2 的语义以此处文字为准，代码实现必须服从它。

格式 v2 已冻结：本目录只描述**已经存在**的语义，不引入新特性。任何语义变化都要先走 RFC
（流程见 [CONTRIBUTING.md](../CONTRIBUTING.md) 与 [docs/decisions.md](../docs/decisions.md)），
再改规范与实现。

## 章节

| 编号 | 章节 | 状态 |
| --- | --- | --- |
| 00 | 设计原则 | 待补 |
| 01 | 项目布局 | 已写：[01-project-layout.md](01-project-layout.md) |
| 02 | 数据文件 `data.tsv` | 已写：[02-data-tsv.md](02-data-tsv.md) |
| 03 | 样式 `style.css` | 已写：[03-style.md](03-style.md) |
| 04 | 导入导出 | 导入已写：[04-import-export.md](04-import-export.md)（导出待补） |
| 05 | 公式 `formula.tsv` | 已写：[05-formula.md](05-formula.md) |

章节号是稳定编号，不重排；先写的章节不会为后写的让位。未写的章节只占编号，不占内容。

## 附页

- [conformance.md](conformance.md)：黄金用例的格式、比较规则与最小 CLI 契约（语言无关，第二实现的验收方式）。
- [codes.md](codes.md)：诊断码全表。这是对外契约（`sd check --json` 逐字兼容），
  不占章节号，只新增码，不改名、不合并、不造同义词。

`sd check --json` 的**字段形状**同样是契约：顶层 `version` / `issues` / `summary`，issue 固定
`level` / `code` / `file` / `message`，`sheet` / `row` / `col` 有才出现；`file` 是 workbook 相对路径，
JSON 里不得出现绝对路径。字段变化要 +`version`。输出以一个换行结尾（`JSON.stringify` 的结果 + `\n`），
便于终端与 shell 管道，也让快照能按字节断言。

## 写法约定

- 用"必须 / 应当 / 可以"区分强制程度。
- 每条规则尽量给出**最小示例**（目录片段或几行文本），不引用真实业务数据。
- 边界行为要写清"丢弃并报告"还是"报错拒绝"，不留"视实现而定"。
- 应用行为（桌面端约定）要标明"不是格式语义"，别混进格式校验。
- 诊断码属于契约：只新增，不改名、不复用。
