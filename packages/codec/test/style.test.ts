import { describe, expect, it } from 'vitest';
import { parseStyleCss, serializeStyleCss } from '../src/index.js';

const codes = (issues: readonly { code: string }[]): string[] => issues.map((issue) => issue.code);

describe('文件结构', () => {
  it('一条规则一对大括号', () => {
    const { rules, issues } = parseStyleCss('A1 { bold; size: 12 }');
    expect(issues).toEqual([]);
    expect(rules.map(({ selector, decl }) => ({ selector, decl }))).toEqual([
      { selector: 'A1', decl: 'bold; size: 12' },
    ]);
  });

  it('规则之间只允许空白', () => {
    const { rules, issues } = parseStyleCss('A { bold }\n\nC:D { width: 100 }\n');
    expect(issues).toEqual([]);
    expect(rules.map((rule) => rule.selector)).toEqual(['A', 'C:D']);
  });

  it('块注释读取时剥离，写出不产生注释', () => {
    const { rules, issues } = parseStyleCss('/* 表头 */\nA1 {\n  bold; /* 加粗 */\n}\n');
    expect(issues).toEqual([]);
    // 规则里保留 decl 原文，序列化也原样写：不删尾随 ;
    expect(rules.map(({ selector, decl }) => ({ selector, decl }))).toEqual([
      { selector: 'A1', decl: 'bold;' },
    ]);
    expect(serializeStyleCss(rules)).toBe('A1 { bold; }\n');
  });

  it('空文件、只有空白 → 没有规则', () => {
    expect(parseStyleCss('')).toEqual({ rules: [], issues: [] });
    expect(parseStyleCss('  \n\t\n')).toEqual({ rules: [], issues: [] });
    expect(serializeStyleCss([])).toBe('');
  });

  it('尾随 ; 合法，且序列化时原样保留', () => {
    const { rules, issues } = parseStyleCss('A { bold; }');
    expect(issues).toEqual([]);
    expect(serializeStyleCss(rules)).toBe('A { bold; }\n');
  });

  it('空 decl 也照模板，写成 A {  }（两个空格）', () => {
    const { rules, issues } = parseStyleCss('A {\n}\n');
    expect(issues).toEqual([]);
    expect(serializeStyleCss(rules)).toBe('A {  }\n');
  });
});

describe('结构错误', () => {
  it('未闭合的大括号', () => {
    expect(codes(parseStyleCss('A { bold').issues)).toEqual(['style/invalid-css']);
  });

  it('空选择器', () => {
    expect(codes(parseStyleCss(' { bold }').issues)).toEqual(['style/invalid-css']);
  });

  it('规则之外的杂物：多余的 } 与缺少 {', () => {
    expect(codes(parseStyleCss('A { bold } }').issues)).toEqual(['style/invalid-css']);
    expect(codes(parseStyleCss('A { bold } trailing').issues)).toEqual(['style/invalid-css']);
  });

  it('不支持嵌套', () => {
    expect(codes(parseStyleCss('A { B { bold } }').issues)).toEqual(['style/invalid-css']);
  });

  it('未闭合的块注释', () => {
    const { issues } = parseStyleCss('/* 没关\nA { bold }\n');
    expect(codes(issues)).toEqual(['style/invalid-css']);
    expect(issues[0]?.message).toContain('注释');
  });
});

describe('decl 里的问题', () => {
  it('报 style/invalid-decl，并带上行号', () => {
    const { rules, issues } = parseStyleCss('A1 {\n  bold;\n  border;\n}\n');
    expect(codes(issues)).toEqual(['style/invalid-decl']);
    expect(issues[0]?.row).toBe(3);
    // 规则本身仍然保留，原文不丢
    expect(rules[0]?.decl).toContain('border');
  });

  it('空的 key / 空的值', () => {
    expect(codes(parseStyleCss('A { : 5 }').issues)).toEqual(['style/invalid-decl']);
    expect(codes(parseStyleCss('A { bold: }').issues)).toEqual(['style/invalid-decl']);
  });

  it('选择器写法错误归属于解析层：三档都报 style/selector-kind，并带行号', () => {
    const cases: readonly (readonly [string, string])[] = [
      ['A0 { bold }', '行号从 1 开始'],
      ['C:A { bold }', '颠倒'],
      ['A:ZZZZ { bold }', '上限'],
    ];
    for (const [source, hint] of cases) {
      const { issues } = parseStyleCss(source);
      expect(issues.map((issue) => issue.code)).toEqual(['style/selector-kind']);
      expect(issues[0]?.level).toBe('error');
      expect(issues[0]?.row).toBe(1);
      expect(issues[0]?.message).toContain(hint);
    }
  });

  it('选择器错误按规则所在行定位，规则本身仍然保留', () => {
    const { rules, issues } = parseStyleCss('A { bold }\n\nB0 { bold }\n');
    expect(issues.map((issue) => issue.code)).toEqual(['style/selector-kind']);
    expect(issues[0]?.row).toBe(3);
    expect(rules.map((rule) => rule.selector)).toEqual(['A', 'B0']);
  });
});

describe('序列化', () => {
  it('每条 selector { decl } 加换行', () => {
    const { rules } = parseStyleCss('A { bold }\nB:C { width: 100 }');
    expect(serializeStyleCss(rules)).toBe('A { bold }\nB:C { width: 100 }\n');
  });

  it('属性顺序与字面量都原样保留：不排序、不合并、颜色不转大写', () => {
    const { rules } = parseStyleCss('A { size: 12; bold; color: #ff0000 }');
    expect(serializeStyleCss(rules)).toBe('A { size: 12; bold; color: #ff0000 }\n');
  });

  it('不删除"设置后又取消"的冗余，也不重排选择器', () => {
    const source = 'A { bold }\nA { bold: false }\nB { bold }\n';
    expect(serializeStyleCss(parseStyleCss(source).rules)).toBe(
      'A { bold }\nA { bold: false }\nB { bold }\n',
    );
  });

  it('parse → serialize 幂等', () => {
    const source = '/* c */\nA1{ bold;size:12 }\n\nB:C {\n width:auto\n}\n';
    const once = serializeStyleCss(parseStyleCss(source).rules);
    const twice = serializeStyleCss(parseStyleCss(once).rules);
    expect(twice).toBe(once);
  });

  it('什么都没改就保存，字节不变', () => {
    const source = 'A1 { bold; size: 12 }\nB:C { width: 100 }\n';
    expect(serializeStyleCss(parseStyleCss(source).rules)).toBe(source);
  });

  it('decl 有非法片段时原样保留，不吞内容', () => {
    const { rules } = parseStyleCss('A { bold; border }');
    expect(serializeStyleCss(rules)).toBe('A { bold; border }\n');
  });
});

describe('规则区间（RuleSpan 是就地改规则的唯一依据）', () => {
  const source =
    '/* 头部注释 */\nA1 {\n  bold; /* 行内注释 */\n  size: 12\n}\n\nB:B { width: 100 }\n';

  it('span 切出来的子串就是那条规则：从选择器首字符到闭括号', () => {
    const { rules, issues } = parseStyleCss(source);
    expect(issues).toEqual([]);
    expect(rules.map((rule) => source.slice(rule.span.start, rule.span.end))).toEqual([
      'A1 {\n  bold; /* 行内注释 */\n  size: 12\n}',
      'B:B { width: 100 }',
    ]);
  });

  it('body 区间切出来的子串（去注释后）与解析出的 decl 一致', () => {
    const { rules } = parseStyleCss(source);
    for (const rule of rules) {
      const body = source.slice(rule.span.bodyStart, rule.span.bodyEnd);
      const masked = body.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, ' '));
      expect(masked.trim()).toBe(rule.decl);
      expect(source[rule.span.bodyStart - 1]).toBe('{');
      expect(source[rule.span.bodyEnd]).toBe('}');
    }
  });

  it('按 span 换 decl：只动 decl 区间，其他规则与规则外的注释逐字节保留', () => {
    const { rules } = parseStyleCss(source);
    const rule = rules[0] as (typeof rules)[number];
    const body = source.slice(rule.span.bodyStart, rule.span.bodyEnd);
    const core = rule.span.bodyStart + (body.length - body.trimStart().length);
    const end = rule.span.bodyEnd - (body.length - body.trimEnd().length);
    const patched = `${source.slice(0, core)}bold: false${source.slice(end)}`;
    expect(patched).toBe('/* 头部注释 */\nA1 {\n  bold: false\n}\n\nB:B { width: 100 }\n');
  });

  it('带 BOM：span 的偏移在原文上（首条规则的 start 跳过 BOM）', () => {
    const withBom = `\uFEFFA1 { bold }`;
    const { rules } = parseStyleCss(withBom);
    expect(withBom.slice(spanOf(rules, 0).start)).toBe('A1 { bold }');
    expect(spanOf(rules, 0).start).toBe(1);
  });

  it('多行 decl 与注释混排：span 仍是整条规则，且不把下一条规则包进来', () => {
    const text = 'A1 {\n  bold;\n  /* 多\n     行注释 */\n  bg: #ffffff\n}\nC { bold }\n';
    const { rules, issues } = parseStyleCss(text);
    expect(issues).toEqual([]);
    expect(text.slice(spanOf(rules, 0).start, spanOf(rules, 0).end)).toBe(
      'A1 {\n  bold;\n  /* 多\n     行注释 */\n  bg: #ffffff\n}',
    );
    expect(text.slice(spanOf(rules, 1).start, spanOf(rules, 1).end)).toBe('C { bold }');
    // 注释里的 `{` / `}` 不算结构
    expect(rules).toHaveLength(2);
  });
});

function spanOf(rules: readonly { span: { start: number; end: number } }[], index: number) {
  return (rules[index] as { span: { start: number; end: number } }).span;
}
