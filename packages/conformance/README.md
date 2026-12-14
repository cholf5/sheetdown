# @sheetdown/conformance

语言无关的黄金用例与 runner。用例格式、比较规则、最小 CLI 契约都在
[`spec/conformance.md`](../../spec/conformance.md)。

```bash
npm run conformance        # 跑 cases/ 下全部用例
```

只有这一个命令。**没有 `--update`**：期望值由规范推导，跑出来的实现输出不许写回 `expected/`。

## 目录

```
cases/            用例数据（唯一真相源，按字节保存：.gitattributes 里是 -text）
src/case.ts       读 case.json 并校验形状
src/compare.ts    诊断多重集 / 文件树逐字节 / 语义快照的比较原语
src/runner.ts     在临时副本上跑 check / fmt / roundtrip
src/report.ts     失败报告（用例 → 规范 → 文件 → 行 → 多了/少了什么）
test/             vitest 入口（`npm run conformance` 跑的就是它）
```

runner 可替换：第二实现只要能提供 `check --json` / `fmt` / `export` / `import` 的退出码与诊断，
就可以自己写一个读同一批 `case.json` 的 runner。用例本身不依赖 TypeScript。
