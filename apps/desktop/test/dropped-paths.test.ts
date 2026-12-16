import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  classifyDroppedPath,
  DROPPED_PATHS_LIMIT,
  droppedOpenedMessage,
  droppedRejection,
  inspectDroppedPaths,
  withDroppedNote,
} from '../src/main/dropped-paths.js';
import { setLocale } from '../src/shared/i18n/index.js';

let base: string;
let workspace: string;
let bookA: string;
let plainDir: string;
let outsideBook: string;
let outsideEmpty: string;
let notesFile: string;
let missingPath: string;

beforeEach(async () => {
  setLocale('zh-CN');
  base = await mkdtemp(path.join(tmpdir(), 'sheetdown-dropped-paths-'));
  workspace = path.join(base, 'project');
  bookA = path.join(workspace, 'alpha');
  plainDir = path.join(workspace, 'plain');
  outsideBook = path.join(base, 'outside-book');
  outsideEmpty = path.join(base, 'outside-empty');
  notesFile = path.join(workspace, 'notes.txt');
  missingPath = path.join(base, 'nope', 'missing');
  await mkdir(bookA, { recursive: true });
  await writeFile(path.join(bookA, 'index.sd'), 'version = 2\n', 'utf8');
  await mkdir(plainDir, { recursive: true });
  await mkdir(outsideBook, { recursive: true });
  await writeFile(path.join(outsideBook, 'index.sd'), 'version = 2\n', 'utf8');
  await mkdir(outsideEmpty, { recursive: true });
  await writeFile(notesFile, 'not a workbook\n', 'utf8');
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
  setLocale('zh-CN');
});

describe('classifyDroppedPath：路径分类', () => {
  it('含 index.sd 的目录 → workbook（dir）', async () => {
    const result = await classifyDroppedPath(bookA, { workspaceRoot: workspace });
    expect(result).toEqual({ kind: 'workbook', dir: path.resolve(bookA), source: 'dir' });
  });

  it('直接拖 index.sd 文件 → workbook（index），目标是它所在的目录', async () => {
    const result = await classifyDroppedPath(path.join(bookA, 'index.sd'), {
      workspaceRoot: workspace,
    });
    expect(result).toEqual({ kind: 'workbook', dir: path.resolve(bookA), source: 'index' });
  });

  it('普通文件 → file，并带文件名（点名拒绝）', async () => {
    const result = await classifyDroppedPath(notesFile, { workspaceRoot: workspace });
    expect(result).toEqual({ kind: 'file', name: 'notes.txt', path: path.resolve(notesFile) });
  });

  it('不存在的路径 → missing', async () => {
    const result = await classifyDroppedPath(missingPath, { workspaceRoot: workspace });
    expect(result).toEqual({ kind: 'missing', path: path.resolve(missingPath) });
  });

  it('空字符串不当成 cwd：算 missing', async () => {
    expect(await classifyDroppedPath('   ', { workspaceRoot: workspace })).toEqual({
      kind: 'missing',
      path: '   ',
    });
  });

  it('没有 index.sd 的目录：在当前工作区里 → workspace-dir', async () => {
    const result = await classifyDroppedPath(plainDir, { workspaceRoot: workspace });
    expect(result).toEqual({
      kind: 'workspace-dir',
      dir: path.resolve(plainDir),
      name: 'plain',
    });
  });

  it('没有 index.sd 的目录：工作区外或没有工作区 → no-workbook', async () => {
    expect(await classifyDroppedPath(outsideEmpty, { workspaceRoot: workspace })).toEqual({
      kind: 'no-workbook',
      dir: path.resolve(outsideEmpty),
      name: 'outside-empty',
    });
    expect(await classifyDroppedPath(plainDir, { workspaceRoot: null })).toEqual({
      kind: 'no-workbook',
      dir: path.resolve(plainDir),
      name: 'plain',
    });
  });

  it('工作区根自己（没有 index.sd）也只算树上的目录', async () => {
    const result = await classifyDroppedPath(workspace, { workspaceRoot: workspace });
    expect(result).toEqual({
      kind: 'workspace-dir',
      dir: path.resolve(workspace),
      name: 'project',
    });
  });

  it('同名 index.sd 是目录不是文件：不算 workbook', async () => {
    const weird = path.join(workspace, 'weird');
    await mkdir(path.join(weird, 'index.sd'), { recursive: true });
    const result = await classifyDroppedPath(weird, { workspaceRoot: workspace });
    expect(result).toEqual({ kind: 'workspace-dir', dir: path.resolve(weird), name: 'weird' });
  });

  it('大小写不敏感平台认 Index.SD；敏感平台不认', async () => {
    const caseBook = path.join(base, 'case-book');
    await mkdir(caseBook, { recursive: true });
    await writeFile(path.join(caseBook, 'Index.SD'), 'version = 2\n', 'utf8');
    const dropped = path.join(caseBook, 'Index.SD');
    expect(
      await classifyDroppedPath(dropped, { workspaceRoot: null, caseMode: 'insensitive' }),
    ).toEqual({ kind: 'workbook', dir: path.resolve(caseBook), source: 'index' });
    expect(
      await classifyDroppedPath(dropped, { workspaceRoot: null, caseMode: 'sensitive' }),
    ).toEqual({ kind: 'file', name: 'Index.SD', path: path.resolve(dropped) });
  });
});

describe('inspectDroppedPaths：多路径只取第一个可打开项', () => {
  it('跳过前面的普通文件，打开后面的 workbook', async () => {
    const inspection = await inspectDroppedPaths([notesFile, bookA], {
      workspaceRoot: workspace,
    });
    expect(inspection.total).toBe(2);
    expect(inspection.chosen).toEqual({ dir: path.resolve(bookA), index: 1 });
    expect(inspection.checked).toHaveLength(2);
    expect(inspection.checked[0]?.classification.kind).toBe('file');
  });

  it('命中第一个可打开的之后不再检查后面的路径', async () => {
    const inspection = await inspectDroppedPaths([bookA, outsideBook, notesFile], {
      workspaceRoot: workspace,
    });
    expect(inspection.chosen).toEqual({ dir: path.resolve(bookA), index: 0 });
    expect(inspection.checked).toHaveLength(1);
    expect(inspection.total).toBe(3);
  });

  it('直接拖 index.sd 也算可打开项', async () => {
    const inspection = await inspectDroppedPaths([notesFile, path.join(bookA, 'index.sd')], {
      workspaceRoot: workspace,
    });
    expect(inspection.chosen?.dir).toBe(path.resolve(bookA));
    expect(inspection.checked).toHaveLength(2);
  });

  it('一个都不可打开 → chosen 为 null，原因按第一个路径，其余写进提示', async () => {
    const inspection = await inspectDroppedPaths([plainDir, notesFile], {
      workspaceRoot: workspace,
    });
    expect(inspection.chosen).toBeNull();
    const rejected = droppedRejection(inspection);
    expect(rejected.reason).toBe('workspace-dir');
    expect(rejected.message).toContain('这是一个目录，不是 workbook');
    expect(rejected.message).toContain('其余 1 个路径已忽略');
  });
});

describe('上限 20：多出来的路径忽略并说清', () => {
  it('最多只检查 20 个；第 21 个 workbook 不会被检查', async () => {
    const paths = Array.from({ length: DROPPED_PATHS_LIMIT }, (_, index) =>
      path.join(base, 'missing', `m-${index}`),
    );
    paths.push(bookA);
    const inspection = await inspectDroppedPaths(paths, { workspaceRoot: workspace });
    expect(inspection.total).toBe(21);
    expect(inspection.checked).toHaveLength(DROPPED_PATHS_LIMIT);
    expect(inspection.chosen).toBeNull();
    const rejected = droppedRejection(inspection);
    expect(rejected.reason).toBe('missing');
    expect(rejected.message).toContain('其余 20 个路径已忽略');
    expect(rejected.message).toContain('只检查了前 20 个路径（共 21 个）');
  });

  it('第 20 个（下标 19）是 workbook 时能找到并打开', async () => {
    const filler = Array.from({ length: DROPPED_PATHS_LIMIT - 1 }, (_, index) =>
      path.join(base, 'missing', `m-${index}`),
    );
    const inspection = await inspectDroppedPaths([...filler, bookA, outsideBook], {
      workspaceRoot: workspace,
    });
    expect(inspection.checked).toHaveLength(DROPPED_PATHS_LIMIT);
    expect(inspection.chosen).toEqual({ dir: path.resolve(bookA), index: 19 });
    const message = droppedOpenedMessage(
      inspection.chosen?.dir ?? '',
      inspection.total,
      inspection.limit,
    );
    expect(message).toContain('已打开 alpha');
    expect(message).toContain('其余 20 个路径已忽略');
    expect(message).toContain('只检查了前 20 个路径（共 21 个）');
  });

  it('自定义 limit 同样按顺序截断', async () => {
    const inspection = await inspectDroppedPaths([notesFile, notesFile, bookA], {
      workspaceRoot: workspace,
      limit: 2,
    });
    expect(inspection.checked).toHaveLength(2);
    expect(inspection.chosen).toBeNull();
  });
});

describe('提示文案', () => {
  it('普通文件被点名拒绝', async () => {
    const inspection = await inspectDroppedPaths([notesFile], { workspaceRoot: workspace });
    const rejected = droppedRejection(inspection);
    expect(rejected.reason).toBe('file');
    expect(rejected.message).toContain('notes.txt');
    expect(rejected.message).toContain('不能打开文件');
  });

  it('工作区外没有 index.sd 的目录：提示这个目录里没有 workbook', async () => {
    const inspection = await inspectDroppedPaths([outsideEmpty], { workspaceRoot: workspace });
    const rejected = droppedRejection(inspection);
    expect(rejected.reason).toBe('no-workbook');
    expect(rejected.message).toContain('这个目录里没有 workbook');
    expect(rejected.message).toContain('outside-empty');
  });

  it('不存在的路径：明确说路径不存在', async () => {
    const inspection = await inspectDroppedPaths([missingPath], { workspaceRoot: workspace });
    const rejected = droppedRejection(inspection);
    expect(rejected.reason).toBe('missing');
    expect(rejected.message).toContain('路径不存在');
    expect(rejected.message).toContain(path.resolve(missingPath));
  });

  it('空列表：说没有可打开的路径', async () => {
    const inspection = await inspectDroppedPaths([], { workspaceRoot: workspace });
    expect(inspection.chosen).toBeNull();
    expect(droppedRejection(inspection)).toEqual({
      reason: 'empty',
      message: '没有可打开的路径',
    });
  });

  it('单个 workbook 打开提示不带忽略说明', () => {
    expect(droppedOpenedMessage(bookA, 1, DROPPED_PATHS_LIMIT)).toBe('已打开 alpha');
  });

  it('withDroppedNote：没有说明时原样返回；多个路径补一句忽略', () => {
    expect(withDroppedNote('x', 1, DROPPED_PATHS_LIMIT)).toBe('x');
    expect(withDroppedNote('x', 2, DROPPED_PATHS_LIMIT)).toBe('x；其余 1 个路径已忽略');
  });
});
