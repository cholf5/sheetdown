# 打包与本地安装

**当前版本 `0.1.0-alpha.1`，尚未发布。** 这一轮只做到"在本机能装、能跑、能验"，没有接自动更新，
没有 GitHub Release，也没有签名与公证（见 [不做的事](#不做的事)）。

打包是一次性的、可复现的本地动作：`npm run dist:win` 产出一个 NSIS 安装包与一个免安装 zip，
`npm run e2e:packaged` 会把 zip 解开、用它里面的 exe 跑一遍冒烟。没有任何一步需要 token 或证书。

## 命令

| 命令 | 作用 |
| --- | --- |
| `npm run icon` | 重新生成占位图标（`apps/desktop/build/icon.ico` / `icon.png`） |
| `npm run pack` | 只产 `apps/desktop/release/win-unpacked/`（不压缩，供冒烟用） |
| `npm run dist:win` | Windows：`Sheetdown-0.1.0-alpha.1-setup-x64.exe` + `Sheetdown-0.1.0-alpha.1-win.zip` |
| `npm run dist:mac` | macOS：`.dmg`（arm64，未签名未公证） |
| `npm run dist:linux` | Linux：`.AppImage` |
| `npm run e2e:packaged` | 构建 → 打包 → 解 zip → **用解出来的 exe** 跑打包冒烟 |

产物全部落在 `apps/desktop/release/`，已 gitignore。版本号只有一个来源：`apps/desktop/package.json`
的 `version`；打包配置里没有第二个版本字面量。

## 产物里有什么

Windows 安装包 **119 MiB**、免安装 zip **150 MiB**（zip 里 76 个条目，解开约 380 MiB），
其中 `resources/app.asar` **21.4 MiB**、88 个条目。asar 里只有三样东西：

```
out/main/index.js            主进程（含 @sheetdown/* 与 exceljs / jszip 的 bundle）
out/preload/index.js         preload
out/renderer/                渲染层（index.html + assets）
package.json                 只有 name / version / main，没有任何 dependencies
```

zip 的 76 个条目里，除了 asar 就是 Electron 自己的运行时：`Sheetdown.exe`、`*.dll`、`*.pak`、
`icudtl.dat`、`locales/*`、`version`、`vk_swiftshader*` 等。

**不进产物的东西**：`src/`、`test/`、`e2e/`（含 fixture）、`docs/`、`spec/`、`node_modules/`、`.git/`、
`tsconfig*.json`、`*.map`。这是白名单（`files: [out/**, package.json]`）而不是黑名单——
以后往仓库里加目录，默认是进不去的。

`npm run e2e:packaged` 会**自动断言这一条**：它把 zip 的条目全列出来，逐条比对黑名单，命中就报错
（`scripts/e2e-packaged.mjs` 的 `FORBIDDEN` 表）。所以"不小心把源码打进包里"不会靠人眼发现。

两处可以更小，但这一轮没动：

- `resources/default_app.asar`（Electron 自带的空应用桩，几十 KB）仍然在包装里，Electron 运行时并不需要它；
- `locales/*` 有 60 多个语言包，我们只有 zh-CN / en 两套界面。裁剪是下一步的事，不是这一轮的正确性问题。

## asar

**开着。`asarUnpack` 一个都不需要。** 理由不是"应该没问题"，而是三条都能对上：

1. **没有原生模块**：`npmRebuild: false`，`node_modules` 一个字节都不进包（打包日志里那行
   `no node modules returned while searching directories` 就是证据）。asar 里没有 `.node` 文件可解。
2. **没有子进程**：主进程不 `spawn`、不启 worker、不读 `process.execPath` 之外的路径，
   也没有需要外部可执行文件的依赖（`@sheetdown/xlsx` 的 exceljs / jszip 是纯 JS，已经打进 bundle）。
3. **只 `require` 内建模块与 electron 本身**：`out/main/index.js` 里的 `require()` 只有 `node:fs`、
   `node:path`、`crypto`、`stream`、`buffer`、`util`、`events`、`electron`——全在 asar 之外，不存在
   "asar 里 require 不到"的问题。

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

这不是"打包完再跑一遍开发版"，跑的是**产物解出来的那个 exe**：

1. 构建 → `electron-builder --win zip`；
2. 用 PowerShell 的 `ZipFile` 列条目、比对"不该进去的东西"、解到临时目录；
3. `_electron.launch({ executablePath: <解出来的 Sheetdown.exe>, cwd: <临时目录> })`；
4. 断言四件事：`app.isPackaged === true` 且 `app.getAppPath()` 以 `app.asar` 结尾（真的在 asar 里跑）、
   空状态能画出来（preload 没丢）、打开现造 fixture 读到 `B2 = 史莱姆`、改 A2 → `Ctrl+S` →
   磁盘上**只有那一行变了**（表头与其余行逐字节相同）。

这一条能抓住"开发能跑、打包后白屏"的绝大多数形态：preload 路径错、资源用绝对路径、
asar 里读不到文件、写盘路径依赖 cwd。抓不住的：安装程序本身的 UI、快捷方式、卸载残留——
那些只能人眼过。

## 手工验证：安装 → 启动 → 打开 → 保存

四步，都在真机上做，5 分钟：

1. **安装**：双击 `apps/desktop/release/Sheetdown-0.1.0-alpha.1-setup-x64.exe`。
   未签名 → SmartScreen 会拦一下（见下一节）。装完会在桌面与开始菜单各留一个 `Sheetdown` 快捷方式，
   默认目录 `%LOCALAPPDATA%\Programs\Sheetdown`（per-user，不需要管理员）。
2. **启动**：双击快捷方式。应当出现空状态「还没有打开 workbook」，窗口标题 `Sheetdown`。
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

**一个真实踩到的坑**（记下来省下一个人半小时）：把 `/D=` 指到本仓库那种深路径
（`...\fs\tmp\sheetdown-install-check`，165 字符）时，安装程序退出码 0、快捷方式和注册表都写好了，
**但一个文件都没解开**。换到 `C:\SheetdownTest` 立刻正常。这是 NSIS 静默安装 + 长路径的老问题，
与产物无关；真实用户的默认目录是 `%LOCALAPPDATA%\Programs\Sheetdown`（41 字符），不受影响。
想在本机复查安装时，也用短路径。

## 未签名：用户会看到什么

**Windows（SmartScreen）**：exe 没有 Authenticode 签名，首次运行时 SmartScreen 会显示
「Windows 已保护你的电脑」——蓝色对话框，只有「更多信息」→「仍要运行」才能继续；
安装包与免安装 zip 里的 exe 都是这样。这是**预期行为**，不是包坏了。

告知方式（这一轮只写在文档里，没有弹窗）：README 与发布说明里要写清三件事——这是未签名的 alpha、
点「更多信息 → 仍要运行」、以及校验 `SHA256`。`npm run dist:win` 之后可以自己算：

```powershell
Get-FileHash apps\desktop\release\Sheetdown-0.1.0-alpha.1-setup-x64.exe -Algorithm SHA256
```

真正的解法是买一张 OV/EV 代码签名证书（EV 也需要一段时间的下载信誉积累才不再弹），
那是发布前的事，不是这一轮。

**macOS**：dmg 未签名、未公证（`identity: null`、`notarize: false`）。用户第一次打开会看到
「无法打开，因为 Apple 无法检查其是否包含恶意软件」，或者「Sheetdown 已损坏，无法打开」。
原因只有一条：**没有 Developer ID 证书，也没有送 Apple 公证**——不是构建坏了。

绕过方式（写进 README，不藏在 issue 里）：Finder 里右键 →「打开」→ 再点「打开」；
或者 `xattr -dr com.apple.quarantine /Applications/Sheetdown.app`。注意 macOS 15 之后
"右键打开"对未公证应用也经常不再放行，`xattr` 才是稳的那条。CI 里的 macOS 产物是 **arm64**：
Intel 机器跑不了，得等签名那一轮一起补 x64。

**Linux**：AppImage 不签名也没有 Gatekeeper 这类机制，`chmod +x` 之后直接跑。

## 图标是占位的

仓库里没有品牌素材，也没有设计稿，所以**不编一个 logo**：`scripts/make-icon.mjs` 用纯色底
（`#1f2933`）+ 白色几何块字母 `S` 生成 256×256 的 `icon.ico` 与 512×512 的 `icon.png`，
没有渐变、没有阴影、没有花活。它是能被一眼认出的"占位"，不是伪装成品牌的东西。

- Windows 用 `icon.ico`（32 位 BGRA + AND 掩码的 BMP-in-ICO，Vista 之后都认）；
- Linux 用 `icon.png`；macOS 的 `icns` 由 electron-builder 在 macOS 上从同一个 png 转；
- 换品牌图标只需覆盖 `apps/desktop/build/` 下这两个文件，或改脚本里的两个颜色常量。

**待品牌。** 谁有正式素材，直接替换，不需要改打包配置。

## CI

`.github/workflows/package.yml`，与 `ci.yml` 完全分开的一个 job：

- 三平台矩阵（`windows-latest` / `macos-latest` / `ubuntu-latest`），只 `npm ci` + `npm run build`
  + `npm run dist`，然后 `upload-artifact`；
- **不发布、不签名、不接自动更新**：没有 `GH_TOKEN`，没有 `publish` 配置，没有 tag 触发；
- artifact 名：`sheetdown-windows-latest` / `sheetdown-macos-latest` / `sheetdown-ubuntu-latest`，
  产物在包里展开（exe+zip / dmg / AppImage）。

打包**不在** `npm run verify` 里，也不在 `ci.yml` 的 verify / e2e 里：verify 是"代码对不对"，
打包是"能不能装"，混在一起会让每次 push 都多等几分钟，而且失败了也说不清是谁的问题。
需要包的时候手动 `workflow_dispatch`，或者本地 `npm run dist:win`。

CI 上的两处特判，都有原因：

- `electronDist: ../../node_modules/electron/dist`——直接用 `npm ci` 装好的 Electron，
  不走 `@electron/get` 的下载路径。打包机常常拉不到 GitHub Release（本机实测会挂在那儿不动），
  而这份 dist 本来就在。
- Linux 没用 `--dir` 起图形界面跑冒烟：AppImage 要 FUSE，容器里通常没有。打包冒烟在 Windows 上做，
  另外两个平台只保证"能产出产物"。

## 不做的事

- **自动更新**：需要发布服务器与签名，下一轮。目录结构没堵死：产物命名走 electron-builder 的
  `${productName}-${version}-...`，`latest.yml` 那一套加进 `publish` 就能接，不用改代码。
- **GitHub Release 发布**：`package.yml` 只 upload-artifact，没有 `--publish`。
- **代码签名 / 公证**：没有证书，也不假装有（见上）。
- **macOS 图标集细节**、i18n 的界面语言裁剪：与这一轮的正确性无关。
