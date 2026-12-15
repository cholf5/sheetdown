# apps/desktop — 桌面壳

Electron 主进程 + preload。打开 / 重载 / 导入 / 导出 / 提交事务 / 保存 / 退出。唯一写盘的地方就在这里：
渲染层交上来的 `Transaction` 进 `Document.apply`，`save()`、`writeWorkbook`（导入）与目标 xlsx
（导出）也只在主进程调用。没有多标签；保存冲突走渲染层的三选面板（`IPC.saveConflict` 推送 +
`resolveMerge` / `resolveReload` / `resolveKeepMine` 三个出口）。

```
apps/desktop/
  electron.vite.config.ts   # main / preload / renderer 三个入口；renderer 的源码在 ../ui
  src/main/index.ts         # 窗口、菜单、IPC、会话
  src/main/dialogs.ts       # Dialogs 端口（选目录 / 选 xlsx / 三个确认框）
  src/main/session.ts       # 磁盘 → 快照 + check + 列宽；事务 / 保存后的载荷刷新
  src/main/import-xlsx.ts   # 导入的非 UI 部分：目录名校验、丢弃摘要聚合、写新目录（不 import electron）
  src/main/export-xlsx.ts   # 导出的非 UI 部分：目标路径建议、check 闸门、快照 → xlsx 字节
  src/preload/index.ts      # contextBridge 暴露的全部能力
  src/shared/ipc.ts         # IPC 频道与纯 JSON 快照类型（渲染层也 import 这一份）
  src/shared/commands.ts    # 命令注册表的元数据（id / title / shortcut / enabled）
  e2e/                      # Playwright + Electron 的 e2e 与它现造的 fixture；packaged.test.mjs 跑打包产物
  electron-builder.yml      # 打包配置：白名单 files、asar、NSIS / dmg / AppImage
  build/                    # 占位图标（icon.ico / icon.png），由 scripts/make-icon.mjs 生成
```

## 端口

- **Storage**：直接复用 `@sheetdown/workbook` 的 `createFileSystemStorage()`，不另写一套 fs 实现。
  它是唯一碰盘的地方（原子替换已在包内实现）。
- **Dialogs**：七个方法。选目录 / 选 xlsx / 选导入的父目录 / 选导出目标，以及三个确认框
  （丢弃改动、先保存再导出、覆盖已存在文件）。确认框走**同步**的 `dialog.showMessageBoxSync`
  （关窗必须在同一个 tick 里决定拦不拦）。e2e 在主进程里把它们换掉，业务代码没有为测试长分支。

## IPC 面

preload 只暴露这九个方法（`window.sheetdown`）与三个订阅，没有 `ipcRenderer` 本体、没有 fs：

| 方法 | 方向 | 说明 |
| --- | --- | --- |
| `getSnapshot()` | invoke | 拉当前窗口的快照；没有 workbook 返回 `null` |
| `open()` | invoke | 弹目录框并打开；返回 `ok` / `canceled` / `error` |
| `reload()` | invoke | 重读同一个目录，整份换掉快照；有未保存改动先问一句 |
| `apply(transaction)` | invoke | 一笔事务（一次用户动作）→ `ok` / `rejected` / `error` |
| `save()` | invoke | `Document.save()`，返回写了哪些文件、吸收了几处外部改动、失败时一句话 + 一个 code |
| `importXlsx()` | invoke | 只选不写：挑 xlsx + 目标父目录，返回 `{ sourceFile, parentDir, name }` 计划 |
| `importConfirm(request)` | invoke | 写一棵新目录并在**新窗口**打开；返回丢弃摘要，或 `code` + 一句人话 |
| `getImportReport()` | invoke | 这个窗口是导入出来的就给一次丢弃报告（取完即删），否则 `null` |
| `exportXlsx()` | invoke | 脏先存 → 跑 check → 选目标 → 从**快照**导；已存在默认拒绝 |
| `onSnapshotChanged(cb)` | 推送 | 菜单 / 快捷键 / 事务 / 保存之后主进程推快照 |
| `onNotice(cb)` | 推送 | 菜单触发的保存 / 导出 / 导入结果的**一句话**（渲染层没接返回值时靠它） |
| `onImportPlan(cb)` | 推送 | 菜单发起的导入：主进程选好文件与父目录，让渲染层弹"改目录名" |

频道名见 `src/shared/ipc.ts`（`sheetdown:get-snapshot` / `:open` / `:reload` / `:apply` / `:save` /
`:import-xlsx` / `:import-confirm` / `:import-report` / `:export-xlsx` / `:snapshot-changed` /
`:notice` / `:import-plan`）。

## 窗口

- **一个窗口一个 workbook**。同名（同绝对路径）重复打开 = 聚焦已有窗口，不新开、不做标签页。
- 窗口标题是 `<workbook 目录名> — Sheetdown`；有未保存改动时多一个 ` •`（唯一来源是 `dirtyUnits()`）。
- 菜单六项：打开 workbook…（CmdOrCtrl+O）、导入 xlsx…、导出 xlsx…、保存（CmdOrCtrl+S）、
  重新加载（CmdOrCtrl+R）、退出。标题与快捷键来自 `src/shared/commands.ts`，与渲染层的快捷键是同一份元数据；
  "重新加载"在没打开 workbook 时是灰的，"保存"还要求有未保存改动，"导出"只要求有 workbook。
- **导入永远开新窗口**：当前窗口的 workbook 不 bind、不 reload、不动快照。新窗口走同一条
  `loadSession` / `bind` / `publish`，所以标题、侧栏、诊断与普通打开完全一致。
- 标题只由会话快照决定：`page-title-updated` 被拦掉，渲染层的 `<title>` 不会把窗口标题盖回 "Sheetdown"。
- **有未保存改动就拦一下**：关窗与重新加载都先问"确定丢掉吗"，选取消就什么都不做。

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

国内网络拉不下 Electron 时用镜像：

```bash
ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ node node_modules/electron/install.js
```

## 打包

```bash
npm run dist:win     # → apps/desktop/release/Sheetdown-<version>-setup-x64.exe + ...-win.zip
npm run pack         # → apps/desktop/release/win-unpacked/（不压缩）
npm run e2e:packaged # 打包 → 解 zip → 用解出来的 exe 跑 packaged.test.mjs
```

打包进产物的只有 `out/`（主进程 / preload / 渲染层）与一个没有 dependencies 的 `package.json`：
`@sheetdown/*` 与 exceljs / jszip 在 `electron.vite.config.ts` 里已经打进 `out/main/index.js`，
所以运行时不需要任何 `node_modules`，asar 也不需要 `asarUnpack`。主进程所有路径从 `__dirname` 推，
不依赖 `process.cwd()`（打包后它的值是用户启动的位置）。细节、未签名提示与手工验证步骤见
[docs/build.md](../../docs/build.md)。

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

## 已知边界

- **样式编辑只有一条通道**：工具栏按钮 / 命令注册表 → `selectorForCells` → `style.set`；
  取消值是 `bold: false` / `size: auto` / `color: none` / `align: auto`，不是删规则。
  Univer 自带的工具栏与样式快捷键被关掉 / 拦截，避免改到它自己的模型而丢失事务。
- **隐藏行列也只有一条通道**：右键菜单 / 快捷键 → `style.set` `B:C { hidden }`，取消隐藏写 `hidden: false`。
  Univer 自带的隐藏 / 显示命令被注销；被隐藏的列宽为 0、点不到，所以工具栏下面有“已隐藏”提示条，
  点一下先选中那个范围再取消隐藏。
- **列宽 / 行高拖拽用手柄，不叠热区**：手柄、幽灵线、光标都是引擎的；引擎松手时丢出的那条 delta 命令被接管，
  拖拽期间 0 事务，松手才一笔 `style.set`。列宽钳到 12px 下限，行高拒绝 `<= 0`，拖回原位不发事务。
- **撤销只覆盖单元格值**：样式改动目前不可撤销（Document 不做 undo，样式也不进 Univer 命令层）。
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
- 没有 watcher：磁盘变了不会提示，要手动「重新加载」。
