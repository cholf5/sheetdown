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
});
