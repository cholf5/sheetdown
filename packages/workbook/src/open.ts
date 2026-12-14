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
import { collectSheetDirs, compareSheetRefs, DATA_FILE, INDEX_FILE, META_FILE } from './sheets.js';
import { baseName, joinPath, parentPath, type Storage, type StorageEntry } from './storage.js';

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

function v1Layout(projectDir: string, message: string, file?: string): OpenedWorkbook {
  return {
    project: { dir: projectDir, index: emptyIndex(false) },
    sheets: [],
    issues: [
      {
        level: 'error',
        code: 'workbook/v1-layout',
        message,
        ...(file === undefined ? {} : { file }),
      },
    ],
  };
}

export async function openWorkbook(storage: Storage, dir: string): Promise<OpenedWorkbook> {
  const issues: WorkbookIssue[] = [];
  const base = baseName(dir);

  // 父目录用来判定 v1：v1 的 `X.sd` 与 workbook 目录同级，不在目录里面。
  let siblings: readonly StorageEntry[] = [];
  try {
    siblings = await storage.listDir(parentPath(dir));
  } catch {
    // 父目录读不到不影响打开，只是没法做 v1 判定
    siblings = [];
  }

  const selfEntry = siblings.find((entry) => entry.name === base);
  if (selfEntry?.kind === 'file' && base.endsWith('.sd')) {
    return v1Layout(dir, '目标是 .sd 文件：这是 v1 的入口。v0.1 不读 v1，也不做迁移。');
  }

  const legacySibling = `${base}.sd`;
  const hasLegacySibling = siblings.some(
    (entry) => entry.name === legacySibling && entry.kind === 'file',
  );

  const entries = await storage.listDir(dir);
  const files = entries.filter((entry) => entry.kind === 'file').map((entry) => entry.name);
  const hasIndex = files.includes(INDEX_FILE);

  if (!hasIndex && hasLegacySibling) {
    // 报一条就返回：v1 布局上再叠 invalid-index / no-sheets 只会混淆
    return v1Layout(
      dir,
      `目录里没有 index.sd，但同级存在 ${legacySibling}：这是 v1 布局。v0.1 不读 v1，也不做迁移。`,
      legacySibling,
    );
  }

  if (!hasIndex) {
    issues.push({
      level: 'error',
      code: 'workbook/missing-index',
      message: '目录里没有 index.sd，不是 v2 workbook。',
      file: INDEX_FILE,
    });
  } else if (hasLegacySibling) {
    issues.push({
      level: 'warn',
      code: 'workbook/legacy-sd-file',
      message: `同级残留 ${legacySibling}，已不被读取，可以删除。`,
      file: legacySibling,
    });
  }

  const indexSource = hasIndex ? await storage.readText(joinPath(dir, INDEX_FILE)) : null;
  const parsedIndex = loadIndex(indexSource);
  for (const issue of parsedIndex.issues) issues.push(toWorkbookIssue(issue, INDEX_FILE, null));
  const index = parsedIndex.index ?? emptyIndex(hasIndex);

  const sheets: WorkbookSheet[] = [];
  for (const sheetDir of await collectSheetDirs(storage, dir, entries)) {
    const dataSource = await storage.readText(joinPath(dir, sheetDir, DATA_FILE));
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
