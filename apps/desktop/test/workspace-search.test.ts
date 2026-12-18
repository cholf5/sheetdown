import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createWorkspaceSearchService,
  WORKSPACE_SEARCH_CACHE_CHARS,
} from '../src/main/workspace-search.js';
import type { WorkspaceSearchHit, WorkspaceSearchResult } from '../src/shared/ipc.js';
import {
  findTextMatch,
  snippetAround,
  WORKSPACE_SEARCH_FILE_SIZE_LIMIT,
  WORKSPACE_SEARCH_LIMIT,
  WORKSPACE_SEARCH_SNIPPET_MAX,
} from '../src/shared/workspace-search.js';

const roots: string[] = [];
const cleanups: (() => void)[] = [];

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-search-'));
  roots.push(root);
  cleanups.push(() => undefined);
  return root;
}

interface SheetSpec {
  readonly name: string;
  readonly data: string;
  readonly formula?: string;
}

async function makeWorkbook(workspace: string, dir: string, sheets: readonly SheetSpec[]) {
  const book = path.join(workspace, dir);
  await mkdir(book, { recursive: true });
  await writeFile(path.join(book, 'index.sd'), 'version = 2\n', 'utf8');
  for (const sheet of sheets) {
    const sheetDir = path.join(book, sheet.name);
    await mkdir(sheetDir, { recursive: true });
    await writeFile(path.join(sheetDir, 'data.tsv'), sheet.data, 'utf8');
    if (sheet.formula !== undefined) {
      await writeFile(path.join(sheetDir, 'formula.tsv'), sheet.formula, 'utf8');
    }
  }
}

async function makeWorkspace(sheets: readonly SheetSpec[] = []): Promise<string> {
  const root = await makeRoot();
  const workspace = path.join(root, 'project');
  await mkdir(workspace, { recursive: true });
  if (sheets.length > 0) await makeWorkbook(workspace, 'book', sheets);
  return workspace;
}

function run(
  service: ReturnType<typeof createWorkspaceSearchService>,
  root: string | null,
  query: string,
  options: { caseSensitive?: boolean; wholeCell?: boolean; requestId?: string } = {},
): Promise<WorkspaceSearchResult> {
  return service.search(root, {
    requestId: options.requestId ?? `r-${query}`,
    query,
    caseSensitive: options.caseSensitive ?? false,
    wholeCell: options.wholeCell ?? false,
  });
}

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true });
  }
  for (const cleanup of cleanups.splice(0)) cleanup();
});

describe('findTextMatch', () => {
  it('子串匹配默认不区分大小写；区分大小写后只认原样', () => {
    expect(findTextMatch('Cat food', 'cat', { caseSensitive: false, wholeCell: false })).toEqual({
      start: 0,
      length: 3,
    });
    expect(findTextMatch('Cat food', 'cat', { caseSensitive: true, wholeCell: false })).toBeNull();
    expect(findTextMatch('a cat here', 'cat', { caseSensitive: true, wholeCell: false })).toEqual({
      start: 2,
      length: 3,
    });
  });

  it('整格匹配只认全串；大小写规则同样生效', () => {
    expect(findTextMatch('cat', 'CAT', { caseSensitive: false, wholeCell: true })).toEqual({
      start: 0,
      length: 3,
    });
    expect(findTextMatch('cat food', 'cat', { caseSensitive: false, wholeCell: true })).toBeNull();
    expect(findTextMatch('cat', 'cat', { caseSensitive: true, wholeCell: true })).toEqual({
      start: 0,
      length: 3,
    });
  });

  it('空查询不算命中', () => {
    expect(findTextMatch('cat', '', { caseSensitive: false, wholeCell: false })).toBeNull();
    expect(findTextMatch('cat', '', { caseSensitive: false, wholeCell: true })).toBeNull();
  });
});

describe('snippetAround', () => {
  it('长文本在命中两侧截断并加省略号，高亮位置落在片段里', () => {
    const text = `${'a'.repeat(200)}needle${'b'.repeat(200)}`;
    const snippet = snippetAround(text, { start: 200, length: 6 }, 40);
    expect(snippet.text.startsWith('…')).toBe(true);
    expect(snippet.text.endsWith('…')).toBe(true);
    expect(Array.from(snippet.text).length).toBeLessThanOrEqual(40);
    expect(snippet.text.slice(snippet.matchStart, snippet.matchStart + snippet.matchLength)).toBe(
      'needle',
    );
  });

  it('命中在开头 / 结尾时不加多余的省略号', () => {
    const start = snippetAround('needle at the start', { start: 0, length: 6 }, 20);
    expect(start.text.startsWith('…')).toBe(false);
    expect(start.text.slice(start.matchStart, start.matchStart + start.matchLength)).toBe('needle');

    const text = 'the needle';
    const end = snippetAround(text, { start: 4, length: 6 }, 20);
    expect(end.text.endsWith('…')).toBe(false);
    expect(end.text.slice(end.matchStart, end.matchStart + end.matchLength)).toBe('needle');
  });

  it('命中本身长于片段上限时只截前一段，且不会切坏代理对', () => {
    const text = `😀😀${'x'.repeat(60)}`;
    const snippet = snippetAround(text, { start: 0, length: 62 }, 10);
    expect(Array.from(snippet.text).length).toBeLessThanOrEqual(10);
    expect([...snippet.text].slice(0, 2).join('')).toBe('😀😀');
    expect(snippet.matchStart).toBe(0);
  });

  it('默认片段上限来自共享常量', () => {
    const text = 'x'.repeat(WORKSPACE_SEARCH_SNIPPET_MAX + 40);
    const snippet = snippetAround(text, { start: 10, length: 3 });
    expect(Array.from(snippet.text).length).toBeLessThanOrEqual(WORKSPACE_SEARCH_SNIPPET_MAX);
  });
});

describe('createWorkspaceSearchService', () => {
  it('值 + 公式都搜；相对路径 / sheet / 坐标 / 片段高亮齐备；表头参与搜索', async () => {
    const workspace = await makeWorkspace();
    await makeWorkbook(workspace, 'alpha', [
      {
        name: 'alpha-data',
        data: 'id\tlabel\n1\tNeedle in alpha\n2\tneedle again\n',
      },
    ]);
    await makeWorkbook(workspace, 'nested/beta', [
      {
        name: 'beta-data',
        data: 'id\tlabel\n1\tneedle in beta\n',
        formula: 'B2\t=UPPER("needle")\n',
      },
    ]);

    const service = createWorkspaceSearchService({ cacheChars: 1024 * 1024 });
    const result = await run(service, workspace, 'needle');
    cleanups.push(() => service.close());

    expect(result.status).toBe('ok');
    expect(result.total).toBe(4);
    expect(result.truncated).toBe(false);
    expect(result.skipped).toEqual([]);
    expect(result.scannedWorkbooks).toBe(2);
    expect(result.scannedFiles).toBe(3);

    const alpha = result.hits.filter((hit) => hit.workbookRelative === 'alpha');
    expect(alpha.map((hit) => hit.coordinate)).toEqual(['B2', 'B3']);
    expect(alpha[0]).toMatchObject({
      sheet: 'alpha-data',
      row: 1,
      column: 1,
      kind: 'value',
    });
    expect(
      alpha[0]?.snippet.slice(
        alpha[0].snippetMatchStart,
        alpha[0].snippetMatchStart + alpha[0].snippetMatchLength,
      ),
    ).toBe('Needle');

    const formula = result.hits.find((hit) => hit.kind === 'formula');
    expect(formula).toMatchObject({
      workbookRelative: 'nested/beta',
      sheet: 'beta-data',
      coordinate: 'B2',
      kind: 'formula',
    });

    const header = await run(service, workspace, 'label');
    expect(header.hits.some((hit) => hit.coordinate === 'B1')).toBe(true);
  });

  it('根目录本身是 workbook：能搜到，workbookRelative 用根目录基名，workbookPath 是根绝对路径', async () => {
    const parent = await makeRoot();
    const workspace = path.join(parent, 'showcase');
    await makeWorkbook(parent, 'showcase', [
      {
        name: 'items',
        data: 'id\tlabel\n1\troot needle\n2\tplain\n',
      },
    ]);
    const service = createWorkspaceSearchService();
    cleanups.push(() => service.close());

    const result = await run(service, workspace, 'needle');
    expect(result.status).toBe('ok');
    expect(result.scannedWorkbooks).toBe(1);
    expect(result.scannedFiles).toBe(1);
    expect(result.hits).toHaveLength(1);
    expect(result.hits[0]).toMatchObject({
      workbookPath: workspace,
      workbookRelative: 'showcase',
      sheet: 'items',
      row: 1,
      column: 1,
      coordinate: 'B2',
      kind: 'value',
    });
  });

  it('区分大小写与整格匹配会改变命中数', async () => {
    const workspace = await makeWorkspace([
      { name: 'data', data: 'id\tlabel\n1\tNeedle\n2\tneedle\n3\tneedle in a haystack\n' },
    ]);
    const service = createWorkspaceSearchService();
    cleanups.push(() => service.close());

    expect((await run(service, workspace, 'needle')).total).toBe(3);
    expect((await run(service, workspace, 'needle', { caseSensitive: true })).total).toBe(2);
    expect((await run(service, workspace, 'Needle', { caseSensitive: true })).total).toBe(1);
    expect(
      (await run(service, workspace, 'needle', { caseSensitive: true, wholeCell: true })).total,
    ).toBe(1);
    expect((await run(service, workspace, 'needle', { wholeCell: true })).total).toBe(2);
  });

  it('命中超过上限：只留 limit 条并标 truncated', async () => {
    const workspace = await makeWorkspace([
      {
        name: 'data',
        data: ['needle', 'needle', 'needle', 'needle', 'needle'].join('\n'),
      },
    ]);
    const service = createWorkspaceSearchService({ limit: 3 });
    cleanups.push(() => service.close());

    const result = await run(service, workspace, 'needle');
    expect(result.total).toBe(3);
    expect(result.hits).toHaveLength(3);
    expect(result.truncated).toBe(true);
    expect(result.limit).toBe(3);
  });

  it('超过文件大小上限：跳过并点名，不静默', async () => {
    const workspace = await makeWorkspace([
      {
        name: 'big-data',
        data: 'needle\n'.repeat(20),
      },
      {
        name: 'big-formula',
        data: 'id\tv\n1\tneedle\n',
        formula: `B2\t=CONCAT(${'"x",'.repeat(20)}"needle")\n`,
      },
    ]);
    const service = createWorkspaceSearchService({ fileSizeLimit: 40 });
    cleanups.push(() => service.close());

    const result = await run(service, workspace, 'needle');
    expect(result.total).toBe(1);
    expect(result.hits[0]).toMatchObject({ sheet: 'big-formula', coordinate: 'B2', kind: 'value' });
    expect(result.skipped.map((file) => `${file.sheet}/${file.file}`)).toEqual([
      'big-data/data.tsv',
      'big-formula/formula.tsv',
    ]);
    expect(result.skipped.every((file) => file.reason === 'too-large')).toBe(true);
  });

  it('新查询取消旧查询：旧结果不带部分命中，也不再推送', async () => {
    const workspace = await makeWorkspace();
    for (const name of ['a', 'b', 'c', 'd']) {
      await makeWorkbook(workspace, name, [{ name: 'data', data: `id\tv\n1\tneedle-${name}\n` }]);
    }
    const service = createWorkspaceSearchService();
    cleanups.push(() => service.close());

    const progressA: string[] = [];
    let bPromise: Promise<WorkspaceSearchResult> | null = null;
    const aPromise = service.search(
      workspace,
      { requestId: 'a', query: 'needle', caseSensitive: false, wholeCell: false },
      (progress) => {
        progressA.push(`${progress.requestId}:${progress.hits.length}`);
        if (bPromise === null) {
          bPromise = service.search(workspace, {
            requestId: 'b',
            query: 'needle',
            caseSensitive: false,
            wholeCell: false,
          });
        }
      },
    );

    const a = await aPromise;
    // 回调里才赋值，TS 的控制流收窄看不到它；显式按"可能是 null"处理。
    const b = (await bPromise) as WorkspaceSearchResult | null;
    if (b === null) throw new Error('第二个搜索没有启动');

    expect(a.status).toBe('canceled');
    expect(a.hits).toEqual([]);
    expect(a.total).toBe(0);
    expect(progressA).toHaveLength(1);
    expect(progressA[0]?.startsWith('a:')).toBe(true);
    expect(b.status).toBe('ok');
    expect(b.total).toBe(4);
  });

  it('缓存按 mtime + size 认文件：文件真的变了就重新读', async () => {
    const workspace = await makeWorkspace([{ name: 'data', data: 'id\tv\n1\told\n' }]);
    const service = createWorkspaceSearchService();
    cleanups.push(() => service.close());

    expect((await run(service, workspace, 'old')).total).toBe(1);
    await writeFile(path.join(workspace, 'book', 'data', 'data.tsv'), 'id\tv\n1\tnewer\n', 'utf8');
    expect((await run(service, workspace, 'old')).total).toBe(0);
    expect((await run(service, workspace, 'newer')).total).toBe(1);
  });

  it('没有工作区 / 空工作区 / 空查询都有人话（或不搜），不抛异常', async () => {
    const service = createWorkspaceSearchService();
    cleanups.push(() => service.close());

    const noWorkspace = await run(service, null, 'needle');
    expect(noWorkspace.status).toBe('no-workspace');
    expect(noWorkspace.message).toContain('工作区');

    const empty = await run(service, await makeWorkspace(), 'needle');
    expect(empty.status).toBe('ok');
    expect(empty.scannedWorkbooks).toBe(0);
    expect(empty.hits).toEqual([]);

    const blank = await run(service, await makeWorkspace(), '   ');
    expect(blank.status).toBe('ok');
    expect(blank.hits).toEqual([]);
  });
});

describe('搜索常量', () => {
  it('结果上限 500、单文件 16MB、缓存上限为正数', () => {
    expect(WORKSPACE_SEARCH_LIMIT).toBe(500);
    expect(WORKSPACE_SEARCH_FILE_SIZE_LIMIT).toBe(16 * 1024 * 1024);
    expect(WORKSPACE_SEARCH_CACHE_CHARS).toBeGreaterThan(0);
  });

  it('命中形状固定（坐标是 0 起算，A1 单独给出）', () => {
    const hit: WorkspaceSearchHit = {
      workbookPath: '/w/b',
      workbookRelative: 'b',
      sheet: 'data',
      row: 0,
      column: 1,
      coordinate: 'B1',
      kind: 'value',
      snippet: 'x',
      snippetMatchStart: 0,
      snippetMatchLength: 1,
    };
    expect(hit.coordinate).toBe('B1');
  });
});
