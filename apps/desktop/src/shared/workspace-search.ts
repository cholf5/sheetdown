/**
 * 跨 workbook 内容搜索的匹配与片段（纯函数，无 I/O）。
 *
 * 口径只有两条：大小写可选、整格可选；**不做正则**。正则的灾难性回溯护栏本身是一个大问题，
 * 需要时另开一单，这里只用一次 `indexOf` / 一次全串比较。
 *
 * 片段截取把命中放在中间，两端不够就补省略号；高亮位置是**片段里**的下标，渲染层不再自己算。
 */

/** 一次搜索最多返回这么多条；再多就明示"请细化关键字"。 */
export const WORKSPACE_SEARCH_LIMIT = 500;
/** 单个 `data.tsv` / `formula.tsv` 超过这个大小就跳过，并在结果区点名。 */
export const WORKSPACE_SEARCH_FILE_SIZE_LIMIT = 16 * 1024 * 1024;
/** 输入防抖：停 250ms 才发下一次搜索。 */
export const WORKSPACE_SEARCH_DEBOUNCE_MS = 250;
/** 片段最多显示这么多字符（按码点算，避免切坏代理对）。 */
export const WORKSPACE_SEARCH_SNIPPET_MAX = 80;

export interface WorkspaceSearchMatchOptions {
  readonly caseSensitive: boolean;
  readonly wholeCell: boolean;
}

/** 命中在原文里的位置（UTF-16 下标，供 `String.prototype.slice` 用）。 */
export interface WorkspaceSearchTextMatch {
  readonly start: number;
  readonly length: number;
}

/** 片段 + 片段内的高亮范围。 */
export interface WorkspaceSearchSnippet {
  readonly text: string;
  readonly matchStart: number;
  readonly matchLength: number;
}

function fold(text: string): string {
  return text.toLowerCase();
}

/**
 * 一格文本是否命中。
 *
 * - 整格：忽略大小写时比折叠后的全串，否则逐字相等；
 * - 子串：`indexOf`，没有正则、没有回溯。
 *
 * 空查询不算命中：面板在输入为空时不会发请求，这里也保持"没有关键字就没有结果"。
 */
export function findTextMatch(
  text: string,
  query: string,
  options: WorkspaceSearchMatchOptions,
): WorkspaceSearchTextMatch | null {
  if (query.length === 0) return null;
  if (options.wholeCell) {
    const equal = options.caseSensitive ? text === query : fold(text) === fold(query);
    return equal ? { start: 0, length: text.length } : null;
  }
  const haystack = options.caseSensitive ? text : fold(text);
  const needle = options.caseSensitive ? query : fold(query);
  const index = haystack.indexOf(needle);
  if (index < 0) return null;
  return { start: index, length: Math.min(needle.length, text.length - index) };
}

/**
 * 截一段围绕命中的片段，并给出片段内高亮范围。
 *
 * - 两端放不下就在对应侧加 `…`，高亮位置把省略号那一个字符算进去；
 * - 命中本身比片段上限还长时只显示命中的前 `max` 个字符；
 * - 按码点切片，不会把 emoji / 代理对切成两半。
 */
export function snippetAround(
  text: string,
  match: WorkspaceSearchTextMatch,
  max: number = WORKSPACE_SEARCH_SNIPPET_MAX,
): WorkspaceSearchSnippet {
  const limit = Math.max(1, Math.floor(max));
  const chars = Array.from(text);
  const total = chars.length;
  const matchStartCp = Array.from(text.slice(0, match.start)).length;
  const matchEndCp = Math.min(
    total,
    matchStartCp +
      Math.max(1, Array.from(text.slice(match.start, match.start + match.length)).length),
  );
  const matchLengthCp = Math.max(0, matchEndCp - matchStartCp);

  const place = (budget: number): { start: number; end: number } => {
    const contextBefore = Math.max(0, Math.floor((budget - matchLengthCp) / 2));
    const start = Math.max(0, matchStartCp - contextBefore);
    const end = Math.min(total, start + budget);
    return { start: end - start < budget ? Math.max(0, end - budget) : start, end };
  };

  // 省略号也算在片段上限里：先按整段放一次，知道两侧要不要省略号，再用腾出来的宽度重放。
  let { start, end } = place(limit);
  for (let pass = 0; pass < 2; pass += 1) {
    const reserved = (start > 0 ? 1 : 0) + (end < total ? 1 : 0);
    ({ start, end } = place(Math.max(1, limit - reserved)));
  }

  const body = chars.slice(start, end).join('');
  const prefix = start > 0 ? '…' : '';
  const suffix = end < total ? '…' : '';
  const beforeInBody = chars.slice(start, matchStartCp).join('').length;
  const highlight = chars.slice(matchStartCp, matchEndCp).join('').length;

  return {
    text: `${prefix}${body}${suffix}`,
    matchStart: prefix.length + beforeInBody,
    matchLength: Math.min(highlight, body.length - beforeInBody),
  };
}
