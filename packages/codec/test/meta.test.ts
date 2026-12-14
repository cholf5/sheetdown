import type { SheetMeta } from '@sheetdown/model';
import { describe, expect, it } from 'vitest';
import { loadMeta, saveMeta } from '../src/index.js';

const codes = (issues: readonly { code: string }[]): string[] => issues.map((issue) => issue.code);

const load = (source: string): SheetMeta => {
  const { meta, issues } = loadMeta(source);
  if (meta === null) throw new Error(`预期合法，实际报错：${codes(issues).join(', ')}`);
  return meta;
};

describe('已知字段', () => {
  it('完整文件：五个字段都读出来', () => {
    const { meta, issues } = loadMeta(
      'version = 2\nname = "道具表"\norder = 3\nfreeze_rows = 1\nfreeze_cols = 2\n',
    );
    expect(issues).toEqual([]);
    expect(meta).toMatchObject({
      version: 2,
      name: '道具表',
      order: 3,
      freezeRows: 1,
      freezeCols: 2,
    });
  });

  it('缺省是 null，不是 0 也不是空串', () => {
    const { meta, issues } = loadMeta('name = "x"\n');
    expect(issues).toEqual([]);
    expect(meta).toMatchObject({
      version: null,
      name: 'x',
      order: null,
      freezeRows: null,
      freezeCols: null,
    });
  });

  it('空文件 = 全部缺省，且不是错误', () => {
    const { meta, issues } = loadMeta('');
    expect(issues).toEqual([]);
    expect(meta?.raw).toEqual({});
    expect(meta?.version).toBeNull();
  });

  it('freeze = 0 与"没有冻结字段"是两回事', () => {
    expect(load('freeze_rows = 0\n').freezeRows).toBe(0);
    expect(load('name = "x"\n').freezeRows).toBeNull();
  });
});

describe('version', () => {
  it('高于本版只 warn，不阻断（存过一次新版不该打不开）', () => {
    const { meta, issues } = loadMeta('version = 9\nname = "x"\n');
    expect(meta).not.toBeNull();
    expect(codes(issues)).toEqual(['sheet/future-version']);
    expect(issues[0]?.level).toBe('warn');
  });

  it('等版本与低版本都不报', () => {
    expect(loadMeta('version = 2\n').issues).toEqual([]);
    expect(loadMeta('version = 1\n').issues).toEqual([]);
  });

  it('非整数是 error', () => {
    for (const source of ['version = "2"\n', 'version = 2.5\n']) {
      const { meta, issues } = loadMeta(source);
      expect(meta).toBeNull();
      expect(codes(issues)).toEqual(['sheet/invalid-meta']);
    }
  });

  it('只看是不是整数：version = 0 也照收，不赋迁移语义', () => {
    const { meta, issues } = loadMeta('version = 0\n');
    expect(issues).toEqual([]);
    expect(meta?.version).toBe(0);
  });
});

describe('类型校验', () => {
  it('name 不是字符串', () => {
    const { meta, issues } = loadMeta('name = 3\n');
    expect(meta).toBeNull();
    expect(codes(issues)).toEqual(['sheet/invalid-meta']);
  });

  it('order 不是整数', () => {
    expect(codes(loadMeta('order = 1.5\n').issues)).toEqual(['sheet/invalid-meta']);
    expect(codes(loadMeta('order = "1"\n').issues)).toEqual(['sheet/invalid-meta']);
  });

  it('freeze_* 不能为负，也不能是别的类型', () => {
    expect(codes(loadMeta('freeze_rows = -1\n').issues)).toEqual(['sheet/invalid-meta']);
    expect(codes(loadMeta('freeze_cols = "0"\n').issues)).toEqual(['sheet/invalid-meta']);
    // TOML 的 1.0 在 JS 里就是整数 1，库不会告诉我们是浮点写法；与“写回只保证值语义（1.0 → 1）”一致
    expect(load('freeze_cols = 1.0\n').freezeCols).toBe(1);
  });

  it('多个字段同时非法时逐条报', () => {
    expect(codes(loadMeta('order = "a"\nfreeze_rows = -2\n').issues)).toEqual([
      'sheet/invalid-meta',
      'sheet/invalid-meta',
    ]);
  });

  it('校验没过也保留原表，界面可以照常展示给人改', () => {
    const { raw, meta } = loadMeta('order = "a"\nname = "道具表"\n');
    expect(meta).toBeNull();
    expect(raw).toEqual({ order: 'a', name: '道具表' });
  });

  it('TOML 语法错误是 error，带行列', () => {
    const { meta, issues } = loadMeta('a = \n');
    expect(meta).toBeNull();
    expect(issues[0]).toMatchObject({ level: 'error', code: 'sheet/invalid-meta' });
    expect(issues[0]?.row).toBeGreaterThan(0);
  });
});

describe('未知字段', () => {
  it('逐键各一条 warn，不阻断', () => {
    const { meta, issues } = loadMeta('name = "x"\nhidden = true\nwidth = 20\n');
    expect(meta).not.toBeNull();
    expect(codes(issues)).toEqual(['sheet/unknown-key', 'sheet/unknown-key']);
    expect(issues.every((issue) => issue.level === 'warn')).toBe(true);
    expect(issues[0]?.message).toContain('hidden');
    expect(issues[1]?.message).toContain('width');
  });

  it('未知键原样写回（包括嵌套表与数组）', () => {
    const meta = load('name = "x"\nhidden = true\nextra = { a = 1, b = [1, 2] }\n');
    const written = saveMeta(meta);
    const reparsed = load(written);
    expect(reparsed.raw).toEqual({ name: 'x', hidden: true, extra: { a: 1, b: [1, 2] } });
  });

  it('未知键的键名与值都要在写回后还在', () => {
    const written = saveMeta(load('tab_color = "red"\n'));
    expect(load(written).raw).toEqual({ tab_color: 'red' });
  });
});

describe('写回', () => {
  it('缺省字段不补写：只有 name 就只写 name', () => {
    expect(saveMeta(load('name = "x"\n'))).toBe('name = "x"\n');
  });

  it('空文件空进空出，不凭空长出 version', () => {
    expect(saveMeta(load(''))).toBe('');
  });

  it('只保证值语义：0x10 → 16、1.0 → 1、内联表 → 表段', () => {
    const written = saveMeta(load('hex = 0x10\nfloat = 1.0\ntbl = { a = 1 }\n'));
    expect(written).toBe('hex = 16\nfloat = 1\n\n[tbl]\na = 1\n');
  });

  it('注释不是数据：整份写回会丢注释（Document 保存要走行级 patch）', () => {
    const written = saveMeta(load('# 顶部注释\nname = "x" # 行尾注释\n'));
    expect(written).toBe('name = "x"\n');
  });

  it('日期往返仍是日期', () => {
    const written = saveMeta(load('day = 2026-01-02\n'));
    expect(load(written).raw.day).toBeInstanceOf(Date);
  });

  it('写不出来是开发错误：抛 TypeError，不给诊断码', () => {
    const base = load('name = "x"\n');
    expect(() => saveMeta({ ...base, raw: { bad: undefined } as never })).toThrow(TypeError);
    expect(() => saveMeta({ ...base, raw: { bad: Number.NaN } })).toThrow(TypeError);

    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    expect(() => saveMeta({ ...base, raw: cycle as never })).toThrow(TypeError);
  });
});
