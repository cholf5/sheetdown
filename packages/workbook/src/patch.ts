/**
 * 行级 patch 的字节原语：切行、算 splice、应用 splice。
 *
 * 两条铁律（设计 `docs/design/document.md` §4.2 / §4.3）：
 *
 * 1. **行内容与行终符分开**。`LineSpan` 把 `content` 与 `eol` 分开，patch 只覆盖 `content`
 *    区间：`\r\n`、`\n`、末尾没有换行原样保留。`split('\n').join('\n')` 那种写法会把整个
 *    CRLF 文件洗成 LF——语义全对、diff 全变，正是这里要防的事。
 * 2. **偏移来自 base**。`Splice` 的 `start` / `end` 全是 base 的 UTF-16 偏移，所以 base
 *    必须是调用方在**保存时重读**的磁盘文本，不是 baseline 缓存的那份；否则一次外部
 *    `sd fmt` 之后所有偏移静默错位。
 *
 * BOM 不进任何 `content`：首行的 `start` 跳过它，于是改首行不会把 BOM 洗掉。
 */
import type { Splice } from '@sheetdown/model';

const BOM = '\uFEFF';

/** 一个物理行在文本里的位置。`start` / `end` 是**内容**区间，不含行终符。 */
export interface LineSpan {
  /** 内容起点（首行已跳过 BOM） */
  readonly start: number;
  /** 内容终点（不含行终符） */
  readonly end: number;
  readonly content: string;
  /** 行终符；`''` 表示文件末尾没有换行 */
  readonly eol: '' | '\n' | '\r\n';
  /** 下一行的起点（含本行行终符）；删除整行用 `[start, next)` */
  readonly next: number;
}

/**
 * 按 `\r\n` / `\n` 切行，与 `codec` 的 `splitLines` 口径一致：
 * 文件末尾的换行不额外产生空行；裸 `\r` 不是行尾（留在内容里）。
 */
export function scanLines(text: string): LineSpan[] {
  const lines: LineSpan[] = [];
  let start = text.startsWith(BOM) ? BOM.length : 0;

  while (start < text.length) {
    const newline = text.indexOf('\n', start);
    if (newline === -1) {
      lines.push({
        start,
        end: text.length,
        content: text.slice(start),
        eol: '',
        next: text.length,
      });
      break;
    }

    const crlf = newline > start && text[newline - 1] === '\r';
    const end = crlf ? newline - 1 : newline;
    lines.push({
      start,
      end,
      content: text.slice(start, end),
      eol: crlf ? '\r\n' : '\n',
      next: newline + 1,
    });
    start = newline + 1;
  }

  return lines;
}

/**
 * 追加新行该用的行终符：base 里出现过 `\r\n` 就用 `\r\n`，否则用 `\n`。
 *
 * 混合行尾的文件按这一种统一**新增行**，不在保存路径上做全文统一（那是 `sd fmt` 的事）。
 */
export function eolHabit(lines: readonly LineSpan[]): '\n' | '\r\n' {
  return lines.some((line) => line.eol === '\r\n') ? '\r\n' : '\n';
}

/**
 * 替换一行的**内容**；行终符一个字节不动。
 *
 * 一个例外必须写死：**最后一行本来没有行终符、内容又变空了，就补一个行终符**。
 * 空文件（0 字节）是 0 行，所以"空内容 + 无终符"等于那一行不存在；要保住行数只能给它一个
 * 结尾。宁可在这种情形下多一个换行，也不能默默吞掉一行（那是事务没请求过的行删除）。
 */
export function replaceLineSplice(
  lines: readonly LineSpan[],
  index: number,
  content: string,
): Splice {
  const line = lines[index];
  if (line === undefined) throw new Error(`没有第 ${index} 行`);
  const text = line.eol === '' && content === '' ? eolHabit(lines) : content;
  return { start: line.start, end: line.end, text };
}

/**
 * 在文件末尾追加若干行（`contents` 是行内容，不含行终符）。
 *
 * 末尾是否带行终符跟原文件一致：原文件以换行结尾，新行也各带一个；原文件末尾没有换行，
 * 写完也没有。一个例外必须写死：**最后一条新行是空行时，它必须带行终符**——不带就不存在，
 * 那一行会默默丢掉（宁可在这一种情形下多一个换行，也不能吞一行）。
 */
export function appendSplices(
  base: string,
  lines: readonly LineSpan[],
  contents: readonly string[],
): readonly Splice[] {
  if (contents.length === 0) return [];

  const habit = eolHabit(lines);
  const endsWithEol = lines.length > 0 && (lines[lines.length - 1] as LineSpan).eol !== '';
  const lastContent = contents[contents.length - 1] as string;
  const terminateLast = endsWithEol || lastContent === '';

  // 末尾没有换行（且文件非空）：先补一个行终符，把新行与最后一行分开。
  const separator = endsWithEol || lines.length === 0 ? '' : habit;
  const body = contents
    .map((content, index) => {
      const last = index === contents.length - 1;
      return `${content}${last && !terminateLast ? '' : habit}`;
    })
    .join('');

  return [{ start: base.length, end: base.length, text: `${separator}${body}` }];
}

/**
 * splice 计划的静态检查：越界、`start > end`、重叠。
 *
 * 在**构造期**就查（不是写盘时才炸），因为最容易错的是"同一文件里两条规则的位置之间差了一个字符"：
 * 那会让一条规则的替换打穿另一条。`start` 相同的两条插入不算重叠（它们都插在同一点，
 * 排在前面的先落在文本里——这正是"补一条规则"与"追加到文末"能共存的原因）。
 *
 * 返回具体到区间的说明；空数组表示计划合法。
 */
export function spliceProblems(base: string, splices: readonly Splice[]): string[] {
  const problems: string[] = [];
  const ordered = [...splices].sort((a, b) => a.start - b.start || a.end - b.end);

  let previousEnd = 0;
  let previous: Splice | null = null;
  for (const splice of ordered) {
    if (
      !Number.isInteger(splice.start) ||
      !Number.isInteger(splice.end) ||
      splice.start < 0 ||
      splice.start > splice.end ||
      splice.end > base.length
    ) {
      problems.push(`splice 越界：[${splice.start}, ${splice.end})，base 长度 ${base.length}。`);
      continue;
    }
    if (splice.start < previousEnd) {
      problems.push(
        `splice 重叠：[${splice.start}, ${splice.end}) 与前一段 [${previous?.start}, ${previous?.end}) 相交。`,
      );
    }
    previousEnd = Math.max(previousEnd, splice.end);
    previous = splice;
  }
  return problems;
}

/**
 * 把 splice 应用到 base 上。从后往前应用，避免偏移漂移。
 *
 * 非法的 splice（越界、重叠、`start > end`）直接抛错：那是调用方构造错了值，不是格式问题。
 */
export function applySplices(base: string, splices: readonly Splice[]): string {
  const problems = spliceProblems(base, splices);
  if (problems.length > 0) throw new Error(problems[0] as string);

  const ordered = [...splices].sort((a, b) => a.start - b.start || a.end - b.end);

  let out = base;
  for (let index = ordered.length - 1; index >= 0; index -= 1) {
    const splice = ordered[index] as Splice;
    out = out.slice(0, splice.start) + splice.text + out.slice(splice.end);
  }
  return out;
}
