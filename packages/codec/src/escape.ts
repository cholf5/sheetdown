/**
 * 单元格文本的转义与反转义。
 *
 * 只管字符串层面：一个单元格的文本 ↔ 文件里那一段字节。行列、行宽、补齐都不归这里。
 *
 * 转义只在必要时使用：
 * - `\`、制表符、LF、CR 一律转义；
 * - `"` 只在整格以 `"` 开头且以 `"` 结尾时转义（否则原样写出，下游读表工具不解释转义）；
 * - 空格只在首尾转义为 `\s`，内部空格原样保留（读表方普遍会 trim 字符串）。
 */
import type { Cell, DecodedText, InvalidEscape } from '@sheetdown/model';
import { isNumberLiteral } from '@sheetdown/model';

const SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  '\\': '\\\\',
  '\t': '\\t',
  '\n': '\\n',
  '\r': '\\r',
};

const SIMPLE_UNESCAPES: Readonly<Record<string, string>> = {
  '\\': '\\',
  t: '\t',
  n: '\n',
  r: '\r',
  s: ' ',
  '"': '"',
};

/** 首尾空格的范围：`[start, end)` 之内是内部字符，之外是首尾空格。 */
function edgeSpaces(value: string): { readonly start: number; readonly end: number } {
  let start = 0;
  while (start < value.length && value[start] === ' ') start += 1;
  let end = value.length;
  while (end > start && value[end - 1] === ' ') end -= 1;
  return { start, end };
}

/** 把文本单元格的内容转成文件里的写法（不含包裹引号）。 */
export function escapeText(value: string): string {
  const { start, end } = edgeSpaces(value);
  // 整格首尾都是引号时，这两个引号必须转义，否则会被当成"包裹引号"剥掉。
  const escapeEdgeQuotes = value.length > 0 && value.startsWith('"') && value.endsWith('"');

  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i] as string;
    const simple = SIMPLE_ESCAPES[ch];
    if (simple !== undefined) {
      out += simple;
      continue;
    }
    if (ch === ' ') {
      out += i < start || i >= end ? '\\s' : ' ';
      continue;
    }
    if (ch === '"' && escapeEdgeQuotes && (i === 0 || i === value.length - 1)) {
      out += '\\"';
      continue;
    }
    out += ch;
  }
  return out;
}

/** 一个单元格在文件里的写法：文本按转义规则输出，数字原样输出。 */
export function encodeCell(cell: Cell): string {
  if (cell.kind === 'number') return cell.literal;
  const escaped = escapeText(cell.value);
  // 看起来像数字的文本必须加引号，否则再读回来会变成数字。
  return isNumberLiteral(cell.value) ? `"${escaped}"` : escaped;
}

/**
 * 反转义一段文本。
 *
 * 非法转义（未知序列、结尾孤立反斜杠）不猜测意图：按写法原样留在文本里供人查看，
 * 同时记录到 `invalidEscapes`，由上层升级成 error 诊断并阻断保存。
 */
export function decodeCellText(raw: string): DecodedText {
  const first = raw.indexOf('\\');
  if (first === -1) return { value: raw, invalidEscapes: [] };

  const invalidEscapes: InvalidEscape[] = [];
  let out = raw.slice(0, first);
  let i = first;
  while (i < raw.length) {
    const ch = raw[i] as string;
    if (ch !== '\\') {
      out += ch;
      i += 1;
      continue;
    }
    const next = raw[i + 1];
    if (next === undefined) {
      invalidEscapes.push({ kind: 'lone', sequence: '\\' });
      out += '\\';
      i += 1;
      continue;
    }
    const decoded = SIMPLE_UNESCAPES[next];
    if (decoded === undefined) {
      const sequence = `\\${next}`;
      invalidEscapes.push({ kind: 'unknown', sequence });
      out += sequence;
      i += 2;
      continue;
    }
    out += decoded;
    i += 2;
  }
  return { value: out, invalidEscapes };
}

/** 单元格是否以一对未转义的引号包裹。单字符 `"` 不算包裹。 */
export function isQuotedCell(raw: string): boolean {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) return false;
  let backslashes = 0;
  for (let i = raw.length - 2; i >= 0 && raw[i] === '\\'; i -= 1) backslashes += 1;
  return backslashes % 2 === 0;
}

/** 解析一个单元格：先剥外层引号（若有），再反转义。 */
export function decodeCell(raw: string): DecodedText {
  return isQuotedCell(raw) ? decodeCellText(raw.slice(1, -1)) : decodeCellText(raw);
}
