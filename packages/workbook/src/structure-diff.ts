/**
 * 结构差分（纯函数）：快照 vs baseline 的目录名差分。
 *
 * 这是"改名"这件事唯一推导处：没有旁路映射表，没有操作历史。`Document` 的 dirty 推导、
 * `buildSavePlan` 与保存前审阅（`review.ts`）读的是同一份函数——审阅面板上的
 * "将新建 / 改名 / 移到 `.trash/`"才与保存实际要做的结构步骤对得上。
 */
import type { SheetSnapshot } from '@sheetdown/model';
import { compareCodeUnits } from './sheets.js';

export interface StructureDiff {
  /** 磁盘上有、快照里没有，且不是某次改名的来源 → 移进 `.trash/` */
  readonly removed: readonly string[];
  /** 快照里有、磁盘上没有 → 新建目录 */
  readonly created: readonly string[];
  /** 快照名 → 磁盘名（真的改名：还占着旧目录、名字不同） */
  readonly renamed: ReadonlyMap<string, string>;
}

export function structureDiff(
  sheets: ReadonlyMap<string, SheetSnapshot>,
  diskNames: ReadonlySet<string>,
): StructureDiff {
  const renamed = new Map<string, string>();
  for (const sheet of sheets.values()) {
    const from = sheet.diskDir;
    // `assertStructure` 已经保证 `from` 一定在 baseline 里、而且与 `dir` 不同；
    // 这里再按名字比一次，是为了让"差分"这个函数自己站得住、不依赖外面的断言。
    if (from === null || from === sheet.dir || !diskNames.has(from)) continue;
    renamed.set(sheet.dir, from);
  }
  const movedFrom = new Set(renamed.values());
  const removed = [...diskNames]
    .filter((name) => !sheets.has(name) && !movedFrom.has(name))
    .sort(compareCodeUnits);
  const created = [...sheets.keys()]
    .filter((name) => !diskNames.has(name) && !renamed.has(name))
    .sort(compareCodeUnits);
  return { removed, created, renamed };
}
