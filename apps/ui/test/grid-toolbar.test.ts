import type { ResolvedCellStyle } from '@sheetdown/model';
import { describe, expect, it } from 'vitest';
import type { StyleSelection } from '../src/grid-style';
import {
  BG_COLORS,
  DEFAULT_FONT_SIZE_PT,
  FONT_COLORS,
  steppedFontSize,
  toolbarStateOf,
} from '../src/grid-toolbar';

const selection = (overrides: Partial<StyleSelection> = {}): StyleSelection => ({
  kind: 'cells',
  row: 0,
  col: 0,
  rows: 1,
  cols: 1,
  ...overrides,
});

describe('toolbarStateOf：选区 → 按钮状态', () => {
  it('单格：提到了就是按下，没提到 / 显式取消都是未按下', () => {
    expect(toolbarStateOf({ '0:0': { bold: true } }, selection()).bold).toBe(true);
    expect(toolbarStateOf({ '0:0': { bold: null } }, selection()).bold).toBe(false);
    expect(toolbarStateOf({}, selection()).bold).toBe(false);
    expect(toolbarStateOf({ '0:0': { bold: true } }, selection()).applicable).toBe(true);
  });

  it('多格不一致显示混合；选区里没被规则提到的格子也参与比较', () => {
    const styles: Record<string, ResolvedCellStyle> = {
      '1:1': { bold: true, italic: true },
      '1:2': { bold: true },
    };
    // B2:C2 两格都加粗 → 按下；B2:C3 多了没有规则的 C3 → 混合。
    expect(toolbarStateOf(styles, selection({ row: 1, col: 1, rows: 1, cols: 2 })).bold).toBe(true);
    expect(toolbarStateOf(styles, selection({ row: 1, col: 1, rows: 2, cols: 2 })).bold).toBe(
      'mixed',
    );
    // 斜体只有 B2 有，C2 没有 → 混合。
    expect(toolbarStateOf(styles, selection({ row: 1, col: 1, rows: 1, cols: 2 })).italic).toBe(
      'mixed',
    );
  });

  it('字号：统一显示具体值；没设置按默认；混合时 value 为空、base 取左上格', () => {
    expect(toolbarStateOf({ '0:0': { size: 14 } }, selection()).size).toEqual({
      value: 14,
      base: 14,
      mixed: false,
    });
    expect(toolbarStateOf({}, selection()).size).toEqual({
      value: DEFAULT_FONT_SIZE_PT,
      base: DEFAULT_FONT_SIZE_PT,
      mixed: false,
    });
    const mixed = toolbarStateOf(
      { '0:0': { size: 14 }, '0:1': { size: 16 } },
      selection({ cols: 2 }),
    );
    expect(mixed.size.mixed).toBe(true);
    expect(mixed.size.value).toBeNull();
    expect(mixed.size.base).toBe(14);
  });

  it('颜色 / 背景色 / 对齐：统一、默认、混合三种形态', () => {
    const styles: Record<string, ResolvedCellStyle> = {
      '0:0': { color: '#C00000', bg: BG_COLORS[0], align: 'center', valign: 'middle' },
      '0:1': { color: '#C00000' },
    };
    const row = toolbarStateOf(styles, selection({ cols: 2 }));
    expect(row.color).toEqual({ value: '#C00000', mixed: false });
    expect(row.bg.mixed).toBe(true);
    expect(row.align.mixed).toBe(true);
    expect(row.valign.mixed).toBe(true);

    const plain = toolbarStateOf({}, selection());
    expect(plain.color).toEqual({ value: null, mixed: false });
    expect(plain.align).toEqual({ value: null, mixed: false });

    const centered = toolbarStateOf({ '0:0': { align: 'center' } }, selection());
    expect(centered.align).toEqual({ value: 'center', mixed: false });
  });

  it('整行 / 整列 / 整表 / 空选区：样式按钮整组不可用', () => {
    for (const kind of ['rows', 'columns', 'all'] as const) {
      const state = toolbarStateOf({ '0:0': { bold: true } }, selection({ kind }));
      expect(state.applicable).toBe(false);
      expect(state.bold).toBe(false);
    }
    expect(toolbarStateOf({}, selection({ rows: 0 })).applicable).toBe(false);
    expect(toolbarStateOf({}, null).applicable).toBe(false);
  });
});

describe('字号加减与色板预设', () => {
  it('步进夹在 6–72；到边界返回 null', () => {
    expect(steppedFontSize(12, 1)).toBe(13);
    expect(steppedFontSize(12, -1)).toBe(11);
    expect(steppedFontSize(72, 1)).toBeNull();
    expect(steppedFontSize(6, -1)).toBeNull();
    expect(steppedFontSize(11.6, 1)).toBe(13);
  });

  it('预设色板都是大写 #RRGGBB 且不重复', () => {
    for (const color of [...FONT_COLORS, ...BG_COLORS]) {
      expect(color).toMatch(/^#[0-9A-F]{6}$/u);
    }
    expect(new Set([...FONT_COLORS, ...BG_COLORS]).size).toBe(
      FONT_COLORS.length + BG_COLORS.length,
    );
  });
});
