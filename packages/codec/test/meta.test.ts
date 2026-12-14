import { describe, expect, it } from 'vitest';
import { loadMeta, saveMeta } from '../src/index.js';

describe('loadMeta', () => {
  it('空文件是合法的空表', () => {
    expect(loadMeta('')).toEqual({ table: {}, issues: [] });
  });

  it('读出标量、嵌套表与数组', () => {
    const { table, issues } = loadMeta(
      'title = "demo"\nrows = 3\nfrozen = true\nlist = ["a", "b"]\n\n[layout]\ncolumns = 4\n',
    );
    expect(issues).toEqual([]);
    expect(table).toEqual({
      title: 'demo',
      rows: 3,
      frozen: true,
      list: ['a', 'b'],
      layout: { columns: 4 },
    });
  });

  it('日期解析成 Date，数值与文本不被改写', () => {
    const { table } = loadMeta('day = 2026-01-02\nratio = 0.5\ncode = "007"\n');
    expect(table?.day).toBeInstanceOf(Date);
    expect(table?.ratio).toBe(0.5);
    expect(table?.code).toBe('007');
  });

  it('解析失败返回结构化诊断，不抛裸错', () => {
    const result = loadMeta('a = \n');
    expect(result.table).toBeNull();
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0]).toMatchObject({ level: 'error', code: 'meta/parse-error' });
    expect(result.issues[0]?.row).toBeGreaterThan(0);
  });

  it('重复键这类语法错误也走同一套诊断', () => {
    const result = loadMeta('a = 1\na = 2\n');
    expect(result.table).toBeNull();
    expect(result.issues[0]?.code).toBe('meta/parse-error');
  });
});

describe('saveMeta', () => {
  it('写出的文本能被读回同样的表', () => {
    const table = { title: 'demo', rows: 3, nested: { list: ['a', 1, true] } };
    const saved = saveMeta(table);
    expect(saved.issues).toEqual([]);
    expect(loadMeta(saved.text ?? '').table).toEqual(table);
  });

  it('日期往返仍是日期', () => {
    const day = new Date(Date.UTC(2026, 0, 2));
    const saved = saveMeta({ day });
    const loaded = loadMeta(saved.text ?? '').table?.day;
    expect(loaded).toBeInstanceOf(Date);
    expect((loaded as Date).toISOString()).toBe(day.toISOString());
  });

  it('无法写成 TOML 的值报结构化错误，不静默丢弃', () => {
    const saved = saveMeta({ bad: undefined } as unknown as Record<string, string>);
    expect(saved.text).toBeNull();
    expect(saved.issues[0]).toMatchObject({ level: 'error', code: 'meta/serialize-error' });
  });

  it('NaN、函数、循环引用都拒绝写出', () => {
    expect(saveMeta({ x: Number.NaN }).text).toBeNull();
    expect(saveMeta({ x: (() => 1) as never }).text).toBeNull();

    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    expect(saveMeta(cycle as never).text).toBeNull();
  });

  it('注释不是数据：整份写回会丢注释（Document 保存要走行级 patch）', () => {
    const table = loadMeta('# 顶部注释\nname = "x" # 行尾注释\n').table;
    expect(saveMeta(table ?? {}).text).toBe('name = "x"\n');
  });
});
