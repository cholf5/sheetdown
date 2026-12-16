import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createRecentStore,
  pathCaseModeFor,
  probeRecent,
  RECENT_FILE_NAME,
  type RecentEntry,
  rebasePath,
  recentKey,
  relativeUnder,
  remapRecentEntries,
} from '../src/main/recent.js';

let root: string;
let file: string;

function entry(dir: string, openedAt = '2026-01-01T00:00:00.000Z'): RecentEntry {
  return { path: dir, name: path.basename(dir), openedAt };
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'sheetdown-recent-'));
  file = path.join(root, 'profile', RECENT_FILE_NAME);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('createRecentStore：记录与去重', () => {
  it('记绝对路径、目录名与时间；重复打开只更新时间并提到顶部', async () => {
    const store = createRecentStore(file, { caseMode: 'insensitive' });
    await store.load();

    const first = new Date('2026-01-01T00:00:00.000Z');
    const second = new Date('2026-01-02T00:00:00.000Z');
    const alpha = path.join(root, 'Books', 'Alpha');
    await store.record(alpha, first);

    const entries = await store.record(`${path.join(root, 'books', 'alpha')}${path.sep}`, second);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.path).toBe(path.resolve(path.join(root, 'books', 'alpha')));
    expect(entries[0]?.name).toBe('alpha');
    expect(entries[0]?.openedAt).toBe(second.toISOString());
    expect(store.list()).toHaveLength(1);
  });

  it('Linux 语义：ETL 与 etl 是两条记录', async () => {
    const store = createRecentStore(file, { caseMode: 'sensitive' });
    await store.load();

    await store.record(path.join(root, 'ETL'));
    const entries = await store.record(path.join(root, 'etl'));

    expect(entries.map((item) => item.name)).toEqual(['etl', 'ETL']);
    expect(entries[1]?.path).toBe(path.join(root, 'ETL'));
  });

  it('Windows 语义：ETL 与 etl 合并成一条并更新时间', async () => {
    const store = createRecentStore(file, { caseMode: 'insensitive' });
    await store.load();

    const first = new Date('2026-01-01T00:00:00.000Z');
    const second = new Date('2026-01-02T00:00:00.000Z');
    await store.record(path.join(root, 'ETL'), first);
    const entries = await store.record(path.join(root, 'etl'), second);

    expect(entries).toHaveLength(1);
    expect(entries[0]?.path).toBe(path.join(root, 'etl'));
    expect(entries[0]?.openedAt).toBe(second.toISOString());
  });

  it('平台映射：Windows / macOS 折叠大小写，Linux 保留', () => {
    expect(pathCaseModeFor('win32')).toBe('insensitive');
    expect(pathCaseModeFor('darwin')).toBe('insensitive');
    expect(pathCaseModeFor('linux')).toBe('sensitive');

    const upper = path.join(root, 'ETL');
    const lower = path.join(root, 'etl');
    expect(recentKey(upper, 'insensitive')).toBe(recentKey(lower, 'insensitive'));
    expect(recentKey(upper, 'sensitive')).not.toBe(recentKey(lower, 'sensitive'));
  });

  it('最新在前，最多 10 条', async () => {
    const store = createRecentStore(file);
    await store.load();

    for (let index = 0; index < 12; index += 1) {
      const at = new Date(Date.UTC(2026, 0, 1, 0, 0, index));
      await store.record(path.join(root, `book-${index}`), at);
    }

    const entries = store.list();
    expect(entries).toHaveLength(10);
    expect(entries[0]?.name).toBe('book-11');
    expect(entries[9]?.name).toBe('book-2');
  });
});

describe('createRecentStore：读盘与写盘', () => {
  it('文件不存在：当空列表，不抛', async () => {
    const store = createRecentStore(path.join(root, 'nothing', RECENT_FILE_NAME));
    await expect(store.load()).resolves.toBeUndefined();
    expect(store.list()).toEqual([]);
  });

  it('坏 JSON / 形状不对：当空列表；非法条目被丢掉，合法条目保留', async () => {
    const store = createRecentStore(file);
    await mkdir(path.dirname(file), { recursive: true });

    await writeFile(file, '{ not json', 'utf8');
    await store.load();
    expect(store.list()).toEqual([]);

    await writeFile(
      file,
      JSON.stringify({
        entries: [
          42,
          { path: 'relative/path', openedAt: '2026-01-01T00:00:00.000Z' },
          { path: path.join(root, 'bad-time'), openedAt: '不是时间' },
          { path: path.join(root, 'valid'), openedAt: '2026-01-01T00:00:00.000Z' },
          { path: path.join(root, 'valid'), openedAt: '2026-01-02T00:00:00.000Z' },
        ],
      }),
      'utf8',
    );
    await store.load();
    expect(store.list()).toEqual([
      { path: path.join(root, 'valid'), name: 'valid', openedAt: '2026-01-01T00:00:00.000Z' },
    ]);
  });

  it('落盘是临时文件 + rename：目录里只留最终文件，没有半份 JSON', async () => {
    const store = createRecentStore(file);
    await store.load();

    await store.record(path.join(root, 'first'));
    await store.record(path.join(root, 'second'));

    const profile = path.dirname(file);
    expect(await readdir(profile)).toEqual([RECENT_FILE_NAME]);
    const parsed = JSON.parse(await readFile(file, 'utf8')) as { entries: RecentEntry[] };
    expect(parsed.entries.map((item) => item.name)).toEqual(['second', 'first']);
  });

  it('load 也按 10 条截断', async () => {
    await mkdir(path.dirname(file), { recursive: true });
    const entries = Array.from({ length: 14 }, (_value, index) =>
      entry(path.join(root, `loaded-${index}`)),
    );
    await writeFile(file, JSON.stringify({ entries }), 'utf8');

    const store = createRecentStore(file);
    await store.load();
    expect(store.list()).toHaveLength(10);
  });
});

describe('createRecentStore：移除与清空', () => {
  it('移除按规范化键匹配（大小写 / 末尾斜杠），并写回磁盘', async () => {
    const store = createRecentStore(file, { caseMode: 'insensitive' });
    await store.load();

    await store.record(path.join(root, 'Case', 'Book'));
    await store.record(path.join(root, 'other'));

    const entries = await store.remove(`${path.join(root, 'case', 'book')}${path.sep}`);
    expect(entries.map((item) => item.name)).toEqual(['other']);

    const parsed = JSON.parse(await readFile(file, 'utf8')) as { entries: RecentEntry[] };
    expect(parsed.entries.map((item) => item.name)).toEqual(['other']);
  });

  it('清除列表：内存与磁盘都空', async () => {
    const store = createRecentStore(file);
    await store.load();

    await store.record(path.join(root, 'a'));
    await store.record(path.join(root, 'b'));
    expect(await store.clear()).toEqual([]);

    const parsed = JSON.parse(await readFile(file, 'utf8')) as { entries: RecentEntry[] };
    expect(parsed.entries).toEqual([]);
  });
});

describe('probeRecent：存在性探测', () => {
  it('目录为 true；不存在 / 是文件为 false', async () => {
    const existing = path.join(root, 'exists');
    await mkdir(existing);
    const filePath = path.join(root, 'plain.txt');
    await writeFile(filePath, 'x', 'utf8');
    const missing = path.join(root, 'missing');

    const items = await probeRecent([entry(existing), entry(filePath), entry(missing)]);
    expect(items.map((item) => item.exists)).toEqual([true, false, false]);
    expect(items.map((item) => item.path)).toEqual([existing, filePath, missing]);
  });
});

describe('路径归属与最近列表同步（改名）', () => {
  it('relativeUnder / rebasePath 按路径段判断：alpha2 不属于 alpha；大小写策略可注入', () => {
    const alpha = path.join(root, 'alpha');
    expect(relativeUnder(alpha, alpha)).toBe('');
    expect(relativeUnder(alpha, path.join(alpha, 'inner'))).toBe('inner');
    expect(relativeUnder(alpha, path.join(root, 'alpha2'))).toBeNull();
    expect(relativeUnder(alpha, path.join(root, 'other'))).toBeNull();
    expect(relativeUnder(alpha, path.join(root, 'ALPHA', 'inner'), 'insensitive')).toBe('inner');
    expect(relativeUnder(alpha, path.join(root, 'ALPHA', 'inner'), 'sensitive')).toBeNull();
    expect(rebasePath(alpha, path.join(root, 'beta'), path.join(alpha, 'inner'))).toBe(
      path.join(root, 'beta', 'inner'),
    );
    expect(rebasePath(alpha, path.join(root, 'beta'), path.join(root, 'alpha2'))).toBeNull();
  });

  it('remapRecentEntries：目录改名带动下面所有条目；workbook 改名更新路径与显示名', () => {
    const nested = path.join(root, 'nested');
    const entries: RecentEntry[] = [
      entry(path.join(nested, 'beta'), '2026-01-03T00:00:00.000Z'),
      entry(path.join(root, 'alpha'), '2026-01-02T00:00:00.000Z'),
      entry(path.join(nested, 'deep', 'gamma'), '2026-01-01T00:00:00.000Z'),
      entry(path.join(root, 'nested2', 'beta'), '2026-01-04T00:00:00.000Z'),
    ];
    const moved = remapRecentEntries(entries, nested, path.join(root, 'moved'));
    expect(moved.map((item) => item.path)).toEqual([
      path.join(root, 'moved', 'beta'),
      path.join(root, 'alpha'),
      path.join(root, 'moved', 'deep', 'gamma'),
      path.join(root, 'nested2', 'beta'),
    ]);
    expect(moved[0]?.openedAt).toBe('2026-01-03T00:00:00.000Z');
    expect(moved[1]).toBe(entries[1]);

    const renamedBook = remapRecentEntries(
      entries,
      path.join(root, 'alpha'),
      path.join(root, 'omega'),
    );
    expect(renamedBook[1]?.path).toBe(path.join(root, 'omega'));
    expect(renamedBook[1]?.name).toBe('omega');
  });

  it('store.renamePath：改内存与磁盘；不匹配时原样不动', async () => {
    const store = createRecentStore(file, { caseMode: 'insensitive' });
    await store.load();
    const nested = path.join(root, 'nested');
    await store.record(path.join(nested, 'beta'), new Date('2026-01-01T00:00:00.000Z'));
    await store.record(path.join(root, 'alpha'), new Date('2026-01-02T00:00:00.000Z'));

    const unchanged = await store.renamePath(path.join(root, 'nope'), path.join(root, 'x'));
    expect(unchanged.map((item) => item.name)).toEqual(['alpha', 'beta']);

    const next = await store.renamePath(nested, path.join(root, 'moved'));
    expect(next.map((item) => item.path)).toEqual([
      path.join(root, 'alpha'),
      path.join(root, 'moved', 'beta'),
    ]);
    expect(next.map((item) => item.name)).toEqual(['alpha', 'beta']);
    const parsed = JSON.parse(await readFile(file, 'utf8')) as { entries: RecentEntry[] };
    expect(parsed.entries.map((item) => item.path)).toEqual(next.map((item) => item.path));
  });
});
