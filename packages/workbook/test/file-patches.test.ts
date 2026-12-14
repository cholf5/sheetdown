import { parseFormulaTsv, parseStyleCss } from '@sheetdown/codec';
import type { FormulaCell, StyleRule } from '@sheetdown/model';
import { describe, expect, it } from 'vitest';
import {
  dirtyCoordinates,
  formulaFileShouldBeDeleted,
  planFormulaPatch,
} from '../src/formula-patch.js';
import {
  absorbedMetaKeys,
  dirtyMetaKeys,
  mergeMetaTable,
  metaTableEqual,
} from '../src/meta-patch.js';
import { spliceProblems } from '../src/patch.js';
import {
  declsEqual,
  dirtySelectors,
  planStylePatch,
  rulesWithClear,
  rulesWithSet,
} from '../src/style-patch.js';

/**
 * 这些用例守的是"文件级 patch 计划"的不变式，不是 Document 的对外行为：
 * 冲突单位是规则 / 坐标 / 键，同一份计划里的多条 splice 不许相交，未触碰的字节不许动。
 */

const rule = (selector: string, decl: string): StyleRule => ({ selector, decl });

describe('样式：decl 的语义比较', () => {
  it('空白、尾随 ;、颜色大小写、前导 0 都不制造 diff', () => {
    expect(declsEqual('bold', 'bold;')).toBe(true);
    expect(declsEqual('bold;  size: 12', 'bold;size:12')).toBe(true);
    expect(declsEqual('bg: #ffffff', 'bg: #FFFFFF')).toBe(true);
    expect(declsEqual('size: 012', 'size: 12')).toBe(true);
  });

  it('值不同 / 属性顺序不同 / 解析不了的原样比', () => {
    expect(declsEqual('bold', 'bold: false')).toBe(false);
    expect(declsEqual('bold; italic', 'italic; bold')).toBe(false);
    expect(declsEqual('nope', 'nope;')).toBe(true);
    expect(declsEqual('nope', 'nope2')).toBe(false);
  });
});

describe('样式：哪个选择器脏', () => {
  it('只算最后一条规则：同 selector 的前面几条变了也不算', () => {
    const base = [rule('A1', 'bold'), rule('A1', 'italic')];
    const current = [rule('A1', 'bold: false'), rule('A1', 'italic')];
    expect(dirtySelectors(current, base)).toEqual([]);
    expect(dirtySelectors([rule('A1', 'bold'), rule('A1', 'italic: false')], base)).toEqual(['A1']);
  });

  it('新增 / 删除规则都算脏', () => {
    expect(dirtySelectors([rule('B2', 'bold')], [])).toEqual(['B2']);
    expect(dirtySelectors([], [rule('B2', 'bold')])).toEqual(['B2']);
  });
});

describe('样式：规则表的落地', () => {
  it('rulesWithSet：没有这条规则就追加，有就改最后一条（保持 decl 顺序、尾部 ; 风格）', () => {
    expect(rulesWithSet([], 'A1', [{ key: 'bold', value: true }])).toEqual([rule('A1', 'bold')]);
    expect(
      rulesWithSet([rule('A1', 'bold'), rule('A1', 'italic; size: 12;')], 'A1', [
        { key: 'color', value: '#FF0000' },
      ]),
    ).toEqual([rule('A1', 'bold'), rule('A1', 'italic; size: 12; color: #FF0000;')]);
  });

  it('rulesWithSet 的取消是取消值，不是删 decl', () => {
    expect(rulesWithSet([rule('A1', 'bold')], 'A1', [{ key: 'bold', value: false }])).toEqual([
      rule('A1', 'bold: false'),
    ]);
  });

  it('rulesWithClear：摘掉指定属性，摘空就删整条规则', () => {
    expect(rulesWithClear([rule('A1', 'bold; size: 12')], 'A1', ['bold'])).toEqual([
      rule('A1', 'size: 12'),
    ]);
    expect(rulesWithClear([rule('A1', 'bold')], 'A1', ['bold'])).toEqual([]);
    // 没有这条规则就是空操作
    expect(rulesWithClear([rule('B2', 'bold')], 'A1', ['bold'])).toEqual([rule('B2', 'bold')]);
  });
});

describe('样式：patch 计划', () => {
  it('只替换被改规则的 decl 核心区间，注释与其他规则逐字节保留', () => {
    const base = '/* 头 */\nA1 { bold }\n/* 中 */\nB2 { italic }\n';
    const parsed = parseStyleCss(base);
    const target = [rule('A1', 'bold; color: #FF0000'), rule('B2', 'italic')];
    const patch = planStylePatch(base, parsed.rules, target, parsed.rules, ['A1']);

    expect(patch.problems).toEqual([]);
    expect(patch.splices).toHaveLength(1);
    expect(patch.text).toBe('/* 头 */\nA1 { bold; color: #FF0000 }\n/* 中 */\nB2 { italic }\n');
  });

  it('追加新规则在文末，沿用原文件的行终符；末尾没换行的文件不凭空多一行', () => {
    const base = 'A1 { bold }\r\n';
    const parsed = parseStyleCss(base);
    const patch = planStylePatch(
      base,
      parsed.rules,
      [rule('A1', 'bold'), rule('B2', 'italic')],
      parsed.rules,
      ['B2'],
    );
    expect(patch.text).toBe('A1 { bold }\r\nB2 { italic }\r\n');

    const noEol = 'A1 { bold }';
    const parsedNoEol = parseStyleCss(noEol);
    const patchNoEol = planStylePatch(
      noEol,
      parsedNoEol.rules,
      [rule('A1', 'bold'), rule('B2', 'italic')],
      parsedNoEol.rules,
      ['B2'],
    );
    expect(patchNoEol.text).toBe('A1 { bold }\nB2 { italic }');
  });

  it('删除整条规则：连它的行一起删，不留空行', () => {
    const base = 'A1 { bold }\nB2 { italic }\n';
    const parsed = parseStyleCss(base);
    const patch = planStylePatch(base, parsed.rules, [rule('B2', 'italic')], parsed.rules, ['A1']);
    expect(patch.text).toBe('B2 { italic }\n');
  });

  it('就地改与文末追加在同一份计划里：两条 splice 不相交', () => {
    const base = 'A1 { bold }\nB2 { italic }\n';
    const parsed = parseStyleCss(base);
    const patch = planStylePatch(
      base,
      parsed.rules,
      [rule('A1', 'bold; color: #FF0000'), rule('B2', 'italic'), rule('C3', 'bold')],
      parsed.rules,
      ['A1', 'C3'],
    );
    expect(patch.problems).toEqual([]);
    expect(patch.splices).toHaveLength(2);
    expect(spliceProblems(base, patch.splices)).toEqual([]);
    expect(patch.text).toBe('A1 { bold; color: #FF0000 }\nB2 { italic }\nC3 { bold }\n');
  });
});

const formula = (row: number, col: number, source: string): FormulaCell => ({
  coordinate: { row, col },
  source,
});

describe('公式：坐标序与 patch 计划', () => {
  it('dirtyCoordinates：新增 / 删除 / 换原文', () => {
    const base = [formula(1, 1, '=1'), formula(2, 2, '=2')];
    expect(dirtyCoordinates(base, base)).toEqual([]);
    expect(dirtyCoordinates([formula(1, 1, '=1'), formula(2, 2, '=9')], base)).toEqual(['2:2']);
    expect(dirtyCoordinates([formula(1, 1, '=1')], base)).toEqual(['2:2']);
    expect(dirtyCoordinates([...base, formula(3, 3, '=3')], base)).toEqual(['3:3']);
  });

  it('插入落在坐标序里正确的位置；删除按整行覆盖', () => {
    const base = 'A1\t=1\r\nC3\t=3\r\n';
    const parsed = parseFormulaTsv(base);
    const target = [formula(1, 1, '=1'), formula(2, 2, '=A1'), formula(3, 3, '=3')];
    const patch = planFormulaPatch(base, parsed, target, ['2:2']);
    expect(patch.problems).toEqual([]);
    expect(patch.text).toBe('A1\t=1\r\nB2\t=A1\r\nC3\t=3\r\n');

    const removed = planFormulaPatch(base, parsed, [formula(1, 1, '=1')], ['3:3']);
    expect(removed.text).toBe('A1\t=1\r\n');
  });

  it('插入比所有条目都大 → 追加到文末，末尾换行跟原文件一致', () => {
    const base = 'A1\t=1';
    const parsed = parseFormulaTsv(base);
    const patch = planFormulaPatch(
      base,
      parsed,
      [formula(1, 1, '=1'), formula(2, 2, '=2')],
      ['2:2'],
    );
    expect(patch.text).toBe('A1\t=1\nB2\t=2');
  });

  it('一条不剩且没有结构坏行 → 该删文件', () => {
    expect(formulaFileShouldBeDeleted(parseFormulaTsv('A1\t=1\n'), [])).toBe(true);
    // 坏行读不出来，也就不能替调用方决定删掉它
    expect(formulaFileShouldBeDeleted(parseFormulaTsv('A1\t=1\nbroken\n'), [])).toBe(false);
    expect(formulaFileShouldBeDeleted(parseFormulaTsv('A1\t=1\n'), [formula(1, 1, '=1')])).toBe(
      false,
    );
  });
});

describe('meta：键级比较与合并', () => {
  it('metaTableEqual：键序不算语义，值按深比较（含日期与嵌套表）', () => {
    expect(metaTableEqual({ a: 1, b: 'x' }, { b: 'x', a: 1 })).toBe(true);
    expect(metaTableEqual({ a: 1 }, { a: 2 })).toBe(false);
    expect(metaTableEqual({ a: [1, 2] }, { a: [1, 2] })).toBe(true);
    expect(metaTableEqual({ a: [1, 2] }, { a: [2, 1] })).toBe(false);
    expect(metaTableEqual({ a: { b: 1 } }, { a: { b: 1 } })).toBe(true);
    expect(metaTableEqual(null, null)).toBe(true);
    expect(metaTableEqual({}, null)).toBe(false);
  });

  it('dirtyMetaKeys：新增 / 改值 / 删键', () => {
    expect(dirtyMetaKeys({ name: 'a' }, { name: 'a' })).toEqual([]);
    expect(dirtyMetaKeys({ name: 'b' }, { name: 'a' })).toEqual(['name']);
    expect(dirtyMetaKeys({}, { name: 'a' })).toEqual(['name']);
    expect(dirtyMetaKeys({ name: 'a' }, null)).toEqual(['name']);
  });

  it('mergeMetaTable：以磁盘表为起点，只盖我们改过的键（未知键保住）', () => {
    expect(
      mergeMetaTable({ name: '外部', foo: 'bar' }, { name: '我们', order: 1 }, ['name', 'order']),
    ).toEqual({ name: '我们', foo: 'bar', order: 1 });
    // 目标里没有这个键 = 我们把它删了
    expect(mergeMetaTable({ name: '外部', foo: 1 }, {}, ['foo'])).toEqual({ name: '外部' });
    // 磁盘读不出来时退回 baseline
    expect(mergeMetaTable(null, { order: 2 }, ['order'], { name: 'x' })).toEqual({
      name: 'x',
      order: 2,
    });
  });

  it('absorbedMetaKeys：我们没碰的键被外部改了 / 加了 / 删了', () => {
    expect(absorbedMetaKeys({ name: 'a' }, { name: 'a', foo: 1 }, [])).toEqual(['foo']);
    expect(absorbedMetaKeys({ name: 'a' }, { name: 'b' }, [])).toEqual(['name']);
    expect(absorbedMetaKeys({ name: 'a', foo: 1 }, { name: 'a' }, [])).toEqual(['foo']);
    expect(absorbedMetaKeys({ name: 'a' }, { name: 'b' }, ['name'])).toEqual([]);
  });
});

describe('splice 计划的静态检查', () => {
  it('相交 / 越界直接报出来（同一文件的两条规则不许打穿对方）', () => {
    const base = 'abcdef';
    expect(spliceProblems(base, [{ start: 1, end: 3, text: 'x' }])).toEqual([]);
    expect(
      spliceProblems(base, [
        { start: 1, end: 3, text: 'x' },
        { start: 2, end: 4, text: 'y' },
      ]),
    ).toHaveLength(1);
    expect(spliceProblems(base, [{ start: 0, end: 7, text: 'x' }])).toHaveLength(1);
  });

  it('同一点的两次插入不算重叠；追加在最后', () => {
    const base = 'abc';
    expect(
      spliceProblems(base, [
        { start: 3, end: 3, text: 'X' },
        { start: 3, end: 3, text: 'Y' },
      ]),
    ).toEqual([]);
    expect(
      spliceProblems(base, [
        { start: 1, end: 1, text: 'I' },
        { start: 3, end: 3, text: 'X' },
      ]),
    ).toEqual([]);
  });
});
