/**
 * 设置页（v1）。
 *
 * 只放三件事：自动保存开关、主题（跟随系统 / 浅色 / 深色）、界面语言（与原生菜单同一份状态），
 * 以及只读的版本号与工作区路径。
 * 可改项都**当场生效**：主进程写内存 + 原子写 `userData/settings.json`，再返回最新事实；
 * 这里不自己推断"另存一份设置"，也不缓存与主进程不一致的值。
 *
 * 语言 / 主题走与原生菜单同一条路径：重建原生菜单的勾选、推给所有窗口、写 `settings.json`，
 * 所以菜单与设置页不会出现两套状态。主题只作用于外壳——深色模式不改表格颜色，屏幕色就是文件色。
 *
 * 纯视图：不碰文件、不 import `node:*`。关闭由调用方负责把焦点还给网格。
 */
import { type JSX, useCallback, useEffect, useRef, useState } from 'react';
import { type Locale, t } from '../../desktop/src/shared/i18n';
import type { SettingsSnapshot } from '../../desktop/src/shared/ipc';
import type { ThemePreference } from '../../desktop/src/shared/theme';

export interface SettingsDialogProps {
  /** 关闭设置页；调用方负责把焦点还给网格 */
  readonly onClose: () => void;
  /** 「键盘快捷键一览」入口：打开快捷键浮层（设置页先收起） */
  readonly onOpenShortcuts: () => void;
}

function messageOf(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

export function SettingsDialog({ onClose, onOpenShortcuts }: SettingsDialogProps): JSX.Element {
  const [prefs, setPrefs] = useState<SettingsSnapshot | null>(null);
  const [workspace, setWorkspace] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let alive = true;
    void Promise.all([window.sheetdown.getSettings(), window.sheetdown.getWorkspace()]).then(
      ([settings, state]) => {
        if (!alive) return;
        setPrefs(settings);
        setWorkspace(state.path);
      },
      (reason: unknown) => {
        if (alive) setError(messageOf(reason));
      },
    );
    return () => {
      alive = false;
    };
  }, []);

  // 打开时把键盘焦点收进浮层；关闭时由调用方还给网格。
  useEffect(() => {
    cardRef.current?.focus();
  }, []);

  // 原生菜单里改了主题而设置页还开着：单选跟着主进程事实走，不出现两套状态。
  useEffect(() => {
    return window.sheetdown.onThemeChanged((theme) => {
      setPrefs((current) => (current === null ? current : { ...current, theme }));
    });
  }, []);

  const changeAutoSave = useCallback(
    async (enabled: boolean): Promise<void> => {
      if (busy) return;
      setBusy(true);
      setError(null);
      try {
        setPrefs(await window.sheetdown.setAutoSave(enabled));
      } catch (reason) {
        setError(messageOf(reason));
      } finally {
        setBusy(false);
      }
    },
    [busy],
  );

  const changeTheme = useCallback(
    async (theme: ThemePreference): Promise<void> => {
      if (busy) return;
      setBusy(true);
      setError(null);
      try {
        setPrefs(await window.sheetdown.setTheme(theme));
      } catch (reason) {
        setError(messageOf(reason));
      } finally {
        setBusy(false);
      }
    },
    [busy],
  );

  const changeLocale = useCallback(
    async (locale: Locale): Promise<void> => {
      if (busy) return;
      setBusy(true);
      setError(null);
      try {
        setPrefs(await window.sheetdown.setLocale(locale));
      } catch (reason) {
        setError(messageOf(reason));
      } finally {
        setBusy(false);
      }
    },
    [busy],
  );

  return (
    <div
      className="modal"
      data-testid="settings-dialog"
      role="dialog"
      aria-modal="true"
      aria-label={t('settings.aria')}
    >
      <div className="modal-card settings-card" ref={cardRef} tabIndex={-1}>
        <h2>{t('settings.title')}</h2>
        {prefs === null ? (
          <p className="hint" data-testid="settings-loading">
            {t('common.ellipsis')}
          </p>
        ) : (
          <>
            <label className="settings-row settings-toggle">
              <span className="settings-label">{t('settings.autoSave')}</span>
              <input
                type="checkbox"
                data-testid="settings-auto-save"
                checked={prefs.autoSave}
                disabled={busy}
                onChange={(event) => void changeAutoSave(event.target.checked)}
              />
              <span className="settings-hint">{t('settings.autoSaveHint')}</span>
            </label>

            <div
              className="settings-row settings-row-wrap"
              role="radiogroup"
              aria-label={t('settings.theme')}
              data-testid="settings-theme"
            >
              <span className="settings-label">{t('settings.theme')}</span>
              <label className="settings-radio">
                <input
                  type="radio"
                  name="settings-theme"
                  data-testid="settings-theme-system"
                  checked={prefs.theme === 'system'}
                  disabled={busy}
                  onChange={() => void changeTheme('system')}
                />
                <span>{t('menu.themeSystem')}</span>
              </label>
              <label className="settings-radio">
                <input
                  type="radio"
                  name="settings-theme"
                  data-testid="settings-theme-light"
                  checked={prefs.theme === 'light'}
                  disabled={busy}
                  onChange={() => void changeTheme('light')}
                />
                <span>{t('menu.themeLight')}</span>
              </label>
              <label className="settings-radio">
                <input
                  type="radio"
                  name="settings-theme"
                  data-testid="settings-theme-dark"
                  checked={prefs.theme === 'dark'}
                  disabled={busy}
                  onChange={() => void changeTheme('dark')}
                />
                <span>{t('menu.themeDark')}</span>
              </label>
              <span className="settings-hint" data-testid="settings-theme-hint">
                {t('settings.themeHint')}
              </span>
            </div>

            <div
              className="settings-row"
              role="radiogroup"
              aria-label={t('settings.language')}
              data-testid="settings-language"
            >
              <span className="settings-label">{t('settings.language')}</span>
              <label className="settings-radio">
                <input
                  type="radio"
                  name="settings-locale"
                  data-testid="settings-locale-zh-CN"
                  checked={prefs.locale === 'zh-CN'}
                  disabled={busy}
                  onChange={() => void changeLocale('zh-CN')}
                />
                <span>{t('menu.langZh')}</span>
              </label>
              <label className="settings-radio">
                <input
                  type="radio"
                  name="settings-locale"
                  data-testid="settings-locale-en"
                  checked={prefs.locale === 'en'}
                  disabled={busy}
                  onChange={() => void changeLocale('en')}
                />
                <span>{t('menu.langEn')}</span>
              </label>
            </div>

            <dl className="settings-facts">
              <div>
                <dt>{t('settings.version')}</dt>
                <dd data-testid="settings-version">{prefs.version}</dd>
              </div>
              <div>
                <dt>{t('settings.workspace')}</dt>
                <dd data-testid="settings-workspace">
                  {workspace === null ? t('settings.workspaceNone') : workspace}
                </dd>
              </div>
            </dl>

            <button
              type="button"
              className="settings-link"
              data-testid="settings-shortcuts"
              onClick={onOpenShortcuts}
            >
              {t('settings.shortcuts')}
            </button>
          </>
        )}

        {error !== null && (
          <p className="modal-error" data-testid="settings-error" role="alert">
            {error}
          </p>
        )}

        <div className="modal-actions">
          <button type="button" data-testid="settings-close" onClick={onClose}>
            {t('settings.close')}
          </button>
        </div>
      </div>
    </div>
  );
}
