# apps/desktop — 桌面壳

Electron 主进程 + preload。新建 / 打开 / 重载 / 导入 / 导出 / 提交事务 / 保存 / 退出。唯一写盘的地方就在这里：
渲染层交上来的 `Transaction` 进 `Document.apply`，`save()`、`writeWorkbook`（新建 workbook 与导入）与目标 xlsx
（导出）也只在主进程调用。**一个窗口一个标签栏**，每个标签是一份独立的 `WorkbookSession`；
保存冲突走渲染层的三选面板（`IPC.saveConflict` 推送 + `resolveMerge` / `resolveReload` /
`resolveKeepMine` 三个出口）。设计见 [`docs/design/tabs.md`](../docs/design/tabs.md)。

```
apps/desktop/
  electron.vite.config.ts   # main / preload / renderer 三个入口；renderer 的源码在 ../ui
  src/main/index.ts         # 窗口、菜单、IPC、标签会话（Map<tabId, WorkbookSession>）
  src/main/dialogs.ts       # Dialogs 端口（选目录 / 新建 workbook 的位置 / 选 xlsx / 四个确认框）
  src/main/session.ts       # 磁盘 → 快照 + check + 列宽；事务 / 保存后的载荷刷新
  src/main/new-workbook.ts  # 新建 workbook 的目录语义（不 import electron、复用 writeWorkbook）
  src/main/dropped-paths.ts # 拖放路径分类（workbook 目录 / index.sd / 普通文件 / 不存在）、多路径取第一个可打开项、上限 20
  src/main/import-xlsx.ts   # 导入的非 UI 部分：目录名校验、丢弃摘要聚合、写新目录（不 import electron）
  src/main/export-xlsx.ts   # 导出的非 UI 部分：目标路径建议、check 闸门、快照 → xlsx 字节
  src/main/updater.ts       # 更新状态机 + 平台门（不 import electron、不发网络；单测在这里）
  src/main/update-runtime.ts# electron-updater / GitHub API / shell.openExternal 的接线
  src/main/install-gate.ts  # 重启前脏闸：所有标签的未保存改动 → 三选一 / 保存失败中止（纯逻辑）
  src/preload/index.ts      # contextBridge 暴露的全部能力
  src/shared/ipc.ts         # IPC 频道与纯 JSON 快照类型（渲染层也 import 这一份）
  src/shared/updater.ts     # 更新状态类型 + release notes 提取 / 摘要（主进程与渲染层共用）
  src/shared/commands.ts    # 命令注册表的元数据（id / title / shortcut / enabled）
  e2e/                      # Playwright + Electron 的 e2e 与它现造的 fixture；packaged.test.mjs 跑打包产物
  electron-builder.yml      # 打包配置：白名单 files、asar、NSIS / dmg / AppImage
  build/                    # 占位图标（icon.ico / icon.png），由 scripts/make-icon.mjs 生成
```

## 端口

- **Storage**：直接复用 `@sheetdown/workbook` 的 `createFileSystemStorage()`，不另写一套 fs 实现。
  它是唯一碰盘的地方（原子替换已在包内实现）。
- **Dialogs**：集中所有选择框（新建 workbook 的位置、打开目录 / 工作区、xlsx 文件、导入父目录、
  导出目标）与确认框（丢弃改动、先保存再导出、覆盖已存在文件、导入更新脏三选、重启安装脏三选）。
  新建 workbook 的对话框是
  "另存为"式（默认 `untitled`，**不设 filters**：workbook 是目录，不是文件）。删除 sheet 的确认框
  是渲染层的模态框，不走这里。确认框走**同步**的 `dialog.showMessageBoxSync`
  （关窗必须在同一个 tick 里决定拦不拦）。e2e 在主进程里把它们换掉，业务代码没有为测试长分支。

## IPC 面

preload 只暴露下面这些方法（`window.sheetdown`）与订阅，没有 `ipcRenderer` 本体、没有 fs。
**碰工作簿的方法第一个参数永远是 `tabId`**——主进程里没有"当前会话"，认不出的 `tabId` 一律报
`error.noWorkbook`：

| 方法 | 方向 | 说明 |
| --- | --- | --- |
| `getTabs()` | invoke | 标签栏状态：`{ tabs: [{ id, dir, title, dirty }], activeId }` |
| `switchTab(tabId)` | invoke | 切活动标签；返回新活动标签的快照（同时会推送 `tabsChanged` + `snapshotChanged`） |
| `closeTab(tabId)` | invoke | 关标签；脏的话先在主进程弹确认框，取消则什么都不变 |
| `getSnapshot(tabId)` | invoke | 拉这个标签的快照；标签不存在返回 `null` |
| `newWorkbook()` | invoke | 新建 workbook：选位置 → 写 `index.sd` → 在当前窗口**开新标签**（不再需要 dirty 守卫） |
| `open()` | invoke | 弹目录框并打开；已打开的目录只激活已有标签（按绝对路径去重） |
| `pathForFile(file)` | preload | 把拖入的 `File` 解析成本地路径（`webUtils.getPathForFile`；合成 File 返回空串） |
| `openDropped(paths)` | invoke | 拖放打开：分类后走与「打开」相同的 `openDir`（去重、记最近）；结论同时推 `notice` |
| `openDroppedPaths(paths)` | invoke | **仅 e2e（`SHEETDOWN_E2E=1`）**：与 `openDropped` 共用主进程 `openDroppedPathsIn`；产品模式不暴露 |
| `reload(tabId)` | invoke | 重读同一个目录，整份换掉这个标签的快照；有未保存改动先问一句 |
| `apply(tabId, transaction)` | invoke | 一笔事务（一次用户动作）→ `ok`（带 warnings）/ `rejected` / `error` |
| `undo(tabId)` / `redo(tabId)` | invoke | 每个标签自己的撤销 / 重做栈（快照栈，每步一个用户动作）；`ok` / `empty` / `error` |
| `save(tabId)` | invoke | `Document.save()`，返回写了哪些文件、吸收了几处外部改动、失败时一句话 + 一个 code |
| `review(tabId)` | invoke | 保存前审阅（内存快照 vs baseline，不读盘、不写盘） |
| `resolveMerge(tabId, choices)` | invoke | 冲突面板的逐项选边；漏选一个结果不等的单元就报错，一个字节都不写 |
| `resolveReload(tabId)` | invoke | 冲突面板的「重新加载（丢弃本地）」 |
| `resolveKeepMine(tabId)` | invoke | 冲突面板的「保留本地（覆盖磁盘）」 |
| `importXlsx()` | invoke | 只选不写：挑 xlsx + 目标父目录，返回 `{ sourceFile, parentDir, name }` 计划 |
| `importConfirm(request)` | invoke | 写一棵新目录并在当前窗口**开新标签**；返回 `tabId` + 丢弃摘要，或 `code` + 一句人话 |
| `getImportReport(tabId)` | invoke | 这个标签是导入出来的就给一次丢弃报告（取完即删），否则 `null` |
| `exportXlsx(tabId)` | invoke | 脏先存 → 跑 check → 选目标 → 从**快照**导；已存在默认拒绝 |
| `getUpdateState()` | invoke | 当前更新状态（窗口挂载时拉一次） |
| `checkForUpdates()` | invoke | 检查更新（检查中 / 下载中重复点不会发第二个请求） |
| `downloadUpdate()` | invoke | 下载已发现的更新（只有 Windows / Linux 的 auto 路有） |
| `installUpdate()` | invoke | 立即重启安装：主进程先过所有标签的脏闸（三选一，保存失败中止），**用户点才走**，不自动重启 |
| `openUpdateReleasePage()` | invoke | 打开 Release 页（macOS 手动路） |
| `__setUpdateState(state)` | invoke | **仅 e2e（`SHEETDOWN_E2E=1`）**：把假状态注入同一个更新控制器；产品模式不暴露 |
| `getSettings()` | invoke | 设置页的事实：`{ autoSave, theme, locale, version }`（工作区仍走 `getWorkspace()`） |
| `setAutoSave(enabled)` | invoke | 自动保存立即生效、重建菜单、原子写 `settings.json`；返回新事实 |
| `setTheme(theme)` | invoke | 与菜单同一条路径（重建菜单 + 推给所有窗口 + 落盘）；返回新事实 |
| `setLocale(locale)` | invoke | 与菜单同一条路径（重建菜单 + 推给所有窗口 + 落盘）；返回新事实 |
| `onTabsChanged(cb)` | 推送 | 标签栏变化（打开 / 关闭 / 切换 / 脏标记变化） |
| `onSnapshotChanged(cb)` | 推送 | **活动标签**的新快照，载荷是 `{ tabId, snapshot }`（后台标签不推，切回来时再发） |
| `onNotice(cb)` | 推送 | 菜单触发的保存 / 导出 / 导入结果的**一句话**（渲染层没接返回值时靠它） |
| `onImportPlan(cb)` | 推送 | 菜单发起的导入：主进程选好文件与父目录，让渲染层弹"改目录名" |
| `onSaveConflict(cb)` | 推送 | 菜单发起的保存撞上冲突：面板由推送打开 |
| `onUpdateStateChanged(cb)` | 推送 | 检查中 / 有新版 / 下载进度 / 就绪 / 失败 / 无新版 |

频道名见 `src/shared/ipc.ts`（`sheetdown:get-tabs` / `:switch-tab` / `:close-tab` / `:get-snapshot` /
`:new-workbook` / `:open` / `:drop-open` / `:e2e-dropped-paths` / `:e2e-set-update-state` / `:e2e-mode` / `:reload` / `:apply` / `:undo` / `:redo` / `:save` / `:review` /
`:import-xlsx` / `:import-confirm` / `:import-report` / `:export-xlsx` / `:tabs-changed` /
`:snapshot-changed` / `:notice` / `:import-plan` / `:save-conflict` / `:update-get-state` /
`:update-check` / `:update-download` / `:update-install` / `:update-open-release-page` /
`:update-state-changed` / `:settings-get` / `:settings-set-auto-save` / `:settings-set-locale`）。

## 窗口与标签

- **一个窗口一个标签栏**：打开 / 导入 / 新建都在当前窗口开标签（或激活已打开的那个），不再另开窗口。
  同一个目录（绝对路径）永远只有一个标签——再"打开"只激活它，不重复加载、不丢它的未保存改动。
- 主进程持有 `Map<tabId, WorkbookSession>`，加上每个窗口的标签顺序与活动标签；**没有"当前会话"**。
  菜单 / 快捷键 / 「视图」菜单的 enabled 判据全部读**活动标签**（`setViewState` 也带 `tabId`）。
- 窗口标题跟活动标签：`<workbook 目录名> — Sheetdown`，有未保存改动时多一个 ` •`（唯一来源是
  该会话的 `dirtyUnits()`）。标签栏里每个脏标签自己带点，后台标签脏不改窗口标题。
- 菜单分「文件」「编辑」「视图」三组：新建 workbook…（CmdOrCtrl+N）、打开 workbook…（CmdOrCtrl+O）、
  导入 xlsx…、导出 xlsx…、保存（CmdOrCtrl+S）、审阅改动…、重新加载（CmdOrCtrl+R）、设置…（CmdOrCtrl+,）、退出；
  编辑菜单有撤销 / 重做（快捷键由渲染层捕获：`Ctrl/Cmd+Z`、`Ctrl/Cmd+Shift+Z`、`Ctrl/Cmd+Y`）；
  视图菜单的「键盘快捷键」（`F1`）打开从命令元数据生成的快捷键一览。
  标题与快捷键元数据来自 `src/shared/commands.ts`，与渲染层的快捷键是同一份元数据。
- 切标签复用"换表"那条整份重建路径（`projectionKey` 带 workbook 目录）：不发事务、不改 dirty、
  不进撤销栈；切回来恢复该标签的选区左上格与筛选条件（渲染层按 `tabId` 存视图状态）。
- **脏守卫看全部标签**：关单个标签只问那一个；关窗口 / 退出把所有脏标签列进**同一个**确认框
  （`A（3 处）、B（1 处）`），取消则一个标签都不关。重新加载只作用于活动标签。
- 标题只由主进程设置：`page-title-updated` 被拦掉，渲染层的 `<title>` 不会把窗口标题盖回 "Sheetdown"。

## 开发

```bash
# 仓库根目录
npm install          # 首次会下载 Electron 二进制（约 100MB）
npm run dev          # 构建 packages + 启动 electron-vite dev（渲染层有 HMR）
npm run build        # 全部 workspace 的构建，产物在 apps/desktop/out
npm run e2e          # 构建 + 跑 Playwright 的 Electron e2e
```

只构建壳：`npm run build --workspace @sheetdown/desktop`（需要 `packages/*/dist` 已存在，
因为主进程把 `@sheetdown/*` 打进包里之前要先有它们）。

国内网络拉不下 Electron 时用镜像（`e2e:packaged` 为另一个 mac arch 下载 Electron 时也读它）：

```bash
ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ node node_modules/electron/install.js
```

## 打包

```bash
npm run dist:win     # → apps/desktop/release/Sheetdown-<version>-setup-x64.exe + ...-win.zip
npm run pack         # → apps/desktop/release/win-unpacked/（不压缩）
npm run e2e:packaged # 打包 → 解 zip / AppImage / dmg → 用解出来的可执行文件跑 packaged.test.mjs
```

打包进产物的只有 `out/`（主进程 / preload / 渲染层）与一个没有 dependencies 的 `package.json`：
`@sheetdown/*`、exceljs / jszip 与 `electron-updater` 在 `electron.vite.config.ts` 里已经打进
`out/main/index.js`，所以运行时不需要任何 `node_modules`，asar 也不需要 `asarUnpack`。主进程所有路径从
`__dirname` 或 `process.resourcesPath` 推，不依赖 `process.cwd()`（打包后它的值是用户启动的位置）。
`electron-builder.yml` 的 `publish` 段只用来生成 `app-update.yml` / `latest*.yml`；所有本地 dist 脚本
都带 `--publish never`，上传只发生在 `.github/workflows/release.yml`。

macOS 一次产 **arm64 + x64** 两份 dmg：`electronDist` 只指向当前机器那一份，另一个 arch 由
`scripts/e2e-packaged.mjs` 用 `@electron/get` 下 zip 再通过 `--config.electronDist=<zip>` 指过去。
冒烟按 `<version>-mac-<host arch>.dmg` 确定性选文件，不拿"最新那个"。
细节、发版、未签名提示与手工验证步骤见 [docs/build.md](../../docs/build.md)。

## 更新

`src/main/updater.ts` 是纯状态机与平台门（单测在这里，不依赖网络）；`src/main/update-runtime.ts`
才接 electron-updater / GitHub API / `shell.openExternal`。主进程是唯一持有者，渲染层只发
`sheetdown:update-*` 命令、看推送状态。`src/shared/updater.ts` 放 release notes 的提取与摘要
（前 3 行、最多 2000 字符；空 / 缺失一律 `null`，界面显示「本次更新没有提供说明」，不编造）。

- Windows（NSIS）与 Linux（AppImage，且 `APPIMAGE` 存在）：检查 → 下载（带进度）→ 用户点「立即重启安装」。
- 有新版时侧栏面板最上方先显示更新说明摘要与「查看全文」；全文弹窗可滚动、可复制。
- 「立即重启安装」前有主进程脏闸（`src/main/install-gate.ts`）：检查**所有标签**（跨窗口）的未保存改动，
  有三选一「保存并重启 / 不保存直接重启 / 取消」；任一保存失败立即中止安装并在面板说明原因。
  没有脏标签则直接进入安装流程；不会自动重启。
- macOS：不启用 electron-updater（未签名 → Squirrel.Mac 拒绝）；检查到新版只打开 Release 页
  （notes 取 GitHub Releases API 的 `body`）。
- 开发态 / 未打包 / 非 AppImage 的 Linux：没有入口，渲染层显示一句原因。
- 不自动检查、不自动下载、不自动安装（`autoDownload = false` / `autoInstallOnAppQuit = false`）、不自动重启。
- 真实下载与安装尚未在真实 Release 上验证（暂不发版）；e2e 在 `SHEETDOWN_E2E=1` 下用
  `__setUpdateState` 注入假状态、用探针断言 `quitAndInstall` 调用次数。详见 [docs/build.md](../../docs/build.md)。

## 手动验证

1. `npm run dev`，出现空状态「还没有打开 workbook」。
2. `Ctrl/Cmd+O` 选一个 workbook 目录（仓库里没有现成的，可以先 `sd init` 造一个，
   或跑一次 `npm run e2e` 看它现造的 fixture 长什么样）。
3. 侧栏应列出所有 sheet（`order` 优先、没有 order 的按目录名码元序）；点一张切一张。
4. 底部诊断区显示 `checkWorkbook` 的原样结果：级别、code、位置、消息。
5. 在网格上点格子改一个值→ 侧栏出现「未保存 N 处」、标题出现 ` •`。
6. `Ctrl/Cmd+S`（或菜单「保存」）→ 状态栏报出写了哪些文件、标记消失；用编辑器看 `data.tsv`，
   只有那一行的字节变了（行尾、BOM、其他行原样）。
7. 再改一格后菜单「重新加载」或 `Ctrl/Cmd+R` → 弹确认框，取消则磁盘不变。
8. 重复打开同一个目录应聚焦已有窗口。
9. 侧栏「导入 xlsx…」选一只 xlsx → 选父目录 → 改/确认目录名 → 导入写进一棵新目录并**新开窗口**；
   被丢弃的东西在诊断区有一行摘要（如"合并单元格 1 处"），点「查看详情」才展开完整列表。
10. 在导入出来的表里改一格、不保存就点「导出 xlsx…」→ 先问「保存并导出」；取消则不生成任何文件。
11. 确认保存后 → 选目标文件（默认同级 `目录名.xlsx`）；目标已存在会先问，选取消则原文件字节不变。
12. 点列标选中整列 → 右键「隐藏列」（或 `Ctrl/Cmd+0`）→ 列消失了，但格子坐标没变（`B2` 还是 `B2`）；
    工具栏下面出现「已隐藏 列 B · 显示」，点它把列放回来。保存后 `style.css` 里是 `B:B { hidden }`
    与 `B:B { hidden: false }`。
13. 把鼠标放到列标的右边线（光标变成横向双箭头）拖一下：拖动过程中宽度**不变**（只有一根幽灵线），
    松手那一刻才变；状态栏报「已把 B:B 的列宽设为 158px」，保存后 `style.css` 多一条 `B:B { width: 158 }`。
    拖到 5px 会被钳到 12px；拖动中按 `Esc` 松手，宽度回到原值且什么都不写。行高同理（行号下边线）。
14. 侧栏里的更新入口：`npm run dev` 下应显示「开发版不检查更新」；打包后的 Windows 安装版
    应显示「检查更新」。点它需要网络与一个**已发布**的 Release，才算真的验过（这一轮没有）。
    更新说明（摘要 / 查看全文 / 无说明提示）与「立即重启安装」前的脏闸三选一、保存失败中止
    由单测与 e2e（`SHEETDOWN_E2E=1` 注入假状态）覆盖；真实下载与安装仍未验。
15. 空状态点「新建 workbook…」或 `Ctrl/Cmd+N` → 选一个不存在的目录名（默认 `untitled`）→
    窗口换成新 workbook、提示"还没有表"；磁盘上只有 `index.sd`（内容 `version = 2`）。
    再试一次选一个非空目录 → 明确报错、那个目录一个字节都不动。
16. 左侧「新建表」→ 得到 `Sheet1`（未保存 1 处）；直接点 A1 敲字、再点 B1 敲字 → `Ctrl/Cmd+S` →
    磁盘上 `Sheet1/data.tsv` 就是这两格。空表在网格里至少画一格，所以不用先加行。
17. 右键 `Sheet1` →「重命名」改成 `inventory` → 未保存 2 处、保存后目录名真的变了；
    再右键 →「删除」→ 确认框写明"移到 .trash/，保存后生效"→ 保存后原目录消失，
    workbook 下的 `.trash/` 里有 `inventory-<时间戳>/`。

## xlsx 导入：共享公式与数组公式

- **共享公式**：Excel 把向下 / 向右拖出来的公式存成 1 个主格（`<f t="shared" ref=…>`）加若干从属格
  （`<f t="shared" si=…/>`）。导入时从属格的公式 = 主格公式，按「主格 → 从属格」的偏移用
  `@sheetdown/codec` 的 `rewriteFormulaForFill` 重写相对引用；`$A$1` 这类绝对引用不动，区间两端各自按
  自己的 `$` 跟着走。每个从属格在 `formula.tsv` 里有一条普通公式（语法不变、格式不动），主格原文保留。
  展开范围只看真正带从属标记的格子，不拿主格的 `ref` 当范围（`ref` 可能过宽或过期）。
- **展开不了就明确丢弃**：主格公式用了扫描器不认识的写法（如 `INDIRECT`、外部工作簿引用、命名区域），
  或者从属格拿不到主格时，不写公式（绝不写 `=undefined`），缓存值照常保留，丢弃报告报 `共享公式`
  （条数 + 首个位置）。`sd import` 与桌面端导入面板都会显示这一条。
- **数组公式**：`shareType: 'array'` 的公式语义是整块求值，不按偏移展开；公式明确丢弃，缓存值照常保留，
  丢弃报告报 `数组公式`（条数 + 首个位置）。
- **未验证 / 不做**：跨工作表共享公式（主格与从属格不在同一张表）与动态数组未验证；导出只写普通公式，
  不重建共享公式关系。`DiscardFeature` 新增的 `共享公式` / `数组公式` 已补齐中英词表。

## 已知边界

- **新建 workbook 不覆盖、只走 `writeWorkbook`**：目标不存在就建、存在且空允许、非空或是一个文件
  就拒且零写入；`index.sd` 的字节不在桌面壳里手写。新建出来是 **0 张表**，要接着「新建表」。
- **sheet 的新建 / 改名 / 删除是事务，不是磁盘动作**：进 dirty，`Ctrl/Cmd+S` 才落盘。
  删除可 `Ctrl/Cmd+Z` 撤回（主进程唯一快照栈保留被删内容快照）；已保存的删除原目录在 `.trash/`，
  撤销后再保存会把目录与文件建回来。
- **样式编辑只有一条通道**：工具栏按钮 / 命令注册表 → `selectorForCells` → `style.set`；
  取消值是 `bold: false` / `size: auto` / `color: none` / `align: auto`，不是删规则。
  Univer 自带的工具栏与样式快捷键被关掉 / 拦截，避免改到它自己的模型而丢失事务。
- **隐藏行列也只有一条通道**：右键菜单 / 快捷键 → `style.set` `B:C { hidden }`，取消隐藏写 `hidden: false`。
  Univer 自带的隐藏 / 显示命令被注销；被隐藏的列宽为 0、点不到，所以工具栏下面有“已隐藏”提示条，
  点一下先选中那个范围再取消隐藏。
- **列宽 / 行高拖拽用手柄，不叠热区**：手柄、幽灵线、光标都是引擎的；引擎松手时丢出的那条 delta 命令被接管，
  拖拽期间 0 事务，松手才一笔 `style.set`。列宽钳到 12px 下限，行高拒绝 `<= 0`，拖回原位不发事务。
- **统一撤销 / 重做（ADR-012）**：主进程持有唯一的快照栈（`src/main/history.ts`，条数 100 /
  估算 64 MiB 上限），引擎自带 undo 栈禁用并始终保持空；每个用户动作都能 `Ctrl/Cmd+Z` 撤回，
  `Ctrl/Cmd+Shift+Z` / `Ctrl/Cmd+Y` 重做；普通保存不清历史，重载 / 换 workbook / 冲突解决 /
  外部改动吸收清空历史（见 `docs/design/undo.md`）。
- **数字一律按字面量呈现**（`001` 不会被吃成 `1`），数字格式随下一轮做。
- 渲染层不碰 fs、不 import `node:*`，也不解析 `data.tsv` / `style.css`（见 `apps/ui/README.md`）。
- **公式不产生事务**（下一轮）：用户敲 `=…` 会被拦下并提示，不会写成文本。
- **冲突三选在渲染层，主进程只给清单**：冲突时 `save()` 一个字节不写，主进程推
  `{ file, files, units }`（每项带 base / ours / theirs 与 `unitKey()` 的键）；`resolveMerge()` 漏选一个边就抛、
  同样不写盘，`resolveReload()` / `resolveKeepMine()` 是另两个出口。面板的选边状态、灰按钮、二次确认都在 UI。
- **导出只认快照**：`exportBytesFromSnapshot(session.document.snapshot())`，不重读盘。脏的时候先存，
  存不下去就中止导出——绝不退回"导盘上那份旧内容"。
- **导入不覆盖、不留半成品**：目标已存在且非空就拒（提示换名）；容量守卫 / 非法 sheet 名整份拒绝，
  失败时连临时目录一起清掉。
- **拖放打开（ADR-026）**：从系统拖进窗口的 `index.sd` 目录或 `index.sd` 走同一条 `openDir`（去重、记最近）；
  工作区里没有 `index.sd` 的目录只提示「这是一个目录，不是 workbook」，区外提示「这个目录里没有 workbook」；
  普通文件点名拒绝；多路径只取第一个可打开项、最多检查 20 个；渲染层只显示 `pointer-events: none` 的「松开打开」覆盖层并收集 `File` 路径，分类在主进程。
  e2e 专用 `openDroppedPaths` 只在 `SHEETDOWN_E2E=1` 时暴露（设计见 `docs/design/workspace.md` §13）。
- **外部改动主动检测（ADR-024）**：对打开的 workbook 只读监听受管文件（300ms 防抖，窗口聚焦补检）；
  干净前台标签自动重新加载并提示，后台标签只打标记，脏标签永不自动加载、只提示「磁盘内容也变了」
  （保存仍走冲突三选）。横幅「查看差异」给左右并排的行级 diff（变更块上下各 3 行上下文，只读、不产生事务）。
  自己保存前后暂停监听并刷新基线指纹，不会误报。
- **macOS 没有自动更新**：未签名 → Squirrel.Mac 拒绝，应用内只打开 Release 页（ADR-007）。
- **Windows 免安装 zip 也会看到更新入口**：gate 分不出安装版与 zip；更新走 NSIS 安装器，
  可能另装一份到默认目录。想用自动更新请装 NSIS 安装版。
- **更新不会自动做任何事**：不轮询、不自动下载、不自动安装、不自动重启；每一步都要用户点。
