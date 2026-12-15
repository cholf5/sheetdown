/**
 * `style.css` 的规则级 patch：哪些选择器脏、怎么把一条规则的 decl 落到原文上、写前自检。
 *
 * 与 `data-patch.ts` 的分工一模一样：`patch.ts` 只认字符与区间，这里认规则与 decl。
 *
 * 三条纪律（每条都有用例钉住）：
 *
 * 1. **规则区间由解析器给**（`RuleSpan`），不靠"注释被换成等长空格所以偏移不变"这种推断。
 * 2. **只替换被改那条规则的 decl 区间**：选择器文字、大括号、其他规则、以及全部注释逐字节保留。
 * 3. **同选择器的最后一条才算**：手写的同 selector 多条规则里，前面那些原样不动。
 */
import { declToString, parseDecl, parseStyleCss } from '@sheetdown/codec';
import type { Decl, ParsedStyleRule, Splice, StyleKey, StyleRule } from '@sheetdown/model';
import { appendSplices, applySplices, eolHabit, scanLines, spliceProblems } from './patch.js';

/** 规则 decl 里的一个原文片段（`bold`、`size: 12`、以及解析失败时的原始文本）。 */
export interface DeclToken {
  /** 原文（已 trim，不含分隔用的 `;`） */
  readonly text: string;
  /** 解析结果；解析失败为 `null`（原文照旧保留，不替调用方猜） */
  readonly decl: Decl | null;
}

export function declTokens(decl: string): DeclToken[] {
  const tokens: DeclToken[] = [];
  for (const part of decl.split(';')) {
    const text = part.trim();
    if (text === '') continue;
    tokens.push({ text, decl: parseDecl(text).decl });
  }
  return tokens;
}

/** 一个 token 的语义键：值经过 `declToString` 归一（`#fff` → `#FFFFFF`、`00` → `0`）。 */
function tokenKey(token: DeclToken): string {
  return token.decl === null ? `raw:${token.text}` : declToString(token.decl);
}

/**
 * 两段 decl 文本语义相等：逐条比 key 与归一后的值，顺序也算。
 *
 * 语义相等就不算 dirty（改了又改回去 = clean），dirty 由内容比较得出，不由操作历史得出。
 * 空白、尾随 `;`、`size: 012` 与 `size: 12` 都不制造 diff。
 */
export function declsEqual(left: string, right: string): boolean {
  const a = declTokens(left).map(tokenKey);
  const b = declTokens(right).map(tokenKey);
  return a.length === b.length && a.every((key, index) => key === b[index]);
}

/** 某个选择器的最后一条规则（前面同 selector 的原样不动）。 */
export function lastRuleOf(rules: readonly StyleRule[], selector: string): StyleRule | undefined {
  for (let index = rules.length - 1; index >= 0; index -= 1) {
    const rule = rules[index] as StyleRule;
    if (rule.selector === selector) return rule;
  }
  return undefined;
}

/** 某个选择器的最后一条规则的 decl 文本；没有这条规则就是 `''`。 */
export function declOf(rules: readonly StyleRule[], selector: string): string {
  return lastRuleOf(rules, selector)?.decl ?? '';
}

/**
 * 有哪些选择器的"最后一条规则"变了。
 *
 * 只算会写回的那个单位（同 selector 的最后一条）：前面几条永远原样不动，它们变不变都不影响 patch。
 */
export function dirtySelectors(
  current: readonly StyleRule[],
  base: readonly StyleRule[],
): string[] {
  const selectors: string[] = [];
  const seen = new Set<string>();
  for (const rule of [...current, ...base]) {
    if (seen.has(rule.selector)) continue;
    seen.add(rule.selector);
    if (!declsEqual(declOf(current, rule.selector), declOf(base, rule.selector))) {
      selectors.push(rule.selector);
    }
  }
  return selectors;
}

/** 把 `decls` 落到某个选择器上：有完全相同的选择器就就地改，没有就追加一条。 */
export function rulesWithSet(
  rules: readonly StyleRule[],
  selector: string,
  decls: readonly Decl[],
): StyleRule[] {
  const next = rules.map((rule) => ({ selector: rule.selector, decl: rule.decl }));
  let index = -1;
  for (let cursor = next.length - 1; cursor >= 0; cursor -= 1) {
    if ((next[cursor] as StyleRule).selector === selector) {
      index = cursor;
      break;
    }
  }

  if (index === -1) {
    next.push({ selector, decl: decls.map(declToString).join('; ') });
    return next;
  }

  // 就地改：保持原 decl 顺序，改值或追加；取消写成取消值，不删 decl。
  const tokens = declTokens((next[index] as StyleRule).decl);
  const trailing = /;\s*$/.test((next[index] as StyleRule).decl);
  for (const decl of decls) {
    const at = tokens.findIndex((token) => token.decl?.key === decl.key);
    const text = declToString(decl);
    if (at === -1) tokens.push({ text, decl });
    else tokens[at] = { text, decl };
  }
  const body = tokens.map((token) => token.text).join('; ');
  next[index] = { selector, decl: body === '' ? '' : `${body}${trailing ? ';' : ''}` };
  return next;
}

/**
 * 从某个选择器的规则里摘掉若干属性；摘完就空了 → 整条规则删掉，不留 `A1 {  }`。
 *
 * 与 `style.set` 的取消值（`bold: false`）是两件事：取消值是"显式说明这里不要"，
 * 摘掉 decl 是"这条规则不再提这个属性"。前者要保留表达力，后者是清空。
 */
export function rulesWithClear(
  rules: readonly StyleRule[],
  selector: string,
  keys: readonly StyleKey[],
): StyleRule[] {
  const next = rules.map((rule) => ({ selector: rule.selector, decl: rule.decl }));
  let index = -1;
  for (let cursor = next.length - 1; cursor >= 0; cursor -= 1) {
    if ((next[cursor] as StyleRule).selector === selector) {
      index = cursor;
      break;
    }
  }
  if (index === -1) return next;

  const dropped = new Set<string>(keys.map((key) => String(key)));
  const tokens = declTokens((next[index] as StyleRule).decl).filter(
    (token) => token.decl === null || !dropped.has(token.decl.key),
  );
  if (tokens.length === 0) {
    next.splice(index, 1);
    return next;
  }
  next[index] = { selector, decl: tokens.map((token) => token.text).join('; ') };
  return next;
}

export interface StylePatch {
  readonly splices: readonly Splice[];
  readonly text: string;
  /** 非空 = 自检失败（内部不变式被破坏），调用方必须抛错、不得写盘 */
  readonly problems: readonly string[];
}

/** 一条规则里被改写过的 key：从 baseline 到目标，值变了 / 新增 / 删掉。 */
function changedKeys(baselineDecl: string, targetDecl: string): Set<string> {
  const before = new Map(
    declTokens(baselineDecl).flatMap((token) =>
      token.decl === null ? [] : [[token.decl.key, tokenKey(token)] as const],
    ),
  );
  const after = new Map(
    declTokens(targetDecl).flatMap((token) =>
      token.decl === null ? [] : [[token.decl.key, tokenKey(token)] as const],
    ),
  );
  const keys = new Set<string>();
  for (const [key, value] of after) {
    if (before.get(key) !== value) keys.add(key);
  }
  for (const key of before.keys()) {
    if (!after.has(key)) keys.add(key);
  }
  return keys;
}

/**
 * 把目标 decl 与**磁盘上现在的** decl 合成一条：只覆盖我们改过的 key。
 *
 * 为什么要合成而不是直接写目标 decl：磁盘可能在打开之后被别人改过（改的是同一条规则里的
 * 另一个属性）。直接写会把对方那一项吞掉，而我们并没有要改它。
 */
function mergeDecl(baseDecl: string, baselineDecl: string, targetDecl: string): string {
  const keys = changedKeys(baselineDecl, targetDecl);
  if (keys.size === 0) return baseDecl;

  const targets = new Map(
    declTokens(targetDecl).flatMap((token) =>
      token.decl === null ? [] : [[token.decl.key, token.text] as const],
    ),
  );

  const out: string[] = [];
  const written = new Set<string>();
  for (const token of declTokens(baseDecl)) {
    if (token.decl === null) {
      out.push(token.text);
      continue;
    }
    if (!keys.has(token.decl.key)) {
      out.push(token.text);
      written.add(token.decl.key);
      continue;
    }
    const replacement = targets.get(token.decl.key);
    if (replacement !== undefined) {
      out.push(replacement);
      written.add(token.decl.key);
    }
    // 目标里没有这个 key：说明我们把它删了，于是这里也不写。
  }
  for (const [key, text] of targets) {
    if (keys.has(key) && !written.has(key)) out.push(text);
  }
  return out.join('; ');
}

/** 一条规则 decl 区间的"核心"（去掉首尾空白）：只替换这一段，大括号外的空白不动。 */
function coreRange(source: string, span: ParsedStyleRule['span']): { start: number; end: number } {
  const body = source.slice(span.bodyStart, span.bodyEnd);
  const leading = body.length - body.trimStart().length;
  const trailing = body.length - body.trimEnd().length;
  if (leading + trailing >= body.length) return { start: span.bodyStart, end: span.bodyEnd };
  return { start: span.bodyStart + leading, end: span.bodyEnd - trailing };
}

/** 删一条规则的区间：整条规则的每一行都只属于它时，连行终符一起删，不留空行。 */
function deleteRuleSplice(source: string, span: ParsedStyleRule['span']): Splice {
  const lineStart = source.lastIndexOf('\n', span.start - 1) + 1;
  const newline = source.indexOf('\n', span.end);
  const lineEnd = newline === -1 ? source.length : newline + 1;
  const beforeIsBlank = /^[ \t\r]*$/.test(source.slice(lineStart, span.start));
  const afterIsBlank = /^[ \t\r]*$/.test(
    source.slice(span.end, newline === -1 ? source.length : newline),
  );
  if (beforeIsBlank && afterIsBlank) return { start: lineStart, end: lineEnd, text: '' };
  return { start: span.start, end: span.end, text: '' };
}

/**
 * 从 baseline 规则到目标规则里"只是选择器变了"的映射（行插入 / 删除之后的坐标平移）。
 *
 * 只在数据行结构真的变了时由 Document 调用；按顺序两两配对：选择器相同、或 decl 语义相同
 * （说明是同一条规则换了坐标）。配不上的当作删除 / 新增，走普通 style patch 路径。
 */
export function selectorRenames(
  baselineRules: readonly StyleRule[],
  targetRules: readonly StyleRule[],
): Map<string, string> {
  const renames = new Map<string, string>();
  const targetSelectors = new Set(targetRules.map((rule) => rule.selector));
  const baselineSelectors = new Set(baselineRules.map((rule) => rule.selector));
  let baseIndex = 0;
  let targetIndex = 0;
  while (baseIndex < baselineRules.length && targetIndex < targetRules.length) {
    const baseRule = baselineRules[baseIndex] as StyleRule;
    const targetRule = targetRules[targetIndex] as StyleRule;
    if (baseRule.selector === targetRule.selector) {
      baseIndex += 1;
      targetIndex += 1;
      continue;
    }
    if (declsEqual(baseRule.decl, targetRule.decl)) {
      if (!renames.has(baseRule.selector)) renames.set(baseRule.selector, targetRule.selector);
      baseIndex += 1;
      targetIndex += 1;
      continue;
    }
    if (!targetSelectors.has(baseRule.selector)) {
      baseIndex += 1;
      continue;
    }
    if (!baselineSelectors.has(targetRule.selector)) {
      targetIndex += 1;
      continue;
    }
    baseIndex += 1;
    targetIndex += 1;
  }
  for (const [from, to] of [...renames]) {
    if (from === to) renames.delete(from);
  }
  return renames;
}

/**
 * 在 `base`（保存时重读的磁盘文本）上构造 `style.css` 的 patch。
 *
 * - 脏选择器在 base 里有规则 → 替换该规则 decl 的核心区间；
 * - 脏选择器在 base 里没有（但快照里有）→ 文末追加一条，沿用原文件的行终符；
 * - 目标里已经没有这条规则（被 `style.clear` 清空）→ 删掉整条规则；
 * - 其他规则一个字节不动——包括它们中间与后面的注释。
 */
export function planStylePatch(
  base: string,
  baseRules: readonly ParsedStyleRule[],
  targetRules: readonly StyleRule[],
  baselineRules: readonly StyleRule[],
  dirty: readonly string[],
  renames: ReadonlyMap<string, string> = new Map(),
): StylePatch {
  const lines = scanLines(base);
  const splices: Splice[] = [];
  const appended: string[] = [];

  interface EffectiveRule {
    readonly selector: string;
    readonly originalSelector: string;
    readonly decl: string;
    readonly span: ParsedStyleRule['span'];
  }
  const effective: EffectiveRule[] = baseRules.map((rule) => {
    const mapped = renames.get(rule.selector);
    if (mapped !== undefined && mapped !== rule.selector) {
      // 选择器原文只替换选择器那一段：decl、大括号、注释与排版一个字节不动。
      splices.push({
        start: rule.span.start,
        end: rule.span.start + rule.selector.length,
        text: mapped,
      });
      return {
        selector: mapped,
        originalSelector: rule.selector,
        decl: rule.decl,
        span: rule.span,
      };
    }
    return {
      selector: rule.selector,
      originalSelector: rule.selector,
      decl: rule.decl,
      span: rule.span,
    };
  });

  const lastEffectiveOf = (selector: string): EffectiveRule | undefined => {
    for (let index = effective.length - 1; index >= 0; index -= 1) {
      if ((effective[index] as EffectiveRule).selector === selector) return effective[index];
    }
    return undefined;
  };

  /**
   * 新的目标规则插在**它在目标顺序里的前一条"磁盘上已有"的规则之后**。
   *
   * 这不是"好看"，是层叠语义：排序会把握不住位置的跨行规则拆成多条，如果把这些新规则
   * 一律追加到文末，它们就会凭空获得最高优先级，把后面原本覆盖同一批格子的规则（例如
   * `B3 { bold: false }`）反过来盖掉。按目标顺序找最近的前驱，拆出来的规则就留在原位置。
   *
   * `null` = 前面没有已有规则 → 插到文件开头。
   */
  const insertionAnchor = new Map<string, number | null>();
  {
    let previous: number | null = null;
    for (const rule of targetRules) {
      const found = lastEffectiveOf(rule.selector);
      if (found !== undefined) {
        previous = effective.indexOf(found);
        continue;
      }
      if (!insertionAnchor.has(rule.selector)) insertionAnchor.set(rule.selector, previous);
    }
  }
  /** 目标顺序里"新规则"挂在哪个 anchor 后面（anchor 下标；`null` = 文件开头）。 */
  const insertsByAnchor = new Map<number | null, string[]>();

  for (const selector of dirty) {
    const target = lastRuleOf(targetRules, selector);
    const inBase = lastEffectiveOf(selector);

    if (target === undefined) {
      // 目标里没有这条选择器：删掉磁盘上所有该选择器的规则（重复规则一起清掉，不留空规则）。
      // 已被 rename 改走的选择器不在 effective 里（selector 已变成新名字），不会被误删。
      for (const rule of effective) {
        if (rule.selector !== selector || rule.originalSelector !== selector) continue;
        splices.push(deleteRuleSplice(base, rule.span));
      }
      continue;
    }

    if (inBase === undefined) {
      if (insertionAnchor.has(selector)) {
        const anchor = insertionAnchor.get(selector) ?? null;
        const list = insertsByAnchor.get(anchor) ?? [];
        list.push(selector);
        insertsByAnchor.set(anchor, list);
        continue;
      }
      appended.push(`${selector} { ${target.decl} }`);
      continue;
    }

    const baselineDecl = declOf(baselineRules, inBase.originalSelector);
    const merged = mergeDecl(inBase.decl, baselineDecl, target.decl);
    if (merged === '') {
      splices.push(deleteRuleSplice(base, inBase.span));
      continue;
    }
    const trailing = /;\s*$/.test(inBase.decl);
    const range = coreRange(base, inBase.span);
    const text = trailing ? `${merged};` : merged;
    if (base.slice(range.start, range.end) === text) continue;
    splices.push({ start: range.start, end: range.end, text });
  }

  if (insertsByAnchor.size > 0) {
    const habit = eolHabit(lines);
    const textOf = (selector: string): string => {
      const rule = lastRuleOf(targetRules, selector);
      return `${selector} { ${rule?.decl ?? ''} }`;
    };
    for (const [anchor, selectors] of insertsByAnchor) {
      const body = selectors.map(textOf).join(habit);
      if (anchor === null) {
        const start = base.startsWith('\uFEFF') ? 1 : 0;
        const separator = base.length > start ? habit : '';
        splices.push({ start, end: start, text: `${body}${separator}` });
        continue;
      }
      const rule = effective[anchor] as EffectiveRule;
      splices.push({ start: rule.span.end, end: rule.span.end, text: `${habit}${body}` });
    }
  }

  if (appended.length > 0) splices.push(...appendSplices(base, lines, appended));

  // 同一文件里的多条 splice 在**一份计划里**排序校验：不重叠、追加在最后。
  const problems = spliceProblems(base, splices);
  const text = problems.length === 0 ? applySplices(base, splices) : base;
  if (problems.length === 0) {
    problems.push(...verifyStylePatch(text, baseRules, targetRules, baselineRules, dirty, renames));
  }
  return { splices, text, problems };
}

/**
 * 自检：写出的文本读回来，我们改的选择器必须是目标的语义，没碰的选择器必须一个都没变。
 *
 * 不把"base 里本来就有 error"当自检失败（那是保存前 `sd check` 闸门的事）；
 * 这里只回答"patch 是不是按计划落到了规则上"。
 */
export function verifyStylePatch(
  nextText: string,
  baseRules: readonly ParsedStyleRule[],
  targetRules: readonly StyleRule[],
  baselineRules: readonly StyleRule[],
  dirty: readonly string[],
  renames: ReadonlyMap<string, string> = new Map(),
): string[] {
  const problems: string[] = [];
  const dirtySet = new Set(dirty);
  const written = parseStyleRules(nextText);

  for (const selector of dirty) {
    const target = lastRuleOf(targetRules, selector);
    const rule = lastRuleOf(written, selector);
    if (target === undefined) {
      if (rule !== undefined) problems.push(`选择器 ${selector} 本该被删掉，读回来还在。`);
      continue;
    }
    if (rule === undefined) {
      problems.push(`选择器 ${selector} 读回来不见了。`);
      continue;
    }
    const keys = changedKeys(declOf(baselineRules, selector), target.decl);
    const got = new Map<string, string>(
      declTokens(rule.decl).flatMap((token) =>
        token.decl === null ? [] : [[token.decl.key, tokenKey(token)] as [string, string]],
      ),
    );
    const want = new Map<string, string>(
      declTokens(target.decl).flatMap((token) =>
        token.decl === null ? [] : [[token.decl.key, tokenKey(token)] as [string, string]],
      ),
    );
    for (const key of keys) {
      if (got.get(key) !== want.get(key)) {
        problems.push(`选择器 ${selector} 的 ${key} 读回来不是期望值。`);
      }
    }
  }

  for (const rule of baseRules) {
    if (dirtySet.has(rule.selector)) continue;
    const renamed = renames.get(rule.selector);
    if (renamed !== undefined && renamed !== rule.selector) continue;
    if (!declsEqual(declOf(written, rule.selector), rule.decl)) {
      problems.push(`未触碰的规则 ${rule.selector} 读回来变了。`);
    }
  }

  if (problems.length > 3) return problems.slice(0, 3);
  return problems;
}

/** 只要规则：自检用与保存路径同一个解析器，避免"自检看到的"和"打开时看到的"不是一套。 */
function parseStyleRules(text: string): readonly ParsedStyleRule[] {
  return parseStyleCss(text).rules;
}

/**
 * 合并两份规则表：起点是 `written`（磁盘现状），`overrides` 里的选择器取 `current` 的那条。
 *
 * 两处用到同一口径：保存后接快照（`Document` 的 `adopt`）、`reconcile` 的合并。
 * 没被覆盖的选择器一律取 `written`——"我们没碰"的就是"以磁盘为准"。
 *
 * **遍历的是 `overrides` 而不是 `current`**：我们可能把某条规则整个删掉（`style.clear` 摘空），
 * 那在 `current` 里根本没有对应规则可遍历；只遍历 `current` 会让"我们删掉的规则"在合并结果里复活。
 */
export function mergeRules(
  written: readonly StyleRule[],
  current: readonly StyleRule[],
  overrides: ReadonlySet<string>,
): StyleRule[] {
  const next = written.map((rule) => ({ selector: rule.selector, decl: rule.decl }));
  for (const selector of overrides) {
    const want = lastRuleOf(current, selector);
    if (want === undefined) {
      // 目标里没有这条规则了：从合并结果里摘掉（手写文件里同 selector 的多条一起摘）。
      for (let index = next.length - 1; index >= 0; index -= 1) {
        if ((next[index] as StyleRule).selector === selector) next.splice(index, 1);
      }
      continue;
    }
    if (declsEqual(declOf(written, selector), want.decl)) continue;
    let index = -1;
    for (let cursor = next.length - 1; cursor >= 0; cursor -= 1) {
      if ((next[cursor] as StyleRule).selector === selector) {
        index = cursor;
        break;
      }
    }
    if (index === -1) next.push({ selector, decl: want.decl });
    else next[index] = { selector, decl: want.decl };
  }
  return next;
}
