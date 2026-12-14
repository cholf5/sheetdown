import type { Decl, ResolvedCellStyle } from '@sheetdown/model';
import { describe, expect, it } from 'vitest';
import {
  type StyleCommand,
  type StyleSelection,
  styleTransactionForCommand,
} from '../src/grid-style';

const cell = (overrides: Partial<StyleSelection> = {}): StyleSelection => ({
  kind: 'cells',
  row: 1,
  col: 1,
  rows: 1,
  cols: 1,
  ...overrides,
});

const run = (
  command: StyleCommand,
  argument?: string,
  current: ResolvedCellStyle = {},
  selection: StyleSelection | null = cell(),
) =>
  styleTransactionForCommand({
    sheet: 'items',
    selection,
    current,
    command,
    ...(argument === undefined ? {} : { argument }),
  });

const declOf = (command: StyleCommand, argument?: string, current: ResolvedCellStyle = {}) => {
  const result = run(command, argument, current);
  if (!result.ok) throw new Error(result.message);
  return result.decl;
};

const expectRejected = (result: ReturnType<typeof run>) => {
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.message.length).toBeGreaterThan(0);
};

describe('命令 → Transaction：十个样式的实际映射', () => {
  it('加粗 / 斜体 / 下划线 / 删除线 / 换行：设上是 true，再点一次是取消值 false', () => {
    const bold = run('bold');
    expect(bold.ok).toBe(true);
    if (bold.ok) {
      expect(bold.selector).toBe('B2');
      expect(bold.transaction).toEqual({
        ops: [
          {
            op: 'style.set',
            sheet: 'items',
            selector: 'B2',
            decls: [{ key: 'bold', value: true }],
          },
        ],
      });
    }
    expect(declOf('bold', undefined, { bold: true })).toEqual({ key: 'bold', value: false });
    expect(declOf('bold', undefined, { bold: null })).toEqual({ key: 'bold', value: true });
    expect(declOf('italic', undefined, { italic: true })).toEqual({ key: 'italic', value: false });
    expect(declOf('underline', undefined, { underline: true })).toEqual({
      key: 'underline',
      value: false,
    });
    expect(declOf('strike', undefined, { strike: true })).toEqual({ key: 'strike', value: false });
    expect(declOf('wrap', undefined, {})).toEqual({ key: 'wrap', value: true });
  });

  it('字号：设置值与再点同值变成取消值 auto（null）', () => {
    expect(declOf('size', '12')).toEqual({ key: 'size', value: 12 });
    expect(declOf('size', '12', { size: 12 })).toEqual({ key: 'size', value: null });
    expect(declOf('size', '12', { size: null })).toEqual({ key: 'size', value: 12 });
  });

  it('字体色 / 背景色：#RRGGBB 规范成大写，同色再点一次是取消值 none（null）', () => {
    expect(declOf('color', '#aabbcc')).toEqual({ key: 'color', value: '#AABBCC' });
    expect(declOf('color', '#aabbcc', { color: '#AABBCC' })).toEqual({
      key: 'color',
      value: null,
    });
    expect(declOf('bg', '#ffcc00')).toEqual({ key: 'bg', value: '#FFCC00' });
    expect(declOf('bg', '#ffcc00', { bg: '#FFCC00' })).toEqual({ key: 'bg', value: null });
  });

  it('水平 / 垂直对齐：同值再点一次是取消值 auto（null）', () => {
    expect(declOf('align', 'center')).toEqual({ key: 'align', value: 'center' });
    expect(declOf('align', 'center', { align: 'center' })).toEqual({ key: 'align', value: null });
    expect(declOf('valign', 'middle')).toEqual({ key: 'valign', value: 'middle' });
    expect(declOf('valign', 'middle', { valign: 'middle' })).toEqual({
      key: 'valign',
      value: null,
    });
  });

  it('矩形选区经 selectorForCells 输出 B2:C3，而不是拆成多个单格', () => {
    const result = run('bold', undefined, {}, cell({ rows: 2, cols: 2 }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.selector).toBe('B2:C3');
    expect(result.transaction.ops).toHaveLength(1);
    const op = result.transaction.ops[0];
    expect(op?.op).toBe('style.set');
    if (op?.op === 'style.set') {
      expect(op.decls).toEqual([{ key: 'bold', value: true }]);
    }
  });
});

describe('字号边界与输入校验', () => {
  it('6 与 72 合法，5 与 73 被拒', () => {
    expect(declOf('size', '6')).toEqual({ key: 'size', value: 6 });
    expect(declOf('size', '72')).toEqual({ key: 'size', value: 72 });
    expectRejected(run('size', '5'));
    expectRejected(run('size', '73'));
    expectRejected(run('size', '12.5'));
    expectRejected(run('size', 'auto'));
  });

  it('颜色 / 对齐值不合法时拒绝，不发出事务', () => {
    expectRejected(run('color', 'red'));
    expectRejected(run('bg', '#fff'));
    expectRejected(run('align', 'justify'));
    expectRejected(run('valign', 'baseline'));
  });
});

describe('选区边界', () => {
  it('整列 / 整行 / 整表选区被拒绝并给提示，不默默降级成矩形', () => {
    for (const kind of ['columns', 'rows', 'all'] as const) {
      const result = run('bold', undefined, {}, cell({ kind, rows: 3, cols: 3 }));
      expectRejected(result);
      if (!result.ok) expect(result.message).toContain('整行 / 整列');
    }
  });

  it('没有选区被拒绝', () => {
    expectRejected(run('bold', undefined, {}, null));
  });
});

describe('decl 类型自检', () => {
  it('取消值都保持 Decl 的规范形状', () => {
    const decls: Decl[] = [
      declOf('bold', undefined, { bold: true }),
      declOf('size', '12', { size: 12 }),
      declOf('color', '#112233', { color: '#112233' }),
    ];
    expect(decls).toEqual([
      { key: 'bold', value: false },
      { key: 'size', value: null },
      { key: 'color', value: null },
    ]);
  });
});
