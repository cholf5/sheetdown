/**
 * 列字母与列号互转。`A` = 1，`Z` = 26，`XFD` = 16384。
 *
 * 只有一处实现：样式选择器、公式坐标、xlsx 地址都用它。
 */
import { MAX_COLUMNS } from './style.js';

/** `A` → 1，`XFD` → 16384；只认大写字母，非法返回 `null`。 */
export function colIndex(letters: string): number | null {
  if (!/^[A-Z]+$/.test(letters)) return null;
  let index = 0;
  for (const letter of letters) index = index * 26 + (letter.charCodeAt(0) - 64);
  return index;
}

/** 1 → `A`，16384 → `XFD`；越界或非整数返回空串。 */
export function colName(index: number): string {
  if (!Number.isInteger(index) || index < 1 || index > MAX_COLUMNS) return '';
  let rest = index;
  let name = '';
  while (rest > 0) {
    const remainder = (rest - 1) % 26;
    name = String.fromCharCode(65 + remainder) + name;
    rest = Math.floor((rest - 1) / 26);
  }
  return name;
}
