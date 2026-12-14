/**
 * Univer 适配器：**网格 ⇄ Univer 工作簿**。两个方向，一处实现。
 *
 * 这个文件是唯一 import `@univerjs/*` 的地方，也是"外部库换掉时不牵连别处"的边界。
 * 它只吃 `Grid`（`toGrid` 的输出），不知道 workbook、codec、数据格式的存在。
 *
 * 向下的方向（`showSheet` / `sync`）：快照是唯一真相，工作簿只是它的投影。
 * 每次只挂一张 sheet，切表就是换一份工作簿——没有"第二张表在后台被改"的可能。
 *
 * 向上的方向（`onEdit`）：**一次用户动作 = 一笔事务**。边界取在"命令栈退完"这一刻：
 * Univer 的值变事件（`SheetValueChanged`，一次粘贴 / 一次清空 / 一次撤销回灌都会触发）
 * 只负责把一个动作标成"有事发生"，真正的 diff 排到同一个宏任务末尾统一算一次。
 * 于是"粘贴一块 3×4"里 Univer 发几次事件都只换来一笔事务，而不是十二笔。
 *
 * 单元格类型不在这里判断：`fromGrid` 用 `@sheetdown/model` 的 `isNumberLiteral` 落成
 * `number` / `text`。这里只负责把"改前 / 改后"的字面量文本交出去。
 */

import { UniverSheetsCorePreset } from '@univerjs/preset-sheets-core';
import UniverPresetSheetsCoreENUS from '@univerjs/preset-sheets-core/locales/en-US';
import {
  CellValueType,
  createUniver,
  defaultTheme,
  type IWorkbookData,
  LocaleType,
  mergeLocales,
} from '@univerjs/presets';
import '@univerjs/preset-sheets-core/lib/index.css';
import type { Transaction } from '@sheetdown/model';
import { fromGrid, type GridEdit } from '../grid-edit';
import type { Grid } from '../grid-projection';

const SHEET_ID = 'sheetdown-sheet';

/** 一次动作折成事务之后交给上层的回调；返回 `false` = 主进程拒了，适配器负责把网格退回原值。 */
export type EditHandler = (transaction: Transaction) => boolean | Promise<boolean>;

/** e2e 用的探针：读值、定位光标（定位不动数据）。 */
export interface SheetdownProbe {
  /** A1 记法的单元格值（Univer 的 A1 解析）；取不到返回 `null` */
  cell(a1: string): string | number | boolean | null;
  /** 该格在**投影结果**里的类型（`'number' | 'text'`）；取不到返回 `null` */
  cellType(a1: string): 'number' | 'text' | null;
  /** 当前挂着的 sheet 目录名 */
  sheet(): string | null;
  rowCount(): number;
  /** 实际生效的冻结（读的是 Univer 的状态，不是我们的意图） */
  freeze(): { rows: number; columns: number };
  /** 把光标放到某个格子上（等价于点它一下）；**不写任何值** */
  select(a1: string): boolean;
  /** 到目前为止向主进程交过多少笔事务（e2e 靠它断言“一次动作 = 一笔”） */
  transactions(): number;
}

export interface GridAdapter {
  /**
   * 把一份网格投影到界面上。同一张表、同一份形状就就地同步值（不重建工作簿，保住选区与正在编辑的
   * 格子）；换表 / 换 workbook / 形状或列宽变了才重建。
   */
  project(grid: Grid): void;
  /** 注册"一次动作 → 一笔事务"的回调；重复注册替换旧的 */
  onEdit(handler: EditHandler): void;
  /** 公式编辑这轮不做：用户敲进来的 `=…` 不进事务，只用这句话告诉他为什么 */
  onNotice(listener: (message: string) => void): void;
  dispose(): void;
}

function toWorkbookData(grid: Grid, index: number): Partial<IWorkbookData> {
  const cellData: Record<number, Record<number, { v: string; t: CellValueType }>> = {};
  grid.rows.forEach((row, rowIndex) => {
    const line: Record<number, { v: string; t: CellValueType }> = {};
    row.forEach(([, text], columnIndex) => {
      if (text === '') return;
      // 一律按字符串落格：显示与 `data.tsv` 的字面量逐字一致。类型字段留在 `GridCell` 里
      // 跟着走（`fromGrid` 要用），但不据此做数字格式——那是样式那一轮的事。
      line[columnIndex] = { v: text, t: CellValueType.STRING };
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
        freeze: {
          xSplit: grid.freeze.columns,
          ySplit: grid.freeze.rows,
          startColumn: grid.freeze.columns,
          startRow: grid.freeze.rows,
        },
        defaultColumnWidth: 96,
        defaultRowHeight: 26,
      },
    },
  };
}

/** Univer 的原始值 → 字面量文本。空 / `null` 一律是 `''`（= 这一格没有内容）。 */
function literalOf(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value);
}

function matrixOf(grid: Grid): string[][] {
  return grid.rows.map((row) => row.map(([, text]) => text));
}

/** 一张表按 `rows × cols` 铺开的文本矩阵（缺的补 `''`）。 */
function sized(
  rows: readonly (readonly string[])[],
  rowCount: number,
  colCount: number,
): string[][] {
  return Array.from({ length: rowCount }, (_, row) =>
    Array.from({ length: colCount }, (_, column) => rows[row]?.[column] ?? ''),
  );
}

/**
 * 改前 / 改后 → 若干块改动（每块是同一行里连续的一串格子）。
 *
 * 按"同一行里连续且都变了"切块，于是下面两件事同时成立：一次撤销回灌把十格改回原样是**一批块**，
 * 但它们进的是同一笔事务；而"没变的格子"永远不进块，不会把整张表当成改动写回去。
 */
function diffEdits(
  before: readonly (readonly string[])[],
  after: readonly (readonly string[])[],
): GridEdit[] {
  const edits: GridEdit[] = [];
  const rowCount = Math.max(before.length, after.length);
  for (let row = 0; row < rowCount; row += 1) {
    const oldLine = before[row] ?? [];
    const newLine = after[row] ?? [];
    const colCount = Math.max(oldLine.length, newLine.length);
    let col = 0;
    while (col < colCount) {
      const changed = (oldLine[col] ?? '') !== (newLine[col] ?? '');
      if (!changed) {
        col += 1;
        continue;
      }
      const start = col;
      const values: string[] = [];
      while (col < colCount && (oldLine[col] ?? '') !== (newLine[col] ?? '')) {
        values.push(newLine[col] ?? '');
        col += 1;
      }
      edits.push({ row, col: start, values: [values] });
    }
  }
  return edits;
}

export function createGridAdapter(container: HTMLElement): GridAdapter {
  const { univerAPI } = createUniver({
    locale: LocaleType.EN_US,
    locales: { [LocaleType.EN_US]: mergeLocales(UniverPresetSheetsCoreENUS) },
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

  let shown: Grid | null = null;
  /** 决定“重建还是就地同步”的那一半身份：换表、换形状、换列宽都不再是同一份投影。 */
  let shownKey = '';
  /** 我们最后一次认可的文本矩阵（改前的样子）；每次动作结束后前进。 */
  let baseline: string[][] = [];
  let counter = 0;
  let transactionCount = 0;
  let muted = false;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let handler: EditHandler | null = null;
  let notice: ((message: string) => void) | null = null;
  const listeners: (() => void)[] = [];

  const probe: SheetdownProbe = {
    cell(a1) {
      const workbook = univerAPI.getActiveWorkbook();
      if (workbook === null) return null;
      const range = workbook.getActiveSheet()?.getRange(a1);
      return range?.getValue() ?? null;
    },
    cellType(a1) {
      const workbook = univerAPI.getActiveWorkbook();
      const range = workbook?.getActiveSheet()?.getRange(a1);
      if (shown === null || range === undefined) return null;
      const cell = shown.rows[range.getRow()]?.[range.getColumn()];
      return cell === undefined ? null : cell[0];
    },
    sheet: () => shown?.sheet ?? null,
    rowCount() {
      const workbook = univerAPI.getActiveWorkbook();
      if (workbook === null) return 0;
      return workbook.getActiveSheet()?.getMaxRows() ?? 0;
    },
    freeze() {
      const workbook = univerAPI.getActiveWorkbook();
      const freeze = workbook?.getActiveSheet()?.getFreeze();
      return { rows: freeze?.ySplit ?? 0, columns: freeze?.xSplit ?? 0 };
    },
    select(a1) {
      const range = univerAPI.getActiveWorkbook()?.getActiveSheet()?.getRange(a1);
      if (range === undefined) return false;
      range.activate();
      return true;
    },
    transactions: () => transactionCount,
  };
  window.sheetdownProbe = probe;

  /** 把值写回网格（`muted` 期间不会反过来触发一次事务）。 */
  function writeValues(values: readonly (readonly string[])[]): void {
    const sheet = univerAPI.getActiveWorkbook()?.getActiveSheet();
    if (sheet === undefined) return;
    const rows = values.length;
    const cols = values.reduce((max, line) => Math.max(max, line.length), 0);
    if (rows === 0 || cols === 0) return;
    muted = true;
    try {
      sheet
        .getRange(0, 0, rows, cols)
        .setValues(values.map((line) => Array.from({ length: cols }, (_, i) => line[i] ?? '')));
    } finally {
      muted = false;
    }
  }

  /** 当前网格里的文本矩阵（按基线的形状读，超出的格子本来就不在投影里）。 */
  function readValues(): string[][] {
    const sheet = univerAPI.getActiveWorkbook()?.getActiveSheet();
    if (sheet === undefined) return baseline;
    const rows = Math.max(baseline.length, 1);
    const cols = Math.max(
      baseline.reduce((max, line) => Math.max(max, line.length), 0),
      1,
    );
    const values = sheet.getRange(0, 0, rows, cols).getValues();
    return sized(
      values.map((line) => line.map((value) => literalOf(value))),
      rows,
      cols,
    );
  }

  function flush(): void {
    flushTimer = null;
    if (muted || shown === null || handler === null) return;
    const current = readValues();
    const edits = diffEdits(baseline, current);
    if (edits.length === 0) return;

    // 公式编辑下一轮才做：`=…` 不进事务，值退回原样并说一句人话，绝不把公式写成文本存盘。
    const formula = edits.some((edit) =>
      (edit.values[0] ?? []).some((text) => text.trimStart().startsWith('=')),
    );
    if (formula) {
      notice?.('公式编辑下一轮再做；这一笔没有写入。');
      writeValues(baseline);
      return;
    }

    const transaction = fromGrid(shown.sheet, edits);
    transactionCount += 1;
    const previous = baseline;
    baseline = current;
    void Promise.resolve(handler(transaction)).then((accepted) => {
      // 主进程拒了这笔（校验没过）：快照没变，网格退回原值，别让界面显示一个不存在的事实。
      if (!accepted) {
        baseline = previous;
        writeValues(previous);
      }
    });
  }

  function schedule(): void {
    if (muted || flushTimer !== null) return;
    // 0ms 宏任务：Univer 一个动作可能发多次值变事件（撤销会回灌多块），排到栈退完之后统一算一次。
    flushTimer = setTimeout(flush, 0);
  }

  return {
    project(grid: Grid): void {
      const key = projectionKey(grid);
      if (shown === null || key !== shownKey) {
        rebuild(grid, key);
        return;
      }
      sync(grid);
    },
    onEdit(next: EditHandler): void {
      handler = next;
    },
    onNotice(listener: (message: string) => void): void {
      notice = listener;
    },
    dispose(): void {
      if (flushTimer !== null) clearTimeout(flushTimer);
      flushTimer = null;
      for (const dispose of listeners.splice(0)) dispose();
      univerAPI.getActiveWorkbook()?.dispose();
      shown = null;
      shownKey = '';
    },
  };

  function projectionKey(grid: Grid): string {
    return [
      grid.sheet,
      grid.title,
      grid.freeze.rows,
      grid.freeze.columns,
      grid.rowCount,
      grid.columnCount,
      grid.columnWidths.join(','),
    ].join('|');
  }

  /** 换表 / 换形状：整份重建。重建之后这一份网格就是基线。 */
  function rebuild(grid: Grid, key: string): void {
    univerAPI.getActiveWorkbook()?.dispose();
    const workbook = univerAPI.createWorkbook(toWorkbookData(grid, ++counter));
    workbook.setEditable(true);
    shown = grid;
    shownKey = key;
    baseline = sized(matrixOf(grid), Math.max(grid.rowCount, 1), Math.max(grid.columnCount, 1));
    for (const dispose of listeners.splice(0)) dispose();
    // 值变事件只负责“把这次动作标成有事发生”，真正的 diff 排到栈退完之后算一次。
    const subscription = univerAPI.addEvent(univerAPI.Event.SheetValueChanged, () => schedule());
    listeners.push(() => subscription.dispose());
  }

  /** 同一张表、同一形状：只把与 Univer 现值不同的格子写回去（吸收改动 / 保存后的归一）。 */
  function sync(grid: Grid): void {
    shown = grid;
    const next = sized(matrixOf(grid), Math.max(grid.rowCount, 1), Math.max(grid.columnCount, 1));
    const current = readValues();
    const changed = diffEdits(current, next).length > 0;
    baseline = next;
    if (changed) writeValues(next);
  }
}
