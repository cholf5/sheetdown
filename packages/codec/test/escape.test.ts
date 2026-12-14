import { describe, expect, it } from 'vitest';
import { decodeCell, decodeCellText, encodeCell, escapeText, isQuotedCell } from '../src/index.js';
import { num, text } from './helpers.js';

describe('转义表', () => {
  it('反斜杠总是写成两个反斜杠', () => {
    expect(escapeText('\\')).toBe('\\\\');
  });

  it('制表符写成 \\t', () => {
    expect(escapeText('\t')).toBe('\\t');
    expect(escapeText('a\tb')).toBe('a\\tb');
  });

  it('LF 写成 \\n，CR 写成 \\r', () => {
    expect(escapeText('第一行\n第二行')).toBe('第一行\\n第二行');
    expect(escapeText('a\rb')).toBe('a\\rb');
  });

  it('整格首尾都是引号时，引号才转义', () => {
    expect(escapeText('"boss"')).toBe('\\"boss\\"');
    expect(escapeText('"')).toBe('\\"');
    expect(escapeText('""')).toBe('\\"\\"');
  });

  it('引号不在整格首尾时原样写出（不额外转义）', () => {
    expect(escapeText('他说"你好"')).toBe('他说"你好"');
    expect(escapeText('session_var("boss")>=1')).toBe('session_var("boss")>=1');
    expect(escapeText('"开头但没结尾')).toBe('"开头但没结尾');
  });

  it('只有首尾空格写成 \\s，内部空格原样保留', () => {
    expect(escapeText(' a ')).toBe('\\sa\\s');
    expect(escapeText('  ')).toBe('\\s\\s');
    expect(escapeText('a  b')).toBe('a  b');
    expect(escapeText('mid space')).toBe('mid space');
  });

  it('空文本写成空', () => {
    expect(escapeText('')).toBe('');
  });

  it('转义组合正确：首尾空格 + 制表符', () => {
    expect(escapeText('  x\ty  ')).toBe('\\s\\sx\\ty\\s\\s');
  });
});

describe('单元格写出', () => {
  it('数字保留原始字面量', () => {
    expect(encodeCell(num('1.50'))).toBe('1.50');
    expect(encodeCell(num('001'))).toBe('001');
    expect(encodeCell(num('-0.10'))).toBe('-0.10');
  });

  it('看起来像数字的文本必须加引号，否则会变回数字', () => {
    expect(encodeCell(text('123'))).toBe('"123"');
    expect(encodeCell(text('-1.50'))).toBe('"-1.50"');
    // v2 数字模式包含下列写法，所以文本形态必须加引号才保得住
    expect(encodeCell(text('+1'))).toBe('"+1"');
    expect(encodeCell(text('.5'))).toBe('".5"');
    expect(encodeCell(text('1.'))).toBe('"1."');
    expect(encodeCell(text('001'))).toBe('"001"');
  });

  it('不是数字字面量的文本不加引号', () => {
    expect(encodeCell(text('1e5'))).toBe('1e5');
    expect(encodeCell(text('NaN'))).toBe('NaN');
    expect(encodeCell(text('0x10'))).toBe('0x10');
    expect(encodeCell(text(''))).toBe('');
  });
});

describe('反转义', () => {
  it('\\s 还原成空格', () => {
    expect(decodeCellText('\\sa\\s').value).toBe(' a ');
    expect(decodeCell('\\s').value).toBe(' ');
  });

  it('\\" 还原成引号', () => {
    expect(decodeCell('\\"boss\\"').value).toBe('"boss"');
  });

  it('引号内不会发生双写折叠："" 就是两个引号字符', () => {
    expect(decodeCell('"a""b"').value).toBe('a""b');
  });

  it('包裹引号只剥一层，并在剥之前先认未转义的结尾引号', () => {
    expect(decodeCell('"x"').value).toBe('x');
    // 结尾引号被转义（文件里是 "x\"），不构成包裹，整体按内容读。
    expect(decodeCell('"x\\"').value).toBe('"x"');
    expect(decodeCell('"').value).toBe('"');
  });

  it('无法识别的转义原样保留并记录', () => {
    const decoded = decodeCellText('a\\qb');
    expect(decoded.value).toBe('a\\qb');
    expect(decoded.invalidEscapes).toEqual([{ kind: 'unknown', sequence: '\\q' }]);
  });

  it('结尾孤立反斜杠原样保留并记录', () => {
    const decoded = decodeCellText('a\\');
    expect(decoded.value).toBe('a\\');
    expect(decoded.invalidEscapes).toEqual([{ kind: 'lone', sequence: '\\' }]);
  });
});

describe('引号包裹判定', () => {
  it('首尾成对引号才算包裹', () => {
    expect(isQuotedCell('"a"')).toBe(true);
    expect(isQuotedCell('""')).toBe(true);
    expect(isQuotedCell('"')).toBe(false);
    expect(isQuotedCell('"a')).toBe(false);
    expect(isQuotedCell('a"')).toBe(false);
    expect(isQuotedCell('\\"a\\"')).toBe(false);
  });
});
