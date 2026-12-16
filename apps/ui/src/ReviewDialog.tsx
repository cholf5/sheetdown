/**
 * 审阅改动面板：**纯展示**当前内存快照相对 baseline 的改动，是一面镜子，不是保存的强制门。
 *
 * 条目的分组 / 上限截断由主进程的 `ReviewModel` 决定（`Document.review()`）；
 * 这里只把模型画出来（`review-panel.ts` 把同一修改行的单元格合成一项），所有文案走词表。
 */
import type {
  ReviewDeclChange,
  ReviewDeclValue,
  ReviewMetaChange,
  ReviewModel,
  ReviewSheetChanges,
  ReviewStructureChange,
} from '@sheetdown/model';
import type { JSX } from 'react';
import { t } from '../../desktop/src/shared/i18n';
import {
  type ReviewDisplayChange,
  type ReviewRowModified,
  reviewFileDisplay,
} from './review-panel';

export interface ReviewDialogProps {
  readonly model: ReviewModel;
  readonly busy: boolean;
  readonly onSave: () => void;
  readonly onClose: () => void;
  /**
   * `review`（默认）= 保存前审阅当前改动；`draft` = 草稿 vs 磁盘的差异，
   * 底部按钮从「保存」变成「恢复这份草稿」。同一份面板，两种用途。
   */
  readonly mode?: 'review' | 'draft';
}

function cellText(value: string): string {
  return value === '' ? t('common.emptyCell') : value;
}

function metaText(value: string | null): string {
  if (value === null) return t('review.absent');
  return value === '' ? t('common.emptyCell') : value;
}

function declText(value: string | null): string {
  return value === null ? t('review.absent') : cellText(value);
}

function structureLine(structure: ReviewStructureChange): string {
  switch (structure.kind) {
    case 'sheet-create':
      return t('review.structure.create', { sheet: structure.sheet });
    case 'sheet-rename':
      return t('review.structure.rename', {
        from: structure.from ?? structure.sheet,
        to: structure.to ?? structure.sheet,
      });
    case 'sheet-trash':
      return t('review.structure.trash', { sheet: structure.sheet });
  }
}

function DeclList(props: { readonly decls: readonly ReviewDeclValue[] }): JSX.Element {
  return (
    <span className="review-detail">
      {props.decls
        .map((decl) => t('review.decl.value', { key: decl.key, value: cellText(decl.value) }))
        .join('   ·   ')}
    </span>
  );
}

function DeclChanges(props: { readonly decls: readonly ReviewDeclChange[] }): JSX.Element {
  return (
    <>
      {props.decls.map((decl) => (
        <span className="review-detail" key={decl.key}>
          {t('review.decl.change', {
            key: decl.key,
            old: declText(decl.oldValue),
            new: declText(decl.newValue),
          })}
        </span>
      ))}
    </>
  );
}

function RowCells(props: {
  readonly cells: readonly { readonly column: string; readonly value: string }[];
}): JSX.Element {
  if (props.cells.length === 0)
    return <span className="review-detail">{t('review.row.empty')}</span>;
  return (
    <span className="review-detail">
      {props.cells
        .map((cell) => t('review.row.cell', { column: cell.column, value: cellText(cell.value) }))
        .join('   ·   ')}
    </span>
  );
}

function ModifiedRow(props: { readonly change: ReviewRowModified }): JSX.Element {
  return (
    <>
      <div className="review-change-head">
        {t('review.row.modified', { row: props.change.row + 1 })}
      </div>
      {props.change.cells.map((cell) => (
        <div
          className="review-detail review-cell-change"
          key={`${cell.row}:${cell.column}`}
          data-testid="review-cell-change"
          data-row={cell.row}
          data-column={cell.column}
        >
          {cell.header === null
            ? t('review.cell.change', {
                column: cell.column,
                old: cellText(cell.oldValue),
                new: cellText(cell.newValue),
              })
            : t('review.cell.changeWithHeader', {
                column: cell.column,
                header: cell.header,
                old: cellText(cell.oldValue),
                new: cellText(cell.newValue),
              })}
        </div>
      ))}
    </>
  );
}

function MetaLine(props: { readonly change: ReviewMetaChange }): JSX.Element {
  return (
    <span className="review-detail">
      {t('review.meta.change', {
        key: props.change.key,
        old: metaText(props.change.oldValue),
        new: metaText(props.change.newValue),
      })}
    </span>
  );
}

function changeLine(change: ReviewDisplayChange): JSX.Element {
  switch (change.kind) {
    case 'row-added':
      return (
        <>
          <div className="review-change-head">{t('review.row.added', { row: change.row + 1 })}</div>
          <RowCells cells={change.cells} />
        </>
      );
    case 'row-deleted':
      return (
        <>
          <div className="review-change-head">
            {t('review.row.deleted', { row: change.row + 1 })}
          </div>
          <RowCells cells={change.cells} />
        </>
      );
    case 'row-modified':
      return <ModifiedRow change={change} />;
    case 'rule-added':
      return (
        <>
          <div className="review-change-head">
            {t('review.rule.added', { selector: change.selector })}
          </div>
          <DeclList decls={change.decls} />
        </>
      );
    case 'rule-deleted':
      return (
        <>
          <div className="review-change-head">
            {t('review.rule.deleted', { selector: change.selector })}
          </div>
          <DeclList decls={change.decls} />
        </>
      );
    case 'rule-modified':
      return (
        <>
          <div className="review-change-head">
            {t('review.rule.modified', { selector: change.selector })}
          </div>
          {change.decls.length > 0 ? (
            <DeclChanges decls={change.decls} />
          ) : (
            <span className="review-detail">
              {t('review.rawChange', { old: change.oldDecl, new: change.newDecl })}
            </span>
          )}
        </>
      );
    case 'formula-added':
      return (
        <span className="review-detail">
          {t('review.formula.added', { coord: change.coord, source: change.source })}
        </span>
      );
    case 'formula-deleted':
      return (
        <span className="review-detail">
          {t('review.formula.deleted', { coord: change.coord, source: change.source })}
        </span>
      );
    case 'formula-modified':
      return (
        <span className="review-detail">
          {t('review.formula.modified', {
            coord: change.coord,
            old: change.oldSource,
            new: change.newSource,
          })}
        </span>
      );
    case 'meta-changed':
      return <MetaLine change={change} />;
  }
}

function changeKey(change: ReviewDisplayChange): string {
  switch (change.kind) {
    case 'row-modified':
    case 'row-added':
    case 'row-deleted':
      return `${change.kind}:${change.row}`;
    case 'rule-added':
    case 'rule-deleted':
    case 'rule-modified':
      return `${change.kind}:${change.selector}`;
    case 'formula-added':
    case 'formula-deleted':
    case 'formula-modified':
      return `${change.kind}:${change.coord}`;
    case 'meta-changed':
      return `${change.kind}:${change.key}`;
  }
}

function SheetGroup(props: { readonly group: ReviewSheetChanges }): JSX.Element {
  const { group } = props;
  return (
    <section className="review-sheet" data-testid="review-sheet" data-sheet={group.sheet}>
      <h3 className="review-sheet-title">{group.sheet}</h3>
      {group.structure !== null && (
        <div
          className="review-change review-structure"
          data-testid="review-structure"
          data-kind={group.structure.kind}
        >
          <span className="review-detail">{structureLine(group.structure)}</span>
        </div>
      )}
      {group.files.map((file) => {
        const display = reviewFileDisplay(file);
        return (
          <div
            className="review-file"
            key={file.file}
            data-testid="review-file"
            data-file={file.file}
          >
            <h4 className="review-file-title">{file.file}</h4>
            <ul className="review-changes">
              {display.changes.map((change) => (
                <li
                  className="review-change"
                  key={changeKey(change)}
                  data-testid="review-change"
                  data-change-kind={change.kind}
                >
                  {changeLine(change)}
                </li>
              ))}
            </ul>
          </div>
        );
      })}
    </section>
  );
}

export function ReviewDialog(props: ReviewDialogProps): JSX.Element {
  const { model, busy, mode = 'review' } = props;
  return (
    <div
      className="modal"
      data-testid="review-panel"
      role="dialog"
      aria-modal="true"
      aria-label={mode === 'draft' ? t('draft.diffTitle') : t('review.aria')}
    >
      <div className="modal-card review-card">
        <div className="review-head">
          <h2>{mode === 'draft' ? t('draft.diffTitle') : t('review.title')}</h2>
          {model.total > 0 && (
            <span className="review-summary" data-testid="review-summary">
              {t('review.summary', { total: model.total })}
            </span>
          )}
        </div>

        <div className="review-body" data-testid="review-body">
          {model.total === 0 ? (
            <p className="review-empty" data-testid="review-empty">
              {t('review.empty')}
            </p>
          ) : (
            model.sheets.map((group) => <SheetGroup key={group.sheet} group={group} />)
          )}
          {model.truncated && (
            <p className="review-truncated" data-testid="review-truncated">
              {t('review.truncated', { count: model.hidden })}
            </p>
          )}
        </div>

        <div className="modal-actions review-actions">
          <button
            type="button"
            className="review-btn"
            data-testid="review-close"
            disabled={busy}
            onClick={props.onClose}
          >
            {t('review.close')}
          </button>
          <button
            type="button"
            className="review-btn review-save"
            data-testid="review-save"
            disabled={busy || model.total === 0}
            onClick={props.onSave}
          >
            {mode === 'draft' ? t('draft.reviewRestore') : t('review.save')}
          </button>
        </div>
      </div>
    </div>
  );
}
