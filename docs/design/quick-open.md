# 工作区导航第二半：`Ctrl/Cmd+P` 快速打开

> 状态：已实现（2026-12-16）。决策记录见 ADR-021。
> 第一半（侧栏目录树 + 从树打开）见 [`workspace.md`](workspace.md)。

## 1. 目标

工作区里可能有一百个 workbook，靠手展目录一层层找太慢。这一轮加一个**只读**的快速打开：

- `Ctrl/Cmd+P` 打开居中的命令面板式浮层；
- 输一段路径片段（子序列模糊匹配），↑↓ 选择、Enter 打开；
- 打开走与目录树点击**完全相同**的 `openWorkspaceWorkbook`（按绝对路径去重、记最近列表）。

不做的：跨工作簿搜内容、在浮层里新建 / 重命名 / 删除、把索引写进工作区、持久化搜索历史。

## 2. 匹配口径

匹配对象是当前工作区里所有 workbook 的**相对路径**（`/` 分隔）：

- **工作区根目录本身是 workbook** 时，索引只有它这一条：`relative` 与 `name` 都用根目录基名
  （例如 `showcase`），不在列表里显示空白；输入基名即可命中，打开走根目录绝对路径的
  `openWorkspaceWorkbook`。内容搜索沿用同一口径（见 [`workspace-search.md`](workspace-search.md)）。

- **子序列**：`itm` 能中 `items`，`bp` 能中 `battle/params`；
- **大小写不敏感**（扫描时逐字符折叠，高亮下标仍指向原文）；
- 排序三级：
  1. **基名命中优先**：查询能子序列落在最后一段（`nested/beta` 的 `beta`）排在只能命中路径中段的
     （`items/archive`）前面；
  2. 同分时**短路径优先**；
  3. 再同分按**字母序**（先比小写，再比原文；与系统语言无关，结果稳定）。

排序与高亮都是 `apps/desktop/src/shared/quick-open.ts` 的纯函数：一次线性扫描，没有正则、没有回溯，
几 MB 级路径集按键输入也不会卡。浮层最多列 **50** 条，页脚始终写「共 N 个」，超过时补「显示前 50 个」。

## 3. 索引怎么建

`apps/desktop/src/main/workspace-index.ts`：

- 先判断**工作区根本身**有没有 `index.sd`：有就只收录根本身这一条（workbook 是叶子，不遍历它的
  sheet 子目录）；没有才按原规则逐层遍历；
- 逐层用 `listWorkspaceChildren`（与目录树**同一份**跳过规则：`.git` / `node_modules` / 点开头 /
  文件），workbook 是叶子，不再往里走；
- **不在按 `Ctrl+P` 那一刻扫盘**：换工作区 / 启动恢复时在后台建，浮层先显示「正在索引…」，
  建完缓存；建好之后 `getWorkspaceIndex` 直接返回内存里的条目；
- 上限两个：条目数 **5000**（超过就截断并 `truncated = true`，界面写清「索引已达上限 5000 个」），
  访问目录数 **20000**（防"十万个空目录"把索引拖死）；
- 读不了的子目录跳过，不让整份索引失败；根目录读不了时状态是 `error`，浮层给一句人话。

## 4. 失效与刷新

三种入口都让索引**失效重建**（防抖 250ms，重建期间旧条目仍然可用）：

- 换工作区（`workspace.open` → 广播工作区状态 → `setRoot` 新根）；
- `fs.watch` 事件（工作区服务广播状态时顺手 `setRoot` 同根 = 失效）；
- 刷新按钮（`refreshWorkspace`：重读根目录、广播状态，索引跟着重建）。

推送只发**轻量摘要**（`path / status / truncated / limit`），条目本体由浮层按需 `getWorkspaceIndex` 拉；
这样 `fs.watch` 频繁变化时不会反复推几千条路径给所有窗口。

## 5. 交互

- 浮层居中偏上（`padding-top: 12vh`），`role="dialog"`，打开即聚焦输入框；
- ↑↓ 移动选中项（到边不环绕），Enter 打开，Esc 关闭并把焦点还给网格（没有网格时什么都不做）；
- 点结果行同样打开；鼠标移入同步选中项；
- 打开失败（目录刚被删 / 改名）时：面板内显示主进程给的那句人话，并顺手刷新工作区与索引；
- **没有工作区**时按快捷键不弹面板，只在状态栏说「先打开工作区」。

## 6. 只读与 i18n

- 索引与浮层只 `readdir` / `stat` / 内存匹配：不写工作区、不碰 git、不改格式、不动 dirty；
- 所有文案两套（`quickOpen.*`）；
- testid：`quick-open` / `quick-open-input` / `quick-open-list` / `quick-open-item-<i>` /
  `quick-open-count` / `quick-open-indexing` / `quick-open-truncated` / `quick-open-none` /
  `quick-open-empty` / `quick-open-error`。结果项另带 `data-quick-open-path`（绝对路径）。

## 7. 验收

- 单测：`apps/ui/test/quick-open.test.ts`（子序列命中 / 不命中、基名优先、同分排序、大小写、高亮下标、
  上限与总数）、`apps/desktop/test/workspace-index.test.ts`（收录 / 跳过 / 截断 / 服务状态流转）。
- e2e（`apps/desktop/e2e/quick-open.test.mjs`）：
  1. `Ctrl+P` → 输片段 → 目标 workbook 在结果里 → Enter 开标签且内容对；
  2. 已打开的 workbook 再从浮层打开 → 不重复开标签；
  3. `Esc` → 面板关、不改 dirty、焦点回网格还能接着打字；
  4. 没有工作区 → 人话提示，不弹面板、不崩；
  5. 工作区根本身是 workbook → 搜根目录基名命中、列表不空白、Enter 打开根 workbook 标签（ADR-028）。
- 本机只验 Windows；e2e 只跑相关文件。
