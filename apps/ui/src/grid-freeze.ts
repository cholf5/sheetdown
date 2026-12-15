/**
 * 冻结窗格：渲染层这一半的纯函数——选区 / 引擎命令 → 一笔 `meta.set` 事务。
 *
 * 口径（spec 01 §6）：
 * - `freeze_rows` / `freeze_cols` 是非负整数；缺省（键不存在）= 不冻结。
 * - 取消冻结写 `null`（删键），**绝不写 `0`**：显式的 `freeze_rows = 0` 会把"从来没设过"
 *   变成一个显式值，多出没有意义的 diff。
 * - 冻结窗格只支持"选区上方 + 左侧"：选区左上格是 B3（0 起算 `{row:2,col:1}`）→ 冻 2 行 1 列；
 *   选区在 A1 时没有可冻结的行与列，拒绝。
 * - 冻结 / 取消都是一笔事务里一次改两个值（`null` 表示删键 / 回到缺省）。
 */
import type { Transaction } from '@sheetdown/model';
import { t } from '../../desktop/src/shared/i18n';

export type FreezeCommand = 'freeze' | 'unfreeze';

/** 选区左上格（0 起算）。 */
export interface FreezeSelection {
  readonly row: number;
  readonly col: number;
}

export interface FreezeInput {
  readonly sheet: string;
  readonly selection: FreezeSelection | null;
  readonly command: FreezeCommand;
  /** 当前这张表 meta.toml 里显式写着的冻结值（`null` = 没写） */
  readonly freezeRows: number | null;
  readonly freezeCols: number | null;
}

/** 引擎原生冻结命令折过来的值：`null` = 不冻结 / 删键。 */
export interface FreezeValuesInput {
  readonly sheet: string;
  readonly rows: number | null;
  readonly cols: number | null;
  readonly currentRows: number | null;
  readonly currentCols: number | null;
}

export type FreezeOutcome =
  | {
      readonly ok: true;
      /** 目标与现状已经一致：不产生事务，磁盘一个字节都不动 */
      readonly changed: false;
      readonly message: string;
    }
  | {
      readonly ok: true;
      readonly changed: true;
      readonly transaction: Transaction;
      readonly message: string;
    }
  | { readonly ok: false; readonly message: string };

function fail(message: string): FreezeOutcome {
  return { ok: false, message };
}

function isNonNegativeInteger(value: number): boolean {
  return Number.isInteger(value) && value >= 0;
}

/**
 * 目标值规范化：0（或 `null`）表示这个方向不冻结，写成删键的 `null` 而不是显式 `0`。
 *
 * 要求输入已经是合法值（非负整数或 `null`）；调用方先校验。
 */
function normalizedCount(value: number | null): number | null {
  return value === null || value === 0 ? null : value;
}

function sameFreeze(
  currentRows: number | null,
  currentCols: number | null,
  targetRows: number | null,
  targetCols: number | null,
): boolean {
  return currentRows === targetRows && currentCols === targetCols;
}

function changeOutcome(
  sheet: string,
  currentRows: number | null,
  currentCols: number | null,
  targetRows: number | null,
  targetCols: number | null,
): FreezeOutcome {
  if (sameFreeze(currentRows, currentCols, targetRows, targetCols)) {
    return {
      ok: true,
      changed: false,
      message:
        targetRows === null && targetCols === null
          ? t('freeze.alreadyUnfrozen')
          : t('freeze.already', {
              rows: targetRows ?? 0,
              cols: targetCols ?? 0,
            }),
    };
  }
  const message =
    targetRows === null && targetCols === null
      ? t('freeze.unfreezeDone')
      : t('freeze.done', { rows: targetRows ?? 0, cols: targetCols ?? 0 });
  return {
    ok: true,
    changed: true,
    message,
    transaction: {
      ops: [
        {
          op: 'meta.set',
          sheet,
          freezeRows: targetRows,
          freezeCols: targetCols,
        },
      ],
    },
  };
}

/** 从当前选区算要冻结多少行 / 列：左上格上方的行数与左侧的列数。 */
export function freezeCountsOf(
  selection: FreezeSelection | null,
): { readonly rows: number; readonly cols: number } | null {
  if (selection === null) return null;
  if (!isNonNegativeInteger(selection.row) || !isNonNegativeInteger(selection.col)) return null;
  return { rows: selection.row, cols: selection.col };
}

/** 冻结 / 取消冻结命令 → 一笔 `meta.set`（或明确说明"已经是这样"）。 */
export function freezeTransactionForCommand(input: FreezeInput): FreezeOutcome {
  if (input.command === 'unfreeze') {
    return changeOutcome(input.sheet, input.freezeRows, input.freezeCols, null, null);
  }

  const counts = freezeCountsOf(input.selection);
  if (counts === null) {
    return fail(t('freeze.errNoSelection'));
  }
  if (counts.rows === 0 && counts.cols === 0) {
    return fail(t('freeze.errA1'));
  }
  return changeOutcome(
    input.sheet,
    input.freezeRows,
    input.freezeCols,
    normalizedCount(counts.rows),
    normalizedCount(counts.cols),
  );
}

/**
 * 引擎原生冻结命令（已被 beforeCommandExecuted 接管）折成的值 → 同样走一笔 `meta.set`。
 *
 * 与命令路径共用一套规范化与幂等判断：0 不当成显式值写出，两个方向同时设 / 同时删。
 */
export function freezeTransactionForValues(input: FreezeValuesInput): FreezeOutcome {
  const valid = (value: number | null): boolean => value === null || isNonNegativeInteger(value);
  if (!valid(input.rows) || !valid(input.cols)) {
    return fail(t('freeze.errInvalidSelection'));
  }
  return changeOutcome(
    input.sheet,
    input.currentRows,
    input.currentCols,
    normalizedCount(input.rows),
    normalizedCount(input.cols),
  );
}
