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

- **状态**：已采纳（schema 适配器第一版见 ADR-015）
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

- **状态**：已采纳（2026-12-15）；第 5 条及"删除不可撤销"的后果已被 ADR-012 取代（删除现在可用 `Ctrl/Cmd+Z` 撤回，确认框文案改为说明可撤销）；第 3 条"新建替换当前窗口、打开另开窗口"已被 ADR-018 取代（现在新建 / 打开 / 导入都进当前窗口的标签）
- **决策**：
  1. **新建 workbook 复用 `writeWorkbook`**，桌面壳不手写 `index.sd`。目标是**目录**：
     不存在 → 建；存在且空 → 允许（与 `sd init` 同口径）；存在且非空、或是一个文件 → 拒绝，
     零字节写入。目录名用 `sheetNameProblem` 校验，与 sheet 目录名同一套规则。
  2. 新建出来的 workbook **有 0 张表**（`sd init` 的口径），不自动编示例表。
  3. **新建 workbook 替换当前窗口的 workbook**，不新开窗口；有未保存改动先走与关窗 / 重新加载
     同一个 dirty 守卫，取消就一个目录都不建。区别对待"打开"：打开另一个目录仍然另开窗口。
     **（已被 ADR-018 取代：新建开新标签、不再需要 dirty 守卫；打开也进标签。）**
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
    **（已被 ADR-018 取代。）**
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

### ADR-010：行的中间插入 / 删除与重映射边界

- **状态**：已采纳（2026-12-15）；撤销 / 重做口径（后果里的"删除行不可撤销、redo 不做"）已被 ADR-012 取代
- **决策**：
  1. **新增 `rows.insert` / `rows.delete` 两个事务 op**（`at` 0 起算、`count ≥ 1`），一笔事务同时
     搬动 `data.tsv`、`style.css` 选择器行维度、`formula.tsv` 坐标与 A1 引用、`meta.freeze_rows`；
     重映射表写进 `docs/design/document.md` §8.5，重映射原语放在 `@sheetdown/codec`
     （选择器解析 / 序列化与公式引用扫描 / 重写共用同一份解析器）。
  2. **删除被公式引用的行整笔拒绝**：不静默改目标、不引入 `#REF!`（v2 的 `data.tsv` 没有这个值）。
     问题消息点名公式坐标、原文与被引用片段。认不出的公式写法（外部工作簿、结构化引用、命名区域、
     `INDIRECT` 等）同样保守拒绝，不猜。
  3. **纯列选择器与整列引用不受行编辑影响**；行 / 矩形选择器与整行 / 单元格 / 区间引用按同一张
     0 起算区间表重映射（插入跨过区间时终点增长，删除完全覆盖时丢弃规则 / 拒绝引用，部分重叠收缩）。
  4. **保存按行段搬**：`data.tsv` 对磁盘行与目标行做行对齐，平移但语义没变的行保留原始字节；
     `style.css` 就地重命名选择器，保留 decl / 注释 / 顺序；`formula.tsv` 走坐标级 patch。
  5. **引擎插行 / 删行命令在 `beforeCommandExecuted` 里接管**：取消引擎 mutation、折成一笔 Document
     事务；非法时显示拒绝原因并保持模型 / 磁盘不变。插行后的 Ctrl+Z 由渲染层提交反向事务
     （摘公式条目 → `rows.delete` → 写回插行前公式），保证撤销后保存的字节与插入前完全相同。
- **理由**：行在 `data.tsv` 里可表达（空行 = 行终符），列不可表达（§8.4）；行操作的价值不足以
  拿列的空值语义来换。拒绝而非 `#REF!` 是因为格式 v2 冻结，没有错误值可写，错位引用比拒绝更危险。
- **替代方案**：引入 `#REF!` 或删除引用改为错位 —— 拒绝，前者改格式，后者静默损坏数据；
  把列一起做 —— 推迟，列要先回答列宽 / 隐藏只在有内容时存在的问题。
- **后果**：删除行不可撤销（与 `sheet.delete` 同口径），redo 不做；公式含 `INDIRECT` / 命名区域
  的工作簿上做行插入 / 删除会被保守拒绝并提示原因；列插入 / 删除见 ADR-011。

### ADR-011：列的中间插入 / 删除（尾随空列仍拒绝）

- **状态**：已采纳（2026-12-15）；撤销 / 重做口径（"删除列不可撤销、redo 不做"）已被 ADR-012 取代
- **决策**：
  1. 新增 `cols.insert` / `cols.delete`（`at` 0 起算、`count ≥ 1`），复用行那套区间重映射原语
     （`@sheetdown/codec` 的 `row-remap.ts` / `formula-refs.ts`），作用于列维度：
     样式列选择器 / 矩形列维度、公式列坐标与 A1 列引用（含 `A:C` 整列区间与跨表 `Sheet2!B2`）、
     `meta.freeze_cols`。
  2. **中间空列能表达**：`a b c` 在 1 处插一列写成 `a\t\tb\tc`（连续制表符）；删列后每行宽度自然
     收缩、尾随空单元格照旧省略，被删空的行就是一条空行。
  3. **表尾插列拒绝**：`cols.insert` 要求 `at < 当前最大列数`；`at >= 当前最大列数`（含空表）
     整笔拒绝并明确提示用「末尾加列」——尾随空列在 `data.tsv` 里无法表达，绝不静默成功。
  4. **删除被仍存在公式引用的列整笔拒绝**，错误消息形状与行一致（点名 `表!坐标`、公式原文、
     引用片段）；不引入 `#REF!`、不改错位目标。整行引用 `2:4` 不受列编辑影响。
  5. 桌面端在 `beforeCommandExecuted` 接管引擎 `insert-col-by-range` / `remove-col-by-range`；
     插列后的 `Ctrl+Z` 走反向事务（摘公式条目 → `cols.delete` → 写回插列前公式），保证撤销后
     保存字节与插入前完全相同；删除列不可撤销、redo 不做。
- **理由**：列的唯一底层不对称是"尾随空列不可表达"；中间列与删列都能用现有 v2 字节表达，
  没有理由不做。表尾拒绝是为了不提供"插了列保存后什么都没有"的假动作。
- **后果**：`cols.insert` 的成功条件比 `rows.insert` 多一条（`at < 最大列数`）；空表不能插列；
  列宽 / 隐藏仍只随有内容的列存在。

### ADR-012：统一的撤销口径 —— 主进程唯一快照栈，引擎 undo 栈始终为空

- **状态**：已采纳（2026-12-15）；修订 ADR-008 / ADR-010 / ADR-011 中"不可撤销 / redo 不做"的结论，
  推翻 `docs/design/document.md` 旧 §3.4 与 `apps/ui/README.md` 旧"Document 不做 undo 栈"的口径
- **决策**：
  1. **只有一个撤销栈，归主进程**：每个 `WorkbookSession` 持有一个 `UndoHistory`
     （`apps/desktop/src/main/history.ts`）；渲染层、网格引擎都不持有历史。`Ctrl/Cmd+Z`、
     `Ctrl/Cmd+Y`、`Ctrl/Cmd+Shift+Z`、工具栏按钮与「编辑」菜单全部路由到主进程栈。
  2. **引擎自带的 undo 栈禁用 / 始终保持空**：适配器在 `CommandExecuted` 后清空
     `IUndoRedoService`、重建工作簿时清空，并在 `beforeCommandExecuted` 拦截
     `univer.command.undo` / `redo` 转给主进程；e2e 探针断言 `engineUndoDepth() === 0`。
     不允许两套栈交替：引擎栈只覆盖值单元格、不覆盖样式 / 行列增删 / sheet 结构，两套并存时
     `Ctrl+Z` 撤哪一步取决于哪个栈非空，用户不可预测。
  3. **撤销单位是 Document 的不可变快照（状态逆），不是手写逆 Transaction**：
     `Document.restoreSnapshot(snapshot, renames?)` 换回操作前快照，baseline 不动、revision +1、
     dirty 按内容比较重新推导。覆盖 `cells.set/clear`（含粘贴）、`style.set/clear`（样式 / 隐藏 /
     列宽行高）、`rows.insert/delete/append`、`cols.insert/delete`、`meta.set`、`formula.set`、
     `sheet.create/rename/delete` 全部 op；不手算 `rows.delete` 这类跨表重映射的逆，也不从 op 重建
     被删表。改名撤销通过 `renames` 提示让 SavePlan 走目录改名回退；已保存的删表撤销在内存里保留
     被删内容快照，重新保存时把目录与文件建回来（原始字节仍在 `.trash/`；语义完整恢复）。
  4. **历史不因普通保存清空**：保存只推进 baseline，不改变快照语义；保存后仍可撤销，撤销后
     dirty > 0，再保存走 Document 既有 patch 把字节改回去。只有外部语义改动被吸收、冲突调和 /
     保留本地 / 重载才清空历史（详见 `docs/design/undo.md` §4–§5）。切换当前 sheet 不清历史
     （视图状态，且栈是文档级）。换 workbook 即新会话新栈。
  5. **上限明确**：条数 100 条、估算内存 64 MiB，超限丢最旧；单条超字节上限不入栈。
  6. **redo 一起做**：历史项保留 `before` / `after` 两快照，成本低；快捷键
     `Ctrl/Cmd+Shift+Z` 与 `Ctrl/Cmd+Y`，工具栏与菜单都有入口；新动作清空 redo。
  7. **一次用户动作 = 一步撤销**：引擎敲公式拆出的 `formula.set` → `cells.set` 与公式重算回写
     的紧邻 `cells.set` 尾巴在 `UndoHistory.record` 里并入上一条历史项。
- **理由**：
  - 单元格编辑、样式、行列增删、sheet 结构各走不同块，主进程快照栈是唯一能统一覆盖且保持
    字节级可逆（撤到 baseline dirty=0 保存 0 文件）的实现；手写逆事务在跨表公式重映射 /
    样式 decl 顺序 / 被删表内容上极易漏或不可逆。
  - 引擎栈与我们的栈语义不同源，同时存在会让撤销变得不可预测；清空引擎栈后只有一个真相。
  - 保存不清历史避免"刚存就改错却撤不回"；失效边界显式定义并集中清空，避免旧快照套到新 baseline。
- **替代方案**：
  - 只保留 Univer 引擎 undo、把我们的操作也塞进引擎命令：样式 / 结构动作不在引擎模型里，
    要重造所有模型且违背"UI 不自行改快照"；拒绝。
  - 每类 op 手写反向 Transaction：覆盖不全、字节难保、跨表重映射易错；拒绝。
  - 保存即清历史：换取实现简单，但用户"保存后立刻发现改错"只能手改/重载；代价由内存快照
    上限（100 条 / 64 MiB）控制，不选。
- **后果**：
  - 文档级撤销 / 重做覆盖值、粘贴、样式、隐藏、宽高、行列增删、末尾加行、meta（Document 层）、
    公式、sheet 新建 / 改名 / 删除；没有"例外清单"。
  - 已保存的删表撤销后再保存是按快照语义重建文件（非规范字节 / 注释不保证逐字节复刻，原目录仍
    在 `.trash/`）；`meta.toml` 仍沿用整文件重写口径。
  - 历史只在内存、按会话；关窗 / 换 workbook / 重载 / 冲突调和 / 外部吸收清空；不做跨 workbook
    全局撤销与协同。
  - 引擎栈保持空，没有第二条撤销通道；旧 README / 设计文档里"不可撤销"的表述已改。
  - 设计全文见 [`docs/design/undo.md`](design/undo.md)。

### ADR-013：保存前审阅（diff 审阅）只读内存，是镜子不是门

- **状态**：已采纳（2026-12-15）
- **决策**：
  1. **新增独立命令 `workbook.review`（「审阅改动…」，`Cmd/Ctrl+Shift+S`）**；保存命令的默认行为
     不变（`Ctrl/Cmd+S` 仍直接保存，不强制经过审阅）。审阅面板里提供「保存」按钮，走同一条
     `save()` 路径。
  2. **模型只来自内存快照 vs baseline 的语义比较**（`Document.review()` → `buildReview()` 纯函数）：
     不读盘、不写盘、不推进 revision、不改 dirty、不进撤销栈。结构动作由与 `buildSavePlan()` 同一个
     `structureDiff()` 推出（新建 / 改名 / 移到 `.trash/`）；`.trash/` 下带时间戳的目标目录名只有
     保存时分配，审阅只显示"移到 `.trash/`"。
  3. **粒度**：按 sheet 分组，再分 `data.tsv` / `style.css` / `formula.tsv` / `meta.toml`。
     `data.tsv` 先按行语义键对齐再分新增 / 删除 / 修改，修改行只列改了的单元格（列名 + 旧 → 新）；
     `style.css` 按选择器最后一条规则（规则新增 / 删除 / 属性旧 → 新）；`formula.tsv` 按坐标
     （新增 / 删除 / 旧式 → 新式）；`meta.toml` 按键旧 → 新。
  4. **上限**：`REVIEW_ITEM_LIMIT = 500`，模型只带出前 500 条具体改动并给出准确的
     `total` / `shown` / `hidden`；面板底部写「还有 N 处未显示」。
  5. 空状态是一句「没有未保存的改动」；中英词表齐全；面板打开时快捷键暂停，`Esc` 关闭。
- **理由**：
  - 产品主张是"数据进 git、改动可审"，用户在 `Ctrl/Cmd+S` 之前需要看见这一轮到底改了什么；
    但"为了看而读盘"会引入第三份真相，还可能把审阅变成写盘 / watcher 的副作用源。
  - 与 `SavePlan` 共享结构差分、与 dirty 共享语义比较口径，面板上的描述才与保存实际要做的动作对得上
    （尤其行 / 列的增删与重映射）。
  - 500 条上限放在模型层而不是只靠渲染层分页：一次批量粘贴既不会把巨型模型塞过 IPC，也不会
    把 DOM 拖死，同时 `total` 仍然诚实。
- **替代方案**：
  - 复用冲突面板（base / ours / theirs 三元）：语义不同（冲突是三方选边，审阅是"我方相对基线的变化"），
    复用会把两套状态机和文案搅在一起；拒绝。
  - 强制保存前必须经过审阅确认：违背"一键保存仍然直接存"，把镜子做成闸门会拖慢高频保存；拒绝。
  - 调 `buildSavePlan()` 再读回计划来展示：它要重读磁盘、跑 check、分配 `.trash` 路径，
    有副作用且描述的是"将怎么写字节"而非"改了什么语义"；拒绝。
- **后果**：
  - 审阅与实际落盘的字节之间存在 `SavePlan` 的保真边界（未触碰字节 / CRLF / 注释保留等），
    审阅只描述语义改动；这是有意的。
  - 样式选择器因行 / 列重映射改名暂时呈现为"删除 + 新增"；`.trash/` 目标目录名显示到目录级。
  - 设计全文见 [`docs/design/review.md`](design/review.md)。

### ADR-014：公式引用校验（warn）与诊断跳转（只读视图动作）

- **状态**：已采纳（2026-12-15）
- **决策**：
  1. **四个新诊断码全部 warn**：`formula/ref-sheet-missing`（引用不存在的表）、`formula/ref-self`
     （直接引用自己所在格）、`formula/ref-cycle`（公式格循环引用）、`formula/ref-unparsed`
     （扫描器不认识的写法）。`formula/not-verified` 的语义不变：仍不验算，值以 `data.tsv` 为准。
  2. **复用 `packages/codec/src/formula-refs.ts` 的 `scanFormulaReferences`**，校验规则作为纯函数
     放在 `@sheetdown/check`（`checkFormulaReferences`），由 `openWorkbook` 汇总进 issue；不另写解析器。
  3. **宁缺勿滥**：不报“引用了空格子 / 非公式格 / 合法表上的空区间”；扫描器对一条公式报出任何
     不认识写法时，只发 `formula/ref-unparsed` 点名未验片段，不拿其余解析结果猜错。
  4. **环：每条环一条诊断**，消息写出完整闭环路径（跨表时写 `表!格`）；自引用单列 `ref-self`，
     不重复报环。表名匹配精确优先、其次大小写不敏感（引号与 `''` 已由扫描器还原）。
  5. **位置复用现有 `sheet` / `row` / `col` 字段**（不改 `sd check --json` 字段形状、不升 version）：
     `file` 仍是公式所在表的 `formula.tsv`，`sheet` / `row` / `col` 指向引用目标格（1 起算）；缺表时
     `sheet` 是被引用表名。`ref-unparsed` 的目标是公式格本身。
  6. **诊断跳转是纯视图动作**：`apps/ui/src/diagnostic-target.ts` 从 `CheckIssue` 取结构化坐标，
     点击 / 键盘激活后切表 + 选中单元格（跨表引用切到目标表）；目标表不存在时不跳，状态栏说明原因。
     不产生事务、不改 dirty、不推进 revision、不进撤销栈、不写盘。
- **理由**：
  - 都在 `warn` 才不破坏“表格改名 / 删表后仍可保存、改名护栏只警告”的现有口径；`formula.tsv` 文本
    本身合法，error 会经保存闸门把用户锁死。
  - 只报确定的错，避免数据表里大量合法的“指向待填列 / 空单元格”引用把诊断面板刷屏。
  - 位置直接进既有 JSON 字段，不破坏 `sd check --json` v1 契约，UI 也不必解析中文消息。
  - 跳转不写事务，是因为“看某一格”不该改变文档语义，也不该污染撤销历史。
- **替代方案**：
  - 把引用缺失 / 环设为 error：会阻断保存（尤其改名后旧引用），拒绝。
  - 新增 `targetSheet` / `targetRow` 等 JSON 字段并升 contract version：字段形状是契约，现有字段已能
    表达目标格；拒绝在本轮扩容。
  - 在 UI 里解析 message 找坐标：文案会变且不可靠；拒绝。
- **后果**：
  - 环检测对单个工作簿最多报 500 条、DFS 步数有上限（病理级稠密引用图会少报而不是卡死）；正常表格无感。
  - 含扫描器不认识写法的公式只得到 `ref-unparsed`（其余引用问题可能漏报，但会明确提示该条未验证）。
  - 诊断面板里 `formula/ref-*` 的 `sheet` 是目标表而不是 `file` 所在的公式表；公式所属格写在消息里。
  - 设计口径见 `spec/codes.md` 与 `apps/ui/README.md` 的「诊断面板」。
### ADR-015：schema 适配器第一版 —— 只读 `schema.toml`，诊断默认 warn

- **状态**：已采纳（2026-12-15）；补充 ADR-004（把"等外部适配器验证需求再说"落到第一版实现）
- **决策**：
  1. schema 放 `<workbook>/schema.toml`，**只读、非受管文件**：它是普通根目录文件（spec 01 §1 / §10），
     Document 不写它、SavePlan 不管它、不参与 dirty；删了就当没有 schema。文件不存在时零 schema 诊断，
     行为与之前一致。**schema 不进 workbook 格式语义**（ADR-004 的方向不变）。
  2. 第一版表达能力：列类型 `string` / `int` / `float` / `bool` / `enum`、`required`（空白算空）、
     enum `values`、数值 `min` / `max`（闭区间）与未知列（schema 写了表头没有的列）；schema 没提到的列不校验。
     坏文件只报一条 `schema/bad-file`，整个 schema 当不存在，不拿半个 schema 校验。
  3. 表头一致性不依赖 schema，有表就跑：重复列名（`header/duplicate-column`）、空表头
     （`header/empty-column`）、某行比表头宽（`header/row-too-wide`）。
  4. **schema / 表头诊断一律 `warn`，绝不阻断保存**：`buildSavePlan` 只把 `error` 当闸门，
     蹲坑保存必须随时能存；桌面端照常展示、可跳转到单元格 / 表头行。
  5. CI 硬失败走 **CLI 开关 `sd check --strict-schema`**：只把 `schema/*` 与 `header/*` 提升为
     非零退出，不改 level、不改 `--json` v1 字段形状、不改变文档完整性类 error 的语义。
  6. 每条诊断带 `sheet` / `row` / `col`（1 起算），消息包含列名 + 坐标 + 值 + 期望，可直接照着改。
     诊断复用现有 `CheckIssue` 字段形状，不新增 JSON 字段。
- **理由**：
  - ADR-004 已经把 schema 定为可选外部适配；把它做成根目录普通文件而不是受管文件，既不用改冻结的
    format v2，也不会让没有 schema 的项目多出任何写盘 / dirty 变化。
  - 诊断默认 warn 是产品底线：schema 是辅助质检，不能变成策划蹲坑时"改不动保存"的墙。
  - 选 CLI 开关而不是 schema 文件里写 `strict = true`：schema 描述数据形状、可能被多个项目 / 本机与 CI
    共用，而"要不要把警告当失败"是调用场景的策略。同一份只读 schema 在本地开发可以看 warn、在 CI 加
    `--strict-schema` 硬失败，不需要为 CI 复制或修改 schema 文件。
  - 表头三码独立于 schema，因为重复列名 / 空表头 / 行超宽即使没有 schema 也会把下游导表搞坏。
- **替代方案**：
  - schema 作为 workbook 受管文件（architecture 里留的 RFC 项）：会改冻结格式语义、引入写盘 / 冲突 /
    撤销问题；拒绝，继续走 RFC。
  - `strict = true` 写在 schema.toml：把 CI 策略混进共享只读数据契约，本地改 strict 还会产生 schema diff；拒绝。
  - 把 schema 违规设为 error：会被 `buildSavePlan` 的 error 闸门拦下保存；拒绝。
  - 本版不做：列引用其他表、跨表约束、唯一性约束、默认值填充、从表生成 schema、Luban 直读；留给下一轮。
- **后果**：
  - 没有 schema 的 workbook 只多出表头一致性检查（正常表头零诊断）；`sd check` / 桌面端诊断面板能看见
    schema 与表头问题，但退出码与保存默认不受影响；CI 需要显式加 `--strict-schema`。
  - `schema/unknown-sheet` 是本轮顺手补的提示码（schema 写了不存在的表），同样是 warn、不可跳转。
  - 设计全文见 [`docs/design/schema.md`](design/schema.md)。

### ADR-016：`sd mcp` 的协议层手写最小 JSON-RPC stdio 子集（不引官方 SDK）

- **状态**：已采纳（2026-12-15）
- **决策**：
  1. **不引入 `@modelcontextprotocol/sdk`**，在 `packages/mcp` 手写最小协议层：
     JSON-RPC 2.0 over stdio（换行分隔的 JSON）、`initialize` / `ping` / `tools/list` / `tools/call` /
     `notifications/initialized`（其余通知静默忽略）；工具结果同时提供文本 `content`，
     协商版本 ≥ `2025-06-18` 时再给 `structuredContent`。
  2. **协议版本**：最新支持 `2025-11-25`；客户端请求 `2025-06-18` / `2025-03-26` / `2024-11-05`
     时回显请求版本，不认识则回 `2025-11-25`（与官方 SDK 的协商行为一致）。
  3. **明确不实现**：HTTP / SSE 传输、OAuth / 鉴权、`resources/*`、`prompts/*`、`sampling/*`、
     `roots/*`、`completions/*`、`logging/*`、`tasks/*`、列表变化 / 进度等订阅通知与请求取消；
     请求这些方法返回 `-32601 Method not found`。也不提供分页（不返回 `nextCursor`）。
  4. 只新增 workspace 包 `packages/mcp` 与一条 `@sheetdown/cli → @sheetdown/mcp` 依赖边，不带任何
     新的第三方运行依赖；`sd mcp` 只解析参数、校验目录并调用 `openMcpSession` 启动服务器。
- **理由**：
  - 官方 SDK `@modelcontextprotocol/sdk@1.32.2` 的运行时依赖有 18 个（`express`、`hono`、`ajv`、
    `zod`、`jose`、`cors`、`eventsource`、`pkce-challenge` 等），解包约 4.5 MB，本质是同时覆盖
    HTTP / SSE / OAuth / 校验的整套服务端框架；本需求只要 stdio + tools，引入它会把依赖面与
    攻击面扩大一个数量级，也违背仓库"依赖最小、新增依赖写 ADR"的纪律。
  - 需要的协议子集很小（约 300 行）：stdin 逐行读 JSON-RPC、分发 4 个方法、写回 JSON；工具结果格式
    与官方 schema 对齐（`content` / `isError` / `structuredContent`），手写成本低于长期维护一份
    被 SDK 大依赖拖住的依赖树。
  - 桌面端不依赖 `@sheetdown/mcp`，electron-builder 白名单仍然只打 `out/**`，新增包不会进 asar。
- **替代方案**：
  - 用官方 SDK 的 `Server` + `StdioServerTransport`：协议兼容性更完整（将来若要做 resources / prompts
    少写代码），但为第一版不用的能力背 18 个依赖；暂不选。若后续要上 HTTP / OAuth / resources，
    重新评估并追加 ADR。
  - 走 JSON-RPC over HTTP：与本次"只做 CLI 侧 stdio"方向相反，拒绝。
- **后果**：
  - 协议层由我们自己维护，新增 MCP 方法 / 能力需要自己实现与测试；已用协议单测 + 真实子进程集成
    测试覆盖当前声明的子集。
  - 不支持 batch 数组、MCP 进度通知、取消通知与列表变更通知；客户端若发送 batch 收到 `-32600`。
  - 设计全文见 [`docs/design/mcp.md`](design/mcp.md)。

### ADR-017：`sd mcp` 默认只读；写入只走 Document 事务且冲突绝不覆盖

- **状态**：已采纳（2026-12-15）
- **决策**：
  1. **默认只读**：`sd mcp <目录>` 不带开关时只暴露 `list_sheets` / `read_range` / `get_schema` /
     `check_workbook`；写入必须在启动参数里显式加 `--allow-write`。只读模式下写工具既不出现在
     `tools/list`，直接 `tools/call` 也返回 `mcp/read-only` 拒绝，没有运行期开关或后门。
  2. **唯一写路径是 Document**（延续 ADR-003）：每个写工具 = 一笔 `Document.apply` 事务；`save` 只调
     `Document.save()`（复用 `SavePlan`、check 闸门、行级 patch、`data.tsv` 引号 / 坐标规则）。
     MCP 不拼 `data.tsv` 字节、不直接写盘；保存前不自动保存，必须显式 `save`。
  3. **拒单透明**：`Document.apply` 拒绝时把 `problems` 原样返回（含 `transaction/*` 码、坐标与原因），
     不只报"失败了"；MCP 自己的 A1 / 参数校验用 `mcp/*` 码，同样带具体坐标与说明。
  4. **冲突绝不覆盖**：保存撞上外部改动返回 `ok: false` + `conflict` 清单（`base` / `ours` / `theirs`），
     盘上零变化；不提供 force / 覆盖 / 自动合并的 MCP 工具，重复 `save` 仍是冲突。
  5. **启动即校验**：目录不是 v2 workbook（缺 `index.sd`、v1 布局等）启动失败并说明原因；一个进程
     只打开一个 workbook，一次调用只对应一笔事务。
- **理由**：
  - MCP 消费者是模型而非人：默认给写权限意味着一次误解就可能改坏工作簿；默认只读让"接入 AI 先看表"
    无风险，写入是用户显式同意的能力授予。
  - 只有让 MCP 也走 Document，才守得住"保存只改该改的字节"、外部改动可见可审阅、冲突三元可见；
    在 MCP 里另拼一份 `data.tsv` 或绕过 SavePlan 都会造出第二条写路径，直接违反 ADR-003。
  - 模型看到详细 `problems` 才能自我修正（哪一格、哪一行被公式引用、表尾不能插列）；吞成
    "失败了"会让 AI 盲目重试。
- **替代方案**：
  - 默认 `--allow-write` 或提供 `--read-only` 开关：默认给写权限违反最小惊讶，拒绝。
  - 保存冲突时自动 reload / 保留本地 / 自动合并：都会丢一边的改动或需要逐单元裁决 UI，拒绝；
    交由调用方决定并重启 / 重新开始。
  - 冲突时提供 force 覆盖工具：直接违背"绝不静默覆盖别人的改动"，拒绝。
  - 在 MCP 里直接写 `data.tsv` / 调 `writeWorkbook`：绕过 Document 与 SavePlan，拒绝。
- **后果**：
  - 模型改完必须两步（编辑 + `save`）；进程崩溃 / 关闭时未 `save` 的内存改动丢失（不自动保存）。
  - 第一版工具集不含样式 / `meta.toml` / xlsx / 冲突解决；后续加工具必须继续遵守"一笔事务 + 经 Document"。
  - 集成测试覆盖默认只读拒绝、真实子进程保存后的磁盘字节、外部改动冲突不覆盖。
  - 设计全文见 [`docs/design/mcp.md`](design/mcp.md)。

### ADR-018：一个窗口多标签（打开 / 导入 / 新建都进标签）

- **状态**：已采纳（2026-12-16）。取代 ADR-008 第 3 条以及它的"窗口语义不同"后果；
  设计全文见 [`docs/design/tabs.md`](design/tabs.md)
- **决策**：
  1. **一个标签 = 一份 `WorkbookSession`**，主进程持有 `Map<tabId, WorkbookSession>`；标签顺序与
     活动标签按窗口记在 `windowTabs` 里。**没有"当前会话"这种隐式状态**：所有碰工作簿的 IPC
     （事务、撤销 / 重做、保存、审阅、冲突三选、导出、重新加载、取快照）第一个参数都是 `tabId`，
     找不到就报 `error.noWorkbook`，不落到任何会话上。
  2. **标签栏归主进程事实、渲染层画**：主进程推 `tabsChanged`（顺序 + 每项标题 / 脏标记 + 活动 id）
     与**活动标签**的 `snapshotChanged { tabId, snapshot }`；渲染层只保留每标签的视图状态
     （选区、筛选、加列宽度、冲突面板），按 `tabId` 分开存，切走时存、切回来时恢复。
  3. **打开 / 导入 / 新建都进当前窗口的标签**，不再另开窗口。打开按绝对路径去重：已经打开过的
     workbook 再"打开"只激活已有标签，不重复加载。新建不再替换当前文档，因此也不再需要 dirty
     守卫（原来的标签连同未保存改动原样留着）。
  4. **切标签走已有的投影重建路径**：`projectionKey` 加上 workbook 目录，切到另一本时整份
     `rebuild`（与换表同一条路），不发事务、不改 dirty、不进撤销栈；切回来恢复该标签的选区左上格
     与筛选条件。
  5. **脏守卫覆盖所有标签**：关单个标签先问那一个；关窗口 / 退出把**所有**脏标签列进同一个确认框
     （`A（3 处）、B（1 处）`），取消则什么都不关。窗口标题跟活动标签（含 ` •`），标签栏里每个脏
     标签自己带点。
  6. **不做**：标签拖拽排序、标签分组、会话持久化（重启恢复标签）、多窗口 + 标签混合。
- **理由**：
  - 原版的大表用法就是同一个窗口里挂着几张表来回切；一个窗口一本、打开就另开窗口会让
    "对照两张表改数据"变成在两个系统窗口之间 Alt-Tab，还会把最近列表 / 菜单的焦点语义搞乱。
  - 会话在主进程、标签在渲染层这一刀，让"唯一事实源"不变：渲染层依旧不解析格式、不持有历史，
    只是多了"这一格在哪看"的视图状态。
  - 切标签复用整份重建，避免为一个新标签维护第二套引擎状态迁移逻辑；代价是每次跨 workbook
    切换要重建一次引擎（见 `docs/design/tabs.md` §8 的内存与时间口径）。
- **替代方案**：
  - 每个标签一个渲染层 App / 一个窗口：内存与引擎实例成倍增加，还要处理跨 App 的菜单与焦点；拒绝。
  - 只做 UI 标签、主进程仍只一个会话（切标签 = 重开文件）：会丢撤销栈与未保存改动，等于把标签
    做成"快速打开"；拒绝。
  - 标签持久化（重启恢复）：需要决定"脏标签恢复后算不算脏"、外部改动怎么处理，超出本轮；推迟。
- **后果**：
  - 每个打开的标签各持一份快照 / baseline / 撤销栈 / 诊断缓存，内存按标签数线性增长（原版
    400–500 MB 的极限大表此时就是每标签 400–500 MB）；关标签才释放。
  - 菜单 / 快捷键 / 原生「视图」菜单的 enabled 判据都读**活动标签**；`setViewState` 带 `tabId`，
    主进程只认活动标签那一份。
  - 导入不再"绝不盖住当前窗口"：它开的是新标签，当前标签不受影响；导入丢弃报告按目录记，
    标签激活后由渲染层取一次。
  - 关窗口的确认框从"当前一个 workbook"变成"所有脏标签"，文案与 e2e 都按这个口径改。
  - 旧 e2e 里"打开另一个目录会另开窗口 / 新建先弹确认框"的断言已改；新增 `tabs.test.mjs`
    覆盖七条验收口径。
