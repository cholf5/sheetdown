/**
 * 单个文件的规范形态比对。
 *
 * 纯函数：只依赖 codec，不读文件、不知道 workbook 结构。
 * 按文件名判断这是哪种受管文件；不认识的返回 `null`（不管）。
 */

import {
  canonicalizeFormula,
  canonicalizeIndex,
  canonicalizeTsv,
  loadMeta,
  parseStyleCss,
  saveMeta,
  serializeStyleCss,
} from '@sheetdown/codec';
import type { CheckIssue } from '@sheetdown/model';

/** 受管文件的种类，按文件名判断。 */
export type ManagedFileKind = 'data' | 'style' | 'meta' | 'formula' | 'index';

export function managedFileKind(file: string): ManagedFileKind | null {
  const base = file.split('/').pop() ?? file;
  if (base === 'data.tsv') return 'data';
  if (base === 'style.css') return 'style';
  if (base === 'meta.toml') return 'meta';
  if (base === 'formula.tsv') return 'formula';
  if (base === 'index.sd') return 'index';
  return null;
}

function canonicalText(kind: ManagedFileKind, source: string): string | null {
  switch (kind) {
    case 'data':
      return canonicalizeTsv(source).text;
    case 'style': {
      const parsed = parseStyleCss(source);
      if (parsed.issues.some((issue) => issue.level === 'error')) return null;
      return serializeStyleCss(parsed.rules);
    }
    case 'meta': {
      const parsed = loadMeta(source);
      if (parsed.meta === null) return null;
      return saveMeta(parsed.meta);
    }
    case 'formula':
      return canonicalizeFormula(source);
    case 'index':
      return canonicalizeIndex(source);
  }
}

/**
 * 一个受管文件的规范形态（`sd fmt` 要写的文本）。
 *
 * 返回 `null` 有两种情况：不是受管文件，或内容本身有 error——有 error 就不存在"可保存的规范形态"。
 * `sd check` 的 `layout/not-canonical` 与 `sd fmt` 必须共用这一个定义，否则 fmt 完之后 check 还会告警。
 */
export function canonicalizeManagedFile(file: string, source: string): string | null {
  const kind = managedFileKind(file);
  return kind === null ? null : canonicalText(kind, source);
}

/**
 * 字节不是规范形态但语义没问题 → 一条 `layout/not-canonical`（warn）。
 *
 * 返回 `null` 有三种情况：不认识的受管文件、内容本身有 error（谈不上"只是格式不规范"）、
 * 以及已经是规范形态。
 */
export function checkCanonical(file: string, text: string): CheckIssue | null {
  const canonical = canonicalizeManagedFile(file, text);
  if (canonical === null || canonical === text) return null;

  return {
    level: 'warn',
    code: 'layout/not-canonical',
    file,
    message: '字节不是规范形态（语义没问题）；可以用 sd fmt 规范化。',
  };
}
