/**
 * 冲突面板：**纯展示**。选边状态、二次确认、提交都在 `App.tsx` 里，这里只把
 * `conflict-panel.ts` 投影出来的条目画出来（因此没有任何判定逻辑，也没有默认值）。
 *
 * 三处必须一眼分清的东西：
 * - 这一边**没有**（`data-present="false"`，写"已删除 / 没有这一行"）
 * - 这一边有、但内容是空的（`data-present="true" data-empty="true"`，写"空行 / 清空了内容"）
 * - 这一边有内容（`summary` 就是内容本身）
 */
import type { MergeSide } from '@sheetdown/model';
import type { JSX } from 'react';
import { t } from '../../desktop/src/shared/i18n';
import type { ConflictChoices, ConflictItem, ConflictPanel } from './conflict-panel';

export type ConflictConfirmation = 'reload' | 'keep';

export interface ConflictDialogProps {
  readonly panel: ConflictPanel;
  readonly choices: ConflictChoices;
  readonly confirming: ConflictConfirmation | null;
  readonly busy: boolean;
  readonly error: string | null;
  readonly onChoose: (key: string, side: MergeSide) => void;
  readonly onAll: (side: MergeSide) => void;
  readonly onConfirmMerge: () => void;
  readonly onAskConfirm: (kind: ConflictConfirmation) => void;
  readonly onCancelConfirm: () => void;
  readonly onResolveReload: () => void;
  readonly onResolveKeepMine: () => void;
  readonly onDismiss: () => void;
}

function sideButton(
  item: ConflictItem,
  side: MergeSide,
  chosen: boolean,
  onChoose: (key: string, side: MergeSide) => void,
): JSX.Element {
  const text = side === 'ours' ? item.ours : item.theirs;
  return (
    <button
      type="button"
      className={chosen ? 'conflict-side conflict-side-on' : 'conflict-side'}
      data-testid={side === 'ours' ? 'conflict-take-ours' : 'conflict-take-theirs'}
      data-side={side}
      data-present={text.present ? 'true' : 'false'}
      data-empty={text.empty ? 'true' : 'false'}
      aria-pressed={chosen}
      onClick={() => onChoose(item.key, side)}
    >
      <span className="conflict-side-title">
        {side === 'ours' ? t('conflict.takeOurs') : t('conflict.takeTheirs')}
      </span>
      <span className="conflict-side-summary">{text.summary}</span>
      {text.detail.length > 1 && (
        <span className="conflict-side-detail">{text.detail.join('   ·   ')}</span>
      )}
    </button>
  );
}

export function ConflictDialog(props: ConflictDialogProps): JSX.Element {
  const { panel, choices, confirming, busy, error } = props;
  const total = panel.items.length;
  const chosen = panel.items.filter((item) => choices[item.key] !== undefined).length;
  const complete = chosen === total;
  const disabled = !panel.mergeable || !complete || busy;

  return (
    <div
      className="modal"
      data-testid="conflict-panel"
      role="dialog"
      aria-modal="true"
      aria-label={t('conflict.aria')}
    >
      <div className="modal-card conflict-card">
        <h2>{t('conflict.title', { total })}</h2>
        <p className="conflict-intro" data-testid="conflict-intro">
          {t('conflict.introBefore')}
          <strong>{t('conflict.introStrong')}</strong>
          {t('conflict.introAfter')}
        </p>

        <div className="conflict-quick">
          <button
            type="button"
            className="conflict-btn"
            data-testid="conflict-all-ours"
            disabled={busy}
            onClick={() => props.onAll('ours')}
          >
            {t('conflict.allOurs')}
          </button>
          <button
            type="button"
            className="conflict-btn"
            data-testid="conflict-all-theirs"
            disabled={busy}
            onClick={() => props.onAll('theirs')}
          >
            {t('conflict.allTheirs')}
          </button>
          <span className="conflict-progress" data-testid="conflict-progress">
            {t('conflict.progress', { chosen, total })}
          </span>
        </div>

        <ul className="conflict-list" data-testid="conflict-list">
          {panel.items.map((item) => (
            <li className="conflict-item" key={item.key} data-unit={item.key} data-kind={item.kind}>
              <div className="conflict-item-head">
                <code className="conflict-where" data-testid="conflict-where">
                  {item.where}
                </code>
                <span className="conflict-code">{item.code}</span>
              </div>
              <p className="conflict-headline">{item.headline}</p>
              <div className="conflict-sides">
                {sideButton(item, 'ours', choices[item.key] === 'ours', props.onChoose)}
                {sideButton(item, 'theirs', choices[item.key] === 'theirs', props.onChoose)}
              </div>
              {item.whole && <p className="conflict-whole">{t('conflict.whole')}</p>}
              <details className="conflict-base">
                <summary>{t('conflict.baseSummary')}</summary>
                <p className="conflict-base-summary" data-testid="conflict-base-summary">
                  {item.base.summary}
                </p>
                {item.base.detail.length > 1 && (
                  <ul className="conflict-base-detail">
                    {item.base.detail.map((line) => (
                      <li key={line}>{line}</li>
                    ))}
                  </ul>
                )}
              </details>
            </li>
          ))}
        </ul>

        {panel.blockedReason !== null && (
          <p className="modal-error" data-testid="conflict-blocked" role="alert">
            {panel.blockedReason}
          </p>
        )}
        {error !== null && (
          <p className="modal-error" data-testid="conflict-error" role="alert">
            {error}
          </p>
        )}

        {confirming === 'reload' && (
          <div className="conflict-confirm" data-testid="conflict-reload-confirm-box" role="alert">
            <p>{t('conflict.reloadConfirmBody')}</p>
            <div className="conflict-confirm-actions">
              <button
                type="button"
                className="conflict-btn"
                data-testid="conflict-reload-cancel"
                onClick={props.onCancelConfirm}
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                className="conflict-btn conflict-danger"
                data-testid="conflict-reload-confirm"
                disabled={busy}
                onClick={props.onResolveReload}
              >
                {t('conflict.reloadConfirmAction')}
              </button>
            </div>
          </div>
        )}

        {confirming === 'keep' && (
          <div className="conflict-confirm" data-testid="conflict-keep-confirm-box" role="alert">
            <p>{t('conflict.keepConfirmBody')}</p>
            <div className="conflict-confirm-actions">
              <button
                type="button"
                className="conflict-btn"
                data-testid="conflict-keep-cancel"
                onClick={props.onCancelConfirm}
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                className="conflict-btn conflict-danger"
                data-testid="conflict-keep-confirm"
                disabled={busy}
                onClick={props.onResolveKeepMine}
              >
                {t('conflict.keepConfirmAction')}
              </button>
            </div>
          </div>
        )}

        <div className="modal-actions conflict-actions">
          <div className="conflict-exits">
            <button
              type="button"
              className="conflict-btn"
              data-testid="conflict-reload"
              disabled={busy}
              onClick={() => props.onAskConfirm('reload')}
            >
              {t('conflict.reload')}
            </button>
            <button
              type="button"
              className="conflict-btn"
              data-testid="conflict-keep-mine"
              disabled={busy}
              onClick={() => props.onAskConfirm('keep')}
            >
              {t('conflict.keepMine')}
            </button>
            <button
              type="button"
              className="conflict-btn"
              data-testid="conflict-dismiss"
              disabled={busy}
              onClick={props.onDismiss}
            >
              {t('conflict.later')}
            </button>
          </div>
          <button
            type="button"
            className="conflict-submit"
            data-testid="conflict-confirm"
            disabled={disabled}
            title={
              disabled ? t('conflict.confirmDisabledTitle') : t('conflict.confirmEnabledTitle')
            }
            onClick={props.onConfirmMerge}
          >
            {t('conflict.confirmAction')}
          </button>
        </div>
      </div>
    </div>
  );
}
