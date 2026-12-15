import { afterEach, describe, expect, it } from 'vitest';
import { COMMANDS } from '../src/shared/commands.js';
import {
  en,
  getLocale,
  MESSAGES,
  normalizeLocale,
  resolveLocale,
  setLocale,
  t,
  zhCN,
} from '../src/shared/i18n/index.js';

afterEach(() => {
  setLocale('zh-CN');
});

describe('词表：中英键集一致', () => {
  it('en 与 zh-CN 的键集完全相同，且每个值都是非空字符串', () => {
    expect(Object.keys(zhCN).sort()).toEqual(Object.keys(en).sort());
    for (const value of [...Object.values(en), ...Object.values(zhCN)]) {
      expect(typeof value).toBe('string');
      expect(value.length).toBeGreaterThan(0);
    }
    expect(Object.keys(MESSAGES['zh-CN']).sort()).toEqual(Object.keys(en).sort());
  });

  it('所有命令的 titleKey 在中英词表里都有非空标题', () => {
    for (const locale of ['zh-CN', 'en'] as const) {
      setLocale(locale);
      for (const command of COMMANDS) {
        expect(t(command.titleKey).length).toBeGreaterThan(0);
      }
    }
  });
});

describe('t：插值与切换', () => {
  it('按 {name} 插值；未提供的占位符原样保留', () => {
    setLocale('en');
    expect(t('save.noticeSaved', { count: 3 })).toBe('Saved 3 file(s)');
    expect(t('common.codeMessage', { code: 'save/conflict', message: 'boom' })).toBe(
      'save/conflict: boom',
    );
    expect(t('save.noticeSaved')).toBe('Saved {count} file(s)');
    setLocale('zh-CN');
    expect(t('save.noticeSaved', { count: 3 })).toBe('已保存 3 个文件');
    expect(t('common.codeMessage', { code: 'save/conflict', message: 'boom' })).toBe(
      'save/conflict：boom',
    );
  });

  it('setLocale 当场改变 t 的结果，getLocale 反映当前值', () => {
    expect(getLocale()).toBe('zh-CN');
    expect(t('cmd.save')).toBe('保存');
    setLocale('en');
    expect(getLocale()).toBe('en');
    expect(t('cmd.save')).toBe('Save');
  });
});

describe('语言归一与优先级', () => {
  it('zh* → zh-CN，其余一律 en', () => {
    expect(normalizeLocale('zh-CN')).toBe('zh-CN');
    expect(normalizeLocale('zh-TW')).toBe('zh-CN');
    expect(normalizeLocale('zh')).toBe('zh-CN');
    expect(normalizeLocale('en-US')).toBe('en');
    expect(normalizeLocale('ja')).toBe('en');
    expect(normalizeLocale('')).toBe('en');
  });

  it('优先级：SHEETDOWN_LOCALE > 用户设置 > 系统语言', () => {
    expect(resolveLocale({ env: 'en-US', setting: 'zh-CN', system: 'zh-CN' })).toBe('en');
    expect(resolveLocale({ env: '', setting: 'zh-CN', system: 'en-US' })).toBe('zh-CN');
    expect(resolveLocale({ env: undefined, setting: undefined, system: 'zh-TW' })).toBe('zh-CN');
    expect(resolveLocale({ env: undefined, setting: undefined, system: 'ja' })).toBe('en');
    // 设置里不认识的值当作没设置，回落到系统语言
    expect(resolveLocale({ env: undefined, setting: 'fr', system: 'en-US' })).toBe('en');
  });
});
