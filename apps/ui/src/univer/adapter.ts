/**
 * Univer 适配器：**网格 → Univer 工作簿**，只读。
 *
 * 这个文件是唯一 import `@univerjs/*` 的地方，也是"外部库换掉时不牵连别处"的边界。
 * 它只吃 `Grid`（`toGrid` 的输出），不知道 workbook、codec、数据格式的存在。
 *
 * 只读的四道闸：
 * 1. 不渲染编辑界面（无工具栏 / 无表头菜单 / 无右键菜单 / 无公式栏）；
 * 2. `setEditable(false)`：工作簿级权限点，改数据的命令被拦在命令层；
 * 3. 每次只挂一张 sheet，切表就是换一份工作簿——没有"第二张表在后台被改"的可能；
 * 4. 数据源是快照的**副本**，改 Univer 里的东西也不会回流到任何地方（没有写回路径）。
 *
 * 样式这轮不渲染：只落值与列宽。
 */

import { UniverSheetsCorePreset } from '@univerjs/preset-sheets-core';
import UniverPresetSheetsCoreEnUS from '@univerjs/preset-sheets-core/locales/en-US';
import {
  CellValueType,
  defaultTheme,
  type IWorkbookData,
  LocaleType,
  mergeLocales,
} from '@univerjs/presets';
import '@univerjs/preset-sheets-core/lib/index.css';
import { createUniver } from '@univerjs/presets';
import type { Grid } from '../grid-projection';

const SHEET_ID = 'sheetdown-sheet';

/** e2e 读断言用的只读探针：不提供任何写能力。 */
export interface SheetdownProbe {
  /** A1 记法的单元格值；取不到返回 `null` */
  cell(a1: string): string | number | boolean | null;
  /** 当前挂着的 sheet 目录名 */
  sheet(): string | null;
  rowCount(): number;
}

export interface GridAdapter {
  showSheet(grid: Grid): void;
  dispose(): void;
}

function toWorkbookData(grid: Grid, index: number): Partial<IWorkbookData> {
  const cellData: Record<number, Record<number, { v: string; t: CellValueType }>> = {};
  grid.rows.forEach((row, rowIndex) => {
    const line: Record<number, { v: string; t: CellValueType }> = {};
    row.forEach((value, columnIndex) => {
      if (value === '') return;
      // 一律按字符串落格：数字保留原始字面量（`001` / `1.50`），不被 Univer 重新格式化。
      line[columnIndex] = { v: value, t: CellValueType.STRING };
    });
    if (Object.keys(line).length > 0) cellData[rowIndex] = line;
  });

  const columnData: Record<number, { w: number }> = {};
  grid.columnWidths.forEach((width, columnIndex) => {
    if (width !== null) columnData[columnIndex] = { w: width };
  });

  return {
    id: `sheetdown-${index}`,
    name: grid.title,
    sheetOrder: [SHEET_ID],
    sheets: {
      [SHEET_ID]: {
        id: SHEET_ID,
        name: grid.title,
        rowCount: Math.max(grid.rowCount, 1),
        columnCount: Math.max(grid.columnCount, 1),
        cellData,
        columnData,
        defaultColumnWidth: 96,
        defaultRowHeight: 26,
      },
    },
  };
}

export function createGridAdapter(container: HTMLElement): GridAdapter {
  const { univerAPI } = createUniver({
    locale: LocaleType.EN_US,
    locales: { [LocaleType.EN_US]: mergeLocales(UniverPresetSheetsCoreEnUS) },
    theme: defaultTheme,
    presets: [
      UniverSheetsCorePreset({
        container,
        header: false,
        toolbar: false,
        footer: false,
        contextMenu: false,
        formulaBar: false,
      }),
    ],
  });

  let mounted: string | null = null;
  let counter = 0;

  const probe: SheetdownProbe = {
    cell(a1) {
      const workbook = univerAPI.getActiveWorkbook();
      if (workbook === null) return null;
      const range = workbook.getActiveSheet()?.getRange(a1);
      return range?.getValue() ?? null;
    },
    sheet: () => mounted,
    rowCount() {
      const workbook = univerAPI.getActiveWorkbook();
      if (workbook === null) return 0;
      return workbook.getActiveSheet()?.getMaxRows() ?? 0;
    },
  };
  window.sheetdownProbe = probe;

  return {
    showSheet(grid: Grid): void {
      // 同一张表重复投影（比如重新加载）也重建：快照是唯一真相，工作簿只是它的投影。
      univerAPI.getActiveWorkbook()?.dispose();
      const workbook = univerAPI.createWorkbook(toWorkbookData(grid, ++counter));
      workbook.setEditable(false);
      mounted = grid.sheet;
    },
    dispose(): void {
      univerAPI.getActiveWorkbook()?.dispose();
      mounted = null;
    },
  };
}
