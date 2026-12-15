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

### ADR-007：不做代码签名与公证；macOS 不启用自动更新

- **状态**：已采纳（2026-12-15）
- **决策**：不买代码签名证书、不做 Windows Authenticode 签名、不做 macOS Developer ID 签名、
  不送 Apple 公证。发布走 GitHub Releases；Windows（NSIS）与 Linux（AppImage）启用 electron-updater，
  macOS 只做"检查新版 → 打开 Release 页"，**不下载、不安装**。
- **理由**：代码开源——信得过就用这里的 Release，信不过就自己编译。为一条 alpha 发版管线买证书、
  维护签名密钥与公证流程，成本与收益不成比例；签名只影响首次运行的信誉提示，不影响代码可审计性。
- **后果**（都是平台事实，不是"发布前还要补"的待办）：
  1. **Windows**：SmartScreen 首次运行会拦一次（安装包与免安装 zip 里的 exe 都是）；自动更新跑
     NSIS 安装器时也可能再被拦。用户要点「更多信息」→「仍要运行」。
  2. **macOS**：Gatekeeper 会提示「无法验证开发者」或「已损坏」。macOS 15 之后右键打开也经常
     不放行，`xattr -dr com.apple.quarantine` 才是稳的那条。
  3. **macOS 没有自动更新**：Squirrel.Mac 要求签名，未签名的更新会被系统拒绝。应用内的同一个
     入口只打开 Release 页，不假装能下载安装。
  4. **Linux**：AppImage 没有签名机制，`chmod +x` 直接跑；自动更新可用，但信任只能来自
     "你自己校验 `SHA256SUMS`"。
- **替代方案**：买 OV/EV 证书与 Apple Developer Program。若将来改主意，要同时改三处：
  electron-builder 的签名身份 / 公证、`update-runtime.ts` 的平台门、以及这一条 ADR（追加新条目，
  不改写历史）。

### ADR-008：桌面端的新建 workbook 与 sheet 结构动作

- **状态**：已采纳（2026-12-15）
- **决策**：
  1. **新建 workbook 复用 `writeWorkbook`**，桌面壳不手写 `index.sd`。目标是**目录**：
     不存在 → 建；存在且空 → 允许（与 `sd init` 同口径）；存在且非空、或是一个文件 → 拒绝，
     零字节写入。目录名用 `sheetNameProblem` 校验，与 sheet 目录名同一套规则。
  2. 新建出来的 workbook **有 0 张表**（`sd init` 的口径），不自动编示例表。
  3. **新建 workbook 替换当前窗口的 workbook**，不新开窗口；有未保存改动先走与关窗 / 重新加载
     同一个 dirty 守卫，取消就一个目录都不建。区别对待"打开"：打开另一个目录仍然另开窗口。
  4. **新建表的默认名是 `Sheet1` / `Sheet2` …**（最小空闲序号），不弹输入框；不满意就在侧栏
     重命名。重名预检同时看快照与磁盘上还占着名字的旧目录（删掉 / 改名前的名字要等保存完成
     才腾出来），比较不分大小写；最终判据仍是 `Document.apply` 的 `save/dir-taken`。
  5. **sheet 的新建 / 改名 / 删除只提交事务**，`Ctrl/Cmd+S` 才落盘。删除必须有确认框，并且
     明说"移到 `.trash/`，保存后生效，不可撤销"；`.trash` 靠点开头天然不是 sheet，不加特例清单。
- **理由**：
  - 只有一个写路径（ADR-003）才守得住"保存只改该改的字节"；新建 workbook 也不开第二个写口。
  - 从零建项目不该要求命令行：空状态按钮 + `Ctrl/Cmd+N`、侧栏「新建表」是这条链路的两端。
  - 自动名让"新建表"是一步动作；重名预检避免把用户推到保存期才看到的 `save/dir-taken`。
  - 结构动作不在 Univer 的 undo 栈里，所以删除必须当场说清后果；确认框是唯一诚实的做法。
- **后果**：
  - 删除的恢复只能去 `.trash/` 手工拿回（不是 `Ctrl+Z`）；改名 / 删除之后引用旧目录名的公式
    只收到一条 warning，不会自动改。
  - "新建"与"打开"在窗口语义上不同：新建替换当前窗口，打开另一个目录会另开窗口。
  - 只差大小写的目录名被视为重名（跨平台目录语义）；`Document` 的判据不变，这一条只是界面上
    先避开一次注定会在保存期撞车的操作。

### ADR-009：界面 i18n（中英双语 chrome）

- **状态**：已采纳（2026-12-15）
- **决策**：
  1. **词表放 `apps/desktop/src/shared/i18n/`**（`zh-CN.ts` / `en.ts` / `index.ts`），主进程与渲染层
     共用同一份；不引第三方 i18n 依赖，只提供带类型键的小 `t(key, params?)`（`{name}` 插值）。
     英文词表是键的基准（`MessageKey = keyof typeof en`），中文词表用 `satisfies` 约束键集完全一致。
  2. **命令元数据只存 `titleKey`**：`shared/commands.ts` 不再硬编码文案，原生菜单与渲染层按钮
     各自用 `t()` 解析，不出现两处菜单各写一份标题。
  3. **语言解析优先级**：`SHEETDOWN_LOCALE` > 用户设置（`userData/settings.json`，与最近列表同级：
     原子写、读坏当默认值、不写进 workbook 目录）> `app.getLocale()`；系统语言归一为
     `zh*` → `zh-CN`，其余一律 `en`。
  4. **切换当场生效**：菜单里提供「语言 / Language」两个单选项并反映当前值；切换时重建原生菜单
     并把新 locale 推给渲染层就地重渲染——不整页 reload、不丢未保存改动、不重建文档。对话框
     （打开 / 保存 / 导入 / 导出）的标题、按钮与过滤器名在每次弹出时按当前语言现取。
  5. **`SHEETDOWN_LOCALE` 只用于测试与排查**：e2e 用它把现有中文断言钉在 `zh-CN`，语言用例用它
     以 `en` 启动；正常运行由用户设置 / 系统语言决定。
  6. **不清库层诊断文案**：`@sheetdown/check` / `Document` / `@sheetdown/xlsx` 产生的错误、警告与
     丢弃明细保持原样，这一刀只翻界面 chrome；未翻的例外清单写在 `apps/ui/README.md`。
- **理由**：
  - 界面文案必须可搜索、可统一改；渲染层不能写盘也不该自己维护第二套词表。
  - 语言是界面状态，不是文档状态：切换语言不应该变成一次"重新打开 workbook"。
  - 库层诊断是下游（CLI / 导出 / check）也在用的稳定输出，先翻译会让两边口径分叉；留到下一刀
    统一设计诊断的本地化。
- **后果**：
  - 新增文案必须同时改 `en.ts` 与 `zh-CN.ts`，否则 typecheck 失败；这是有意的护栏。
  - 英文界面里，来自库层的诊断消息仍是中文原文（界面自己的前后缀与按钮是英文）；见 README 例外。
  - 用户设置只记界面语言，目前没有设置界面，只能在菜单里切。
