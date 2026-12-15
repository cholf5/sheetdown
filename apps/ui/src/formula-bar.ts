/**
 * 公式栏的状态机：**显示 / 编辑 / 提交 / 取消 / 点选插入引用**。
 *
 * 纯函数，不碰 DOM、不碰 Univer：`App` 把事件喂进来、把返回值写回自己的 state。
 * 三条边界都在这个文件里说清：
 *
 * 1. **不判值还是公式**。提交时把输入**原样**交给引擎的格内提交路径
 *    （`sheet.command.set-range-values` → 公式闸门 → 一笔事务），与在格子里敲字完全同一条。
 *    在这里再分一次"以 `=` 开头"就是第二条判据（`=A2` 与文本 `=A2` 是两种东西）。
 * 2. **前导 `'` 也不在这里剥**。`'=A2*2` 原样交出去，由引擎的编辑器按 Excel 口径剥引号并给出
 *    `t = FORCE_STRING` 标记；我们只信那个标记（见 `grid-formula-input.ts`）。
 * 3. **栏的编辑状态是视图状态**：不进快照、不进 `dirty`、不进撤销栈；只有提交后引擎落下的
 *    那笔事务才算改动。
 *
 * 点选插入只做文本拼接（`insertReference`）：引用串由适配器用引擎自己的 A1 序列化生成，
 * 草稿的其它部分一个字不改——提交时整段原文仍交给引擎解释。
 */

/** 公式栏的目标格。矩形选区取左上格；整行 / 整列 / 整表 / 没有选区时没有目标。 */
export interface FormulaBarCell {
  /** sheet 目录名（身份）——换表时同一个坐标也是另一格 */
  readonly sheet: string;
  /** 0 起算 */
  readonly row: number;
  /** 0 起算 */
  readonly col: number;
}

export interface FormulaBarState {
  /** 编辑中的目标格；`null` = 显示模式 */
  readonly target: FormulaBarCell | null;
  /** 编辑中的草稿。显示模式下不使用（显示文本来自网格投影） */
  readonly draft: string;
}

/** 显示模式。单例：没有草稿时不该制造出"看起来变了"的新对象。 */
export const FORMULA_BAR_DISPLAY: FormulaBarState = { target: null, draft: '' };

/** 选区能不能当公式栏的目标：只有矩形（`cells`）能，坐标取左上格。 */
export function formulaBarCell(
  sheet: string | null,
  selection: { readonly kind: string; readonly row: number; readonly col: number } | null,
): FormulaBarCell | null {
  if (sheet === null || selection === null || selection.kind !== 'cells') return null;
  return { sheet, row: selection.row, col: selection.col };
}

/** 栏里显示什么：有公式源就显示源，否则显示值。 */
export function formulaBarText(source: string | null, value: string): string {
  return source ?? value;
}

/**
 * 点进公式栏 / 开始编辑：草稿从**当前显示文本**开始（公式格就是源原文，Excel 同口径）。
 * 没有目标格（多选、整行整列、整表）时不进入编辑。
 */
export function beginEdit(
  state: FormulaBarState,
  cell: FormulaBarCell | null,
  text: string,
): FormulaBarState {
  if (cell === null) return state;
  return { target: cell, draft: text };
}

/** 改草稿。显示模式下不接（没有目标格就没有可写的格子）。 */
export function changeDraft(state: FormulaBarState, text: string): FormulaBarState {
  if (state.target === null) return state;
  return { target: state.target, draft: text };
}

/** `Esc`：放弃草稿，回到显示。不产生事务、不改值。 */
export function cancelEdit(): FormulaBarState {
  return FORMULA_BAR_DISPLAY;
}

/** 一次提交：把**原样文本**交出去；`null` = 不在编辑（没有可提交的草稿）。 */
export interface FormulaBarCommit {
  readonly sheet: string;
  readonly row: number;
  readonly col: number;
  /** 用户敲的原文，没剥 `'`、没判公式——判定在引擎那一条路径上 */
  readonly text: string;
}

export function commitEdit(state: FormulaBarState): FormulaBarCommit | null {
  if (state.target === null) return null;
  return { ...state.target, text: state.draft };
}

/**
 * 「空回车」：草稿就是当前显示文本，什么也没改。
 *
 * 这种提交**不能**交给引擎重新解析：栏里显示的是**值**，而引擎的输入解析会剥前导 `'`
 * （文本 `'abc` → `abc`）、把 `=` 开头当成公式（文本 `=A2*2` → 算出 200）。一次空回车
 * 于是会静默改数据。Excel 里空回车本来就是空动作，所以这里直接当成取消。
 */
export function isUnchangedCommit(state: FormulaBarState, display: string): boolean {
  return state.target !== null && state.draft === display;
}

/** 一次点选插入的结果：新草稿 + 新光标位置（插在引用后面，接着就能打字）。 */
export interface ReferenceInsertion {
  readonly text: string;
  readonly caret: number;
}

/**
 * 在草稿的 `[start, end)` 处插入一段引用串。
 *
 * 只做**文本拼接**：`A2` / `A2:B3` / `Sheet2!A2` / `'My Sheet'!A2` 由适配器按引擎的 A1 序列化
 * 与 Excel 的引号规则生成；这里不解析、不改写公式的其它部分——提交时整段原文仍交给引擎解释。
 * 越界的 `start` / `end` 夹到草稿范围内（输入框失焦后 caret 可能读到旧值）。
 */
export function insertReference(
  draft: string,
  start: number,
  end: number,
  reference: string,
): ReferenceInsertion {
  const from = Math.max(0, Math.min(Math.trunc(start), draft.length));
  const to = Math.max(from, Math.min(Math.trunc(end), draft.length));
  return {
    text: draft.slice(0, from) + reference + draft.slice(to),
    caret: from + reference.length,
  };
}

/**
 * 栏里此刻该显示什么文本：编辑中永远显示草稿，显示模式才看网格。
 *
 * 跟随选区的 150ms 轮询与快照推送在编辑期间照常到达；它们改的是 `display`，
 * **不能**盖掉用户正在敲的字——这是这条规则唯一的存在理由。
 */
export function formulaBarInputText(state: FormulaBarState, display: string): string {
  return state.target === null ? display : state.draft;
}
