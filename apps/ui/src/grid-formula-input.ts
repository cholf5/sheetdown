/**
 * 单元格输入的**语义判定**：这段文字是值、是公式，还是写错了。
 *
 * 判定只有这一处，别处不再各判一套（`data.tsv` 里 `1` 与 `"1"` 字节不同，第二条判据等于静默改数据；
 * 公式同理——`=A2` 与文本 `=A2` 是两种东西）：
 *
 * 1. **以 `=` 开头 = 公式**（Excel 口径）。引擎自己也这么分：编辑器提交的是 `{f: '=A2*2'}`。
 * 2. **写不对的公式一律拒绝**（`=`、`=A2*`）：写下去只会得到"有源无值"的半成品，
 *    所以不写源、不改值，只提示。语法判定由调用方注入（引擎的 lexer），这里不重复实现一套语法。
 */
import { t } from '../../desktop/src/shared/i18n';

/** 这段输入是不是公式（只看形状，不算语法）。 */
export function isFormulaInput(text: string): boolean {
  return text.startsWith('=');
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

/** 拒绝公式时给人看的一句话（不写源、不改值，所以必须说清为什么）。 */
export function formulaProblemMessage(problem: FormulaInputProblem): string {
  return problem.kind === 'empty' ? t('formula.inputEmpty') : t('formula.inputSyntax');
}
