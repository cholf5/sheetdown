# apps/desktop — 桌面壳

Electron 主进程 + preload。打开 / 重载 / 提交事务 / 保存 / 退出。唯一写盘的地方就在这里：
渲染层交上来的 `Transaction` 进 `Document.apply`，`save()` 也只在主进程调用。
没有导入导出、没有多标签、没有冲突三选 UI。

```
apps/desktop/
  electron.vite.config.ts   # main / preload / renderer 三个入口；renderer 的源码在 ../ui
  src/main/index.ts         # 窗口、菜单、IPC、会话
  src/main/dialogs.ts       # Dialogs 端口（选目录 / 有未保存改动时确认）
  src/main/session.ts       # 磁盘 → 快照 + check + 列宽；事务 / 保存后的载荷刷新
  src/preload/index.ts      # contextBridge 暴露的全部能力
  src/shared/ipc.ts         # IPC 频道与纯 JSON 快照类型（渲染层也 import 这一份）
  src/shared/commands.ts    # 命令注册表的元数据（id / title / shortcut / enabled）
  e2e/                      # Playwright + Electron 的 e2e 与它现造的 fixture
```

## 端口

- **Storage**：直接复用 `@sheetdown/workbook` 的 `createFileSystemStorage()`，不另写一套 fs 实现。
  它是唯一碰盘的地方（原子替换已在包内实现）。
- **Dialogs**：两个方法。`pickWorkbookDir(parent)` 走 `dialog.showOpenDialog({ properties: ['openDirectory'] })`；
  `confirmDiscard(parent, message)` 走**同步**的 `dialog.showMessageBoxSync`（关窗必须在同一个 tick 里决定拦不拦）。
  e2e 在主进程里把它们换掉，业务代码没有为测试长分支。

## IPC 面

preload 只暴露这七个方法（`window.sheetdown`），没有 `ipcRenderer` 本体、没有 fs：

| 方法 | 方向 | 说明 |
| --- | --- | --- |
| `getSnapshot()` | invoke | 拉当前窗口的快照；没有 workbook 返回 `null` |
| `open()` | invoke | 弹目录框并打开；返回 `ok` / `canceled` / `error` |
| `reload()` | invoke | 重读同一个目录，整份换掉快照；有未保存改动先问一句 |
| `apply(transaction)` | invoke | 一笔事务（一次用户动作）→ `ok` / `rejected` / `error` |
| `save()` | invoke | `Document.save()`，返回写了哪些文件、吸收了几处外部改动、失败时一句话 + 一个 code |
| `onSnapshotChanged(cb)` | 推送 | 菜单 / 快捷键 / 事务 / 保存之后主进程推快照 |
| `onNotice(cb)` | 推送 | 菜单触发的保存结果的**一句话**（渲染层没接返回值时靠它） |

频道名见 `src/shared/ipc.ts`（`sheetdown:get-snapshot` / `:open` / `:reload` / `:apply` / `:save` /
`:snapshot-changed` / `:notice`）。

## 窗口

- **一个窗口一个 workbook**。同名（同绝对路径）重复打开 = 聚焦已有窗口，不新开、不做标签页。
- 窗口标题是 `<workbook 目录名> — Sheetdown`；有未保存改动时多一个 ` •`（唯一来源是 `dirtyUnits()`）。
- 菜单四项：打开 workbook…（CmdOrCtrl+O）、保存（CmdOrCtrl+S）、重新加载（CmdOrCtrl+R）、退出。
  标题与快捷键来自 `src/shared/commands.ts`，与渲染层的快捷键是同一份元数据；
  "重新加载"在没打开 workbook 时是灰的，"保存"还要求有未保存改动。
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

## 已知边界

- **样式编辑只有一条通道**：工具栏按钮 / 命令注册表 → `selectorForCells` → `style.set`；
  取消值是 `bold: false` / `size: auto` / `color: none` / `align: auto`，不是删规则。
  Univer 自带的工具栏与样式快捷键被关掉 / 拦截，避免改到它自己的模型而丢失事务。
- **撤销只覆盖单元格值**：样式改动目前不可撤销（Document 不做 undo，样式也不进 Univer 命令层）。
- **数字一律按字面量呈现**（`001` 不会被吃成 `1`），数字格式随下一轮做。
- 渲染层不碰 fs、不 import `node:*`，也不解析 `data.tsv` / `style.css`（见 `apps/ui/README.md`）。
- **公式不产生事务**（下一轮）：用户敲 `=…` 会被拦下并提示，不会写成文本。
- **冲突不做三选 UI**：`save()` 撞上冲突只提示"文件被外部修改，请重新打开或稍后处理"。
- 没有 watcher：磁盘变了不会提示，要手动「重新加载」。
