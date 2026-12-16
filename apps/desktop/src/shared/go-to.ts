/**
 * `Ctrl/Cmd+G` 定位的地址解析（纯函数，无 I/O）。
 *
 * A1 解析**不在这里重写**：单元格 / 矩形 / 跨表 / 带引号表名全部复用 `@sheetdown/model` 的
 * `parseRectRef`（与 MCP 同一套）。这里只补两件 UI 需要的事：
 * 1. 把解析出的 sheet 名按当前 workbook 的 sheet 列表做**大小写不敏感**解析（显示名与目录名都认）；
 * 2. 支持**只给表名**（只切 sheet，不动选区）：`items` / `'My Sheet'` / `Sheet9`。
 *
 * 优先级：不带表前缀且是合法 A1 地址的输入永远按地址解释（哪怕恰好有张表叫 `B2`）；
 * 解析不成地址时再看它是不是表名。`Sheet9` 这种列字母超上限的输入因此可以当表名用。
 */

import { parseRectRef } from '@sheetdown/model';

/** 当前 workbook 里的一张表：`dir` 是身份（视图 / 适配器用的目录名），`title` 是显示名。 */
export interface GoToSheet {
  readonly dir: string;
  readonly title: string;
}

export type GoToTarget =
  | {
      readonly kind: 'range';
      /** 目标表目录名；`null` = 当前表 */
      readonly sheet: string | null;
      /** 0 起算选区左上格 */
      readonly row: number;
      readonly col: number;
      readonly rows: number;
      readonly cols: number;
    }
  | {
      readonly kind: 'sheet';
      /** 目标表目录名（只切表，不动选区） */
      readonly sheet: string;
    };

export type GoToError =
  | { readonly code: 'empty' }
  | { readonly code: 'invalid'; readonly input: string }
  | { readonly code: 'outOfRange'; readonly input: string }
  | { readonly code: 'sheetMissing'; readonly sheet: string };

export type GoToResolution =
  | { readonly ok: true; readonly target: GoToTarget }
  | { readonly ok: false; readonly error: GoToError };

const fail = (error: GoToError): GoToResolution => ({ ok: false, error });
const ok = (target: GoToTarget): GoToResolution => ({ ok: true, target });

/** 按目录名或显示名找表；大小写不敏感，按 workbook 里的顺序取第一个。 */
export function findGoToSheet(sheets: readonly GoToSheet[], name: string): GoToSheet | null {
  const needle = name.toLowerCase();
  return (
    sheets.find(
      (sheet) => sheet.dir.toLowerCase() === needle || sheet.title.toLowerCase() === needle,
    ) ?? null
  );
}

/**
 * 把整段输入当成"只给表名"的候选：带引号的名字按 Excel 规则剥掉引号（`''` → `'`）。
 * 带 `!` / `:` 或引号没闭合时返回 `null`，交给 A1 解析器给准确报错。
 */
function sheetNameToken(text: string): string | null {
  if (text.startsWith("'")) {
    let index = 1;
    let name = '';
    while (index < text.length) {
      const ch = text[index] as string;
      if (ch === "'") {
        if (text[index + 1] === "'") {
          name += "'";
          index += 2;
          continue;
        }
        // 闭合引号必须在末尾；后面跟 `!` 的是 `'My Sheet'!B2`，不是只给表名。
        return index === text.length - 1 && name !== '' ? name : null;
      }
      name += ch;
      index += 1;
    }
    return null;
  }
  if (text.includes('!') || text.includes(':')) return null;
  return text;
}

/** 不像表名、更像写坏的 A1 地址（`A0` / `1A` / `B2:`）：错误归到 invalid 而不是 sheetMissing。 */
function looksLikeMalformedAddress(text: string): boolean {
  if (text.includes(':') || text.includes('$')) return true;
  if (/^[0-9]/u.test(text)) return true;
  return /^[A-Za-z]+[0-9]+$/u.test(text);
}

/**
 * 解析 `Ctrl+G` 的输入。
 *
 * 支持：`B2`、`A1:C10`、`items!B2`、`'My Sheet'!B2`，以及只给表名（`items` / `'My Sheet'`）。
 * 大小写不敏感；空串 / 非法地址 / 超 Excel 上限 / 找不到 sheet 分别给出错误码。
 */
export function resolveGoTo(raw: string, sheets: readonly GoToSheet[]): GoToResolution {
  const input = raw.trim();
  if (input === '') return fail({ code: 'empty' });

  const token = sheetNameToken(input);
  if (token !== null) {
    const sheet = findGoToSheet(sheets, token);
    if (sheet !== null) {
      const direct = parseRectRef(input);
      // 不带前缀的合法地址优先（例如有张表恰好叫 `B2`，输入 `B2` 还是跳到 B2 格）。
      if (!direct.ok || direct.value.sheet !== null) {
        return ok({ kind: 'sheet', sheet: sheet.dir });
      }
    }
  }

  const parsed = parseRectRef(input);
  if (!parsed.ok) {
    if (parsed.problem.code === 'mcp/out-of-range') return fail({ code: 'outOfRange', input });
    if (token !== null && !looksLikeMalformedAddress(input)) {
      return fail({ code: 'sheetMissing', sheet: token });
    }
    return fail({ code: 'invalid', input });
  }

  let sheet: string | null = null;
  if (parsed.value.sheet !== null) {
    const found = findGoToSheet(sheets, parsed.value.sheet);
    if (found === null) return fail({ code: 'sheetMissing', sheet: parsed.value.sheet });
    sheet = found.dir;
  }
  const { from, to } = parsed.value;
  return ok({
    kind: 'range',
    sheet,
    row: from.row - 1,
    col: from.col - 1,
    rows: to.row - from.row + 1,
    cols: to.col - from.col + 1,
  });
}
