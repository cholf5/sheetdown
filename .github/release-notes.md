Sheetdown 是「Excel as Markdown」的桌面编辑器：workbook 是一个目录，sheet 是子目录，数据用 TSV，样式用受限 CSS，元信息用 TOML。

这是 **v0.1.0-alpha.1**，第一个公开的 alpha 版本，标为 pre-release。这是一份**未签名**的构建。代码开源：信得过就用这里的产物，信不过就自己编译。

## 本版亮点

- **桌面编辑器**：打开 / 编辑 / 保存 workbook 目录；`Ctrl/Cmd+S` 只写改动过的字节（CRLF / BOM 与未触碰的行按原字节保留）。支持撤销 / 重做，保存撞上外部改动时可按项合并、重新加载或保留本地。
- **多标签**：一个窗口一个标签栏，打开、新建、导入都在当前窗口开标签；同一个目录只激活已有标签，关窗 / 退出会列出所有有未保存改动的标签。
- **xlsx 导入导出**：导入生成新的 workbook 标签并给出丢弃报告；导出走当前内存快照，有 error 或目标已存在时默认拒绝覆盖。
- **检查面板**：侧栏列出 workbook 的 sheet，底部诊断区显示 check 结果；结构、schema 违规与表头一致性问题不会阻断保存。
- **工作区树**：选一个目录作为工作区，侧栏列出其下所有 workbook，可刷新，可在树里新建文件夹 / 新建空白 workbook / 重命名；也支持把 workbook 目录或 `index.sd` 拖进窗口打开。
- **主题**：`system`（默认，跟随系统）/ `light` / `dark` 三档。主题只作用于外壳（侧栏、菜单、状态栏、工具栏、对话框、浮层、标签栏与工作区树），表格颜色始终是 `style.css` 里的真实颜色。
- **其他**：样式工具栏、隐藏 / 显示行列、拖拽列宽行高、单元格定位（`Ctrl/Cmd+G`）、跨 workbook 内容搜索、外部改动检测与行级 diff、崩溃草稿恢复与自动保存、设置页与快捷键一览（`F1`），界面提供中文 / English 两套语言。

## 下载前先知道

- **Windows**：首次运行会被 SmartScreen 拦一下（「Windows 已保护你的电脑」）。
  点「更多信息」→「仍要运行」。安装包与免安装 zip 里的 exe 都是这样。
- **macOS**：未签名、未公证。第一次打开会提示「无法验证开发者」或「已损坏」。
  Finder 里右键 →「打开」→ 再点「打开」；不稳的话用
  `xattr -dr com.apple.quarantine /Applications/Sheetdown.app`。
  macOS 15 之后右键打开经常不再放行，`xattr` 那条更稳。本 Release 同时提供 `arm64` 与 `x64` 两个 dmg。
- **Linux**：AppImage 不签名，`chmod +x` 之后直接运行。

## 自动更新

- **Windows（NSIS 安装版）** 与 **Linux（AppImage）**：应用内可以检查、下载，由你点「立即重启安装」。不会自动检查、下载、安装或重启；有未保存改动时会先问「保存并重启 / 不保存直接重启 / 取消」，任一保存失败会中止安装。
- **Windows 免安装 zip**：解压出的 exe 也会显示更新入口，但更新走 NSIS 安装器，可能另装一份到默认目录。想用自动更新，请用安装包。
- **macOS**：没有自动更新。未签名 → Squirrel.Mac 拒绝更新，这是平台事实；
  应用内的同一个入口只会打开本 Release 页。

## 校验

Release 资产里有一份 `SHA256SUMS`（所有产物的 SHA-256）。下载后：

```bash
sha256sum -c SHA256SUMS
```

Windows 上可以先 `Get-FileHash <文件> -Algorithm SHA256`，再与 `SHA256SUMS` 里那一行对照。

## 资产

- `Sheetdown-0.1.0-alpha.1-setup-x64.exe` / `Sheetdown-0.1.0-alpha.1-win.zip`（Windows）
- `Sheetdown-0.1.0-alpha.1-mac-arm64.dmg` / `Sheetdown-0.1.0-alpha.1-mac-x64.dmg`（macOS）
- `Sheetdown-0.1.0-alpha.1-linux-x86_64.AppImage`（Linux）
- `latest.yml` / `latest-linux.yml` / `*.blockmap`：自动更新元数据，不是给人点的
- `SHA256SUMS`：校验和

## 已知限制与尚未验证的事项

- 这是**第一个 alpha**：界面与行为仍可能变化；公式输入尚不产生事务，xlsx 导入不支持的共享公式 / 数组公式会记入丢弃报告或只保留缓存值（详见仓库文档）。
- 未签名、未公证：SmartScreen 与 Gatekeeper 的拦截是预期行为，见上面「下载前先知道」。
- **真实安装、跨版本升级与应用内自动更新的完整链路尚未在真机上验证**：本版是第一个 Release，没有旧版本可供升级；macOS 从浏览器下载后的 Gatekeeper 行为、Linux AppImage 的原地更新也需要真机确认。Windows 的静默安装 / 卸载与打包产物冒烟已经跑过，但安装程序界面仍建议人工看一眼。
- 这是 **pre-release（alpha）**，请勿当作稳定版分发。
