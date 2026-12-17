# 打包与发版

**当前版本 `0.1.0-alpha.1`，已于 2026-12-18 发布（tag `v0.1.0-alpha.1`，pre-release）。** 这一轮把"本机能装、能跑、能验"扩到了发版管线：
tag 会触发 `release.yml`，三个平台各自构建、用**真产物**跑冒烟，再上传到一个 draft Release；
Windows 与 Linux 接上了 electron-updater。第一次发版已经完成：tag 已推，draft 经人工核验后已 Publish 为 pre-release。
没有代码签名与公证（见 [ADR-007](decisions.md)），这是用户拍定的事实，不是待办。

打包是可复现的动作：`npm run dist:win` 产出一个 NSIS 安装包与一个免安装 zip，
`npm run e2e:packaged` 会把当前平台的正式产物（win: zip / linux: AppImage / mac: dmg）取出可执行文件跑一遍冒烟。
没有任何一步需要 token 或证书。

## 命令

| 命令 | 作用 |
| --- | --- |
| `npm run icon` | 重新生成占位图标（`apps/desktop/build/icon.ico` / `icon.png`） |
| `npm run check:release-version` | 打印 `apps/desktop/package.json` 的 version；带 `--tag v...` 时做一致性检查 |
| `npm run pack` | 只产 `apps/desktop/release/win-unpacked/`（不压缩，供冒烟用） |
| `npm run dist:win` | Windows：`Sheetdown-0.1.0-alpha.1-setup-x64.exe` + `Sheetdown-0.1.0-alpha.1-win.zip` |
| `npm run dist:mac` | macOS：当前机器架构的 `.dmg`（未签名未公证）；两个 arch 由 `e2e:packaged` / 发版工作流产 |
| `npm run dist:linux` | Linux：`.AppImage` |
| `npm run e2e:packaged` | 构建 → 打包（win: nsis+zip / mac: dmg arm64+x64 / linux: AppImage）→ 从产物里取出可执行文件 → **用产物**跑打包冒烟 |

产物全部落在 `apps/desktop/release/`，已 gitignore。版本号只有一个来源：`apps/desktop/package.json`
的 `version`；打包配置里没有第二个版本字面量。

## 发版

`release.yml` 是唯一会写 GitHub Release 的地方。它只认**已经存在的 tag**，不会建 tag。

### tag 与版本号唯一来源

- tag 形状：`v` + `apps/desktop/package.json` 的 `version`，例如 `v0.1.0-alpha.1`。
- 守卫：`scripts/check-release-version.mjs --tag "$TAG"`。**必须恰好相等**——`0.1.0-alpha.1`
  （少 `v`）与 `v0.1.0`（版本不同）都直接非零退出。prepare 与三个 build job 都会跑它。
- 本地也能跑：`node scripts/check-release-version.mjs v0.1.0-alpha.1`；
  不给 tag 时只打印当前版本，不比对。
- 单测在 `scripts/check-release-version.test.mjs`；`ci.yml` 也会用当前 version 组一个 tag 调一次脚本，
  保证三个平台都能跑通。

### 产物清单

| 平台 | 资产 | 自动更新 |
| --- | --- | --- |
| Windows | `*-setup-x64.exe`、`*-win.zip` | NSIS 安装版用 `latest.yml` + `*.exe.blockmap` |
| macOS | `*-mac-arm64.dmg`、`*-mac-x64.dmg` | **没有**（未签名，见下） |
| Linux | `*.AppImage` | AppImage 用 `latest-linux.yml` + `*.blockmap` |
| 全部 | `SHA256SUMS` | — |

`latest.yml` / `latest-linux.yml` / `*.blockmap` 是 electron-updater 的元数据，**必须一起进 Release**；
缺了它们，"应用内检查更新"就没有东西可读。release.yml 在上传前会断言 `latest*.yml` 存在，
缺一份就硬失败，不会悄悄少传。

macOS 不产 `latest-mac.yml` 的上传：那一侧不启用 electron-updater，避免给出一个"看起来能更新"的元数据。

### 从 draft 到发布

1. **人推 tag**：`git tag v0.1.0-alpha.1 && git push origin v0.1.0-alpha.1`。
2. `prepare` 先校验版本，再 `gh release create "$TAG" --draft --verify-tag`。
   `--verify-tag` 保证 tag 不存在就失败，绝不让 `gh` 顺手建一个 tag。
3. 三个 build job 并行构建 + 冒烟；成功后各自 `gh release upload` 到**同一个 draft**
   （`--clobber`，重跑不会撞名）。draft 只由 prepare 建一次，三个 job 不会抢着创建。
4. `checksums` 把所有资产下载回来，生成一份 `SHA256SUMS` 再传上去。
5. **人工检查后点 Publish**。工作流不替你发布。

重跑规则：tag 已有 **draft** → 沿用并覆盖同名资产；tag 已经有**已发布** Release → 直接失败，
不改写已发布内容。

已知边界：alpha 版本的 `version` 带预发布段，electron-updater 默认允许预发布通道；
等版本走到稳定版，它只认 GitHub 的 "latest"（非 pre-release）。因此**稳定版发版不要勾 pre-release**。
草稿 Release 对更新检查不可见——必须 Publish。

### 手动试跑

`workflow_dispatch` 带两个输入：

- `tag`（必填）：必须已经存在的 tag；
- `dry_run`：默认 **true**。只构建 + 冒烟，不建 Release、不上传任何资产。

dry run 是第一次发版前的预演路径：它能验版本守卫、三平台构建与冒烟，但**验不了**上传。

### 权限

workflow 默认 `contents: read`。只有 `prepare`、`build`、`checksums` 三个真正需要写 Release 的 job
提到 `contents: write`，用的是 `secrets.GITHUB_TOKEN`，没有 PAT。

### SHA256SUMS

`checksums` 在 Ubuntu 上 `gh release download` 全部资产，`sha256sum -- *` 生成
`<hash>  <文件名>` 的标准格式，再 `gh release upload` 回去。校验：

```bash
sha256sum -c SHA256SUMS
```

Windows 上：`Get-FileHash <文件> -Algorithm SHA256`，与 `SHA256SUMS` 里对应行比对。

## 自动更新

electron-updater **只在两个平台启用**，其余平台连 updater 都不创建：

| 平台 / 形态 | 入口 | 原因 |
| --- | --- | --- |
| Windows 打包版（NSIS） | 检查 → 下载 → 立即重启安装 | NSIS 有成熟的增量更新 |
| Linux AppImage（`process.env.APPIMAGE` 存在） | 检查 → 下载 → 立即重启安装 | AppImage 可原地替换 |
| macOS 打包版 | 检查 → **打开 Release 页** | 未签名 → Squirrel.Mac 拒绝更新，平台事实 |
| Linux 非 AppImage（deb/rpm/解开的目录） | 没有入口 | 没有可替换的单一文件 |
| 开发态 / 未打包 | 没有入口 | updater 在 dev 下本来就不该跑 |

**不自动做任何事**：不轮询、不自动下载、不自动安装、不自动重启。侧栏的「检查更新」是唯一入口；
每一步（检查 / 下载 / 立即重启安装）都由用户点，自动安装也被显式关掉（`autoDownload = false`、
`autoInstallOnAppQuit = false`）。状态只有这几种：检查中、有新版本、下载中（百分比 +
已传 / 总量 + 速度）、已就绪、失败（可重试）；没有新版本时只留一句安静的小字。

### 更新说明（release notes）

- **来源**：auto 路的 `UpdateInfo.releaseNotes`（electron-updater 从 `latest.yml` / GitHub Release 拿到的
  那段，见 `GitHubProvider`）；manual 路（macOS）取 GitHub Releases API 的 `body`。`shared/updater.ts`
  的 `extractReleaseNotes` 统一把 `string | { version, note }[] | null` 收成纯文本或 `null`；
  空串、全空白、`"No content."`、缺字段一律是 `null`，**绝不编造**。
- **面板**：有新版（available / downloading / ready）时，侧栏更新面板最上方先显示摘要——取前 3 行、
  最多 2000 字符（`summarizeReleaseNotes`；截断不拆 UTF-16 代理对），并给「查看全文」按钮。
  全文弹窗可滚动、可复制（走主进程 `copyText` 写系统剪贴板）。
- **无 notes**：显示「本次更新没有提供说明」（中文）/「No release notes were provided for this update.」，
  没有「查看全文」，不拿别处的文字冒充。

### 重启前脏闸

点「立即重启安装」后，主进程在真正调 `quitAndInstall` **之前**检查**所有标签**（跨窗口，全部
`WorkbookSession`）的未保存改动（`apps/desktop/src/main/install-gate.ts`，纯逻辑）：

- **没有脏标签**：不弹框，直接进入安装流程；
- **有脏标签**：原生对话框三选一——「保存并重启」/「不保存直接重启」/「取消」；弹框列出
  每个脏标签的标题与改动数（`A（3 处）、B（1 处）`），默认按钮是保存，`Esc` / 取消是取消。
  - 取消：不调用 `quitAndInstall`，状态保持 `ready`，磁盘零变化；
  - 不保存直接重启：只丢掉这些标签的崩溃草稿（不写盘），随后进入安装；
  - 保存并重启：逐个走与 `Ctrl/Cmd+S` 相同的 `runSave`（同一套 check 闸门 / 冲突检测）；
    **任一保存失败（冲突 / 被诊断拦下 / 写盘失败 / 异常）立即中止安装**，在更新面板显示
    `保存「<标签>」失败，安装已中止：<原因>`，不调用 `quitAndInstall`。已成功保存的标签保持已保存。
- 闸门在等用户点框 / 等保存期间，如果更新状态已经不是 `ready`，不再继续安装。

### 元数据与打包

- `electron-builder.yml` 的 `publish` 段只用来生成 `app-update.yml`（打进 `resources/`）与
  `latest*.yml`；所有本地 dist 脚本与 `e2e-packaged.mjs` 都带 `--publish never`，上传只发生在 release.yml。
- `electron-updater` 是 `apps/desktop` 的 devDependency，被 electron-vite **打进 `out/main/index.js`**
  （`electron.vite.config.ts` 的 externalize 排除表里写着它的名字，防止哪天被挪进 dependencies 后
  变成运行时外部依赖）。asar 里没有 `node_modules`，也没有第二份 updater 源码。
- `app-update.yml` 在 `resources/`（asar 外面），electron-updater 从 `process.resourcesPath` 读它。
  **需要 `asarUnpack` 吗？不需要**——下一节的三条 asar 理由仍然成立；`electron-updater` 是纯 JS，
  没有原生模块、没有子进程、没有 asar 内不可达的路径。
- 主进程是唯一的 updater 持有者；渲染层只通过 IPC（`sheetdown:update-*`）发命令、收状态，
  没有 `require('electron-updater')` 的入口。

### 已知边界（平台事实）

- **Windows 免安装 zip**：gate 分不出"安装版"与"zip 解出来的"，所以 zip 用户也会看到更新。
  更新走的是 NSIS 安装器，可能另装一份到默认目录。想要自动更新，请用安装包。
- **Windows 未签名**：自动更新会运行未签名的 NSIS 安装器，SmartScreen 可能再拦一次。
- **Linux AppImage**：更新需要 AppImage 文件可写；放在只读挂载点会失败，界面会给可重试的 error。
- **macOS**：不启用 electron-updater。应用内检查走 GitHub Releases API（`net.fetch`），
  有新版就 `shell.openExternal` 到 Release 页；API 限流或网络失败会显示可重试的 error。
  未签名 + Squirrel.Mac 拒绝更新，这是 ADR-007 的直接后果，不是"还没做"。
- **通道**：早期版本号带 `-alpha` / `-beta`，electron-updater 默认允许预发布通道；稳定版只认
  GitHub 的 latest（非 pre-release）。

## 产物里有什么

Windows 安装包 **120 MB**、免安装 zip **151 MB**（zip 里 77 个条目，解开约 380 MiB），
其中 `resources/app.asar` **22 MiB**、88 个条目。asar 里只有三样东西：

```
out/main/index.js            主进程（含 @sheetdown/*、exceljs / jszip 与 electron-updater 的 bundle）
out/preload/index.js         preload
out/renderer/                渲染层（index.html + assets）
package.json                 只有 name / version / main，没有任何 dependencies
```

`out/main/index.js` 约 3.0 MB（electron-updater 与 semver 一起打进去）。zip 的 77 个条目里，
除了 asar 就是 Electron 自己的运行时：`Sheetdown.exe`、`*.dll`、`*.pak`、`icudtl.dat`、`locales/*`、
`version`、`vk_swiftshader*` 等。自动更新元数据（`app-update.yml`）在 `resources/` 下，不在 asar 里。

**不进产物的东西**：`src/`、`test/`、`e2e/`（含 fixture）、`docs/`、`spec/`、`node_modules/`、`.git/`、
`tsconfig*.json`、`*.map`。这是白名单（`files: [out/**, package.json]`）而不是黑名单——
以后往仓库里加目录，默认是进不去的。

`npm run e2e:packaged` 会**自动断言这一条**：它把产物的条目全列出来，逐条比对黑名单，命中就报错
（`scripts/e2e-packaged.mjs` 的 `FORBIDDEN` 表）。所以"不小心把源码打进包里"不会靠人眼发现。

两处可以更小，但这一轮没动：

- `resources/default_app.asar`（Electron 自带的空应用桩，几十 KB）仍然在包装里，Electron 运行时并不需要它；
- `locales/*` 有 60 多个语言包，我们只有 zh-CN / en 两套界面。裁剪是下一步的事，不是这一轮的正确性问题。

## asar

**开着。`asarUnpack` 一个都不需要。** 理由不是"应该没问题"，而是三条都能对上：

1. **没有原生模块**：`npmRebuild: false`，`node_modules` 一个字节都不进包（打包日志里那行
   `no node modules returned while searching directories` 就是证据）。asar 里没有 `.node` 文件可解。
   `electron-updater` 是纯 JS，依赖已随主进程 bundle 一起打进去。
2. **没有子进程**：主进程不 `spawn`、不启 worker、不读 `process.execPath` 之外的路径，
   也没有需要外部可执行文件的依赖（`@sheetdown/xlsx` 的 exceljs / jszip 是纯 JS，已经打进 bundle）。
3. **只 `require` 内建模块与 electron 本身**：`out/main/index.js` 里的 `require()` 只有 `node:fs`、
   `node:path`、`crypto`、`stream`、`buffer`、`util`、`events`、`electron`——全在 asar 之外，不存在
   "asar 里 require 不到"的问题。electron-updater 读的 `app-update.yml` 在 `resources/`，也不在 asar 里。

真要加原生模块（比如以后的 watcher），那时才需要 `asarUnpack: ["**/*.node"]`，并且要重新验证
`app.getAppPath()` 的路径——现在先不写一条空的配置假装考虑过。

## 路径：`process.cwd()` 真的不能用

打包后的进程 cwd 是**用户从哪儿启动它就是哪儿**（双击快捷方式是 `C:\Windows\System32`，
从终端启动是终端目录）。所有路径都必须从 `app.getAppPath()` 或 `process.resourcesPath` 推。

**这一轮查过，没有踩到。** 具体查了四处：

| 位置 | 现状 | 结论 |
| --- | --- | --- |
| 主进程 `apps/desktop/src/main/index.ts` | 只用 `__dirname`（preload、`../renderer/index.html`），以及 dev 态的 `ELECTRON_RENDERER_URL` | 安全：`__dirname` 在 asar 里指向 `app.asar/out/main` |
| bundled 的 `packages/*` | 全仓库 `grep process.cwd` **零命中**；Storage 收到的是绝对路径 | 安全 |
| 渲染层资源 | `out/renderer/index.html` 里是 `./assets/...` 相对路径（electron-vite 的 `base` 默认相对） | 安全：`file://` 进 asar 也能解析 |
| e2e 的 `_electron.launch({ cwd: desktopDir })` | 只在测试里，且是"开发态启动仓库"用的 | 不进产物 |

唯一一条"看起来像坑"的是 e2e 里的 `cwd`，它不进包；而打包冒烟（`apps/desktop/e2e/packaged.test.mjs`）
**故意把 cwd 设成系统临时目录**再从产物启动，就是为了让"某天有人偷偷用了 cwd"立刻变红。

## 自动验证：`npm run e2e:packaged`

这不是"打包完再跑一遍开发版"，跑的是**从产物里取出来的那个可执行文件**。三个平台取的都是
真正会发给用户的包，而不是 `--dir` 的未打包目录：

| 平台 | 产物 | 怎么取出来 | 启动的路径 |
| --- | --- | --- | --- |
| Windows | `*-win.zip`（同一次还产 nsis） | PowerShell `ZipFile` 列条目 + 解到临时目录 | `Sheetdown.exe` |
| Linux | `*.AppImage` | AppImage 自带的 `--appimage-extract`（不需要 FUSE） | `squashfs-root/sheetdown` |
| macOS | `*-mac-<host arch>.dmg`（同一次还产另一个 arch） | `hdiutil` 只读挂载 → `cp -R` 出 `.app` → ad-hoc 签名 | `Sheetdown.app/Contents/MacOS/Sheetdown` |

macOS 一次产 **arm64 与 x64 两份 dmg**（未签名意味着 Intel 用户没有别的路）。`electronDist` 只指向
当前机器那一份 Electron，所以脚本对**另一个 arch** 用 `@electron/get` 下载对应 zip，再通过
`--config.electronDist=<zip>` 交给 electron-builder——不这样做，x64 包里会混进 arm64 的二进制。
这条路已经在 CI 的 `package.yml` 真的跑过（macos-latest 的日志里能看到
`electron-v45.7.0-darwin-x64.zip`、`Sheetdown-0.1.0-alpha.1-mac-x64.dmg` 与它的 blockmap）；
本机没有 Intel 机器，所以**没有启动过 x64 那份 dmg**。冒烟只跑本机架构那一份。

dmg 的选择是**确定性的**：按 `<version>-mac-<host arch>.dmg` 精确匹配，不再用"目录里最新的 dmg"。
release/ 里同时躺着两份 dmg 时，随机挑一个会直接挑到跑不了的架构。

取出之前会先断言"不该进去的东西"（`src/`、`test/`、`e2e/`、`node_modules/`、`.git/`、`docs/`、
`spec/`、`tsconfig`、`*.test.mjs`）一个都不在，并且 `resources/app.asar` 在。

然后 `_electron.launch({ executablePath, cwd: <临时目录> })`，断言四件事：
`app.isPackaged === true` 且 `app.getAppPath()` 以 `app.asar` 结尾（真的在 asar 里跑）、
空状态能画出来（preload 没丢）、打开现造 fixture 读到 `B2 = 史莱姆`、改 A2 → `Ctrl/Cmd+S` →
磁盘上**只有那一行变了**（表头与其余行逐字节相同，CRLF 行尾不被洗掉）。

这一条能抓住"开发能跑、打包后白屏"的绝大多数形态：preload 路径错、资源用绝对路径、
asar 里读不到文件、写盘路径依赖 cwd。也能抓住 updater 的 **require 失败**：主进程启动时就会创建
updater backend，bundle 里缺 electron-updater 的话冒烟起不来。抓不住的：安装程序本身的 UI、
快捷方式、卸载残留、以及真正的跨版本更新——那些只能人眼过。

**跳过策略**：`packaged.test.mjs` 只在"不在 CI、且没有指定 `SHEETDOWN_PACKAGED_APP`"时跳过
（开发态 `npm run e2e` 不该因为没打包而红）。**CI 里没有产物就是失败**，另有一条断言句专门
盯这件事——一条永远 SKIP 的测试等于不存在，不能靠人记得它没跑。

### macOS：为什么 CI 里要 ad-hoc 签名

dmg 是 `identity: null` 构建出来的，**对用户来说仍然未签名**，Gatekeeper 行为不变（见下一节）。
但 Apple Silicon 上，完全没有代码签名的可执行文件会被内核直接拒绝（进程被 `SIGKILL`，不是弹窗），
连冒烟都起不来。`scripts/e2e-packaged.mjs` 在挂载出来的只读 dmg 上拷一份 `.app` 到临时目录，
对**这份副本**做 `codesign --force --deep --sign -`，然后再启动。它验证的是 dmg 里的字节，
ad-hoc 签名只绕过 CI 沙箱的 exec 限制，不改变发行语义，也**不是**公证。

## 手工验证：安装 → 启动 → 打开 → 保存

四步，都在真机上做，5 分钟：

1. **安装**：双击 `apps/desktop/release/Sheetdown-0.1.0-alpha.1-setup-x64.exe`。
   未签名 → SmartScreen 会拦一下（见下一节）。装完会在桌面与开始菜单各留一个 `Sheetdown` 快捷方式，
   默认目录 `%LOCALAPPDATA%\Programs\Sheetdown`（per-user，不需要管理员）。
2. **启动**：双击快捷方式。应当出现空状态「还没有打开 workbook」，窗口标题 `Sheetdown`，
   侧栏里有「检查更新」。
3. **打开一个 workbook**：`Ctrl+O` 选一个 workbook 目录（没有现成的就先 `npx sd init demo`，
   或跑一次 `npm run e2e` 看它现造的 fixture）。侧栏应列出所有 sheet，诊断区显示 check 结果。
4. **保存**：在网格上改一格 → 侧栏出现「未保存 1 处」、标题出现 ` •` → `Ctrl+S` →
   状态栏报出写了哪些文件、标记消失；用编辑器看 `data.tsv`，只有那一行的字节变了。

卸载：`%LOCALAPPDATA%\Programs\Sheetdown\Uninstall Sheetdown.exe`。

**实际看过哪几步**（2026-12-15，Windows 11 25H2，`0.1.0-alpha.1`）：

- 第 1 步：**跑过**。用 `start /wait ... /S /D=...` 静默安装到 `C:\SheetdownTest`，
  `20` 个条目、快捷方式指向正确、`HKCU\...\Uninstall` 注册项带 `Uninstall Sheetdown.exe /currentuser`；
  随后 `/S` 卸载，目录、注册表项、两个快捷方式都被清掉。
- 第 2–4 步：**跑过**，但不是手点的——`SHEETDOWN_PACKAGED_APP=C:\SheetdownTest\Sheetdown.exe npm run e2e:packaged`
  里的那一条冒烟就是对**已安装的那份 exe** 执行的（打开 fixture → 改一格 → 保存 → 磁盘字节断言全过）。
  人工的"看一眼界面"没有再做一遍，因为同一份字节刚刚被自动断言过。
- 同一个冒烟也对着**zip 解出来的 exe** 跑过（`npm run e2e:packaged` 的默认路径），通过。
- **更新入口没有在真机上点过**：冒烟只证明打包后的主进程能启动（updater backend 已创建），
  不证明真实 Release 上的检查 / 下载 / 升级。见"已知没验的"。

**一个真实踩到的坑**（记下来省下一个人半小时）：把 `/D=` 指到本仓库那种深路径
（`...\fs\tmp\sheetdown-install-check`，165 字符）时，安装程序退出码 0、快捷方式和注册表都写好了，
**但一个文件都没解开**。换到 `C:\SheetdownTest` 立刻正常。这是 NSIS 静默安装 + 长路径的老问题，
与产物无关；真实用户的默认目录是 `%LOCALAPPDATA%\Programs\Sheetdown`（41 字符），不受影响。
想在本机复查安装时，也用短路径。

## 未签名：用户会看到什么

**Windows（SmartScreen）**：exe 没有 Authenticode 签名，首次运行时 SmartScreen 会显示
「Windows 已保护你的电脑」——蓝色对话框，只有「更多信息」→「仍要运行」才能继续；
安装包与免安装 zip 里的 exe 都是这样。这是**预期行为**，不是包坏了。

告知方式：README 与 Release 说明里写清三件事——这是未签名的 alpha、点「更多信息 → 仍要运行」、
以及校验 `SHA256`。`npm run dist:win` 之后可以自己算：

```powershell
Get-FileHash apps\desktop\release\Sheetdown-0.1.0-alpha.1-setup-x64.exe -Algorithm SHA256
```

真正的解法是买一张 OV/EV 代码签名证书（EV 也需要一段时间的下载信誉积累才不再弹），
但那件事已经由 [ADR-007](decisions.md) 决定不做。

**macOS**：dmg 未签名、未公证（`identity: null`、`notarize: false`）。用户第一次打开会看到
「无法打开，因为 Apple 无法检查其是否包含恶意软件」，或者「Sheetdown 已损坏，无法打开」。
原因只有一条：**没有 Developer ID 证书，也没有送 Apple 公证**——不是构建坏了。
CI 里的打包冒烟会给临时副本做 ad-hoc 签名，那只是为了在 Apple Silicon 上能 exec，
**不会**出现在上传的 dmg 里，也不改变用户看到的行为（见上一节）。

绕过方式（写进 README，不藏在 issue 里）：Finder 里右键 →「打开」→ 再点「打开」；
或者 `xattr -dr com.apple.quarantine /Applications/Sheetdown.app`。注意 macOS 15 之后
"右键打开"对未公证应用也经常不再放行，`xattr` 才是稳的那条。发版产物是 **arm64 + x64** 两份 dmg；
Intel 机器用 x64。**macOS 没有自动更新**：未签名 → Squirrel.Mac 拒绝；应用内入口只打开 Release 页。

**Linux**：AppImage 不签名也没有 Gatekeeper 这类机制，`chmod +x` 之后直接跑。
自动更新可用，但 AppImage 文件必须可写；只读挂载点会报错、可重试。

## 图标是占位的

仓库里没有品牌素材，也没有设计稿，所以**不编一个 logo**：`scripts/make-icon.mjs` 用纯色底
（`#1f2933`）+ 白色几何块字母 `S` 生成 256×256 的 `icon.ico` 与 512×512 的 `icon.png`，
没有渐变、没有阴影、没有花活。它是能被一眼认出的"占位"，不是伪装成品牌的东西。

- Windows 用 `icon.ico`（32 位 BGRA + AND 掩码的 BMP-in-ICO，Vista 之后都认）；
- Linux 用 `icon.png`；macOS 的 `icns` 由 electron-builder 在 macOS 上从同一个 png 转；
- 换品牌图标只需覆盖 `apps/desktop/build/` 下这两个文件，或改脚本里的两个颜色常量。

**待品牌。** 谁有正式素材，直接替换，不需要改打包配置。

## CI 里验什么、哪些没验、为什么

三个 workflow 分工明确：`ci.yml` 管"代码对不对"，`package.yml` 管"发出去的那个包能不能跑"，
`release.yml` 管"tag 怎么变成一个 draft Release"。

### `ci.yml`

- **`verify (windows / macos / ubuntu)`**：`npm ci` → build → typecheck → lint → deps →
  版本守卫冒烟 → 单测 → 黄金用例 → `sd fmt --check`。三个平台都跑；macOS 的 `git commit` 也要显式带身份
  （`scripts/check-fmt.mjs` 里用 `git -c user.name=... -c user.email=...`，runner 上没有全局身份）。
- **`e2e (windows / macos / ubuntu)`**：真启动 Electron 跑**全量开发态 e2e**（含这次新加的
  `platform.test.mjs`）。Linux 用 `xvfb-run`；macOS 的快捷键由 `apps/desktop/e2e/shortcuts.mjs`
  统一成 `Meta`（渲染层的 `CmdOrCtrl` 只认 metaKey），写死 `Control` 的用例在 macOS 上会什么都不按。
  用例顺序执行（`--test-concurrency=1`）：并行时"重算窗口关没关"这类时间断言会偶发读到中间态。

### `package.yml`

- **`package + packaged smoke (windows / macos / ubuntu)`**：同一个 job 里 build → 当前平台正式产物
  （`scripts/e2e-packaged.mjs` 先 `require('electron')`：electron@45 在第一次 require 时才下载
  `node_modules/electron/dist`，而 electron-builder 只认磁盘路径，不先落实就会报 `electronDist` 不存在）
  → 从 zip / AppImage / dmg 取可执行文件 → 跑 `packaged.test.mjs`。**没有 SKIP 这条路**：
  CI 里 `SHEETDOWN_PACKAGED_APP` 缺失会直接断言失败。产出的 exe/zip/dmg/AppImage 再 upload-artifact。
- macOS 现在一次产两份 dmg，冒烟只跑本机 arch；这是**已知的覆盖缺口**，写在下表。
- 触发只有 `push main` 与 `workflow_dispatch`：PR 上不烧三台重 runner 的分钟数；PR 的正确性由
  `ci.yml` 的 e2e 保证，"包能不能跑"在合入 main 后立刻会被验。
- `package.yml` **仍然不发布**：没有 `GH_TOKEN`、没有 `--publish`；`e2e-packaged.mjs` 也显式带
  `--publish never`。上传只发生在 `release.yml`。

### `release.yml`

见上面的"发版"一节。它复用 `npm run e2e:packaged`，所以"上传的资产 = 跑过冒烟的那份构建"。

### 时区不是默认值

runner 默认 UTC。`verify` 与 `e2e` 的矩阵给三个平台各配一个非 UTC 时区
（`Pacific/Kiritimati` +14、`Asia/Kolkata` +5:30、`America/Los_Angeles` −8），
`TZ` 设在 job 级。这样 xlsx 日期"按 UTC 文本化"的用例在非 UTC 下也真的被跑到，
而不是在 UTC 上永远看不出本机时区泄漏。

### 已知没验的（以及为什么）

| 没验的 | 为什么 | 替代验证 |
| --- | --- | --- |
| 安装程序 UI、快捷方式、卸载残留 | 需要人眼 + 桌面会话；CI 里静默装一次得到的信号很弱 | 本文"手工验证"一节（Windows 25H2 实测过 NSIS 安装/卸载） |
| macOS 下载后的 Gatekeeper 行为 | CI 刚打出来的 dmg 没有 quarantine 属性，模拟不了"用户从浏览器下载" | 文档写清实际提示与 `xattr` 绕过；不打算签名（ADR-007） |
| macOS x64 dmg 的启动 | CI 的 `macos-latest` 是 arm64，只冒烟本机那一份；x64 的构建与 Electron 注入在 CI 里验过，但没有 Intel 机器启动它 | 真机没跑过 |
| 真实 GitHub Release 上传 | 这一轮**没有推 tag、没有发 Release**；本地也没有对真实仓库跑 `gh release` | 工作流命令按 gh 文档写；dry_run 只验构建。第一次发版时必须人眼过一遍资产清单 |
| electron-updater 对真实 `latest.yml` 的行为（含 `releaseNotes`） | 需要已发布的 Release（草稿不可见），且需要安装旧版 | 状态机有单测（假 backend），notes 提取/截断有单测，e2e 用 `SHEETDOWN_E2E` 下注入的假更新状态验证同一条渲染路径；**真实下载与安装（检查 → 下载 → 立即重启安装）没有跑过** |
| 重启前脏闸在真实安装器上的表现 | 需要旧版已下载就绪 + 真实 `quitAndInstall`，目前没有真实 Release | 脏标签聚合、三选一分支、保存失败中止有单测；e2e 用探针断言 `quitAndInstall` 调用次数（取消 / 失败不调，放行才调）；真正重启安装 NSIS / AppImage 没跑过 |
| Linux `latest-linux.yml` 的生成 | 本机是 Windows，没跑过 Linux 打包 | release.yml 在上传前断言它存在，缺了硬失败；第一次发版时必须人眼确认 |
| draft → Publish 流程 | 同上，没有真实 Release | 人工步骤写清楚；`--verify-tag` 防止误建 tag |
| 真实跨版本升级 | 需要旧版安装包 + 新版 Release + Windows/Linux 桌面 | 无。这是第一次发版后必须补的验证 |
| Linux 真实桌面上的 AppImage 更新 | CI 只跑冒烟；AppImage 更新还要求文件可写 | 文档写清可写性要求；失败会显示可重试 error |
| 真实文件系统（网络盘、FAT32、大小写不敏感 Linux 卷） | runner 的卷类型固定 | `platform.test.mjs` 显式断言"卷的敏感度与平台默认一致"，变了就先红 |
| 性能基准、i18n | 明确不在这一轮 | — |

## e2e 的进程与退出确认（仅开发）

跑 e2e 的应用会带着没保存的窗口退出。产品里这会弹"有未保存改动，确定退出？"的模态确认；
Playwright 等不到有人点按钮，`close()` 就永远不返回，Electron 进程留在后台继续吃内存。
2026-12-16 的 e2e 事故就是这么把宿主拖到 OOM 的。现在的隔离分四层，缺一不可：

1. **测试模式**：`scripts/e2e-dev.mjs` / `scripts/e2e-packaged.mjs` 给子进程设 `SHEETDOWN_E2E=1`。
   主进程读到它时，关窗 / 关标签 / 重新加载 / 退出**都不弹确认**，脏不脏一样直接放行
   （`apps/desktop/src/main/e2e-mode.ts`）。变量不存在时，产品行为与之前完全一致；
   它是测试与产品行为的隔离层，**不是用户开关**，不要写进设置页或面向用户的文档。
2. **启动器兜底**：两个脚本都在 `finally` 里按**进程树**强杀（Windows `taskkill /T /F`，POSIX 进程组 /
   `SIGKILL` + `pkill -P`），正常结束、断言失败、超时、异常都走同一条路。整轮超时可用
   `SHEETDOWN_E2E_TIMEOUT_MS` 覆盖（默认 60 分钟；打包冒烟 30 分钟）。
3. **用例收尾**：所有 e2e 用例只用 `apps/desktop/e2e/app.mjs` 的 `launchApp(t, …)` 启动，
   它在 `t.after` 里挂 `closeApp`——先尽力正常关闭（最多 15s），再杀进程树。
   用例里不要再自己写 `app.close()`。
4. **防泄漏断言**：`e2e-dev.mjs` 跑完会列出"本仓库 `node_modules/electron` 启动的进程"，
   本次新出现的残留会打印 PID + 命令行、被强杀，并让这次 e2e **失败**。
5. **拖放测试钩子**：`window.sheetdown.openDroppedPaths` 与主进程 `sheetdown:e2e-dropped-paths` 只在 `SHEETDOWN_E2E=1` 时暴露 / 注册
   （preload 通过 `sheetdown:e2e-mode` 同步取开关），与产品拖放通道 `openDropped` 共用主进程 `openDroppedPathsIn`；
   打包产物正常启动不暴露。设计口径见 [`docs/design/workspace.md`](design/workspace.md) §13。
6. **更新测试钩子**：`window.sheetdown.__setUpdateState(state)` 与主进程 `sheetdown:e2e-set-update-state` 同样只在
   `SHEETDOWN_E2E=1` 时暴露 / 注册；它把假状态塞进同一个更新控制器（走同一条 `updateStateChanged` 推送与
   `getUpdateState`），UI 仍是真实的 `UpdatePanel`。该模式下 `update-runtime.ts` 用假后端，安装只递增主进程探针
   `globalThis.__sheetdownUpdateProbe.quitAndInstallCalls`，不联网也不真 `quitAndInstall`。产品模式不暴露这些钩子
   （`e2e-mode.test.mjs` 断言）。

手工验证这条隔离时：不带 `SHEETDOWN_E2E` 打开应用、改一格、关窗 → 仍然弹确认；带上再重复 → 直接退出。

## 不做的事

- **代码签名 / 公证**：没有证书，也不假装有（ADR-007）。
- **macOS 自动更新**：未签名 → Squirrel.Mac 拒绝，平台事实；应用内只打开 Release 页。
- **自动检查 / 自动下载 / 自动安装**：更新必须由用户点出来，不偷偷用流量、不偷偷重启。
- **macOS 图标集细节**、i18n 的界面语言裁剪：与这一轮的正确性无关。
