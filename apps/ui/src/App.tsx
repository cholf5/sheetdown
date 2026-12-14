import { type JSX, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { COMMAND_ID, type CommandContext } from '../../desktop/src/shared/commands';
import type { OpenOutcome, WorkbookSnapshot } from '../../desktop/src/shared/ipc';
import { CommandRegistry } from './commands';
import { sheetTitle, toGrid } from './grid-projection';
import { createGridAdapter, type GridAdapter } from './univer/adapter';

/**
 * 一个 workbook 的只读视图：左边 sheet 列表、中间网格、底下诊断。
 *
 * 渲染层不认识格式：进来的是快照（纯 JSON），出去的是 `toGrid` 的网格。
 * 所有"能不能改"的问题在命令层就没有入口——这里没有一条写路径。
 */
export function App(): JSX.Element {
  const [snapshot, setSnapshot] = useState<WorkbookSnapshot | null>(null);
  const [activeSheet, setActiveSheet] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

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
    };
  }, []);

  const registry = useMemo(() => new CommandRegistry(context), [context]);

  const reportOutcome = useCallback(
    (outcome: OpenOutcome) => {
      if (outcome.status === 'ok') {
        applySnapshot(outcome.snapshot);
        setMessage(null);
        return;
      }
      if (outcome.status === 'error') setMessage(outcome.message);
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
  }, [registry, reportOutcome]);

  // 挂载时拉一次 + 订阅推送：推送与拉取谁先到都不会把界面留空。
  useEffect(() => {
    let alive = true;
    const unsubscribe = window.sheetdown.onSnapshotChanged((next) => {
      if (alive) applySnapshot(next);
    });
    void window.sheetdown.getSnapshot().then((next) => {
      if (alive) applySnapshot(next);
    });
    return () => {
      alive = false;
      unsubscribe();
    };
  }, [applySnapshot]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      const id = registry.matchShortcut(event);
      if (id === null) return;
      event.preventDefault();
      void registry.run(id);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [registry]);

  // Univer 只在"真的有事要画"的时候初始化：空状态不该先付一遍网格引擎的启动成本，
  // 也不该让它的骨架屏盖在欢迎面板上抢点击。
  const hasWorkbook = snapshot !== null;
  useEffect(() => {
    if (!hasWorkbook) return;
    const container = containerRef.current;
    if (container === null) return;
    const adapter = createGridAdapter(container);
    adapterRef.current = adapter;
    return () => {
      adapter.dispose();
      adapterRef.current = null;
    };
  }, [hasWorkbook]);

  useEffect(() => {
    const adapter = adapterRef.current;
    if (adapter === null || snapshot === null || activeSheet === null) return;
    adapter.showSheet(toGrid(snapshot, activeSheet));
  }, [snapshot, activeSheet]);

  const sheets = snapshot?.sheets ?? [];
  const issues = snapshot?.check.issues ?? [];
  const summary = snapshot?.check.summary ?? { errors: 0, warnings: 0 };

  return (
    <div className="app">
      <aside className="sidebar" data-testid="sidebar">
        <div className="sidebar-head">
          <div className="workbook" data-testid="workbook-title">
            {snapshot?.title ?? 'Sheetdown'}
          </div>
          <div className="hint">只读 · 样式渲染下一轮</div>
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
