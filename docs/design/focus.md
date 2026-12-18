# 浮层焦点归还（v0.1）

> 状态：已实现（`apps/ui/src/univer/adapter.ts` 的 `focusGrid`、`apps/ui/src/App.tsx` 的
> `restoreGridFocus`，e2e 公共断言 `apps/desktop/e2e/focus.mjs` 与
> `apps/desktop/e2e/overlay-focus.test.mjs`）。
> 读者：作者与实现者。这里只写结论与边界。

## 0. 结论先行

1. **覆盖在网格之上的浮层关掉后，键盘焦点必须回到真正的网格目标**，不是 `body`、不是残留的对话框
   内部、也不是 Univer 隐藏的文档编辑器画布。
2. **归还路径只有一条**：浮层关闭 → `restoreGridFocus()`（给 React 一个宏任务把浮层卸掉；若下一轮
   已弹出另一个模态则不抢）→ `GridAdapter.focusGrid()`。网格正在挂载 / 重建（切标签、跨表跳转、
   加行重建）时由适配器按帧等真正可聚焦的表画布出现，而不是把焦点交给 `body` 或随便一块画布。
3. **浮层分两类**：
   - **网格浮层（必须归还网格）**：快速打开、定位、内容搜索、设置页、快捷键一览、审阅面板
     （含草稿差异）、冲突面板、外部改动差异面板、筛选面板、查找 / 替换浮条、网格右键菜单（Esc）。
     不论用 Esc、取消 / 关闭按钮还是执行动作关掉，焦点都回网格（查找 / 替换浮条先把焦点还给打开
     前的网格目标，找不到再走 `focusGrid`）。
   - **模态确认 / 表单（不承诺"回网格"）**：排序范围外引用的确认框、删除 sheet 的确认框、导入命名框、
     导入更新预览框、行内重命名。它们是某条具体动作的中途一步，也可能在欢迎页 / 侧栏上打开，
     关闭后的落点由该动作决定；有网格时目前也走同一条归还路径，**没有网格时 `body` 是明确允许的
     落点**。回归只要求它们的焦点不滞留在对话框内部；网格浮层则严格要求 `activeElement` 在网格内。
4. **公共回归**：`apps/desktop/e2e/focus.mjs` 把"网格焦点"的判据写在一处
   （`waitForGridFocus` / `waitForFocus` / `typeOpensCellEditor`），`overlay-focus.test.mjs`
   逐一打开并关掉各个网格浮层断言落点与可编辑；各浮层的既有 e2e 也补上了关掉后的焦点断言。

## 1. 为什么不能随便 `querySelector('[data-u-comp="render-canvas"]')`

Univer 给**每个文档渲染单元**都挂一块 `data-u-comp="render-canvas"` 的画布。容器里真实的情况是：

```
[data-testid="grid"]
  ├─ canvas#univer-doc-main-canvas[data-u-comp="render-canvas"]          （0×0，隐藏的格内编辑器文档画布）
  ├─ canvas#univer-sheet-main-canvas_<unitId>[data-u-comp="render-canvas"][data-u-unit-id="<unitId>"]  （真正画表的画布）
  └─ div#__editor___INTERNAL_EDITOR__DOCS_NORMAL[data-u-comp="editor"]   （真正收键盘输入的隐藏 contenteditable）
```

隐藏的文档编辑器画布在 DOM 里排在表画布**前面**，没有 `data-u-unit-id`。把它当"网格"会出三件事：

- 聚焦它会走进 Univer 的 `focusin` 纠偏路径，把键盘焦点转给内部编辑器；工作簿刚打开 / 重建、
  引擎还没就绪时，这一下按键会被丢掉；
- 它还会污染"最近一次获得焦点的网格元素"的记录，下一次归还继续聚焦错对象；
- 工作簿刚打开时表画布是**异步挂上来的**（打开后几百毫秒），原来"找不到就什么都不做"等于把焦点
  留在 `body` 或等着引擎自己抢焦点——第一次打字可能打空。

**真正的网格焦点目标**因此只有两类：

- 带 `data-u-unit-id` 的表画布 `[data-u-comp="render-canvas"][data-u-unit-id]`；
- `[data-u-comp="editor"]`（Univer 的隐藏格内输入元素，也是正常点击网格后 `activeElement` 的落点）。

## 2. 实现

### 2.1 `GridAdapter.focusGrid()`

1. 先清掉上一次的等待计时器（多次关闭浮层只保留最后一次）。
2. 若活动元素已经是合法的网格目标，直接算成功。
3. 若表画布还没挂出来（`[data-u-comp="render-canvas"][data-u-unit-id]` 不存在），按 16ms 重试，
   最多 300 次（约 5 秒）。**等待期间一旦用户把焦点移到别处**（活动元素不是 `body` / `null`，
   也不是网格内元素）立即停手，不抢焦点。
4. 表画布挂出来后：优先放回最近一次获得焦点的合法网格目标（且 `lastFocusedInGrid` 只记录合法目标，
   不记隐藏文档画布）；否则聚焦表画布，再直接聚焦 `[data-u-comp="editor"]` 保证紧跟着的那一下
   按键不会在 Univer 的微任务空档里丢失。

### 2.2 `restoreGridFocus()`

`App.tsx` 里所有浮层的关闭回调共用它：请求序号 +1，由一条 `useEffect` 在这次关闭的 React 提交之后执行。

```
restoreGridFocus() {
  setFocusRestoreNonce((current) => current + 1);
}

useEffect(() => {
  if (focusRestoreNonce === 0) return;
  if (document.querySelector('[role="dialog"][aria-modal="true"]') !== null) return; // 新模态已开
  adapterRef.current?.focusGrid();
}, [focusRestoreNonce]);
```

- 放在 `useEffect` 里：React 已经把浮层从 DOM 卸掉之后才聚焦，否则焦点还停在马上要移除的
  输入框 / 按钮上，卸掉时浏览器会把它丢给 `body`。不用 `setTimeout 0` 赌提交时机——慢机器上
  定时器偶尔先醒，看到模态还在就提前放弃，随后对话框卸掉时焦点落到 `body`（macOS CI 上
  冲突调和后偶发）。
- 检查模态：审阅里点「保存」撞上冲突时，冲突面板可能紧接着出现；这时焦点属于新模态，不抢。
- 没有网格（欢迎页）：`adapterRef.current === null`，什么都不做，`body` 是允许的落点。

### 2.3 各浮层的关闭入口

| 浮层 | 关闭入口（都走 `restoreGridFocus`） | 回归 |
| --- | --- | --- |
| 快捷键一览 | Esc / 关闭按钮 → `closeShortcuts` | `settings.test.mjs`、`overlay-focus.test.mjs` |
| 设置页 | Esc / 关闭按钮 → `closeSettings` | `settings.test.mjs`、`overlay-focus.test.mjs` |
| 快速打开 | Esc / 打开完成 → `closeQuickOpen` | `quick-open.test.mjs`、`overlay-focus.test.mjs` |
| 定位 | Esc / 跳转完成 → `closeGoTo` | `go-to.test.mjs`、`overlay-focus.test.mjs` |
| 内容搜索 | Esc / 打开命中 → `closeWorkspaceSearch` | `workspace-search.test.mjs`、`overlay-focus.test.mjs` |
| 审阅 / 草稿差异 | Esc / 关闭按钮 / 面板内保存完成 → `closeReview` | `review.test.mjs`、`draft.test.mjs`、`overlay-focus.test.mjs` |
| 冲突面板 | Esc / 暂不处理 / 调和成功 / 重载成功 / 覆盖成功 → `closeConflict` | `conflict.test.mjs`、`overlay-focus.test.mjs` |
| 外部改动差异 | Esc / 关闭按钮 → `closeExternalDiff` | `external-watch.test.mjs` |
| 筛选面板 | Esc / 取消 / 确定 / 清除 → `closeFilter` | `filter.test.mjs`、`overlay-focus.test.mjs` |
| 查找 / 替换浮条 | Esc / 关闭 → `closeFind`（先还进入前的网格目标，否则 `focusGrid`） | `find-replace.test.mjs` |
| 排序确认框 | Esc / 取消 / 确认 → 归还网格 | `sort.test.mjs`、`context-menu.test.mjs` |
| 删除确认框 | Esc / 取消 / 确认 → `closeDeleteConfirm` | `workbook-sheets.test.mjs`、`undo.test.mjs` |
| 导入命名 / 更新预览 | 取消 / 成功关闭 → 归还网格 | 现有导入用例 |

模态确认框与表单类同样在网格上打开时走归还；它们没有网格时（欢迎页、只开工作区）允许停在 `body`。

## 3. 明确允许的非网格落点

- **`body`**：只有两种情况允许——① 页面根本没有网格（欢迎页 / 只开了工作区还没打开 workbook）；
  ② 模态确认 / 表单类窗口在没有网格时关闭。
- **对话框内部**：任何时候都不允许滞留（活动元素不能在 `[role="dialog"][aria-modal="true"]` 内）。
- **Univer 隐藏文档画布**：永远不算网格（e2e 判据显式排除 `render-canvas:not([data-u-unit-id])`）。

## 4. 验收 / 回归工具

- `apps/desktop/e2e/focus.mjs`
  - `waitForFocus(page, ['grid' | 'body', ...], what)`：等活动元素到位、对话框卸掉；
  - `waitForGridFocus(page, what)`：网格浮层专用，只接受网格内合法目标；
  - `typeOpensCellEditor(page, key)`：焦点回网格后直接敲字符能打开格内编辑器（再 Esc 取消）。
- `apps/desktop/e2e/overlay-focus.test.mjs`：一条公共回归，逐一经过快捷键、设置、定位、快速打开、
  内容搜索、审阅、冲突、筛选等浮层，关掉后断言公共焦点不变量；无网格的欢迎页单独验证允许 `body`。
- 既有各浮层用例里的断言：`settings` / `quick-open` / `go-to` / `review` / `conflict` /
  `external-watch` / `filter` / `workspace-search` / `find-replace` / `sort` / `draft` /
  `workbook-sheets`。
- 只验 Windows；e2e 只跑相关文件。
