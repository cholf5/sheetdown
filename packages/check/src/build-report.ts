/**
 * 把诊断列表组装成 `sd check --json` 的报告形状，并统计。
 *
 * 键序由对象字面量决定：`version` / `issues` / `summary`，`summary` 里 `errors` / `warnings`。
 */
import type { CheckIssue, CheckReport } from '@sheetdown/model';
import { CHECK_JSON_VERSION } from '@sheetdown/model';

export function buildReport(issues: readonly CheckIssue[]): CheckReport {
  const errors = issues.filter((issue) => issue.level === 'error').length;
  return {
    version: CHECK_JSON_VERSION,
    issues,
    summary: { errors, warnings: issues.length - errors },
  };
}
