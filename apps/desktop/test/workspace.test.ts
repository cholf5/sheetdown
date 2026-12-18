import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildWorkspaceNodes,
  createWorkspaceService,
  hasWorkbookIndex,
  isInsideWorkspace,
  isWorkbookDir,
  listWorkspaceChildren,
  probeWorkspaceDir,
  shouldIgnoreWatchTarget,
  shouldSkipEntryName,
  type WorkspaceCandidate,
  watchPathDepth,
  watchWorkspace,
  workspaceKey,
} from '../src/main/workspace.js';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'sheetdown-workspace-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function candidate(name: string, options: { directory?: boolean; workbook?: boolean } = {}) {
  return {
    name,
    isDirectory: options.directory ?? true,
    isWorkbook: options.workbook ?? false,
  } satisfies WorkspaceCandidate;
}

describe('跳过规则', () => {
  it('.git / node_modules / 点开头目录（含 .trash）都跳过；普通目录不跳过', () => {
    expect(shouldSkipEntryName('.git')).toBe(true);
    expect(shouldSkipEntryName('node_modules')).toBe(true);
    expect(shouldSkipEntryName('.trash')).toBe(true);
    expect(shouldSkipEntryName('.hidden')).toBe(true);
    expect(shouldSkipEntryName('src')).toBe(false);
    expect(shouldSkipEntryName('My Workbook')).toBe(false);
  });
});

describe('树构建', () => {
  it('只保留目录；跳过项与文件不出现；普通目录在前、workbook 在后，组内按名字排序', () => {
    const nodes = buildWorkspaceNodes('/workspace', [
      candidate('zeta', { workbook: true }),
      candidate('.git'),
      candidate('notes.txt', { directory: false }),
      candidate('src'),
      candidate('alpha', { workbook: true }),
      candidate('node_modules'),
      candidate('beta'),
      candidate('.trash'),
    ]);

    expect(nodes.map((node) => node.name)).toEqual(['beta', 'src', 'alpha', 'zeta']);
    expect(nodes.map((node) => node.isWorkbook)).toEqual([false, false, true, true]);
    expect(nodes[0]?.path).toBe(path.join('/workspace', 'beta'));
  });

  it('workbook 判据只看 index.sd 是不是文件', () => {
    expect(
      hasWorkbookIndex([
        { name: 'index.sd', isFile: true },
        { name: 'items', isFile: false },
      ]),
    ).toBe(true);
    expect(hasWorkbookIndex([{ name: 'index.sd', isFile: false }])).toBe(false);
    expect(hasWorkbookIndex([{ name: 'index.md', isFile: true }])).toBe(false);
  });
});

describe('路径判重与边界', () => {
  it('大小写策略可注入：Windows 折叠、Linux 保留', () => {
    expect(workspaceKey(path.join(root, 'Books', 'Alpha'), 'insensitive')).toBe(
      workspaceKey(path.join(root, 'books', 'alpha'), 'insensitive'),
    );
    expect(workspaceKey(path.join(root, 'Books', 'Alpha'), 'sensitive')).not.toBe(
      workspaceKey(path.join(root, 'books', 'alpha'), 'sensitive'),
    );
  });

  it('isInsideWorkspace：自己、子目录算里面；兄弟目录与 .. 不算', () => {
    const workspace = path.join(root, 'project');
    expect(isInsideWorkspace(workspace, workspace)).toBe(true);
    expect(isInsideWorkspace(workspace, path.join(workspace, 'nested', 'book'))).toBe(true);
    expect(isInsideWorkspace(workspace, path.join(root, 'other'))).toBe(false);
    expect(isInsideWorkspace(workspace, path.join(workspace, '..', 'escape'))).toBe(false);
  });
});

describe('监听过滤', () => {
  it('根与两层以内的事件算数；更深、跳过目录、工作区之外都忽略', () => {
    const workspace = path.join(root, 'project');
    expect(watchPathDepth(workspace, workspace)).toBe(0);
    expect(watchPathDepth(workspace, path.join(workspace, 'a'))).toBe(1);
    expect(watchPathDepth(workspace, path.join(workspace, 'a', 'b'))).toBe(2);
    expect(shouldIgnoreWatchTarget(workspace, path.join(workspace, 'a'))).toBe(false);
    expect(shouldIgnoreWatchTarget(workspace, path.join(workspace, 'a', 'b'))).toBe(false);
    expect(shouldIgnoreWatchTarget(workspace, path.join(workspace, 'a', 'b', 'c'))).toBe(true);
    expect(shouldIgnoreWatchTarget(workspace, path.join(workspace, '.git', 'index'))).toBe(true);
    expect(shouldIgnoreWatchTarget(workspace, path.join(root, 'other'))).toBe(true);
  });

  it('监听不存在的目录不抛，只报告 watching = false', () => {
    const watcher = watchWorkspace(path.join(root, 'missing'), () => undefined);
    expect(watcher.watching).toBe(false);
    expect(() => watcher.close()).not.toThrow();
  });
});

describe('真实目录：一层只读一层', () => {
  it('识别 workbook（有 index.sd）、普通目录；跳过项与文件不出现', async () => {
    const workspace = path.join(root, 'project');
    await mkdir(path.join(workspace, 'alpha'), { recursive: true });
    await writeFile(path.join(workspace, 'alpha', 'index.sd'), '', 'utf8');
    await mkdir(path.join(workspace, 'plain'), { recursive: true });
    await writeFile(path.join(workspace, 'notes.txt'), '', 'utf8');

    for (const skipped of ['.git', 'node_modules', '.trash', '.hidden']) {
      const dir = path.join(workspace, skipped, 'fake-book');
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, 'index.sd'), '', 'utf8');
    }

    const nodes = await listWorkspaceChildren(workspace);
    expect(nodes.map((node) => node.name)).toEqual(['plain', 'alpha']);
    expect(nodes.find((node) => node.name === 'alpha')?.isWorkbook).toBe(true);
    expect(nodes.find((node) => node.name === 'plain')?.isWorkbook).toBe(false);

    expect(await isWorkbookDir(path.join(workspace, 'alpha'))).toBe(true);
    expect(await isWorkbookDir(path.join(workspace, 'plain'))).toBe(false);
    expect(await probeWorkspaceDir(workspace)).toBe('ok');
    expect(await probeWorkspaceDir(path.join(workspace, 'notes.txt'))).toBe('not-directory');
    expect(await probeWorkspaceDir(path.join(workspace, 'gone'))).toBe('missing');
  });
});

describe('createWorkspaceService', () => {
  it('恢复目录 → 根子项可读；只能读工作区之内；坏路径不改当前工作区', async () => {
    const workspace = path.join(root, 'project');
    await mkdir(path.join(workspace, 'alpha'), { recursive: true });
    await writeFile(path.join(workspace, 'alpha', 'index.sd'), '', 'utf8');

    const changed: string[] = [];
    const service = createWorkspaceService({
      persist: async () => undefined,
      onChanged: (state) => changed.push(state.path ?? ''),
    });

    service.restore(workspace);
    const state = await service.getState();
    expect(state.path).toBe(workspace);
    expect(state.status).toBe('ok');
    expect(state.rootIsWorkbook).toBe(false);
    expect(state.children.map((node) => node.name)).toEqual(['alpha']);

    const inside = await service.list(workspace);
    expect(inside.status).toBe('ok');

    const outside = await service.list(root);
    expect(outside.status).toBe('error');
    if (outside.status === 'error') expect(outside.code).toBe('outside');

    const rejected = await service.open(path.join(workspace, 'alpha', 'index.sd'));
    expect(rejected.ok).toBe(false);
    expect(service.currentPath()).toBe(workspace);
    expect(changed).toHaveLength(0);

    service.close();
  });

  it('根目录本身是 workbook：rootIsWorkbook 为 true，不把 sheet 子目录当普通文件夹；删掉 index.sd 后退回普通目录树', async () => {
    const workspace = path.join(root, 'showcase');
    await mkdir(path.join(workspace, 'items'), { recursive: true });
    await writeFile(path.join(workspace, 'index.sd'), 'version = 2\n', 'utf8');
    await writeFile(path.join(workspace, 'items', 'data.tsv'), 'id\tlabel\n', 'utf8');
    await mkdir(path.join(workspace, 'inner'), { recursive: true });
    await writeFile(path.join(workspace, 'inner', 'index.sd'), 'version = 2\n', 'utf8');

    const changed: string[] = [];
    const service = createWorkspaceService({
      persist: async () => undefined,
      onChanged: (state) => changed.push(state.path ?? ''),
    });
    service.restore(workspace);

    const state = await service.getState();
    expect(state.status).toBe('ok');
    expect(state.rootIsWorkbook).toBe(true);
    expect(state.children).toEqual([]);

    // 根 workbook 删掉 index.sd：刷新后退回普通目录列表（sheet 子目录与嵌套 workbook 都重新可见）。
    await rm(path.join(workspace, 'index.sd'));
    const plain = await service.getState();
    expect(plain.rootIsWorkbook).toBe(false);
    expect(plain.children.map((node) => node.name)).toEqual(['items', 'inner']);
    expect(plain.children.find((node) => node.name === 'inner')?.isWorkbook).toBe(true);
    expect(plain.children.find((node) => node.name === 'items')?.isWorkbook).toBe(false);

    // 重新放回 index.sd：根又是 workbook 叶子，children 清空。
    await writeFile(path.join(workspace, 'index.sd'), 'version = 2\n', 'utf8');
    const back = await service.getState();
    expect(back.rootIsWorkbook).toBe(true);
    expect(back.children).toEqual([]);
    service.close();
  });

  it('open 校验失败时给出人话；成功后写设置并推状态', async () => {
    const workspace = path.join(root, 'project');
    await mkdir(workspace, { recursive: true });
    const persisted: string[] = [];
    const changed: string[] = [];
    const service = createWorkspaceService({
      persist: async (dir) => {
        persisted.push(dir);
      },
      onChanged: (state) => changed.push(state.path ?? ''),
    });

    const missing = await service.open(path.join(root, 'nope'));
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.message).toContain(path.join(root, 'nope'));

    const opened = await service.open(workspace);
    expect(opened.ok).toBe(true);
    expect(persisted).toEqual([workspace]);
    expect(changed).toEqual([workspace]);
    service.close();
  });
});
