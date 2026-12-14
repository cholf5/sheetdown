/**
 * `style.css` 的解析与序列化。
 *
 * 只借 CSS 的壳：`selector { decl; decl; }`，一对大括号一条规则。
 * 没有 @ 规则、嵌套、逗号多选择器、变量、继承、伪类。
 *
 * 三条不做的事：
 * - 不合并规则、不删除"设置后又取消"的冗余、不重排选择器：文本是真相源，
 *   压缩是显式动作（将来的 `sd fmt`），不能发生在保存路径上；
 * - 不把样式应用到单元格（那是 grid / xlsx 的事）。
 *
 * 解析器**直接交出每条规则的区间**（`RuleSpan`）：保存路径要"就地改这一条规则的 decl"，
 * 那就必须是解析器给的位置，而不是调用方自己再扫一遍原文。注释、多行 decl、BOM 都在这里解决掉。
 */
import type { DataIssue, Decl, ParsedStyle, ParsedStyleRule, RuleSpan } from '@sheetdown/model';
import { parseDecl } from './decl.js';
import { parseSelector } from './selector.js';

const BOM = '\uFEFF';
const BLOCK_COMMENT_OPEN = '/*';
const BLOCK_COMMENT_CLOSE = '*/';

/** 块注释在原文里的区间 `[start, end)`，含首尾的定界符。 */
interface CommentSpan {
  readonly start: number;
  readonly end: number;
}

function lineOf(source: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < source.length; i += 1) {
    if (source[i] === '\n') line += 1;
  }
  return line;
}

function invalidCss(message: string, row?: number): DataIssue {
  return {
    level: 'error',
    code: 'style/invalid-css',
    message,
    ...(row === undefined ? {} : { row }),
  };
}

/**
 * 找出全部块注释的区间，并报未闭合的那一条。
 *
 * 这里**不**把注释改写成等长空格：偏移由结构扫描直接算，注释只是被跳过。
 * 需要"去掉注释的文本"时用 `maskComments`（换空格保换行），那只用于取值与诊断，不用于定位。
 */
function scanComments(source: string, from: number): { spans: CommentSpan[]; issues: DataIssue[] } {
  const spans: CommentSpan[] = [];
  const issues: DataIssue[] = [];
  let i = from;
  while (i < source.length) {
    const open = source.indexOf(BLOCK_COMMENT_OPEN, i);
    if (open === -1) break;
    const close = source.indexOf(BLOCK_COMMENT_CLOSE, open + BLOCK_COMMENT_OPEN.length);
    const end = close === -1 ? source.length : close + BLOCK_COMMENT_CLOSE.length;
    if (close === -1) {
      issues.push(invalidCss('块注释没有闭合（缺少 */）。', lineOf(source, open)));
    }
    spans.push({ start: open, end });
    i = end;
  }
  return { spans, issues };
}

function commentAt(comments: readonly CommentSpan[], index: number): CommentSpan | null {
  for (const comment of comments) {
    if (index >= comment.start && index < comment.end) return comment;
    if (comment.start > index) return null;
  }
  return null;
}

function isSpace(char: string): boolean {
  return char === ' ' || char === '\t' || char === '\n' || char === '\r';
}

/** 从 `from` 起跳过空白与注释，返回第一个"真正的字符"的位置。 */
function skipTrivia(source: string, from: number, comments: readonly CommentSpan[]): number {
  let i = from;
  for (;;) {
    while (i < source.length && isSpace(source[i] as string)) i += 1;
    const comment = commentAt(comments, i);
    if (comment === null) return i;
    i = comment.end;
  }
}

/** 从 `from` 起找第一个**注释之外**的 `target`，找不到返回 -1。 */
function findCode(
  source: string,
  from: number,
  target: string,
  comments: readonly CommentSpan[],
): number {
  let i = from;
  while (i < source.length) {
    const comment = commentAt(comments, i);
    if (comment !== null) {
      i = comment.end;
      continue;
    }
    if (source[i] === target) return i;
    i += 1;
  }
  return -1;
}

/** 把 `[from, to)` 里的注释字符换成空格（换行保留）：只用来取值与报行号，不用来定位。 */
function maskComments(
  source: string,
  from: number,
  to: number,
  comments: readonly CommentSpan[],
): string {
  let out = '';
  for (let i = from; i < to; i += 1) {
    const comment = commentAt(comments, i);
    if (comment === null) out += source[i];
    else out += source[i] === '\n' ? '\n' : ' ';
  }
  return out;
}

/** 逐条解析 decl，返回每段原文与诊断。`body` 已经去过注释（等长掩码）。 */
function parseDeclList(
  body: string,
  bodyOffset: number,
  source: string,
): {
  decls: Decl[];
  issues: DataIssue[];
} {
  const decls: Decl[] = [];
  const issues: DataIssue[] = [];
  let cursor = 0;

  while (cursor <= body.length) {
    const semi = body.indexOf(';', cursor);
    const end = semi === -1 ? body.length : semi;
    const raw = body.slice(cursor, end);
    const token = raw.trim();

    if (token !== '') {
      const parsed = parseDecl(token);
      if (parsed.decl === null) {
        const offset = bodyOffset + cursor + raw.indexOf(token);
        issues.push({ ...parsed.issue, row: lineOf(source, offset) } as DataIssue);
      } else {
        decls.push(parsed.decl);
      }
    }

    if (semi === -1) break;
    cursor = semi + 1;
  }

  return { decls, issues };
}

export function parseStyleCss(source: string): ParsedStyle {
  const issues: DataIssue[] = [];
  const offset = source.startsWith(BOM) ? 1 : 0;
  if (offset === 1) {
    issues.push({
      level: 'warn',
      code: 'file/bom',
      message: '文件以 UTF-8 BOM 开头；已剥离，写出时不带 BOM。',
      row: 1,
      column: 1,
    });
  }

  const scanned = scanComments(source, offset);
  issues.push(...scanned.issues);
  const comments = scanned.spans;
  const rules: ParsedStyleRule[] = [];
  let i = offset;

  for (;;) {
    const start = skipTrivia(source, i, comments);
    if (start >= source.length) break;

    if (source[start] === '}') {
      issues.push(invalidCss('多余的 }：规则之外没有别的内容。', lineOf(source, start)));
      break;
    }

    const open = findCode(source, start, '{', comments);
    if (open === -1) {
      issues.push(invalidCss('缺少 {：规则的写法是 selector { decl }。', lineOf(source, start)));
      break;
    }

    const selector = maskComments(source, start, open, comments).trim();
    if (selector === '') {
      issues.push(invalidCss('空选择器。', lineOf(source, open)));
      break;
    }

    const close = findCode(source, open + 1, '}', comments);
    if (close === -1) {
      issues.push(invalidCss(`未闭合的 {（选择器 ${selector}）。`, lineOf(source, open)));
      break;
    }

    const body = maskComments(source, open + 1, close, comments);
    if (body.includes('{')) {
      issues.push(invalidCss(`不支持嵌套的 {（选择器 ${selector}）。`, lineOf(source, open)));
      break;
    }

    const span: RuleSpan = { start, end: close + 1, bodyStart: open + 1, bodyEnd: close };
    rules.push({ selector, decl: body.trim(), span });
    // 选择器写法的三类错误（认不出 / 颠倒 / 超 Excel 上限）属于解析层：
    // spec/03 §2 把它们定为语法错误，§6 的检查层清单里没有它们（那里只管"写对了但不合理"）。
    const parsedSelector = parseSelector(selector);
    if (parsedSelector.issue !== null) {
      issues.push({ ...parsedSelector.issue, row: lineOf(source, start) });
    }
    issues.push(...parseDeclList(body, open + 1, source).issues);
    i = close + 1;
  }

  return { rules, issues };
}

/**
 * 原样写出 decl：不删尾随 `;`、不改颜色大小写、不重排属性。
 *
 * 规范化只发生在"事务产生新 decl 时"（那时走 `declToString`），不在序列化现有规则时：
 * 打开一个文件、什么都没改就保存，`style.css` 必须一个字节不变。
 */
export function serializeStyleCss(
  rules: readonly Pick<ParsedStyleRule, 'selector' | 'decl'>[],
): string {
  let out = '';
  for (const rule of rules) {
    out += `${rule.selector} { ${rule.decl} }\n`;
  }
  return out;
}
