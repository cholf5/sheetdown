import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSettingsStore, SETTINGS_FILE_NAME } from '../src/main/settings.js';

let root: string;
let file: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'sheetdown-settings-'));
  file = path.join(root, 'profile', SETTINGS_FILE_NAME);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('createSettingsStore', () => {
  it('文件不存在：默认没有语言设置，不抛', async () => {
    const store = createSettingsStore(file);
    await expect(store.load()).resolves.toBeUndefined();
    expect(store.current()).toEqual({ version: 1 });
  });

  it('读坏了（坏 JSON / 不是对象 / 不认识的 locale）一律当默认值，不崩', async () => {
    const store = createSettingsStore(file);
    await mkdir(path.dirname(file), { recursive: true });

    await writeFile(file, '{ not json', 'utf8');
    await store.load();
    expect(store.current()).toEqual({ version: 1 });

    await writeFile(file, '[]', 'utf8');
    await store.load();
    expect(store.current()).toEqual({ version: 1 });

    await writeFile(file, JSON.stringify({ version: 1, locale: 'fr' }), 'utf8');
    await store.load();
    expect(store.current()).toEqual({ version: 1 });

    await writeFile(file, JSON.stringify({ version: 1, locale: 'en' }), 'utf8');
    await store.load();
    expect(store.current()).toEqual({ version: 1, locale: 'en' });
  });

  it('setLocale 原子写盘：只留最终文件，重读得到同一个值', async () => {
    const store = createSettingsStore(file);
    await store.load();

    await store.setLocale('en');
    await store.setLocale('zh-CN');

    expect(await readdir(path.dirname(file))).toEqual([SETTINGS_FILE_NAME]);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({
      version: 1,
      locale: 'zh-CN',
    });

    const reopened = createSettingsStore(file);
    await reopened.load();
    expect(reopened.current()).toEqual({ version: 1, locale: 'zh-CN' });
  });

  it('setLocale 不写进 workbook 目录（只认传进来的 userData 路径）', async () => {
    const store = createSettingsStore(file);
    await store.setLocale('en');
    expect(await readdir(root)).toEqual(['profile']);
  });

  it('设置里的非记录键不混进设置（autoSave 默认关，true 才写进去）', async () => {
    const store = createSettingsStore(file);
    await store.load();
    expect(store.current().autoSave).toBeUndefined();

    await store.setAutoSave(false);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ version: 1 });

    await store.setAutoSave(true);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ version: 1, autoSave: true });

    const reopened = createSettingsStore(file);
    await reopened.load();
    expect(reopened.current().autoSave).toBe(true);

    await reopened.setAutoSave(false);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ version: 1 });
  });

  it('setWorkspace 记路径与最近列表；随后 setLocale 不丢工作区', async () => {
    const store = createSettingsStore(file, { caseMode: 'insensitive' });
    await store.load();

    const first = path.join(root, 'Projects', 'Alpha');
    const second = path.join(root, 'Projects', 'Beta');
    await store.setWorkspace(first);
    const settings = await store.setWorkspace(second);
    expect(settings.workspace).toBe(second);
    expect(settings.recentWorkspaces).toEqual([second, first]);

    await store.setLocale('en');

    const reopened = createSettingsStore(file, { caseMode: 'insensitive' });
    await reopened.load();
    expect(reopened.current()).toEqual({
      version: 1,
      locale: 'en',
      workspace: second,
      recentWorkspaces: [second, first],
    });
  });

  it('最近工作区按平台大小写去重，且最多 10 条', async () => {
    const store = createSettingsStore(file, { caseMode: 'insensitive' });
    await store.load();

    await store.setWorkspace(path.join(root, 'ETL'));
    const deduped = await store.setWorkspace(path.join(root, 'etl'));
    expect(deduped.recentWorkspaces).toEqual([path.resolve(path.join(root, 'etl'))]);

    for (let index = 0; index < 12; index += 1) {
      await store.setWorkspace(path.join(root, `book-${index}`));
    }
    expect(store.current().recentWorkspaces).toHaveLength(10);
    expect(store.current().workspace).toBe(path.join(root, 'book-11'));
  });

  it('读设置时丢掉相对路径与坏条目；当前工作区排第一', async () => {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(
      file,
      JSON.stringify({
        version: 1,
        workspace: path.join(root, 'Current'),
        recentWorkspaces: [
          path.join(root, 'Other'),
          path.join(root, 'current'),
          'relative/path',
          42,
        ],
      }),
      'utf8',
    );

    const store = createSettingsStore(file, { caseMode: 'insensitive' });
    await store.load();
    expect(store.current().workspace).toBe(path.join(root, 'Current'));
    expect(store.current().recentWorkspaces).toEqual([
      path.join(root, 'Current'),
      path.join(root, 'Other'),
    ]);

    await writeFile(
      file,
      JSON.stringify({ version: 1, workspace: 'relative', recentWorkspaces: ['nope', 7] }),
      'utf8',
    );
    await store.load();
    expect(store.current()).toEqual({ version: 1 });
  });

  it('setTheme 原子写盘，重读保持；非法 theme 回落到默认（不写进设置）', async () => {
    const store = createSettingsStore(file);
    await store.load();
    expect(store.current().theme).toBeUndefined();

    await store.setTheme('dark');
    expect(store.current().theme).toBe('dark');
    expect(await readdir(path.dirname(file))).toEqual([SETTINGS_FILE_NAME]);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ version: 1, theme: 'dark' });

    const reopened = createSettingsStore(file);
    await reopened.load();
    expect(reopened.current().theme).toBe('dark');

    await reopened.setTheme('system');
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ version: 1, theme: 'system' });

    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ version: 1, theme: 'neon' }), 'utf8');
    await reopened.load();
    expect(reopened.current()).toEqual({ version: 1 });
  });

  it('theme 与其它设置互不覆盖：setAutoSave / setLocale 不丢主题', async () => {
    const store = createSettingsStore(file);
    await store.load();

    await store.setTheme('dark');
    await store.setAutoSave(true);
    await store.setLocale('en');
    expect(store.current()).toEqual({
      version: 1,
      locale: 'en',
      autoSave: true,
      theme: 'dark',
    });

    await store.setAutoSave(false);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({
      version: 1,
      locale: 'en',
      theme: 'dark',
    });
  });
});
