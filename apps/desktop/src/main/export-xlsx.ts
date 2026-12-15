/**
 * 导出 xlsx 的非 UI 部分：目标路径建议、check 闸门的结论文字、从快照算字节。
 *
 * 导出的内容**只来自 Document 快照**（`session.document.snapshot()`），不重新读盘：
 * 读盘会导出用户已经改掉、但还没保存的旧内容——那是最容易发生、也最难发现的静默错误。
 *
 * 闸门顺序（与 `sd export` 一致）：先 check，有 error 一个字节也不写；目标已存在默认拒绝。
 */
import path from 'node:path';
import type { CheckIssue, DocumentSnapshot } from '@sheetdown/model';
import { baseName, exportInputFromSnapshot } from '@sheetdown/workbook';
import { exportXlsx } from '@sheetdown/xlsx';
import { t } from '../shared/i18n/index.js';
import type { ImportSheetSummary } from '../shared/ipc.js';

/** 建议的目标文件：与 workbook 目录同级、用目录名当文件名。 */
export function suggestedXlsxPath(dir: string): string {
  return path.join(path.dirname(dir), `${baseName(dir)}.xlsx`);
}

/** 一条 check 问题的人读位置：`items/data.tsv:3:2 …`。 */
export function issueLine(issue: CheckIssue): string {
  const where =
    issue.file === ''
      ? ''
      : issue.row === undefined
        ? issue.file
        : `${issue.file}:${issue.row}${issue.col === undefined ? '' : `:${issue.col}`}`;
  return where === '' ? issue.message : `${where} ${issue.message}`;
}

/** 被 check 拦下时的一句话：列前几条，别刷屏。 */
export function checkBlockedMessage(issues: readonly CheckIssue[]): string {
  const errors = issues.filter((issue) => issue.level === 'error');
  const shown = errors.slice(0, 3).map(issueLine);
  const more =
    errors.length > shown.length ? t('export.blockedMore', { count: errors.length }) : '';
  return t('export.blockedErrors', {
    count: errors.length,
    items: `${shown.join(t('common.sentenceSep'))}${more}`,
  });
}

/** 从快照导出的字节与逐表摘要（`writeFile` 留给主进程，这一层不留文件句柄）。 */
export async function exportBytesFromSnapshot(snapshot: DocumentSnapshot): Promise<{
  readonly bytes: Uint8Array;
  readonly sheets: readonly ImportSheetSummary[];
}> {
  const input = exportInputFromSnapshot(snapshot);
  const bytes = await exportXlsx(input);
  return {
    bytes,
    sheets: input.sheets.map((sheet) => ({
      name: sheet.name,
      rows: sheet.rows.length,
      cols: sheet.rows[0]?.length ?? 0,
    })),
  };
}
