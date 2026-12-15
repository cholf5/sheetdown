/**
 * 诊断条目 → 可跳转的单元格（纯函数，不碰 React / IPC）。
 *
 * 只有带「格坐标」语义的诊断码才可跳：公式引用校验（`formula/ref-*`）的
 * `sheet` / `row` / `col` 是引用目标格（1 起算），`row` / `col` 直接从 CheckIssue 拿，
 * **不解析人读 message**。其它诊断的 row / col 是文件的行列（如 formula.tsv 第几行第几列），
 * 不能当单元格去跳。
 */
import type { CheckIssue } from '@sheetdown/model';

export interface DiagnosticCellTarget {
  /** 目标表名（引用不存在的表时是那个被引用的名字） */
  readonly sheet: string;
  /** 1 起算 */
  readonly row: number;
  readonly col: number;
}

const CELL_ISSUE_CODES = new Set([
  'formula/ref-sheet-missing',
  'formula/ref-self',
  'formula/ref-cycle',
  'formula/ref-unparsed',
  'schema/type-mismatch',
  'schema/required',
  'schema/enum',
  'schema/range',
  'schema/unknown-column',
  'header/duplicate-column',
  'header/empty-column',
  'header/row-too-wide',
]);

/** 诊断携带的机器可读目标格；不带就返回 `null`（该条不可点）。 */
export function diagnosticCellTarget(issue: CheckIssue): DiagnosticCellTarget | null {
  if (!CELL_ISSUE_CODES.has(issue.code)) return null;
  if (issue.sheet === undefined || issue.sheet === '') return null;
  if (issue.row === undefined || issue.col === undefined) return null;
  if (
    !Number.isInteger(issue.row) ||
    !Number.isInteger(issue.col) ||
    issue.row < 1 ||
    issue.col < 1
  ) {
    return null;
  }
  return { sheet: issue.sheet, row: issue.row, col: issue.col };
}

/** 在现有 sheet 里找目标表：精确优先，其次大小写不敏感；找不到返回 `null`。 */
export function resolveSheetDir(
  sheets: readonly { readonly dir: string }[],
  name: string,
): string | null {
  const exact = sheets.find((sheet) => sheet.dir === name);
  if (exact !== undefined) return exact.dir;
  const lower = name.toLowerCase();
  const folded = sheets.find((sheet) => sheet.dir.toLowerCase() === lower);
  return folded === undefined ? null : folded.dir;
}
