/**
 * 编辑期间的诊断：防抖窗 + "只重算受影响表" + 脏/干净两种面板来源。
 *
 * 这里不启动 Electron：`LiveDiagnostics` 只负责节流，会话的增量重算直接用 `loadSession` 验。
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { numberCell, textCell } from '@sheetdown/model';
import { createFileSystemStorage, writeWorkbook } from '@sheetdown/workbook';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LIVE_CHECK_DELAY_MS, LiveDiagnostics } from '../src/main/live-diagnostics.js';
import {
  applyTransaction,
  loadSession,
  refreshLiveDiagnostics,
  saveSession,
  type WorkbookSession,
} from '../src/main/session.js';

describe('LiveDiagnostics 防抖', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('窗内多次请求只算一次，且在窗结束时才执行', () => {
    const compute = vi.fn();
    const publish = vi.fn();
    const live = new LiveDiagnostics();
    live.bind({ compute, publish });

    for (let index = 0; index < 5; index += 1) live.request();
    expect(compute).not.toHaveBeenCalled();

    vi.advanceTimersByTime(LIVE_CHECK_DELAY_MS - 1);
    expect(compute).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(compute).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(live.pending).toBe(false);

    // 下一次请求把窗口往后推：旧计时器不会先落下来
    live.request();
    vi.advanceTimersByTime(LIVE_CHECK_DELAY_MS - 1);
    live.request();
    vi.advanceTimersByTime(LIVE_CHECK_DELAY_MS - 1);
    expect(compute).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(compute).toHaveBeenCalledTimes(2);
  });

  it('cancel 之后不会再算；unbind 之后 request 是空操作', () => {
    const compute = vi.fn();
    const live = new LiveDiagnostics();
    live.bind({ compute, publish: vi.fn() });

    live.request();
    live.cancel();
    expect(live.pending).toBe(false);
    vi.advanceTimersByTime(LIVE_CHECK_DELAY_MS);
    expect(compute).not.toHaveBeenCalled();

    live.unbind();
    live.request();
    vi.advanceTimersByTime(LIVE_CHECK_DELAY_MS);
    expect(compute).not.toHaveBeenCalled();
  });
});

describe('会话：脏 → 内存诊断；只重算受影响表；保存后回到磁盘诊断', () => {
  let root: string;
  let session: WorkbookSession;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'sheetdown-live-'));
    const dir = path.join(root, 'live-book');
    await writeWorkbook(createFileSystemStorage(), dir, {
      sheets: [
        {
          name: 'items',
          rows: [
            [textCell('id'), textCell('hp')],
            [numberCell('1'), numberCell('30')],
          ],
        },
        {
          name: 'calc',
          rows: [
            [textCell('v'), textCell('computed')],
            [numberCell('1'), numberCell('2')],
          ],
          formulas: [{ coordinate: { row: 2, col: 2 }, source: '=1+1' }],
        },
      ],
    });
    await writeFile(
      path.join(dir, 'schema.toml'),
      'version = 1\n[sheets.items]\nid = { type = "int", required = true }\nhp = { type = "int", min = 0 }\n',
      'utf8',
    );
    session = await loadSession(dir);
  });

  afterEach(async () => {
    session.live.unbind();
    await rm(root, { recursive: true, force: true });
  });

  it('改一格：只重算 items；面板是内存诊断 + 磁盘文件级码，且没有重复项', () => {
    expect(session.payload.checkSource).toBe('disk');
    expect(
      session.payload.check.issues.some((issue) => issue.code === 'formula/not-verified'),
    ).toBe(true);

    const result = applyTransaction(session, {
      ops: [
        {
          op: 'cells.set',
          sheet: 'items',
          row: 1,
          col: 0,
          rows: [[textCell('not-an-int')]],
        },
      ],
    });
    expect(result.ok).toBe(true);
    expect(session.payload.checkSource).toBe('memory');

    const afterApply = session.payload;
    refreshLiveDiagnostics(session);

    // 诊断刷新只换 check / checkSource：网格投影输入（sheets / styles）保持同一引用，
    // 渲染层因此不会重算 toGrid，也不会再对引擎 project 一次。
    expect(session.payload.sheets).toBe(afterApply.sheets);
    expect(session.payload.styles).toBe(afterApply.styles);
    expect(session.payload.revision).toBe(afterApply.revision);

    expect(session.liveCheck.stats.checkedSheets).toEqual(['items']);
    expect(session.liveCheck.stats.formulaRecomputed).toBe(false);

    const codes = session.payload.check.issues.map((issue) => issue.code);
    expect(codes).toContain('schema/type-mismatch');
    // 文件形态码仍来自磁盘：formula/not-verified 是 formula.tsv 的形态，不是数据快照
    expect(codes).toContain('formula/not-verified');
    // 同一个问题只有一条
    expect(codes.filter((code) => code === 'schema/type-mismatch')).toHaveLength(1);
    const mismatch = session.payload.check.issues.find(
      (issue) => issue.code === 'schema/type-mismatch',
    );
    expect(mismatch?.sheet).toBe('items');
    expect(mismatch?.row).toBe(2);
    expect(mismatch?.col).toBe(1);
  });

  it('存盘后自然回到磁盘诊断，诊断内容与保存前一致、不重复', async () => {
    applyTransaction(session, {
      ops: [
        {
          op: 'cells.set',
          sheet: 'items',
          row: 1,
          col: 1,
          rows: [[textCell('bad')]],
        },
      ],
    });
    refreshLiveDiagnostics(session);
    const before = session.payload.check.issues
      .filter((issue) => issue.code === 'schema/type-mismatch')
      .map((issue) => [issue.file, issue.sheet, issue.row, issue.col, issue.message])
      .sort();

    const saved = await saveSession(session);
    expect(saved.result.ok).toBe(true);
    expect(session.payload.checkSource).toBe('disk');
    expect(session.payload.dirty).toEqual([]);
    const codes = session.payload.check.issues.map((issue) => issue.code);
    expect(codes.filter((code) => code === 'schema/type-mismatch')).toHaveLength(1);

    const after = session.payload.check.issues
      .filter((issue) => issue.code === 'schema/type-mismatch')
      .map((issue) => [issue.file, issue.sheet, issue.row, issue.col, issue.message])
      .sort();
    expect(after).toEqual(before);
  });

  it('再改另一张表：只重算那张表', () => {
    applyTransaction(session, {
      ops: [{ op: 'cells.set', sheet: 'items', row: 1, col: 1, rows: [[numberCell('2')]] }],
    });
    refreshLiveDiagnostics(session);
    expect(session.liveCheck.stats.checkedSheets).toEqual(['items']);

    applyTransaction(session, {
      ops: [{ op: 'cells.set', sheet: 'calc', row: 0, col: 0, rows: [[textCell('value')]] }],
    });
    refreshLiveDiagnostics(session);
    expect(session.liveCheck.stats.checkedSheets).toEqual(['calc']);
  });
});
