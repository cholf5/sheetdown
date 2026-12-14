/**
 * `style.css` 的解析与序列化。
 *
 * 只借 CSS 的壳：`selector { decl; decl; }`，一对大括号一条规则。
 * 没有 @ 规则、嵌套、逗号多选择器、变量、继承、伪类。
 *
 * 两条不做的事：
 * - 不合并规则、不删除"设置后又取消"的冗余、不重排选择器：文本是真相源，
 *   压缩是显式动作（将来的 `sd fmt`），不能发生在保存路径上；
 * - 不把样式应用到单元格（那是 grid / xlsx 的事）。
 */
import type { DataIssue, Decl, ParsedStyle, StyleRule } from '@sheetdown/model';
import { parseDecl } from './decl.js';
import { parseSelector } from './selector.js';

const BOM = '\uFEFF';
const BLOCK_COMMENT_OPEN = '/*';
const BLOCK_COMMENT_CLOSE = '*/';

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

/** 剥离块注释：内容换成空格，保留换行，让后面的行号仍然准。 */
function stripComments(source: string): { text: string; issues: DataIssue[] } {
  const issues: DataIssue[] = [];
  let text = '';
  let i = 0;
  while (i < source.length) {
    if (source.startsWith(BLOCK_COMMENT_OPEN, i)) {
      const close = source.indexOf(BLOCK_COMMENT_CLOSE, i + BLOCK_COMMENT_OPEN.length);
      const stop = close === -1 ? source.length : close + BLOCK_COMMENT_CLOSE.length;
      if (close === -1) {
        issues.push(invalidCss('块注释没有闭合（缺少 */）。', lineOf(source, i)));
      }
      for (let k = i; k < stop; k += 1) text += source[k] === '\n' ? '\n' : ' ';
      i = stop;
      continue;
    }
    text += source[i];
    i += 1;
  }
  return { text, issues };
}

function isSpace(char: string): boolean {
  return char === ' ' || char === '\t' || char === '\n' || char === '\r';
}

/** 逐条解析 decl，返回每段原文与诊断。 */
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
  let body = source;
  if (body.startsWith(BOM)) {
    body = body.slice(1);
    issues.push({
      level: 'warn',
      code: 'file/bom',
      message: '文件以 UTF-8 BOM 开头；已剥离，写出时不带 BOM。',
      row: 1,
      column: 1,
    });
  }

  const stripped = stripComments(body);
  issues.push(...stripped.issues);
  const text = stripped.text;
  const rules: StyleRule[] = [];
  let i = 0;

  while (i < text.length) {
    while (i < text.length && isSpace(text[i] as string)) i += 1;
    if (i >= text.length) break;

    if (text[i] === '}') {
      issues.push(invalidCss('多余的 }：规则之外没有别的内容。', lineOf(text, i)));
      break;
    }

    const open = text.indexOf('{', i);
    if (open === -1) {
      issues.push(invalidCss('缺少 {：规则的写法是 selector { decl }。', lineOf(text, i)));
      break;
    }

    const selector = text.slice(i, open).trim();
    if (selector === '') {
      issues.push(invalidCss('空选择器。', lineOf(text, open)));
      break;
    }

    const close = text.indexOf('}', open + 1);
    if (close === -1) {
      issues.push(invalidCss(`未闭合的 {（选择器 ${selector}）。`, lineOf(text, open)));
      break;
    }

    const body = text.slice(open + 1, close);
    if (body.includes('{')) {
      issues.push(invalidCss(`不支持嵌套的 {（选择器 ${selector}）。`, lineOf(text, open)));
      break;
    }

    rules.push({ selector, decl: body.trim() });
    // 选择器写法的三类错误（认不出 / 颠倒 / 超 Excel 上限）属于解析层：
    // spec/03 §2 把它们定为语法错误，§6 的检查层清单里没有它们（那里只管"写对了但不合理"）。
    const parsedSelector = parseSelector(selector);
    if (parsedSelector.issue !== null) {
      issues.push({ ...parsedSelector.issue, row: lineOf(text, i) });
    }
    issues.push(...parseDeclList(body, open + 1, text).issues);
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
export function serializeStyleCss(rules: readonly StyleRule[]): string {
  let out = '';
  for (const rule of rules) {
    out += `${rule.selector} { ${rule.decl} }\n`;
  }
  return out;
}
