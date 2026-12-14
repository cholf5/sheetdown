# 决策记录（ADR）

这里记录**已经做出的**产品与架构决策：为什么这么选，以及当前状态。
新增决策追加编号，不复用、不删除；被推翻的决策保留原文，把状态改成"已被 ADR-xxx 取代"。

技法细节见 [architecture.md](architecture.md)，包结构见仓库 `packages/`。

## 流程

- **普通改动**：直接提 PR，在 PR 描述里说明取舍即可。
- **改格式语义**（`data.tsv` / `style.css` / `meta.toml` / `formula.tsv` 的读写含义）：必须先写 RFC，
  在 issue 里讨论通过，再改 `spec/` 与实现。格式 v2 冻结，这条没有例外。
- **加依赖 / 换技术栈**：按 ADR 格式补一条，写清"为什么不选另一个"。

## 清单

### ADR-001：Electron + React + Univer + TypeScript

- **状态**：已采纳
- **决策**：桌面应用用 Electron，渲染层 React + Univer，语言 TypeScript（全栈）。
- **理由**：网格引擎锚定 Web；Excel 剪贴板、中文 IME、拖拽、Canvas、Playwright 都已在 Chromium 上验证过；
  Tauri、NeoAstra、原生控件风险更高。

### ADR-002：格式 v2 冻结

- **状态**：已采纳
- **决策**：不改变格式 v2 的语义；扩展走 RFC。
- **理由**：已有大量真实 workbook 在长期使用，是狗粮；格式是契约，改格式的代价最高。

### ADR-003：单一写路径 / Document 引擎

- **状态**：已采纳
- **决策**：受管文件的解析与序列化只发生在 `@sheetdown/codec` / `Document`；UI 只提交事务。
- **理由**：消除渲染层序列化的第二条路径，否则"保存只改该改的字节"不可能守住。

### ADR-004：外部 schema 适配，不进 workbook 格式

- **状态**：已采纳
- **决策**：列类型、必填、枚举、范围等校验来自可选的外部 schema（`SchemaAdapter`），默认无 schema，
  可接 Luban 或自定义 JSON / TOML；schema 不进格式。
- **理由**：保持格式简单；不同项目的 schema 来源差异很大，绑进格式会拖住所有人。

### ADR-005：GitHub Releases 分发

- **状态**：已采纳
- **决策**：用 electron-builder + GitHub Releases + electron-updater 发布，不自建更新服务。
- **理由**：开源项目的标准做法；省掉一套需要长期运维的更新基础设施。

### ADR-006：共享公式展开放 v0.2，外部引用 / 数组公式走 RFC

- **状态**：已采纳
- **决策**：共享公式从属格的展开作为 v0.2 的实现工作；外部工作簿引用、数组公式走 RFC。
- **理由**：前者不改语法，只是补实现；后者会改语义，必须评审。
