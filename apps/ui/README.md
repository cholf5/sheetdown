# apps/ui — 渲染层（React + Univer，只读）

一个 workbook 的只读视图：左边 sheet 列表、中间 Univer 网格、底下诊断面板。

```
apps/ui/
  index.html
  src/main.tsx           # React 挂载
  src/App.tsx            # 侧栏 / 网格 / 诊断三块，命令的接线
  src/grid-projection.ts # toGrid：快照 → 网格（只做这一个方向）
  src/commands.ts        # 命令注册表（run 的渲染层实现 + 快捷键匹配）
  src/univer/adapter.ts  # 唯一 import @univerjs/* 的地方
  test/                  # toGrid 与快捷键匹配的单测
```

## 三个硬边界

1. **不碰 fs、不 import `node:*`**。所有文件操作走 `window.sheetdown`（preload 暴露的四个方法）。
2. **不解析格式**。不 import `@sheetdown/codec` 的任何 parse / serialize，不拼 `data.tsv`，
   不读 `style.css`。进来的只有快照类型（`@sheetdown/model` 的 `SheetSnapshot`）与主进程算好的列宽数字。
3. **没有写路径**。这条更彻底：没有任何命令会回写快照，Univer 拿到的是值的副本。

## toGrid 的形状

`toGrid(source, sheetDir)` → `Grid`：

```ts
interface Grid {
  sheet: string;                      // sheet 目录名（身份）
  title: string;                      // meta.name，缺省是目录名
  rows: readonly (readonly string[])[]; // 值；空单元格是 ''；数字保留原始字面量
  rowCount: number;
  columnCount: number;
  columnWidths: readonly (number | null)[]; // 像素；null = 默认列宽
}
```

只有 `toGrid`，没有 `fromGrid`：编辑回路落地时再加反方向，并且那时才开始对拍。

## 命令注册表

`id / title / shortcut / enabled` 只有一份，在 `apps/desktop/src/shared/commands.ts`
（主进程建菜单也用它）。`run` 按端注册：主进程跑原生动作，渲染层跑状态切换。
本轮四个命令：

| id | 标题 | 快捷键 | 渲染层做什么 |
| --- | --- | --- | --- |
| `workbook.open` | 打开 workbook… | CmdOrCtrl+O | `window.sheetdown.open()` |
| `workbook.reload` | 重新加载 | CmdOrCtrl+R | `window.sheetdown.reload()` |
| `sheet.select` | 切换 sheet | — | 接收 sheet 目录名，切当前表 |
| `sheet.next` | 下一张 sheet | CmdOrCtrl+PageDown | 循环切下一张 |

## 只读是怎么保证的

Univer 侧四道闸：不渲染编辑界面（无工具栏 / 无表头菜单 / 无右键菜单 / 无公式栏）、
`workbook.setEditable(false)`、每次只挂一张 sheet（切表就换一份工作簿）、数据源是副本。
e2e 会在网格上真的敲字，然后断言值没变。

## 诊断面板

`checkWorkbook` 的输出**原样**展示（级别 / code / 文件与位置 / 消息 / 统计），UI 不新增、
不合并、不重新判断任何一条。样式渲染下一轮。

## 开发

渲染层没有独立的 dev server：`npm run dev` 在仓库根目录启动 electron-vite，
它会以 `apps/ui` 为 renderer root。单测：`npm test`（仓库根目录，vitest 会跑 `apps/*/test`）。
