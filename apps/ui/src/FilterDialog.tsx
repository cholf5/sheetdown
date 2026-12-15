/**
 * 筛选面板：选一列、勾该列要保留的去重值，确定后**只改视图**。
 *
 * 面板自己不做任何写动作：`onApply` 交出去的只是条件（`ColumnFilter[]`），
 * 由 `App` 把条件变成 `Grid.filterHiddenRows` 再交给适配器；不产生事务、不进 dirty、
 * 不进撤销栈，一个字节都不写盘。取消 / Esc 关掉面板什么都不发生。
 */
import { colName } from '@sheetdown/model';
import { type JSX, useMemo, useState } from 'react';
import { t } from '../../desktop/src/shared/i18n';
import { type ColumnFilter, columnValues, filterableColumn } from './grid-filter';
import type { Grid } from './grid-projection';

export interface FilterDialogProps {
  readonly grid: Grid;
  /** 已经生效的条件（每张表自己一份）；面板打开时按它预填。 */
  readonly applied: readonly ColumnFilter[];
  /** 确定：交回完整条件（空数组 = 不筛）。 */
  readonly onApply: (filters: readonly ColumnFilter[]) => void;
  /** 清除筛选：把这张表的条件全清掉。 */
  readonly onClear: () => void;
  readonly onClose: () => void;
}

function valueLabel(value: string): string {
  return value === '' ? t('filter.blank') : value;
}

export function FilterDialog(props: FilterDialogProps): JSX.Element {
  const { grid, applied } = props;
  const columnTotal = Math.max(grid.columnCount, 1);
  const [draft, setDraft] = useState<readonly ColumnFilter[]>(applied);
  /** 默认落在第一个**表头非空**的列：空表头的列不能作为筛选依据。 */
  const firstValidColumn = ((): number => {
    for (let column = 0; column < columnTotal; column += 1) {
      if (filterableColumn(grid, column)) return column;
    }
    return 0;
  })();
  const [active, setActive] = useState<number>(applied[0]?.column ?? firstValidColumn);
  const [search, setSearch] = useState('');

  const activeValid = filterableColumn(grid, active);
  const values = useMemo(() => columnValues(grid, active), [grid, active]);
  const criterion = draft.find((filter) => filter.column === active);
  const selected = useMemo(() => new Set(criterion?.values ?? values), [criterion, values]);
  const needle = search.trim().toLowerCase();
  const shownValues =
    needle === '' ? values : values.filter((value) => value.toLowerCase().includes(needle));

  /** 写一列的条件；`null` = 这一列不筛（等价于全选）。 */
  const setColumn = (column: number, next: readonly string[] | null): void => {
    setDraft((current) => {
      const rest = current.filter((filter) => filter.column !== column);
      if (next === null) return rest;
      return [...rest, { column, values: next }].sort((a, b) => a.column - b.column);
    });
  };

  const toggleValue = (value: string): void => {
    const next = new Set(selected);
    if (next.has(value)) next.delete(value);
    else next.add(value);
    const all = values.length > 0 && values.every((candidate) => next.has(candidate));
    setColumn(active, all ? null : [...next]);
  };

  const selectAll = (): void => setColumn(active, null);

  const invert = (): void => {
    const next = values.filter((value) => !selected.has(value));
    setColumn(active, next.length === values.length ? null : next);
  };

  return (
    <div
      className="modal"
      data-testid="filter-panel"
      role="dialog"
      aria-modal="true"
      aria-label={t('filter.aria')}
    >
      <div className="modal-card filter-card">
        <div className="filter-head">
          <h2>{t('filter.title')}</h2>
          <span className="filter-hint">{t('filter.hint')}</span>
        </div>

        <div className="filter-columns" role="tablist" aria-label={t('filter.columnsAria')}>
          {Array.from({ length: columnTotal }, (_, column) => {
            const filtered = draft.some((filter) => filter.column === column);
            const valid = filterableColumn(grid, column);
            const classes = ['filter-column'];
            if (column === active) classes.push('filter-column-active');
            if (!valid) classes.push('filter-column-disabled');
            return (
              <button
                key={colName(column + 1)}
                type="button"
                role="tab"
                aria-selected={column === active}
                className={classes.join(' ')}
                data-testid={`filter-column-${column}`}
                disabled={!valid}
                title={
                  valid
                    ? t('filter.columnTitle', { letter: colName(column + 1) })
                    : t('filter.columnNoHeader', { letter: colName(column + 1) })
                }
                onClick={() => setActive(column)}
              >
                {colName(column + 1)}
                {filtered && <span className="filter-dot" aria-hidden="true" />}
              </button>
            );
          })}
        </div>

        {!activeValid ? (
          <p className="filter-empty filter-no-header" data-testid="filter-no-header">
            {t('filter.columnNoHeader', { letter: colName(active + 1) })}
          </p>
        ) : (
          <>
            <div className="filter-tools">
              <input
                className="filter-search"
                data-testid="filter-search"
                aria-label={t('filter.searchAria')}
                placeholder={t('filter.searchPlaceholder')}
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
              <button
                type="button"
                className="style-btn"
                data-testid="filter-select-all"
                onClick={selectAll}
              >
                {t('filter.selectAll')}
              </button>
              <button
                type="button"
                className="style-btn"
                data-testid="filter-invert"
                onClick={invert}
              >
                {t('filter.invert')}
              </button>
            </div>

            <div className="filter-values" data-testid="filter-values">
              {shownValues.length === 0 ? (
                <p className="filter-empty">{t('filter.noValues')}</p>
              ) : (
                shownValues.map((value) => (
                  <label className="filter-value" key={value}>
                    <input
                      type="checkbox"
                      data-testid="filter-value"
                      data-value={value}
                      checked={selected.has(value)}
                      onChange={() => toggleValue(value)}
                    />
                    <span>{valueLabel(value)}</span>
                  </label>
                ))
              )}
            </div>
          </>
        )}

        <div className="modal-actions filter-actions">
          <button
            type="button"
            className="filter-btn filter-clear"
            data-testid="filter-panel-clear"
            onClick={props.onClear}
          >
            {t('filter.clear')}
          </button>
          <button
            type="button"
            className="filter-btn"
            data-testid="filter-cancel"
            onClick={props.onClose}
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="filter-btn filter-apply"
            data-testid="filter-apply"
            onClick={() => props.onApply(draft)}
          >
            {t('common.confirm')}
          </button>
        </div>
      </div>
    </div>
  );
}
