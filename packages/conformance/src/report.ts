/**
 * 失败报告：哪个用例、守哪条规范、哪个文件、哪一行、多了 / 少了什么诊断。
 *
 * 不打印通过用例的细节：`npm run conformance` 正常时只留一行汇总。
 */

import type { CaseResult } from './runner.js';

export function formatResults(results: readonly CaseResult[]): string {
  const failed = results.filter((result) => result.problems.length > 0);
  if (failed.length === 0) return '';

  const lines: string[] = [`conformance 失败：${failed.length} / ${results.length} 个用例。`, ''];

  for (const result of failed) {
    lines.push(`✖ ${result.name}（命令 ${result.command}）`);
    lines.push(`  守的规范：${result.why}`);
    for (const problem of result.problems) {
      for (const line of problem.split('\n')) lines.push(`    ${line}`);
    }
    lines.push('');
  }

  lines.push('期望值由规范推导；实现与用例打架时先改实现，不要改期望值来迎合。');
  return `${lines.join('\n')}\n`;
}

export function formatSummary(results: readonly CaseResult[]): string {
  const passed = results.filter((result) => result.problems.length === 0).length;
  return `conformance：${results.length} 个用例，${passed} 通过，${results.length - passed} 失败。`;
}
