/**
 * 冲突面板投影的单测。重点只有一件事：**"没有这一边" 与 "这一边是空的" 不能长得一样**。
 *
 * 上一轮交接的那句话在这里变成断言：`theirs: undefined` 是"对方删了这一行"，
 * `theirs: []` 是"这一行还在、内容清空了"。任何 `?? []` 都会把两者抹平，
 * 于是"取对方的删除"变成"存回去长出一行空行"。
 */
import { type Cell, type SheetSnapshot, textCell } from '@sheetdown/model';
import { describe, expect, it } from 'vitest';
import type { ConflictItem, ConflictPanel, ConflictUnit } from '../src/conflict-panel';
import {
  allSidesOf,
  chooseSide,
  chosenOf,
  completeOf,
  conflictPanelOf,
  mergeChoicesOf,
} from '../src/conflict-panel';

function rowUnit(
  key: string,
  row: number,
  triple: Partial<Record<'base' | 'ours' | 'theirs', Cell[] | undefined>>,
): ConflictUnit {
  return {
    key,
    change: {
      kind: 'row',
      category: 'conflicting',
      code: 'save/conflict',
      unit: { kind: 'row', sheet: 'items', row },
      base: triple.base,
      ours: triple.ours,
      theirs: triple.theirs,
    },
  };
}

/** 面板里第 N 项；缺了就是测试自己写错了，直接抛。 */
function itemAt(panel: ConflictPanel, index = 0): ConflictItem {
  const item = panel.items[index];
  if (item === undefined) throw new Error(`面板没有第 ${index + 1} 项`);
  return item;
}

function sheetWithRules(dir: string, selectors: readonly string[]): SheetSnapshot {
  return {
    dir,
    diskDir: null,
    data: [],
    extent: { rows: 0, cols: 0 },
    rules: selectors.map((selector) => ({ selector, decl: 'bold' })),
    meta: null,
    metaRaw: null,
    formulas: [],
  };
}

describe('冲突面板：行（删除 vs 清空）', () => {
  const base = [textCell('2'), textCell('哥布林'), textCell('50')];

  it('theirs 是 undefined：说"已删除"，并且 present 为 false', () => {
    const panel = conflictPanelOf({
      sheets: [],
      units: [
        rowUnit('row:items:4', 4, {
          base,
          ours: [textCell('2'), textCell('哥布林-LOCAL'), textCell('50')],
          theirs: undefined,
        }),
      ],
    });
    const item = itemAt(panel);
    expect(item.theirs.present).toBe(false);
    expect(item.theirs.empty).toBe(false);
    expect(item.theirs.summary).toMatch(/已删除/u);
    expect(item.headline).toMatch(/对方删了这一行/u);
    expect(item.where).toBe('items/data.tsv 第 5 行');
  });

  it('theirs 是空行：说"空行"，present 与 empty 都是 true（和删除不是一回事）', () => {
    const panel = conflictPanelOf({
      sheets: [],
      units: [
        rowUnit('row:items:4', 4, {
          base,
          ours: [textCell('2'), textCell('哥布林-LOCAL'), textCell('50')],
          theirs: [],
        }),
      ],
    });
    const item = itemAt(panel);
    expect(item.theirs.present).toBe(true);
    expect(item.theirs.empty).toBe(true);
    expect(item.theirs.summary).toMatch(/空行/u);
    expect(item.theirs.summary).not.toMatch(/已删除/u);
    expect(item.headline).not.toMatch(/删/u);
  });

  it('两边是"删了"和"清空了"两种形状时，面板数据不会把它们投影成同一份', () => {
    const panel = conflictPanelOf({
      sheets: [],
      units: [
        rowUnit('row:items:1', 1, { base, ours: [textCell('x')], theirs: undefined }),
        rowUnit('row:items:2', 2, { base, ours: [textCell('x')], theirs: [] }),
      ],
    });
    const deleted = itemAt(panel, 0);
    const emptied = itemAt(panel, 1);
    expect(deleted.theirs.present).toBe(false);
    expect(emptied.theirs.present).toBe(true);
    expect(deleted.theirs.summary).not.toBe(emptied.theirs.summary);
  });

  it('ours 是 undefined：说"本地没有这一行"（我方删除、对方改过）', () => {
    const panel = conflictPanelOf({
      sheets: [],
      units: [rowUnit('row:items:2', 2, { base, ours: undefined, theirs: base })],
    });
    const item = itemAt(panel);
    expect(item.ours.present).toBe(false);
    expect(item.ours.summary).toMatch(/本地没有这一行/u);
    expect(item.headline).toMatch(/本地删了这一行/u);
  });

  it('行有内容时把每个单元格摊开（A: … / B: …）', () => {
    const panel = conflictPanelOf({
      sheets: [],
      units: [rowUnit('row:items:0', 0, { base, ours: base, theirs: base })],
    });
    expect(itemAt(panel).ours.detail).toEqual(['A: 2', 'B: 哥布林', 'C: 50']);
  });
});

describe('冲突面板：其它单元的位置与存在性', () => {
  it('样式规则能按快照换成"第 N 条规则"，decl 是原文', () => {
    const panel = conflictPanelOf({
      sheets: [sheetWithRules('items', ['A', 'B2'])],
      units: [
        {
          key: 'style:items:B2',
          change: {
            kind: 'style',
            category: 'conflicting',
            code: 'save/conflict',
            unit: { kind: 'style', sheet: 'items', selector: 'B2' },
            base: '',
            ours: 'bold; bg: #fff',
            theirs: 'italic',
          },
        },
      ],
    });
    const item = itemAt(panel);
    expect(item.where).toBe('items/style.css 第 2 条规则（B2）');
    expect(item.base.present).toBe(false);
    expect(item.ours.detail).toEqual(['{ bold }', '{ bg: #fff }']);
    expect(item.theirs.summary).toBe('italic');
  });

  it('公式与 meta：没有条目 / 没有这个键 ≠ 空值', () => {
    const panel = conflictPanelOf({
      sheets: [],
      units: [
        {
          key: 'formula:items:B2',
          change: {
            kind: 'formula',
            category: 'conflicting',
            code: 'save/conflict',
            unit: { kind: 'formula', sheet: 'items', coord: 'B2' },
            base: '=1+1',
            ours: '=2+2',
            theirs: null,
          },
        },
        {
          key: 'meta:items:name',
          change: {
            kind: 'meta',
            category: 'conflicting',
            code: 'save/conflict',
            unit: { kind: 'meta', sheet: 'items', key: 'name' },
            base: 'items',
            ours: '道具',
            theirs: undefined,
          },
        },
      ],
    });
    const formula = itemAt(panel, 0);
    const meta = itemAt(panel, 1);
    expect(formula.where).toBe('items/formula.tsv B2');
    expect(formula.theirs.present).toBe(false);
    expect(formula.ours.summary).toBe('=2+2');
    expect(meta.where).toBe('items/meta.toml name');
    expect(meta.theirs.present).toBe(false);
    expect(meta.ours.summary).toBe('道具');
  });
});

describe('冲突面板：目录级整份取一边', () => {
  const dirUnit: ConflictUnit = {
    key: 'dir:items',
    change: {
      kind: 'dir',
      category: 'conflicting',
      code: 'save/external-deleted',
      unit: { kind: 'dir', dir: 'items' },
      base: true,
      ours: true,
      theirs: false,
    },
  };

  it('目录单元的 whole 为 true，且只有一条要选的主键', () => {
    const panel = conflictPanelOf({ sheets: [], units: [dirUnit] });
    expect(panel.items).toHaveLength(1);
    expect(itemAt(panel).whole).toBe(true);
    expect(itemAt(panel).where).toBe('items（整张表）');
    expect(itemAt(panel).theirs.present).toBe(false);
    expect(itemAt(panel).headline).toMatch(/对方删掉了整张表/u);
  });

  it('整份取一边：一次快捷项就填满了，choices 里只有一个键', () => {
    const panel = conflictPanelOf({ sheets: [], units: [dirUnit] });
    const choices = allSidesOf(panel, 'theirs');
    expect(completeOf(panel, choices)).toBe(true);
    expect(mergeChoicesOf(panel, choices)).toEqual({ 'dir:items': 'theirs' });
  });

  it('根目录单元（dir: "."）不提供三方合一：mergeable 为 false 并给出原因', () => {
    const panel = conflictPanelOf({
      sheets: [],
      units: [
        {
          key: 'dir:.',
          change: {
            kind: 'dir',
            category: 'conflicting',
            code: 'save/dir-missing',
            unit: { kind: 'dir', dir: '.' },
            base: true,
            ours: true,
            theirs: false,
          },
        },
      ],
    });
    expect(panel.mergeable).toBe(false);
    expect(panel.blockedReason).toMatch(/根结构/u);
  });
});

describe('冲突面板：选边状态机（没有静默默认）', () => {
  const units: ConflictUnit[] = [
    rowUnit('row:items:2', 2, {
      base: [textCell('a')],
      ours: [textCell('b')],
      theirs: [textCell('c')],
    }),
    rowUnit('row:items:3', 3, { base: [textCell('a')], ours: [textCell('b')], theirs: undefined }),
  ];
  const panel = conflictPanelOf({ sheets: [], units });

  it('初始一个都没选：不允许提交', () => {
    expect(chosenOf(panel, {})).toBe(0);
    expect(completeOf(panel, {})).toBe(false);
    expect(mergeChoicesOf(panel, {})).toEqual({});
  });

  it('选了一半仍然不允许提交', () => {
    const choices = chooseSide({}, 'row:items:2', 'ours');
    expect(chosenOf(panel, choices)).toBe(1);
    expect(completeOf(panel, choices)).toBe(false);
    expect(mergeChoicesOf(panel, choices)).toEqual({ 'row:items:2': 'ours' });
  });

  it('再点同一个边 = 取消（回到没选，不是"默认取对方"）', () => {
    const once = chooseSide({}, 'row:items:2', 'ours');
    const twice = chooseSide(once, 'row:items:2', 'ours');
    expect(twice['row:items:2']).toBeUndefined();
    expect(completeOf(panel, twice)).toBe(false);
  });

  it('全部选完才允许提交，且提交表只带面板里的键', () => {
    const choices = allSidesOf(panel, 'ours');
    expect(completeOf(panel, choices)).toBe(true);
    expect(mergeChoicesOf(panel, { ...choices, 'row:other:9': 'theirs' })).toEqual({
      'row:items:2': 'ours',
      'row:items:3': 'ours',
    });
    const mixed = { ...allSidesOf(panel, 'ours') };
    mixed['row:items:3'] = 'theirs';
    expect(completeOf(panel, mixed)).toBe(true);
    expect(mergeChoicesOf(panel, mixed)).toEqual({
      'row:items:2': 'ours',
      'row:items:3': 'theirs',
    });
  });
});
