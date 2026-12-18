# Sheetdown

**Sheetdown is Excel as Markdown** — 一个用纯文本存放的表格工作簿：workbook 是目录，sheet 是子目录，
数据用 TSV，样式用受限 CSS，元信息用 TOML。

> 状态：**编辑 / 保存 / 样式 / xlsx 导入导出打通；能打 Windows 安装包。** CLI（`sd check/import/export/fmt/init`）、格式层与
> Document 引擎已完成；桌面壳能打开 workbook、在网格上改单元格、`Ctrl/Cmd+S` 保存，按 `style.css` 渲染
> 格式并通过工具栏改样式，导入 xlsx 会**新开窗口**并给出丢弃报告的摘要与明细，导出走**当前快照**
> （有未保存改动先存、有 error 不导、目标已存在默认拒绝覆盖）。保存只改该改的字节（行级 patch，
> CRLF / BOM / 未触碰的行逐字节保留）。撤销 / 重做走主进程唯一快照栈（`Ctrl/Cmd+Z` / `Ctrl/Cmd+Shift+Z` / `Ctrl/Cmd+Y`），
> 单元格值、粘贴、样式、隐藏、宽高、行列增删、末尾加行与 sheet 新建 / 改名 / 删除都能撤回，保存不清历史。
>
> 当前版本 **`0.1.0-alpha.1`，已于 2026-12-18 发布**（[`v0.1.0-alpha.1`](https://github.com/sheetdown/sheetdown/releases/tag/v0.1.0-alpha.1)，
> 标为 pre-release）。发版管线已经就绪：推 `v*` tag 会由 `release.yml` 建一个
> draft Release，三个平台各自构建并用真产物跑冒烟，Windows / Linux 接上了 electron-updater。
> 产物未签名、未公证（见 [ADR-007](docs/decisions.md)）；
> 自动更新只支持 Windows（NSIS）与 Linux（AppImage），macOS 没有——未签名会被 Squirrel.Mac 拒绝。
> 打包、发版与本地验证的口径见 [docs/build.md](docs/build.md)。
>
> 未签名意味着 Windows SmartScreen 与 macOS Gatekeeper 会各拦一次；下载后请校验 `SHA256SUMS`
> （见下面的[下载与校验](#下载与校验)）。

## 为什么

- **AI 能直接改**：表格是纯文本，Agent 读得懂、改得动，不需要"把 xlsx 转出来、改完再塞回去"。
- **能进 git**：一格一行，diff 可读、可 review、可回溯；冲突看得见，而不是二进制文件互相覆盖。
- **人也能用**：策划像用 Excel 一样编辑，保存下来就是文本，不是专有格式。

## 主题

桌面壳支持 `system`（默认，跟随系统）/ `light` / `dark` 三档主题，入口在「文件 → 主题」与设置页
（`Ctrl/Cmd+,`），选择记在 `userData/settings.json`。**深色模式不改表格颜色，屏幕色就是文件色**：
主题只作用于侧栏、菜单、状态栏、工具栏、对话框、浮层、标签栏与工作区树，网格画布保持
`style.css` 里的真实颜色，不做反色、不加 `filter`。因为 `style.css` 是数据，策划按文件里的颜色
核对表格，看到的颜色必须和写进文件的一致。

## 格式长什么样

一个 workbook 就是一个目录，每个 sheet 是一个子目录，下面是受管文件（示意）：

```
demo/
  index.sd              # workbook 标记
  schema.toml           # 可选：外部 schema（只读、非受管文件）
  items/
    data.tsv            # 数据，真相源
    style.css           # 受限 CSS，样式
    meta.toml           # 元信息
    formula.tsv         # 公式
  monsters/
    data.tsv
```

`items/data.tsv`：

```tsv
id	name	hp	atk
1	史莱姆	30	5
2	哥布林	50	8
```

可选的 `schema.toml` 放在 workbook 根目录，只做外部校验、不进格式语义（删掉就不校验）：

```toml
version = 1

[sheets.items]
id = { type = "int", required = true }
name = { type = "string", required = true }
rarity = { type = "enum", values = ["common", "rare", "epic"] }
hp = { type = "int", min = 0, max = 100 }
```

schema 违规与表头一致性诊断都是 `warn`，绝不阻断保存；CI 需要硬失败时用 `sd check <目录> --strict-schema`。
详见 [`docs/design/schema.md`](docs/design/schema.md)。

格式版本 **v2 已冻结**：语义不再变更，扩展走 RFC。规范正文放在 [`spec/`](spec/)，当前待补
（先文件布局，再 `data.tsv` / `style.css` / `meta.toml` / `formula.tsv`，最后诊断码）。

## 路线图

| 版本     | 交付                                                                                                      |
| -------- | --------------------------------------------------------------------------------------------------------- |
| **v0.1** | 桌面编辑器：打开 / 编辑 / 保存 / 重载 / 冲突处理、xlsx 导入导出、check 面板、i18n、跨平台 CI、GitHub 分发 |
| **v0.2** | Agent bridge（MCP）、diff 审阅、schema adapter、公式引用校验、共享公式展开                                |
| **v1.0** | 稳定公共 API、性能与兼容性验证、社区治理                                                                  |
| 之后     | RFC 评审格式扩展                                                                                          |

目标用户首先是**策划**：最终形态是桌面编辑器，而不是"CLI + 浏览器"。

## 仓库结构

```
packages/
  model/         纯类型 + 不变量
  codec/         tsv / style / meta / formula 的解析与序列化（纯函数，无 I/O）
  workbook/      Document 引擎：快照、事务、SavePlan、冲突调和
  xlsx/          导入导出 + 丢弃报告
  check/         诊断（稳定 code）
  conformance/   黄金用例 + runner
  cli/           sd
  mcp/           sd mcp：MCP server（stdio，默认只读）
apps/
  desktop/       桌面壳：窗口 / 菜单 / 端口实现 / IPC / 事务与保存的落点
  ui/            React + Univer 渲染层：网格投影与反投影 / 命令注册表 / 诊断面板
spec/            公开格式规范
docs/            架构与决策记录
```

依赖方向：`cli / desktop → workbook → codec / xlsx / check → model`；UI 只依赖类型契约，
不依赖 Node 或 Electron。

## 开始

```bash
npm install
npm run typecheck
npm run lint
npm test
npm run conformance

# 桌面壳（Electron）
npm run dev          # 构建 packages + 启动壳，Ctrl/Cmd+O 打开一个 workbook 目录
npm run e2e          # 构建 + Playwright 的 Electron e2e（Linux CI 里用 xvfb-run）

# 打包（产物在 apps/desktop/release，未签名、不自动发布）
npm run dist:win     # Windows：NSIS 安装包 + 免安装 zip
npm run dist:mac     # macOS：当前机器架构的 dmg（发版脚本产 arm64 + x64）
npm run dist:linux   # Linux：AppImage
npm run e2e:packaged # 打包 → 从 zip / AppImage / dmg 取出可执行文件 → 跑冒烟

# 版本号唯一来源守卫（本地可跑）
node scripts/check-release-version.mjs v0.1.0-alpha.1
```

`npm run verify` 串起依赖自检 / typecheck / lint / 单测 / 黄金用例；e2e 与打包各自一条，
因为它们要启动真正的 Electron、也都比 verify 慢得多。两个 app 的说明见
[apps/desktop/README.md](apps/desktop/README.md) 与 [apps/ui/README.md](apps/ui/README.md)；
打包、发版、未签名提示与手工验证步骤见 [docs/build.md](docs/build.md)。

## 示例 / 快速上手

官方示例仓库：[sheetdown/sheetdown-examples](https://github.com/sheetdown/sheetdown-examples)
（`git clone https://github.com/sheetdown/sheetdown-examples.git`）。里面的数据全部是原创虚构的通用奇幻游戏配置，只用来演示格式与功能：

- [`quickstart/`](https://github.com/sheetdown/sheetdown-examples/tree/main/quickstart)：最小可打开 workbook（一张表、少量样式、一条公式）；
- `tutorial/01-basic` → `06-workspace`：渐进小课（纯数据、样式、公式、多表跨表引用、schema、工作区）；
- `showcase/`：分层工作区（作为工作区根目录），含 15 个 workbook / 48 张表，按 `config` / `economy` / `world` / `localization` / `misc` 五个大类分层；
- `ai-mcp/`：`sd mcp` 的客户端配置与示例 prompt；`diagnostics/`：故意带警告的教学 workbook。

三步上手：从 [Releases](https://github.com/sheetdown/sheetdown/releases) 装好桌面端后，`Ctrl/Cmd+O` 直接打开 `quickstart` 目录（或「文件 → 打开工作区…」选整个示例仓库）；也可以先用 CLI 验证：`sd check quickstart`（`sd` 是本仓库构建的 CLI，见上面的「开始」；没有全局 `sd` 时换成 `node <本仓库>/packages/cli/dist/bin.js`）。在桌面端改一格保存后，`git diff` 只会看到 `data.tsv` 那一行的变化。

## 给 AI 用：`sd mcp`

`sd mcp <workbook 目录>` 把一个 workbook 以 **MCP server（stdio）** 交给 AI 客户端（Claude Code / Claude Desktop
等）。**默认只读**；写入必须在参数里显式加 `--allow-write`。写入只经 Document 事务，修改先留在内存、
调用 `save` 才落盘；保存撞上外部改动会返回冲突详情而不是覆盖。坐标一律用 A1 写法（`"B2"` / `"B2:D10"` /
`"items!B2"`）。工具清单、参数与协议版本见 [docs/design/mcp.md](docs/design/mcp.md)。

先构建 CLI（`npm run build` 或 `npm run build --workspace @sheetdown/cli`），然后在客户端配置里写
`command` + `args`（下面是只读模式，可直接抄；把路径换成你的仓库与 workbook 绝对路径）：

```json
{
  "mcpServers": {
    "sheetdown": {
      "command": "node",
      "args": [
        "/absolute/path/to/sheetdown/packages/cli/dist/bin.js",
        "mcp",
        "/absolute/path/to/your/workbook"
      ]
    }
  }
}
```

要允许 AI 写入，在 `args` 末尾加 `"--allow-write"`（写完仍需它显式调用 `save` 才会落盘）：

```json
      "args": [
        "/absolute/path/to/sheetdown/packages/cli/dist/bin.js",
        "mcp",
        "/absolute/path/to/your/workbook",
        "--allow-write"
      ]
```

Windows 路径请用正斜杠或 JSON 里的双反斜杠（如 `"C:/work/book"`）。也可以先 `npm link --workspace @sheetdown/cli`
后用 `"command": "sd", "args": ["mcp", "/path/to/book"]`。

## 下载与校验

产物在 [GitHub Releases](https://github.com/sheetdown/sheetdown/releases) 上；`v0.1.0-alpha.1` 已于 2026-12-18 发布。
每个 Release 都附一份 `SHA256SUMS`。

**未签名声明**：这些包没有代码签名，也没有 Apple 公证。代码开源——信得过就用 Release，
信不过就自己编译。签名只影响首次运行的信誉提示，不影响代码可审计性
（为什么决定不签，见 [ADR-007](docs/decisions.md)）。

**Windows（SmartScreen）**：首次运行安装包或 zip 里的 exe 会看到「Windows 已保护你的电脑」。
点「更多信息」→「仍要运行」。这是未签名的预期行为，不是包坏了。

**macOS（Gatekeeper）**：第一次打开会提示「无法验证开发者」或「已损坏」。两种绕过方式：

1. Finder 里右键（或按住 Control 点）→「打开」→ 再点「打开」；
2. 终端里 `xattr -dr com.apple.quarantine /Applications/Sheetdown.app`。

macOS 15 之后右键打开经常不再放行，第 2 条更稳。arm64 与 x64 的 dmg 都在 Release 里。

**Linux**：`chmod +x Sheetdown-*.AppImage` 之后直接运行；AppImage 不签名，也没有 Gatekeeper。

**校验 SHA256**：

```bash
sha256sum -c SHA256SUMS
```

Windows 上用 PowerShell：

```powershell
Get-FileHash .\Sheetdown-0.1.0-alpha.1-setup-x64.exe -Algorithm SHA256
```

把结果与 `SHA256SUMS` 里对应文件的那一行比对。

**自动更新**：Windows（NSIS 安装版）与 Linux（AppImage）可以在应用内检查、下载，
由你点「立即重启安装」（有未保存改动时会先问保存 / 不保存 / 取消）；有新版时侧栏先显示更新说明摘要，
可点「查看全文」看完整说明；macOS 没有自动更新（未签名 → Squirrel.Mac 拒绝），
应用内的同一个入口只会打开 Release 页。免安装 zip 想用自动更新的话，请改用安装包。

需要 Node 24 及以上（当前 LTS 是 26，见 `.nvmrc`）。贡献流程与规矩见 [CONTRIBUTING.md](CONTRIBUTING.md)，
设计取舍见 [docs/architecture.md](docs/architecture.md) 与 [docs/decisions.md](docs/decisions.md)；
依赖风险与入口防护见 [docs/security.md](docs/security.md)。

## 许可证

[Apache-2.0](LICENSE)。
