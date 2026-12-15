/**
 * 侧栏里的更新入口。**没有自动轮询**：所有状态都由用户点「检查更新」开始。
 *
 * 五种可见形态（与 `UpdateState` 对齐）：检查中 / 有新版本 / 下载中（带进度）/
 * 已就绪（重启安装）/ 失败（可重试）。"没有新版本"只留一句安静的小字，不弹窗。
 *
 * macOS 的同一个入口换成「打开下载页」：那一侧不启用 electron-updater（未签名会被
 * Squirrel.Mac 拒绝），由主进程的 GitHub 检查回答"有没有新版"。
 */
import { type JSX, useCallback, useEffect, useState } from 'react';
import { t } from '../../desktop/src/shared/i18n';
import type { UpdateState } from '../../desktop/src/shared/updater';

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

export function UpdatePanel(): JSX.Element {
  const [state, setState] = useState<UpdateState | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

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

  const run = useCallback(async (action: () => Promise<UpdateState>): Promise<void> => {
    setActionError(null);
    try {
      setState(await action());
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    }
  }, []);

  if (state === null) return <div className="update-panel" data-testid="update-panel" />;

  const unsupported = state.kind === 'unsupported';
  const busy = state.kind === 'checking' || state.kind === 'downloading';

  return (
    <div className="update-panel" data-testid="update-panel" aria-live="polite">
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
    </div>
  );
}
