/**
 * `meta.toml` 的"键级"比较与合并。
 *
 * `meta.toml` 是**整文件重写**的（设计决定 3）：没有可寻址的字节区间，也没有键行 patch。
 * 但整文件重写不等于"把 baseline 那份盖回去"——磁盘上别人加的未知键必须原样带回，
 * 别人改过的、而我们没动的键也必须留着。所以重写之前先合一次表：
 *
 * - 起点是**磁盘上现在的**那张表（读不出来就退回 baseline）；
 * - 只把我们改过的键盖上去，没动的键一个不碰；
 * - 合出来的表与 baseline 语义相同 → 内容没变，不写文件（`git status` 干净）。
 *
 * 于是"未知键原样写回"与"不丢别人的修改"是同一段代码保证的，不是两处约定。
 */
import type { MetaTable, MetaValue, SheetMeta } from '@sheetdown/model';

function isPlainTable(value: MetaValue): value is MetaTable {
  return (
    typeof value === 'object' && value !== null && !(value instanceof Date) && !Array.isArray(value)
  );
}

/** TOML 值的深比较：表按键比、数组按序比、日期按时间比（`MetaValue` 就这么几种）。 */
export function metaValueEqual(left: MetaValue | undefined, right: MetaValue | undefined): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  if (left instanceof Date || right instanceof Date) {
    return left instanceof Date && right instanceof Date && left.getTime() === right.getTime();
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((item, index) => metaValueEqual(item, right[index]));
  }
  if (isPlainTable(left) && isPlainTable(right)) return metaTableEqual(left, right);
  return false;
}

/** 两张表语义相等（键序不算：TOML 表的顺序不是语义）。 */
export function metaTableEqual(left: MetaTable | null, right: MetaTable | null): boolean {
  if (left === null || right === null) return left === right;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every(
    (key) => Object.hasOwn(right, key) && metaValueEqual(left[key], right[key]),
  );
}

/** 有哪些键变了（新增 / 改值 / 删掉）：`meta.set` 的 dirty 单位就是它。 */
export function dirtyMetaKeys(current: MetaTable | null, base: MetaTable | null): string[] {
  const keys = new Set<string>();
  for (const key of Object.keys(current ?? {})) {
    if (!metaValueEqual(current?.[key], base?.[key]) || !Object.hasOwn(base ?? {}, key)) {
      keys.add(key);
    }
  }
  for (const key of Object.keys(base ?? {})) {
    if (!Object.hasOwn(current ?? {}, key)) keys.add(key);
  }
  return [...keys];
}

/**
 * 合成要写出的那张表：起点是 `diskRaw`，只盖 `dirty` 里的键（目标里没有就删）。
 *
 * `diskRaw` 读不出来（TOML 坏）时退回 baseline：那种情况下本来就没有"别人的表"可保。
 */
export function mergeMetaTable(
  diskRaw: MetaTable | null,
  target: MetaTable | null,
  dirty: readonly string[],
  fallback: MetaTable | null = null,
): MetaTable {
  const merged: Record<string, MetaValue> = { ...(diskRaw ?? fallback ?? {}) };
  const wanted = target ?? {};
  for (const key of dirty) {
    const value = wanted[key];
    if (value === undefined) delete merged[key];
    else merged[key] = value;
  }
  return merged as MetaTable;
}

/** 磁盘上有、baseline 没有的键变化（我们没碰的那些）：保存时要让用户看见。 */
export function absorbedMetaKeys(
  baselineRaw: MetaTable | null,
  diskRaw: MetaTable | null,
  dirty: readonly string[],
): string[] {
  const dirtySet = new Set(dirty);
  const keys = new Set<string>();
  for (const key of Object.keys(diskRaw ?? {})) {
    if (dirtySet.has(key)) continue;
    if (!metaValueEqual(diskRaw?.[key], baselineRaw?.[key])) keys.add(key);
    else if (!Object.hasOwn(baselineRaw ?? {}, key)) keys.add(key);
  }
  for (const key of Object.keys(baselineRaw ?? {})) {
    if (dirtySet.has(key)) continue;
    if (!Object.hasOwn(diskRaw ?? {}, key)) keys.add(key);
  }
  return [...keys];
}

/** 用一张表构造 `SheetMeta` 的规范化视图（写回只需要 `raw`，视图是给 UI 的）。 */
export function metaView(raw: MetaTable): SheetMeta {
  const version = raw.version;
  const name = raw.name;
  const order = raw.order;
  const freezeRows = raw.freeze_rows;
  const freezeCols = raw.freeze_cols;
  const integer = (value: MetaValue | undefined): number | null =>
    typeof value === 'number' && Number.isInteger(value) ? value : null;
  return {
    version: integer(version),
    name: typeof name === 'string' ? name : null,
    order: integer(order),
    freezeRows: integer(freezeRows),
    freezeCols: integer(freezeCols),
    raw,
  };
}
