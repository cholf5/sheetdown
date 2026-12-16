/**
 * 侧栏的工作区目录树（只读）。
 *
 * 数据全部来自主进程：这里不碰 fs，也不认识 `index.sd`——节点上已经带着 `isWorkbook`。
 * 界面只负责"哪几层展开了 / 每个目录读到什么"；刷新、监听、打开 workbook 都在主进程。
 *
 * 懒加载：根目录的子项随 `getWorkspace()` 一次拿来；点开目录才请求下一层。磁盘变化由主进程
 * `fs.watch` 推 `workspaceChanged`，这里只重读**已经展开**的那几层，不会把整棵树扫一遍。
 */
import { type JSX, type MouseEvent, useCallback, useEffect, useRef, useState } from 'react';
import { t } from '../../desktop/src/shared/i18n';
import type { WorkspaceNode, WorkspaceState } from '../../desktop/src/shared/ipc';

type ChildrenEntry =
  | { readonly status: 'loading' }
  | { readonly status: 'ok'; readonly nodes: readonly WorkspaceNode[] }
  | { readonly status: 'error'; readonly message: string };

interface ContextMenuState {
  readonly x: number;
  readonly y: number;
  readonly node: WorkspaceNode;
}

function baseName(target: string): string {
  const parts = target.split(/[\\/]/u);
  return parts[parts.length - 1] ?? target;
}

/** 节点在树里的相对路径（用 `/` 统一），只用来做稳定的 testid。 */
function relativeLabel(root: string | null, target: string): string {
  if (root === null || target.length <= root.length) return target;
  if (!target.startsWith(root)) return target;
  const relative = target.slice(root.length).replace(/^[\\/]+/u, '');
  if (relative === '') return target;
  return relative.replaceAll('\\', '/');
}

function statusMessage(state: WorkspaceState): string {
  const target = state.path ?? '';
  if (state.status === 'missing') return t('workspace.missing', { path: target });
  if (state.status === 'not-directory') return t('workspace.notDirectory', { path: target });
  if (state.status === 'unreadable') return t('workspace.unreadable', { path: target });
  return '';
}

export function WorkspaceTree(): JSX.Element {
  /** `null` = 第一次读还在路上 */
  const [workspace, setWorkspace] = useState<WorkspaceState | null>(null);
  const [children, setChildren] = useState<Readonly<Record<string, ChildrenEntry>>>({});
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const [pickError, setPickError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  const expandedRef = useRef<ReadonlySet<string>>(expanded);
  const rootRef = useRef<string | null>(null);
  /** 初始 `getWorkspace` 还没回来时先来了推送：推送更新，别再被旧结果盖回去。 */
  const pushedRef = useRef(false);
  /** 每次换工作区 / 刷新都 +1：迟到的读盘结果不再落到界面上。 */
  const requestRef = useRef(0);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const feedbackTimerRef = useRef<number | null>(null);

  const showFeedback = useCallback((text: string): void => {
    if (feedbackTimerRef.current !== null) window.clearTimeout(feedbackTimerRef.current);
    setFeedback(text);
    feedbackTimerRef.current = window.setTimeout(() => {
      feedbackTimerRef.current = null;
      setFeedback(null);
    }, 4000);
  }, []);

  useEffect(
    () => () => {
      if (feedbackTimerRef.current !== null) window.clearTimeout(feedbackTimerRef.current);
    },
    [],
  );

  /** 读一个目录的直接子项；工作区在这一过程中变了就丢掉结果。 */
  const loadChildren = useCallback(async (dir: string): Promise<void> => {
    const request = requestRef.current;
    setChildren((current) => ({ ...current, [dir]: { status: 'loading' } }));
    const outcome = await window.sheetdown.listWorkspaceChildren(dir);
    if (request !== requestRef.current) return;
    setChildren((current) => ({
      ...current,
      [dir]:
        outcome.status === 'ok'
          ? { status: 'ok', nodes: outcome.nodes }
          : { status: 'error', message: outcome.message },
    }));
  }, []);

  /**
   * 接受主进程推来的状态：换根就清空展开；根没变就重读已展开的几层。
   * 这是"刷新按钮"与"fs.watch 推送"共用的唯一入口。
   */
  const applyWorkspace = useCallback(
    (next: WorkspaceState): void => {
      requestRef.current += 1;
      const rootChanged = rootRef.current !== next.path;
      rootRef.current = next.path;
      setWorkspace(next);
      setPickError(null);

      if (rootChanged) {
        const empty = new Set<string>();
        expandedRef.current = empty;
        setExpanded(empty);
        setChildren({});
      }

      if (next.status !== 'ok') {
        const empty = new Set<string>();
        expandedRef.current = empty;
        setExpanded(empty);
        setChildren({});
        return;
      }

      for (const dir of expandedRef.current) void loadChildren(dir);
    },
    [loadChildren],
  );

  useEffect(() => {
    let alive = true;
    const unsubscribe = window.sheetdown.onWorkspaceChanged((state) => {
      pushedRef.current = true;
      applyWorkspace(state);
    });
    void window.sheetdown.getWorkspace().then((state) => {
      if (alive && !pushedRef.current) applyWorkspace(state);
    });
    return () => {
      alive = false;
      unsubscribe();
    };
  }, [applyWorkspace]);

  const refresh = useCallback(async (): Promise<void> => {
    // 走主进程的刷新入口：重读根目录的同时让快速打开的索引失效重建。
    applyWorkspace(await window.sheetdown.refreshWorkspace());
  }, [applyWorkspace]);

  const pick = useCallback(async (): Promise<void> => {
    setPickError(null);
    const outcome = await window.sheetdown.pickWorkspace();
    if (outcome.status === 'ok') applyWorkspace(outcome.state);
    else if (outcome.status === 'error') setPickError(outcome.message);
  }, [applyWorkspace]);

  const toggle = useCallback(
    (node: WorkspaceNode): void => {
      const next = new Set(expandedRef.current);
      if (next.has(node.path)) next.delete(node.path);
      else next.add(node.path);
      expandedRef.current = next;
      setExpanded(next);
      if (next.has(node.path)) void loadChildren(node.path);
    },
    [loadChildren],
  );

  const collapseAll = useCallback((): void => {
    const empty = new Set<string>();
    expandedRef.current = empty;
    setExpanded(empty);
    setChildren({});
  }, []);

  const openWorkbook = useCallback(
    async (node: WorkspaceNode): Promise<void> => {
      const outcome = await window.sheetdown.openWorkspaceWorkbook(node.path);
      if (outcome.status === 'missing') {
        showFeedback(outcome.message);
        void refresh();
      } else if (outcome.status === 'error') {
        showFeedback(outcome.message);
      }
    },
    [refresh, showFeedback],
  );

  const copyPath = useCallback(
    async (target: string): Promise<void> => {
      const copied = await window.sheetdown.copyWorkspacePath(target);
      showFeedback(copied ? t('workspace.copied') : t('workspace.copyFailed'));
    },
    [showFeedback],
  );

  const openMenu = useCallback((event: MouseEvent, node: WorkspaceNode): void => {
    event.preventDefault();
    event.stopPropagation();
    const width = 184;
    const height = 112;
    setMenu({
      x: Math.max(4, Math.min(event.clientX, window.innerWidth - width - 4)),
      y: Math.max(4, Math.min(event.clientY, window.innerHeight - height - 4)),
      node,
    });
  }, []);

  // 右键菜单：点外面 / Esc 关掉；点在菜单自己身上不关（否则 pointerdown 会先把菜单拆了）。
  useEffect(() => {
    if (menu === null) return;
    const onPointerDown = (event: PointerEvent): void => {
      if (event.target instanceof Node && menuRef.current?.contains(event.target) === true) return;
      setMenu(null);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setMenu(null);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [menu]);

  const renderNode = (node: WorkspaceNode, depth: number): JSX.Element => {
    const rel = relativeLabel(rootRef.current, node.path);
    const isExpanded = expanded.has(node.path);
    const entry = children[node.path];
    return (
      <div key={node.path} className="workspace-node-block">
        <div
          className={node.isWorkbook ? 'workspace-row workspace-row-book' : 'workspace-row'}
          style={{ paddingLeft: `${6 + depth * 12}px` }}
          data-testid={`workspace-node-${rel}`}
          data-workspace-path={node.path}
          data-workspace-kind={node.isWorkbook ? 'workbook' : 'folder'}
          role="treeitem"
          tabIndex={-1}
          aria-expanded={node.isWorkbook ? undefined : isExpanded}
          onContextMenu={(event) => openMenu(event, node)}
        >
          {node.isWorkbook ? (
            <span className="workspace-glyph" aria-hidden="true">
              ▦
            </span>
          ) : (
            <button
              type="button"
              className="workspace-toggle"
              data-testid={`workspace-toggle-${rel}`}
              aria-label={
                isExpanded
                  ? t('workspace.collapse', { name: node.name })
                  : t('workspace.expand', { name: node.name })
              }
              aria-expanded={isExpanded}
              onClick={() => toggle(node)}
            >
              {isExpanded ? '▾' : '▸'}
            </button>
          )}
          <button
            type="button"
            className="workspace-label"
            data-testid={
              node.isWorkbook ? `workspace-open-${rel}` : `workspace-toggle-label-${rel}`
            }
            title={node.path}
            onClick={() => (node.isWorkbook ? void openWorkbook(node) : toggle(node))}
          >
            {node.name}
          </button>
        </div>
        {!node.isWorkbook && isExpanded && (
          <div className="workspace-children">
            {entry === undefined || entry.status === 'loading' ? (
              <p className="workspace-hint" data-testid="workspace-node-loading">
                {t('workspace.loading')}
              </p>
            ) : entry.status === 'error' ? (
              <p className="workspace-error" data-testid="workspace-node-error" role="alert">
                {entry.message}
              </p>
            ) : entry.nodes.length === 0 ? (
              <p className="workspace-hint" data-testid="workspace-node-empty">
                {t('workspace.nodeEmpty')}
              </p>
            ) : (
              entry.nodes.map((child) => renderNode(child, depth + 1))
            )}
          </div>
        )}
      </div>
    );
  };

  const rootPath = workspace?.path ?? null;
  const rootNode: WorkspaceNode | null =
    rootPath === null ? null : { path: rootPath, name: baseName(rootPath), isWorkbook: false };

  return (
    <section
      className="workspace-panel"
      data-testid="workspace-panel"
      aria-label={t('workspace.aria')}
    >
      <div className="workspace-head">
        <span className="workspace-title">{t('workspace.title')}</span>
        <div className="workspace-head-actions">
          <button
            type="button"
            className="ghost-btn workspace-icon"
            data-testid="workspace-refresh"
            title={t('workspace.refreshTitle')}
            aria-label={t('workspace.refreshTitle')}
            onClick={() => void refresh()}
          >
            ↻
          </button>
          <button
            type="button"
            className="ghost-btn workspace-icon"
            data-testid="workspace-open"
            title={t('workspace.openTitle')}
            aria-label={t('workspace.openTitle')}
            onClick={() => void pick()}
          >
            …
          </button>
        </div>
      </div>

      {workspace?.path !== null && workspace !== null && (
        <div className="workspace-path" data-testid="workspace-path" title={workspace.path}>
          {workspace.path}
        </div>
      )}

      {pickError !== null && (
        <p className="workspace-error" data-testid="workspace-pick-error" role="alert">
          {pickError}
        </p>
      )}
      {feedback !== null && (
        <p className="workspace-feedback" data-testid="workspace-feedback">
          {feedback}
        </p>
      )}

      <div
        className="workspace-tree"
        data-testid="workspace-tree"
        role="tree"
        onContextMenu={(event) => {
          if (rootNode !== null) openMenu(event, rootNode);
        }}
      >
        {workspace === null ? (
          <p className="workspace-hint" data-testid="workspace-loading">
            {t('workspace.loading')}
          </p>
        ) : workspace.status !== 'ok' ? (
          <div className="workspace-empty" data-testid="workspace-error">
            <p>{statusMessage(workspace)}</p>
            <button
              type="button"
              className="ghost-btn"
              data-testid="workspace-error-open"
              onClick={() => void pick()}
            >
              {t('workspace.open')}
            </button>
          </div>
        ) : workspace.children.length === 0 ? (
          <div className="workspace-empty" data-testid="workspace-empty">
            <p>{t('workspace.empty')}</p>
            <p className="hint">{t('workspace.emptyHint')}</p>
            <button
              type="button"
              className="ghost-btn"
              data-testid="workspace-empty-open"
              onClick={() => void pick()}
            >
              {t('workspace.open')}
            </button>
          </div>
        ) : (
          workspace.children.map((node) => renderNode(node, 0))
        )}

        {workspace?.status === 'ok' && workspace.path !== null && workspace.watching === false && (
          <p className="workspace-hint" data-testid="workspace-watch-hint">
            {t('workspace.watchUnavailable')}
          </p>
        )}
      </div>

      {menu !== null && (
        <div
          ref={menuRef}
          className="grid-menu workspace-menu"
          data-testid="workspace-context-menu"
          style={{ left: menu.x, top: menu.y }}
        >
          <button
            type="button"
            className="grid-menu-item"
            data-testid="workspace-menu-refresh"
            onClick={() => {
              setMenu(null);
              void refresh();
            }}
          >
            {t('workspace.menuRefresh')}
          </button>
          <button
            type="button"
            className="grid-menu-item"
            data-testid="workspace-menu-collapse"
            onClick={() => {
              setMenu(null);
              collapseAll();
            }}
          >
            {t('workspace.menuCollapse')}
          </button>
          <button
            type="button"
            className="grid-menu-item"
            data-testid="workspace-menu-copy"
            onClick={() => {
              setMenu(null);
              void copyPath(menu.node.path);
            }}
          >
            {t('workspace.menuCopy')}
          </button>
        </div>
      )}
    </section>
  );
}
