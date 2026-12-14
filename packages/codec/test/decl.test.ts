import { describe, expect, it } from 'vitest';
import { declToString, parseDecl } from '../src/index.js';

const decl = (text: string) => parseDecl(text).decl;
const code = (text: string) => parseDecl(text).issue?.code ?? null;

describe('布尔属性', () => {
  it('裸写是设上，false 是取消', () => {
    expect(decl('bold')).toEqual({ key: 'bold', value: true });
    expect(decl('underline')).toEqual({ key: 'underline', value: true });
    expect(decl('wrap')).toEqual({ key: 'wrap', value: true });
    expect(decl('hidden')).toEqual({ key: 'hidden', value: true });
    expect(decl('bold: false')).toEqual({ key: 'bold', value: false });
    expect(decl('strike : false ')).toEqual({ key: 'strike', value: false });
  });

  it('其他值都是错（true 也不行）', () => {
    expect(code('bold: true')).toBe('style/invalid-decl');
    expect(code('bold: 1')).toBe('style/invalid-decl');
    expect(code('hidden: maybe')).toBe('style/invalid-decl');
  });
});

describe('数值属性', () => {
  it('size 是磅，范围 6–72', () => {
    expect(decl('size: 6')).toEqual({ key: 'size', value: 6 });
    expect(decl('size: 72')).toEqual({ key: 'size', value: 72 });
    expect(code('size: 5')).toBe('style/invalid-decl');
    expect(code('size: 73')).toBe('style/invalid-decl');
    expect(code('size: 12.5')).toBe('style/invalid-decl');
    expect(decl('size: auto')).toEqual({ key: 'size', value: null });
  });

  it('width / height 是像素正整数，auto 取消；11px 解析阶段合法（下限在检查层）', () => {
    expect(decl('width: 12')).toEqual({ key: 'width', value: 12 });
    expect(decl('width: 11')).toEqual({ key: 'width', value: 11 });
    expect(decl('width: auto')).toEqual({ key: 'width', value: null });
    expect(decl('height: 30')).toEqual({ key: 'height', value: 30 });
    expect(code('width: 0')).toBe('style/invalid-decl');
    expect(code('width: -5')).toBe('style/invalid-decl');
    expect(code('height: 3.5')).toBe('style/invalid-decl');
  });

  it('必须带值', () => {
    expect(code('size')).toBe('style/invalid-decl');
    expect(code('width')).toBe('style/invalid-decl');
    expect(code('size:')).toBe('style/invalid-decl');
  });
});

describe('颜色与对齐', () => {
  it('颜色必须是 #RRGGBB，大小写都收，规范成大写；none 取消', () => {
    expect(decl('color: #ff0000')).toEqual({ key: 'color', value: '#FF0000' });
    expect(decl('bg: #aAbBcC')).toEqual({ key: 'bg', value: '#AABBCC' });
    expect(decl('bg: none')).toEqual({ key: 'bg', value: null });
    expect(code('color: red')).toBe('style/invalid-decl');
    expect(code('color: #FFF')).toBe('style/invalid-decl');
    expect(code('color: #GGGGGG')).toBe('style/invalid-decl');
    expect(code('color')).toBe('style/invalid-decl');
  });

  it('align / valign 是封闭枚举，auto 取消', () => {
    expect(decl('align: center')).toEqual({ key: 'align', value: 'center' });
    expect(decl('align: auto')).toEqual({ key: 'align', value: null });
    expect(decl('valign: middle')).toEqual({ key: 'valign', value: 'middle' });
    expect(decl('valign: auto')).toEqual({ key: 'valign', value: null });
    expect(code('align: middle')).toBe('style/invalid-decl');
    expect(code('valign: center')).toBe('style/invalid-decl');
  });
});

describe('非法写法', () => {
  it('未知属性不宽容', () => {
    for (const text of ['border', 'font: Arial', 'numfmt: 0.00', 'tab_color: red']) {
      expect(code(text)).toBe('style/invalid-decl');
    }
  });

  it('空键、空值、空声明', () => {
    expect(code(': 5')).toBe('style/invalid-decl');
    expect(code('bold:')).toBe('style/invalid-decl');
    expect(code('  ')).toBe('style/invalid-decl');
  });
});

describe('declToString', () => {
  it('取消值写法唯一：false / auto / none', () => {
    expect(declToString({ key: 'bold', value: true })).toBe('bold');
    expect(declToString({ key: 'bold', value: false })).toBe('bold: false');
    expect(declToString({ key: 'size', value: 12 })).toBe('size: 12');
    expect(declToString({ key: 'size', value: null })).toBe('size: auto');
    expect(declToString({ key: 'width', value: null })).toBe('width: auto');
    expect(declToString({ key: 'bg', value: null })).toBe('bg: none');
    expect(declToString({ key: 'bg', value: '#FF0000' })).toBe('bg: #FF0000');
    expect(declToString({ key: 'align', value: null })).toBe('align: auto');
    expect(declToString({ key: 'valign', value: 'top' })).toBe('valign: top');
  });

  it('parse → declToString 稳定', () => {
    for (const text of ['bold', 'bold:false', 'color:#ff0000', 'width:auto', 'align:center']) {
      const parsed = decl(text);
      expect(parsed).not.toBeNull();
      const once = parsed === null ? '' : declToString(parsed);
      expect(declToString(parseDecl(once).decl ?? { key: 'bold', value: true })).toBe(once);
    }
  });
});
