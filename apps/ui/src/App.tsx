import { type JSX, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { COMMAND_ID, type CommandContext } from '../../desktop/src/shared/commands';
import type {
  ApplyOutcome,
  OpenOutcome,
  SaveOutcome,
  WorkbookSnapshot,
} from '../../desktop/src/shared/ipc';
import { CommandRegistry } from './commands';
import { sheetTitle, toGrid } from './grid-projection';
import { createGridAdapter, type GridAdapter } from './univer/adapter';

/**
 * 一个 workbook 的视图：左边 sheet 列表、中间网格、底下诊断与状态栏。
 *
 * 渲染层不认识格式：进来的是快照（纯 JSON），抓到的改动交给 `fromGrid` 折成一笔事务、
 * 再由主进程的 Document 校验与落账。这里**没有写文件的路径**——`save()` 是主进程的事。
 */
export function App(): JSX.Element {
  const [snapshot, setSnapshot] = useState<WorkbookSnapshot | null>(null);
  const [activeSheet, setActiveSheet] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);

  // 命令的 `enabled` 与快捷键匹配要读"现在"的状态，所以状态同时留在 ref 里。
  const stateRef = useRef<{ snapshot: WorkbookSnapshot | null; activeSheet: string | null }>({
    snapshot: null,
    activeSheet: null,
  });
  stateRef.current = { snapshot, activeSheet };

  const containerRef = useRef<HTMLDivElement | null>(null);
  const adapterRef = useRef<GridAdapter | null>(null);

  const applySnapshot = useCallback((next: WorkbookSnapshot | null) => {
    setSnapshot(next);
    setActiveSheet((current) => {
      if (next === null) return null;
      if (current !== null && next.sheets.some((sheet) => sheet.dir === current)) return current;
      return next.sheets[0]?.dir ?? null;
    });
  }, []);

  const context = useCallback((): CommandContext => {
    const current = stateRef.current;
    const sheets = current.snapshot?.sheets ?? [];
    return {
      hasWorkbook: current.snapshot !== null,
      sheetCount: sheets.length,
      sheetIndex: sheets.findIndex((sheet) => sheet.dir === current.activeSheet),
      dirty: (current.snapshot?.dirty.length ?? 0) > 0,
    };
  }, []);

  const registry = useMemo(() => new CommandRegistry(context), [context]);

  const saveStatus = useCallback((outcome: SaveOutcome): string => {
    if (outcome.status === 'ok') {
      const files = outcome.summary.written;
      const parts = [files.length === 0 ? '没有需要写的变化' : `已保存 ${files.join('、')}`];
      const absorbed = outcome.summary.absorbed.length;
      if (absorbed > 0) parts.push(`已吸收外部改动 ${absorbed} 处`);
      for (const issue of outcome.summary.issues) {
        if (issue.level === 'warn') parts.push(issue.message);
      }
      return parts.join('；');
    }
    return outcome.code === null ? outcome.message : `${outcome.code}：${outcome.message}`;
  }, []);

  const reportOutcome = useCallback(
    (outcome: OpenOutcome) => {
      if (outcome.status === 'ok') {
        applySnapshot(outcome.snapshot);
        setMessage(null);
        setStatus(null);
        return;
      }
      if (outcome.status === 'canceled') {
        if (outcome.reason === 'dirty') setStatus('重新加载已取消：还有未保存的改动。');
        return;
      }
      setMessage(outcome.message);
    },
    [applySnapshot],
  );

  const reportApply = useCallback(
    (outcome: ApplyOutcome): boolean => {
      if (outcome.status === 'ok') {
        applySnapshot(outcome.snapshot);
        setStatus(null);
        return true;
      }
      if (outcome.status === 'rejected') {
        const first = outcome.problems[0];
        setStatus(`这笔改动没通过校验：${first?.message ?? '未知原因'}`);
        return false;
      }
      setStatus(outcome.message);
      return false;
    },
    [applySnapshot],
  );

  useEffect(() => {
    registry.register(COMMAND_ID.open, async () => {
      reportOutcome(await window.sheetdown.open());
    });
    registry.register(COMMAND_ID.reload, async () => {
      reportOutcome(await window.sheetdown.reload());
    });
    registry.register(COMMAND_ID.save, async () => {
      const outcome = await window.sheetdown.save();
      if (outcome.snapshot !== null) applySnapshot(outcome.snapshot);
      setStatus(saveStatus(outcome));
    });
    registry.register(COMMAND_ID.selectSheet, (arg) => {
      if (arg !== undefined) setActiveSheet(arg);
    });
    registry.register(COMMAND_ID.nextSheet, () => {
      const current = stateRef.current;
      const sheets = current.snapshot?.sheets ?? [];
      if (sheets.length === 0) return;
      const index = sheets.findIndex((sheet) => sheet.dir === current.activeSheet);
      const next = sheets[(index + 1) % sheets.length];
      if (next !== undefined) setActiveSheet(next.dir);
    });
  }, [registry, reportOutcome, applySnapshot, saveStatus]);

  // 挂载时拉一次 + 订阅推送：推送与拉取谁先到都不会把界面留空。
  useEffect(() => {
    let alive = true;
    const unsubscribe = window.sheetdown.onSnapshotChanged((next) => {
      if (alive) applySnapshot(next);
    });
    // 菜单触发的保存没有调用方接返回值，主进程把结论推过来。
    const unsubscribeNotice = window.sheetdown.onNotice((notice) => {
      if (alive) setStatus(notice.message);
    });
    void window.sheetdown.getSnapshot().then((next) => {
      if (alive) applySnapshot(next);
    });
    return () => {
      alive = false;
      unsubscribe();
      unsubscribeNotice();
    };
  }, [applySnapshot]);

  useEffect(() => {
    // **捕获阶段**拦下我们的快捷键：网格引擎自己也有一批同名的键位（Ctrl+R 是"向右填充"、
    // Ctrl+S 在某些编辑器里是保存），落在冒泡阶段就已经被它先吃掉了。应用级命令优先，
    // 命中就 stopPropagation，让网格看不到这个按键。
    const onKeyDown = (event: KeyboardEvent): void => {
      const id = registry.matchShortcut(event);
      if (id === null) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      void registry.run(id);
    };
    window.addEventListener('keydown', onKeyDown, { capture: true });
    return () => window.removeEventListener('keydown', onKeyDown, { capture: true });
  }, [registry]);

  // Univer 只在"真的有事要画"的时候初始化：空状态不该先付一遍网格引擎的启动成本，
  // 也不该让它的骨架屏盖在欢迎面板上抢点击。
  const hasWorkbook = snapshot !== null;
  useEffect(() => {
    if (!hasWorkbook) return;
    const container = containerRef.current;
    if (container === null) return;
    const adapter = createGridAdapter(container);
    // 一次用户动作 → 一笔事务：事务由适配器折好，这里只负责交给主进程。
    adapter.onEdit(async (transaction) => reportApply(await window.sheetdown.apply(transaction)));
    adapter.onNotice((text) => setStatus(text));
    adapterRef.current = adapter;
    return () => {
      adapter.dispose();
      adapterRef.current = null;
    };
  }, [hasWorkbook, reportApply]);

  useEffect(() => {
    const adapter = adapterRef.current;
    if (adapter === null || snapshot === null || activeSheet === null) return;
    adapter.project(toGrid(snapshot, activeSheet));
  }, [snapshot, activeSheet]);

  const sheets = snapshot?.sheets ?? [];
  const issues = snapshot?.check.issues ?? [];
  const summary = snapshot?.check.summary ?? { errors: 0, warnings: 0 };
  const dirtyCount = snapshot?.dirty.length ?? 0;

  return (
    <div className="app">
      <aside className="sidebar" data-testid="sidebar">
        <div className="sidebar-head">
          <div className="workbook" data-testid="workbook-title">
            {snapshot?.title ?? 'Sheetdown'}
            {dirtyCount > 0 && <span className="dirty-dot"> •</span>}
          </div>
          {dirtyCount > 0 ? (
            <div className="dirty" data-testid="dirty-badge">
              未保存 {dirtyCount} 处
            </div>
          ) : (
            <div className="hint">已保存 · 样式渲染下一轮</div>
          )}
        </div>
        <nav className="sheets" data-testid="sheet-list" aria-label="sheets">
          {sheets.map((sheet) => (
            <button
              key={sheet.dir}
              type="button"
              className={sheet.dir === activeSheet ? 'sheet sheet-active' : 'sheet'}
              data-sheet-dir={sheet.dir}
              data-testid={`sheet-${sheet.dir}`}
              aria-current={sheet.dir === activeSheet ? 'true' : undefined}
              onClick={() => void registry.run(COMMAND_ID.selectSheet, sheet.dir)}
            >
              {sheetTitle(sheet)}
            </button>
          ))}
        </nav>
      </aside>

      <main className="main">
        {message !== null && (
          <div className="error" data-testid="error" role="alert">
            {message}
          </div>
        )}
        <div className="grid-wrap">
          <div className="grid" ref={containerRef} data-testid="grid" />
          {snapshot === null && (
            <div className="welcome" data-testid="welcome">
              <h1>Sheetdown</h1>
              <p>还没有打开 workbook。</p>
              <button
                type="button"
                data-testid="welcome-open"
                onClick={() => void registry.run(COMMAND_ID.open)}
              >
                打开 workbook…
              </button>
              <p className="hint">快捷键 Ctrl/Cmd+O</p>
            </div>
          )}
        </div>
        <div className="statusbar" data-testid="statusbar" role="status">
          <span data-testid="status">
            {status ??
              (dirtyCount > 0 ? `未保存 ${dirtyCount} 处改动 · Ctrl/Cmd+S 保存` : '已保存')}
          </span>
        </div>
        <section className="diagnostics" data-testid="diagnostics" aria-label="诊断">
          <header>
            <span>诊断</span>
            <span data-testid="diagnostic-summary">
              {summary.errors} error · {summary.warnings} warn
            </span>
          </header>
          <ul>
            {issues.map((issue) => (
              <li
                key={`${issue.code}|${issue.file}|${issue.sheet ?? ''}|${issue.row ?? ''}|${issue.col ?? ''}|${issue.message}`}
                data-code={issue.code}
                data-level={issue.level}
              >
                <span className={`level level-${issue.level}`}>{issue.level}</span>
                <code>{issue.code}</code>
                <span className="where">
                  {[issue.file, issue.sheet, issue.row, issue.col]
                    .filter((part) => part !== undefined && part !== '')
                    .join(':')}
                </span>
                <span className="message">{issue.message}</span>
              </li>
            ))}
            {issues.length === 0 && <li data-testid="no-issues">没有诊断问题。</li>}
          </ul>
        </section>
      </main>
    </div>
  );
}
