/**
 * 列宽 / 行高拖拽：**一次拖拽 → 一笔 `style.set`**，松手才算这笔。
 *
 * 这一层是纯函数，不认识 Univer 的拖拽手柄、也不认识像素怎么来的：
 *
 * - 输入是"拖的是哪一列 / 行、从多少到多少"（像素，0 起算的 index）。拖拽期间引擎**一笔事务
 *   都不产生**（适配器把那两条引擎命令接管掉，见 `univer/adapter.ts`），松手时它把
 *   "起始值 / 最终值"一起交上来，这里才折成一笔。
 * - **列宽下限 12px 是策略下限**（spec 03 §6 的 `style/width-min` 是 error）：拖到 11px 不会写出
 *   `width: 11` 再让 check 报错，而是钳到 12 并把"钳过"如实报给上层——磁盘上永远没有存不进的宽度。
 * - 行高没有下限，但 `<= 0` 是要拒绝的：`height: 0` 不是"很矮"，是写不出来的值。
 * - 拖了又拖回原位（起始 == 最终）**不产生事务**：脏标记与 undo 栈都不该被一次"没改"的拖拽污染。
 * - 单位换算只有一处（`@sheetdown/xlsx` 的 px ↔ Excel），这一层只认像素。
 *
 * 范围：只做单列 / 单行。多列同时拖、双击自适应宽度不在这一轮。
 */
import {
  type Decl,
  MIN_COLUMN_WIDTH_PX,
  selectorForColumns,
  selectorForRows,
  type Transaction,
} from '@sheetdown/model';
import { t } from '../../desktop/src/shared/i18n';

export type ResizeAxis = 'rows' | 'columns';

/** 一次拖拽的语义：拖的是哪一行 / 列，从多少像素到多少像素。 */
export interface ResizeRequest {
  readonly axis: ResizeAxis;
  /** 0 起算的行号 / 列号（引擎给的 anchor） */
  readonly index: number;
  /** 拖拽开始时这一行 / 列的实际尺寸（像素） */
  readonly from: number;
  /** 松手时的目标尺寸（像素，可能是小数、可能低于下限） */
  readonly to: number;
}

export interface ResizeInput {
  readonly sheet: string;
  readonly request: ResizeRequest;
}

export type ResizeOutcome =
  | {
      readonly ok: true;
      readonly changed: false;
      readonly message: string;
    }
  | {
      readonly ok: true;
      readonly changed: true;
      readonly selector: string;
      readonly transaction: Transaction;
      /** 目标值被下限钳过（上层要把这句话说给用户听） */
      readonly clamped: boolean;
      readonly message: string;
    }
  | { readonly ok: false; readonly message: string };

function fail(message: string): ResizeOutcome {
  return { ok: false, message };
}

/** 像素取整：拖拽给的是小数（zoom / 亚像素），存进 `style.css` 的只能是整数。 */
export function toPixels(value: number): number {
  return Math.round(value);
}

export function resizeTransactionForCommand(input: ResizeInput): ResizeOutcome {
  const { axis, index, from, to } = input.request;
  const isColumn = axis === 'columns';
  const dim = t(isColumn ? 'resize.dimColumns' : 'resize.dimRows');
  const unit = t(isColumn ? 'resize.unitColumns' : 'resize.unitRows');

  if (!Number.isInteger(index) || index < 0) {
    return fail(t('resize.errInvalidIndex', { unit, index }));
  }

  const target = toPixels(to);
  let size = target;
  let clamped = false;

  if (isColumn) {
    if (target < MIN_COLUMN_WIDTH_PX) {
      size = MIN_COLUMN_WIDTH_PX;
      clamped = true;
    }
  } else if (target <= 0) {
    // 行高没有下限，但 0（或负数）写不出合法规则：拒绝，宽度/高度保持原样。
    return fail(t('resize.errHeightPositive', { target }));
  }

  let selector: string;
  try {
    selector = isColumn
      ? selectorForColumns({ from: index, count: 1 })
      : selectorForRows({ from: index, count: 1 });
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }

  if (toPixels(from) === size) {
    return {
      ok: true,
      changed: false,
      message: clamped
        ? t('resize.unchangedClamped', { selector, dim, min: MIN_COLUMN_WIDTH_PX })
        : t('resize.unchanged', { selector, dim, size }),
    };
  }

  const decl: Decl = isColumn ? { key: 'width', value: size } : { key: 'height', value: size };
  return {
    ok: true,
    changed: true,
    selector,
    clamped,
    message: clamped
      ? t('resize.clamped', { dim, min: MIN_COLUMN_WIDTH_PX, selector, size })
      : t('resize.done', { selector, dim, size }),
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
