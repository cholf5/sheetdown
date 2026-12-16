# 把 xlsx 更新进已有 workbook

> 状态：已实现（2026-12-16）。读者：作者与实现者。代码落点：
> `packages/workbook/src/update.ts`（差异 + 写盘）、`apps/desktop/src/main/import-update.ts`
> （预览 / 指纹 / 备份）、`apps/ui/src/App.tsx`（预览弹框）。

## 1. 目标与范围

真实流程：Excel 那边还在被人维护，改完之后要**合回已有的 workbook**。原来导入只有两种结局：
写一个新目录，或者因为目标已存在而拒绝。这一轮补上第三条路：

```
选 xlsx → 目标已有 index.sd → 只读差异预览 → 确认 → 备份 → 写入
```

明确不做：

- 按 sheet 勾选要导入哪些（v1 全量更新：xlsx 里有就更新，没有就进 `.trash/`）；
- 单元格级手工合并（xlsx 的数据就是新数据，不做三方合并）；
- 样式 / 列宽 / 合并单元格的导入（沿用 spec/04 的丢弃口径，预览里给数字）。

## 2. 差异模型

纯函数 `planWorkbookUpdate(opened, imported, entries)`，输入是 `openWorkbook` 读出的目标
与 `importXlsx` 读出的 sheet，输出 `WorkbookUpdateDiff`（`packages/model/src/update.ts`）。
**预览和确认走同一个函数**，避免"看到的"和"写下去的"不是同一份判断。

一张表的状态：

| 状态 | 含义 |
| --- | --- |
| `added` | 目标没有、xlsx 有 → 建目录 |
| `removed` | 目标有、xlsx 没有 → 整目录移进 `.trash/` |
| `updated` | 两边都有，且行数 / 列数 / 格子 / 公式 / 冻结有变化 |
| `unchanged` | 两边都有，上面几项都没变 |

每张表给这些数字（都按"目标现状 vs xlsx"算）：

- `targetRows/targetCols`、`sourceRows/sourceCols`；
- `cellsChanged`：按 `max(行)×max(列)` 逐格比较，**值或类型**不同就计 1；行 / 列变多或变少
  会自然体现在多出来 / 少掉的格子上；
- `formulasAdded/Changed/Removed`：按坐标比 `formula.tsv`；同坐标不同原文算 `changed`；
- `styleRulesKept`：目标 `style.css` 的规则数（xlsx 不带样式，只能"保留"，见 §3）；
- `displayNameKept`、`orderKept`、`unknownKeysKept`；
- `freezeSource`（`xlsx` / `target` / `none`）与 `freezeChanged`。

整份汇总再加：新增 / 删除 / 更新 / 无变化张数、总改格数、公式三项合计、样式规则合计、
显示名 / 顺序 / 未知键 / 冻结保留数、`index.sd` 未知键数、`staleSheets` 名单。

## 3. 保留 / 覆盖清单

| 资产 | 以谁为准 | 说明 |
| --- | --- | --- |
| `data.tsv` | **xlsx** | 全量替换；内容完全相同时不重写（逐字节保持） |
| `formula.tsv` | **xlsx** | 全量替换；xlsx 里没有公式就删掉目标旧的 |
| sheet 目录集合 | **xlsx** | 新表建目录；目标多出来的整目录进 `.trash/` |
| `meta.toml` 的 `name` / `order` / 未知键 | **目标** | 不重写没有变化的 meta（保留注释与字面量写法） |
| `meta.toml` 的 `freeze_rows` / `freeze_cols` | xlsx 显式带了才覆盖，否则目标 | "显式"= xlsx 有 `frozen` 视图且 `xSplit/ySplit` 至少一个 > 0 |
| `index.sd` | **目标** | 整个文件不重写，未知键与 v3 标记原字节保留 |
| `style.css` | **目标** | xlsx 不带样式；保留不动。行/列变少导致选择器越界时由 `check` 报诊断，不静默删样式 |
| `schema.toml` / 其他未知文件 / 已有 `.trash/` | **目标** | 整个目录先复制，更新只动受管文件 |

几个刻意的取舍：

- **样式保留而不是清除**：xlsx 导入本来就不带样式（spec/04 的口径），如果更新时把目标样式删掉，
  等于"一次数据更新顺手毁掉用户几个月调好的格式"。预览报"样式规则保留 N 条"，不报"新增"。
- **旧 `formula.tsv` 删除而不是进 `.trash/`**：它跟着数据走，留着只会在新数据旁边显示旧公式。
  备份里有原件，恢复路径明确。
- **meta 只在冻结需要覆盖时才重写**：`saveMeta` 会规范化 TOML 文本（注释不保留），
  没必要时不碰它，避免"更新数据顺手洗了 meta"。
- **目标 meta / index 读不出来就拒绝**：未知键无法安全保留，先让人修好，不带着已知风险写。

## 4. 预览、指纹、脏标签

预览（`previewImportUpdate`）：

1. 读 xlsx 字节，算 SHA-256（`fingerprint`）；
2. 用**同一份字节**解析 xlsx（不二次读盘）；
3. `openWorkbook` 读目标（只读）、`listDir` 读根目录；
4. `planWorkbookUpdate`；目标 index/meta 非法或 sheet 目录名撞车 → 在预览阶段就报错；
5. 不写盘、不改会话。

确认（`confirmImportUpdate`）：

1. 重新读 xlsx、重算 SHA-256；与预览时的指纹不一致 → `source-changed`，**连备份都不做**；
2. 解析同一份字节；
3. 选一个不存在的同级备份路径 `<dir>.bak-<YYYYMMDDTHHmmssZ>`，撞车加 `-2` / `-3`；
4. `applyWorkbookUpdate`。

脏标签（主进程 `runImportUpdate`）：目标目录有打开标签且 `dirty` 非空时，写盘**之前**弹三选一：

- **保存并继续**：走现有 `saveSession`；保存失败 / 冲突 → 中止，磁盘零变化；
- **丢弃并继续**：直接继续（只有在写盘成功后才会真正丢掉内存改动）；
- **取消**：直接返回，磁盘零变化。

写成功后：目标标签开着就重新 `loadSession` 替换会话（撤销历史清空）；没开就照常开新标签。

## 5. 备份与"全成功或全不动"

`applyWorkbookUpdate` 的顺序：

1. 规划（与预览同一个函数）。目标读不出来 / 会撞车 → 一个字节不写；
2. `copyDir` 把整个目标复制到同级临时目录 `<dir>.sheetdown-update-*`；
3. 所有改动只发生在副本上：
   - 陈旧 sheet 在副本里 `rename` 进副本的 `.trash/<名>-<时间戳>`；
   - 写 `data.tsv` / `formula.tsv` /（仅在覆盖冻结时）`meta.toml`；
   - xlsx 无公式时删副本里的 `formula.tsv`；
4. `rename(<dir> → <备份>)`：备份就是旧目录本身，天然完整；失败 → 删副本，目标不变；
5. `rename(<副本> → <dir>)`：换入；失败 → 把备份 `rename` 回目标，删副本。

写入失败（复制、写文件、删文件）都发生在第 4 步之前，所以**目标要么全旧、要么全新**。
唯一不可自动恢复的窗口是第 4、5 步之间进程被杀：目标目录会短暂缺席，旧内容在
`<dir>.bak-*`，新内容在 `<dir>.sheetdown-update-*`；把备份改回原名即可（错误信息里带这两个路径）。
两步 rename 之间的窗口是微秒级，这是"不引入日志 / 事务文件"前提下的最优解。

`index.sd` 不参与写入：副本里那份原字节直接换入，所以未知键、字节格式都不动。

## 6. IPC 与界面

- `importConfirm` 发现目标有 `index.sd` → 返回 `{ status: 'update-preview', preview }`，不写盘；
- 新增 `importUpdateConfirm({ sourceFile, targetDir, fingerprint })`；
- 结果：`ok`（带 `backupDir` 与 `diff`）/ `canceled`（脏标签取消）/ `error`（含
  `source-changed`、`backup-failed`、`swap-failed`、`target-invalid-index`、`target-invalid-meta`、
  `target-dir-taken`）。

预览弹框一张表一行：新增 / 删除 / 行数变化 / 改格数 / 公式增删改 / 样式保留数；
下面再给汇总、meta 与 index 的保留数、冻结被覆盖数、陈旧表名单、xlsx 丢弃特性数，
以及"写入前会备份；预览后 xlsx 变了就不写"的说明。

## 7. 已知限制

- 预览之后目标目录如果被外部改过（不是 xlsx），确认时会按**当时**的目标重新规划并保留；
  预览数字可能略旧，但写入本身不会丢未知键 / 样式。
- 只在 Windows 上验证；e2e 直读磁盘。
- 不做按 sheet 选择；不做三方合并；样式 / 列宽 / 合并单元格仍按 spec/04 丢弃（预览给数字）。
