# Sheetdown 架构设计（开源版）

> 状态：草案 v0.1 · 2026-12-14
> 范围：开源版桌面应用、CLI、公共库与 conformance 套件。内部版保持现状；格式保持 v2 兼容。

## 0. 一句话

Sheetdown 是"Excel 的 Markdown"：workbook 是目录，sheet 是子目录；数据用 TSV，样式用受限 CSS，元信息用 TOML。桌面编辑器给策划，CLI 和 Agent bridge 给 AI / CI。

## 1. 背景与目标

- 内部版由作者独立完成，已在实际项目中大量使用，格式与交互经过验证。
- 内部版不再维护；开源版是后继产品，不是内部代码的简单开源。
- 目标用户：
  - **策划**：桌面编辑器，像 Excel 一样编辑，保存即纯文本。
  - **Agent / CI**：`sd` CLI、`sd check --json`、MCP，结构化读写与校验。
  - **贡献者**：清晰的 spec、conformance 套件、可替换的壳与网格。
- 成功标准：设计师愿意日常使用；Agent 能安全改表；贡献者一个下午能跑起来；格式长期稳定。
- 命名：沿用 **Sheetdown**。它与内部版同名是有意的——开源版是同一产品的后继；需要区分时用仓库 / 组织名，而不是改产品名。

## 2. 设计原则

1. **文本是真相源**：`data.tsv` 的值是最终形态；`style.css` / `meta.toml` / `formula.tsv` 是受管旁路。
2. **格式 v2 冻结**：v0.1 不改语义；扩展走 RFC。
3. **唯一格式实现**：UI 不解析、不序列化受管文件；所有读写经过 Document。
4. **Functional core, imperative shell**：纯逻辑与 I/O 分离，端口注入。
5. **可验证优先**：conformance、property tests、e2e；AI 生成的代码必须被契约约束。
6. **子集纪律**：超出子集明确丢弃并报告，不静默。
7. **最小惊讶**：保存只改该改的字节；外部改动可见、可审阅。
8. **开源优先**：跨平台、i18n、无自建更新服务。

## 3. 技术选型

| 项 | 选择 | 理由 |
| --- | --- | --- |
| 运行时 | Electron | Univer 是 JS；Excel 剪贴板、中文 IME、拖拽、Canvas、Playwright 都在 Chromium 验证过 |
| UI | React + Univer | 开源表格引擎的唯一可行选择；保留现有 bridge 的领域知识 |
| 语言 | TypeScript（全栈） | 与 UI 共享类型；贡献者池最大；AI 最熟；格式层不是性能瓶颈 |
| 构建 | electron-vite + Vite | 主 / 渲染统一构建 |
| 测试 | Vitest + Playwright + fast-check | 单测、e2e、属性测试 |
| 分发 | electron-builder + GitHub Releases + electron-updater | 无自建更新服务 |
| 许可证 | Apache-2.0 | 专利授权；企业友好 |

**为什么不选**：

- **Tauri**：Windows 是 WebView2，可行；macOS / Linux 的 WebKit 对 Univer 的 Canvas / IME / 剪贴板未验证，e2e 工具链更弱。壳做成可替换边界，v1 后再评估。
- **NeoAstra**：太年轻（2026-07 创建，1.x，约 13K 下载）；updater / installer 仍是 experimental；开源项目不适合把壳押在它上面。
- **原生 C# / Avalonia**：没有等价的**开源**表格控件；自研网格是另一个长期项目；商业控件与开源分发冲突。
- **Rust 核心**：格式层是文本解析与 I/O，不是性能瓶颈；多语言边界增加构建、调试、贡献成本。第二语言只放在"格式的第二个实现"（如 Unity 管线库），不放在桌面核心。

## 4. 包结构与依赖方向

```
packages/
  model/         纯类型 + 不变量
  codec/         tsv / style / meta / formula
  workbook/      Document 引擎
  xlsx/          导入导出 + 丢弃报告
  check/         诊断（稳定 code）
  cli/           sd
  conformance/   黄金用例 + runner
apps/
  desktop/       壳：窗口 / 菜单 / 端口实现 / 更新
  ui/            React + Univer 投影 + 命令注册表
  mcp/           Agent bridge（v0.2）
```

规范文档在仓库顶层 `spec/`，语义冻结、变更走 RFC。

依赖方向：

```
cli / desktop ──> workbook ──> codec / xlsx / check ──> model
ui ──> contracts（类型 + RPC 接口），不依赖 Node / Electron
```

禁止：codec 依赖 fs；workbook 依赖 Electron；ui 依赖 codec 的解析细节。

落地口径（v0.1 编辑回路 + 只读样式）：**解析样式的活儿在主进程**。`style.css` 由主进程用 codec 的
`parseSelector` / `parseDecl` 叠成每个格子 / 每行 / 每列的最终属性（保留取消值三态），与快照一起
交给渲染层；渲染层只吃结果、`Cell` 的类型判别式与 `Grid` 数字，一个解析器都不认识。
`desktop → codec` 是合法边（与 `cli → codec` 同一条），不要因为"ui 不 import codec"就把主进程
这一处也当成越界去改。

同一个理由定下了编辑的方向：渲染层把一次用户动作折成一笔 `Transaction`（纯值），交给主进程的
`Document.apply`；保存只有主进程一条路径。渲染层因此没有第二套序列化，也没有"能不能写盘"的判断。
数字与文本的判据也只有一处——`@sheetdown/model` 的 `isNumberLiteral`（spec 02 的数字模式），
两侧共用，不各写一条正则。

## 5. 核心契约

### 5.1 格式层

- 纯函数、无 I/O；可跑在 Node、浏览器、Worker。
- 入口：`parseTsv` / `serializeTsv`、`parseStyleCss` / `serializeStyleCss`、`loadMeta` / `saveMeta`、`parseFormulaTsv` / `serializeFormulaTsv`。
- 规范形态由 `canonical.ts` 单一实现；`sd fmt` 显式调用。
- 公共 API 语义化版本；`check --json` 是稳定契约（见 `docs/check-codes.md`）。

### 5.2 Document 引擎

- `Document`：快照（sheets / styles / meta / formulas）+ `revision` + `dirty`。
- `Transaction`：单元格、样式、meta、sheet 操作；`apply` / `revert` / `validate`。
- `SavePlan`：变化的文件 + 每个文件的内容或行级 patch + 诊断；`commit` 原子写。
- 外部改动：`DiskSnapshot` → `reconcile` → `Conflict`；3-way merge（base / ours / theirs）。
- 状态机：

```
Loading → Ready(clean | dirty) → Saving → Conflict → Error
```

- 不变量：
  - UI 不能写文件，只能提交事务。
  - 序列化只发生在 Document。
  - 保存前必过 `check`；error 阻断，warn 可见。
  - 未保存内容不因重载 / 外部改动静默丢失。

### 5.3 端口

- `Storage`：读、写、原子替换、目录遍历、路径守卫。
- `Watcher`：add / change / unlink、去抖、基线、自写抑制。
- `Dialogs`、`Updater`、`Clipboard`、`Shell`。
- 测试实现：内存 Storage、手动 Watcher。

### 5.4 网格投影

- `GridProjection`：`toGrid(document)` / `fromGrid(grid, selection)`。
- Univer adapter 只做模型映射，不 import codec。
- 对拍：随机文档 → `toGrid` → `fromGrid` → 与原文档逐格一致。
- 已知近似（样式取消、层间优先级）继续文档化，并用测试固定。

### 5.5 命令

- `CommandRegistry`：id / title / shortcut / enabled / run。
- 菜单、快捷键、右键、工具栏共用一份实现。
- e2e 通过稳定 command id 调用，不依赖 DOM 细节。

### 5.6 诊断

- `CheckIssue`：level / code / file / row / col / sheet / message；code 稳定。
- `sd check --json` 契约版本；桌面保存路径复用同一结构。
- 新增（实现层）：`formula/ref-out-of-range`、`formula/ref-missing-sheet`、`sheet/header-duplicate` 等；具体码表随实现定。
- **两条路径、一份实现**：`@sheetdown/check` 的 `checkSnapshotData` 是磁盘（`openWorkbook`）与
  桌面"未保存内容"诊断共用的唯一组装点；`SnapshotCheckCache` 只在其上做按表增量重算与 300ms 防抖。
  加 / 改诊断规则只动 check 的纯函数，不要在两条路径各写一份。
- 只由数据快照判定的码列在 `SNAPSHOT_CHECK_CODES`（表头三码、schema 七码、公式引用四码）；
  `formula/not-verified`、`layout/*` 与各文件的解析诊断（`tsv/*`、`style/*`、`formula/bad-*` …）
  描述的是**文件形态**，只属于磁盘路径。脏的时候面板 = 内存诊断 + 这些文件级码，同名问题只出现一次。
- 干净（`dirty` 为空）时面板就是磁盘诊断；有未保存改动时才切到内存诊断
  （快照的 `checkSource` 标 `memory`，UI 标"基于未保存内容"），保存成功 / 撤销回干净后自动切回。

### 5.7 Schema 适配（应用层）

- 可选外部 schema：列类型、必填、枚举、范围；**不进入 workbook 格式**。
- `SchemaAdapter` 接口；默认无 schema；可接 Luban 或自定义 JSON / TOML。
- 校验结果进 check 面板 / CLI，不改变文件语义。
- 表头一致性检查（重复 / 空列、行宽、粘贴表头不匹配）属于实现，不依赖 schema。
- `schema.toml` 在打开与"盘变了"（保存 / 重载）时读一次、存在会话里（不随快照、不在每次改格时读盘）；
  编辑期间改 schema 会在下一次保存（或重载）后生效。

### 5.8 Agent bridge（v0.2）

- MCP 工具：list / read / apply-transaction / check / fmt。
- 只接受结构化事务，不接受任意文件写入。
- 能力 / 权限模型；可选审计日志。
- 编辑器把外部事务变成可审阅 diff。

## 6. 关键流程

### 6.1 打开

目录扫描 → `index.sd` 标记 → 加载 sheet 快照 → `check` → 投影到网格。v1 布局直接报错并给迁移提示（开源版不实现迁移器）。

### 6.2 编辑

UI 命令 → `Transaction` → Document `apply` → 网格投影增量更新 → dirty。UI 不直接改序列化文本。

### 6.3 保存

`buildSavePlan` → 暂存 + `check` → 只提交变化文件（行级 patch，保留未触碰字节）→ 清 dirty → 更新基线。失败不半写。

### 6.4 外部改动

Watcher 事件 → 读磁盘快照 → `reconcile` → 若与 dirty 冲突进入 `Conflict` → UI 显示差异 → 用户选择重载 / 合并 / 覆盖。自写事件抑制。

### 6.5 导入 / 导出

xlsx → `ImportResult` + 丢弃报告 → Document：共享公式从属格按主格偏移展开（`rewriteFormulaForFill`），认不出的写法与数组公式丢弃并在丢弃报告点名；Document → xlsx（公式写 `{ formula, result }`）。导入覆盖走备份，不静默。

### 6.6 草稿

崩溃草稿是恢复手段，不是第二真相；保存成功即删；超限只存摘要。

## 7. 保存与冲突（重点）

- 三层：UI transaction → Document SavePlan → Storage commit。
- 只重建变化的 sheet；未变文件不写。
- 行级 patch：在原文上应用变化，保留未触碰字节；`sd fmt` 仍是显式规范化。
- 冲突：revision + base / ours / theirs；逐文件 / 逐 hunk；UI 三选（重载 / 合并 / 覆盖）。
- 公式重算：Document 接收重算事务；保存前提示"公式值变化"，不静默。
- 测试：并发写、外部改、部分保存失败、半写防止。

## 8. 格式边界

- v2 冻结；不读 v1；`sd migrate` 不进入 v0.1。
- 已知不支持：合并单元格、条件格式、数字格式、外部引用、命名区域；共享公式从属格在导入时展开（导出不重建），数组公式导入时明确丢弃并报告。
- RFC 清单（先不做）：schema 作为 workbook 受管文件（`schema.toml`；第一版外部只读 `schema.toml` 已由 ADR-015 落地，不是受管文件）；外部工作簿引用、数组公式、命名区域；公式进 `data.tsv` / 下游导表带公式（不建议）；按列 / 按行拆文件（不建议）。

## 9. 质量与验证

- 覆盖率：core ≥ 95%；UI 通过 e2e。
- conformance：黄金用例（输入目录 → 期望输出 / 诊断 / 退出码），语言无关。
- property tests：TSV / CSS / formula round-trip；随机文档投影。
- e2e：Playwright + Electron；稳定 command id；分片；fixture 生成，不依赖真实数据。
- CI：Windows / macOS / Linux；typecheck / lint / test / e2e（Linux xvfb）。
- 性能预算：1452×8 打开 < 2s；编辑无可感延迟；内存记录基线。

## 10. 开源与分发

- 仓库：新 repo（清理内部引用）；Apache-2.0；CONTRIBUTING / CODE_OF_CONDUCT / ADR。
- 文档：README（5 分钟）、spec 站、架构、迁移指南。
- 发布：GitHub Releases；electron-updater；Windows NSIS、macOS dmg、Linux AppImage / deb；签名可选。
  当前状态：**只到“能打本地包”**——三个平台各一个产物、未签名、未接 electron-updater、没有发布流程，
  口径见 [build.md](build.md)。
- i18n：en / zh 从第一天。
- 兼容：格式与内部 v2 一致，内部团队可试用。

## 11. 路线图

- **v0.1**：桌面编辑器 + 打开 / 编辑 / 保存 / 重载 / 冲突 + 导入导出 + check 面板（含表头一致性检查）+ i18n + 跨平台 CI + GitHub 分发。
- **v0.2**：Agent bridge / MCP、diff 审阅、schema adapter、公式引用校验 / 跳转、共享公式展开。
- **v1.0**：稳定公共 API、性能 / 兼容性验证、社区治理。
- **之后**：RFC 评审格式扩展。

## 12. ADR 摘要

| ADR | 决策 | 理由 |
| --- | --- | --- |
| ADR-001 | Electron + React + Univer + TS | 网格引擎锚定 Web；Chromium 行为已验证；Tauri / NeoAstra / 原生控件风险更高 |
| ADR-002 | 格式 v2 冻结 | 95 个真实 workbook 是狗粮；格式是契约，改格式代价最高 |
| ADR-003 | 单一写路径 / Document 引擎 | 消除渲染层序列化的第二条路径 |
| ADR-004 | 外部 schema 适配，不进格式 | 保持格式简单；Luban / 自定义 schema 都可接 |
| ADR-005 | GitHub Releases 分发 | 删掉自建 UpdateHub；开源标准做法 |
| ADR-006 | 共享公式展开为 v0.2 实现，外部引用 / 数组公式走 RFC | 前者不改语法，后者改语义 |

## 13. 待决问题

1. Schema adapter 的首选格式（Luban 直读 vs 自定义 JSON / TOML）？
2. macOS / Linux 的支持级别（官方构建 vs 社区构建）？
3. 代码签名预算（Windows SmartScreen / macOS notarization）？
4. MCP 的权限模型和审计范围？
5. 是否保留 `sd` 命令名和 `.sd` 扩展名（建议保留，兼容内部数据）。
