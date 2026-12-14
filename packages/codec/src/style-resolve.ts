/**
 * `style.css` 的层叠：规则数组 + 数据范围 → 每个格子 / 每行 / 每列**最终生效**的属性。
 *
 * 这是格式层的纯函数，不在渲染层遍历规则。三条口径（spec 03 §5）：
 * 1. **按属性覆盖，不是按规则覆盖**：后一条规则只改它提到的属性，其余保留前面的结果；
 * 2. **三态必须保住**：没提到 = 属性不在对象上；显式取消 = `null`；设上 = 具体值；
 * 3. **行列属性按选择器类别过滤**：`width` 只认列选择器、`height` 只认行选择器、
 *    `hidden` 只认行 / 列选择器；单元格属性三种选择器都能用。
 *
 * 非法规则不拖垮整张表：解析不出选择器 / decl 的那一段直接跳过，其余规则继续生效——
 * 它们已经由 `sd check` 报过，渲染层不该因此把表格画成空白。
 */
import type {
  AlignValue,
  CellStyleKey,
  Decl,
  ResolvedCellStyle,
  ResolvedColumnStyle,
  ResolvedRowStyle,
  ResolvedSheetStyle,
  SheetExtent,
  StyleRule,
  ValignValue,
} from '@sheetdown/model';
import { MIN_COLUMN_WIDTH_PX } from '@sheetdown/model';
import { parseDecl } from './decl.js';
import { parseSelector } from './selector.js';

interface MutableCellStyle {
  bold?: boolean | null;
  italic?: boolean | null;
  underline?: boolean | null;
  strike?: boolean | null;
  wrap?: boolean | null;
  size?: number | null;
  color?: string | null;
  bg?: string | null;
  align?: AlignValue | null;
  valign?: ValignValue | null;
}

interface MutableColumnStyle {
  width?: number | null;
  hidden?: boolean | null;
}

interface MutableRowStyle {
  height?: number | null;
  hidden?: boolean | null;
}

function declarationsOf(rule: StyleRule): Decl[] {
  const decls: Decl[] = [];
  for (const segment of rule.decl.split(';')) {
    const token = segment.trim();
    if (token === '') continue;
    const { decl } = parseDecl(token);
    if (decl !== null) decls.push(decl);
  }
  return decls;
}

/** 这个 key 是不是单元格属性（三种选择器都可用）。 */
function isCellStyleKey(key: Decl['key']): key is CellStyleKey {
  return key !== 'width' && key !== 'height' && key !== 'hidden';
}

/** 写进一个格子的属性；返回 false 表示这是行列属性、不该落到格子上。 */
function assignCell(target: MutableCellStyle, decl: Decl): boolean {
  switch (decl.key) {
    case 'bold':
    case 'italic':
    case 'underline':
    case 'strike':
    case 'wrap':
      // spec 03 §5：`false` 是显式取消，归一成 null（三态里"没提"才用缺省）。
      target[decl.key] = decl.value === false ? null : true;
      return true;
    case 'size':
      target.size = decl.value;
      return true;
    case 'color':
      target.color = decl.value;
      return true;
    case 'bg':
      target.bg = decl.value;
      return true;
    case 'align':
      target.align = decl.value;
      return true;
    case 'valign':
      target.valign = decl.value;
      return true;
    case 'width':
    case 'height':
    case 'hidden':
      return false;
  }
}

export function resolveSheetStyle(
  rules: readonly StyleRule[],
  extent: SheetExtent,
): ResolvedSheetStyle {
  const rows = Math.max(0, extent.rows);
  const columns = Math.max(0, extent.cols);
  const columnStyles: MutableColumnStyle[] = Array.from({ length: columns }, () => ({}));
  const rowStyles: MutableRowStyle[] = Array.from({ length: rows }, () => ({}));
  const cells = new Map<string, MutableCellStyle>();

  const cellAt = (row: number, col: number): MutableCellStyle => {
    const key = `${row}:${col}`;
    const existing = cells.get(key);
    if (existing !== undefined) return existing;
    const created: MutableCellStyle = {};
    cells.set(key, created);
    return created;
  };

  const applyCells = (
    startRow: number,
    endRow: number,
    startCol: number,
    endCol: number,
    decl: Decl,
  ): void => {
    if (startRow > endRow || startCol > endCol) return;
    for (let row = startRow; row <= endRow; row += 1) {
      for (let col = startCol; col <= endCol; col += 1) {
        // 选择器坐标 1 起算；结果 key 与 Grid / cellData 一样 0 起算。
        assignCell(cellAt(row - 1, col - 1), decl);
      }
    }
  };

  for (const rule of rules) {
    const parsed = parseSelector(rule.selector);
    if (parsed.selector === null) continue;
    const selector = parsed.selector;
    const decls = declarationsOf(rule);
    if (decls.length === 0) continue;

    if (selector.kind === 'col') {
      const startCol = Math.max(1, selector.from);
      const endCol = Math.min(columns, selector.to);
      for (const decl of decls) {
        if (isCellStyleKey(decl.key)) {
          applyCells(1, rows, startCol, endCol, decl);
          continue;
        }
        if (decl.key === 'width') {
          // spec 03 §6：小于 12px 是 error（width-min）；别把非法值画出来。
          if (decl.value !== null && decl.value < MIN_COLUMN_WIDTH_PX) continue;
          for (let col = startCol; col <= endCol; col += 1) {
            const target = columnStyles[col - 1];
            if (target !== undefined) target.width = decl.value;
          }
          continue;
        }
        if (decl.key === 'hidden') {
          const value = decl.value === false ? null : true;
          for (let col = startCol; col <= endCol; col += 1) {
            const target = columnStyles[col - 1];
            if (target !== undefined) target.hidden = value;
          }
        }
        // height 只能用在行选择器上：这里按 spec 忽略。
      }
      continue;
    }

    if (selector.kind === 'row') {
      const startRow = Math.max(1, selector.from);
      const endRow = Math.min(rows, selector.to);
      for (const decl of decls) {
        if (isCellStyleKey(decl.key)) {
          applyCells(startRow, endRow, 1, columns, decl);
          continue;
        }
        if (decl.key === 'height') {
          for (let row = startRow; row <= endRow; row += 1) {
            const target = rowStyles[row - 1];
            if (target !== undefined) target.height = decl.value;
          }
          continue;
        }
        if (decl.key === 'hidden') {
          const value = decl.value === false ? null : true;
          for (let row = startRow; row <= endRow; row += 1) {
            const target = rowStyles[row - 1];
            if (target !== undefined) target.hidden = value;
          }
        }
        // width 只能用在列选择器上：这里按 spec 忽略。
      }
      continue;
    }

    // rect（含单格）：只用单元格属性；width / height / hidden 按 spec 不合法，跳过。
    const startRow = Math.max(1, selector.from.row);
    const endRow = Math.min(rows, selector.to.row);
    const startCol = Math.max(1, selector.from.col);
    const endCol = Math.min(columns, selector.to.col);
    for (const decl of decls) {
      if (!isCellStyleKey(decl.key)) continue;
      applyCells(startRow, endRow, startCol, endCol, decl);
    }
  }

  const resultCells: Record<string, ResolvedCellStyle> = {};
  const keys = [...cells.keys()].sort((left, right) => {
    const [leftRow = 0, leftCol = 0] = left.split(':').map(Number);
    const [rightRow = 0, rightCol = 0] = right.split(':').map(Number);
    return leftRow - rightRow || leftCol - rightCol;
  });
  for (const key of keys) {
    const value = cells.get(key);
    if (value !== undefined && Object.keys(value).length > 0) resultCells[key] = value;
  }

  return {
    rows,
    columns,
    columnStyles: columnStyles satisfies ResolvedColumnStyle[],
    rowStyles: rowStyles satisfies ResolvedRowStyle[],
    cells: resultCells,
  };
}
