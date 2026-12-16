/**
 * `Ctrl/Cmd+P` 的快速打开浮层（命令面板式，居中）。
 *
 * 数据全部来自主进程：索引里是当前工作区所有 workbook 的相对路径（`/` 分隔），
 * 打开走 `openWorkspaceWorkbook`——与目录树点击是同一条路径（按绝对路径去重）。
 *
 * 这里是**只读**的：匹配与高亮都是纯函数（`shared/quick-open.ts`），面板不写任何文件。
 * 滚动 / ↑↓ / Enter / Esc 都在本组件里处理（App 的全局快捷键在浮层开着时直接让路）。
 */
import {
  type JSX,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { t } from '../../desktop/src/shared/i18n';
import type { WorkspaceIndexEntry, WorkspaceIndexState } from '../../desktop/src/shared/ipc';
import { QUICK_OPEN_VISIBLE_LIMIT, rankQuickOpen } from '../../desktop/src/shared/quick-open';

export interface QuickOpenProps {
  /** 关浮层；调用方负责把焦点还给网格 */
  readonly onClose: () => void;
}

type UiState =
  { readonly kind: 'loading' } | { readonly kind: 'ready'; readonly index: WorkspaceIndexState };

/** 把被匹配的字符包进 `<mark>`：下标来自 `subsequencePositions`，升序且不重复。 */
function highlighted(text: string, positions: readonly number[]): JSX.Element {
  if (positions.length === 0) return <>{text}</>;
  const parts: JSX.Element[] = [];
  let last = 0;
  for (const position of positions) {
    if (position > last) parts.push(<span key={`t-${last}`}>{text.slice(last, position)}</span>);
    parts.push(<mark key={`m-${position}`}>{text.charAt(position)}</mark>);
    last = position + 1;
  }
  if (last < text.length) parts.push(<span key={`t-${last}`}>{text.slice(last)}</span>);
  return <>{parts}</>;
}

export function QuickOpen({ onClose }: QuickOpenProps): JSX.Element {
  const [ui, setUi] = useState<UiState>({ kind: 'loading' });
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  /** 拉一次完整索引（条目本体走这里；推送只给轻量摘要）。 */
  const reload = useCallback(async (): Promise<void> => {
    const index = await window.sheetdown.getWorkspaceIndex();
    setUi({ kind: 'ready', index });
  }, []);

  useEffect(() => {
    let alive = true;
    void window.sheetdown.getWorkspaceIndex().then((index) => {
      if (alive) setUi({ kind: 'ready', index });
    });
    // 索引状态变了（开始重建 / 建好 / 截断）：重拉条目。面板本身是按需打开的，
    // 所以这条订阅只在浮层存在时占用一个监听器。
    const unsubscribe = window.sheetdown.onWorkspaceIndexChanged(() => {
      void reload();
    });
    return () => {
      alive = false;
      unsubscribe();
    };
  }, [reload]);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const entries: readonly WorkspaceIndexEntry[] = ui.kind === 'ready' ? ui.index.entries : [];
  const ranking = useMemo(() => rankQuickOpen(entries, query), [entries, query]);
  const hits = ranking.hits;
  const activeIndex = hits.length === 0 ? -1 : Math.min(active, hits.length - 1);

  // 键盘选中项跟着滚动：列表比卡片长时，别让选中项跑到视野外面。
  useEffect(() => {
    if (activeIndex < 0) return;
    const item = listRef.current?.querySelector<HTMLElement>('[data-active="true"]');
    item?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex]);

  const open = useCallback(
    async (entry: WorkspaceIndexEntry): Promise<void> => {
      if (opening) return;
      setOpening(true);
      setError(null);
      const outcome = await window.sheetdown.openWorkspaceWorkbook(entry.path);
      if (outcome.status === 'ok') {
        onClose();
        return;
      }
      setOpening(false);
      setError(outcome.message);
      // 目录可能刚被删 / 改名：顺手刷新工作区与索引，下一次搜索就是新的真相。
      void window.sheetdown.refreshWorkspace();
      void reload();
    },
    [onClose, opening, reload],
  );

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (hits.length > 0) setActive((current) => Math.min(current + 1, hits.length - 1));
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (hits.length > 0) setActive((current) => Math.max(current - 1, 0));
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      const hit = activeIndex < 0 ? undefined : hits[activeIndex];
      if (hit !== undefined) void open(hit.entry);
    }
  };

  const status = ui.kind === 'ready' ? ui.index.status : 'indexing';
  const truncated = ui.kind === 'ready' ? ui.index.truncated : false;
  const limit = ui.kind === 'ready' ? ui.index.limit : QUICK_OPEN_VISIBLE_LIMIT;
  const hasAny = entries.length > 0;

  let body: JSX.Element;
  if (ui.kind === 'loading' || (status === 'indexing' && !hasAny)) {
    body = (
      <p className="quick-open-message" data-testid="quick-open-indexing">
        {t('quickOpen.indexing')}
      </p>
    );
  } else if (status === 'error') {
    body = (
      <p className="quick-open-error" data-testid="quick-open-error" role="alert">
        {t('quickOpen.indexFailed')}
      </p>
    );
  } else if (!hasAny) {
    body = (
      <p className="quick-open-message" data-testid="quick-open-empty">
        {t('quickOpen.empty')}
      </p>
    );
  } else if (hits.length === 0) {
    body = (
      <p className="quick-open-message" data-testid="quick-open-none">
        {t('quickOpen.noResults')}
      </p>
    );
  } else {
    body = (
      <div className="quick-open-list" ref={listRef} role="listbox" data-testid="quick-open-list">
        {hits.map((hit, index) => (
          <button
            key={hit.entry.path}
            type="button"
            role="option"
            aria-selected={index === activeIndex}
            className="quick-open-item"
            data-testid={`quick-open-item-${index}`}
            data-active={index === activeIndex ? 'true' : 'false'}
            data-quick-open-path={hit.entry.path}
            onMouseDown={(event) => event.preventDefault()}
            onMouseEnter={() => setActive(index)}
            onClick={() => void open(hit.entry)}
          >
            {highlighted(hit.entry.relative, hit.positions)}
          </button>
        ))}
      </div>
    );
  }

  return (
    <div className="modal quick-open-modal" data-testid="quick-open">
      <div
        className="quick-open"
        role="dialog"
        aria-modal="true"
        aria-label={t('quickOpen.aria')}
        onKeyDown={onKeyDown}
      >
        <input
          ref={inputRef}
          className="quick-open-input"
          data-testid="quick-open-input"
          aria-label={t('quickOpen.placeholder')}
          placeholder={t('quickOpen.placeholder')}
          value={query}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => {
            setQuery(event.target.value);
            // 查询一变，字母 / 键盘选中从第一条重新开始。
            setActive(0);
          }}
        />
        {body}
        {error !== null && (
          <p className="quick-open-error" data-testid="quick-open-open-error" role="alert">
            {error}
          </p>
        )}
        <div className="quick-open-footer">
          <span className="quick-open-count" data-testid="quick-open-count">
            {(status === 'ready' || hasAny) && (
              <>
                {t('quickOpen.count', { total: ranking.total })}
                {ranking.total > hits.length &&
                  ` · ${t('quickOpen.showing', { shown: hits.length })}`}
              </>
            )}
          </span>
          <span className="quick-open-notices">
            {status === 'indexing' && (
              <span data-testid="quick-open-indexing-notice">{t('quickOpen.indexing')}</span>
            )}
            {truncated && (
              <span data-testid="quick-open-truncated">{t('quickOpen.truncated', { limit })}</span>
            )}
          </span>
          <span className="quick-open-hint" data-testid="quick-open-hint">
            {t('quickOpen.hint')}
          </span>
        </div>
      </div>
    </div>
  );
}
