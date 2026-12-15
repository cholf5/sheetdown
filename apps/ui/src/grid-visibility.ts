/**
 * 隐藏 / 取消隐藏行列：**一次命令 → 一个 Transaction**，写路径与样式编辑是同一条。
 *
 * 三条口径（spec 03 §3、§6）：
 * - `hidden` 只能出现在**行 / 列选择器**上（`B:B` / `2:4`）。矩形选择器上的 `hidden` 是
 *   `style/attr-not-allowed`，所以这一层**从不**产出 rect 选择器：选区不是整行 / 整列就拒绝。
 * - 取消隐藏写的是取消值 `hidden: false`，不是把规则删掉——与 `bold: false` 同一条口径
 *   （spec 03 §5：删了 decl，下层规则又会把它加回来）。
 * - 幂等由"目标状态已经成立就不产生事务"保证：连按两次"隐藏列"只有第一笔有 diff，
 *   磁盘上不会出现 `hidden` 之后再被写一遍的痕迹，更不会出现 `hidden: false; hidden`。
 *
 * 坐标口径：整列 `B:B` 只是"这一列的可见性"，**不改单元格坐标**。隐藏不产生值事务、
 * 不重建工作簿，`B2` 仍然是 `B2`（e2e 钉住）。
 */
import { type Decl, selectorForColumns, selectorForRows, type Transaction } from '@sheetdown/model';
import { type MessageKey, t } from '../../desktop/src/shared/i18n';
import type { StyleSelection } from './grid-style';

export type VisibilityCommand = 'hide-rows' | 'hide-columns' | 'show-rows' | 'show-columns';

export type VisibilityAxis = 'rows' | 'columns';

interface CommandSpec {
  readonly axis: VisibilityAxis;
  /** 目标状态：`true` = 隐藏，`false` = 取消隐藏（写取消值 `hidden: false`） */
  readonly hidden: boolean;
}

const SPECS: Readonly<Record<VisibilityCommand, CommandSpec>> = {
  'hide-rows': { axis: 'rows', hidden: true },
  'hide-columns': { axis: 'columns', hidden: true },
  'show-rows': { axis: 'rows', hidden: false },
  'show-columns': { axis: 'columns', hidden: false },
};

const VERB_KEYS: Readonly<Record<VisibilityCommand, MessageKey>> = {
  'hide-rows': 'cmd.hideRows',
  'hide-columns': 'cmd.hideColumns',
  'show-rows': 'cmd.showRows',
  'show-columns': 'cmd.showColumns',
};

export interface VisibilityInput {
  readonly sheet: string;
  /** 适配器从 Univer 读到的当前选区（0 起算） */
  readonly selection: StyleSelection | null;
  readonly command: VisibilityCommand;
  /** 当前这张表每行是否已隐藏（0 起算；`Grid.hiddenRows` 原样传进来） */
  readonly hiddenRows: readonly boolean[];
  /** 当前这张表每列是否已隐藏（0 起算；`Grid.hiddenColumns` 原样传进来） */
  readonly hiddenColumns: readonly boolean[];
}

export type VisibilityOutcome =
  | {
      readonly ok: true;
      /** 目标状态已经成立：不产生事务，磁盘一个字节都不动 */
      readonly changed: false;
      readonly message: string;
    }
  | {
      readonly ok: true;
      readonly changed: true;
      readonly selector: string;
      readonly transaction: Transaction;
      readonly message: string;
    }
  | { readonly ok: false; readonly message: string };

function fail(message: string): VisibilityOutcome {
  return { ok: false, message };
}

/** 选区在某个轴上的 0 起算区间。 */
function spanOf(selection: StyleSelection, axis: VisibilityAxis): { from: number; count: number } {
  return axis === 'rows'
    ? { from: selection.row, count: selection.rows }
    : { from: selection.col, count: selection.cols };
}

function selectorOf(axis: VisibilityAxis, from: number, count: number): string {
  return axis === 'rows' ? selectorForRows({ from, count }) : selectorForColumns({ from, count });
}

export function visibilityTransactionForCommand(input: VisibilityInput): VisibilityOutcome {
  const spec = SPECS[input.command];
  const { selection } = input;
  const verb = t(VERB_KEYS[input.command]);

  if (selection === null) return fail(t('style.errNoSelection'));
  // 整行 / 整列以外的选区一律拒绝，不降级成矩形：那是 spec 03 §6 第 3 条的 error。
  if (selection.kind !== spec.axis) {
    return fail(
      t('visibility.errWrongSelection', {
        verb,
        axis: t(spec.axis === 'rows' ? 'axis.row' : 'axis.column'),
        header: t(spec.axis === 'rows' ? 'axis.rowHeader' : 'axis.columnHeader'),
      }),
    );
  }

  const span = spanOf(selection, spec.axis);
  if (span.count < 1) return fail(t('style.errEmptySelection'));

  // 表外的行列不写规则：那只会换来一条 `style/selector-out-of-range` 警告。
  const extent = spec.axis === 'rows' ? input.hiddenRows.length : input.hiddenColumns.length;
  if (span.from < 0 || span.from + span.count > extent) {
    return fail(
      t(spec.axis === 'rows' ? 'visibility.errOutOfRangeRows' : 'visibility.errOutOfRangeColumns'),
    );
  }

  const flags = spec.axis === 'rows' ? input.hiddenRows : input.hiddenColumns;
  let already = true;
  for (let index = span.from; index < span.from + span.count; index += 1) {
    if ((flags[index] === true) !== spec.hidden) {
      already = false;
      break;
    }
  }

  let selector: string;
  try {
    selector = selectorOf(spec.axis, span.from, span.count);
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }

  const label = t('visibility.label', {
    axis: t(spec.axis === 'rows' ? 'axis.rows' : 'axis.columns'),
    selector,
  });
  if (already) {
    return {
      ok: true,
      changed: false,
      message: t('visibility.already', {
        label,
        state: t(spec.hidden ? 'visibility.stateHidden' : 'visibility.stateVisible'),
      }),
    };
  }

  const decl: Decl = { key: 'hidden', value: spec.hidden };
  return {
    ok: true,
    changed: true,
    selector,
    message: t('visibility.done', { verb, selector }),
    transaction: {
      ops: [
        {
          op: 'style.set',
          sheet: input.sheet,
          selector,
          decls: [decl],
        },
      ],
    },
  };
}

/** 一条隐藏区间（`from` / `count` 0 起算），用于界面上的"已隐藏"提示条。 */
export interface HiddenSpan {
  readonly axis: VisibilityAxis;
  readonly from: number;
  readonly count: number;
}

/**
 * 一列布尔标记 → 连续的隐藏区间。
 *
 * 只做"合并相邻"，不做"跳过表外"这类聪明事：标记数组本身就是表的范围。
 */
export function hiddenSpans(flags: readonly boolean[], axis: VisibilityAxis): HiddenSpan[] {
  const spans: HiddenSpan[] = [];
  let start = -1;
  for (let index = 0; index <= flags.length; index += 1) {
    const hidden = index < flags.length && flags[index] === true;
    if (hidden && start === -1) start = index;
    if (!hidden && start !== -1) {
      spans.push({ axis, from: start, count: index - start });
      start = -1;
    }
  }
  return spans;
}
