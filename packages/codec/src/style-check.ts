/**
 * 样式规则的检查层：选择器 × 属性的搭配、宽度下限、空表、越界。
 *
 * 与解析器分开：解析器只管"这行文本写对了没有"，这里管"写对了但不合理"。
 *
 * 判定顺序固定，命中就进下一条 decl：
 * 1. `width` 用在非列选择器 → style/attr-not-allowed
 * 2. `height` 用在非行选择器 → style/attr-not-allowed
 * 3. `hidden` 用在矩形/单元格 → style/attr-not-allowed
 * 4. `width` 小于 12px → style/width-min
 * 然后：5. 空表 → style/empty-sheet（warn）；6. 越界 → style/selector-out-of-range（warn）
 *
 * 判类别看的是解析结果，不是文本：`width: auto` 也算"用了 width"。
 */
import type { DataIssue, Selector, SheetExtent, StyleRule } from '@sheetdown/model';
import { MIN_COLUMN_WIDTH_PX } from '@sheetdown/model';
import { parseDecl } from './decl.js';
import { parseSelector, selectorKind } from './selector.js';

function attrNotAllowed(message: string): DataIssue {
  return { level: 'error', code: 'style/attr-not-allowed', message };
}

function withinExtent(selector: Selector, extent: SheetExtent): boolean {
  switch (selector.kind) {
    case 'col':
      return selector.to <= extent.cols;
    case 'row':
      return selector.to <= extent.rows;
    case 'rect':
      return selector.to.row <= extent.rows && selector.to.col <= extent.cols;
  }
}

export function checkStyle(
  style: { readonly rules: readonly StyleRule[] },
  extent: SheetExtent,
): DataIssue[] {
  const issues: DataIssue[] = [];

  for (const rule of style.rules) {
    const parsed = parseSelector(rule.selector);
    if (parsed.selector === null) continue; // 解析层已经报过选择器本身的问题
    const kind = selectorKind(parsed.selector);

    for (const token of rule.decl.split(';')) {
      const trimmed = token.trim();
      if (trimmed === '') continue;
      const { decl } = parseDecl(trimmed);
      if (decl === null) continue; // 解析层已经报过

      if (decl.key === 'width' && kind !== 'col') {
        issues.push(attrNotAllowed(`width 只能用在列选择器上（${rule.selector} 是 ${kind}）。`));
        continue;
      }
      if (decl.key === 'height' && kind !== 'row') {
        issues.push(attrNotAllowed(`height 只能用在行选择器上（${rule.selector} 是 ${kind}）。`));
        continue;
      }
      if (decl.key === 'hidden' && kind === 'rect') {
        issues.push(attrNotAllowed(`hidden 只能用在行 / 列选择器上（${rule.selector} 是 rect）。`));
        continue;
      }
      if (decl.key === 'width' && decl.value !== null && decl.value < MIN_COLUMN_WIDTH_PX) {
        issues.push({
          level: 'error',
          code: 'style/width-min',
          message: `列宽 ${decl.value}px 小于下限 ${MIN_COLUMN_WIDTH_PX}px（小于 6px 换算后会变成 0，规则会静默消失）。`,
        });
      }
    }
  }

  // 空表只报一条，不再叠一圈越界提示；写在空表上的选择器错误仍然照报（上面已经报过）。
  if (extent.rows === 0 || extent.cols === 0) {
    issues.push({
      level: 'warn',
      code: 'style/empty-sheet',
      message: `空表（${extent.rows} 行 × ${extent.cols} 列）：样式规则没有作用对象。`,
    });
    return issues;
  }

  for (const rule of style.rules) {
    const parsed = parseSelector(rule.selector);
    if (parsed.selector === null) continue;
    if (withinExtent(parsed.selector, extent)) continue;
    issues.push({
      level: 'warn',
      code: 'style/selector-out-of-range',
      message: `选择器 ${rule.selector} 超出当前数据范围（${extent.rows} 行 × ${extent.cols} 列），已裁剪。`,
    });
  }

  return issues;
}
