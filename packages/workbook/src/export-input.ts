/**
 * workbook 数据 → xlsx 导出输入的**唯一**映射。
 *
 * 导出有两个来源，但只有一条规则：
 * - 桌面端用 **Document 快照**（内存里那份，含未保存改动之前的全部编辑）；
 * - CLI / 黄金用例用 `openWorkbook` 读出来的磁盘内容。
 *
 * 两边都走 `exportSheetInputOf` 这一份映射：Excel 表名取 sheet 目录名（`meta.name` 是显示名，
 * 不参与），冻结从 `meta` 取。谁再各写一份 `{ name, rows, formulas, freeze }` 的拼装，
 * 谁就在给"导出的表名/冻结跟界面不一致"留后门。
 */
import type {
  DocumentSnapshot,
  ExportInput,
  ExportSheetInput,
  FormulaCell,
  OpenedWorkbook,
  SheetData,
} from '@sheetdown/model';
import { compareSheetRefs } from './sheets.js';

/** 能拿去导出的最小形状：`SheetSnapshot` 与 `WorkbookSheet` 都满足它。 */
export interface ExportableSheet {
  /** sheet 目录名 = Excel 表名（身份，不用 `meta.name`） */
  readonly dir: string;
  readonly data: SheetData;
  readonly formulas: readonly FormulaCell[];
  readonly freezeRows: number | null;
  readonly freezeCols: number | null;
}

export function exportSheetInputOf(sheet: ExportableSheet): ExportSheetInput {
  const freeze =
    sheet.freezeRows === null && sheet.freezeCols === null
      ? null
      : { rows: sheet.freezeRows ?? 0, cols: sheet.freezeCols ?? 0 };
  return {
    name: sheet.dir,
    rows: sheet.data,
    formulas: sheet.formulas,
    ...(freeze === null ? {} : { freeze }),
  };
}

/** 从 Document 快照算导出输入：**不读盘**，导出的就是用户眼前这份。 */
export function exportInputFromSnapshot(snapshot: DocumentSnapshot): ExportInput {
  const sheets = [...snapshot.sheets.values()]
    .sort((a, b) =>
      compareSheetRefs(
        { dir: a.dir, order: a.meta?.order ?? null },
        { dir: b.dir, order: b.meta?.order ?? null },
      ),
    )
    .map((sheet) =>
      exportSheetInputOf({
        dir: sheet.dir,
        data: sheet.data,
        formulas: sheet.formulas,
        freezeRows: sheet.meta?.freezeRows ?? null,
        freezeCols: sheet.meta?.freezeCols ?? null,
      }),
    );
  return { sheets };
}

/** 从 `openWorkbook` 的结果算导出输入（CLI / 黄金用例用）。 */
export function exportInputFromOpened(opened: OpenedWorkbook): ExportInput {
  return {
    sheets: opened.sheets.map((sheet) =>
      exportSheetInputOf({
        dir: sheet.dir,
        data: sheet.data,
        formulas: sheet.formulas,
        freezeRows: sheet.freezeRows,
        freezeCols: sheet.freezeCols,
      }),
    ),
  };
}
