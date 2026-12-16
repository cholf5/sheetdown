/**
 * 磁盘外部改动的行级 diff 面板：**纯展示**。
 *
 * 模型来自主进程 `Document.externalDiff()`（与保存冲突 / `checkExternal()` 共用同一份
 * `diffSnapshots` 结果 + 变更块上下 3 行上下文）；这里不读盘、不比较、不产生事务。
 * 左右两列固定是「当前内存快照（ours）」与「磁盘（theirs）」。
 */
import type {
  ExternalDiffHunk,
  ExternalDiffModel,
  ExternalDiffRowHunk,
  ExternalDiffSide,
  ExternalDiffUnitHunk,
} from '@sheetdown/model';
import type { JSX } from 'react';
import { t } from '../../desktop/src/shared/i18n';

export interface ExternalDiffDialogProps {
  readonly model: ExternalDiffModel;
  readonly onClose: () => void;
}

function rowCells(cells: readonly string[] | null): string {
  if (cells === null) return t('external.diffAbsentLine');
  if (cells.length === 0) return t('external.diffEmptyRow');
  return cells.map((cell) => (cell === '' ? t('common.emptyCell') : cell)).join(' | ');
}

function badgeOf(category: 'untouched' | 'conflicting'): string {
  return category === 'conflicting'
    ? t('external.diffConflictBadge')
    : t('external.diffUntouchedBadge');
}

function RowHunk(props: { readonly hunk: ExternalDiffRowHunk }): JSX.Element {
  const { hunk } = props;
  return (
    <div
      className="external-diff-hunk"
      data-testid="external-diff-hunk"
      data-kind="row"
      data-category={hunk.category}
    >
      <div className="external-diff-hunk-head">
        <code className="external-diff-where">{hunk.sheet}/data.tsv</code>
        <span className="external-diff-badge">{badgeOf(hunk.category)}</span>
      </div>
      <div className="external-diff-table">
        <div className="external-diff-row external-diff-row-head">
          <span className="external-diff-rownum">{t('external.diffRowNo')}</span>
          <span className="external-diff-cell">{t('external.diffOurs')}</span>
          <span className="external-diff-cell">{t('external.diffTheirs')}</span>
        </div>
        {hunk.lines.map((line) => (
          <div
            className={
              line.changed ? 'external-diff-row external-diff-row-changed' : 'external-diff-row'
            }
            data-testid="external-diff-line"
            data-row={line.row}
            data-changed={line.changed ? 'true' : 'false'}
            data-category={line.category ?? ''}
            key={line.row}
          >
            <span className="external-diff-rownum">{line.row + 1}</span>
            <span
              className="external-diff-cell"
              data-side="ours"
              data-present={line.ours === null ? 'false' : 'true'}
            >
              {rowCells(line.ours)}
            </span>
            <span
              className="external-diff-cell"
              data-side="theirs"
              data-present={line.theirs === null ? 'false' : 'true'}
            >
              {rowCells(line.theirs)}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

function kindLabel(kind: ExternalDiffUnitHunk['kind']): string {
  switch (kind) {
    case 'style':
      return t('external.diffKindStyle');
    case 'formula':
      return t('external.diffKindFormula');
    case 'meta':
      return t('external.diffKindMeta');
    case 'dir':
      return t('external.diffKindDir');
  }
}

function sideText(kind: ExternalDiffUnitHunk['kind'], side: ExternalDiffSide): string {
  if (kind === 'dir') {
    return side.present ? t('external.diffDirPresent') : t('external.diffAbsent');
  }
  if (!side.present) return t('external.diffAbsent');
  return side.text === '' ? t('common.emptyCell') : side.text;
}

function UnitHunk(props: { readonly hunk: ExternalDiffUnitHunk }): JSX.Element {
  const { hunk } = props;
  const label = t('external.diffUnitLabel', { kind: kindLabel(hunk.kind), key: hunk.key });
  return (
    <div
      className="external-diff-hunk"
      data-testid="external-diff-hunk"
      data-kind={hunk.kind}
      data-category={hunk.category}
    >
      <div className="external-diff-hunk-head">
        <code className="external-diff-where">{label}</code>
        <span className="external-diff-badge">{badgeOf(hunk.category)}</span>
      </div>
      <div className="external-diff-unit">
        <div className="external-diff-unit-head">
          <span>{t('external.diffOurs')}</span>
          <span>{t('external.diffTheirs')}</span>
        </div>
        <div className="external-diff-unit-row">
          <span data-side="ours" data-present={hunk.ours.present ? 'true' : 'false'}>
            {sideText(hunk.kind, hunk.ours)}
          </span>
          <span data-side="theirs" data-present={hunk.theirs.present ? 'true' : 'false'}>
            {sideText(hunk.kind, hunk.theirs)}
          </span>
        </div>
      </div>
    </div>
  );
}

function hunkView(hunk: ExternalDiffHunk, index: number): JSX.Element {
  return hunk.kind === 'row' ? (
    <RowHunk hunk={hunk} key={`row-${index}`} />
  ) : (
    <UnitHunk hunk={hunk} key={`${hunk.kind}-${hunk.key}-${index}`} />
  );
}

export function ExternalDiffDialog(props: ExternalDiffDialogProps): JSX.Element {
  const { model } = props;
  return (
    <div
      className="modal"
      data-testid="external-diff-panel"
      role="dialog"
      aria-modal="true"
      aria-label={t('external.diffAria')}
    >
      <div className="modal-card external-diff-card">
        <div className="external-diff-head">
          <h2>{t('external.diffTitle')}</h2>
          <span className="external-diff-summary" data-testid="external-diff-summary">
            {t('external.diffSummary', { count: model.total })}
          </span>
        </div>
        <div className="external-diff-body" data-testid="external-diff-body">
          {model.sheets.map((group) => (
            <section
              className="external-diff-sheet"
              data-testid="external-diff-sheet"
              data-sheet={group.sheet}
              key={group.sheet}
            >
              <h3 className="external-diff-sheet-title">{group.sheet}</h3>
              {group.hunks.map((hunk, index) => hunkView(hunk, index))}
            </section>
          ))}
        </div>
        <div className="modal-actions external-diff-actions">
          <button
            type="button"
            className="external-diff-close"
            data-testid="external-diff-close"
            onClick={props.onClose}
          >
            {t('external.diffClose')}
          </button>
        </div>
      </div>
    </div>
  );
}
