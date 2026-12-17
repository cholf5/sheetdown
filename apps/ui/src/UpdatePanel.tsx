/**
 * 侧栏里的更新入口。**没有自动轮询**：所有状态都由用户点「检查更新」开始。
 *
 * 五种可见形态（与 `UpdateState` 对齐）：检查中 / 有新版本 / 下载中（带进度）/
 * 已就绪（立即重启安装）/ 失败（可重试）。"没有新版本"只留一句安静的小字，不弹窗。
 *
 * 有新版（available / downloading / ready）时，面板最上方先给更新说明摘要（前 3 行、最多
 * 2000 字符）与「查看全文」；全文弹窗可滚动、可复制。更新源没给 notes 就显示
 * 「本次更新没有提供说明」，绝不编一句。重启安装前的脏闸在主进程（所有标签三选一）。
 *
 * macOS 的同一个入口换成「打开下载页」：那一侧不启用 electron-updater（未签名会被
 * Squirrel.Mac 拒绝），由主进程的 GitHub 检查回答"有没有新版"。
 */
import { type JSX, useCallback, useEffect, useRef, useState } from 'react';
import { t } from '../../desktop/src/shared/i18n';
import { summarizeReleaseNotes, type UpdateState } from '../../desktop/src/shared/updater';

function humanBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'] as const;
  const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** exponent;
  return `${value >= 10 || exponent === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[exponent]}`;
}

const UNSUPPORTED_KEYS = {
  'not-packaged': 'update.unsupportedNotPackaged',
  'linux-not-appimage': 'update.unsupportedLinuxNotAppImage',
  'unsupported-platform': 'update.unsupportedPlatform',
} as const;

type CopyState = 'idle' | 'copied' | 'failed';

/**
 * 哪些状态带更新说明：有新版 / 下载中 / 已就绪。
 * `undefined` = 这个状态不显示说明区块；`null` = 这次更新没有提供说明。
 * 对注入 / 旧形状缺字段容错：非字符串一律按 `null`（显示"没有提供说明"）。
 */
function releaseNotesOf(state: UpdateState): string | null | undefined {
  if (state.kind !== 'available' && state.kind !== 'downloading' && state.kind !== 'ready') {
    return undefined;
  }
  const raw = (state as { releaseNotes?: unknown }).releaseNotes;
  if (typeof raw !== 'string') return null;
  return raw.trim() === '' ? null : raw;
}

export function UpdatePanel(): JSX.Element {
  const [state, setState] = useState<UpdateState | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notesOpen, setNotesOpen] = useState(false);
  const [copyState, setCopyState] = useState<CopyState>('idle');
  const viewNotesRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    let alive = true;
    const unsubscribe = window.sheetdown.onUpdateStateChanged((next) => {
      if (alive) setState(next);
    });
    void window.sheetdown
      .getUpdateState()
      .then((next) => {
        if (alive) setState(next);
      })
      .catch((error: unknown) => {
        if (alive) setActionError(error instanceof Error ? error.message : String(error));
      });
    return () => {
      alive = false;
      unsubscribe();
    };
  }, []);

  const notes = state === null ? undefined : releaseNotesOf(state);
  const notesSummary = notes === undefined || notes === null ? null : summarizeReleaseNotes(notes);

  // 状态切走 / notes 消失时收起全文弹窗，避免弹窗里留着上一版的说明。
  useEffect(() => {
    if (notes === undefined || notes === null) {
      setNotesOpen(false);
      setCopyState('idle');
    }
  }, [notes]);

  const closeNotes = useCallback((): void => {
    setNotesOpen(false);
    setCopyState('idle');
    // 等 React 卸掉弹窗后，把焦点还给「查看全文」按钮。
    setTimeout(() => viewNotesRef.current?.focus(), 0);
  }, []);

  useEffect(() => {
    if (!notesOpen) return undefined;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      setNotesOpen(false);
      setCopyState('idle');
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [notesOpen]);

  const run = useCallback(async (action: () => Promise<UpdateState>): Promise<void> => {
    setActionError(null);
    try {
      setState(await action());
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    }
  }, []);

  const copyNotes = useCallback(async (text: string): Promise<void> => {
    try {
      const ok = await window.sheetdown.copyText(text);
      setCopyState(ok ? 'copied' : 'failed');
    } catch {
      setCopyState('failed');
    }
  }, []);

  if (state === null) return <div className="update-panel" data-testid="update-panel" />;

  const unsupported = state.kind === 'unsupported';
  const busy = state.kind === 'checking' || state.kind === 'downloading';
  const version =
    state.kind === 'available' || state.kind === 'downloading' || state.kind === 'ready'
      ? state.version
      : null;

  return (
    <div className="update-panel" data-testid="update-panel" aria-live="polite">
      {notes !== undefined && (
        <div className="update-notes" data-testid="update-notes">
          {notesSummary === null || notesSummary.summary === '' ? (
            <p className="update-note" data-testid="update-notes-empty">
              {t('update.notesEmpty')}
            </p>
          ) : (
            <>
              <p
                className="update-notes-summary"
                data-testid="update-notes-summary"
              >{`${notesSummary.summary}${notesSummary.truncated ? '…' : ''}`}</p>
              <button
                ref={viewNotesRef}
                type="button"
                className="ghost-btn"
                data-testid="update-notes-view"
                onClick={() => {
                  setCopyState('idle');
                  setNotesOpen(true);
                }}
              >
                {t('update.viewNotes')}
              </button>
            </>
          )}
        </div>
      )}

      {state.kind === 'unsupported' && (
        <p className="update-note" data-testid="update-unsupported">
          {t(UNSUPPORTED_KEYS[state.reason])}
        </p>
      )}

      {!unsupported && (state.kind === 'idle' || state.kind === 'none') && (
        <>
          <button
            type="button"
            className="ghost-btn"
            data-testid="update-check"
            disabled={busy}
            onClick={() => void run(() => window.sheetdown.checkForUpdates())}
          >
            {t('update.check')}
          </button>
          {state.kind === 'none' && (
            <p className="update-note" data-testid="update-none">
              {t('update.none')}
            </p>
          )}
        </>
      )}

      {state.kind === 'checking' && (
        <button type="button" className="ghost-btn" data-testid="update-check" disabled>
          {t('update.checking')}
        </button>
      )}

      {state.kind === 'available' && (
        <>
          <p className="update-title" data-testid="update-available">
            {t('update.available', { version: state.version })}
          </p>
          {state.mode === 'auto' ? (
            <button
              type="button"
              className="ghost-btn"
              data-testid="update-download"
              onClick={() => void run(() => window.sheetdown.downloadUpdate())}
            >
              {t('update.download')}
            </button>
          ) : (
            <button
              type="button"
              className="ghost-btn"
              data-testid="update-open-release"
              disabled={state.releaseUrl === null}
              onClick={() => void run(() => window.sheetdown.openUpdateReleasePage())}
            >
              {t('update.openRelease')}
            </button>
          )}
          <p className="update-note">
            {state.mode === 'auto' ? t('update.noteAuto') : t('update.noteManual')}
          </p>
        </>
      )}

      {state.kind === 'downloading' && (
        <>
          <p className="update-title">{t('update.downloading', { version: state.version })}</p>
          <div
            className="update-progress"
            data-testid="update-progress"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(state.progress.percent)}
          >
            <span style={{ width: `${Math.max(0, Math.min(100, state.progress.percent))}%` }} />
          </div>
          <p className="update-note" data-testid="update-progress-text">
            {Math.round(state.progress.percent)}% · {humanBytes(state.progress.transferred)} /{' '}
            {humanBytes(state.progress.total)} · {humanBytes(state.progress.bytesPerSecond)}/s
          </p>
        </>
      )}

      {state.kind === 'ready' && (
        <>
          <p className="update-title" data-testid="update-ready">
            {t('update.ready', { version: state.version })}
          </p>
          <button
            type="button"
            className="ghost-btn"
            data-testid="update-install"
            onClick={() => void run(() => window.sheetdown.installUpdate())}
          >
            {t('update.install')}
          </button>
          <p className="update-note">{t('update.noteInstall')}</p>
        </>
      )}

      {state.kind === 'error' && (
        <>
          <p className="update-error" data-testid="update-error" role="alert">
            {state.message}
          </p>
          <button
            type="button"
            className="ghost-btn"
            data-testid="update-retry"
            onClick={() => void run(() => window.sheetdown.checkForUpdates())}
          >
            {t('update.retry')}
          </button>
        </>
      )}

      {actionError !== null && (
        <p className="update-error" data-testid="update-action-error" role="alert">
          {actionError}
        </p>
      )}

      {notesOpen && notes !== null && notes !== undefined && (
        <div
          className="modal"
          data-testid="update-notes-dialog"
          role="dialog"
          aria-modal="true"
          aria-label={t('update.notesTitle')}
        >
          <div className="modal-card modal-card-wide update-notes-card">
            <h2>{t('update.notesTitle')}</h2>
            {version !== null && (
              <p className="modal-source">{t('update.notesVersion', { version })}</p>
            )}
            <pre className="update-notes-full" data-testid="update-notes-full">
              {notes}
            </pre>
            <div className="modal-actions">
              <button
                type="button"
                data-testid="update-notes-copy"
                onClick={() => void copyNotes(notes)}
              >
                {copyState === 'copied'
                  ? t('update.notesCopied')
                  : copyState === 'failed'
                    ? t('update.notesCopyFailed')
                    : t('update.copyNotes')}
              </button>
              <button type="button" data-testid="update-notes-close" onClick={closeNotes}>
                {t('update.closeNotes')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
