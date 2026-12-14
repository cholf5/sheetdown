/**
 * 属性声明的解析与序列化。
 *
 * 写法：`key` 或 `key: value`。布尔键裸写 = 设上，`false` = 取消；其余键必须带值，
 * 取消值分别是 `auto`（size / width / height / align / valign）与 `none`（color / bg）。
 *
 * 序列化只走 `declToString`：属性输出顺序就是传入顺序，不排序、不合并。
 */
import type { AlignValue, BooleanStyleKey, Decl, ParsedDecl, ValignValue } from '@sheetdown/model';
import { MAX_FONT_SIZE_PT, MIN_FONT_SIZE_PT } from '@sheetdown/model';

const BOOLEAN_KEYS: readonly BooleanStyleKey[] = [
  'bold',
  'italic',
  'underline',
  'strike',
  'wrap',
  'hidden',
];

const ALIGN_VALUES: readonly AlignValue[] = ['left', 'center', 'right'];
const VALIGN_VALUES: readonly ValignValue[] = ['top', 'middle', 'bottom'];

const COLOR_PATTERN = /^#[0-9A-Fa-f]{6}$/;
const DIGITS_PATTERN = /^[0-9]+$/;

function invalid(message: string): ParsedDecl {
  return { decl: null, issue: { level: 'error', code: 'style/invalid-decl', message } };
}

function ok(decl: Decl): ParsedDecl {
  return { decl, issue: null };
}

function missingValue(key: string): ParsedDecl {
  return invalid(`${key} 必须带值（写 ${key}: …）。`);
}

export function parseDecl(text: string): ParsedDecl {
  const trimmed = text.trim();
  if (trimmed === '') return invalid('属性声明为空。');

  const colon = trimmed.indexOf(':');
  const key = (colon === -1 ? trimmed : trimmed.slice(0, colon)).trim();
  const rawValue = colon === -1 ? null : trimmed.slice(colon + 1).trim();

  if (key === '') return invalid('属性名为空。');
  if (rawValue === '') return invalid(`属性 ${key} 有冒号但没有值。`);

  const booleanKey = BOOLEAN_KEYS.find((candidate) => candidate === key);
  if (booleanKey !== undefined) {
    if (rawValue === null) return ok({ key: booleanKey, value: true });
    if (rawValue === 'false') return ok({ key: booleanKey, value: false });
    return invalid(`${booleanKey} 只接受裸写（设上）或 false（取消），不接受 ${rawValue}。`);
  }

  if (key === 'size' || key === 'width' || key === 'height') {
    if (rawValue === null) return missingValue(key);
    if (rawValue === 'auto') return ok({ key, value: null });
    if (!DIGITS_PATTERN.test(rawValue)) return invalid(`${key} 必须是正整数或 auto。`);
    const value = Number(rawValue);
    if (key === 'size') {
      if (value < MIN_FONT_SIZE_PT || value > MAX_FONT_SIZE_PT) {
        return invalid(`size 超出 ${MIN_FONT_SIZE_PT}–${MAX_FONT_SIZE_PT} 磅。`);
      }
      return ok({ key, value });
    }
    if (value < 1) return invalid(`${key} 必须是正整数（像素）或 auto。`);
    return ok({ key, value });
  }

  if (key === 'color' || key === 'bg') {
    if (rawValue === null) return missingValue(key);
    if (rawValue === 'none') return ok({ key, value: null });
    if (!COLOR_PATTERN.test(rawValue)) return invalid(`${key} 必须是 #RRGGBB 或 none。`);
    return ok({ key, value: rawValue.toUpperCase() });
  }

  if (key === 'align') {
    if (rawValue === null) return missingValue(key);
    if (rawValue === 'auto') return ok({ key, value: null });
    const value = ALIGN_VALUES.find((candidate) => candidate === rawValue);
    if (value === undefined) return invalid(`align 只接受 ${ALIGN_VALUES.join(' / ')} 或 auto。`);
    return ok({ key, value });
  }

  if (key === 'valign') {
    if (rawValue === null) return missingValue(key);
    if (rawValue === 'auto') return ok({ key, value: null });
    const value = VALIGN_VALUES.find((candidate) => candidate === rawValue);
    if (value === undefined) return invalid(`valign 只接受 ${VALIGN_VALUES.join(' / ')} 或 auto。`);
    return ok({ key, value });
  }

  return invalid(`未知属性 ${key}。`);
}

export function declToString(decl: Decl): string {
  switch (decl.key) {
    case 'bold':
    case 'italic':
    case 'underline':
    case 'strike':
    case 'wrap':
    case 'hidden':
      return decl.value ? decl.key : `${decl.key}: false`;
    case 'size':
    case 'width':
    case 'height':
      return `${decl.key}: ${decl.value === null ? 'auto' : decl.value}`;
    case 'color':
    case 'bg':
      return `${decl.key}: ${decl.value === null ? 'none' : decl.value}`;
    case 'align':
    case 'valign':
      return `${decl.key}: ${decl.value === null ? 'auto' : decl.value}`;
  }
}
