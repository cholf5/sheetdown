# 诊断码

`sd check --json` 靠这张表做对外契约。新实现要**逐字复用**：不重命名、不合并、不新增同义词。
表中还没有实现的码先占位，等对应模块落地。

级别决定退出码：error → 退出码 1；warn → 退出码 0。

## error（退出码 1）

```
workbook/not-a-directory     workbook/missing-index      workbook/invalid-index
workbook/legacy-sd-file      sheet/missing-data          sheet/invalid-meta
tsv/invalid                  style/invalid-css           formula/bad-row
formula/bad-coord            formula/duplicate-coord     formula/missing-equals
```

## warn（退出码 0）

```
file/bom                     workbook/future-version     workbook/no-sheets
sheet/future-version         sheet/unknown-key           tsv/literal-edge-space
tsv/escaped-quote            style/empty-sheet           style/selector-kind
style/selector-out-of-range  style/attr-not-allowed      style/invalid-decl
style/invalid-value          style/width-min             formula/empty-file
formula/out-of-range         formula/not-verified
```

## 应用层（不属于格式校验，桌面端使用）

```
layout/not-canonical  save/conflict  save/dir-taken  save/illegal-sheet-dir
save/illegal-sheet-name  save/notice  save/path-outside  save/trash-failed
ipc/session-missing
```

## 已实现的码

| code | 级别 | 由谁产生 | 说明 |
| --- | --- | --- | --- |
| `file/bom` | warn | `@sheetdown/codec` 的 `parseTsv` | 文件开头有 BOM，已剥离；写出不带 BOM |
| `tsv/unknown-escape` | error | `parseTsv` | 未知转义序列（如 `\q`） |
| `tsv/lone-escape` | error | `parseTsv` | 单元格末尾的孤立反斜杠 |
| `sheet/invalid-meta` | error | `loadMeta` | TOML 不合法，或 `version` / `name` / `order` / `freeze_*` 类型、取值非法 |
| `sheet/unknown-key` | warn | `loadMeta` | 未知字段，逐键一条；保存时原样写回 |
| `sheet/future-version` | warn | `loadMeta` | `version` 高于本版 |

`index.sd` 与 workbook 层的码（`workbook/*`、`sheet/missing-data` 等）尚未实现。

序列化失败不设诊断码：那是调用方构造错了值，直接抛开发错误。
