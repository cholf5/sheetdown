/**
 * 打开一个 workbook：只读，不写盘，不进入 Document 引擎。
 *
 * 一个 sheet 出错不中断整轮读取：坏的那个进 issues，其他 sheet 照常读出来。
 */

import { loadIndex, loadMeta, parseTsv } from '@sheetdown/codec';
import type {
  DataIssue,
  IndexFile,
  OpenedWorkbook,
  SheetMeta,
  WorkbookIssue,
  WorkbookSheet,
} from '@sheetdown/model';
import { compareSheetRefs, DATA_FILE, INDEX_FILE, isCandidateDir, META_FILE } from './sheets.js';
import { joinPath, type Storage } from './storage.js';

function toWorkbookIssue(issue: DataIssue, file: string, sheet: string | null): WorkbookIssue {
  return {
    level: issue.level,
    code: issue.code,
    message: issue.message,
    file,
    ...(sheet === null ? {} : { sheet }),
    ...(issue.row === undefined ? {} : { row: issue.row }),
    ...(issue.column === undefined ? {} : { column: issue.column }),
  };
}

function emptyIndex(exists: boolean): IndexFile {
  return { version: null, raw: {}, exists };
}

export async function openWorkbook(storage: Storage, dir: string): Promise<OpenedWorkbook> {
  const issues: WorkbookIssue[] = [];

  const entries = await storage.listDir(dir);
  const files = entries.filter((entry) => entry.kind === 'file').map((entry) => entry.name);
  const dirs = entries.filter((entry) => entry.kind === 'directory').map((entry) => entry.name);

  // index.sd：存在性、旧版标记、内容
  const hasIndex = files.includes(INDEX_FILE);
  const legacyMarks = files.filter((name) => name.endsWith('.sd') && name !== INDEX_FILE).sort();
  if (legacyMarks.length > 0) {
    issues.push({
      level: 'error',
      code: 'workbook/legacy-sd-file',
      message: `发现旧版工作簿标记 ${legacyMarks.join(', ')}；v2 只认 index.sd，v0.1 不做迁移。`,
    });
  } else if (!hasIndex) {
    issues.push({
      level: 'error',
      code: 'workbook/missing-index',
      message: '目录里没有 index.sd，不是 v2 workbook。',
      file: INDEX_FILE,
    });
  }

  const indexSource = hasIndex ? await storage.readText(joinPath(dir, INDEX_FILE)) : null;
  const parsedIndex = loadIndex(indexSource);
  for (const issue of parsedIndex.issues) issues.push(toWorkbookIssue(issue, INDEX_FILE, null));
  const index = parsedIndex.index ?? emptyIndex(hasIndex);

  // sheets
  const sheets: WorkbookSheet[] = [];
  for (const sheetDir of dirs.filter(isCandidateDir)) {
    const dataSource = await storage.readText(joinPath(dir, sheetDir, DATA_FILE));
    // 没有 data.tsv 的目录不是 sheet（这是结构判定，不报错）
    if (dataSource === null) continue;

    const parsedData = parseTsv(dataSource);
    for (const issue of parsedData.issues) {
      issues.push(toWorkbookIssue(issue, `${sheetDir}/${DATA_FILE}`, sheetDir));
    }

    const metaSource = await storage.readText(joinPath(dir, sheetDir, META_FILE));
    let meta: SheetMeta | null = null;
    if (metaSource !== null) {
      const parsedMeta = loadMeta(metaSource);
      for (const issue of parsedMeta.issues) {
        issues.push(toWorkbookIssue(issue, `${sheetDir}/${META_FILE}`, sheetDir));
      }
      meta = parsedMeta.meta;
    }

    sheets.push({
      dir: sheetDir,
      name: meta?.name ?? sheetDir,
      order: meta?.order ?? null,
      freezeRows: meta?.freezeRows ?? null,
      freezeCols: meta?.freezeCols ?? null,
      data: parsedData.data,
      meta,
    });
  }

  sheets.sort(compareSheetRefs);

  if (sheets.length === 0) {
    issues.push({
      level: 'warn',
      code: 'workbook/no-sheets',
      message: 'workbook 里没有任何 sheet（直接子目录里都没有 data.tsv）。',
    });
  }

  return { project: { dir, index }, sheets, issues };
}
