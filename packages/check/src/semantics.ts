/**
 * "规范化不许改语义"的自检原语。
 *
 * 纯函数：把规范化前后的文本各解析一次，按受管文件的种类逐项比
 * （单元格、样式规则、meta 表、公式集合、index 表）。
 *
 * 这是 `sd fmt` 的写前闸门，不是诊断：它不产生诊断码，只回答"这两份文本读出来是不是同一份数据"。
 * 任何一项比不出来（解析失败、拿不到解析结果）都按"不相等"处理——宁可少写，也不许写坏。
 */

import { loadIndex, loadMeta, parseFormulaTsv, parseStyleCss, parseTsv } from '@sheetdown/codec';
import type { Cell, DataIssue, FormulaCell, StyleRule } from '@sheetdown/model';
import { EMPTY_CELL } from '@sheetdown/model';
import { managedFileKind } from './canonical.js';

/** 行末的空单元格不是语义（spec/02 §8.1）：短行按“空”补到共同宽度再比。 */
function cellAt(row: readonly Cell[], column: number): Cell {
  return row[column] ?? EMPTY_CELL;
}

/** 解析就报了 error 的文本，没有可比性：不许拿它当"语义没变"的证据。 */
function hasError(issues: readonly DataIssue[]): boolean {
  return issues.some((issue) => issue.level === 'error');
}

function equalCell(a: Cell, b: Cell): boolean {
  if (a.kind === 'text' && b.kind === 'text') return a.value === b.value;
  if (a.kind === 'number' && b.kind === 'number') return a.literal === b.literal;
  return false;
}

function width(rows: readonly (readonly Cell[])[]): number {
  return rows.reduce((widest, row) => Math.max(widest, row.length), 0);
}

function equalCells(
  before: readonly (readonly Cell[])[],
  after: readonly (readonly Cell[])[],
): boolean {
  if (before.length !== after.length) return false;
  const columns = Math.max(width(before), width(after));
  return before.every((row, index) => {
    const other = after[index] ?? [];
    for (let column = 0; column < columns; column += 1) {
      if (!equalCell(cellAt(row, column), cellAt(other, column))) return false;
    }
    return true;
  });
}

function equalRules(before: readonly StyleRule[], after: readonly StyleRule[]): boolean {
  if (before.length !== after.length) return false;
  return before.every((rule, index) => {
    const other = after[index];
    return other !== undefined && rule.selector === other.selector && rule.decl === other.decl;
  });
}

function formulaKey(formula: FormulaCell): string {
  return `${formula.coordinate.row}:${formula.coordinate.col}:${formula.source}`;
}

/** 公式比的是**集合**：规范化会重排，顺序不是语义。 */
function equalFormulas(before: readonly FormulaCell[], after: readonly FormulaCell[]): boolean {
  if (before.length !== after.length) return false;
  const left = before.map(formulaKey).sort();
  const right = after.map(formulaKey).sort();
  return left.every((key, index) => key === right[index]);
}

/** TOML 表的结构相等：不看字面量形式，只看解析出来的值。 */
function equalValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => equalValue(item, b[index]));
  }
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;

  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const leftKeys = Object.keys(left);
  if (leftKeys.length !== Object.keys(right).length) return false;
  return leftKeys.every((key) => Object.hasOwn(right, key) && equalValue(left[key], right[key]));
}

/**
 * 规范化前后的文本是不是同一个语义。
 *
 * 不认识的受管文件、任一侧解析失败 → `false`（比不出来就是不安全，绝不放行）。
 */
export function managedFileSemanticsEqual(file: string, before: string, after: string): boolean {
  switch (managedFileKind(file)) {
    case 'data': {
      const left = parseTsv(before);
      const right = parseTsv(after);
      if (hasError(left.issues) || hasError(right.issues)) return false;
      return equalCells(left.data, right.data);
    }
    case 'style': {
      const left = parseStyleCss(before);
      const right = parseStyleCss(after);
      if (hasError(left.issues) || hasError(right.issues)) return false;
      return equalRules(left.rules, right.rules);
    }
    case 'meta': {
      const left = loadMeta(before).meta;
      const right = loadMeta(after).meta;
      return left !== null && right !== null && equalValue(left.raw, right.raw);
    }
    case 'formula': {
      const left = parseFormulaTsv(before);
      const right = parseFormulaTsv(after);
      if (hasError(left.issues) || hasError(right.issues)) return false;
      return equalFormulas(left.formulas, right.formulas);
    }
    case 'index': {
      const left = loadIndex(before).index;
      const right = loadIndex(after).index;
      return left !== null && right !== null && equalValue(left.raw, right.raw);
    }
    case null:
      return false;
  }
}
