# apps/desktop — 桌面壳

Electron 主进程 + preload。这一刀是**只读**的：打开一个 workbook、把快照交给渲染层、重载、
退出。没有编辑、没有保存、没有导入导出、没有多标签。

```
apps/desktop/
  electron.vite.config.ts   # main / preload / renderer 三个入口；renderer 的源码在 ../ui
  src/main/index.ts         # 窗口、菜单、IPC、会话
  src/main/dialogs.ts       # Dialogs 端口（选目录）
  src/main/session.ts       # 磁盘 → 快照 + check + 列宽
  src/preload/index.ts      # contextBridge 暴露的全部能力
  src/shared/ipc.ts         # IPC 频道与纯 JSON 快照类型（渲染层也 import 这一份）
  src/shared/commands.ts    # 命令注册表的元数据（id / title / shortcut / enabled）
  e2e/                      # Playwright + Electron 的 e2e 与它现造的 fixture
```

## 端口

- **Storage**：直接复用 `@sheetdown/workbook` 的 `createFileSystemStorage()`，不另写一套 fs 实现。
  它是唯一碰盘的地方（原子替换已在包内实现）。
- **Dialogs**：一个方法 `pickWorkbookDir(parent)`，`dialog.showOpenDialog({ properties: ['openDirectory'] })`。
  e2e 在主进程里把它换掉，业务代码没有为测试长分支。

## IPC 面

preload 只暴露这四个方法（`window.sheetdown`），没有 `ipcRenderer` 本体、没有 fs：

| 方法 | 方向 | 说明 |
| --- | --- | --- |
| `getSnapshot()` | invoke | 拉当前窗口的快照；没有 workbook 返回 `null` |
| `open()` | invoke | 弹目录框并打开；返回 `ok` / `canceled` / `error` |
| `reload()` | invoke | 重读同一个目录，整份换掉快照 |
| `onSnapshotChanged(cb)` | 推送 | 菜单 / 快捷键 / 打开完成之后主进程推快照 |

频道名见 `src/shared/ipc.ts`（`sheetdown:get-snapshot` / `:open` / `:reload` / `:snapshot-changed`）。

## 窗口

- **一个窗口一个 workbook**。同名（同绝对路径）重复打开 = 聚焦已有窗口，不新开、不做标签页。
- 窗口标题是 `<workbook 目录名> — Sheetdown`。
- 菜单只有三项：打开 workbook…（CmdOrCtrl+O）、重新加载（CmdOrCtrl+R）、退出。
  前两项的标题与快捷键来自 `src/shared/commands.ts`，与渲染层的快捷键是同一份元数据；
  "重新加载"在没打开 workbook 时是灰的。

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

## 手动验证

1. `npm run dev`，出现空状态「还没有打开 workbook」。
2. `Ctrl/Cmd+O` 选一个 workbook 目录（仓库里没有现成的，可以先 `sd init` 造一个，
   或跑一次 `npm run e2e` 看它现造的 fixture 长什么样）。
3. 侧栏应列出所有 sheet（`order` 优先、没有 order 的按目录名码元序）；点一张切一张。
4. 底部诊断区显示 `checkWorkbook` 的原样结果：级别、code、位置、消息。
5. 在网格上点格子、敲字——值不应该变（只读）。
6. 菜单「重新加载」或 `Ctrl/Cmd+R` 重读磁盘；重复打开同一个目录应聚焦已有窗口。

## 已知边界

- **样式不渲染**（下一轮）：网格上只有值和列宽。列宽由主进程用 codec 解析 `style.css` 后算成
  数字给渲染层，渲染层不解析样式。
- **数字一律按字面量呈现**（`001` 不会被吃成 `1`），数字类型 / 数字格式随样式一起做。
- 渲染层不碰 fs、不 import `node:*`，也不解析 `data.tsv` / `style.css`（见 `apps/ui/README.md`）。
- 没有 watcher：磁盘变了不会提示，要手动「重新加载」。
