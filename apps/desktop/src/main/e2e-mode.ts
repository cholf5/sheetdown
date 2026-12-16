/**
 * e2e 模式：`scripts/e2e-dev.mjs` / `scripts/e2e-packaged.mjs` 启动子进程时带 `SHEETDOWN_E2E=1`。
 *
 * 为什么要有这一层：e2e 经常留下没保存的窗口，主进程的关窗 / 关标签 / 退出守卫会弹模态确认框；
 * Playwright 的 `close()` 等不到用户点按钮，进程就永远退不掉。跑一天的 e2e 会在后台上百个
 * Electron，最后把宿主内存吃满（真实事故：Cindy 被 OOM 杀掉）。这里让测试进程**不弹任何确认、
 * 直接退**，脏不脏都一样。
 *
 * 这是测试与产品行为的隔离层，不是给用户的开关：不暴露到设置页，也不写进面向用户的文档。
 * 变量不存在（或不是 `1`）时，产品行为与原来完全一致。
 */
export const isE2E = process.env.SHEETDOWN_E2E === '1';
