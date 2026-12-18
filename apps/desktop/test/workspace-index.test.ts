import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildWorkspaceIndex,
  createWorkspaceIndexService,
  remapWorkspaceIndexEntries,
  WORKSPACE_INDEX_LIMIT,
} from '../src/main/workspace-index.js';
import type { WorkspaceIndexState } from '../src/shared/ipc.js';

let root: string;
let workspace: string;

async function makeWorkbook(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'index.sd'), 'version = 2\n', 'utf8');
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'sheetdown-index-'));
  workspace = path.join(root, 'project');
  await mkdir(workspace, { recursive: true });
  await makeWorkbook(path.join(workspace, 'alpha'));
  await makeWorkbook(path.join(workspace, 'nested', 'beta'));
  await makeWorkbook(path.join(workspace, 'nested', 'deep', 'gamma'));
  // workbook 是叶子：它里面的目录不参与索引。
  await makeWorkbook(path.join(workspace, 'alpha', 'inner'));
  // 跳过项里的 workbook 一律不收录。
  await makeWorkbook(path.join(workspace, '.git', 'hidden'));
  await makeWorkbook(path.join(workspace, 'node_modules', 'pkg'));
  await mkdir(path.join(workspace, 'plain'), { recursive: true });
  await writeFile(path.join(workspace, 'notes.txt'), 'not a workbook\n', 'utf8');
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('buildWorkspaceIndex', () => {
  it('收录所有深度的 workbook；相对路径用 `/`；跳过项、文件、workbook 里面的东西都不出现', async () => {
    const { entries, truncated } = await buildWorkspaceIndex(workspace);
    const relatives = entries.map((entry) => entry.relative).sort();
    expect(relatives).toEqual(['alpha', 'nested/beta', 'nested/deep/gamma']);
    expect(truncated).toBe(false);
    for (const entry of entries) {
      expect(path.isAbsolute(entry.path)).toBe(true);
      expect(entry.name).toBe(entry.relative.split('/').at(-1));
    }
  });

  it('超过上限就截断：条目数 = limit，truncated = true', async () => {
    const full = await buildWorkspaceIndex(workspace);
    const { entries, truncated } = await buildWorkspaceIndex(workspace, { limit: 2 });
    expect(entries).toHaveLength(2);
    expect(truncated).toBe(true);
    const known = new Set(full.entries.map((entry) => entry.relative));
    for (const entry of entries) expect(known.has(entry.relative)).toBe(true);
  });

  it('刚好等于上限不算截断', async () => {
    const { entries, truncated } = await buildWorkspaceIndex(workspace, { limit: 3 });
    expect(entries).toHaveLength(3);
    expect(truncated).toBe(false);
  });

  it('默认上限是 5000', () => {
    expect(WORKSPACE_INDEX_LIMIT).toBe(5000);
  });

  it('根目录本身是 workbook：只收录根本身，relative / name 用根目录基名，不深入 sheet 子目录', async () => {
    const standalone = path.join(root, 'showcase');
    await makeWorkbook(standalone);
    await mkdir(path.join(standalone, 'items'), { recursive: true });
    await writeFile(path.join(standalone, 'items', 'data.tsv'), 'id\tlabel\n', 'utf8');
    // 根 workbook 里面的目录一律不收录，即使它自己带 index.sd。
    await makeWorkbook(path.join(standalone, 'inner'));

    const { entries, truncated } = await buildWorkspaceIndex(standalone);
    expect(truncated).toBe(false);
    expect(entries).toEqual([{ path: standalone, relative: 'showcase', name: 'showcase' }]);
  });

  it('remapWorkspaceIndexEntries：目录改名改下面所有 workbook 的路径与相对路径；不碰兄弟前缀', async () => {
    const { entries } = await buildWorkspaceIndex(workspace);
    const flat = [
      ...remapWorkspaceIndexEntries(
        entries,
        workspace,
        path.join(workspace, 'nested'),
        path.join(workspace, 'moved'),
      ),
    ].sort((left, right) =>
      left.relative < right.relative ? -1 : left.relative > right.relative ? 1 : 0,
    );
    expect(flat.map((entry) => entry.relative)).toEqual([
      'alpha',
      'moved/beta',
      'moved/deep/gamma',
    ]);
    expect(flat.find((entry) => entry.relative === 'moved/beta')?.path).toBe(
      path.join(workspace, 'moved', 'beta'),
    );
    expect(flat.find((entry) => entry.relative === 'moved/deep/gamma')?.name).toBe('gamma');
    expect(flat.find((entry) => entry.relative === 'alpha')).toBe(
      entries.find((entry) => entry.relative === 'alpha'),
    );

    const book = remapWorkspaceIndexEntries(
      entries,
      workspace,
      path.join(workspace, 'alpha'),
      path.join(workspace, 'alpha-renamed'),
    );
    const renamed = book.find((entry) => entry.relative === 'alpha-renamed');
    expect(renamed).toEqual({
      path: path.join(workspace, 'alpha-renamed'),
      relative: 'alpha-renamed',
      name: 'alpha-renamed',
    });
  });
});

/** 轮询服务状态，超时抛错：测试只等信号，不睡固定时长。 */
async function waitForStatus(
  service: { getState(): WorkspaceIndexState },
  status: WorkspaceIndexState['status'],
): Promise<WorkspaceIndexState> {
  const started = Date.now();
  for (;;) {
    const state = service.getState();
    if (state.status === status) return state;
    if (Date.now() - started > 5000) {
      throw new Error(`索引没有在 5s 内变成 ${status}（当前 ${state.status}）`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('createWorkspaceIndexService', () => {
  it('换根 → 后台建好；同根失效会重建并保留旧条目', async () => {
    const summaries: string[] = [];
    const service = createWorkspaceIndexService({
      onChanged: (summary) => summaries.push(summary.status),
      debounceMs: 5,
    });
    service.setRoot(workspace);
    expect(service.getState().status).toBe('indexing');
    const ready = await waitForStatus(service, 'ready');
    expect(ready.entries).toHaveLength(3);
    expect(summaries).toContain('indexing');
    expect(summaries.at(-1)).toBe('ready');

    // 磁盘上新建一个 workbook，失效后重建能收录它。
    await makeWorkbook(path.join(workspace, 'delta'));
    service.invalidate();
    expect(service.getState().status).toBe('indexing');
    expect(service.getState().entries.length).toBeGreaterThan(0);
    const after = await waitForStatus(service, 'ready');
    expect(after.entries.map((entry) => entry.relative)).toContain('delta');
    service.close();
  });

  it('没有工作区：idle、空条目；close 之后回到 idle', async () => {
    const service = createWorkspaceIndexService({ onChanged: () => undefined, debounceMs: 5 });
    expect(service.getState()).toMatchObject({ path: null, status: 'idle', entries: [] });
    service.setRoot(workspace);
    await waitForStatus(service, 'ready');
    service.setRoot(null);
    expect(service.getState()).toMatchObject({ path: null, status: 'idle', entries: [] });
    service.close();
  });

  it('根目录本身是 workbook：后台索引只收录根一条；删掉 index.sd 重建后退回普通目录遍历', async () => {
    const standalone = path.join(root, 'showcase');
    await makeWorkbook(standalone);
    await makeWorkbook(path.join(standalone, 'inner'));
    await mkdir(path.join(standalone, 'items'), { recursive: true });
    await writeFile(path.join(standalone, 'items', 'data.tsv'), 'id\n', 'utf8');

    const service = createWorkspaceIndexService({ onChanged: () => undefined, debounceMs: 5 });
    service.setRoot(standalone);
    const ready = await waitForStatus(service, 'ready');
    expect(ready.entries).toEqual([{ path: standalone, relative: 'showcase', name: 'showcase' }]);

    await rm(path.join(standalone, 'index.sd'));
    service.invalidate();
    const after = await waitForStatus(service, 'ready');
    expect(after.entries.map((entry) => entry.relative)).toEqual(['inner']);
    expect(after.entries[0]?.path).toBe(path.join(standalone, 'inner'));
    service.close();
  });

  it('renamePath：已缓存条目立刻改到新路径并通知', async () => {
    const summaries: string[] = [];
    const service = createWorkspaceIndexService({
      onChanged: (summary) => summaries.push(`${summary.status}:${summary.path ?? ''}`),
      debounceMs: 5,
    });
    service.setRoot(workspace);
    await waitForStatus(service, 'ready');
    const before = summaries.length;
    service.renamePath(path.join(workspace, 'nested'), path.join(workspace, 'moved'));
    expect(summaries.length).toBe(before + 1);
    const state = service.getState();
    expect(state.status).toBe('ready');
    expect(state.entries.map((entry) => entry.relative).sort()).toEqual([
      'alpha',
      'moved/beta',
      'moved/deep/gamma',
    ]);
    expect(state.entries.find((entry) => entry.relative === 'moved/beta')?.path).toBe(
      path.join(workspace, 'moved', 'beta'),
    );
    service.close();
  });
});
