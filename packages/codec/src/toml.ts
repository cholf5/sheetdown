/**
 * TOML 写出的公共部分：值能否写成 TOML（同时也是防环检查）。
 *
 * 写不出来属于调用方构造错了值，是开发错误，抛 `TypeError`，不产生诊断码。
 */
export function assertSerializable(value: unknown, seen: Set<unknown>, path: string): void {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new TypeError(`${path} 是无效日期。`);
    return;
  }
  if (typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError(`${path} 不是有限数值。`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      assertSerializable(item, seen, `${path}[${index}]`);
    });
    return;
  }
  if (typeof value === 'object' && value !== null) {
    if (seen.has(value)) throw new TypeError(`${path} 出现循环引用。`);
    seen.add(value);
    for (const [key, item] of Object.entries(value)) {
      assertSerializable(item, seen, `${path}.${key}`);
    }
    seen.delete(value);
    return;
  }
  throw new TypeError(`${path} 不是 TOML 值（${typeof value}）。`);
}

/** TOML 解析失败的诊断位置（smol-toml 的错误对象自带 line/column）。 */
export function errorLocation(error: unknown): { row?: number; column?: number } {
  const location = error as { line?: unknown; column?: unknown } | null;
  const row = typeof location?.line === 'number' ? location.line : undefined;
  const column = typeof location?.column === 'number' ? location.column : undefined;
  if (row !== undefined && column !== undefined) return { row, column };
  if (row !== undefined) return { row };
  return {};
}
