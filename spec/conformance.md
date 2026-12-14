# conformance — 语言无关的黄金用例

> 状态：v1 · 本章不占格式章节号，描述的是**验收方式**，不是格式语义。
> 用例在 `packages/conformance/cases/`，TS runner 只是第一个实现，**可以替换**。

格式 v2 的长期承诺是“可以有第二实现（C# / Rust / Unity 管线）”。第二实现能不能对上规范，
靠的就是这套用例：输入是字节，期望也是字节/值，不依赖 TypeScript 的类型、包名或 API。

三条纪律，比任何一条比较规则都重要：

1. **期望值由规范推导，不是从实现抓下来的。** 写一条用例的顺序永远是：先写 `why`（守哪条规范）→
   按规范推出期望字节/诊断 → 再跑。实现跑不过就是发现了 bug。
2. **没有 `--update`。** 不允许自动覆盖 `expected/`：把实现输出写成期望值，等于把 bug 洗白成规范。
   要改期望值，必须回退到第 1 步，说明是哪条规范变了。
3. **实现与用例打架时先改实现。** 规范文本（`spec/0*.md`）与用例共同构成契约；改不动实现就先发
   RFC，不许把用例改成“实现现在的样子”。

## 1. 目录结构

```
packages/conformance/
  cases/
    <group>/<name>/          用例名 = 相对 cases/ 的路径（/ 分隔）
      case.json              跑什么命令、期望退出码、期望诊断
      input/                 输入：一个完整的 workbook（或 workbook 所在的小目录）
      expected/              期望：fmt 后的字节；或 xlsx 往返的语义快照
```

- `case.json` 的 `name` **必须等于**用例目录的相对路径（如 `tsv/bom-crlf`），runner 会校验。
- 用例名是稳定标识，写进失败报告，不随文件重排改名。
- 一个用例只测一件事；一个用例里的所有文件都参与比较。

## 2. `case.json`

```json
{
  "version": 1,
  "name": "meta/unknown-keys-and-literals",
  "command": "fmt",
  "workbook": "input",
  "why": "未知键逐键 warn 且原样写回；写回只保证值语义……",
  "spec": ["01 §6"],
  "expect": {
    "exitCode": 0,
    "issues": [
      { "level": "warn", "code": "sheet/unknown-key", "file": "items/meta.toml", "sheet": "items" },
      { "level": "warn", "code": "sheet/unknown-key", "file": "items/meta.toml", "sheet": "items" },
      { "level": "warn", "code": "layout/not-canonical", "file": "items/meta.toml" }
    ]
  }
}
```

| 字段 | 必填 | 含义 |
| --- | --- | --- |
| `version` | 是 | 用例格式版本，当前恒为 `1`。只升版，不猜旧格式。 |
| `name` | 是 | 用例名，必须等于目录相对路径。 |
| `command` | 是 | `fmt` / `fmt-check` / `check` / `import` / `roundtrip`，见第 3 节。 |
| `workbook` | 否 | workbook 相对用例根的路径，默认 `input`。`input` 里放 workbook 的同级文件（比如 v1 的 `X.sd`）时用它指定。 |
| `target` | `import` 必填 | `import` 的目标目录，相对用例根、必须已存在；runner 会把它拷到临时副本里再跑，断言目标逐字节不变。 |
| `why` | 是 | 一句话说清这条用例守哪条规范、为什么值得一条。失败时原样打出来。 |
| `spec` | 是 | 对应 `spec/` 的章节号（如 `02 §4`），方便回头查。 |
| `expect.exitCode` | 是 | 用例命令的期望退出码。 |
| `expect.issues` | 是 | `sd check --json` 在 `input` 上的期望诊断，**多重集**（见 4.2）。 |
| `expect.sheets` | 否 | 期望发现的 sheet 目录名，按显示顺序；不给就不比。 |
| `expect.discards` | 否 | 期望的导入丢弃报告，按顺序比：`{sheet, feature, count, location}`。`detail`（"共 N 处，首个在 …"）是文案，不进契约。 |

`expect.issues` 对**每条用例**都生效（包括 `fmt` / `roundtrip`）：它钉住输入本身的诊断，
所以“输入应该是干净的”这种事不用靠注释表达。

## 3. 命令与最小 CLI 契约

第二实现只要能提供下面这套子命令与退出码，就能自己写 runner；用例格式不关心你在内部怎么实现。

| 子命令 | 参数 | 退出码 | 说明 |
| --- | --- | --- | --- |
| `check` | `<目录>` | 0 无 error；1 有 error；2 用法错 | 只读。人读输出不进契约，`--json` 才是。 |
| `check` | `<目录> --json` | 同上 | 输出 `sd check --json` 契约（`spec/README.md`：顶层 `version`/`issues`/`summary`，issue 固定 `level`/`code`/`file`/`message`，`sheet`/`row`/`col` 有才出现；`file` 是 workbook 相对路径；末尾一个换行）。 |
| `fmt` | `<目录>` | 0 成功；1 有 error / 自检拦住；2 用法错 | 把受管文件写成规范形态；有 error 就一个字节不写。 |
| `fmt` | `<目录> --check` | 0 已规范；1 需要格式化 | 只检查不写。 |
| `import` | `<xlsx> <目录>` | 0 成功；1 失败；2 用法错 | 目标必须为空（或只有 `index.sd`）。 |
| `export` | `<目录> <输出.xlsx>` | 0 成功；1 失败（含源有 error）；2 用法错 | 源有 error 一个字节也不导。 |
| `init` | `<目录>` | 0 成功；1 失败；2 用法错 | 只写 `index.sd`。 |

退出码口径：**error → 1，warn → 0**；用法错（参数不对、路径不存在）才是 2。
`check` 的 stdout 才是契约；stderr 的自由文案不进用例。

`roundtrip` 不是 CLI 子命令，是本套用例对“导出 → 导入”这一对操作的组合表达：
`export` 一个 workbook，再 `import` 回来，比对语义快照（见 4.3）。第二实现可以把它实现成
`sd export` + `sd import` 两步，只要比较的是同一份快照。

## 4. 比较规则

### 4.1 `fmt`：整树逐字节

`expected/` 是**整个 workbook 目录**在 `fmt` 之后的期望字节：

- 文件存在 / 缺失也算差异（多一个文件、少一个文件都是失败）。
- 文本按字节比较，**不做任何归一**：CRLF 与 LF、BOM、行末制表符都是差异。
  所以夹具必须以字节入库（见第 6 节）。
- `expected/` 里的非受管文件（README、图片之类）也必须原样出现：它们证明 `fmt` 没有多写、没有乱删。
- 期望退出码非 0 的 `fmt` 用例**不带 `expected/`**：runner 转而断言输出与 `input/` 一个字节都不差
  （“有 error 就不给可保存的文本”）。

空目录不参与比较（git 也不存空目录）。

### 4.2 `check`：诊断多重集

只比 `(level, code, file, sheet, row, col)` 这六个字段：

- **不比 `message`**。文案可以改、可以翻译，`code` 不能改（`spec/codes.md` 是契约）。
- **不比顺序**。比较前按稳定键排序，输出差异时分别列出“少了什么 / 多了什么”。
- **按多重集比，不是集合**。同一个键可能合法地出现多次（例如 `meta.toml` 里两个未知键都是
  `sheet/unknown-key`，没有行列可区分）。去重会让“少报一条”看起来通过。
- 字段缺省与“空值”等价（没有 `row` 就按空比）。**不要**把 `message` 当第二判据，也不要比
  `summary`（它是派生值：error 数 > 0 → 退出码 1）。

契约细节（06 章没有写死、但用例钉住的部分）：

- `layout/not-canonical` 是**文件级**诊断，只带 `file`，不带 `sheet` / `row` / `col`；
  在 sheet 内读取产生的诊断（`tsv/*`、`style/*`、`formula/*`、`sheet/*`）带 `sheet`。
- `file` 是 workbook 相对路径，`/` 分隔；v1 判定里指向同级 `X.sd` 时就是那个文件名（如 `demo.sd`）。

### 4.3 `import` / `export`：语义快照，不比 xlsx 字节

xlsx 是 zip，压缩器、时间戳、库版本都会让同样的数据产出不同字节，**逐字节对拍没有意义**。
所以只比“导回来之后读到的东西”：

- 表名（Excel 表名 = sheet 目录名，不是 `meta.name`）；
- 每个格子的值，且**文本与数字分开**：文本是 JSON 字符串，数字是 `{ "number": "字面量" }`
  （`1` 与 `001` 在数字模式里是不同字面量，必须能表达）；
- 公式集合：`{ "cell": "C3", "source": "=SUM(C1:C2)" }`，按坐标排序（导入顺序不是语义）。

丢弃报告也进快照（`expect.discards`），按 `{sheet, feature, count, location}` 比：

- 导出侧给"看起来像数字的文本"写 `numFmt = "@"` 只是为了把值钉成文本，**不算用户设的样式**
  （04 §3）：自己写出去的东西不能在导回来时反咬自己一口。百分比、日期、货币等 numFmt 照旧算样式。
- 只写了 numFmt 的格子会被解析库物化出默认字体（Calibri 11、主题色 1）；默认字体颜色不是"用户设了颜色"。

快照放在 `expected/sheets.json`：

```json
{
  "sheets": [
    {
      "name": "items",
      "rows": [
        ["id", "name", "qty"],
        [{ "number": "1" }, "哥布林", { "number": "0.5" }]
      ],
      "formulas": [{ "cell": "C3", "source": "=SUM(C1:C2)" }]
    }
  ]
}
```

比较是逐值定位的（路径如 `sheets[0].rows[2][1]`），失败报告直接指到那个格子。
数字经 xlsx 走一趟 double，字面量会归一（`.5` → `0.5`、`1.50` → `1.5`），这是 04 §2 写明的口径，
快照要如实写：**这不是用例在迁就实现，而是规范承认的损耗**。

## 5. 规范形态：实现无关的要点

这些是写用例和写第二实现时最容易踩的坑，都从 01–05 章推出来：

- **文本的最小引号**：写出时只有“内容匹配数字模式”的文本才加引号（02 §8）。
  所以文本 `1e5`（不是数字）在规范形态里**不带**引号；输入 `"1e5"` 会被 `fmt` 去掉引号。
  反过来 `"123"`、`"007"` 的引号必须保留，否则读回来会变成数字。
- **行末空单元格省略**（02 §8.1）：最宽行被行末空格子撑出来的列，在规范形态里会消失。
  文件从 3 列变 2 列是**正常**的，语义没变（02 §3：短行按最大列数补齐）。
- **BOM / CRLF 不是语义**（02 §2）：规范形态是无 BOM + LF。读到 BOM 同时发 `file/bom`（warn）
  与 `layout/not-canonical`（warn），这是有意叠加（`codes.md`）。
- **`style.css` 的 decl 原文原样写出**（03 §1）：不删尾随 `;`、不改颜色大小写、不重排属性。
  `fmt` 只收拢规则之间与括号外的空白；括号内 `decl` 的空白与换行**不在**规范化范围内。
- **空 `index.sd` 保持 0 字节**（01 §5）：文件存在就合法，`fmt` 不得补 `version = 2`。
- **`meta.toml` / `index.sd` 写回只保证值语义**（01 §5、01 §6）：`0x10` → `16`、`1.0` → `1`、
  内联表 → 表段（表段排到最后）、注释不保留；未知键保留（值语义层面）。
- **数字保留字面量**（02 §4）：`001` 不会变成 `1`，`1.50` 不会变成 `1.5`。
  但一经 xlsx 就变成 double，`String(n)` 是规范口径（04 §2）。
- **公式写回按行升序、同行列升序**（05 §4）；重复坐标是 error，写回被拦但两条都读进来（05 §5）。

## 6. 夹具的字节纪律

`packages/conformance/cases/**` 在 `.gitattributes` 里是 **`-text`**：

- 仓库级 `* text=auto eol=lf` 会把 CRLF 洗成 LF。BOM / CRLF 本身就是用例内容，
  被洗掉之后用例会**静默变成 no-op**（期望与输入一样，永远通过）。
- 这条规则和 `packages/codec/test/fixtures/**`、`scripts/fixtures/**` 同级，已有的坑不要再踩一次。
- biome 也忽略 `packages/conformance/cases`：格式化工具不该碰夹具字节。

新增用例时，先确认 `git check-attr -a <夹具路径>` 显示 `text: unset`，再提交。

## 7. 怎么写一条新用例

1. 在 `spec/0*.md` 里找到要守的规则，写 `why` 与 `spec`。
2. 手工写出 `input/` 的字节（必要时用临时脚本生成 BOM / CRLF，脚本不要提交）。
3. 按规范推出 `expected/`（或 `expect.issues` / `expected/sheets.json`）。这一步不许跑实现。
4. 跑 `npm run conformance`：
   - 通过 → 用例有效；
   - 失败 → 先判断是期望错了还是实现错了。实现错了：另开提交修实现，并在回执/PR 里点名；
     规范本身有歧义：停下来发 RFC，不许把用例写成“实现现在的样子”。
5. 一个用例只表达一件事；如果一条用例里混了三条规范，失败时没人知道该改哪。

写用例时不要：

- 不要为了“让 CI 绿”删掉断言或放宽比较键；
- 不要在 `expected/` 里留实现输出（`cp` 输出目录当期望值 = 第 1 条纪律的反面）；
- 不要用 xlsx 字节做期望值。

## 8. 现有用例

| 用例 | 命令 | 守的规范 |
| --- | --- | --- |
| `tsv/number-literals` | fmt | 02 §4 §5 §8：数字七边界、`\s`、整格 `\"`、内部引号原样、`\\s`；最小引号（`"1e5"` → `1e5`） |
| `tsv/row-end-empty-cells` | fmt | 02 §3 §8：行末空格子不是语义，最宽行撑出的列在规范形态里消失 |
| `tsv/bom-crlf` | fmt | 02 §2 §8：BOM + CRLF → 无 BOM + LF；顺便守夹具的 `-text` 纪律 |
| `tsv/illegal-escape` | fmt | 02 §5 §9：未知转义 / 孤立反斜杠是 error，带行列；有 error 一个字节不写 |
| `style/cancel-values` | fmt | 03 §1 §4 §5：三态取消值；decl 原文（颜色大小写、尾随 `;`）不动 |
| `style/selector-errors` | check | 03 §2 §6：三档选择器错误都归 `style/selector-kind`，不混报 |
| `formula/sort-order` | fmt | 05 §4：乱序输入收敛到行升序、同行列升序 |
| `formula/duplicate-coordinate` | fmt | 05 §2 §4 §5：`A01` 与 `A1` 同格；重复坐标 error 且写回被拦 |
| `meta/unknown-keys-and-literals` | fmt | 01 §6：未知键逐键 warn 且写回；`0x10`/`1.0`/内联表的值语义；同键诊断是多重集 |
| `index/empty-file` | fmt | 01 §5：空 `index.sd` 合法且空进空出 |
| `index/unknown-key` | fmt | 01 §5：未知顶层键保留；不是 error |
| `workbook/discovery` | check | 01 §2 §9：点开头 / 无 `data.tsv` 的目录不是 sheet；同级残留 `X.sd` 是 warn |
| `workbook/v1-layout` | check | 01 §9：没有 index.sd 但同级有 `X.sd` → 只报一条 error 就返回 |
| `xlsx/roundtrip` | roundtrip | 04 §2 §3 §6：导出再导入后表名/值/公式一致、**丢弃条目为 0**；数字字面量按 `String(n)` 归一 |
| `import/non-empty-target` | import | 04 §1 §6：目标非空必须拒，退出码 1，目标目录逐字节不变 |
| `fmt-check/clean` | fmt-check | 02 §9：已规范 → 0，且一个字节不写 |
| `fmt-check/dirty` | fmt-check | 02 §9：需要格式化 → 1（`check` 此时是 0），且一个字节不写 |

## 9. 第二实现怎么接入

runner 是可替换的，用例不是。两种接法：

- **最省事**：实现第 3 节的 CLI，按第 4 节的比较规则写一个自己的 runner，读同一批 `case.json`。
- **不想写 runner**：把 TS runner 当作参考实现，导出它跑出的中间结果（实际输出树 / 诊断列表 /
  语义快照）逐项对照；比较规则必须逐字一致（尤其是“不比 message”“多重集”）。

版本演进：`case.json` 的 `version` 变了才允许改结构；新增命令是升版，改比较键也是升版。
`expected/` 的路径（`expected/sheets.json`）属于 v1 契约。
