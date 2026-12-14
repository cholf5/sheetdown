import { describe, expect, it } from 'vitest';
import { serializeTsv } from '../src/index.js';
import { num, row, table, text } from './helpers.js';

describe('写出', () => {
  it('空表格写出空字符串', () => {
    expect(serializeTsv(table())).toBe('');
  });

  it('一行一个物理行，行末换行', () => {
    expect(serializeTsv(table(row(text('a'), text('b')), row(text('c'))))).toBe('a\tb\nc\n');
  });

  it('行末空单元格一律省略', () => {
    expect(serializeTsv(table(row(text('a'), text(''), text(''))))).toBe('a\n');
  });

  it('中间的空单元格保留（制表符照写）', () => {
    expect(serializeTsv(table(row(text('a'), text(''), text('c'))))).toBe('a\t\tc\n');
  });

  it('整行全空写成一个空行', () => {
    expect(serializeTsv(table(row(text(''))))).toBe('\n');
    expect(serializeTsv(table(row(text('a')), row(text('')), row(text(''))))).toBe('a\n\n\n');
  });

  it('数字字面量原样写出', () => {
    expect(serializeTsv(table(row(num('1.50'), num('001'))))).toBe('1.50\t001\n');
  });

  it('文本与数字的区别靠引号保住', () => {
    expect(serializeTsv(table(row(text('123')), row(num('123'))))).toBe('"123"\n123\n');
  });

  it('首尾空格写成 \\s，内部空格原样', () => {
    expect(serializeTsv(table(row(text(' a '), text('mid space'))))).toBe('\\sa\\s\tmid space\n');
  });

  it('多行单元格写成 \\n', () => {
    expect(serializeTsv(table(row(text('x\ny'))))).toBe('x\\ny\n');
  });
});
