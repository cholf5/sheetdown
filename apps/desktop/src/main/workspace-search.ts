/**
 * 跨 workbook 内容搜索（`Ctrl/Cmd+Shift+F`）：**主进程读盘，渲染层只收结果**。
 *
 * 五条纪律：
 *
 * 1. **只读**：只 `readdir` / `stat` / `readFile` 工作区里的 `data.tsv` 与 `formula.tsv`，
 *    不写任何文件、不碰 git、不改格式。解析走 `@sheetdown/codec` 的纯函数（不自己拆 TSV）。
 * 2. **搜的是磁盘**：只读文件，不读已打开标签的内存快照；未保存的改动可能搜不到，界面明写。
 * 3. **不阻塞渲染层**：整份搜索在主进程异步跑，逐 workbook / 逐 sheet 让出事件循环；
 *    命中按批推给发起窗口，先出结果、最后再给总数。
 * 4. **新查询取消旧查询**：每次搜索一个 `requestId`；新的一来就把旧的标脏。被取消的搜索
 *    返回 `canceled` 且**不带部分结果**，迟到推送也按 `requestId` 被渲染层丢掉。
 * 5. **有上限、有明示**：命中 500 条截断、单文件 16MB 跳过、workbook 枚举 5000 个截断；
 *    跳过的文件逐个点名，不静默。
 *
 * 缓存：按 `mtimeMs + size` 认文件，命中就复用上次解析出来的可搜索文本。它会被"保时间戳同步"
 * 骗——同步工具只改内容、保留时间戳且大小不变时，这里会继续用旧内容，直到下一次真正的改动。
 * 这是缓存换速度的代价，文档里写明；界面上"搜的是磁盘内容"的提示也顺带提醒了这一点。
 */
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { parseFormulaTsv, parseTsv } from '@sheetdown/codec';
import { cellValue, colName } from '@sheetdown/model';
import { t } from '../shared/i18n/index.js';
import type {
  WorkspaceSearchHit,
  WorkspaceSearchKind,
  WorkspaceSearchProgress,
  WorkspaceSearchRequest,
  WorkspaceSearchResult,
  WorkspaceSearchSkippedFile,
} from '../shared/ipc.js';
import {
  findTextMatch,
  snippetAround,
  WORKSPACE_SEARCH_FILE_SIZE_LIMIT,
  WORKSPACE_SEARCH_LIMIT,
} from '../shared/workspace-search.js';
import { buildWorkspaceIndex, WORKSPACE_INDEX_LIMIT } from './workspace-index.js';

/** 缓存里最多留这么多字符的可搜索文本（不是字节；中文按字符算更宽松）。 */
export const WORKSPACE_SEARCH_CACHE_CHARS = 32 * 1024 * 1024;

interface CachedData {
  readonly signature: string;
  readonly kind: 'data';
  readonly rows: readonly (readonly string[])[];
  readonly textLength: number;
}

interface CachedFormula {
  readonly signature: string;
  readonly kind: 'formula';
  readonly formulas: readonly {
    readonly row: number;
    readonly column: number;
    readonly source: string;
  }[];
  readonly textLength: number;
}

type CachedSearchFile = CachedData | CachedFormula;

interface SheetFiles {
  readonly dir: string;
  readonly dataFile: string;
  readonly formulaFile: string;
}

interface SearchToken {
  readonly requestId: string;
  aborted: boolean;
}

interface FileOutcome<T> {
  readonly status: 'ok' | 'missing' | 'skipped';
  readonly value?: T;
  readonly skipped?: {
    readonly size: number;
    readonly reason: 'too-large' | 'unreadable';
  };
}

export interface WorkspaceSearchServiceOptions {
  readonly limit?: number;
  readonly fileSizeLimit?: number;
  readonly indexLimit?: number;
  readonly dirLimit?: number;
  readonly cacheChars?: number;
}

export interface WorkspaceSearchService {
  /**
   * 搜一个工作区。`root === null` 时返回 `no-workspace`。
   * `onProgress` 只在命中时按批调用；被取消之后不再调用。
   */
  search(
    root: string | null,
    request: WorkspaceSearchRequest,
    onProgress?: (progress: WorkspaceSearchProgress) => void,
  ): Promise<WorkspaceSearchResult>;
  /** 取消对得上 `requestId` 的那次搜索；不传则取消当前搜索。 */
  cancel(requestId?: string): void;
  close(): void;
}

function signatureOf(info: { mtimeMs: number; size: number }): string {
  return `${info.mtimeMs}:${info.size}`;
}

function textLengthOf(rows: readonly (readonly string[])[]): number {
  let total = 0;
  for (const row of rows) for (const value of row) total += value.length;
  return total;
}

interface HitInput {
  readonly workbookPath: string;
  readonly workbookRelative: string;
  readonly sheet: string;
  readonly row: number;
  readonly column: number;
  readonly kind: WorkspaceSearchKind;
  readonly text: string;
  readonly query: string;
  readonly caseSensitive: boolean;
  readonly wholeCell: boolean;
}

/** 命中在原文里的位置；片段由纯函数算好，主进程只把结果拼成可推送的值。 */
function hitOf(options: HitInput): WorkspaceSearchHit | null {
  const match = findTextMatch(options.text, options.query, {
    caseSensitive: options.caseSensitive,
    wholeCell: options.wholeCell,
  });
  if (match === null) return null;
  const snippet = snippetAround(options.text, match);
  return {
    workbookPath: options.workbookPath,
    workbookRelative: options.workbookRelative,
    sheet: options.sheet,
    row: options.row,
    column: options.column,
    coordinate: `${colName(options.column + 1)}${options.row + 1}`,
    kind: options.kind,
    snippet: snippet.text,
    snippetMatchStart: snippet.matchStart,
    snippetMatchLength: snippet.matchLength,
  };
}

async function listSheetFiles(bookDir: string): Promise<SheetFiles[]> {
  let entries: readonly { readonly name: string; isDirectory(): boolean }[];
  try {
    entries = await readdir(bookDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const sheets: SheetFiles[] = [];
  const names: string[] = [];
  for (const entry of entries) {
    // sheet 是 workbook 的直接子目录；点开头目录是 `.trash` 之类，不算 sheet。
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    names.push(entry.name);
  }
  names.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  for (const name of names) {
    const dataFile = path.join(bookDir, name, 'data.tsv');
    try {
      if (!(await stat(dataFile)).isFile()) continue;
    } catch {
      continue;
    }
    sheets.push({
      dir: name,
      dataFile,
      formulaFile: path.join(bookDir, name, 'formula.tsv'),
    });
  }
  return sheets;
}

export function createWorkspaceSearchService(
  options: WorkspaceSearchServiceOptions = {},
): WorkspaceSearchService {
  const limit = options.limit ?? WORKSPACE_SEARCH_LIMIT;
  const fileSizeLimit = options.fileSizeLimit ?? WORKSPACE_SEARCH_FILE_SIZE_LIMIT;
  const indexLimit = options.indexLimit ?? WORKSPACE_INDEX_LIMIT;
  const dirLimit = options.dirLimit ?? 20_000;
  const cacheCharsLimit = options.cacheChars ?? WORKSPACE_SEARCH_CACHE_CHARS;

  const cache = new Map<string, CachedSearchFile>();
  let cacheChars = 0;
  let active: SearchToken | null = null;

  const cacheGet = (file: string): CachedSearchFile | null => {
    const found = cache.get(file);
    if (found === undefined) return null;
    // LRU：命中就挪到队尾。
    cache.delete(file);
    cache.set(file, found);
    return found;
  };

  const cacheSet = (file: string, entry: CachedSearchFile): void => {
    const previous = cache.get(file);
    if (previous !== undefined) {
      cache.delete(file);
      cacheChars -= previous.textLength;
    }
    cache.set(file, entry);
    cacheChars += entry.textLength;
    while (cacheChars > cacheCharsLimit && cache.size > 1) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      const removed = cache.get(oldest);
      cache.delete(oldest);
      if (removed !== undefined) cacheChars -= removed.textLength;
    }
  };

  async function readData(file: string): Promise<FileOutcome<readonly (readonly string[])[]>> {
    let info: Awaited<ReturnType<typeof stat>>;
    try {
      info = await stat(file);
    } catch {
      return { status: 'missing' };
    }
    if (!info.isFile()) return { status: 'missing' };
    if (info.size > fileSizeLimit) {
      return { status: 'skipped', skipped: { size: info.size, reason: 'too-large' } };
    }
    const signature = signatureOf(info);
    const cached = cacheGet(file);
    if (cached !== null && cached.kind === 'data' && cached.signature === signature) {
      return { status: 'ok', value: cached.rows };
    }
    let source: string;
    try {
      source = await readFile(file, 'utf8');
    } catch {
      return { status: 'skipped', skipped: { size: info.size, reason: 'unreadable' } };
    }
    const rows = parseTsv(source).data.map((row) => row.map(cellValue));
    cacheSet(file, {
      signature,
      kind: 'data',
      rows,
      textLength: textLengthOf(rows),
    });
    return { status: 'ok', value: rows };
  }

  async function readFormulas(
    file: string,
  ): Promise<FileOutcome<readonly { row: number; column: number; source: string }[]>> {
    let info: Awaited<ReturnType<typeof stat>>;
    try {
      info = await stat(file);
    } catch {
      return { status: 'missing' };
    }
    if (!info.isFile()) return { status: 'missing' };
    if (info.size > fileSizeLimit) {
      return { status: 'skipped', skipped: { size: info.size, reason: 'too-large' } };
    }
    const signature = signatureOf(info);
    const cached = cacheGet(file);
    if (cached !== null && cached.kind === 'formula' && cached.signature === signature) {
      return { status: 'ok', value: cached.formulas };
    }
    let source: string;
    try {
      source = await readFile(file, 'utf8');
    } catch {
      return { status: 'skipped', skipped: { size: info.size, reason: 'unreadable' } };
    }
    const formulas = parseFormulaTsv(source).formulas.map((formula) => ({
      row: formula.coordinate.row - 1,
      column: formula.coordinate.col - 1,
      source: formula.source,
    }));
    cacheSet(file, {
      signature,
      kind: 'formula',
      formulas,
      textLength: formulas.reduce((sum, formula) => sum + formula.source.length, 0),
    });
    return { status: 'ok', value: formulas };
  }

  const baseResult = (
    requestId: string,
    patch: Partial<WorkspaceSearchResult> = {},
  ): WorkspaceSearchResult => ({
    requestId,
    status: 'ok',
    hits: [],
    total: 0,
    truncated: false,
    limit,
    scanTruncated: false,
    scanLimit: indexLimit,
    scannedWorkbooks: 0,
    scannedFiles: 0,
    skipped: [],
    message: null,
    ...patch,
  });

  async function search(
    root: string | null,
    request: WorkspaceSearchRequest,
    onProgress?: (progress: WorkspaceSearchProgress) => void,
  ): Promise<WorkspaceSearchResult> {
    if (active !== null) active.aborted = true;
    const token: SearchToken = { requestId: request.requestId, aborted: false };
    active = token;

    const canceled = (): WorkspaceSearchResult =>
      baseResult(request.requestId, { status: 'canceled' });

    /** 正常收尾 / 早退：只有自己还是当前搜索时才把 `active` 清掉。 */
    const settle = (patch: Partial<WorkspaceSearchResult> = {}): WorkspaceSearchResult => {
      if (active === token) active = null;
      return baseResult(request.requestId, patch);
    };

    if (root === null) {
      return settle({
        status: 'no-workspace',
        message: t('workspaceSearch.noWorkspace'),
      });
    }
    if (request.query.trim() === '') return settle();

    let index: Awaited<ReturnType<typeof buildWorkspaceIndex>>;
    try {
      index = await buildWorkspaceIndex(root, { limit: indexLimit, dirLimit });
    } catch {
      return settle({
        status: 'error',
        message: t('workspaceSearch.error'),
      });
    }
    if (token.aborted) return canceled();

    // 稳定顺序：workbook 相对路径 → sheet 目录名 → 行 → 列。结果与遍历时序无关。
    const workbooks = [...index.entries].sort((left, right) =>
      left.relative < right.relative ? -1 : left.relative > right.relative ? 1 : 0,
    );
    const hits: WorkspaceSearchHit[] = [];
    const skipped: WorkspaceSearchSkippedFile[] = [];
    let scannedWorkbooks = 0;
    let scannedFiles = 0;
    let truncated = false;

    const emit = (batch: readonly WorkspaceSearchHit[]): void => {
      if (batch.length === 0 || token.aborted || onProgress === undefined) return;
      onProgress({
        requestId: request.requestId,
        hits: batch,
        scannedWorkbooks,
        scannedFiles,
      });
    };

    /** 收下一条；返回 `false` = 命中数已经超过上限，整个搜索该停了。 */
    const addHit = (hit: WorkspaceSearchHit, batch: WorkspaceSearchHit[]): boolean => {
      hits.push(hit);
      batch.push(hit);
      if (hits.length > limit) {
        hits.pop();
        batch.pop();
        truncated = true;
        return false;
      }
      return true;
    };

    for (const workbook of workbooks) {
      if (token.aborted) return canceled();
      const sheets = await listSheetFiles(workbook.path);
      if (token.aborted) return canceled();
      scannedWorkbooks += 1;

      for (const sheet of sheets) {
        if (token.aborted) return canceled();
        const batch: WorkspaceSearchHit[] = [];

        const data = await readData(sheet.dataFile);
        if (token.aborted) return canceled();
        if (data.status === 'skipped' && data.skipped !== undefined) {
          skipped.push({
            workbookRelative: workbook.relative,
            sheet: sheet.dir,
            file: 'data.tsv',
            size: data.skipped.size,
            reason: data.skipped.reason,
          });
        } else if (data.status === 'ok' && data.value !== undefined) {
          scannedFiles += 1;
          let stopped = false;
          const rows = data.value;
          for (let row = 0; row < rows.length && !stopped; row += 1) {
            const values = rows[row] as readonly string[];
            for (let column = 0; column < values.length; column += 1) {
              const hit = hitOf({
                workbookPath: workbook.path,
                workbookRelative: workbook.relative,
                sheet: sheet.dir,
                row,
                column,
                kind: 'value',
                text: values[column] as string,
                query: request.query,
                caseSensitive: request.caseSensitive,
                wholeCell: request.wholeCell,
              });
              if (hit === null) continue;
              if (!addHit(hit, batch)) {
                stopped = true;
                break;
              }
            }
          }
        }

        const formulas = await readFormulas(sheet.formulaFile);
        if (token.aborted) return canceled();
        if (formulas.status === 'skipped' && formulas.skipped !== undefined) {
          skipped.push({
            workbookRelative: workbook.relative,
            sheet: sheet.dir,
            file: 'formula.tsv',
            size: formulas.skipped.size,
            reason: formulas.skipped.reason,
          });
        } else if (formulas.status === 'ok' && formulas.value !== undefined) {
          scannedFiles += 1;
          let stopped = false;
          for (const formula of formulas.value) {
            const hit = hitOf({
              workbookPath: workbook.path,
              workbookRelative: workbook.relative,
              sheet: sheet.dir,
              row: formula.row,
              column: formula.column,
              kind: 'formula',
              text: formula.source,
              query: request.query,
              caseSensitive: request.caseSensitive,
              wholeCell: request.wholeCell,
            });
            if (hit === null) continue;
            if (!addHit(hit, batch)) {
              stopped = true;
              break;
            }
          }
          if (stopped) {
            // 公式批收尾之后不再继续读后面的 sheet。
            emit(batch);
            return settle({
              hits,
              total: hits.length,
              truncated,
              scanTruncated: index.truncated,
              scannedWorkbooks,
              scannedFiles,
              skipped,
            });
          }
        }

        emit(batch);
        if (truncated) break;
        // 让出事件循环：主进程还要处理取消 / 其它 IPC，不能被一个大工作区闷住。
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      if (truncated) break;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    if (token.aborted) return canceled();
    return settle({
      hits,
      total: hits.length,
      truncated,
      scanTruncated: index.truncated,
      scannedWorkbooks,
      scannedFiles,
      skipped,
    });
  }

  return {
    search,
    cancel(requestId?: string): void {
      if (active === null) return;
      if (requestId !== undefined && active.requestId !== requestId) return;
      active.aborted = true;
    },
    close(): void {
      if (active !== null) active.aborted = true;
      active = null;
      cache.clear();
      cacheChars = 0;
    },
  };
}
