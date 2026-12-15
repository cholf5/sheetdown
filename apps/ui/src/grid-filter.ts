/**
 * 筛选：**视图层**按列值隐藏不匹配的行（纯函数，不碰任何文件）。
 *
 * 与隐藏 / 取消隐藏行列是两件事，必须能从代码里一眼分开：
 *
 * - **隐藏行列**是 `style.css` 里的真实规则（`B:B { hidden }`），写一笔 `style.set`，
 *   进 dirty、进撤销栈、保存时写盘（`grid-visibility.ts`）。
 * - **筛选**只在这里算出"哪些行被当前条件排除"，放进 `Grid.filterHiddenRows`，
 *   再交给适配器当可见性用。它**永不**产生事务、不进 dirty、不进撤销栈，`Ctrl+S`
 *   不会因为筛选写出任何字节；清除筛选也只是让这份标记回到"全 false"。
 *
 * 因此"清除筛选只恢复被筛掉的行、手动隐藏的行原样隐藏"不是靠额外判断，而是结构上的：
 * 手动隐藏留在 `Grid.hiddenRows`，筛选只写 `Grid.filterHiddenRows`，两者只有出到引擎可见性时
 * 才在 `isRowHidden` 里取并集。清除筛选只清掉后者。
 *
 * 另一条硬约定：**第 0 行是表头，永远可见、不参与匹配**。`data.tsv` 的第一行就是表头
 * （schema 的列名、`checkHeaderConsistency`、导入导出都按它算），把它筛掉用户就没法对着列名看数据。
 * 筛选只作用于数据行（第 1 行起），状态条上的 M / K 也只数数据行。
 */
import { isNumberLiteral } from '@sheetdown/model';
import type { Grid } from './grid-projection';

/** 一列的筛选条件：`values` 是**允许保留**的显示文本（不在里面的行被隐藏）。 */
export interface ColumnFilter {
  readonly column: number;
  readonly values: readonly string[];
}

/**
 * 表头（第 0 行）在这一列的列名。
 *
 * 缺格 / 空白都算空——与 `@sheetdown/check` 的 `header/empty-column` 同一口径
 * （`cellValue(cell).trim()`；表头尾随空列在 `data.tsv` 里本来就不表达）。
 */
export function columnHeader(grid: Grid, column: number): string {
  return grid.rows[0]?.[column]?.[1]?.trim() ?? '';
}

/** 这一列能不能作为筛选依据：表头为空或不存在都不行（对齐 `header/empty-column`）。 */
export function filterableColumn(grid: Grid, column: number): boolean {
  return columnHeader(grid, column) !== '';
}

/** 去重值的顺序：空字符串最后；两边都是数字字面量时按数值（`10` 在 `2` 后面）；其余按码点。 */
export function compareFilterValues(a: string, b: string): number {
  if (a === b) return 0;
  if (a === '') return 1;
  if (b === '') return -1;
  if (isNumberLiteral(a) && isNumberLiteral(b)) {
    const diff = Number(a) - Number(b);
    if (diff !== 0) return diff;
  }
  return a < b ? -1 : 1;
}

/** 排序（不改变输入）。 */
export function sortFilterValues(values: readonly string[]): string[] {
  return [...values].sort(compareFilterValues);
}

/**
 * 一列**数据行**（第 1 行起，不含表头）的去重显示值（含空单元格的 `''`）。
 *
 * 只读网格投影的**显示文本**：筛选是视图行为，`001` 与文本 `123` 在这里就按看到的字面量算，
 * 不另做一次类型判断。表头不参与匹配，所以也不出现在值清单里。
 */
export function columnValues(grid: Grid, column: number): string[] {
  const seen = new Set<string>();
  for (let row = 1; row < grid.rowCount; row += 1) {
    seen.add(grid.rows[row]?.[column]?.[1] ?? '');
  }
  return sortFilterValues([...seen]);
}

/**
 * 把条件规整：丢掉不存在的列 / 表头为空的列、排序去重、去掉"等价于全选"的条件。
 *
 * 表头为空或不存在（`header/empty-column` / 表比表头宽的那几列）**不能作为筛选依据**：
 * 不静默按空值匹配，而是把这条条件剔掉；状态条会把被忽略的列数说出来。
 */
export function normalizeFilters(grid: Grid, filters: readonly ColumnFilter[]): ColumnFilter[] {
  const out: ColumnFilter[] = [];
  for (const filter of filters) {
    if (
      !Number.isInteger(filter.column) ||
      filter.column < 0 ||
      filter.column >= grid.columnCount ||
      !filterableColumn(grid, filter.column)
    ) {
      continue;
    }
    const values = sortFilterValues([...new Set(filter.values)]);
    const all = columnValues(grid, filter.column);
    if (values.length === all.length && all.every((value) => values.includes(value))) continue;
    out.push({ column: filter.column, values });
  }
  return out.sort((a, b) => a.column - b.column);
}

/**
 * 当前条件排除了哪些数据行（`true` = 被筛掉）。多列之间是 **AND**：任一列不匹配就隐藏。
 *
 * **第 0 行（表头）永远是 `false`**：表头不参与匹配，也不会被筛掉。
 * 指向表头为空 / 不存在的列的条件一律跳过（与 `normalizeFilters` 同口径，不静默匹配）。
 * 空条件 → 全 false。长度恒等于 `grid.rowCount`，与 `hiddenRows`（手动隐藏）同形但互不影响。
 */
export function filterHiddenRows(grid: Grid, filters: readonly ColumnFilter[]): boolean[] {
  const hidden = Array.from({ length: grid.rowCount }, () => false);
  const allowed = filters
    .filter((filter) => filterableColumn(grid, filter.column))
    .map((filter) => ({
      column: filter.column,
      values: new Set(filter.values),
    }));
  if (allowed.length === 0) return hidden;
  for (let row = 1; row < grid.rowCount; row += 1) {
    for (const filter of allowed) {
      const value = grid.rows[row]?.[filter.column]?.[1] ?? '';
      if (!filter.values.has(value)) {
        hidden[row] = true;
        break;
      }
    }
  }
  return hidden;
}

/**
 * 这一行在界面上是不是不可见：手动隐藏（`style.css`）**或**被筛选排除。
 *
 * 这是两份标记唯一的汇合点——引擎只认"可见 / 不可见"，不知道它们来自哪里；
 * 清除筛选时只重算后一份，所以手动隐藏的行会原样留着。
 */
export function isRowHidden(grid: Grid, row: number): boolean {
  return grid.hiddenRows[row] === true || grid.filterHiddenRows[row] === true;
}

/** 第一个可见行（同时考虑手动隐藏与筛选）；全部不可见时返回 `null`。 */
export function firstVisibleRow(grid: Grid): number | null {
  for (let row = 0; row < grid.rowCount; row += 1) {
    if (!isRowHidden(grid, row)) return row;
  }
  return null;
}

/**
 * 选区落点：第一个可见的**数据行**。
 *
 * 表头（第 0 行）永远可见，但不该成为"被筛掉之后"的落点；数据行全被藏住时才回到表头。
 */
export function firstVisibleDataRow(grid: Grid): number | null {
  for (let row = 1; row < grid.rowCount; row += 1) {
    if (!isRowHidden(grid, row)) return row;
  }
  if (grid.rowCount > 0 && !isRowHidden(grid, 0)) return 0;
  return null;
}

/** 筛选状态条上的数字：列数 / 没被筛掉的数据行数 / 数据行总数（表头不计）。 */
export interface FilterSummary {
  readonly columns: number;
  readonly visible: number;
  readonly total: number;
}

export function filterSummary(
  grid: Grid,
  filters: readonly ColumnFilter[],
  hidden: readonly boolean[],
): FilterSummary {
  let visible = 0;
  for (let row = 1; row < grid.rowCount; row += 1) {
    if (hidden[row] !== true) visible += 1;
  }
  return { columns: filters.length, visible, total: Math.max(grid.rowCount - 1, 0) };
}

/** 把筛选排除了的行挂到网格上（其余字段原样不动）。 */
export function withFilterHidden(grid: Grid, hidden: readonly boolean[]): Grid {
  return { ...grid, filterHiddenRows: hidden };
}

/**
 * 列插入 / 删除之后挪动筛选条件的列号。
 *
 * 条件按 0 起算的列号记（与选区、样式选择器同一套坐标）；不挪，插一列之后"按 B 列筛"
 * 就会悄悄变成"按 C 列筛"。插在最前面的那种情况同样成立。
 */
export function remapColumnFilters(
  filters: readonly ColumnFilter[],
  kind: 'insert' | 'delete',
  at: number,
  count: number,
): ColumnFilter[] {
  const out: ColumnFilter[] = [];
  for (const filter of filters) {
    if (kind === 'insert') {
      out.push({
        column: filter.column >= at ? filter.column + count : filter.column,
        values: filter.values,
      });
      continue;
    }
    // 删除的是筛选列本身：这条条件没有意义了（保留下来会指向相邻的另一列）。
    if (filter.column >= at && filter.column < at + count) continue;
    out.push({
      column: filter.column >= at + count ? filter.column - count : filter.column,
      values: filter.values,
    });
  }
  return out.sort((a, b) => a.column - b.column);
}
