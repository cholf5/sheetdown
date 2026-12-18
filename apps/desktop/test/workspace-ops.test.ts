import { access, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createWorkspaceFolder,
  createWorkspaceWorkbook,
  renameWorkspaceEntry,
  WorkspaceOpError,
  workspaceNameProblem,
} from '../src/main/workspace-ops.js';

let base: string;
let workspace: string;

async function exists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function failureOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(WorkspaceOpError);
    return (error as WorkspaceOpError).code;
  }
  throw new Error('应该失败但成功了');
}

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'sheetdown-workspace-ops-'));
  workspace = path.join(base, 'project');
  await mkdir(path.join(workspace, 'plain'), { recursive: true });
  await mkdir(path.join(workspace, 'alpha'), { recursive: true });
  await writeFile(path.join(workspace, 'alpha', 'index.sd'), 'version = 2\n', 'utf8');
  await mkdir(path.join(base, 'outside'), { recursive: true });
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe('workspaceNameProblem：名字校验', () => {
  it('合法目录名通过；空名 / 首尾空格 / 分隔符 / 保留名 / 点开头 / 非法字符 / 跳过项都拒', () => {
    expect(workspaceNameProblem('new-folder')).toBeNull();
    expect(workspaceNameProblem('My Workbook')).toBeNull();
    for (const bad of [
      '',
      ' pad',
      'pad ',
      'a/b',
      'a\\b',
      'CON',
      'nul.txt',
      '.hidden',
      '..',
      'dot.',
      'a:b',
      'a*b',
      'node_modules',
    ]) {
      expect(workspaceNameProblem(bad), `${JSON.stringify(bad)} 应该被拒`).not.toBeNull();
    }
  });
});

describe('createWorkspaceFolder', () => {
  it('在工作区内真实创建目录；支持嵌套父目录', async () => {
    const created = await createWorkspaceFolder(workspace, workspace, 'fresh');
    expect(created).toBe(path.join(workspace, 'fresh'));
    expect((await stat(created)).isDirectory()).toBe(true);

    const nested = await createWorkspaceFolder(workspace, path.join(workspace, 'fresh'), 'inside');
    expect((await stat(nested)).isDirectory()).toBe(true);
  });

  it('父目录在工作区之外 / 借 .. 越界：拒，磁盘零变化', async () => {
    const outside = path.join(base, 'outside');
    expect(await failureOf(() => createWorkspaceFolder(workspace, outside, 'escape'))).toBe(
      'outside',
    );
    expect(
      await failureOf(() =>
        createWorkspaceFolder(workspace, path.join(workspace, '..'), 'escape2'),
      ),
    ).toBe('outside');
    expect(await readdir(outside)).toEqual([]);
    expect(await exists(path.join(base, 'escape'))).toBe(false);
    expect(await exists(path.join(base, 'escape2'))).toBe(false);
  });

  it('名字不合法：拒；已存在（目录 / 文件）：拒，磁盘不变', async () => {
    expect(await failureOf(() => createWorkspaceFolder(workspace, workspace, 'a/b'))).toBe(
      'invalid-name',
    );
    expect(await failureOf(() => createWorkspaceFolder(workspace, workspace, '.hidden'))).toBe(
      'invalid-name',
    );

    expect(await failureOf(() => createWorkspaceFolder(workspace, workspace, 'plain'))).toBe(
      'exists',
    );
    await writeFile(path.join(workspace, 'taken.txt'), 'keep', 'utf8');
    expect(await failureOf(() => createWorkspaceFolder(workspace, workspace, 'taken.txt'))).toBe(
      'exists',
    );
    expect(await readFile(path.join(workspace, 'taken.txt'), 'utf8')).toBe('keep');
  });

  it('没有工作区 / 父目录不存在：拒且给出人话', async () => {
    expect(await failureOf(() => createWorkspaceFolder(null, workspace, 'fresh'))).toBe(
      'no-workspace',
    );
    expect(
      await failureOf(() =>
        createWorkspaceFolder(workspace, path.join(workspace, 'missing'), 'fresh'),
      ),
    ).toBe('missing');

    // 工作区根被删掉之后：不能把根「顺手建回来」。
    await rm(workspace, { recursive: true, force: true });
    expect(await failureOf(() => createWorkspaceFolder(workspace, workspace, 'fresh'))).toBe(
      'missing',
    );
    expect(await failureOf(() => createWorkspaceWorkbook(workspace, workspace, 'book'))).toBe(
      'missing',
    );
    expect(await exists(workspace)).toBe(false);
  });
});

describe('createWorkspaceWorkbook', () => {
  it('复用 writeWorkbook 建空白 workbook：只有 index.sd，内容是 version = 2', async () => {
    const created = await createWorkspaceWorkbook(workspace, workspace, 'book');
    expect(created).toBe(path.join(workspace, 'book'));
    expect(await readdir(created)).toEqual(['index.sd']);
    expect(await readFile(path.join(created, 'index.sd'), 'utf8')).toBe('version = 2\n');
  });

  it('名字已存在（空目录也不行）或越界：拒，零写入', async () => {
    const empty = path.join(workspace, 'empty');
    await mkdir(empty);
    expect(await failureOf(() => createWorkspaceWorkbook(workspace, workspace, 'empty'))).toBe(
      'exists',
    );
    expect(await readdir(empty)).toEqual([]);

    expect(await failureOf(() => createWorkspaceWorkbook(workspace, workspace, 'alpha'))).toBe(
      'exists',
    );
    expect(await failureOf(() => createWorkspaceWorkbook(workspace, base, 'book'))).toBe('outside');
    expect(await exists(path.join(base, 'book'))).toBe(false);
  });
});

describe('workbook 是叶子：不在里面新建 / 改名', () => {
  it('工作区根本身是 workbook：新建文件夹 / workbook 都拒（inside-workbook），磁盘零变化', async () => {
    const bookRoot = path.join(base, 'showcase');
    await mkdir(path.join(bookRoot, 'items'), { recursive: true });
    await writeFile(path.join(bookRoot, 'index.sd'), 'version = 2\n', 'utf8');

    expect(await failureOf(() => createWorkspaceFolder(bookRoot, bookRoot, 'fresh'))).toBe(
      'inside-workbook',
    );
    expect(await failureOf(() => createWorkspaceWorkbook(bookRoot, bookRoot, 'newbook'))).toBe(
      'inside-workbook',
    );
    // sheet 子目录也在 workbook 里面：一样拒。
    expect(
      await failureOf(() => createWorkspaceFolder(bookRoot, path.join(bookRoot, 'items'), 'fresh')),
    ).toBe('inside-workbook');

    expect((await readdir(bookRoot)).sort()).toEqual(['index.sd', 'items']);
    expect(await readdir(path.join(bookRoot, 'items'))).toEqual([]);
  });

  it('普通目录里的 workbook 作为父目录也拒；普通目录照常允许', async () => {
    const alpha = path.join(workspace, 'alpha');
    expect(await failureOf(() => createWorkspaceFolder(workspace, alpha, 'fresh'))).toBe(
      'inside-workbook',
    );
    expect(await failureOf(() => createWorkspaceWorkbook(workspace, alpha, 'book'))).toBe(
      'inside-workbook',
    );
    expect(await exists(path.join(alpha, 'fresh'))).toBe(false);
    expect(await exists(path.join(alpha, 'book'))).toBe(false);

    const plain = path.join(workspace, 'plain', 'inside');
    expect(await createWorkspaceFolder(workspace, path.join(workspace, 'plain'), 'inside')).toBe(
      plain,
    );
  });

  it('重命名 workbook 自己允许；workbook 里面的目录（含根 workbook）拒', async () => {
    const inner = path.join(workspace, 'alpha', 'inner');
    await mkdir(inner, { recursive: true });
    expect(await failureOf(() => renameWorkspaceEntry(workspace, inner, 'renamed'))).toBe(
      'inside-workbook',
    );
    expect(await exists(inner)).toBe(true);
    expect(await exists(path.join(workspace, 'alpha', 'renamed'))).toBe(false);

    // workbook 自己可以改名（父目录不是 workbook）。
    await renameWorkspaceEntry(workspace, path.join(workspace, 'alpha'), 'alpha-2');
    expect(await exists(path.join(workspace, 'alpha-2', 'index.sd'))).toBe(true);

    // 根目录本身是 workbook：里面的目录不能改名。
    const bookRoot = path.join(base, 'showcase');
    await mkdir(path.join(bookRoot, 'items'), { recursive: true });
    await writeFile(path.join(bookRoot, 'index.sd'), 'version = 2\n', 'utf8');
    expect(
      await failureOf(() =>
        renameWorkspaceEntry(bookRoot, path.join(bookRoot, 'items'), 'renamed'),
      ),
    ).toBe('inside-workbook');
    expect(await exists(path.join(bookRoot, 'items'))).toBe(true);
  });
});

describe('renameWorkspaceEntry', () => {
  it('普通目录改名：磁盘上旧名消失、新名保留里面的内容', async () => {
    await mkdir(path.join(workspace, 'plain', 'child'));
    const result = await renameWorkspaceEntry(workspace, path.join(workspace, 'plain'), 'renamed');
    expect(result.from).toBe(path.join(workspace, 'plain'));
    expect(result.to).toBe(path.join(workspace, 'renamed'));
    expect(await exists(path.join(workspace, 'plain'))).toBe(false);
    expect((await stat(path.join(workspace, 'renamed', 'child'))).isDirectory()).toBe(true);
  });

  it('workbook 目录改名：index.sd 原样保留', async () => {
    await renameWorkspaceEntry(workspace, path.join(workspace, 'alpha'), 'beta');
    expect(await exists(path.join(workspace, 'alpha'))).toBe(false);
    expect(await readFile(path.join(workspace, 'beta', 'index.sd'), 'utf8')).toBe('version = 2\n');
  });

  it('目标已存在 / 非法名：拒，源与目标都零变化', async () => {
    await mkdir(path.join(workspace, 'other'));
    expect(
      await failureOf(() =>
        renameWorkspaceEntry(workspace, path.join(workspace, 'plain'), 'other'),
      ),
    ).toBe('exists');
    expect((await stat(path.join(workspace, 'plain'))).isDirectory()).toBe(true);
    expect((await stat(path.join(workspace, 'other'))).isDirectory()).toBe(true);

    expect(
      await failureOf(() =>
        renameWorkspaceEntry(workspace, path.join(workspace, 'plain'), 'bad/name'),
      ),
    ).toBe('invalid-name');
    expect(await exists(path.join(workspace, 'bad'))).toBe(false);
  });

  it('越界 / 工作区根自己 / 源不存在 / 源是文件：拒', async () => {
    expect(
      await failureOf(() => renameWorkspaceEntry(workspace, path.join(base, 'outside'), 'x')),
    ).toBe('outside');
    expect(await failureOf(() => renameWorkspaceEntry(workspace, workspace, 'x'))).toBe('outside');
    expect(
      await failureOf(() => renameWorkspaceEntry(workspace, path.join(workspace, 'nope'), 'x')),
    ).toBe('missing');
    await writeFile(path.join(workspace, 'notes.txt'), 'x', 'utf8');
    expect(
      await failureOf(() =>
        renameWorkspaceEntry(workspace, path.join(workspace, 'notes.txt'), 'notes2.txt'),
      ),
    ).toBe('not-directory');
    expect(await exists(path.join(base, 'x'))).toBe(false);
  });

  it('被改的 workbook 脏着：拒（dirty），磁盘零变化', async () => {
    const alpha = path.join(workspace, 'alpha');
    const seen: string[] = [];
    expect(
      await failureOf(() =>
        renameWorkspaceEntry(workspace, alpha, 'alpha-renamed', {
          isOpenDirty: (dir) => {
            seen.push(dir);
            return true;
          },
        }),
      ),
    ).toBe('dirty');
    expect(seen).toEqual([alpha]);
    expect(await readFile(path.join(alpha, 'index.sd'), 'utf8')).toBe('version = 2\n');
    expect(await exists(path.join(workspace, 'alpha-renamed'))).toBe(false);

    // 回调返回 false：放行。
    await renameWorkspaceEntry(workspace, alpha, 'alpha-renamed', { isOpenDirty: () => false });
    expect(await exists(path.join(workspace, 'alpha-renamed'))).toBe(true);
  });
});
