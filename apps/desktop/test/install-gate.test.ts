import { describe, expect, it } from 'vitest';
import {
  dirtyTabsOf,
  type InstallGateDeps,
  type InstallGateOutcome,
  type InstallGateTab,
  runInstallGate,
} from '../src/main/install-gate.js';

const tab = (id: string, dirtyCount: number, title = id): InstallGateTab => ({
  id,
  title,
  dirtyCount,
});

function deps(overrides: Partial<InstallGateDeps> = {}): {
  deps: InstallGateDeps;
  events: string[];
} {
  const events: string[] = [];
  const base: InstallGateDeps = {
    tabs: () => [],
    confirm: () => {
      events.push('confirm');
      return 'cancel';
    },
    save: async (target) => {
      events.push(`save:${target.id}`);
      return { ok: true };
    },
    discard: (target) => {
      events.push(`discard:${target.id}`);
    },
    ...overrides,
  };
  return { deps: base, events };
}

describe('dirtyTabsOf：聚合所有标签的未保存改动', () => {
  it('只留下 dirtyCount > 0 的标签，保留原顺序', () => {
    const all = [tab('a', 0), tab('b', 2), tab('c', 0), tab('d', 1)];
    expect(dirtyTabsOf(all).map((entry) => entry.id)).toEqual(['b', 'd']);
  });

  it('全部干净或没有标签时为空', () => {
    expect(dirtyTabsOf([])).toEqual([]);
    expect(dirtyTabsOf([tab('a', 0), tab('b', 0)])).toEqual([]);
  });
});

describe('runInstallGate：三选一分支', () => {
  it('无脏标签：直接放行，不弹框、不保存、不丢弃', async () => {
    const { deps: d, events } = deps({ tabs: () => [tab('a', 0), tab('b', 0)] });
    const outcome = await runInstallGate(d);
    expect(outcome).toEqual({ status: 'proceed' });
    expect(events).toEqual([]);
  });

  it('取消：不保存、不丢弃、不安装', async () => {
    const { deps: d, events } = deps({
      tabs: () => [tab('a', 0), tab('b', 3), tab('c', 1)],
      confirm: (dirty) => {
        events.push(`confirm:${dirty.map((entry) => entry.id).join(',')}`);
        return 'cancel';
      },
    });
    const outcome = await runInstallGate(d);
    expect(outcome).toEqual({ status: 'canceled' });
    expect(events).toEqual(['confirm:b,c']);
  });

  it('不保存直接重启：对每个脏标签丢弃，不保存', async () => {
    const { deps: d, events } = deps({
      tabs: () => [tab('a', 2), tab('b', 0), tab('c', 1)],
      confirm: (dirty) => {
        events.push(`confirm:${dirty.map((entry) => entry.id).join(',')}`);
        return 'discard';
      },
    });
    const outcome = await runInstallGate(d);
    expect(outcome).toEqual({ status: 'proceed' });
    expect(events).toEqual(['confirm:a,c', 'discard:a', 'discard:c']);
  });

  it('保存并重启：逐个保存全部脏标签，全部成功后放行', async () => {
    const saved: string[] = [];
    const { deps: d, events } = deps({
      tabs: () => [tab('a', 1), tab('b', 0), tab('c', 4)],
      confirm: (dirty) => {
        events.push(`confirm:${dirty.map((entry) => entry.id).join(',')}`);
        return 'save';
      },
      save: async (target) => {
        saved.push(target.id);
        events.push(`save:${target.id}`);
        return { ok: true };
      },
    });
    const outcome = await runInstallGate(d);
    expect(outcome).toEqual({ status: 'proceed' });
    expect(saved).toEqual(['a', 'c']);
    expect(events).toEqual(['confirm:a,c', 'save:a', 'save:c']);
  });

  it('任一保存失败：立即中止，不再尝试后面的标签，也不丢弃', async () => {
    const { deps: d, events } = deps({
      tabs: () => [tab('a', 1, 'Alpha'), tab('b', 2, 'Beta'), tab('c', 3, 'Gamma')],
      confirm: () => {
        events.push('confirm');
        return 'save';
      },
      save: async (target) => {
        events.push(`save:${target.id}`);
        if (target.id === 'b') return { ok: false, message: '磁盘上有冲突' };
        return { ok: true };
      },
    });
    const outcome: InstallGateOutcome = await runInstallGate(d);
    expect(outcome).toEqual({
      status: 'failed',
      tab: tab('b', 2, 'Beta'),
      message: '磁盘上有冲突',
    });
    expect(events).toEqual(['confirm', 'save:a', 'save:b']);
  });

  it('保存抛异常同样中止（不继续、不丢弃）', async () => {
    const { deps: d, events } = deps({
      tabs: () => [tab('a', 1), tab('b', 1)],
      confirm: () => 'save',
      save: async (target) => {
        events.push(`save:${target.id}`);
        throw new Error('写盘失败');
      },
    });
    const outcome = await runInstallGate(d);
    expect(outcome).toMatchObject({
      status: 'failed',
      tab: tab('a', 1),
      message: '写盘失败',
    });
    expect(events).toEqual(['save:a']);
  });

  it('保存失败没有 message 时给空串（调用方仍有 tab 可报）', async () => {
    const { deps: d } = deps({
      tabs: () => [tab('a', 1)],
      confirm: () => 'save',
      save: async () => ({ ok: false }),
    });
    expect(await runInstallGate(d)).toEqual({
      status: 'failed',
      tab: tab('a', 1),
      message: '',
    });
  });
});
