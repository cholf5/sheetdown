/**
 * 外部改动主动检测的单测（不启动 Electron）：
 * 1. 三种分支判断（干净前台 / 后台 / 脏标签）；
 * 2. 防抖合并多次文件事件；
 * 3. 自己保存不触发（写盘期间暂停 + 写完后刷新基线指纹）。
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { textCell } from '@sheetdown/model';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createExternalWatchManager,
  type DirWatcherFactory,
  externalBranchFor,
  isManagedExternalTarget,
  managedFingerprint,
} from '../src/main/external-watch.js';
import { applyTransaction, loadSession, saveSession } from '../src/main/session.js';

function fakeWatch(): {
  readonly watchDir: DirWatcherFactory;
  fire(relative: string | null): void;
  closed(): boolean;
} {
  let notify: ((relative: string | null) => void) | null = null;
  let isClosed = false;
  return {
    watchDir: (_dir, onChange) => {
      notify = onChange;
      return {
        close: () => {
          isClosed = true;
        },
      };
    },
    fire: (relative) => notify?.(relative),
    closed: () => isClosed,
  };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('等待条件超时');
}

async function makeWorkbook(): Promise<{ root: string; dir: string }> {
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-external-watch-'));
  const dir = path.join(root, 'wb');
  await mkdir(path.join(dir, 'items'), { recursive: true });
  await writeFile(path.join(dir, 'index.sd'), 'version = 2\n', 'utf8');
  await writeFile(path.join(dir, 'items', 'data.tsv'), 'id\tname\n1\tslime\n2\tgoblin\n', 'utf8');
  return { root, dir };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('三种分支判断', () => {
  it('干净前台 → auto-reload；干净后台 → mark；脏标签 → mark-dirty（不管前台后台）', () => {
    expect(externalBranchFor({ active: true, dirty: false })).toBe('auto-reload');
    expect(externalBranchFor({ active: false, dirty: false })).toBe('mark');
    expect(externalBranchFor({ active: true, dirty: true })).toBe('mark-dirty');
    expect(externalBranchFor({ active: false, dirty: true })).toBe('mark-dirty');
    // 合同：脏标签在前台也绝不自动加载
    expect(externalBranchFor({ active: true, dirty: true })).not.toBe('auto-reload');
  });

  it('只认 index.sd / 受管文件 / sheet 目录；点开头目录与无关文件忽略', () => {
    const root = '/wb';
    expect(isManagedExternalTarget(root, '/wb/index.sd')).toBe(true);
    expect(isManagedExternalTarget(root, '/wb/items/data.tsv')).toBe(true);
    expect(isManagedExternalTarget(root, '/wb/items/style.css')).toBe(true);
    expect(isManagedExternalTarget(root, '/wb/items/formula.tsv')).toBe(true);
    expect(isManagedExternalTarget(root, '/wb/items/meta.toml')).toBe(true);
    expect(isManagedExternalTarget(root, '/wb/notes.txt')).toBe(false);
    expect(isManagedExternalTarget(root, '/wb/.trash/items/data.tsv')).toBe(false);
    expect(isManagedExternalTarget(root, '/wb/items/other.txt')).toBe(false);
    expect(isManagedExternalTarget(root, '/elsewhere/items/data.tsv')).toBe(false);
  });
});

describe('防抖与事件过滤', () => {
  it('300ms 尾部防抖：窗口内多次变化合并为一次比较；无关文件不触发', async () => {
    vi.useFakeTimers();
    const checks: string[] = [];
    const fake = fakeWatch();
    let current = 'fp-1';
    const manager = createExternalWatchManager(
      {
        check: (tabId) => {
          checks.push(tabId);
        },
      },
      {
        debounceMs: 300,
        watchDir: fake.watchDir,
        fingerprint: async () => current,
      },
    );
    await manager.watch('t1', '/wb');
    expect(manager.fingerprintOf('t1')).toBe('fp-1');

    current = 'fp-2';
    fake.fire('items/data.tsv');
    await vi.advanceTimersByTimeAsync(200);
    fake.fire('items/data.tsv');
    await vi.advanceTimersByTimeAsync(100);
    fake.fire('items/style.css');
    await vi.advanceTimersByTimeAsync(299);
    expect(checks).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(checks).toEqual(['t1']);

    // 指纹没再变：重复事件 / 聚焦补检不重复读盘判定
    fake.fire('items/data.tsv');
    manager.requestCheck('t1');
    await vi.advanceTimersByTimeAsync(300);
    expect(checks).toEqual(['t1']);

    // 无关文件：连调度都不排
    current = 'fp-3';
    fake.fire('notes.txt');
    await vi.advanceTimersByTimeAsync(500);
    expect(checks).toEqual(['t1']);

    manager.close();
    expect(fake.closed()).toBe(true);
  });

  it('聚焦补检走同一条防抖：暂停期间忽略，恢复后与事件合并', async () => {
    vi.useFakeTimers();
    const checks: string[] = [];
    const fake = fakeWatch();
    let current = 'fp-1';
    const manager = createExternalWatchManager(
      {
        check: (tabId) => {
          checks.push(tabId);
        },
      },
      { debounceMs: 300, watchDir: fake.watchDir, fingerprint: async () => current },
    );
    await manager.watch('t1', '/wb');
    manager.suspend('t1');
    current = 'fp-2';
    fake.fire('items/data.tsv');
    manager.requestCheck('t1');
    await vi.advanceTimersByTimeAsync(500);
    expect(checks).toEqual([]);
    await manager.resume('t1');
    expect(manager.fingerprintOf('t1')).toBe('fp-2');
    manager.close();
  });
});

describe('自己保存不触发', () => {
  it('写盘期间暂停监听；写完后刷新基线指纹，保存后的事件与补检都不报外部改动', async () => {
    const { root, dir } = await makeWorkbook();
    try {
      const session = await loadSession(dir);
      const checks: string[] = [];
      const fake = fakeWatch();
      const manager = createExternalWatchManager(
        {
          check: async (tabId) => {
            const report = await session.document.checkExternal();
            checks.push(`${tabId}:${report.changes.length}`);
          },
        },
        { debounceMs: 10, watchDir: fake.watchDir },
      );
      await manager.watch('t1', dir);

      // 自己保存：暂停 → 改动 → 写盘 → 保存期间到达的事件被忽略 → 恢复并刷新指纹
      manager.suspend('t1');
      const applied = applyTransaction(session, {
        ops: [{ op: 'cells.set', sheet: 'items', row: 1, col: 1, rows: [[textCell('hero')]] }],
      });
      expect(applied.ok).toBe(true);
      const saved = await saveSession(session);
      expect(saved.result.ok).toBe(true);
      fake.fire('items/data.tsv');
      await manager.resume('t1');
      expect(manager.fingerprintOf('t1')).toBe(await managedFingerprint(dir));

      // 写盘后晚到的事件 + 聚焦补检：指纹与基线一致 → 不触发判定
      fake.fire('items/data.tsv');
      manager.requestCheck('t1');
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(checks).toEqual([]);
      expect((await session.document.checkExternal()).changes).toEqual([]);

      // 真正的外部改动：指纹变了才触发一次判定
      await writeFile(path.join(dir, 'items', 'data.tsv'), 'id\tname\n1\thero\n2\tdisk\n', 'utf8');
      fake.fire('items/data.tsv');
      await waitUntil(() => checks.length > 0);
      expect(checks).toEqual(['t1:1']);

      manager.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
