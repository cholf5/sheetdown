import type { Cell } from '@sheetdown/model';
import { describe, expect, it } from 'vitest';
import { parseTsv } from '../src/index.js';
import { num, text } from './helpers.js';

const cells = (source: string): Cell[][] => parseTsv(source).data.map((r) => [...r]);

describe('切分', () => {
  it('空文件没有行', () => {
    expect(cells('')).toEqual([]);
  });

  it('按物理行切分，行内按制表符切格', () => {
    expect(cells('a\tb\nc\td\n')).toEqual([
      [text('a'), text('b')],
      [text('c'), text('d')],
    ]);
  });

  it('接受 CRLF，结果与 LF 相同', () => {
    expect(cells('a\tb\r\nc\r\n')).toEqual(cells('a\tb\nc\n'));
  });

  it('末尾换行不产生额外空行，中间空行保留一个空行', () => {
    expect(cells('a\n\n')).toEqual([[text('a')], [text('')]]);
    expect(cells('\n')).toEqual([[text('')]]);
  });

  it('行宽不齐：按全文件最大列数右侧补空单元格', () => {
    expect(cells('a\tb\nc\n')).toEqual([
      [text('a'), text('b')],
      [text('c'), text('')],
    ]);
  });

  it('行末制表符意味着该列存在但为空', () => {
    expect(cells('a\t\n')).toEqual([[text('a'), text('')]]);
  });

  it('空文件与"一个空行"是两回事', () => {
    expect(cells('')).toEqual([]);
    expect(cells('\n')).toEqual([[text('')]]);
  });
});

describe('数字与文本', () => {
  it('未加引号的数字字面量是数字，保留原始字面量', () => {
    expect(cells('1\t1.50\t001\t-2\n')).toEqual([[num('1'), num('1.50'), num('001'), num('-2')]]);
  });

  it('加引号的数字是文本', () => {
    expect(cells('"123"\n')).toEqual([[text('123')]]);
  });

  it('不是数字字面量的都算文本', () => {
    expect(cells('1e5\t+1\t.5\t1.\ttrue\tNaN\n')).toEqual([
      [text('1e5'), text('+1'), text('.5'), text('1.'), text('true'), text('NaN')],
    ]);
  });

  it('空单元格是文本空串', () => {
    expect(cells('a\t\n')).toEqual([[text('a'), text('')]]);
  });
});

describe('转义还原', () => {
  it('首尾空格由 \\s 还原', () => {
    expect(cells('\\sa\\s\n')).toEqual([[text(' a ')]]);
  });

  it('多行单元格由 \\n 还原', () => {
    expect(cells('第一行\\n第二行\n')).toEqual([[text('第一行\n第二行')]]);
  });

  it('引号不被过度处理', () => {
    expect(cells('他说"你好"\n')).toEqual([[text('他说"你好"')]]);
    expect(cells('session_var("boss")>=1\n')).toEqual([[text('session_var("boss")>=1')]]);
  });

  it('没有注释、表头声明之类的语法：这些内容都是普通单元格', () => {
    expect(cells('#comment\n')).toEqual([[text('#comment')]]);
    expect(cells('@sheet demo\n')).toEqual([[text('@sheet demo')]]);
  });
});

describe('诊断', () => {
  it('BOM 被剥离并报告，不静默', () => {
    const result = parseTsv('\uFEFFa\tb\n');
    expect(result.data).toEqual([[text('a'), text('b')]]);
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0]).toMatchObject({
      level: 'warn',
      code: 'data/bom-stripped',
      row: 1,
      column: 1,
    });
  });

  it('只剥离开头的 BOM，正文里的 U+FEFF 是普通字符', () => {
    const result = parseTsv('a\uFEFF\n');
    expect(result.issues).toEqual([]);
    expect(result.data).toEqual([[text('a\uFEFF')]]);
  });

  it('非法转义按原样保留并带上行列', () => {
    const result = parseTsv('a\tb\\q\n');
    expect(result.data).toEqual([[text('a'), text('b\\q')]]);
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0]).toMatchObject({
      level: 'warn',
      code: 'data/escape-invalid',
      row: 1,
      column: 2,
    });
  });

  it('干净输入没有问题项', () => {
    expect(parseTsv('a\tb\n1\t2\n').issues).toEqual([]);
  });
});
