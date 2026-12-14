import { describe, expect, it } from 'vitest';
import { canonicalizeIndex, loadIndex, saveIndex } from '../src/index.js';

const codes = (issues: readonly { code: string }[]): string[] => issues.map((issue) => issue.code);

/** 取一份"预期合法"的 index；拿不到就说明用例自己写错了。 */
function loaded(source: string | null) {
  const { index } = loadIndex(source);
  if (index === null) throw new Error('预期合法，实际校验失败');
  return index;
}

describe('loadIndex', () => {
  it('文件不存在：不算错误，标记 exists = false', () => {
    const { index, issues } = loadIndex(null);
    expect(issues).toEqual([]);
    expect(index?.exists).toBe(false);
    expect(index?.version).toBeNull();
  });

  it('空文件：合法，缺省当 2 但不补写', () => {
    const { index, issues } = loadIndex('');
    expect(issues).toEqual([]);
    expect(index).toMatchObject({ exists: true, version: null, raw: {} });
    expect(saveIndex(loaded(''))).toBe('');
  });

  it('version = 2 正常读出', () => {
    const source = 'version = 2\n';
    const { index, issues } = loadIndex(source);
    expect(issues).toEqual([]);
    expect(index?.version).toBe(2);
    expect(saveIndex(loaded(source))).toBe('version = 2\n');
  });

  it('version 不是整数是 error', () => {
    const { index, issues } = loadIndex('version = "2"\n');
    expect(index).toBeNull();
    expect(codes(issues)).toEqual(['workbook/invalid-index']);
  });

  it('高版本只 warn，仍可按已知字段读', () => {
    const { index, issues } = loadIndex('version = 9\n');
    expect(index?.version).toBe(9);
    expect(codes(issues)).toEqual(['workbook/future-version']);
    expect(issues[0]?.level).toBe('warn');
  });

  it('出现 sheets：不是 v2 语法，error', () => {
    const { index, issues } = loadIndex('version = 2\nsheets = ["a"]\n');
    expect(index).toBeNull();
    expect(codes(issues)).toEqual(['workbook/invalid-index']);
  });

  it('出现 file：v2 没有路径语义，error', () => {
    const { index, issues } = loadIndex('file = "a.sd"\n');
    expect(index).toBeNull();
    expect(codes(issues)).toEqual(['workbook/invalid-index']);
  });

  it('未知顶层键：逐键 warn，保存时保留', () => {
    const source = 'version = 2\nowner = "me"\ncolor = "red"\n';
    const { index, issues } = loadIndex(source);
    expect(codes(issues)).toEqual(['workbook/unknown-key', 'workbook/unknown-key']);
    expect(saveIndex(loaded(source))).toContain('owner = "me"');
    expect(saveIndex(loaded(source))).toContain('color = "red"');
  });

  it('TOML 语法错：error 带行列', () => {
    const { index, issues } = loadIndex('a = \n');
    expect(index).toBeNull();
    expect(issues[0]?.code).toBe('workbook/invalid-index');
    expect(issues[0]?.row).toBeGreaterThan(0);
  });
});

describe('saveIndex', () => {
  it('文件不存在时主动创建，写 version = 2', () => {
    expect(saveIndex(loaded(null))).toBe('version = 2\n');
  });

  it('写回时丢弃 sheets / file，不自己再造一个', () => {
    const text = saveIndex({
      version: 2,
      exists: true,
      raw: { version: 2, sheets: ['a'], file: 'x' },
    });
    expect(text).toBe('version = 2\n');
  });

  it('缺省不补 version：空表写空', () => {
    expect(saveIndex({ version: null, exists: true, raw: {} })).toBe('');
  });

  it('写不出来是开发错误', () => {
    expect(() => saveIndex({ version: 2, exists: true, raw: { bad: undefined } as never })).toThrow(
      TypeError,
    );
  });
});

describe('canonicalizeIndex', () => {
  it('只重排字节，不改 version 的值', () => {
    expect(canonicalizeIndex('version=3\n')).toBe('version = 3\n');
  });

  it('等值版本与空文件都保持', () => {
    expect(canonicalizeIndex('version = 2\n')).toBe('version = 2\n');
    expect(canonicalizeIndex('')).toBe('');
  });

  it('有 error 时不给文本', () => {
    expect(canonicalizeIndex('sheets = ["a"]\n')).toBeNull();
  });
});
