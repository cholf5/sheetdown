/**
 * `Ctrl/Cmd+P` 快速打开的匹配与排序（纯函数，无 I/O）。
 *
 * 索引在主进程（`main/workspace-index.ts`），这里只回答两件事：这条相对路径匹不匹配，
 * 以及排第几。匹配是**大小写不敏感的子序列**（`itm` 能中 `items`，`bp` 能中 `battle/params`）。
 *
 * 排序三级（与产品口径一致）：
 * 1. **基名命中优先**：查询能按子序列落在最后一段（`nested/beta` 里的 `beta`）排在前面；
 * 2. 同分时**短路径优先**；
 * 3. 再同分按**字母序**（先比小写，再比原文，结果与系统语言无关）。
 *
 * 不引第三方模糊匹配库：用到的只有一次线性扫描，没有正则，也没有回溯。
 */

/** 匹配的输入：相对路径（`/` 分隔）+ 最后一段。与 `WorkspaceIndexEntry` 结构兼容。 */
export interface QuickOpenCandidate {
  readonly path: string;
  readonly relative: string;
  readonly name: string;
}

/** 一条命中：原条目 + 被匹配字符在 `relative` 里的下标（高亮用）。 */
export interface QuickOpenHit<T extends QuickOpenCandidate = QuickOpenCandidate> {
  readonly entry: T;
  readonly positions: readonly number[];
}

export interface QuickOpenRanking<T extends QuickOpenCandidate = QuickOpenCandidate> {
  /** 最多 `limit` 条，已按上面的三级规则排好 */
  readonly hits: readonly QuickOpenHit<T>[];
  /** 命中的总数（不受 `limit` 影响） */
  readonly total: number;
}

/** 面板里最多列这么多条；再多就只报告总数。 */
export const QUICK_OPEN_VISIBLE_LIMIT = 50;

/**
 * 大小写不敏感的子序列扫描。
 *
 * 命中返回每个查询字符在 `text` 里的下标（升序，可以用来标亮），否则 `null`。
 * 空查询返回 `[]`（匹配一切，没有要标亮的字符）。
 */
export function subsequencePositions(query: string, text: string): number[] | null {
  if (query === '') return [];
  const wanted = query.toLowerCase();
  const positions: number[] = [];
  let next = 0;
  for (let index = 0; index < text.length && next < wanted.length; index += 1) {
    if (text.charAt(index).toLowerCase() === wanted.charAt(next)) {
      positions.push(index);
      next += 1;
    }
  }
  return next === wanted.length ? positions : null;
}

/** 三级排序：基名命中 → 短路径 → 字母序。 */
function compareRanked<T extends QuickOpenCandidate>(
  left: { readonly entry: T; readonly nameHit: boolean },
  right: { readonly entry: T; readonly nameHit: boolean },
): number {
  if (left.nameHit !== right.nameHit) return left.nameHit ? -1 : 1;
  const leftLength = left.entry.relative.length;
  const rightLength = right.entry.relative.length;
  if (leftLength !== rightLength) return leftLength - rightLength;
  const leftLower = left.entry.relative.toLowerCase();
  const rightLower = right.entry.relative.toLowerCase();
  if (leftLower < rightLower) return -1;
  if (leftLower > rightLower) return 1;
  if (left.entry.relative < right.entry.relative) return -1;
  if (left.entry.relative > right.entry.relative) return 1;
  return 0;
}

interface Ranked<T extends QuickOpenCandidate> {
  readonly entry: T;
  readonly positions: readonly number[];
  readonly nameHit: boolean;
}

/**
 * 在一批路径里找查询的命中，按三级规则排序后取前 `limit` 条。
 *
 * 复杂度与条目数线性相关（每条路径最多扫描两遍），没有正则、没有回溯：
 * 几 MB 级别的路径集按键输入也不会卡住。
 */
export function rankQuickOpen<T extends QuickOpenCandidate>(
  entries: readonly T[],
  query: string,
  limit: number = QUICK_OPEN_VISIBLE_LIMIT,
): QuickOpenRanking<T> {
  const trimmed = query.trim();
  const ranked: Ranked<T>[] = [];

  for (const entry of entries) {
    if (trimmed === '') {
      ranked.push({ entry, positions: [], nameHit: false });
      continue;
    }
    const inName = subsequencePositions(trimmed, entry.name);
    if (inName !== null) {
      // `name` 是 `relative` 的最后一段：命中的下标加上前缀长度就是整条路径上的位置。
      const offset = entry.relative.length - entry.name.length;
      ranked.push({ entry, positions: inName.map((position) => position + offset), nameHit: true });
      continue;
    }
    const inPath = subsequencePositions(trimmed, entry.relative);
    if (inPath !== null) ranked.push({ entry, positions: inPath, nameHit: false });
  }

  ranked.sort(compareRanked);
  const visible = Math.max(0, limit);
  return {
    total: ranked.length,
    hits: ranked.slice(0, visible).map(({ entry, positions }) => ({ entry, positions })),
  };
}
