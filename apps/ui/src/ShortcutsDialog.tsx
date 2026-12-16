/**
 * 键盘快捷键一览（`F1` 打开）。
 *
 * 表格**从命令元数据生成**（`src/shortcuts.ts` → `apps/desktop/src/shared/commands.ts`），
 * 这里不写任何一条 id / 按键 / 标题。分组、排序、显示写法都在纯函数里，单测直接跑。
 *
 * 没有快捷键的命令不出现；搜索框按标题（当前语言）/ 按键 / 命令 id 过滤，空分组自动去掉。
 * 纯视图：不写盘、不产生事务。关闭由调用方负责把焦点还给网格。
 */
import { type JSX, useEffect, useRef, useState } from 'react';
import { t } from '../../desktop/src/shared/i18n';
import { filterShortcutSections, SHORTCUT_GROUP_KEYS, shortcutSections } from './shortcuts';

export interface ShortcutsDialogProps {
  /** 关闭浮层；调用方负责把焦点还给网格 */
  readonly onClose: () => void;
}

export function ShortcutsDialog({ onClose }: ShortcutsDialogProps): JSX.Element {
  const [query, setQuery] = useState('');
  const searchRef = useRef<HTMLInputElement | null>(null);
  // 每次渲染按当前语言重新取标题：切换语言时列表立刻跟着变，不缓存旧词表。
  const sections = filterShortcutSections(shortcutSections(), query);

  useEffect(() => {
    searchRef.current?.focus();
  }, []);

  return (
    <div
      className="modal"
      data-testid="shortcuts-dialog"
      role="dialog"
      aria-modal="true"
      aria-label={t('shortcuts.aria')}
    >
      <div className="modal-card shortcuts-card">
        <h2>{t('shortcuts.title')}</h2>
        <input
          ref={searchRef}
          className="shortcuts-search"
          type="search"
          data-testid="shortcuts-search"
          aria-label={t('shortcuts.searchPlaceholder')}
          placeholder={t('shortcuts.searchPlaceholder')}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <div className="shortcuts-groups" data-testid="shortcuts-groups">
          {sections.length === 0 ? (
            <p className="hint" data-testid="shortcuts-empty">
              {t('shortcuts.empty')}
            </p>
          ) : (
            sections.map((section) => (
              <section
                key={section.group}
                className="shortcuts-group"
                data-testid={`shortcuts-group-${section.group}`}
              >
                <h3>{t(SHORTCUT_GROUP_KEYS[section.group])}</h3>
                <ul>
                  {section.entries.map((entry) => (
                    <li key={entry.id} data-testid={`shortcut-${entry.id}`}>
                      <span className="shortcut-title">{t(entry.titleKey)}</span>
                      <kbd className="shortcut-key" data-testid={`shortcut-key-${entry.id}`}>
                        {entry.display}
                      </kbd>
                    </li>
                  ))}
                </ul>
              </section>
            ))
          )}
        </div>
        <div className="modal-actions">
          <button type="button" data-testid="shortcuts-close" onClick={onClose}>
            {t('shortcuts.close')}
          </button>
        </div>
      </div>
    </div>
  );
}
