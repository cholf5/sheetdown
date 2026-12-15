/**
 * 冲突面板的**投影**：`ExternalChange[]` → 面板能直接画的条目 + 选边状态机。
 *
 * 纯函数，不碰 React、不碰 IPC、不读盘。三条纪律（每条都有用例钉住）：
 *
 * 1. **先判"有没有这一行"，再谈"这一行有什么"**。三元里的 `undefined` = 这一边没有这一行
 *    （文件里没有那个字节），"空行" = 有一个行终符、内容是空的。两者在 `ConflictSideText` 里
 *    是两个字段：`present: false` vs `present: true, empty: true`。**任何 `?? []` 都会把
 *    "对方删了这行"说成"清空这行"**，所以这一层一次都没有 `?? []`。
 * 2. **没有默认边**。`choices` 里没给键就是没选，`completeOf` 才是"可以提交"的唯一判据；
 *    快捷项（全部取我的 / 对方的）只是把每个键显式写上，不是"其余按默认算"。
 * 3. **目录级整份取一边**：`whole: true` 的条目子单元不逐条裁决（`reconcile()` 也是这么做的）。
 */
import {
  type Cell,
  type ConflictCode,
  cellValue,
  colName,
  type ExternalChange,
  isEmptyCell,
  type MergeSide,
  type MetaValue,
  type SheetSnapshot,
} from '@sheetdown/model';
import { t } from '../../desktop/src/shared/i18n';

/** 一条冲突在面板里的一个"边"（base / ours / theirs 各一份）。 */
export interface ConflictSideText {
  /** 这一边**有没有**这个东西（行 / 规则 / 公式条目 / meta 键 / 整张表）。`false` ≠ 清空 */
  readonly present: boolean;
  /** 存在但内容全空（行还在、规则还在、键还在）——与 `present: false` 是两件事 */
  readonly empty: boolean;
  /** 一行摘要，面板直接显示 */
  readonly summary: string;
  /** 展开对比用的逐单元格 / 逐 decl 明细 */
  readonly detail: readonly string[];
}

export interface ConflictItem {
  /** `unitKey()`：提交选边时就是键（`row:items:2` / `dir:items` …） */
  readonly key: string;
  readonly kind: ExternalChange['kind'];
  readonly code: ConflictCode;
  /** 位置：`items/data.tsv 第 5 行` / `items/style.css 第 2 条规则（B2）` / `items（整张表）` */
  readonly where: string;
  /** 一句话说清这是什么冲突（给人看，不参与判定） */
  readonly headline: string;
  /** 目录级冲突：整份取一边，不逐单元裁决 */
  readonly whole: boolean;
  readonly base: ConflictSideText;
  readonly ours: ConflictSideText;
  readonly theirs: ConflictSideText;
}

export interface ConflictPanel {
  readonly items: readonly ConflictItem[];
  /** 能不能按单元调和。根结构坏了（盘上那份读不全）就不能 */
  readonly mergeable: boolean;
  /** 不能调和的原因，给界面直接显示 */
  readonly blockedReason: string | null;
}

/** 主进程交上来的一个冲突单元：`unitKey` 与三元分开端着（键只有一处产生：`unitKey()`）。 */
export interface ConflictUnit {
  readonly key: string;
  readonly change: ExternalChange;
}

/** `unitKey` 的键 → 选边。**缺键 = 没选**，没有默认值。 */
export type ConflictChoices = Readonly<Record<string, MergeSide>>;

/* ------------------------------------------------------------------ 三个边的投影 */

function cellText(cell: Cell): string {
  const text = cellValue(cell);
  return text === '' ? t('common.emptyCell') : text;
}

/**
 * 一行：`undefined` 与"空行"必须长得不一样。
 *
 * `rowOf()` 已经把行末空单元格裁掉了，所以"存在但全空"的行在这里是 `[]`（`present: true`），
 * 而"没有这一行"是 `undefined`（`present: false`）。
 */
function rowSide(cells: readonly Cell[] | undefined, side: SideName): ConflictSideText {
  if (cells === undefined) {
    return { present: false, empty: false, summary: absentText(side), detail: [] };
  }
  const empty = cells.every((cell) => isEmptyCell(cell));
  if (empty) {
    return {
      present: true,
      empty: true,
      summary: t('conflict.rowEmptySummary'),
      detail: [t('conflict.rowEmptyDetail')],
    };
  }
  return {
    present: true,
    empty: false,
    summary: cells.map(cellText).join(' | '),
    detail: cells.map((cell, index) => `${colName(index + 1)}: ${cellText(cell)}`),
  };
}

type SideName = 'base' | 'ours' | 'theirs';

function absentText(side: SideName): string {
  if (side === 'ours') return t('conflict.absentOurs');
  if (side === 'theirs') return t('conflict.absentTheirs');
  return t('conflict.absentBase');
}

/** 一条规则：`''` = 文件里没有这条规则（`declAt()` 的口径），不是"规则是空的"。 */
function styleSide(decl: string): ConflictSideText {
  if (decl === '') {
    return { present: false, empty: false, summary: t('conflict.styleAbsent'), detail: [] };
  }
  const parts = decl
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part !== '');
  return {
    present: true,
    empty: parts.length === 0,
    summary: decl,
    detail: parts.map((part) => `{ ${part} }`),
  };
}

/** 一个公式条目：`null` = 没有这个坐标的条目（不是"公式是空的"）。 */
function formulaSide(source: string | null): ConflictSideText {
  if (source === null) {
    return { present: false, empty: false, summary: t('conflict.formulaAbsent'), detail: [] };
  }
  return { present: true, empty: false, summary: source, detail: [source] };
}

/** 一个 meta 键：`undefined` = TOML 里没有这个键（TOML 没有 null 值，两者不会混）。 */
function metaSide(value: MetaValue | undefined): ConflictSideText {
  if (value === undefined) {
    return { present: false, empty: false, summary: t('conflict.metaAbsent'), detail: [] };
  }
  const text = metaTextOf(value);
  return { present: true, empty: text === '', summary: text, detail: [text] };
}

function metaTextOf(value: MetaValue): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value instanceof Date) return value.toISOString();
  return JSON.stringify(value);
}

/** 整张表：存在与否就是全部信息（身份就是目录名）。 */
function dirSide(present: boolean, side: SideName): ConflictSideText {
  if (present) {
    return { present: true, empty: false, summary: t('conflict.dirExists'), detail: [] };
  }
  const text =
    side === 'ours'
      ? t('conflict.dirAbsentOurs')
      : side === 'theirs'
        ? t('conflict.dirAbsentTheirs')
        : t('conflict.dirAbsentBase');
  return { present: false, empty: false, summary: text, detail: [] };
}

/* ------------------------------------------------------------------ 位置与原因 */

function ruleIndexOf(sheet: SheetSnapshot | undefined, selector: string): number | null {
  if (sheet === undefined) return null;
  let found: number | null = null;
  sheet.rules.forEach((rule, index) => {
    if (rule.selector === selector) found = index + 1;
  });
  return found;
}

function whereOf(change: ExternalChange, sheets: ReadonlyMap<string, SheetSnapshot>): string {
  switch (change.kind) {
    case 'dir':
      return change.unit.dir === '.'
        ? t('conflict.whereRoot')
        : t('conflict.whereDir', { dir: change.unit.dir });
    case 'row':
      return t('conflict.whereRow', {
        sheet: change.unit.sheet,
        line: change.unit.row + 1,
      });
    case 'style': {
      const index = ruleIndexOf(sheets.get(change.unit.sheet), change.unit.selector);
      const tail =
        index === null
          ? t('conflict.whereStyleSelector', { selector: change.unit.selector })
          : t('conflict.whereStyleRule', { index, selector: change.unit.selector });
      return `${change.unit.sheet}/style.css ${tail}`;
    }
    case 'formula':
      return `${change.unit.sheet}/formula.tsv ${change.unit.coord}`;
    case 'meta':
      return `${change.unit.sheet}/meta.toml ${change.unit.key}`;
  }
}

function headlineOf(change: ExternalChange): string {
  if (change.kind === 'dir') {
    switch (change.code) {
      case 'save/dir-missing':
        return t('conflict.headlineDirMissing');
      case 'save/dir-taken':
        return t('conflict.headlineDirTaken');
      case 'save/external-deleted':
        return t('conflict.headlineDirExternalDeleted');
      case 'save/external-edited':
        return t('conflict.headlineDirExternalEdited');
      default:
        return t('conflict.headlineDirBoth');
    }
  }
  if (change.kind === 'row') {
    if (change.ours === undefined && change.theirs !== undefined) {
      return t('conflict.headlineRowLocalDeleted');
    }
    if (change.ours !== undefined && change.theirs === undefined) {
      return t('conflict.headlineRowRemoteDeleted');
    }
    return t('conflict.headlineRowBoth');
  }
  if (change.kind === 'style') return t('conflict.headlineStyle');
  if (change.kind === 'formula') return t('conflict.headlineFormula');
  return t('conflict.headlineMeta');
}

/* ------------------------------------------------------------------ 面板本身 */

/** 一个单元 → 面板里的一行。`kind` 是判别式，所以三个边怎么投影由它决定。 */
function conflictItemOf(
  key: string,
  change: ExternalChange,
  sheets: ReadonlyMap<string, SheetSnapshot>,
): ConflictItem {
  const base = {
    key,
    kind: change.kind,
    code: change.code ?? 'save/conflict',
    where: whereOf(change, sheets),
    headline: headlineOf(change),
    whole: change.kind === 'dir',
  } as const;
  switch (change.kind) {
    case 'dir':
      return {
        ...base,
        base: dirSide(change.base, 'base'),
        ours: dirSide(change.ours, 'ours'),
        theirs: dirSide(change.theirs, 'theirs'),
      };
    case 'row':
      return {
        ...base,
        base: rowSide(change.base, 'base'),
        ours: rowSide(change.ours, 'ours'),
        theirs: rowSide(change.theirs, 'theirs'),
      };
    case 'style':
      return {
        ...base,
        base: styleSide(change.base),
        ours: styleSide(change.ours),
        theirs: styleSide(change.theirs),
      };
    case 'formula':
      return {
        ...base,
        base: formulaSide(change.base),
        ours: formulaSide(change.ours),
        theirs: formulaSide(change.theirs),
      };
    case 'meta':
      return {
        ...base,
        base: metaSide(change.base),
        ours: metaSide(change.ours),
        theirs: metaSide(change.theirs),
      };
  }
}

/**
 * `units` 是主进程给的（键来自 `unitKey()`），`sheets` 是当前快照（只用来把选择器翻成
 * "第几条规则"，不参与任何判定）。
 */
export function conflictPanelOf(input: {
  readonly units: readonly ConflictUnit[];
  readonly sheets: readonly SheetSnapshot[];
}): ConflictPanel {
  const sheets = new Map(input.sheets.map((sheet) => [sheet.dir, sheet]));
  const items: ConflictItem[] = input.units.map(({ key, change }) =>
    conflictItemOf(key, change, sheets),
  );

  // 根结构坏了（`dir: '.'`）：盘上那份读不全，`resolveMerge()` 会抛。面板照列，但不给提交。
  const rootBroken = items.some((item) => item.key === 'dir:.');
  return {
    items,
    mergeable: !rootBroken,
    blockedReason: rootBroken ? t('conflict.blockedRootBroken') : null,
  };
}

/* ------------------------------------------------------------------ 选边 */

/** 点一个边；再点同一个边 = 取消（回到"没选"，不做默认）。 */
export function chooseSide(
  choices: ConflictChoices,
  key: string,
  side: MergeSide,
): Record<string, MergeSide> {
  const next: Record<string, MergeSide> = { ...choices };
  if (next[key] === side) delete next[key];
  else next[key] = side;
  return next;
}

/** 快捷项：把每一项**显式**写成一个边（不是"其余按默认算"）。 */
export function allSidesOf(panel: ConflictPanel, side: MergeSide): Record<string, MergeSide> {
  const next: Record<string, MergeSide> = {};
  for (const item of panel.items) next[item.key] = side;
  return next;
}

export function chosenOf(panel: ConflictPanel, choices: ConflictChoices): number {
  return panel.items.filter((item) => choices[item.key] !== undefined).length;
}

/** 未选完不允许提交：**唯一**的判据。 */
export function completeOf(panel: ConflictPanel, choices: ConflictChoices): boolean {
  return panel.items.every((item) => choices[item.key] !== undefined);
}

/**
 * 交给 `resolveMerge()` 的选择表。
 *
 * 只带面板里的键：多带一个键不代表多选了一边，少带一个就是漏选（`reconcile` 会抛）。
 * 所以调用方必须先用 `completeOf()` 挡住不完整的提交。
 */
export function mergeChoicesOf(
  panel: ConflictPanel,
  choices: ConflictChoices,
): Record<string, MergeSide> {
  const out: Record<string, MergeSide> = {};
  for (const item of panel.items) {
    const side = choices[item.key];
    if (side !== undefined) out[item.key] = side;
  }
  return out;
}
