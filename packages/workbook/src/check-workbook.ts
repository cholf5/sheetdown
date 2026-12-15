/**
 * 把一个 workbook 校验成 `sd check --json` 的形状。
 *
 * 读取靠 `openWorkbook`，诊断原语靠 `@sheetdown/check`；这里只负责把两者拼起来，
 * 并在"这个文件已经有 error"时不重复发 `layout/not-canonical`。
 */

import { buildReport, checkCanonical, toCheckIssue } from '@sheetdown/check';
import type { CheckIssue, CheckReport } from '@sheetdown/model';
import { openWorkbook } from './open.js';
import { joinPath, type Storage } from './storage.js';

export async function checkWorkbook(storage: Storage, dir: string): Promise<CheckReport> {
  const opened = await openWorkbook(storage, dir);
  const issues: CheckIssue[] = opened.issues.map(toCheckIssue);

  const errorFiles = new Set(
    opened.issues
      .filter((issue) => issue.level === 'error' && issue.file !== undefined)
      .map((issue) => issue.file as string),
  );
  const unreadableLayout = opened.issues.some((issue) => issue.code === 'workbook/v1-layout');

  if (!unreadableLayout) {
    const consider = async (file: string, read: () => Promise<string | null>): Promise<void> => {
      if (errorFiles.has(file)) return;
      const source = await read();
      if (source === null) return;
      const issue = checkCanonical(file, source);
      if (issue !== null) issues.push(issue);
    };

    await consider('index.sd', async () =>
      opened.project.index.exists ? storage.readText(joinPath(dir, 'index.sd')) : null,
    );

    for (const sheet of opened.sheets) {
      const base = `${sheet.dir}/`;
      await consider(`${base}data.tsv`, () =>
        storage.readText(joinPath(dir, sheet.dir, 'data.tsv')),
      );
      await consider(`${base}style.css`, () =>
        storage.readText(joinPath(dir, sheet.dir, 'style.css')),
      );
      await consider(`${base}meta.toml`, () =>
        storage.readText(joinPath(dir, sheet.dir, 'meta.toml')),
      );
      await consider(`${base}formula.tsv`, () =>
        storage.readText(joinPath(dir, sheet.dir, 'formula.tsv')),
      );
    }
  }

  return buildReport(issues);
}
