# Release 说明模板
#
# 由 `.github/workflows/release.yml` 在创建 **draft** Release 时原样带进去。
# 人工发布前可以补 commit 列表与截图；不要把 draft 直接改成 pre-release——
# 稳定版用户的 electron-updater 只认 GitHub 的 "latest"（非 pre-release）。

这是一份**未签名**的 Sheetdown 构建。代码开源：信得过就用这里的产物，信不过就自己编译。

## 下载前先知道

- **Windows**：首次运行会被 SmartScreen 拦一下（「Windows 已保护你的电脑」）。
  点「更多信息」→「仍要运行」。安装包与免安装 zip 里的 exe 都是这样。
- **macOS**：未签名、未公证。第一次打开会提示「无法验证开发者」或「已损坏」。
  Finder 里右键 →「打开」→ 再点「打开」；不稳的话用
  `xattr -dr com.apple.quarantine /Applications/Sheetdown.app`。
  本 Release 同时提供 `arm64` 与 `x64` 两个 dmg。
- **Linux**：AppImage 不签名，`chmod +x` 之后直接运行。

## 自动更新

- **Windows（NSIS 安装版）** 与 **Linux（AppImage）**：应用内可以检查、下载，由你点「立即重启安装」。
- **macOS**：没有自动更新。未签名 → Squirrel.Mac 拒绝更新，这是平台事实；
  应用内的同一个入口只会打开本 Release 页。

## 校验

Release 资产里有一份 `SHA256SUMS`（所有产物的 SHA-256）。下载后：

```bash
sha256sum -c SHA256SUMS
```

Windows 上可以先 `Get-FileHash <文件> -Algorithm SHA256`，再与 `SHA256SUMS` 里那一行对照。

## 资产

- `Sheetdown-<version>-setup-x64.exe` / `Sheetdown-<version>-win.zip`（Windows）
- `Sheetdown-<version>-mac-arm64.dmg` / `Sheetdown-<version>-mac-x64.dmg`（macOS）
- `Sheetdown-<version>-linux-x86_64.AppImage`（Linux）
- `latest.yml` / `latest-linux.yml` / `*.blockmap`：自动更新元数据，不是给人点的
- `SHA256SUMS`：校验和
