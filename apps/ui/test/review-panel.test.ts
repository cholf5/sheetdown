import type { ReviewCellChange, ReviewFileChanges } from '@sheetdown/model';
import { describe, expect, it } from 'vitest';
import { reviewFileDisplay } from '../src/review-panel';

function cell(row: number, column: string, oldValue: string, newValue: string): ReviewCellChange {
  return { kind: 'cell-modified', row, column, header: 'h', oldValue, newValue };
}

describe('审阅面板投影', () => {
  it('同一修改行的多个单元格合成一项，只列改了的单元格', () => {
    const file: ReviewFileChanges = {
      file: 'data.tsv',
      changes: [
        cell(2, 'B', 'a', 'b'),
        cell(2, 'D', 'c', 'd'),
        { kind: 'row-added', row: 4, cells: [{ column: 'A', value: 'x' }] },
        cell(5, 'A', '1', '2'),
      ],
    };
    const display = reviewFileDisplay(file);
    expect(display.changes).toEqual([
      {
        kind: 'row-modified',
        row: 2,
        cells: [cell(2, 'B', 'a', 'b'), cell(2, 'D', 'c', 'd')],
      },
      { kind: 'row-added', row: 4, cells: [{ column: 'A', value: 'x' }] },
      { kind: 'row-modified', row: 5, cells: [cell(5, 'A', '1', '2')] },
    ]);
  });

  it('不改动其他文件的条目（样式 / 公式 / meta 原样透传）', () => {
    const file: ReviewFileChanges = {
      file: 'style.css',
      changes: [{ kind: 'rule-added', selector: 'B2', decls: [{ key: 'bold', value: 'true' }] }],
    };
    expect(reviewFileDisplay(file).changes).toEqual(file.changes);
  });
});
