import { describe, expect, it } from 'vitest';
import { type GoToSheet, resolveGoTo } from '../../desktop/src/shared/go-to';

const SHEETS: readonly GoToSheet[] = [
  { dir: 'items', title: 'items' },
  { dir: 'My Sheet', title: 'My Sheet' },
  { dir: 'sheet-dir', title: 'Display Name' },
  { dir: 'Sheet9', title: 'Sheet9' },
];

describe('Ctrl+G 地址解析', () => {
  it('单格与矩形：B2、A1:C10，大小写不敏感', () => {
    expect(resolveGoTo('B2', SHEETS)).toEqual({
      ok: true,
      target: { kind: 'range', sheet: null, row: 1, col: 1, rows: 1, cols: 1 },
    });
    expect(resolveGoTo('b2', SHEETS)).toEqual({
      ok: true,
      target: { kind: 'range', sheet: null, row: 1, col: 1, rows: 1, cols: 1 },
    });
    expect(resolveGoTo('a1:c10', SHEETS)).toEqual({
      ok: true,
      target: { kind: 'range', sheet: null, row: 0, col: 0, rows: 10, cols: 3 },
    });
  });

  it('跨表：items!B2、大小写不敏感、带引号表名', () => {
    expect(resolveGoTo('items!B2', SHEETS)).toEqual({
      ok: true,
      target: { kind: 'range', sheet: 'items', row: 1, col: 1, rows: 1, cols: 1 },
    });
    expect(resolveGoTo('ITEMS!b2', SHEETS)).toEqual({
      ok: true,
      target: { kind: 'range', sheet: 'items', row: 1, col: 1, rows: 1, cols: 1 },
    });
    expect(resolveGoTo("'My Sheet'!b2", SHEETS)).toEqual({
      ok: true,
      target: { kind: 'range', sheet: 'My Sheet', row: 1, col: 1, rows: 1, cols: 1 },
    });
    // 显示名也能当跨表前缀（解析结果回目录名，视图 / 适配器用它）。
    expect(resolveGoTo("'display name'!A1:B2", SHEETS)).toEqual({
      ok: true,
      target: { kind: 'range', sheet: 'sheet-dir', row: 0, col: 0, rows: 2, cols: 2 },
    });
  });

  it('只给表名：只切 sheet，不产生选区目标（含带引号 / 显示名 / Sheet9）', () => {
    expect(resolveGoTo('items', SHEETS)).toEqual({
      ok: true,
      target: { kind: 'sheet', sheet: 'items' },
    });
    expect(resolveGoTo('ITEMS', SHEETS)).toEqual({
      ok: true,
      target: { kind: 'sheet', sheet: 'items' },
    });
    expect(resolveGoTo("'My Sheet'", SHEETS)).toEqual({
      ok: true,
      target: { kind: 'sheet', sheet: 'My Sheet' },
    });
    expect(resolveGoTo('My Sheet', SHEETS)).toEqual({
      ok: true,
      target: { kind: 'sheet', sheet: 'My Sheet' },
    });
    expect(resolveGoTo("'Display Name'", SHEETS)).toEqual({
      ok: true,
      target: { kind: 'sheet', sheet: 'sheet-dir' },
    });
    // Sheet9 形似单元格（列字母超上限），但表名存在 → 按表名切表。
    expect(resolveGoTo('sheet9', SHEETS)).toEqual({
      ok: true,
      target: { kind: 'sheet', sheet: 'Sheet9' },
    });
  });

  it('合法地址优先于同名表（表恰好叫 B2 时输入 B2 仍跳格）', () => {
    const sheets: readonly GoToSheet[] = [{ dir: 'B2', title: 'B2' }];
    expect(resolveGoTo('B2', sheets)).toEqual({
      ok: true,
      target: { kind: 'range', sheet: null, row: 1, col: 1, rows: 1, cols: 1 },
    });
  });

  it('非法输入分类：空、语法错、超上限、找不到 sheet', () => {
    expect(resolveGoTo('', SHEETS)).toEqual({ ok: false, error: { code: 'empty' } });
    expect(resolveGoTo('   ', SHEETS)).toEqual({ ok: false, error: { code: 'empty' } });
    for (const bad of ['A0', 'B2:', 'D10:B2', 'A1:B2:C3', '!A1', "'unclosed!A1", '1A']) {
      const result = resolveGoTo(bad, SHEETS);
      expect(result.ok, bad).toBe(false);
      if (!result.ok) expect(result.error.code, bad).toBe('invalid');
    }
    for (const out of ['XFE1', 'A1048577']) {
      const result = resolveGoTo(out, SHEETS);
      expect(result.ok, out).toBe(false);
      if (!result.ok) expect(result.error.code, out).toBe('outOfRange');
    }
    expect(resolveGoTo('missing!B2', SHEETS)).toEqual({
      ok: false,
      error: { code: 'sheetMissing', sheet: 'missing' },
    });
    expect(resolveGoTo('missing', SHEETS)).toEqual({
      ok: false,
      error: { code: 'sheetMissing', sheet: 'missing' },
    });
  });
});
