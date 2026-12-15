# Sheetdown

**Sheetdown is Excel as Markdown** — 一个用纯文本存放的表格工作簿：workbook 是目录，sheet 是子目录，
数据用 TSV，样式用受限 CSS，元信息用 TOML。

> 状态：**编辑 / 保存 / 样式 / xlsx 导入导出打通；能打 Windows 安装包。** CLI（`sd check/import/export/fmt/init`）、格式层与
> Document 引擎已完成；桌面壳能打开 workbook、在网格上改单元格、`Ctrl/Cmd+S` 保存，按 `style.css` 渲染
> 格式并通过工具栏改样式，导入 xlsx 会**新开窗口**并给出丢弃报告的摘要与明细，导出走**当前快照**
> （有未保存改动先存、有 error 不导、目标已存在默认拒绝覆盖）。保存只改该改的字节（行级 patch，
> CRLF / BOM / 未触碰的行逐字节保留）。样式改动目前不可撤销（撤销栈只覆盖单元格值）；公式编辑还没开始。
>
> 当前版本 **`0.1.0-alpha.1`，尚未发布**：能产出 NSIS 安装包与免安装 zip（未签名，未接自动更新，
> 也还没有 GitHub Release）。打包与本地验证的口径见 [docs/build.md](docs/build.md)。

## 为什么

- **AI 能直接改**：表格是纯文本，Agent 读得懂、改得动，不需要"把 xlsx 转出来、改完再塞回去"。
- **能进 git**：一格一行，diff 可读、可 review、可回溯；冲突看得见，而不是二进制文件互相覆盖。
- **人也能用**：策划像用 Excel 一样编辑，保存下来就是文本，不是专有格式。

## 格式长什么样

一个 workbook 就是一个目录，每个 sheet 是一个子目录，下面是受管文件（示意）：

```
demo/
  index.sd              # workbook 标记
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

# 打包（产物在 apps/desktop/release，未签名、不发布）
npm run dist:win     # Windows：NSIS 安装包 + 免安装 zip
npm run dist:mac     # macOS：dmg（arm64）
npm run dist:linux   # Linux：AppImage
npm run e2e:packaged # 打包 → 从 zip / AppImage / dmg 取出可执行文件 → 跑冒烟
```

`npm run verify` 串起依赖自检 / typecheck / lint / 单测 / 黄金用例；e2e 与打包各自一条，
因为它们要启动真正的 Electron、也都比 verify 慢得多。两个 app 的说明见
[apps/desktop/README.md](apps/desktop/README.md) 与 [apps/ui/README.md](apps/ui/README.md)；
打包、未签名提示与手工验证步骤见 [docs/build.md](docs/build.md)。

需要 Node 24 及以上（当前 LTS 是 26，见 `.nvmrc`）。贡献流程与规矩见 [CONTRIBUTING.md](CONTRIBUTING.md)，
设计取舍见 [docs/architecture.md](docs/architecture.md) 与 [docs/decisions.md](docs/decisions.md)；
依赖风险与入口防护见 [docs/security.md](docs/security.md)。

## 许可证

[Apache-2.0](LICENSE)。
