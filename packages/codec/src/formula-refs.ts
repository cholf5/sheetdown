/**
 * 公式里的 A1 引用扫描与按行 / 按列编辑重写。
 *
 * 格式层不解释、不求值公式（spec 05 §6），但行 / 列的插入与删除必须让公式里的引用跟着数据走，
 * 而且**不能猜**：认不出的写法（外部工作簿引用、结构化引用、命名区域、INDIRECT 这种把引用
 * 藏在字符串里的函数……）一律保守拒绝，由调用方把整条命令挡掉并说清楚是哪个公式。
 *
 * 认得的写法：
 * - 单元格 `A1` / `$A$1`（大小写列字母都收；列 ≤ XFD、行 ≤ 1048576）；
 * - 区间 `A1:B2` / `$A$1:B$2`；
 * - 整列 `A:C` / `$A:$C`；
 * - 整行 `2:4` / `$2:$4`；
 * - 跨表前缀：`Sheet2!A3`、`'My Sheet'!A1:B2`（单引号里的 `''` 还原成一个 `'`）。
 *
 * 函数名（后面跟 `(`）、字符串字面量、数字字面量、TRUE/FALSE、错误值字面量都不是引用。
 * 重写只替换行号数字或列字母那一段：`$`、其余大小写、公式其余文本逐字节保留。
 */
import { colIndex, colName, MAX_COLUMNS, MAX_ROWS } from '@sheetdown/model';
import { type RowEdit, remapRowInterval } from './row-remap.js';

export interface FormulaRowSpan {
  /** 行号数字在公式源里的区间（UTF-16 偏移） */
  readonly start: number;
  readonly end: number;
  /** 原来的行号（1 起算） */
  readonly row: number;
}

export interface FormulaColumnSpan {
  /** 列字母在公式源里的区间（UTF-16 偏移；不含前面的 $） */
  readonly start: number;
  readonly end: number;
  /** 原来的列号（1 起算） */
  readonly col: number;
}

export interface FormulaReference {
  readonly kind: 'cell' | 'range' | 'whole-row' | 'whole-column';
  /** 表名；`null` = 公式所在表本身 */
  readonly sheet: string | null;
  readonly quotedSheet: boolean;
  readonly text: string;
  readonly start: number;
  readonly end: number;
  /** 1 起算、闭区间；整列引用为 `null` */
  readonly rowFrom: number | null;
  readonly rowTo: number | null;
  readonly rowSpans: readonly FormulaRowSpan[];
  /** 1 起算、闭区间；整行引用为 `null` */
  readonly colFrom: number | null;
  readonly colTo: number | null;
  readonly colSpans: readonly FormulaColumnSpan[];
}

export interface FormulaScanProblem {
  readonly message: string;
  readonly index: number;
}

export interface FormulaReferenceScan {
  readonly references: readonly FormulaReference[];
  readonly problems: readonly FormulaScanProblem[];
}

const IDENT_START = /[A-Za-z_\u0080-\uFFFF]/u;
const IDENT_PART = /[A-Za-z0-9_.\u0080-\uFFFF]/u;
const DIGIT = /[0-9]/;
const LETTER = /[A-Za-z]/;

function isIdentStart(char: string): boolean {
  return char !== '' && IDENT_START.test(char);
}
function isIdentPart(char: string): boolean {
  return char !== '' && IDENT_PART.test(char);
}

interface SheetPrefix {
  readonly name: string;
  readonly quoted: boolean;
  readonly start: number;
  /** `!` 之后的位置 */
  readonly end: number;
}

function trySheetPrefix(source: string, at: number): SheetPrefix | null {
  if (source[at] === "'") {
    let cursor = at + 1;
    let name = '';
    let closed = false;
    while (cursor < source.length) {
      const char = source[cursor] as string;
      if (char === "'") {
        if (source[cursor + 1] === "'") {
          name += "'";
          cursor += 2;
          continue;
        }
        cursor += 1;
        closed = true;
        break;
      }
      name += char;
      cursor += 1;
    }
    if (!closed || source[cursor] !== '!') return null;
    return { name, quoted: true, start: at, end: cursor + 1 };
  }

  if (!isIdentStart(source[at] ?? '')) return null;
  let cursor = at + 1;
  while (cursor < source.length && isIdentPart(source[cursor] as string)) cursor += 1;
  if (source[cursor] !== '!') return null;
  return { name: source.slice(at, cursor), quoted: false, start: at, end: cursor + 1 };
}

interface Endpoint {
  readonly kind: 'cell' | 'col' | 'row';
  /** 1 起算；整列没有行 */
  readonly row: number | null;
  readonly col: number | null;
  readonly rowSpan: FormulaRowSpan | null;
  readonly colSpan: FormulaColumnSpan | null;
  /** 第一个端点结束的位置 */
  readonly end: number;
  /** 区间时第二端点的信息（整行 / 整列 / 单元格区间） */
  readonly to?: {
    readonly row: number | null;
    readonly col: number | null;
    readonly rowSpan: FormulaRowSpan | null;
    readonly colSpan: FormulaColumnSpan | null;
    readonly end: number;
  };
}

function isWordChar(char: string | undefined): boolean {
  return char !== undefined && isIdentPart(char);
}

/** 读一段连续数字（含可选的 $ 前缀），返回数字起点与整段结束位置。 */
function readRowNumber(
  source: string,
  at: number,
): { readonly digits: string; readonly start: number; readonly end: number } | null {
  let cursor = at;
  if (source[cursor] === '$') cursor += 1;
  const start = cursor;
  while (cursor < source.length && DIGIT.test(source[cursor] as string)) cursor += 1;
  if (cursor === start) return null;
  return { digits: source.slice(start, cursor), start, end: cursor };
}

function readColumnLetters(
  source: string,
  at: number,
): { readonly letters: string; readonly start: number; readonly end: number } | null {
  let cursor = at;
  if (source[cursor] === '$') cursor += 1;
  const start = cursor;
  while (cursor < source.length && LETTER.test(source[cursor] as string)) {
    cursor += 1;
    if (cursor - start > 3) return null;
  }
  if (cursor === start) return null;
  return { letters: source.slice(start, cursor), start, end: cursor };
}

type EndpointParse =
  | { readonly ok: true; readonly endpoint: Endpoint }
  | { readonly ok: false; readonly message: string }
  | { readonly ok: false; readonly message: null };

function bad(message: string): EndpointParse {
  return { ok: false, message };
}

function notEndpoint(): EndpointParse {
  return { ok: false, message: null };
}

/** 解析 `A1` / `$A$1` / `A:C` / `2:4`（含区间）。 */
function parseEndpoint(source: string, at: number): EndpointParse {
  const first = source[at];
  if (first === undefined) return notEndpoint();

  // 整行引用：$?digits : $?digits
  if (DIGIT.test(first) || (first === '$' && DIGIT.test(source[at + 1] ?? ''))) {
    const fromNumber = readRowNumber(source, at);
    if (fromNumber === null) return notEndpoint();
    if (source[fromNumber.end] !== ':') return notEndpoint();
    const toNumber = readRowNumber(source, fromNumber.end + 1);
    if (toNumber === null) return notEndpoint();
    if (isWordChar(source[toNumber.end]) || source[toNumber.end] === '(') return notEndpoint();
    const fromRow = Number(fromNumber.digits);
    const toRow = Number(toNumber.digits);
    if (fromRow < 1 || toRow < 1 || fromRow > MAX_ROWS || toRow > MAX_ROWS) {
      return bad(`公式里的整行引用行号越界：${source.slice(at, toNumber.end)}`);
    }
    if (fromRow > toRow) {
      return bad(`公式里的整行引用区间颠倒：${source.slice(at, toNumber.end)}`);
    }
    return {
      ok: true,
      endpoint: {
        kind: 'row',
        row: fromRow,
        col: null,
        rowSpan: { start: fromNumber.start, end: fromNumber.end, row: fromRow },
        colSpan: null,
        end: toNumber.end,
        to: {
          row: toRow,
          col: null,
          rowSpan: { start: toNumber.start, end: toNumber.end, row: toRow },
          colSpan: null,
          end: toNumber.end,
        },
      },
    };
  }

  if (!LETTER.test(first) && !(first === '$' && LETTER.test(source[at + 1] ?? ''))) {
    return notEndpoint();
  }
  const column = readColumnLetters(source, at);
  if (column === null) return notEndpoint();
  const upper = column.letters.toUpperCase();

  // 整列引用：A:C / $A:$C
  if (source[column.end] === ':') {
    const second = readColumnLetters(source, column.end + 1);
    if (second === null) return notEndpoint();
    if (isWordChar(source[second.end]) || source[second.end] === '(') return notEndpoint();
    const colA = colIndex(upper);
    const colB = colIndex(second.letters.toUpperCase());
    if (colA === null || colB === null || colA > MAX_COLUMNS || colB > MAX_COLUMNS) {
      return bad(`公式里的整列引用列号越界：${source.slice(at, second.end)}`);
    }
    if (colA > colB) {
      return bad(`公式里的整列引用区间颠倒：${source.slice(at, second.end)}`);
    }
    return {
      ok: true,
      endpoint: {
        kind: 'col',
        row: null,
        col: colA,
        rowSpan: null,
        colSpan: { start: column.start, end: column.end, col: colA },
        end: second.end,
        to: {
          row: null,
          col: colB,
          rowSpan: null,
          colSpan: { start: second.start, end: second.end, col: colB },
          end: second.end,
        },
      },
    };
  }

  // 单元格：A1 / $A$1
  let cursor = column.end;
  if (source[cursor] === '$') cursor += 1;
  const digitsStart = cursor;
  while (cursor < source.length && DIGIT.test(source[cursor] as string)) cursor += 1;
  if (cursor === digitsStart) return notEndpoint();
  if (isWordChar(source[cursor]) || source[cursor] === '(') return notEndpoint();
  const col = colIndex(upper);
  const row = Number(source.slice(digitsStart, cursor));
  if (col === null || col > MAX_COLUMNS || row < 1 || row > MAX_ROWS) {
    return bad(`公式里的单元格引用不合法：${source.slice(at, cursor)}`);
  }
  return {
    ok: true,
    endpoint: {
      kind: 'cell',
      row,
      col,
      rowSpan: { start: digitsStart, end: cursor, row },
      colSpan: { start: column.start, end: column.end, col },
      end: cursor,
    },
  };
}

type ReferenceParse =
  | { readonly ok: true; readonly reference: FormulaReference }
  | { readonly ok: false; readonly message: string };

/**
 * 从位置 `at` 解析一条引用（可带跨表前缀）。不必以引用开头返回 `null`。
 */
function parseReference(
  source: string,
  at: number,
  prefix: SheetPrefix | null,
): ReferenceParse | null {
  if (prefix !== null && /[[\]]/u.test(prefix.name)) {
    return { ok: false, message: `不支持的外部工作簿引用：${source.slice(at, prefix.end)}` };
  }
  const targetAt = prefix === null ? at : prefix.end;
  const startChar = source[targetAt];
  if (
    startChar === undefined ||
    (!DIGIT.test(startChar) &&
      startChar !== '$' &&
      !LETTER.test(startChar) &&
      !isIdentStart(startChar))
  ) {
    return null;
  }

  const first = parseEndpoint(source, targetAt);
  if (!first.ok) {
    if (first.message === null) {
      if (prefix !== null) {
        const end = targetAt + 1;
        return { ok: false, message: `不支持的跨表引用写法：${source.slice(at, end)}` };
      }
      return null;
    }
    return { ok: false, message: first.message };
  }
  const from = first.endpoint;
  const sheet = prefix?.name ?? null;
  const quotedSheet = prefix?.quoted ?? false;

  if (from.kind === 'row') {
    const to = from.to as NonNullable<Endpoint['to']>;
    return {
      ok: true,
      reference: {
        kind: 'whole-row',
        sheet,
        quotedSheet,
        text: source.slice(at, to.end),
        start: prefix?.start ?? at,
        end: to.end,
        rowFrom: from.row,
        rowTo: to.row,
        rowSpans: [from.rowSpan as FormulaRowSpan, to.rowSpan as FormulaRowSpan],
        colFrom: null,
        colTo: null,
        colSpans: [],
      },
    };
  }

  if (from.kind === 'col') {
    const to = from.to as NonNullable<Endpoint['to']>;
    return {
      ok: true,
      reference: {
        kind: 'whole-column',
        sheet,
        quotedSheet,
        text: source.slice(at, to.end),
        start: prefix?.start ?? at,
        end: to.end,
        rowFrom: null,
        rowTo: null,
        rowSpans: [],
        colFrom: from.col,
        colTo: to.col,
        colSpans: [from.colSpan as FormulaColumnSpan, to.colSpan as FormulaColumnSpan],
      },
    };
  }

  // 单元格（可能跟着 : 第二端点）
  if (source[from.end] === ':') {
    let secondAt = from.end + 1;
    let secondPrefix: SheetPrefix | null = null;
    const maybePrefix = trySheetPrefix(source, secondAt);
    if (maybePrefix !== null) {
      secondPrefix = maybePrefix;
      secondAt = maybePrefix.end;
    }
    const second = parseEndpoint(source, secondAt);
    if (!second.ok || second.endpoint.kind !== 'cell') {
      const end = Math.max(secondAt + 1, from.end + 2);
      return {
        ok: false,
        message: `不支持的区间引用写法：${source.slice(at, end)}`,
      };
    }
    if (secondPrefix !== null && (sheet === null || secondPrefix.name !== sheet)) {
      return {
        ok: false,
        message: `不支持的跨表区间引用：${source.slice(at, second.endpoint.end)}`,
      };
    }
    const to = second.endpoint;
    if (to.row === null || from.row === null || to.col === null || from.col === null) {
      return { ok: false, message: `不支持的区间引用：${source.slice(at, to.end)}` };
    }
    if (to.row < from.row || to.col < from.col) {
      return {
        ok: false,
        message: `公式里的区间颠倒：${source.slice(at, to.end)}`,
      };
    }
    return {
      ok: true,
      reference: {
        kind: 'range',
        sheet,
        quotedSheet,
        text: source.slice(at, to.end),
        start: prefix?.start ?? at,
        end: to.end,
        rowFrom: from.row,
        rowTo: to.row,
        rowSpans: [from.rowSpan as FormulaRowSpan, to.rowSpan as FormulaRowSpan],
        colFrom: from.col,
        colTo: to.col,
        colSpans: [from.colSpan as FormulaColumnSpan, to.colSpan as FormulaColumnSpan],
      },
    };
  }

  return {
    ok: true,
    reference: {
      kind: 'cell',
      sheet,
      quotedSheet,
      text: source.slice(at, from.end),
      start: prefix?.start ?? at,
      end: from.end,
      rowFrom: from.row,
      rowTo: from.row,
      rowSpans: [from.rowSpan as FormulaRowSpan],
      colFrom: from.col,
      colTo: from.col,
      colSpans: [from.colSpan as FormulaColumnSpan],
    },
  };
}

function skipStringLiteral(source: string, at: number): { end: number; closed: boolean } {
  let cursor = at + 1;
  while (cursor < source.length) {
    if (source[cursor] === '"') {
      if (source[cursor + 1] === '"') {
        cursor += 2;
        continue;
      }
      return { end: cursor + 1, closed: true };
    }
    cursor += 1;
  }
  return { end: source.length, closed: false };
}

function skipNumberLiteral(source: string, at: number): number {
  const match = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/u.exec(source.slice(at));
  return at + (match?.[0].length ?? 1);
}

/** 扫描公式里的全部 A1 引用；认不出的写法进 `problems`。 */
export function scanFormulaReferences(source: string): FormulaReferenceScan {
  const references: FormulaReference[] = [];
  const problems: FormulaScanProblem[] = [];
  let index = 0;

  while (index < source.length) {
    const char = source[index] as string;
    if (char === ' ' || char === '\t' || char === '\n' || char === '\r') {
      index += 1;
      continue;
    }

    if (char === '"') {
      const skipped = skipStringLiteral(source, index);
      if (!skipped.closed) problems.push({ message: '字符串字面量没有闭合。', index });
      index = skipped.end;
      continue;
    }

    if (char === "'") {
      const prefix = trySheetPrefix(source, index);
      if (prefix === null) {
        problems.push({ message: '单引号没有构成合法的表名前缀。', index });
        const skipped = skipStringLiteral(source.replaceAll("'", '"'), index);
        index = skipped.end;
        continue;
      }
      const parsed = parseReference(source, index, prefix);
      if (parsed === null) {
        problems.push({ message: `不支持的跨表引用：${source.slice(index, prefix.end)}`, index });
        index = prefix.end;
      } else if (!parsed.ok) {
        problems.push({ message: parsed.message, index });
        index = prefix.end;
      } else {
        references.push(parsed.reference);
        index = parsed.reference.end;
      }
      continue;
    }

    if (char === '[' || char === ']') {
      problems.push({
        message: `不支持的外部工作簿 / 结构化引用（方括号 ${char}）。`,
        index,
      });
      index += 1;
      continue;
    }

    if (char === '#') {
      // 错误值字面量：#REF! / #DIV/0! / #N/A …
      let cursor = index + 1;
      while (cursor < source.length && /[A-Za-z0-9/]/u.test(source[cursor] as string)) cursor += 1;
      if (source[cursor] === '!' || source[cursor] === '?') cursor += 1;
      index = cursor;
      continue;
    }

    if (char === '$') {
      const parsed = parseReference(source, index, null);
      if (parsed?.ok) {
        references.push(parsed.reference);
        index = parsed.reference.end;
        continue;
      }
      if (parsed !== null && !parsed.ok) {
        problems.push({ message: parsed.message, index });
        index += 1;
        continue;
      }
      problems.push({
        message: `不支持的写法（$ 开头的引用）：${source.slice(index, index + 8)}`,
        index,
      });
      index += 1;
      continue;
    }

    if (DIGIT.test(char) || (char === '.' && DIGIT.test(source[index + 1] ?? ''))) {
      const parsed = parseReference(source, index, null);
      if (parsed?.ok) {
        references.push(parsed.reference);
        index = parsed.reference.end;
        continue;
      }
      if (parsed !== null && !parsed.ok) {
        problems.push({ message: parsed.message, index });
        index += 1;
        continue;
      }
      index = skipNumberLiteral(source, index);
      continue;
    }

    if (isIdentStart(char)) {
      const prefix = trySheetPrefix(source, index);
      if (prefix !== null) {
        const parsed = parseReference(source, index, prefix);
        if (parsed === null) {
          problems.push({
            message: `不支持的跨表引用：${source.slice(index, prefix.end)}`,
            index,
          });
          index = prefix.end;
        } else if (!parsed.ok) {
          problems.push({ message: parsed.message, index });
          index = prefix.end;
        } else {
          references.push(parsed.reference);
          index = parsed.reference.end;
        }
        continue;
      }

      let cursor = index + 1;
      while (cursor < source.length && isIdentPart(source[cursor] as string)) cursor += 1;
      const token = source.slice(index, cursor);
      // 函数调用：名字后面跟 `(`（允许空白）
      let lookahead = cursor;
      while (lookahead < source.length && /\s/u.test(source[lookahead] as string)) lookahead += 1;
      if (source[lookahead] === '(') {
        if (/^INDIRECT$/iu.test(token)) {
          problems.push({
            message: '不支持 INDIRECT：引用藏在字符串里，无法安全重映射。',
            index,
          });
        }
        index = cursor;
        continue;
      }
      if (/^(?:TRUE|FALSE)$/iu.test(token)) {
        index = cursor;
        continue;
      }

      const parsed = parseReference(source, index, null);
      if (parsed?.ok) {
        references.push(parsed.reference);
        index = parsed.reference.end;
        continue;
      }
      if (parsed !== null && !parsed.ok) {
        problems.push({ message: parsed.message, index });
        index = cursor;
        continue;
      }
      problems.push({
        message: `不认识的公式写法「${token}」（命名区域 / 宏 / 其它非 A1 写法不在支持范围）。`,
        index,
      });
      index = cursor;
      continue;
    }

    // 其余运算符 / 标点 / 空白都原样跳过
    index += 1;
  }

  return { references, problems };
}

export interface FormulaRowEdit {
  readonly formulaSheet: string;
  readonly targetSheet: string;
  readonly edit: RowEdit;
}

export interface FormulaColEdit {
  readonly formulaSheet: string;
  readonly targetSheet: string;
  readonly edit: RowEdit;
}

export type FormulaRewriteResult =
  | { readonly ok: true; readonly source: string; readonly changed: boolean }
  | {
      readonly ok: false;
      readonly code: 'unsupported' | 'deleted-reference';
      readonly message: string;
      readonly reference?: string;
    };

/** 新列名沿用原引用的大小写风格（全小写保持小写；其余用大写）。 */
function columnNameFor(col: number, original: string): string {
  const upper = colName(col);
  if (original === original.toLowerCase() && original !== original.toUpperCase()) {
    return upper.toLowerCase();
  }
  return upper;
}

function rewriteFormulaForAxisEdit(
  source: string,
  options: {
    readonly formulaSheet: string;
    readonly targetSheet: string;
    readonly axis: 'row' | 'col';
    readonly edit: RowEdit;
  },
): FormulaRewriteResult {
  const scanned = scanFormulaReferences(source);
  if (scanned.problems.length > 0) {
    const first = scanned.problems[0] as FormulaScanProblem;
    return {
      ok: false,
      code: 'unsupported',
      message: `无法安全重映射公式引用：${first.message}`,
    };
  }

  const replacements: { start: number; end: number; text: string }[] = [];
  const { formulaSheet, targetSheet, axis, edit } = options;

  for (const reference of scanned.references) {
    const effectiveSheet = reference.sheet ?? formulaSheet;
    if (effectiveSheet !== targetSheet) continue;

    if (axis === 'row') {
      if (reference.rowFrom === null || reference.rowTo === null) continue; // 整列不受行编辑影响
      const interval = { from: reference.rowFrom - 1, to: reference.rowTo - 1 };
      if (edit.kind === 'delete') {
        const end = edit.at + edit.count;
        if (interval.to >= edit.at && interval.from < end) {
          return {
            ok: false,
            code: 'deleted-reference',
            message: `引用了被删除的行：${reference.text}`,
            reference: reference.text,
          };
        }
      }
      const remapped = remapRowInterval(interval, edit);
      if (remapped === null) {
        return {
          ok: false,
          code: 'deleted-reference',
          message: `引用了被删除的行：${reference.text}`,
          reference: reference.text,
        };
      }
      if (remapped.to >= MAX_ROWS) {
        return {
          ok: false,
          code: 'unsupported',
          message: `重映射后的引用超出 Excel 行上限：${reference.text}`,
        };
      }
      if (remapped.from === interval.from && remapped.to === interval.to) continue;
      if (reference.rowSpans.length === 1) {
        const span = reference.rowSpans[0] as FormulaRowSpan;
        const nextRow = remapped.from + 1;
        if (nextRow !== span.row) {
          replacements.push({ start: span.start, end: span.end, text: String(nextRow) });
        }
        continue;
      }
      const firstSpan = reference.rowSpans[0] as FormulaRowSpan;
      const secondSpan = reference.rowSpans[1] as FormulaRowSpan;
      const nextFrom = remapped.from + 1;
      const nextTo = remapped.to + 1;
      if (nextFrom !== firstSpan.row) {
        replacements.push({ start: firstSpan.start, end: firstSpan.end, text: String(nextFrom) });
      }
      if (nextTo !== secondSpan.row) {
        replacements.push({ start: secondSpan.start, end: secondSpan.end, text: String(nextTo) });
      }
      continue;
    }

    // 列维度：整行引用（2:4）没有列号，不受列编辑影响
    if (reference.colFrom === null || reference.colTo === null) continue;
    const interval = { from: reference.colFrom - 1, to: reference.colTo - 1 };
    if (edit.kind === 'delete') {
      const end = edit.at + edit.count;
      if (interval.to >= edit.at && interval.from < end) {
        return {
          ok: false,
          code: 'deleted-reference',
          message: `引用了被删除的列：${reference.text}`,
          reference: reference.text,
        };
      }
    }
    const remapped = remapRowInterval(interval, edit);
    if (remapped === null) {
      return {
        ok: false,
        code: 'deleted-reference',
        message: `引用了被删除的列：${reference.text}`,
        reference: reference.text,
      };
    }
    if (remapped.to >= MAX_COLUMNS) {
      return {
        ok: false,
        code: 'unsupported',
        message: `重映射后的引用超出 Excel 列上限：${reference.text}`,
      };
    }
    if (remapped.from === interval.from && remapped.to === interval.to) continue;
    if (reference.colSpans.length === 1) {
      const span = reference.colSpans[0] as FormulaColumnSpan;
      const nextCol = remapped.from + 1;
      if (nextCol !== span.col) {
        const original = source.slice(span.start, span.end);
        replacements.push({
          start: span.start,
          end: span.end,
          text: columnNameFor(nextCol, original),
        });
      }
      continue;
    }
    const firstSpan = reference.colSpans[0] as FormulaColumnSpan;
    const secondSpan = reference.colSpans[1] as FormulaColumnSpan;
    const nextFrom = remapped.from + 1;
    const nextTo = remapped.to + 1;
    if (nextFrom !== firstSpan.col) {
      replacements.push({
        start: firstSpan.start,
        end: firstSpan.end,
        text: columnNameFor(nextFrom, source.slice(firstSpan.start, firstSpan.end)),
      });
    }
    if (nextTo !== secondSpan.col) {
      replacements.push({
        start: secondSpan.start,
        end: secondSpan.end,
        text: columnNameFor(nextTo, source.slice(secondSpan.start, secondSpan.end)),
      });
    }
  }

  if (replacements.length === 0) return { ok: true, source, changed: false };
  replacements.sort((a, b) => b.start - a.start);
  let out = source;
  for (const replacement of replacements) {
    out = out.slice(0, replacement.start) + replacement.text + out.slice(replacement.end);
  }
  return { ok: true, source: out, changed: out !== source };
}

/**
 * 把公式源里的 A1 引用按行编辑重写。
 *
 * - 公式所在表 = `formulaSheet`；不带表名的引用指向它，带表名的引用指向 `targetSheet` 才改；
 * - 删除时任一仍存在的引用与 `[at, at+count)` 相交 → 返回 `deleted-reference`（不静默改目标）；
 * - 扫描出任何不认识的写法 → 返回 `unsupported`（保守拒绝，不猜）。
 */
export function rewriteFormulaForRowEdit(
  source: string,
  options: FormulaRowEdit,
): FormulaRewriteResult {
  return rewriteFormulaForAxisEdit(source, { ...options, axis: 'row' });
}

/** 把公式源里的 A1 引用按列编辑重写（保留 $、列字母大小写与其余原文）。 */
export function rewriteFormulaForColEdit(
  source: string,
  options: FormulaColEdit,
): FormulaRewriteResult {
  return rewriteFormulaForAxisEdit(source, { ...options, axis: 'col' });
}

export interface FormulaFillOffset {
  /** 目标格相对源格的偏移（0 = 不动这个轴；正数向下 / 向右） */
  readonly rowOffset: number;
  readonly colOffset: number;
}

export type FormulaFillRewriteResult =
  | { readonly ok: true; readonly source: string; readonly changed: boolean }
  | {
      readonly ok: false;
      readonly code: 'unsupported' | 'out-of-range';
      readonly message: string;
      readonly reference?: string;
    };

/**
 * 拖拽填充：把公式源里的相对引用按「源格 → 目标格」的偏移重写。
 *
 * - 绝对引用（`$A$1`、`$A1` 的列、`A$1` 的行）不动；混合引用只动相对的那一半；
 * - 区间两端各自按自己的 `$` 判断；整行（`2:4`）/ 整列（`A:C`）只动对应轴；
 * - 跨表前缀（`Sheet2!`、`'My Sheet'!`）原样保留，引用本身与同表引用同一套偏移规则；
 * - 字符串字面量、函数名、数字、TRUE/FALSE、错误值不碰；
 * - 认不出的写法（外部工作簿、命名区域、INDIRECT……）→ `unsupported`；
 * - 偏移后越出 Excel 行列上限 → `out-of-range`（不生成 `#REF!`，由调用方整笔拒绝）。
 */
export function rewriteFormulaForFill(
  source: string,
  offset: FormulaFillOffset,
): FormulaFillRewriteResult {
  const scanned = scanFormulaReferences(source);
  if (scanned.problems.length > 0) {
    const first = scanned.problems[0] as FormulaScanProblem;
    return {
      ok: false,
      code: 'unsupported',
      message: `无法安全重写公式引用：${first.message}`,
    };
  }

  const replacements: { start: number; end: number; text: string }[] = [];
  const { rowOffset, colOffset } = offset;

  for (const reference of scanned.references) {
    if (rowOffset !== 0) {
      for (const span of reference.rowSpans) {
        if (source[span.start - 1] === '$') continue;
        const nextRow = span.row + rowOffset;
        if (nextRow < 1 || nextRow > MAX_ROWS) {
          return {
            ok: false,
            code: 'out-of-range',
            message: `引用偏移后超出 Excel 行上限：${reference.text}`,
            reference: reference.text,
          };
        }
        if (nextRow !== span.row) {
          replacements.push({ start: span.start, end: span.end, text: String(nextRow) });
        }
      }
    }
    if (colOffset !== 0) {
      for (const span of reference.colSpans) {
        if (source[span.start - 1] === '$') continue;
        const nextCol = span.col + colOffset;
        if (nextCol < 1 || nextCol > MAX_COLUMNS) {
          return {
            ok: false,
            code: 'out-of-range',
            message: `引用偏移后超出 Excel 列上限：${reference.text}`,
            reference: reference.text,
          };
        }
        if (nextCol !== span.col) {
          replacements.push({
            start: span.start,
            end: span.end,
            text: columnNameFor(nextCol, source.slice(span.start, span.end)),
          });
        }
      }
    }
  }

  if (replacements.length === 0) return { ok: true, source, changed: false };
  replacements.sort((a, b) => b.start - a.start);
  let out = source;
  for (const replacement of replacements) {
    out = out.slice(0, replacement.start) + replacement.text + out.slice(replacement.end);
  }
  return { ok: true, source: out, changed: out !== source };
}
