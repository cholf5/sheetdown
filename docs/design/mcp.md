# `sd mcp`：把 workbook 交给 AI 的 MCP server（v0.1）

> 状态：已实现（2026-12-15）· 设计：本文 · 决策：[ADR-016 / ADR-017](../decisions.md)
> 代码：`packages/mcp`（协议层、A1 坐标、工具集、会话）；入口在 `packages/cli` 的 `sd mcp`。
> 读者：使用 / 审阅 MCP 集成的人。

## 0. 结论先行

1. **只做 CLI 侧（stdio）**：`sd mcp <workbook 目录> [--allow-write]` 启动一个单 workbook 的 MCP server；
   不做应用内 AI 面板、不做 HTTP / SSE 传输、不做多 workbook 同时打开。
2. **默认只读**：不带 `--allow-write` 时 `tools/list` 只有 4 个读工具；直接调用任何写工具都会被
   `mcp/read-only` 拒绝。写入必须在启动参数里显式开启。
3. **写入只走 Document 事务**：每个写工具 = 一笔 `Document.apply`（或 `save()`）；MCP 不拼
   `data.tsv` 字节、不直接改文件。保存复用 `Document.save()`（含 check 闸门、行级 patch 与外部改动检测）。
4. **绝不静默覆盖**：保存撞上外部改动返回 `ok: false` + 完整冲突清单（每项带 `base` / `ours` / `theirs`），
   盘上零变化；没有 force / 覆盖工具，也不自动解决冲突。
5. **对外坐标一律 A1**（`"B2"` / `"B2:D10"` / `"items!B2"`），工具描述里都写明这一条；内部再转 0 起算。
6. **启动即校验**：目录不是 v2 workbook（缺 `index.sd`、v1 布局等）启动失败，往 stderr 说清原因，退出码 1。
7. **协议层手写最小 JSON-RPC stdio 子集**（不引官方 SDK，理由见 ADR-016）：支持 MCP `2025-11-25`
   并向下协商 `2025-06-18` / `2025-03-26` / `2024-11-05`。

## 1. 启动、模式与安全模型

```bash
sd mcp <workbook 目录>                  # 只读（默认）
sd mcp <workbook 目录> --allow-write    # 读写
```

- 进程启动时用 `openDocument(storage, dir)` 打开目录（Node fs 存储）。`sd mcp` 只做参数解析、
  目录存在性检查与启动 session；服务器逻辑全部在 `@sheetdown/mcp`。
- **工作目录必须是合法 workbook**：目录不存在 / 不是目录退出码 2；`openDocument` 抛
  `DocumentOpenError`（缺 `index.sd`、v1 布局）或读目录失败退出码 1，stderr 给出
  `不是可用的 workbook：<目录>（code）` 与原因。启动成功前不向 stdout 写任何东西。
- **stdout 专用**：stdout 只写 JSON-RPC 响应（每行一条）；诊断 / 错误只走 stderr，避免污染协议流。
- **一次一个 workbook**：进程绑定一个目录、一个 `Document` 实例（内存快照 + baseline）。
  重启进程或重新打开另一个目录 = 另一个进程。
- **不自动保存**：所有编辑只改内存快照，必须显式调用 `save` 才落盘（`review_changes` 可以看将要写什么）。
- **权限只看启动参数**：`allowWrite` 在 session 创建时固定；只读模式下写工具既不出现在 `tools/list`，
  直接 `tools/call` 也先被拦截返回 `mcp/read-only`，不存在绕过开关的后门。
- **不改桌面端打包**：`packages/mcp` 只被 `packages/cli` 依赖；`apps/desktop` 不 import 它，
  electron-builder 的 `files` 白名单仍然只有 `out/**`，asar 里不会出现 MCP 代码。

## 2. 坐标口径（A1）

工具参数与返回值**一律 A1 写法**；每个工具描述都带这段约定，不依赖隐式约定：

| 形式 | 写法 |
| --- | --- |
| 单元格 | `"B2"` |
| 矩形范围 | `"B2:D10"`（左上:右下，含两端） |
| 跨表 | `"items!B2"`、`"items!B2:D10"` |
| 带空格 / `!` 的表名 | `'My Sheet'!B2`；引号内 `''` 表示一个 `'` |
| 行范围（行增删） | `"2:4"` / `"2"` / `"items!2:4"`（1 起算闭区间） |
| 列范围（列增删） | `"B:D"` / `"B"` / `"items!B:D"`（1 起算闭区间） |
| 插入锚点 | 行：`"A3"` 或 `"3"`（新行插在第 3 行之前）；列：`"B1"` 或 `"B"`（新列插在 B 列之前） |

- 列字母大小写不敏感，输出统一大写；`A01` 与 `A1` 等价（与公式坐标口径一致）。
- 带跨表前缀时 `sheet` 参数可省略；两者同时给且不一致 → `mcp/bad-argument`。
- 超出 Excel 上限（列 ≤ `XFD`，行 ≤ 1048576）报 `mcp/out-of-range`；语法错误 / 区间颠倒报 `mcp/invalid-a1`。
- 内部转换：`row0 = row - 1`、`col0 = col - 1`，只在 `packages/mcp/src/a1.ts` 与工具层发生。
- **拒单的 `problems` 例外**：写工具被 Document 拒绝时把 `Document.apply` 的 `problems` 原样返回
  （字段与内部口径不动，见 §4）；这是"返回原始拒单明细"的刻意口径，MCP 自己的坐标字段（工具参数、
  `read_range.cells[].coord`、A1 诊断的 `a1`、审阅条目的 `a1`、结构返回）一律 A1。

## 3. 工具清单（第一版）

所有工具返回一个 JSON 对象（`ok: true` 成功 / `{ ok: false, problems: [...] }` 失败），同时放进
`CallToolResult.content[0].text` 与（协商版本 ≥ `2025-06-18` 时的）`structuredContent`。
工具失败用 MCP `isError: true` 表示，具体错误在 payload 的 `problems`（数组）里。

### 3.1 读工具（始终可用）

| 工具 | 参数 | 返回 |
| --- | --- | --- |
| `list_sheets` | 无 | `revision`、`dirty`、`sheets: [{ dir, name, rows, cols, range, hasMeta }]`。`dir` 目录名、`name` 显示名（`meta.name` 或目录名）、`range` 为 A1（空表 `null`）、`hasMeta` 是否有 `meta.toml`。读当前内存快照（含未保存改动）。 |
| `read_range` | `range`（必需，A1 单元格 / 矩形 / 跨表）、`sheet`（可选） | `sheet`、`range`（规范化 A1）、`rows`、`cols`、`cells`（二维数组，每格 `{ coord, type: "text"\|"number", value, formula?, valueIsCached?: true }`）、`note`。带公式的格同时返回 `formula` 原文并标 `valueIsCached: true`：`value` 取自 `data.tsv`，是缓存值（不验算）。范围必须落在此 sheet 当前数据范围内，否则 `mcp/out-of-range`。 |
| `get_schema` | 无 | 读 `<workbook>/schema.toml`（只读非受管文件）：`present`；存在时 `valid`、`source`（原文）、`schema`（解析后的列规则，失败为 `null`）、`issues`。没有时 `{ present: false, message }`。 |
| `check_workbook` | 无 | `source`（`"disk"` / `"pending"`）、`blocked`、`summary: { errors, warnings }`、`issues`（沿用 `CheckIssue` 的 `level/code/file/sheet/row/col/message`，row/col 1 起算；附换算好的 `a1`，跨表为 `items!B2`）。有未保存改动时检查拟保存字节（`buildSavePlan()` 的诊断，不写盘）；干净时检查磁盘。 |

`read_range` 读越界（超出 sheet 当前 `rows × cols`）明确拒绝并告知当前范围；空表任何范围都越界。

### 3.2 写工具（仅 `--allow-write`）

**一次调用 = 一笔 Document 事务**（`Document.apply({ ops: [op] })` 或 `save()`）。成功返回
`{ ok: true, revision, dirty, warnings, ...工具自己的定位信息 }`。

| 工具 | 参数 | Document op / 说明 | 成功时的定位信息 |
| --- | --- | --- | --- |
| `set_cells` | `range`、`values`、`sheet`? | `cells.set`。`values` 为 rows×cols 二维数组（单格范围也接受直接一个值），尺寸必须与 `range` 一致。单元格：string → 文本（`=` 开头也只是文本，公式要用 `set_formula`）；number → 数字字面量（`String(number)`）；null → 空文本；`{ "type": "text"\|"number", "value": "..." }` → 显式单元格（number 的 value 是字符串，可保留 `"1.50"` / `"001"` 原样）。 | `sheet`, `range`, `cellsSet` |
| `set_formula` | `cell`、`formula`、`sheet`? | `formula.set`。只写 `formula.tsv` 的旁路条目，不计算、不改 `data.tsv` 的值。`formula` 必须以 `=` 开头（否则 Document 返回 `transaction/bad-formula`）。 | `sheet`, `cell` |
| `clear_cells` | `range`、`sheet`? | `cells.clear`。清空值并删除范围内的公式条目；范围在现有数据之外是空操作。 | `sheet`, `range` |
| `append_rows` | `sheet`、`count` | `rows.append`。末尾追加 `count` 个空行（`count ≥ 1`）。 | `sheet`, `count` |
| `insert_rows` | `at`、`count`?、`sheet`? | `rows.insert`。`at` 是 A1 锚点（`"A3"` / `"3"` / `"items!A3"`），在它之前插入 `count`（默认 1）行；`当前行数 + 1` 等价于末尾追加。重映射样式 / 公式 / `freeze_rows`。 | `sheet`, `atRow`, `count` |
| `delete_rows` | `range`、`sheet`? | `rows.delete`。行范围 `"2:4"` / `"2"` / `"items!2:4"`。删除被仍存在的公式引用的行 → Document 整笔拒绝并原样返回 `transaction/bad-formula`（消息点名公式与引用片段）。 | `sheet`, `fromRow`, `toRow`, `count` |
| `insert_cols` | `at`、`count`?、`sheet`? | `cols.insert`。`at` 是 A1 锚点（`"B1"` / `"B"` / `"items!B1"`）；表尾插空列（`at >= 当前最大列数`）被 Document 拒绝（尾随空列在 `data.tsv` 里无法表达）。 | `sheet`, `atColumn`, `count` |
| `delete_cols` | `range`、`sheet`? | `cols.delete`。列范围 `"B:D"` / `"B"` / `"items!B:D"`。被公式引用 → 整笔拒绝。 | `sheet`, `fromColumn`, `toColumn`, `count` |
| `create_sheet` | `sheet` | `sheet.create`。`sheet` 即新目录名；保存时建目录并写 0 字节 `data.tsv`。重名 / 非法名由 Document 拒绝（`save/dir-taken` / `save/illegal-sheet-name` / `save/path-outside`）。 | `sheet` |
| `rename_sheet` | `sheet`、`to` | `sheet.rename`。改目录名并同步 `meta.name`；公式不自动改，可能提及旧名的公式数进 `warnings`。 | `sheet`, `to` |
| `delete_sheet` | `sheet` | `sheet.delete`。保存时整目录移到 `.trash/<目录名>-<时间戳>/`，永不 `rm`。 | `sheet` |
| `review_changes` | 无 | 复用 `Document.review()`（保存前审阅模型，上限 500 条）：`revision`、`sheets`（按 sheet 分组，`structure` + 各受管文件 `changes`）、`total/shown/hidden/limit/truncated`，另带 `dirty`。单元格 / 行改动附 A1 `a1`（`cell-modified` 为 `B2`，行增删为 `A<行号>`）。不读盘、不写盘、不改状态。 | — |
| `save` | 无 | `Document.save()`。成功返回 `written`（实际写出的 workbook 相对路径）、`applied`（结构动作 + 文件写的执行顺序）、`absorbedExternal`、`issues`（附 `a1`）、`dirty`、`revision`。 | 同左 |

`review_changes` 虽然是只读计算，但按任务分组归在写工具里、只在 `--allow-write` 模式暴露
（只读模式下文档不可能有未保存改动，也不提供保存入口）。

### 3.3 失败形状与码

- **Document 拒单**（`Document.apply` 返回 `{ ok: false, problems }`）：整笔事务没生效（revision、快照、
  磁盘都不动），payload 为 `{ ok: false, problems: [ ...原样... ] }`，工具结果 `isError: true`。
  `problems` 的 `code` 是 `transaction/*` / `save/*`（见 `spec/codes.md`），`message` 带具体原因与坐标，
  `sheet` / `row` / `col` 是 Document 的原始字段（**不改写**）。
- **MCP 自己的输入 / 范围校验**（发生在进 Document 之前）也用同一个 `problems` 数组：

| code | 含义 |
| --- | --- |
| `mcp/invalid-a1` | A1 坐标 / 范围 / 行范围 / 列范围 / 锚点语法坏、区间颠倒、缺 sheet、跨表前缀与 `sheet` 冲突等 |
| `mcp/out-of-range` | 超出 Excel 行列上限，或 `read_range` 超出 sheet 当前数据范围 |
| `mcp/bad-argument` | 缺必填字符串参数、`arguments` 不是对象、`values` 形状与范围不符、单元格值类型不支持 |
| `mcp/sheet-not-found` | 读工具引用了不存在的 sheet |
| `mcp/read-only` | 只读模式下调用了写工具 |
| `mcp/internal-error` | 执行中未预期的异常（包成工具错误返回，不让服务崩掉） |

协议级错误（未知工具、未实现方法、参数不是对象、JSON 解析失败）走 JSON-RPC `error`，不是工具 `isError`。

## 4. 保存与冲突语义

- **`save` 就是 `Document.save()`**：先 `checkExternal()` 再 `buildSavePlan()`。`buildSavePlan` 对拟写出的
  字节跑完整 check；有 error → `blocked: true`、`written: []`、`issues` 原样返回，一个字节不写。
  成功则只写变化的文件（行级 patch / 结构动作），返回 `written` / `applied` / `absorbedExternal`。
- **冲突不覆盖**：外部改动与本地未保存改动落在同一单元（`data.tsv` 整行、`style.css` 规则、
  `formula.tsv` 坐标、`meta.toml` 键、目录名）且结果不等 → 返回 `isError: true`，
  payload `ok: false`、`conflict: { file, files, conflicts }`；`conflicts` 每项带
  `kind` / `category: "conflicting"` / `code` / `unit` / `base` / `ours` / `theirs`，盘上零变化。
  冲突时若 `save()` 因 TOCTOU 只报文件、没有单元清单，工具会再调用一次 `checkExternal()`（只读）
  补齐 `conflicts`，绝不因此重试写盘。
- **没有 force / 覆盖 / 自动合并工具**：冲突后 `Document.phase` 变为 `conflict`，再次 `save` 仍返回
  同一冲突；调用方应查看三元后自行决定（重新打开 MCP 进程 / 外部修复 / 丢弃本地重新开始）。
  不提供 `resolveKeepMine` 的 MCP 入口，确保"绝不静默覆盖别人的改动"。
- **只对方改、我方没碰的单元**（不同行 / 不同键）不是冲突：保存照常写我们的区间，对方改动保留并在
  `absorbedExternal` 里报告（Document 既有口径）。
- **没有自动保存、没有 watcher**：外部改动只在 `save` / 显式 `check_workbook` 时被看到；
  工具调用之间文件被改不会改变内存快照。

## 5. 协议版本与传输

- 传输：**stdio**，换行分隔的 JSON-RPC 2.0 消息（与官方 MCP stdio 传输一致；单条消息上限 10 MiB）。
- 协商：`initialize` 回显客户端请求的受支持版本；不认识则回最新支持版本 `2025-11-25`
  （与官方 SDK 的协商行为一致）。
- 支持版本：`2025-11-25`、`2025-06-18`、`2025-03-26`、`2024-11-05`。
- 实现的方法：
  - `initialize`（返回 `protocolVersion`、`capabilities: { tools: { listChanged: false } }`、
    `serverInfo: { name: "sheetdown", version: "0.1.0" }`、写明模式与 A1 口径的 `instructions`）
  - `notifications/initialized`（以及其它通知：无 id，一律不回应）
  - `ping` → `{}`
  - `tools/list` → `{ tools: [...] }`（只读模式过滤掉写工具；不做分页，不返回 `nextCursor`）
  - `tools/call` → 工具结果（`content` 文本 JSON；协商版本 ≥ `2025-06-18` 时同时给 `structuredContent`；
    失败时 `isError: true`）
- JSON-RPC 错误：`-32700` 解析失败、`-32600` 非法请求（含 batch 数组，不支持）、`-32602` 参数错 /
  未知工具、`-32601` 未实现方法、`-32603` 内部错误。

## 6. 明确不做（第一版）

- HTTP / SSE 传输、OAuth / 鉴权 / 多客户端。
- `resources/*`、`prompts/*`、`sampling/*`、`roots/*`、`completions/*`、`logging/*`、`tasks/*`；
  请求这些方法返回 `-32601 Method not found`。
- 订阅 / 列表变化通知（不发送 `notifications/tools/list_changed`，也不发送进度通知）、请求取消处理。
- 图形界面耦合、应用内 AI 面板、watch 自动重载。
- 自动保存与跳过 `--allow-write` 的后门。
- 多 workbook 同时打开（一个进程一个 workbook）。
- 冲突解决工具（`resolveKeepMine` / `resolveMerge` / `resolveReload`）与 force 覆盖。
- 样式（`style.css`）、`meta.toml`、xlsx 导入导出、`sd fmt` 的 MCP 工具（第一版工具集只覆盖单元格值 /
  公式 / 行列 / sheet 结构；这些可以后续按同一事务口径追加）。
- 协议层依赖官方 `@modelcontextprotocol/sdk`：其 1.32.2 运行时依赖含 express / hono / ajv / zod / jose /
  cors / eventsource 等 18 个包、约 4.5 MB，对只需要 stdio + tools 的 server 过重，故手写最小子集
  （理由与代价见 ADR-016）。

## 7. 验证

- 单测（`packages/mcp/test`）：
  - `a1.test.ts`：A1 解析 / 大小写 / 引号表名 / 上限 / 颠倒。
  - `tools.test.ts`：全部 17 个工具的成功路径与拒单路径（非法 A1、越界、只读模式下写工具被拒、
    删除被公式引用的行 / 列、形状不符、Document problems 原样返回、保存闸门）。
  - `protocol.test.ts`：initialize / 版本协商 / 通知 / ping / tools/list / tools/call /
    `structuredContent` 版本差异 / JSON-RPC 错误。
- CLI 单测（`packages/cli/test/mcp.test.ts`）：参数校验、非 workbook 启动失败、其它命令拒绝 `--allow-write`。
- 集成测试（`packages/mcp/test/integration.test.ts`）：**真的 spawn `packages/cli/dist/bin.js mcp` 子进程**，
  用 stdio JSON-RPC 跑 `initialize → tools/list → read_range → set_cells → review_changes → save`
  并直读磁盘确认字节；只读模式确认写工具不在列表且被拒；MCP 运行期间外部改 `data.tsv` 后 `save`
  必须返回冲突详情且磁盘保持外部内容；每次测试结束关闭 / 必要时强制杀掉子进程（Windows 用 `taskkill` 兜底）。
