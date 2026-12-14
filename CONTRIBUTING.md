# 贡献指南

## 环境

- Node 24 及以上（当前 LTS 26，见 `.nvmrc`）；npm 10 及以上
- npm（仓库用 npm workspaces，不要引入 pnpm / yarn 的锁文件）

## 常用命令

```bash
npm install        # 安装 workspace 依赖
npm run typecheck  # tsc 类型检查（全部包）
npm run lint       # Biome：lint + format 检查
npm run lint:fix   # Biome：自动修复
npm test           # Vitest（单元测试）
npm run conformance
                   # 黄金用例（cases/ 下的语言无关用例）；失败会指出哪个用例、哪个文件、哪一行差
npm run verify     # check:deps + typecheck + lint + test + conformance，提交前跑这个
npm run build && npm run check:fmt
                   # sd fmt --check 冒烟（CI 也跑）：夹具拷到临时目录，验证未格式化→1、
                   # fmt 后 git status 空、再 --check→0
```

CI 在 Windows / macOS / Linux 上跑同一组命令，三平台全绿才算过。

## 提交规范

[Conventional Commits](https://www.conventionalcommits.org/)：

```
<type>(<scope>): <subject>
```

- `type`：`feat` / `fix` / `docs` / `chore` / `refactor` / `test` / `ci` / `perf` / `build`
- `scope`：包名或区域，如 `codec`、`workbook`、`cli`、`repo`
- 例：`fix(codec): 保留未触碰行的原始字节`

一次提交一件事。格式化改动与语义改动分开。

## 两条最重要的规矩

### 1. 格式 v2 冻结

`data.tsv` / `style.css` / `meta.toml` / `formula.tsv` 的语义不再变更。

- 不改语义、不"顺手"改格式；新增能力先写 RFC，评审通过后才动规范与实现。
- 超出受支持子集的输入必须**明确丢弃并报告**，不静默吞掉。
- 规范正文在 [`spec/`](spec/)，代码实现服从规范，不是反过来。

### 2. 所有受管文件的读写只能经过 Document

- `@sheetdown/codec` 是唯一做解析 / 序列化的地方，且必须是纯函数、无 I/O。
- 调用方（CLI、桌面壳、未来的 MCP）只通过 `WorkbookDocument` 的快照 / 事务 / SavePlan 接触数据。
- **UI 层不得解析或序列化受管文件**，也不得直接写磁盘；只提交事务。
- 这样才可能保证"保存只改该改的字节"，以及外部改动永远可见、可审阅。

## 新增代码的落点

| 你想加的东西               | 放哪                   |
| -------------------------- | ---------------------- |
| 纯类型、不变量、诊断码常量 | `packages/model`       |
| 文件格式的解析 / 序列化    | `packages/codec`       |
| 事务、保存计划、冲突调和   | `packages/workbook`    |
| xlsx 导入导出              | `packages/xlsx`        |
| 诊断规则                   | `packages/check`       |
| 黄金用例                   | `packages/conformance` |
| 命令行                     | `packages/cli`         |

不要把 Node API 引进 `model` / `codec`：这两个包要能跑在浏览器和 Worker 里。

## 行尾

仓库只允许 LF。`.gitattributes` 已固定 `* text=auto eol=lf`，并对 `*.tsv` / `*.css` / `*.toml` / `*.sd`
显式声明 `text eol=lf`。请不要提交 CRLF，也不要修改这些规则来"方便本地 Windows 编辑"——
保存路径按字节保持原样是产品承诺。

## 不要提交

`node_modules/`、`dist/`、`out/`、`coverage/`、`test-results/`、真实业务表数据、内网地址。
