import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { formatResults, formatSummary, runAll } from '../src/index.js';

/** `cases/` 是唯一数据源；这里只负责跑，不负责更新期望值。 */
const CASES = fileURLToPath(new URL('../cases', import.meta.url));

describe('conformance 黄金用例', () => {
  it('全部通过', async () => {
    const results = await runAll(CASES);
    const report = formatResults(results);
    // 正常时只打一行汇总；失败时 expect 会把整份报告原样抛出来。
    console.log(formatSummary(results));
    expect(report).toBe('');
  }, 180_000);
});
