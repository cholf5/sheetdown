import { parseTsv } from '@sheetdown/codec';
import { numberCell, textCell } from '@sheetdown/model';
import { describe, expect, it } from 'vitest';
import { planDataPatch, rowsEqual } from '../src/data-patch.js';

/**
 * 这些用例守的是"行级 patch 计划"的不变式，不是 Document 的对外行为：
 * 行号 == 物理行号、只碰 dirty 行、写下去读回来必须是期望值。
 */

const BASE = 'id\tname\n1\tgoblin\n2\tslime\n';

describe('planDataPatch', () => {
  it('只改 dirty 行的内容，未触碰的行逐字节保留', () => {
    const target = [
      [textCell('id'), textCell('name')],
      [numberCell('1'), textCell('orc')],
      [numberCell('2'), textCell('slime')],
    ];
    const plan = planDataPatch(BASE, parse(BASE), target, [1]);
    expect(plan.problems).toEqual([]);
    expect(plan.splices).toHaveLength(1);
    expect(plan.text).toBe('id\tname\n1\torc\n2\tslime\n');
  });

  it('行号就是物理行号：追加到第 5 行时中间的空行也要补出来', () => {
    const target = [
      [textCell('id'), textCell('name')],
      [numberCell('1'), textCell('goblin')],
      [numberCell('2'), textCell('slime')],
      [],
      [textCell('x')],
    ];
    const plan = planDataPatch(BASE, parse(BASE), target, [4]);
    expect(plan.problems).toEqual([]);
    expect(plan.text).toBe('id\tname\n1\tgoblin\n2\tslime\n\nx\n');
  });

  it('目标值都能原样写回（写出的行读回来与快照逐格相同）', () => {
    const base = 'id\tname\n1\tgoblin\n';
    const target = [
      [textCell('id'), textCell('name')],
      [numberCell('001'), textCell(' 前后空格 ')],
      [numberCell('2'), textCell('a"b')],
    ];
    const plan = planDataPatch(base, parse(base), target, [1, 2]);
    expect(plan.problems).toEqual([]);
    expect(plan.text).toBe('id\tname\n001\t\\s前后空格\\s\n2\ta"b\n');
  });

  it('病在未触碰的行里不算自检失败：那是 check 闸门该报的诊断', () => {
    const base = 'id\tname\n1\tbad\\q\n2\tslime\n';
    const target = [
      [textCell('id'), textCell('name')],
      [numberCell('1'), textCell('bad\\q')],
      [numberCell('2'), textCell('orc')],
    ];
    const plan = planDataPatch(base, parse(base), target, [2]);
    expect(plan.problems).toEqual([]);
    expect(plan.text).toContain('bad\\q');
  });

  it('文本与数字在字节上不同：`"123"` vs `123`', () => {
    const target = [[textCell('id')], [textCell('123')]];
    const asText = planDataPatch('id\n1\n', parse('id\n1\n'), target, [1]);
    expect(asText.text).toBe('id\n"123"\n');

    const asNumber = planDataPatch(
      'id\n1\n',
      parse('id\n1\n'),
      [[textCell('id')], [numberCell('123')]],
      [1],
    );
    expect(asNumber.text).toBe('id\n123\n');
  });
});

describe('行的存在本身就是语义', () => {
  it('「没有这一行」与「有一个全空的行」不相等（前者没有字节，后者有一个行终符）', () => {
    expect(rowsEqual(undefined, undefined)).toBe(true);
    expect(rowsEqual(undefined, [])).toBe(false);
    expect(rowsEqual([], undefined)).toBe(false);
    expect(rowsEqual([], [])).toBe(true);
    // 行末空单元格仍然不是语义：补齐的空格与短行相等。
    expect(rowsEqual([textCell('a')], [textCell('a'), textCell('')])).toBe(true);
  });

  it('末尾加 3 行空行：写出三个空的物理行，parse 回来是 5 行', () => {
    const base = 'id\tname\n1\tgoblin\n';
    const target = [
      [textCell('id'), textCell('name')],
      [textCell('1'), textCell('goblin')],
      [],
      [],
      [],
    ];
    const plan = planDataPatch(base, parse(base), target, [2, 3, 4]);
    expect(plan.problems).toEqual([]);
    expect(plan.text).toBe('id\tname\n1\tgoblin\n\n\n\n');
    expect(parseTsv(plan.text).data).toHaveLength(5);
  });

  it('末尾没有行终符时加一行空行：先补分隔符，最后那行必须带终符', () => {
    const base = 'a\tb';
    const plan = planDataPatch(base, parse(base), [[textCell('a'), textCell('b')], []], [1]);
    expect(plan.problems).toEqual([]);
    expect(plan.text).toBe('a\tb\n\n');
    expect(parseTsv(plan.text).data).toHaveLength(2);
  });

  it('行级 patch 不会删行：目标行数少于 base 时，多出来的行一个字节不动', () => {
    const base = 'id\n1\n2\n';
    const target = [[textCell('id')]];
    // 行删除不在行级 patch 的职责里（设计 §4.3）：没 dirty 行 → 没有 splice，文本原样。
    const plan = planDataPatch(base, parse(base), target, []);
    expect(plan.problems).toEqual([]);
    expect(plan.splices).toEqual([]);
    expect(plan.text).toBe(base);
  });
});

function parse(text: string) {
  // 这里只借 parseTsv 得到"磁盘那一份"的行，不参与 Document 的比较实现。
  return parseTsv(text).data;
}
