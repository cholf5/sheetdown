/**
 * 单元格输入的**语义判定**：这段文字是值、是公式，还是写错了。
 *
 * 判定只有这一处，别处不再各判一套（`data.tsv` 里 `1` 与 `"1"` 字节不同，第二条判据等于静默改数据；
 * 公式同理——`=A2` 与文本 `=A2` 是两种东西）：
 *
 * 1. **以 `=` 开头 = 公式**（Excel 口径）。引擎自己也这么分：编辑器提交的是 `{f: '=A2*2'}`。
 * 2. **写不对的公式一律拒绝**（`=`、`=A2*`）：写下去只会得到"有源无值"的半成品，
 *    所以不写源、不改值，只提示。语法判定由调用方注入（引擎的 lexer），这里不重复实现一套语法。
 * 3. **前导 `'` 的键盘转义**（Excel 口径）：引擎的单元格编辑器在提交之前已经按规则剥掉那一个
 *    引号（`'=x` → `=x`、`''x` → `'x`、`'` → 空串），并把 `t` 标成 `CellValueType.FORCE_STRING`
 *    （4）。所以这一层拿到的值可能是 `=` / `+` 开头、也可能是数字写法，但带了强制文本标记——
 *    它**不是公式**，也**不能按数字落格**；判定只认引擎给的标记，不做"像不像公式"的启发式。
 */
import { t } from '../../desktop/src/shared/i18n';

/** 这段输入是不是公式（只看形状，不算语法）。 */
export function isFormulaInput(text: string): boolean {
  return text.startsWith('=');
}

/** 引擎的 `CellValueType.FORCE_STRING`（`@univerjs/core` 的枚举值，纯函数不引 Univer）。 */
export const FORCE_STRING_CELL_TYPE = 4;

/** 引擎交来的单元格输入是不是前导 `'` 的强制文本（`t === FORCE_STRING`）。 */
export function isForcedTextInput(cell: {
  readonly t?: unknown;
  readonly f?: unknown;
  readonly v?: unknown;
}): boolean {
  return cell.t === FORCE_STRING_CELL_TYPE;
}

/** 引擎交来的一格输入：公式在 `f`，普通值在 `v`，强制文本标记在 `t`。 */
export interface EngineCellInput {
  readonly f?: unknown;
  readonly v?: unknown;
  readonly t?: unknown;
}

export type FormulaInputProblem =
  /** `=` / `=   `：`=` 后面什么都没有 */
  | { readonly kind: 'empty' }
  /** 语法过不去（`=A2*`、`=(1+2`） */
  | { readonly kind: 'syntax' };

/**
 * 公式能不能收：空公式与语法错误都拒绝。
 *
 * `isSyntaxValid` 由适配器注入（引擎自己的 lexer）——语法只有一处判据，
 * 引擎一会儿用同一个语法去算它，我们再写一套正则必然分歧。
 */
export function formulaInputProblem(
  source: string,
  isSyntaxValid: (candidate: string) => boolean,
): FormulaInputProblem | null {
  const body = source.trimStart().slice(1).trim();
  if (body === '') return { kind: 'empty' };
  return isSyntaxValid(source) ? null : { kind: 'syntax' };
}

/**
 * 一格的公式闸门判定：强制文本（前导 `'`）直接放行——即使内容以 `=` 开头、语法不成立，
 * 它也只是文本；其余格子看 `f` / `v` 里有没有 `=` 开头、但通不过语法的半成品。
 */
export function cellInputProblem(
  cell: EngineCellInput,
  isSyntaxValid: (candidate: string) => boolean,
): FormulaInputProblem | null {
  if (isForcedTextInput(cell)) return null;
  for (const candidate of [cell.f, cell.v]) {
    if (typeof candidate !== 'string' || !isFormulaInput(candidate)) continue;
    const problem = formulaInputProblem(candidate, isSyntaxValid);
    if (problem !== null) return problem;
  }
  return null;
}

/**
 * 一次引擎写入里**第一处**公式问题。
 *
 * 命令（`sheet.command.set-range-values` 的 `value`）与 mutation
 * （`sheet.mutation.set-range-values` 的 `cellValue`）交来的形状相同：矩阵、单格、单值三种都认。
 * 两层共用这一份判定——字段名不同只在上层取值，判据与拒绝语义不各写一套。
 */
export function inputProblemIn(
  value: unknown,
  isSyntaxValid: (candidate: string) => boolean,
): FormulaInputProblem | null {
  let found: FormulaInputProblem | null = null;
  walkInputCells(value, (cell) => {
    if (found !== null) return;
    found = cellInputProblem(cell, isSyntaxValid);
  });
  return found;
}

/** 矩阵 `{row: {col: cell}}` / 单格 / 单值三种入参形状统一成“逐格访问”。 */
function walkInputCells(value: unknown, visit: (cell: EngineCellInput) => void): void {
  const isCell = (candidate: unknown): candidate is EngineCellInput => {
    if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) {
      return false;
    }
    return ['v', 'f', 't', 's', 'si', 'p', 'ft', 'fd'].some((key) => key in (candidate as object));
  };
  const walkLine = (line: unknown): void => {
    if (Array.isArray(line)) {
      for (const cell of line) if (isCell(cell)) visit(cell);
      return;
    }
    if (isCell(line)) {
      visit(line);
      return;
    }
    if (line === null || typeof line !== 'object') return;
    for (const cell of Object.values(line as Record<string, unknown>)) {
      if (isCell(cell)) visit(cell);
    }
  };
  if (Array.isArray(value)) {
    for (const line of value) walkLine(line);
    return;
  }
  if (isCell(value)) {
    visit(value);
    return;
  }
  if (value === null || typeof value !== 'object') return;
  for (const line of Object.values(value)) walkLine(line);
}

/** 拒绝公式时给人看的一句话（不写源、不改值，所以必须说清为什么）。 */
export function formulaProblemMessage(problem: FormulaInputProblem): string {
  return problem.kind === 'empty' ? t('formula.inputEmpty') : t('formula.inputSyntax');
}
