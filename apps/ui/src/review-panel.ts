/**
 * 审阅面板的展示投影（纯函数，不碰 React / IPC / 磁盘）。
 *
 * 主进程的 `ReviewModel` 已经按 sheet / 文件分好组并做完了上限截断；这里只把
 * `data.tsv` 里同一行的多个 `cell-modified` 合成一个"第 N 行：修改"块，
 * 让界面按行展示"只列改了的单元格"。
 */
import type {
  ReviewCellChange,
  ReviewChange,
  ReviewDataChange,
  ReviewFileChanges,
} from '@sheetdown/model';

export interface ReviewRowModified {
  readonly kind: 'row-modified';
  readonly row: number;
  readonly cells: readonly ReviewCellChange[];
}

export type ReviewDisplayChange = Exclude<ReviewChange, ReviewCellChange> | ReviewRowModified;

export interface ReviewDisplayFile {
  readonly file: ReviewFileChanges['file'];
  readonly changes: readonly ReviewDisplayChange[];
}

function isDataChange(change: ReviewChange): change is ReviewDataChange {
  return (
    change.kind === 'cell-modified' || change.kind === 'row-added' || change.kind === 'row-deleted'
  );
}

/** 一个文件组的改动 → 面板直接画的条目（同一修改行的单元格合为一项）。 */
export function reviewFileDisplay(file: ReviewFileChanges): ReviewDisplayFile {
  const changes: ReviewDisplayChange[] = [];
  for (const change of file.changes) {
    if (isDataChange(change) && change.kind === 'cell-modified') {
      const last = changes[changes.length - 1];
      if (last !== undefined && last.kind === 'row-modified' && last.row === change.row) {
        changes[changes.length - 1] = { ...last, cells: [...last.cells, change] };
        continue;
      }
      changes.push({ kind: 'row-modified', row: change.row, cells: [change] });
      continue;
    }
    changes.push(change as ReviewDisplayChange);
  }
  return { file: file.file, changes };
}
