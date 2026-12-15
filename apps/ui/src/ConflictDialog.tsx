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
      <span className="conflict-side-title">{side === 'ours' ? '取我的' : '取对方的'}</span>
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
      aria-label="保存冲突"
    >
      <div className="modal-card conflict-card">
        <h2>保存冲突：{total} 处需要选边</h2>
        <p className="conflict-intro" data-testid="conflict-intro">
          磁盘上的文件在你打开之后被改过，而这些地方你也改了。<strong>一个字节都还没有写</strong>
          ：逐项选完才能提交，没有默认边。
        </p>

        <div className="conflict-quick">
          <button
            type="button"
            className="conflict-btn"
            data-testid="conflict-all-ours"
            disabled={busy}
            onClick={() => props.onAll('ours')}
          >
            全部取我的
          </button>
          <button
            type="button"
            className="conflict-btn"
            data-testid="conflict-all-theirs"
            disabled={busy}
            onClick={() => props.onAll('theirs')}
          >
            全部取对方的
          </button>
          <span className="conflict-progress" data-testid="conflict-progress">
            已选 {chosen} / {total}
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
              {item.whole && (
                <p className="conflict-whole">
                  目录级冲突：整张表按选中的一边取，不逐行 / 逐条混着拼。
                </p>
              )}
              <details className="conflict-base">
                <summary>基线（base）对比</summary>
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
            <p>重新加载会丢掉本地这些改动，磁盘上的文件一个字节都不会变。确定吗？</p>
            <div className="conflict-confirm-actions">
              <button
                type="button"
                className="conflict-btn"
                data-testid="conflict-reload-cancel"
                onClick={props.onCancelConfirm}
              >
                取消
              </button>
              <button
                type="button"
                className="conflict-btn conflict-danger"
                data-testid="conflict-reload-confirm"
                disabled={busy}
                onClick={props.onResolveReload}
              >
                确定重新加载（丢弃本地）
              </button>
            </div>
          </div>
        )}

        {confirming === 'keep' && (
          <div className="conflict-confirm" data-testid="conflict-keep-confirm-box" role="alert">
            <p>
              保留本地会用你改过的地方覆盖磁盘（没改过的部分仍是磁盘上的）。覆盖之后回不去。
              确定吗？
            </p>
            <div className="conflict-confirm-actions">
              <button
                type="button"
                className="conflict-btn"
                data-testid="conflict-keep-cancel"
                onClick={props.onCancelConfirm}
              >
                取消
              </button>
              <button
                type="button"
                className="conflict-btn conflict-danger"
                data-testid="conflict-keep-confirm"
                disabled={busy}
                onClick={props.onResolveKeepMine}
              >
                确定覆盖磁盘（保留本地）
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
              重新加载（丢弃本地）
            </button>
            <button
              type="button"
              className="conflict-btn"
              data-testid="conflict-keep-mine"
              disabled={busy}
              onClick={() => props.onAskConfirm('keep')}
            >
              保留本地（覆盖磁盘）
            </button>
            <button
              type="button"
              className="conflict-btn"
              data-testid="conflict-dismiss"
              disabled={busy}
              onClick={props.onDismiss}
            >
              稍后再说
            </button>
          </div>
          <button
            type="button"
            className="conflict-submit"
            data-testid="conflict-confirm"
            disabled={disabled}
            title={disabled ? '还有冲突没有选边（或盘上那份读不全）' : '按选中的边调和，然后保存'}
            onClick={props.onConfirmMerge}
          >
            确认并保存
          </button>
        </div>
      </div>
    </div>
  );
}
