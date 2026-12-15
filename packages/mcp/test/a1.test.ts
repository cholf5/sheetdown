import { describe, expect, it } from 'vitest';
import {
  formatCell,
  formatRect,
  parseCellRef,
  parseColAnchor,
  parseColRangeRef,
  parseRectRef,
  parseRowAnchor,
  parseRowRangeRef,
} from '../src/a1.js';

describe('A1 解析', () => {
  it('单格：大小写归一、跨表、带引号表名', () => {
    const b2 = parseCellRef('b2');
    expect(b2.ok && b2.value).toEqual({ sheet: null, row: 2, col: 2 });
    const cross = parseCellRef('items!B2');
    expect(cross.ok && cross.value).toEqual({ sheet: 'items', row: 2, col: 2 });
    const quoted = parseCellRef("'My Sheet'!A1");
    expect(quoted.ok && quoted.value).toEqual({ sheet: 'My Sheet', row: 1, col: 1 });
    const apostrophe = parseCellRef("'it''s'!C3");
    expect(apostrophe.ok && apostrophe.value).toEqual({ sheet: "it's", row: 3, col: 3 });
    expect(formatCell(2, 2)).toBe('B2');
  });

  it('矩形范围：单格 / 矩形 / 跨表；颠倒与坏形状拒绝', () => {
    const rect = parseRectRef('items!B2:D10');
    expect(rect.ok && rect.value.from).toEqual({ row: 2, col: 2 });
    expect(rect.ok && rect.value.to).toEqual({ row: 10, col: 4 });
    expect(rect.ok && rect.value.single).toBe(false);

    const single = parseRectRef('A1');
    expect(single.ok && single.value.single).toBe(true);
    expect(formatRect({ row: 2, col: 2 }, { row: 3, col: 4 })).toBe('B2:D3');

    expect(parseRectRef('D10:B2').ok).toBe(false);
    expect(parseRectRef('A1:B2:C3').ok).toBe(false);
    expect(parseRectRef('1A').ok).toBe(false);
    expect(parseRectRef('A0').ok).toBe(false);
    expect(parseRectRef('').ok).toBe(false);
    expect(parseRectRef("'unclosed!A1").ok).toBe(false);
    expect(parseRectRef('!A1').ok).toBe(false);
  });

  it('超 Excel 上限报 mcp/out-of-range', () => {
    const col = parseRectRef('XFE1');
    expect(col.ok).toBe(false);
    if (!col.ok) expect(col.problem.code).toBe('mcp/out-of-range');
    const row = parseRectRef('A1048577');
    expect(row.ok).toBe(false);
    if (!row.ok) expect(row.problem.code).toBe('mcp/out-of-range');
  });

  it('行范围 / 列范围 / 锚点', () => {
    const rows = parseRowRangeRef('2:4');
    expect(rows.ok && rows.value).toEqual({ sheet: null, from: 2, to: 4 });
    expect(parseRowRangeRef('items!3').ok).toBe(true);
    expect(parseRowRangeRef('4:2').ok).toBe(false);

    const cols = parseColRangeRef('B:D');
    expect(cols.ok && cols.value).toEqual({ sheet: null, from: 2, to: 4 });
    expect(parseColRangeRef('items!B').ok).toBe(true);
    expect(parseColRangeRef('D:B').ok).toBe(false);

    const rowAnchor = parseRowAnchor('items!A3');
    expect(rowAnchor.ok && rowAnchor.value).toEqual({ sheet: 'items', row: 3 });
    expect(parseRowAnchor('5').ok && parseRowAnchor('5')).toMatchObject({
      ok: true,
      value: { sheet: null, row: 5 },
    });
    expect(parseRowAnchor('A0').ok).toBe(false);

    const colAnchor = parseColAnchor('B1');
    expect(colAnchor.ok && colAnchor.value).toEqual({ sheet: null, col: 2 });
    expect(parseColAnchor('items!C').ok && parseColAnchor('items!C')).toMatchObject({
      ok: true,
      value: { sheet: 'items', col: 3 },
    });
  });
});
