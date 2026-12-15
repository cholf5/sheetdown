/**
 * 工具栏：**已有命令的按钮**，不是第二套格式实现。
 *
 * 每个按钮点下去都只做一件事——`onRun(命令 id, 参数)`；命令仍由 `CommandRegistry` 的统一实现
 * 执行（与菜单、快捷键同一条路径）。这一层只负责三件事：
 * 1. 分组摆放（文字 / 字号 / 颜色 / 对齐 / 行列与视图）；
 * 2. 把 `toolbarStateOf` 的生效样式画成按下 / 未按下 / 混合（`aria-pressed` 同步）；
 * 3. 不抢焦点：除字号输入框外，所有按钮在 `mousedown` 上 `preventDefault`，焦点留在网格。
 *
 * 颜色是**小色板**（几档预设），不是调色盘：不做拾色器，也不往界面里塞一条自定义通道。
 */
import type { JSX, ReactNode } from 'react';
import { useEffect, useRef, useState } from 'react';
import { COMMAND_ID, type CommandId, commandById } from '../../desktop/src/shared/commands';
import { t } from '../../desktop/src/shared/i18n';
import type { SelectionKind } from './grid-style';
import {
  BG_COLORS,
  DEFAULT_FONT_SIZE_PT,
  FONT_COLORS,
  steppedFontSize,
  type ToolbarStyleState,
  type TriState,
} from './grid-toolbar';

export interface StyleToolbarProps {
  readonly state: ToolbarStyleState;
  readonly selectionKind: SelectionKind | null;
  /** 当前表有没有冻结（有就显示「取消冻结」，否则「冻结窗格」） */
  readonly frozen: boolean;
  /** 命令表的 enabled 判据（主进程 / 快捷键用的是同一份） */
  readonly isEnabled: (id: CommandId) => boolean;
  /** 跑一个命令；`argument` 只给带值命令（字号 / 颜色 / 对齐）用 */
  readonly onRun: (id: CommandId, argument?: string) => void;
}

const ALIGN_VALUES = ['left', 'center', 'right'] as const;
const VALIGN_VALUES = ['top', 'middle', 'bottom'] as const;

const ALIGN_LABEL_KEYS = {
  left: 'align.left',
  center: 'align.center',
  right: 'align.right',
} as const;
const VALIGN_LABEL_KEYS = {
  top: 'valign.top',
  middle: 'valign.middle',
  bottom: 'valign.bottom',
} as const;

/** 加速器写法 → 人看的快捷键（三个平台写同一句，免得在 macOS 上照抄 Ctrl）。 */
function shortcutText(accelerator: string): string {
  return accelerator.replace(/CmdOrCtrl/gu, 'Ctrl/Cmd');
}

/** tooltip：命令名 + 快捷键（命令表里没有快捷键的就只有命令名）。 */
function tooltipOf(id: CommandId): string {
  const meta = commandById(id);
  const label = t(meta.titleKey);
  return meta.shortcut === null
    ? label
    : t('toolbar.shortcutTitle', { label, shortcut: shortcutText(meta.shortcut) });
}

interface ToolButtonProps {
  readonly id: CommandId;
  readonly testId: string;
  /** 按钮上显示的字（缺省 = 命令名） */
  readonly children?: ReactNode;
  readonly label?: string;
  readonly title?: string;
  readonly pressed?: TriState;
  readonly disabled?: boolean;
  readonly onRun: (id: CommandId, argument?: string) => void;
  readonly argument?: string | undefined;
}

/** 一个普通工具栏按钮：焦点留在网格（mousedown 不生效），点击只发命令 id。 */
function ToolButton({
  id,
  testId,
  children,
  label,
  title,
  pressed,
  disabled = false,
  onRun,
  argument,
}: ToolButtonProps): JSX.Element {
  return (
    <button
      type="button"
      className="style-btn"
      data-testid={testId}
      title={title ?? tooltipOf(id)}
      aria-label={label ?? t(commandById(id).titleKey)}
      {...(pressed === undefined ? {} : { 'aria-pressed': pressed })}
      disabled={disabled}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => onRun(id, argument)}
    >
      {children ?? t(commandById(id).titleKey)}
    </button>
  );
}

function tooltipWithShortcut(label: string, id: CommandId): string {
  const meta = commandById(id);
  return meta.shortcut === null
    ? label
    : t('toolbar.shortcutTitle', { label, shortcut: shortcutText(meta.shortcut) });
}

export function StyleToolbar({
  state,
  selectionKind,
  frozen,
  isEnabled,
  onRun,
}: StyleToolbarProps): JSX.Element {
  /**
   * 打开的是哪个色板 + 它的屏幕坐标。
   *
   * 工具栏本身是**单行横向滚动**（窄窗口下不能把网格挤没），所以色板用 `position: fixed`
   * 贴在那个按钮下面——放在滚动容器里的绝对定位会被裁掉。
   */
  const [palette, setPalette] = useState<{
    readonly kind: 'color' | 'bg';
    readonly top: number;
    readonly left: number;
  } | null>(null);
  /** 字号输入框的草稿；`null` = 跟着当前选区显示 */
  const [sizeDraft, setSizeDraft] = useState<string | null>(null);
  const paletteRef = useRef<HTMLFieldSetElement | null>(null);
  const colorWrapRef = useRef<HTMLSpanElement | null>(null);
  const bgWrapRef = useRef<HTMLSpanElement | null>(null);

  // 点色板外面 / 按 Esc / 滚动 / 改窗口大小都收起：色板是浮层，不该挡住网格。
  useEffect(() => {
    if (palette === null) return;
    const close = (): void => setPalette(null);
    const onPointerDown = (event: MouseEvent): void => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (paletteRef.current?.contains(target) === true) return;
      if (colorWrapRef.current?.contains(target) === true) return;
      if (bgWrapRef.current?.contains(target) === true) return;
      close();
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') close();
    };
    window.addEventListener('mousedown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', close);
    window.addEventListener('scroll', close, true);
    return () => {
      window.removeEventListener('mousedown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', close, true);
    };
  }, [palette]);

  const openPalette = (kind: 'color' | 'bg'): void => {
    if (palette?.kind === kind) {
      setPalette(null);
      return;
    }
    const wrap = kind === 'color' ? colorWrapRef.current : bgWrapRef.current;
    const rect = wrap?.getBoundingClientRect();
    const width = 172;
    const left = Math.max(4, Math.min(rect?.left ?? 4, window.innerWidth - width - 4));
    setPalette({ kind, top: (rect?.bottom ?? 0) + 4, left });
  };

  const stylesDisabled = !state.applicable;

  const canStyle = (id: CommandId): boolean => !stylesDisabled && isEnabled(id);
  const canRow = selectionKind === 'cells' || selectionKind === 'rows';
  const canColumn = selectionKind === 'cells' || selectionKind === 'columns';
  const canSort = selectionKind === 'cells' || selectionKind === 'columns';
  const freezeCommand = frozen ? COMMAND_ID.unfreezePanes : COMMAND_ID.freezePanes;
  const minusSize = steppedFontSize(state.size.base, -1);
  const plusSize = steppedFontSize(state.size.base, 1);
  const sizeText =
    sizeDraft ?? (state.size.mixed ? '' : String(state.size.value ?? DEFAULT_FONT_SIZE_PT));
  const colorValue = state.color.mixed ? null : state.color.value;
  const bgValue = state.bg.mixed ? null : state.bg.value;

  const runPaletteColor = (command: 'color' | 'bg', color: string): void => {
    setPalette(null);
    onRun(command === 'color' ? COMMAND_ID.styleColor : COMMAND_ID.styleBg, color);
  };

  return (
    <div
      className="stylebar"
      data-testid="style-toolbar"
      role="toolbar"
      aria-label={t('style.toolbarAria')}
    >
      <fieldset
        className="style-group"
        aria-label={t('toolbar.groupText')}
        data-testid="toolbar-group-text"
      >
        <ToolButton
          id={COMMAND_ID.styleBold}
          testId="style-bold"
          pressed={state.bold}
          disabled={!canStyle(COMMAND_ID.styleBold)}
          onRun={onRun}
        >
          B
        </ToolButton>
        <ToolButton
          id={COMMAND_ID.styleItalic}
          testId="style-italic"
          pressed={state.italic}
          disabled={!canStyle(COMMAND_ID.styleItalic)}
          onRun={onRun}
        >
          <span className="style-italic">I</span>
        </ToolButton>
        <ToolButton
          id={COMMAND_ID.styleUnderline}
          testId="style-underline"
          pressed={state.underline}
          disabled={!canStyle(COMMAND_ID.styleUnderline)}
          onRun={onRun}
        >
          <span className="style-underline">U</span>
        </ToolButton>
        <ToolButton
          id={COMMAND_ID.styleStrike}
          testId="style-strike"
          pressed={state.strike}
          disabled={!canStyle(COMMAND_ID.styleStrike)}
          onRun={onRun}
        >
          <span className="style-strike">S</span>
        </ToolButton>
        <ToolButton
          id={COMMAND_ID.styleWrap}
          testId="style-wrap"
          pressed={state.wrap}
          disabled={!canStyle(COMMAND_ID.styleWrap)}
          onRun={onRun}
        >
          {t('style.wrapShort')}
        </ToolButton>
      </fieldset>

      <hr className="style-sep" />

      <fieldset
        className="style-group"
        aria-label={t('toolbar.groupSize')}
        data-testid="toolbar-group-size"
      >
        <ToolButton
          id={COMMAND_ID.styleSize}
          testId="style-size-minus"
          label={t('toolbar.sizeMinus')}
          title={t('toolbar.sizeMinus')}
          argument={minusSize === null ? undefined : String(minusSize)}
          disabled={!canStyle(COMMAND_ID.styleSize) || minusSize === null}
          onRun={onRun}
        >
          −
        </ToolButton>
        <input
          className="style-size-input"
          data-testid="style-size-value"
          data-mixed={state.size.mixed ? 'true' : 'false'}
          aria-label={t('toolbar.sizeValueAria')}
          title={t('toolbar.sizeValueTitle')}
          inputMode="numeric"
          value={sizeText}
          placeholder={state.size.mixed ? t('toolbar.mixed') : ''}
          disabled={stylesDisabled}
          onFocus={() =>
            setSizeDraft(state.size.mixed ? '' : String(state.size.value ?? DEFAULT_FONT_SIZE_PT))
          }
          onChange={(event) => setSizeDraft(event.target.value)}
          onBlur={() => setSizeDraft(null)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === 'Enter') {
              event.preventDefault();
              event.stopPropagation();
              const value = sizeDraft ?? '';
              event.currentTarget.blur();
              const trimmed = value.trim();
              if (trimmed === '') return;
              // 输入框里重复输入当前值 = 什么都不做；命令的"同值再点一次 = 取消"是给按钮用的，
              // 不该让一次手打同值把显式字号悄悄清掉。
              if (!state.size.mixed && Number(trimmed) === state.size.value) return;
              onRun(COMMAND_ID.styleSize, trimmed);
              return;
            }
            if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              setSizeDraft(null);
              event.currentTarget.blur();
            }
          }}
        />
        <ToolButton
          id={COMMAND_ID.styleSize}
          testId="style-size-plus"
          label={t('toolbar.sizePlus')}
          title={t('toolbar.sizePlus')}
          argument={plusSize === null ? undefined : String(plusSize)}
          disabled={!canStyle(COMMAND_ID.styleSize) || plusSize === null}
          onRun={onRun}
        >
          +
        </ToolButton>
      </fieldset>

      <hr className="style-sep" />

      <fieldset
        className="style-group"
        aria-label={t('toolbar.groupColors')}
        data-testid="toolbar-group-colors"
      >
        <span className="style-menu-wrap" ref={colorWrapRef}>
          <ToolButton
            id={COMMAND_ID.styleColor}
            testId="style-color"
            disabled={!canStyle(COMMAND_ID.styleColor)}
            onRun={() => openPalette('color')}
          >
            <span className="style-color-btn">
              <span className="style-color-letter">A</span>
              <span
                className={
                  state.color.mixed ? 'style-color-bar style-color-mixed' : 'style-color-bar'
                }
                data-mixed={state.color.mixed ? 'true' : 'false'}
                style={colorValue === null ? undefined : { background: colorValue }}
              />
            </span>
          </ToolButton>
        </span>
        <span className="style-menu-wrap" ref={bgWrapRef}>
          <ToolButton
            id={COMMAND_ID.styleBg}
            testId="style-bg"
            disabled={!canStyle(COMMAND_ID.styleBg)}
            onRun={() => openPalette('bg')}
          >
            <span className="style-bg-btn">
              <span
                className={state.bg.mixed ? 'style-bg-chip style-color-mixed' : 'style-bg-chip'}
                data-mixed={state.bg.mixed ? 'true' : 'false'}
                style={bgValue === null ? undefined : { background: bgValue }}
              />
            </span>
          </ToolButton>
        </span>
        {palette !== null && (
          <fieldset
            ref={paletteRef}
            className="style-palette"
            aria-label={palette.kind === 'color' ? t('cmd.styleColor') : t('cmd.styleBg')}
            data-testid={palette.kind === 'color' ? 'style-color-palette' : 'style-bg-palette'}
            style={{ top: palette.top, left: palette.left }}
          >
            {(palette.kind === 'color' ? FONT_COLORS : BG_COLORS).map((color) => {
              const current = palette.kind === 'color' ? state.color : state.bg;
              return (
                <button
                  key={color}
                  type="button"
                  className="style-swatch"
                  data-testid={`style-${palette.kind}-${color.slice(1)}`}
                  title={t('toolbar.swatchTitle', { color })}
                  aria-label={t('toolbar.swatchTitle', { color })}
                  aria-pressed={current.mixed ? 'mixed' : current.value === color}
                  style={{ background: color }}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => runPaletteColor(palette.kind, color)}
                />
              );
            })}
          </fieldset>
        )}
      </fieldset>

      <hr className="style-sep" />

      <fieldset
        className="style-group"
        aria-label={t('toolbar.groupAlign')}
        data-testid="toolbar-group-align"
      >
        {state.align.mixed && (
          <span className="style-mixed" data-testid="style-align-mixed">
            {t('toolbar.mixed')}
          </span>
        )}
        {ALIGN_VALUES.map((align) => (
          <ToolButton
            key={align}
            id={COMMAND_ID.styleAlign}
            testId={`style-align-${align}`}
            label={t('style.alignAria', { value: t(ALIGN_LABEL_KEYS[align]) })}
            title={tooltipWithShortcut(
              t('style.alignTitle', { value: t(ALIGN_LABEL_KEYS[align]) }),
              COMMAND_ID.styleAlign,
            )}
            pressed={state.align.mixed ? 'mixed' : state.align.value === align}
            argument={align}
            disabled={!canStyle(COMMAND_ID.styleAlign)}
            onRun={onRun}
          >
            {t(ALIGN_LABEL_KEYS[align])}
          </ToolButton>
        ))}
        <span className="style-sep-inline" aria-hidden="true" />
        {state.valign.mixed && (
          <span className="style-mixed" data-testid="style-valign-mixed">
            {t('toolbar.mixed')}
          </span>
        )}
        {VALIGN_VALUES.map((valign) => (
          <ToolButton
            key={valign}
            id={COMMAND_ID.styleValign}
            testId={`style-valign-${valign}`}
            label={t('style.valignAria', { value: t(VALIGN_LABEL_KEYS[valign]) })}
            title={tooltipWithShortcut(
              t('style.valignTitle', { value: t(VALIGN_LABEL_KEYS[valign]) }),
              COMMAND_ID.styleValign,
            )}
            pressed={state.valign.mixed ? 'mixed' : state.valign.value === valign}
            argument={valign}
            disabled={!canStyle(COMMAND_ID.styleValign)}
            onRun={onRun}
          >
            {t(VALIGN_LABEL_KEYS[valign])}
          </ToolButton>
        ))}
      </fieldset>

      <hr className="style-sep" />

      <fieldset
        className="style-group"
        aria-label={t('toolbar.groupLayout')}
        data-testid="toolbar-group-layout"
      >
        <ToolButton
          id={COMMAND_ID.insertRowsAbove}
          testId="toolbar-insert-row"
          disabled={!isEnabled(COMMAND_ID.insertRowsAbove) || !canRow}
          onRun={onRun}
        >
          {t('toolbar.insertRow')}
        </ToolButton>
        <ToolButton
          id={COMMAND_ID.insertColumnsLeft}
          testId="toolbar-insert-column"
          disabled={!isEnabled(COMMAND_ID.insertColumnsLeft) || !canColumn}
          onRun={onRun}
        >
          {t('toolbar.insertColumn')}
        </ToolButton>
        <ToolButton
          id={COMMAND_ID.deleteRows}
          testId="toolbar-delete-row"
          disabled={!isEnabled(COMMAND_ID.deleteRows) || !canRow}
          onRun={onRun}
        >
          {t('toolbar.deleteRow')}
        </ToolButton>
        <ToolButton
          id={COMMAND_ID.deleteColumns}
          testId="toolbar-delete-column"
          disabled={!isEnabled(COMMAND_ID.deleteColumns) || !canColumn}
          onRun={onRun}
        >
          {t('toolbar.deleteColumn')}
        </ToolButton>
        <ToolButton
          id={COMMAND_ID.hideRows}
          testId="toolbar-hide-rows"
          disabled={!isEnabled(COMMAND_ID.hideRows) || selectionKind !== 'rows'}
          onRun={onRun}
        />
        <ToolButton
          id={COMMAND_ID.hideColumns}
          testId="toolbar-hide-columns"
          disabled={!isEnabled(COMMAND_ID.hideColumns) || selectionKind !== 'columns'}
          onRun={onRun}
        />
        <ToolButton
          id={freezeCommand}
          testId="toolbar-freeze"
          disabled={!isEnabled(freezeCommand)}
          onRun={onRun}
        />
        <ToolButton
          id={COMMAND_ID.filter}
          testId="filter-open"
          title={tooltipWithShortcut(t('cmd.filter'), COMMAND_ID.filter)}
          disabled={!isEnabled(COMMAND_ID.filter)}
          onRun={onRun}
        >
          {t('filter.button')}
        </ToolButton>
        <ToolButton
          id={COMMAND_ID.sortAscending}
          testId="sort-ascending"
          title={t('sort.ascendingTitle')}
          label={t('cmd.sortAscending')}
          disabled={!isEnabled(COMMAND_ID.sortAscending) || !canSort}
          onRun={onRun}
        >
          {t('sort.ascendingShort')}
        </ToolButton>
        <ToolButton
          id={COMMAND_ID.sortDescending}
          testId="sort-descending"
          title={t('sort.descendingTitle')}
          label={t('cmd.sortDescending')}
          disabled={!isEnabled(COMMAND_ID.sortDescending) || !canSort}
          onRun={onRun}
        >
          {t('sort.descendingShort')}
        </ToolButton>
      </fieldset>
    </div>
  );
}
