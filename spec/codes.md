# 诊断码

`sd check --json` 靠这张表做对外契约。新实现要**逐字复用**：不重命名、不合并、不新增同义词。
表中还没有实现的码先占位，等对应模块落地。

级别决定退出码：error → 退出码 1；warn → 退出码 0。

## error（退出码 1）

```
workbook/not-a-directory     workbook/missing-index      workbook/invalid-index
workbook/legacy-sd-file      workbook/v1-layout          sheet/missing-data
sheet/invalid-meta           tsv/invalid                 style/invalid-css
formula/bad-row              formula/bad-coord           formula/duplicate-coord
formula/missing-equals
```

## warn（退出码 0）

```
file/bom                     workbook/future-version     workbook/unknown-key
workbook/no-sheets           sheet/future-version        sheet/unknown-key
tsv/literal-edge-space       tsv/escaped-quote           style/empty-sheet
style/selector-kind          style/selector-out-of-range style/attr-not-allowed
style/invalid-decl           style/invalid-value         style/width-min
formula/empty-file           formula/out-of-range        formula/not-verified
layout/not-canonical
```

## 应用层（不属于格式校验，桌面端使用）

```
save/conflict  save/dir-taken  save/illegal-sheet-dir  save/illegal-sheet-name
save/notice  save/path-outside  save/trash-failed  ipc/session-missing
```

## 已实现的码

| code | 级别 | 产生位置 | 说明 |
| --- | --- | --- | --- |
| `file/bom` | warn | `parseTsv` | 文件开头有 BOM，已剥离；写出不带 BOM |
| `tsv/unknown-escape` | error | `parseTsv` | 未知转义序列（如 `\q`） |
| `tsv/lone-escape` | error | `parseTsv` | 单元格末尾的孤立反斜杠 |
| `sheet/invalid-meta` | error | `loadMeta` | TOML 不合法，或 `version` / `name` / `order` / `freeze_*` 类型、取值非法 |
| `sheet/unknown-key` | warn | `loadMeta` | 未知字段，逐键一条；保存时原样写回 |
| `sheet/future-version` | warn | `loadMeta` | `version` 高于本版 |
| `workbook/invalid-index` | error | `loadIndex` | index.sd 读不出来、`version` 不是整数、出现 `file` 字段 |
| `workbook/v1-layout` | error | `loadIndex` | index.sd 里出现 `sheets`（v1 的 `.sd` 形状） |
| `workbook/unknown-key` | warn | `loadIndex` | index.sd 的未知顶层字段，逐键一条；保存时原样写回 |
| `workbook/future-version` | warn | `loadIndex` | index.sd 的 `version` 高于本版 |
| `workbook/missing-index` | error | `openWorkbook` | 目录里没有 index.sd，也不是旧版布局 |
| `workbook/legacy-sd-file` | error | `openWorkbook` | 有旧版 `X.sd` 而没有 index.sd |
| `workbook/no-sheets` | warn | `openWorkbook` | 一个 sheet 都没有 |

待确认：`data.tsv` 的非法转义目前用 `tsv/unknown-escape` / `tsv/lone-escape` 两个更细的码，
而本表 error 组里只有 `tsv/invalid`。两者的归并关系需要定，定完再改实现或补表。

## 尚未实现的码

`workbook/not-a-directory`、`sheet/missing-data`、`tsv/invalid`、`style/*`、`formula/*`
都还没有产生点；`layout/not-canonical` 属于 `sd check` 的规范化提示（字节不是规范形态但语义没问题，
修法是 `sd fmt`），等 check 层落地。

序列化失败不设诊断码：那是调用方构造错了值，直接抛开发错误。
