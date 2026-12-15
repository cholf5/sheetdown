/**
 * 公式引用校验：跨表 / 自引用 / 循环引用 / 认不出的写法。
 *
 * 纯函数：只吃 sheet 目录名与已解析的公式（不读文件、不认识 workbook 结构）。
 * 引用扫描唯一来源是 `@sheetdown/codec` 的 `scanFormulaReferences`——这里不另写解析器。
 *
 * 纪律是"宁缺勿滥"：
 * - 只报确定的错：引用不存在的表、直接引用自己所在格、公式格之间的循环引用；
 * - **不报**"引用了空格子 / 非公式格"——数据表里指向空白列或待填单元格是常态；
 * - 扫描器报出认不出的写法（命名区域、外部工作簿、INDIRECT、坏引用……）时，整条公式
 *   只发 `formula/ref-unparsed` 并点名没验的片段，不用半懂不懂的扫描结果去猜别的错。
 *
 * 级别一律 `warn`：`formula.tsv` 的文本仍然合法，保存 / 格式化不该被引用问题阻断
 * （表改名后旧引用本来就会暂时悬空，改名护栏也故意只给 warning）。
 */
import { type FormulaReference, scanFormulaReferences } from '@sheetdown/codec';
import { colName, type FormulaCell } from '@sheetdown/model';

export type FormulaReferenceIssueCode =
  'formula/ref-sheet-missing' | 'formula/ref-self' | 'formula/ref-cycle' | 'formula/ref-unparsed';

/** 校验输入的最小 sheet 形状（`WorkbookSheet` 满足它）。 */
export interface FormulaReferenceSheet {
  readonly dir: string;
  readonly formulas: readonly FormulaCell[];
}

export interface FormulaReferenceIssue {
  readonly level: 'warn';
  readonly code: FormulaReferenceIssueCode;
  /** 公式所在的 sheet 目录名（诊断的 file 是它的 `formula.tsv`） */
  readonly sourceSheet: string;
  /** 跳转目标格所在的表目录名；引用不存在的表时就是那个被引用的名字 */
  readonly targetSheet: string;
  /** 1 起算 */
  readonly targetRow: number;
  readonly targetCol: number;
  readonly message: string;
}

interface Node {
  readonly id: number;
  readonly sheetIndex: number;
  readonly sheet: string;
  readonly row: number;
  readonly col: number;
}

function a1(row: number, col: number): string {
  return `${colName(col)}${row}`;
}

function cellLabel(sheet: string, row: number, col: number): string {
  return `${sheet}!${a1(row, col)}`;
}

/** 引用区间是否覆盖 `(row, col)`；整行 / 整列引用只约束有值的那一轴。 */
function covers(reference: FormulaReference, row: number, col: number): boolean {
  const rowOk =
    reference.rowFrom === null || (row >= reference.rowFrom && row <= (reference.rowTo as number));
  const colOk =
    reference.colFrom === null || (col >= reference.colFrom && col <= (reference.colTo as number));
  return rowOk && colOk;
}

/** 引用的左上角（整行 / 整列缺的那一轴按 1 起算）。 */
function topLeft(reference: FormulaReference): { readonly row: number; readonly col: number } {
  return { row: reference.rowFrom ?? 1, col: reference.colFrom ?? 1 };
}

/** 扫描问题里"没验的那段"：从出错位置起截一小段给人看。 */
function snippetAt(source: string, index: number): string {
  const rest = source.slice(index);
  if (rest === '') return '（空）';
  let end = 0;
  while (end < rest.length && end < 24 && !/\s/u.test(rest[end] as string)) end += 1;
  const piece = rest.slice(0, Math.max(1, end));
  return rest.length > piece.length ? `${piece}…` : piece;
}

export function checkFormulaReferences(
  sheets: readonly FormulaReferenceSheet[],
): FormulaReferenceIssue[] {
  const issues: FormulaReferenceIssue[] = [];

  const lowerToDir = new Map<string, string>();
  const exactToDir = new Map<string, string>();
  const sheetIndexOf = new Map<string, number>();
  for (let index = 0; index < sheets.length; index += 1) {
    const sheet = sheets[index] as FormulaReferenceSheet;
    exactToDir.set(sheet.dir, sheet.dir);
    sheetIndexOf.set(sheet.dir, index);
    const lower = sheet.dir.toLowerCase();
    if (!lowerToDir.has(lower)) lowerToDir.set(lower, sheet.dir);
  }

  const resolveSheet = (name: string): string | null => {
    // 精确匹配优先；否则大小写不敏感（扫描器已把引号与 '' 还原成裸表名）。
    return exactToDir.get(name) ?? lowerToDir.get(name.toLowerCase()) ?? null;
  };

  // 节点 = 有公式的格子，按「sheet 顺序 → 行 → 列」编号，保证环的报告顺序稳定。
  const nodes: Node[] = [];
  const nodeByCell = new Map<string, number>();
  const cellsPerSheet: Map<string, FormulaCell[]>[] = [];
  for (let sheetIndex = 0; sheetIndex < sheets.length; sheetIndex += 1) {
    const sheet = sheets[sheetIndex] as FormulaReferenceSheet;
    const byCell = new Map<string, FormulaCell[]>();
    for (const formula of sheet.formulas) {
      const key = `${formula.coordinate.row}:${formula.coordinate.col}`;
      const existing = byCell.get(key);
      if (existing === undefined) byCell.set(key, [formula]);
      else existing.push(formula);
    }
    const ordered = [...byCell.entries()].sort((left, right) => {
      const [leftRow = 0, leftCol = 0] = left[0].split(':').map(Number);
      const [rightRow = 0, rightCol = 0] = right[0].split(':').map(Number);
      return leftRow - rightRow || leftCol - rightCol;
    });
    for (const [key] of ordered) {
      const [rowText = '0', colText = '0'] = key.split(':');
      const row = Number(rowText);
      const col = Number(colText);
      const id = nodes.length;
      nodes.push({ id, sheetIndex, sheet: sheet.dir, row, col });
      nodeByCell.set(`${sheetIndex}:${key}`, id);
    }
    cellsPerSheet.push(byCell);
  }

  const adjacency: Set<number>[] = nodes.map(() => new Set<number>());
  const reportedSelf = new Set<string>();

  for (let sheetIndex = 0; sheetIndex < sheets.length; sheetIndex += 1) {
    const sheet = sheets[sheetIndex] as FormulaReferenceSheet;
    for (const formula of sheet.formulas) {
      const { row, col } = formula.coordinate;
      const sourceLabel = cellLabel(sheet.dir, row, col);
      const scanned = scanFormulaReferences(formula.source);

      if (scanned.problems.length > 0) {
        // 扫描器自己都说不认识：只报"这段没验"，不拿它剩下的解析结果去猜别的错。
        const parts = scanned.problems.map((problem) => {
          return `第 ${problem.index + 1} 个字符起「${snippetAt(formula.source, problem.index)}」：${problem.message}`;
        });
        issues.push({
          level: 'warn',
          code: 'formula/ref-unparsed',
          sourceSheet: sheet.dir,
          targetSheet: sheet.dir,
          targetRow: row,
          targetCol: col,
          message: `公式 ${sourceLabel}（${formula.source}）有未校验的写法：${parts.join('；')}`,
        });
        continue;
      }

      const selfKey = `${sheetIndex}:${row}:${col}`;
      const sourceNodeId = nodeByCell.get(selfKey);
      for (const reference of scanned.references) {
        const targetSheet = reference.sheet === null ? sheet.dir : resolveSheet(reference.sheet);
        if (targetSheet === null) {
          const corner = topLeft(reference);
          const written = reference.sheet as string;
          issues.push({
            level: 'warn',
            code: 'formula/ref-sheet-missing',
            sourceSheet: sheet.dir,
            targetSheet: written,
            targetRow: corner.row,
            targetCol: corner.col,
            message: `公式 ${sourceLabel}（${formula.source}）引用了不存在的表「${written}」（${reference.text}）。`,
          });
          continue;
        }

        if (targetSheet === sheet.dir && covers(reference, row, col)) {
          if (!reportedSelf.has(selfKey)) {
            reportedSelf.add(selfKey);
            issues.push({
              level: 'warn',
              code: 'formula/ref-self',
              sourceSheet: sheet.dir,
              targetSheet: sheet.dir,
              targetRow: row,
              targetCol: col,
              message: `公式 ${sourceLabel} 直接引用了自己所在的格（${formula.source}；引用 ${reference.text}）。`,
            });
          }
          // 自引用也要继续给区间里的其它公式格建边（只是不建自环）。
        }

        if (sourceNodeId === undefined) continue;
        const targetIndex = sheetIndexOf.get(targetSheet);
        if (targetIndex === undefined) continue;
        const targetCells = cellsPerSheet[targetIndex];
        if (targetCells === undefined) continue;
        for (const [key] of targetCells) {
          const [targetRowText = '0', targetColText = '0'] = key.split(':');
          const targetRow = Number(targetRowText);
          const targetCol = Number(targetColText);
          if (!covers(reference, targetRow, targetCol)) continue;
          const targetNodeId = nodeByCell.get(`${targetIndex}:${key}`);
          if (targetNodeId === undefined || targetNodeId === sourceNodeId) continue;
          adjacency[sourceNodeId]?.add(targetNodeId);
        }
      }
    }
  }

  const sortedAdjacency = adjacency.map((targets) => [...targets].sort((a, b) => a - b));
  const cycles: number[][] = [];
  const MAX_CYCLES = 500;
  const MAX_STEPS = 200_000;
  let steps = 0;
  const path: number[] = [];
  const onPath = new Set<number>();

  const dfs = (start: number, current: number): void => {
    if (cycles.length >= MAX_CYCLES || steps >= MAX_STEPS) return;
    steps += 1;
    for (const next of sortedAdjacency[current] ?? []) {
      if (next === start) {
        cycles.push([...path]);
        if (cycles.length >= MAX_CYCLES) return;
        continue;
      }
      if (next < start || onPath.has(next)) continue;
      onPath.add(next);
      path.push(next);
      dfs(start, next);
      path.pop();
      onPath.delete(next);
    }
  };

  for (let start = 0; start < nodes.length; start += 1) {
    if (cycles.length >= MAX_CYCLES || steps >= MAX_STEPS) break;
    path.length = 0;
    onPath.clear();
    path.push(start);
    onPath.add(start);
    dfs(start, start);
  }

  for (const cycle of cycles) {
    const cycleNodes = cycle.map((id) => nodes[id] as Node);
    const anchor = cycleNodes[0] as Node;
    // 锚点公式引用的是环上的下一格（`cycleNodes[1]`）；跳转就落在那一格。
    const target = cycleNodes[1] as Node;
    const labels = cycleNodes.map((node) => cellLabel(node.sheet, node.row, node.col));
    const chain = [...labels, labels[0] as string].join(' → ');
    issues.push({
      level: 'warn',
      code: 'formula/ref-cycle',
      sourceSheet: anchor.sheet,
      targetSheet: target.sheet,
      targetRow: target.row,
      targetCol: target.col,
      message: `循环引用（${cycleNodes.length} 个格）：${chain}。`,
    });
  }

  return issues;
}
