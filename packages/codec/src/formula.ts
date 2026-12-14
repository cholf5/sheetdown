/**
 * `formula.tsv` 的解析、写出与越界检查。
 *
 * 定位：公式是**稀疏旁路**，不是单元格内容。所以这里没有"`=` 开头就是公式"的类型规则——
 * 真实表里 `session_var("k")>=1` 这种以 `=` 开头的普通文本很常见，靠文本猜公式迟早出错。
 *
 * 文件形态：一行一个公式格，正好两列 `坐标<TAB>公式`；两列都走 02 的转义规则，不引入新转义。
 * 坐标是 A1 记法（大写列字母 + 1 起始行号），公式必须以 `=` 开头并原样保存。
 */
import type {
  CellPosition,
  DataIssue,
  FormulaCell,
  FormulaLine,
  ParsedFormula,
  SheetExtent,
} from '@sheetdown/model';
import { MAX_COLUMNS, MAX_ROWS, textCell } from '@sheetdown/model';
import { decodeCell, encodeCell } from './escape.js';
import { splitLines } from './lines.js';
import { colIndex, colName } from './selector.js';

const BOM = '\uFEFF';
const COORDINATE_PATTERN = /^([A-Z]+)([0-9]+)$/;

function invalidEscapeIssues(
  decoded: { invalidEscapes: readonly { kind: 'unknown' | 'lone'; sequence: string }[] },
  row: number,
  column: number,
): DataIssue[] {
  return decoded.invalidEscapes.map((invalid) => {
    const lone = invalid.kind === 'lone';
    return {
      level: 'error' as const,
      code: lone ? 'tsv/lone-escape' : 'tsv/unknown-escape',
      message: lone
        ? '反斜杠出现在单元格末尾，后面缺少转义字符。'
        : `未知的转义序列 ${invalid.sequence}。`,
      row,
      column,
    };
  });
}

export function parseFormulaTsv(source: string): ParsedFormula {
  const issues: DataIssue[] = [];
  let text = source;

  if (text.startsWith(BOM)) {
    text = text.slice(1);
    issues.push({
      level: 'warn',
      code: 'file/bom',
      message: '文件以 UTF-8 BOM 开头；已剥离，写出时不带 BOM。',
      row: 1,
      column: 1,
    });
  }

  if (text.trim() === '') {
    issues.push({
      level: 'warn',
      code: 'formula/empty-file',
      message: 'formula.tsv 存在但没有内容；这个文件应该删掉。',
    });
    return { formulas: [], lines: [], issues };
  }

  const formulas: FormulaCell[] = [];
  const entries: FormulaLine[] = [];
  const seen = new Set<string>();
  const lines = splitLines(text);

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] as string;
    if (line.trim() === '') continue;
    const lineNumber = index + 1;

    const rawCells = line.split('\t');
    if (rawCells.length !== 2) {
      entries.push({ line: index, formula: null });
      issues.push({
        level: 'error',
        code: 'formula/bad-row',
        message: `公式行必须正好两列（坐标与公式），这一行有 ${rawCells.length} 列。`,
        row: lineNumber,
      });
      continue;
    }

    const coordinateCell = decodeCell(rawCells[0] as string);
    issues.push(...invalidEscapeIssues(coordinateCell, lineNumber, 1));
    const formulaCell = decodeCell(rawCells[1] as string);
    issues.push(...invalidEscapeIssues(formulaCell, lineNumber, 2));

    const match = COORDINATE_PATTERN.exec(coordinateCell.value);
    const column = match === null ? null : colIndex(match[1] as string);
    const row = match === null ? 0 : Number(match[2] as string);
    if (match === null || column === null || row < 1 || column > MAX_COLUMNS || row > MAX_ROWS) {
      entries.push({ line: index, formula: null });
      issues.push({
        level: 'error',
        code: 'formula/bad-coord',
        message: `坐标不合法：${coordinateCell.value}（要写成 A1 那样的大写列字母 + 1 起始行号）。`,
        row: lineNumber,
        column: 1,
      });
      continue;
    }

    const formulaSource = formulaCell.value;
    if (!formulaSource.startsWith('=')) {
      entries.push({ line: index, formula: null });
      issues.push({
        level: 'error',
        code: 'formula/missing-equals',
        message: '公式必须以 = 开头。',
        row: lineNumber,
        column: 2,
      });
      continue;
    }

    const key = `${row}:${column}`;
    if (seen.has(key)) {
      issues.push({
        level: 'error',
        code: 'formula/duplicate-coord',
        message: `坐标 ${colName(column)}${row} 重复；同一个格子只能有一条公式。`,
        row: lineNumber,
        column: 1,
      });
    }
    seen.add(key);

    // 读入照旧：两条都留下。error 拦的是"能不能产出可保存的文本"，不是把数据悄悄删一条。
    const formula = { coordinate: { row, col: column }, source: formulaSource };
    formulas.push(formula);
    entries.push({ line: index, formula });
  }

  if (formulas.length > 0) {
    issues.push({
      level: 'warn',
      code: 'formula/not-verified',
      message: '值以 data.tsv 为准；本工具不验算公式（公式只是旁路记录）。',
    });
  }

  return { formulas, lines: entries, issues };
}

/**
 * 规范形态的唯一入口，也是写回闸门：解析出 error 就返回 `null`——
 * 有 error 就不给可保存的文本（与 data.tsv 同一口径），而不是"输出了什么就算什么"。
 */
export function canonicalizeFormula(source: string): string | null {
  const parsed = parseFormulaTsv(source);
  if (parsed.issues.some((issue) => issue.level === 'error')) return null;
  return serializeFormulaTsv(parsed.formulas);
}

/**
 * 写出：按行升序、同一行内按列升序——同内容必出同文本，否则每次保存都会抖行。
 *
 * 一条都不剩 → 返回空字符串；删文件是调用方的事，codec 不碰文件系统。
 *
 * 注意：本函数不检查 error（它只看见结果，看不见诊断）。写回路径必须先过
 * `canonicalizeFormula`；直接拿 `serializeFormulaTsv` 写盘就等于绕过了闸门。
 */
export function serializeFormulaTsv(formulas: readonly FormulaCell[]): string {
  if (formulas.length === 0) return '';

  const sorted = [...formulas].sort(
    (a, b) => a.coordinate.row - b.coordinate.row || a.coordinate.col - b.coordinate.col,
  );

  let out = '';
  for (const formula of sorted) {
    const coordinate = `${colName(formula.coordinate.col)}${formula.coordinate.row}`;
    out += `${coordinate}\t${encodeCell(textCell(formula.source))}\n`;
  }
  return out;
}

/**
 * 单独解析一个 A1 坐标（`B2` / `A01`）：大写列字母 + 1 起始行号，且在 Excel 上限内。
 *
 * 事务里"给某格设公式"的坐标走这一个判定，与 `parseFormulaTsv` 用同一套模式与上限值。
 */
export function parseFormulaCoordinate(text: string): CellPosition | null {
  const match = COORDINATE_PATTERN.exec(text);
  if (match === null) return null;
  const col = colIndex(match[1] as string);
  const row = Number(match[2] as string);
  if (col === null || col > MAX_COLUMNS || row < 1 || row > MAX_ROWS) return null;
  return { row, col };
}

/** 坐标超出当前数据范围：warn，已裁剪。需要 extent 才能判，所以不在解析里做。 */
export function checkFormulas(
  parsed: { readonly formulas: readonly FormulaCell[] },
  extent: SheetExtent,
): DataIssue[] {
  const issues: DataIssue[] = [];
  for (const formula of parsed.formulas) {
    const { row, col } = formula.coordinate;
    if (row <= extent.rows && col <= extent.cols) continue;
    issues.push({
      level: 'warn',
      code: 'formula/out-of-range',
      message: `公式坐标 ${colName(col)}${row} 超出当前数据范围（${extent.rows} 行 × ${extent.cols} 列），已裁剪。`,
    });
  }
  return issues;
}
