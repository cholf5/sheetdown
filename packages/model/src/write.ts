/**
 * 从 xlsx 新建 workbook 的入参形状。
 *
 * 只服务一个场景：导入 → 在空目录里落地。不是"编辑后保存"。
 */
import type { SheetData } from './cell.js';
import type { FormulaCell } from './formula.js';
import type { IndexFile } from './index-file.js';
import type { SheetMeta } from './meta.js';

export interface WriteSheetInput {
  /** sheet 目录名，也就是 sheet 名；不做转义、不改名 */
  readonly name: string;
  readonly rows: SheetData;
  /** 给了就写 meta.toml；这一轮不写 style.css / formula.tsv */
  readonly meta?: SheetMeta;
  /** 公式（带 = 的原文 + 坐标）；写了就生成 formula.tsv，空数组不生成 */
  readonly formulas?: readonly FormulaCell[];
}

export interface WriteWorkbookInput {
  readonly sheets: readonly WriteSheetInput[];
  /** 缺省时写 `version = 2` 的新 index.sd */
  readonly index?: IndexFile;
}

export interface WriteWorkbookResult {
  /** 相对 workbook 根写出的路径，`/` 分隔 */
  readonly written: readonly string[];
}
