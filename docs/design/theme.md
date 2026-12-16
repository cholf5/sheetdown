# 主题：system / light / dark（只作用于外壳）

> 状态：已实现（2026-12-17）。决策记录见 ADR-027。

## 1. 目标与关键取舍

桌面壳支持三档主题偏好：`system`（默认，跟随系统深浅色）、`light`、`dark`。

**关键取舍：主题只作用于外壳，网格画布保持文件真实颜色。**

- 主题覆盖：侧栏、菜单、状态栏、工具栏、对话框、浮层、标签栏、工作区树、提示条、右键菜单。
- 网格画布**不参与**主题：不加 `filter`、不做反色、不改单元格背景 / 文字颜色。
- 一句话：**深色模式不改表格颜色，屏幕色就是文件色。**

为什么：这个产品的 `style.css` 是数据。策划在 `style.css` 里写 `bg: #FFCC00`、`color: #445566`，
在表格里看到的就必须是 `#FFCC00` / `#445566`，不能因为壳是深色就变成另一套颜色。旧版在深色下把
整个表格画布反色的做法，代价是"屏幕色 ≠ 文件色"；颜色保真比观感重要，所以这一版不给网格加
半套反色逻辑，宁可第一版只有三档主题与外壳 token。

## 2. 偏好与持久化

- 设置项：`theme: 'system' | 'light' | 'dark'`，默认 `system`。
- 存在 `userData/settings.json`（与 `locale` / `autoSave` 同一个文件，临时文件 + rename 原子写）。
- 缺省、读坏、认不出来的值都回落到 `system`，设置坏掉不阻止启动。
- 编辑器修改只写 `userData`，绝不写进 workbook 目录。
- 界面语言 / 主题走同一个模式：主进程是唯一事实源，菜单单选与设置页选中共用同一份状态：
  - 菜单「主题」子菜单三项单选；
  - 设置页「主题」单选组（跟随系统 / 浅色 / 深色）带一句说明：深色模式不改表格颜色，屏幕色就是文件色。
  - 任一处修改都走主进程 `switchTheme`：更新内存、设 `nativeTheme.themeSource`、重建菜单、
    推 `themeChanged` 给所有窗口、原子写盘；设置页开着时也会收到推送并同步选中项。

## 3. 解析与实时跟随

- 纯函数在 `apps/desktop/src/shared/theme.ts`：`isThemePreference` / `normalizeThemePreference` /
  `resolveTheme(preference, systemDark)`。`system` 时按系统深浅色解析，显式 `light` / `dark`
  不受系统影响。
- 渲染层控制器在 `apps/ui/src/theme.ts`：
  - 首次渲染前（`main.tsx`）把解析结果写到 `<html data-theme="light|dark">`，避免首屏闪色；
  - `system` 模式订阅 `matchMedia('(prefers-color-scheme: dark)')` 的 `change` 事件，系统切换时
    只更新 `data-theme`，不重启应用、不重建网格；
  - 只碰一个 DOM 属性，不走 React 状态、不碰网格适配器。

## 4. CSS token 组织

- 所有外壳颜色集中在 `apps/ui/src/styles.css` 顶部的 `--sd-*` 变量：
  - `:root` 一组光色（默认值）；
  - `:root[data-theme="dark"]` 整组暗色；
  - 同时设置 `color-scheme: light / dark`，让原生滚动条与表单控件跟随。
- 变量名带 `--sd-` 前缀，避免与 Univer 自己的变量冲突；网格画布不引用任何 `--sd-*`。
- 外壳规则里**不再出现硬编码颜色**（十六进制 / `rgb()` / `rgba()` 只允许出现在 token 定义块）。
- 暗色下重点保证的对比度 / 边框：
  - 对话框（`.modal-card`）加 `1px solid var(--sd-border)`，浮层 / 右键菜单 / 提示条用暗色边框与
    更深的阴影；
  - 文字分层：主文字 / 次级文字 / 弱文字 / 禁用文字，警告 / 危险 / 成功 / 信息各有独立前景与底色；
  - 外壳基础控件 `button` / 输入框显式继承或使用 token，不依赖浏览器默认白底黑字。
- 工具栏上代表"文件真实颜色"的色块（字体色条、无底色样本）在暗色下也保持文件色语义。

## 5. 不变量：切主题不碰网格

主题切换只做两件事：改 `<html data-theme>`、改原生菜单 / 窗口主题。

- 不触发网格重建（`workbookId` 不变）；
- 不丢选区；
- 不改变 dirty；
- 不产生事务，不进入撤销栈；
- 网格 canvas 的样式对象（背景 / 文字颜色 / 字体等）与像素逐字节不变。

## 6. 明确不做

- 不做自定义主题 / 主题编辑器；
- 不做高对比度模式（系统级高对比度另有入口，这一轮不接）；
- 不做网格反色 / 深色网格 / 任何 `filter`；
- 不做按 workbook 记忆主题；
- 不做跟随系统强调色或自动壁纸取色。

## 7. 验证

- 单测：
  - `apps/desktop/test/theme.test.ts`：token 解析、`system` 跟随、非法值回落默认；
  - `apps/ui/test/theme.test.ts`：控制器在 `system` 下跟随系统变化实时应用，显式值忽略系统变化；
  - `apps/desktop/test/settings.test.ts`：主题读写、原子写、非法值回落、与其它设置互不覆盖。
- e2e（`apps/desktop/e2e/theme.test.mjs`）：
  1. 切到 dark：侧栏 / 状态栏背景变暗，设置页与菜单单选同步；
  2. 带 `style.css` 颜色的格子（B2 `bg: #FFCC00` / `color: #445566`）样式对象与像素区域不变，
     且不重建网格、不丢选区、不改 dirty、不进撤销栈；
  3. 重开应用主题保持（`settings.json` 记住 dark）；
  4. `system` 模式用 Playwright `colorScheme` 模拟系统深色：外壳实时跟随，网格仍不变。
