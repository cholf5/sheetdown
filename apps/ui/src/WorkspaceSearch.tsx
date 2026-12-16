/**
 * `Ctrl/Cmd+Shift+F`：跨 workbook 内容搜索（值 + 公式）。
 *
 * 面板只做三件事：防抖发请求、把命中画出来、点一条跳过去。搜索本身在主进程
 * （`main/workspace-search.ts`）——渲染层不读文件、不解析 TSV。
 *
 * **调度与取消**：
 * - 输入 / 选项变化后 250ms 才发请求（`WORKSPACE_SEARCH_DEBOUNCE_MS`）；
 * - 每次请求带一个随机 `requestId`；新请求一发起就取消上一个，面板只认当前 id 的推送与结论；
 * - 关面板 / 清空关键字也取消；被取消的结论不带部分结果，不会污染下一次搜索。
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
import type {
  WorkspaceSearchHit,
  WorkspaceSearchProgress,
  WorkspaceSearchSkippedFile,
} from '../../desktop/src/shared/ipc';
import {
  WORKSPACE_SEARCH_DEBOUNCE_MS,
  WORKSPACE_SEARCH_FILE_SIZE_LIMIT,
  WORKSPACE_SEARCH_LIMIT,
} from '../../desktop/src/shared/workspace-search';

export interface WorkspaceSearchProps {
  /** 关面板；调用方负责把焦点还给网格 */
  readonly onClose: () => void;
  /** 打开一条命中并跳到对应 sheet / 格子；成功返回 `null`，失败返回一句人话 */
  readonly onOpenHit: (hit: WorkspaceSearchHit) => Promise<string | null>;
}

type Phase = 'idle' | 'searching' | 'done' | 'error';

interface SearchMeta {
  readonly total: number;
  readonly limit: number;
  readonly truncated: boolean;
  readonly scanTruncated: boolean;
  readonly scanLimit: number;
  readonly scannedWorkbooks: number;
  readonly skipped: readonly WorkspaceSearchSkippedFile[];
}

const EMPTY_META: SearchMeta = {
  total: 0,
  limit: WORKSPACE_SEARCH_LIMIT,
  truncated: false,
  scanTruncated: false,
  scanLimit: 0,
  scannedWorkbooks: 0,
  skipped: [],
};

function requestIdOf(): string {
  // 跨窗口唯一：两个窗口的面板各自从 1 开始数会打架。
  return globalThis.crypto.randomUUID();
}

/** 把片段里的高亮范围画成 `<mark>`；范围由主进程算好，这里不重新匹配。 */
function Snippet({ hit }: { readonly hit: WorkspaceSearchHit }): JSX.Element {
  const start = Math.max(0, Math.min(hit.snippetMatchStart, hit.snippet.length));
  const end = Math.max(start, Math.min(start + hit.snippetMatchLength, hit.snippet.length));
  return (
    <>
      {hit.snippet.slice(0, start)}
      <mark>{hit.snippet.slice(start, end)}</mark>
      {hit.snippet.slice(end)}
    </>
  );
}

/** 跳过文件的人话：`workbook/sheet/data.tsv · 超过 16 MB`。 */
function skippedText(file: WorkspaceSearchSkippedFile): string {
  const reason =
    file.reason === 'too-large'
      ? t('workspaceSearch.skippedTooLarge', {
          size: Math.round(WORKSPACE_SEARCH_FILE_SIZE_LIMIT / (1024 * 1024)),
        })
      : t('workspaceSearch.skippedUnreadable');
  return `${file.workbookRelative}/${file.sheet}/${file.file} · ${reason}`;
}

export function WorkspaceSearch({ onClose, onOpenHit }: WorkspaceSearchProps): JSX.Element {
  const [query, setQuery] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeCell, setWholeCell] = useState(false);
  const [phase, setPhase] = useState<Phase>('idle');
  const [hits, setHits] = useState<readonly WorkspaceSearchHit[]>([]);
  const [meta, setMeta] = useState<SearchMeta>(EMPTY_META);
  const [error, setError] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  const [opening, setOpening] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  /** 当前请求 id；推送与结论只认它。 */
  const currentIdRef = useRef<string | null>(null);
  /** 已经落定（拿到最终结论）的请求 id：迟到的推送不能再追加到列表里。 */
  const finalizedRef = useRef<string | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // 主进程按批推命中：只接当前请求、且还没落定的那些。
  useEffect(() => {
    return window.sheetdown.onWorkspaceSearchProgress((progress: WorkspaceSearchProgress) => {
      if (progress.requestId !== currentIdRef.current) return;
      if (progress.requestId === finalizedRef.current) return;
      if (progress.hits.length === 0) return;
      setHits((current) => current.concat(progress.hits));
    });
  }, []);

  // 防抖 + 取消：每次输入 / 选项变化都清掉旧计时器、取消旧请求，停 250ms 再发新的。
  useEffect(() => {
    const trimmed = query.trim();
    if (trimmed === '') {
      setPhase('idle');
      setHits([]);
      setMeta(EMPTY_META);
      setError(null);
      setActive(0);
      return;
    }

    setPhase('searching');
    setHits([]);
    setMeta(EMPTY_META);
    setError(null);
    setActive(0);
    finalizedRef.current = null;

    const timer = setTimeout(() => {
      const requestId = requestIdOf();
      currentIdRef.current = requestId;
      void window.sheetdown
        .searchWorkspace({ requestId, query, caseSensitive, wholeCell })
        .then((result) => {
          if (currentIdRef.current !== requestId) return;
          finalizedRef.current = requestId;
          if (result.status === 'canceled') return;
          if (result.status === 'ok') {
            setHits(result.hits);
            setMeta({
              total: result.total,
              limit: result.limit,
              truncated: result.truncated,
              scanTruncated: result.scanTruncated,
              scanLimit: result.scanLimit,
              scannedWorkbooks: result.scannedWorkbooks,
              skipped: result.skipped,
            });
            setPhase('done');
            return;
          }
          setHits([]);
          setMeta(EMPTY_META);
          setError(result.message ?? t('workspaceSearch.error'));
          setPhase('error');
        })
        .catch((reason: unknown) => {
          if (currentIdRef.current !== requestId) return;
          finalizedRef.current = requestId;
          setHits([]);
          setMeta(EMPTY_META);
          setError(reason instanceof Error ? reason.message : String(reason));
          setPhase('error');
        });
    }, WORKSPACE_SEARCH_DEBOUNCE_MS);

    return () => {
      clearTimeout(timer);
      const id = currentIdRef.current;
      currentIdRef.current = null;
      if (id !== null) void window.sheetdown.cancelWorkspaceSearch(id);
    };
  }, [query, caseSensitive, wholeCell]);

  const activeIndex = hits.length === 0 ? -1 : Math.min(active, hits.length - 1);

  /** React key 用坐标 + 出现次序；重复坐标（坏 formula.tsv）也不会撞 key。 */
  const keyedHits = useMemo(() => {
    const seen = new Map<string, number>();
    return hits.map((hit) => {
      const base = `${hit.workbookPath}:${hit.sheet}:${hit.row}:${hit.column}:${hit.kind}`;
      const occurrence = seen.get(base) ?? 0;
      seen.set(base, occurrence + 1);
      return { hit, key: `${base}#${occurrence}` };
    });
  }, [hits]);

  useEffect(() => {
    if (activeIndex < 0) return;
    listRef.current?.querySelector<HTMLElement>('[data-active="true"]')?.scrollIntoView({
      block: 'nearest',
    });
  }, [activeIndex]);

  const open = useCallback(
    async (hit: WorkspaceSearchHit): Promise<void> => {
      if (opening) return;
      setOpening(true);
      setError(null);
      const message = await onOpenHit(hit);
      if (message !== null) {
        setError(message);
        setOpening(false);
      }
    },
    [onOpenHit, opening],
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
      if (hit !== undefined) void open(hit);
    }
  };

  let body: JSX.Element;
  if (phase === 'idle') {
    body = (
      <p className="quick-open-message" data-testid="workspace-search-idle">
        {t('workspaceSearch.idle')}
      </p>
    );
  } else if (phase === 'error') {
    body = (
      <p className="quick-open-error" data-testid="workspace-search-error" role="alert">
        {error ?? t('workspaceSearch.error')}
      </p>
    );
  } else if (phase === 'searching' && hits.length === 0) {
    body = (
      <p className="quick-open-message" data-testid="workspace-search-searching">
        {t('workspaceSearch.searching')}
      </p>
    );
  } else if (phase === 'done' && meta.scannedWorkbooks === 0) {
    body = (
      <p className="quick-open-message" data-testid="workspace-search-empty-workspace">
        {t('workspaceSearch.emptyWorkspace')}
      </p>
    );
  } else if (hits.length === 0) {
    body = (
      <p className="quick-open-message" data-testid="workspace-search-none">
        {t('workspaceSearch.none')}
      </p>
    );
  } else {
    body = (
      <div
        className="workspace-search-list"
        ref={listRef}
        role="listbox"
        data-testid="workspace-search-list"
      >
        {keyedHits.map(({ hit, key }, index) => (
          <button
            key={key}
            type="button"
            role="option"
            aria-selected={index === activeIndex}
            aria-label={t('workspaceSearch.resultAria', {
              workbook: hit.workbookRelative,
              sheet: hit.sheet,
              coordinate: hit.coordinate,
            })}
            className="workspace-search-hit"
            data-testid={`workspace-search-hit-${index}`}
            data-active={index === activeIndex ? 'true' : 'false'}
            data-search-path={hit.workbookPath}
            data-search-sheet={hit.sheet}
            data-search-coordinate={hit.coordinate}
            data-search-kind={hit.kind}
            onMouseDown={(event) => event.preventDefault()}
            onMouseEnter={() => setActive(index)}
            onClick={() => void open(hit)}
          >
            <span className="workspace-search-location">
              <span className="workspace-search-path">{hit.workbookRelative}</span>
              <span className="workspace-search-sep">·</span>
              <span className="workspace-search-sheet">{hit.sheet}</span>
              <span className="workspace-search-sep">·</span>
              <span className="workspace-search-coord">{hit.coordinate}</span>
              <span className="workspace-search-kind">
                {t(
                  hit.kind === 'formula'
                    ? 'workspaceSearch.kindFormula'
                    : 'workspaceSearch.kindValue',
                )}
              </span>
            </span>
            <span className="workspace-search-snippet">
              <Snippet hit={hit} />
            </span>
          </button>
        ))}
      </div>
    );
  }

  const showCount = phase === 'done' && hits.length > 0;
  const skippedVisible = meta.skipped.slice(0, 6);

  return (
    <div className="modal workspace-search-modal" data-testid="workspace-search">
      <div
        className="workspace-search"
        role="dialog"
        aria-modal="true"
        aria-label={t('workspaceSearch.aria')}
        onKeyDown={onKeyDown}
      >
        <input
          ref={inputRef}
          className="workspace-search-input"
          data-testid="workspace-search-input"
          aria-label={t('workspaceSearch.placeholder')}
          placeholder={t('workspaceSearch.placeholder')}
          value={query}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => setQuery(event.target.value)}
        />
        <div className="workspace-search-options">
          <label>
            <input
              type="checkbox"
              data-testid="workspace-search-case"
              checked={caseSensitive}
              onChange={(event) => setCaseSensitive(event.target.checked)}
            />
            {t('workspaceSearch.caseSensitive')}
          </label>
          <label>
            <input
              type="checkbox"
              data-testid="workspace-search-whole"
              checked={wholeCell}
              onChange={(event) => setWholeCell(event.target.checked)}
            />
            {t('workspaceSearch.wholeCell')}
          </label>
        </div>
        {body}
        <div className="workspace-search-notices">
          {meta.truncated && (
            <p data-testid="workspace-search-truncated">
              {t('workspaceSearch.truncated', { limit: meta.limit })}
            </p>
          )}
          {meta.scanTruncated && (
            <p data-testid="workspace-search-scan-truncated">
              {t('workspaceSearch.scanTruncated', { limit: meta.scanLimit })}
            </p>
          )}
          {meta.skipped.length > 0 && (
            <div data-testid="workspace-search-skipped">
              <p>{t('workspaceSearch.skipped', { count: meta.skipped.length })}</p>
              <ul>
                {skippedVisible.map((file) => (
                  <li key={`${file.workbookRelative}/${file.sheet}/${file.file}`}>
                    {skippedText(file)}
                  </li>
                ))}
                {meta.skipped.length > skippedVisible.length && (
                  <li>
                    {t('workspaceSearch.skippedMore', {
                      count: meta.skipped.length - skippedVisible.length,
                    })}
                  </li>
                )}
              </ul>
            </div>
          )}
        </div>
        {error !== null && phase !== 'error' && (
          <p className="quick-open-error" data-testid="workspace-search-open-error" role="alert">
            {error}
          </p>
        )}
        <div className="quick-open-footer">
          <span className="quick-open-count" data-testid="workspace-search-count">
            {showCount && hits.length > 0 && t('workspaceSearch.count', { total: hits.length })}
          </span>
          <span className="workspace-search-disk-note" data-testid="workspace-search-disk-note">
            {t('workspaceSearch.diskNote')}
          </span>
          <span className="quick-open-hint" data-testid="workspace-search-hint">
            {t('workspaceSearch.hint')}
          </span>
        </div>
        <button
          type="button"
          className="workspace-search-close"
          data-testid="workspace-search-close"
          aria-label={t('workspaceSearch.hint')}
          onClick={onClose}
        >
          ×
        </button>
      </div>
    </div>
  );
}
