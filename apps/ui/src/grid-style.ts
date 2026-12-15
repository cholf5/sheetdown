/**
 * 样式编辑：**一次样式命令 → 一个 Transaction**。
 *
 * 这一层是纯函数，不碰 Univer、不碰 DOM：
 * - 选区只接受单元格 / 矩形（按 spec 03，`selectorForCells` 只产出 rect 选择器）；
 *   整行 / 整列选区这一轮直接拒绝并给一句人话，不默默降级成矩形。
 * - 再点一次 = 写取消值（`bold: false` / `size: auto` / `color: none` / `align: auto`），
 *   不是 `style.clear` 删 decl——取消值要保留“这里不要”的表达力（spec 03 §5）。
 * - 字号按 spec 03 的 6–72 整数校验；颜色规范成大写 `#RRGGBB`。
 */
import {
  type AlignValue,
  type Decl,
  MAX_FONT_SIZE_PT,
  MIN_FONT_SIZE_PT,
  type ResolvedCellStyle,
  selectorForCells,
  type Transaction,
  type ValignValue,
} from '@sheetdown/model';
import { t } from '../../desktop/src/shared/i18n';

export type BooleanCellKey = 'bold' | 'italic' | 'underline' | 'strike' | 'wrap';
export type StyleCommand = BooleanCellKey | 'size' | 'color' | 'bg' | 'align' | 'valign';

export type SelectionKind = 'cells' | 'rows' | 'columns' | 'all';

/** 适配器从 Univer 选区现算出来的形状（0 起算，与 SheetData 一致）。 */
export interface StyleSelection {
  readonly kind: SelectionKind;
  readonly row: number;
  readonly col: number;
  readonly rows: number;
  readonly cols: number;
}

export interface StyleCommandInput {
  readonly sheet: string;
  readonly selection: StyleSelection | null;
  /** 当前生效样式（主进程层叠结果；属性不在对象上 = 没提到，null = 显式取消）。 */
  readonly current: ResolvedCellStyle;
  readonly command: StyleCommand;
  /** 字号 / 颜色 / 对齐这类带值的命令的原始输入 */
  readonly argument?: string;
}

export type StyleCommandOutcome =
  | {
      readonly ok: true;
      readonly transaction: Transaction;
      readonly selector: string;
      readonly decl: Decl;
    }
  | { readonly ok: false; readonly message: string };

const BOOLEAN_KEYS: readonly BooleanCellKey[] = ['bold', 'italic', 'underline', 'strike', 'wrap'];

const ALIGN_VALUES: readonly AlignValue[] = ['left', 'center', 'right'];
const VALIGN_VALUES: readonly ValignValue[] = ['top', 'middle', 'bottom'];
const SIZE_PATTERN = /^[0-9]+$/;
const COLOR_PATTERN = /^#[0-9A-Fa-f]{6}$/;

function fail(message: string): StyleCommandOutcome {
  return { ok: false, message };
}

function isBooleanKey(command: StyleCommand): command is BooleanCellKey {
  return (BOOLEAN_KEYS as readonly string[]).includes(command);
}

function buildDecl(
  command: StyleCommand,
  argument: string | undefined,
  current: ResolvedCellStyle,
): { readonly ok: true; readonly decl: Decl } | { readonly ok: false; readonly message: string } {
  if (isBooleanKey(command)) {
    const next = current[command] !== true;
    return { ok: true, decl: { key: command, value: next } };
  }

  const raw = (argument ?? '').trim();

  if (command === 'size') {
    if (!SIZE_PATTERN.test(raw)) {
      return {
        ok: false,
        message: t('style.errSizeInteger', {
          min: MIN_FONT_SIZE_PT,
          max: MAX_FONT_SIZE_PT,
          raw: JSON.stringify(raw),
        }),
      };
    }
    const value = Number(raw);
    if (value < MIN_FONT_SIZE_PT || value > MAX_FONT_SIZE_PT) {
      return {
        ok: false,
        message: t('style.errSizeRange', {
          min: MIN_FONT_SIZE_PT,
          max: MAX_FONT_SIZE_PT,
          raw,
        }),
      };
    }
    return { ok: true, decl: { key: 'size', value: current.size === value ? null : value } };
  }

  if (command === 'color' || command === 'bg') {
    if (!COLOR_PATTERN.test(raw)) {
      return { ok: false, message: t('style.errColorFormat', { raw: JSON.stringify(raw) }) };
    }
    const value = raw.toUpperCase();
    return { ok: true, decl: { key: command, value: current[command] === value ? null : value } };
  }

  if (command === 'align') {
    const value = ALIGN_VALUES.find((candidate) => candidate === raw);
    if (value === undefined) {
      return {
        ok: false,
        message: t('style.errAlign', {
          values: ALIGN_VALUES.join(' / '),
          raw: JSON.stringify(raw),
        }),
      };
    }
    return { ok: true, decl: { key: 'align', value: current.align === value ? null : value } };
  }

  const value = VALIGN_VALUES.find((candidate) => candidate === raw);
  if (value === undefined) {
    return {
      ok: false,
      message: t('style.errValign', {
        values: VALIGN_VALUES.join(' / '),
        raw: JSON.stringify(raw),
      }),
    };
  }
  return { ok: true, decl: { key: 'valign', value: current.valign === value ? null : value } };
}

export function styleTransactionForCommand(input: StyleCommandInput): StyleCommandOutcome {
  const { selection } = input;
  if (selection === null) return fail(t('style.errNoSelection'));
  if (selection.kind !== 'cells') {
    return fail(t('style.errRectOnly'));
  }
  if (selection.rows < 1 || selection.cols < 1) return fail(t('style.errEmptySelection'));

  let selector: string;
  try {
    selector = selectorForCells({
      row: selection.row,
      col: selection.col,
      rows: selection.rows,
      cols: selection.cols,
    });
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }

  const built = buildDecl(input.command, input.argument, input.current);
  if (!built.ok) return fail(built.message);

  return {
    ok: true,
    selector,
    decl: built.decl,
    transaction: {
      ops: [
        {
          op: 'style.set',
          sheet: input.sheet,
          selector,
          decls: [built.decl],
        },
      ],
    },
  };
}
