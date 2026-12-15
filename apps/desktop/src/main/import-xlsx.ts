/**
 * 导入 xlsx 的非 UI 部分：目录名校验、丢弃摘要聚合、写一棵新目录。
 *
 * 不 import electron：这一层只认 `@sheetdown/xlsx` 与 `@sheetdown/workbook`，
 * 单测可以直接拿临时目录真跑（弹框与开新窗口在主进程的 `index.ts` 里）。
 *
 * 三条口径：
 * 1. **不覆盖**：目标目录已存在且非空就拒（`writeWorkbook` 的规矩，我们只负责把它翻成人话）。
 * 2. **不留半成品**：目标不存在时 `writeWorkbook` 先写同级临时目录再 rename，失败连临时目录一起清掉。
 * 3. **丢弃报告按特性聚合**：一个 sheet × 一种特性一条；这里再跨 sheet 合计成"共 N 条、合计 M 处"。
 */
import path from 'node:path';
import { type DiscardFeature, type DiscardItem, XlsxImportError } from '@sheetdown/model';
import { createFileSystemStorage, sheetNameProblem, writeWorkbook } from '@sheetdown/workbook';
import { importXlsxFile } from '@sheetdown/xlsx';
import { type MessageKey, t } from '../shared/i18n/index.js';
import type {
  DiscardFeatureCount,
  ImportDiscardReport,
  ImportRequest,
  ImportSheetSummary,
  ImportSummary,
} from '../shared/ipc.js';

/** Windows 上目录名不能含的字符（`sheetNameProblem` 只管 sheet 目录，这里多一条 OS 口径）。 */
const ILLEGAL_DIR_CHARS = /[<>:"|?*]/u;

function hasControlCharacters(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * 目录名能不能用。返回一句人话或 `null`。
 *
 * 比 `sheetNameProblem` 再加一条：OS 禁止的字符。目录名会直接当路径段，
 * 不合法就**不写**，不做转义、不改名（改名是用户的决定）。
 */
export function directoryNameProblem(name: string): string | null {
  if (name === '') return t('importDir.empty');
  if (name !== name.trim()) return t('importDir.leadingTrailingSpace');
  const sheetProblem = sheetNameProblem(name);
  if (sheetProblem !== null) return sheetProblem;
  if (ILLEGAL_DIR_CHARS.test(name)) return t('importDir.illegalChars');
  if (hasControlCharacters(name)) return t('importDir.controlChars');
  return null;
}

/** 默认目录名：文件名去扩展名（`.xlsx` 不分大小写）。空名兜成 `imported`。 */
export function defaultDirectoryName(sourceFile: string): string {
  const base = path.basename(sourceFile);
  const withoutExtension = base.replace(/\.xlsx$/iu, '');
  return withoutExtension === '' ? 'imported' : withoutExtension;
}

/**
 * 丢弃摘要的聚合：`items` 原样保留（给"查看详情"），`features` 跨 sheet 合计。
 *
 * 顺序取特性**首次出现**的顺序——`importXlsx` 的报告已经按 sheet 顺序 × 固定特性顺序排好，
 * 这里再抄一份特性优先级表只会多一处要同步的真相。
 */
export function summarizeDiscards(items: readonly DiscardItem[]): ImportDiscardReport {
  const order: DiscardFeature[] = [];
  const counts = new Map<DiscardFeature, number>();
  let total = 0;
  for (const item of items) {
    total += item.count;
    if (!counts.has(item.feature)) order.push(item.feature);
    counts.set(item.feature, (counts.get(item.feature) ?? 0) + item.count);
  }
  const features: DiscardFeatureCount[] = order.map((feature) => ({
    feature,
    count: counts.get(feature) ?? 0,
  }));
  return { total, features, items };
}

/**
 * 每个失败 code 的一句人话。
 *
 * code 来自两处：`XlsxImportError.reason`（容量 / 形状）与 `WriteWorkbookError.code`（写盘）。
 * 没有映射的 code 直接把原始 message 交出去——宁可露技术细节，也不编一句可能不适用的话。
 */
const FAILURE_MESSAGE_KEYS: Readonly<Record<string, MessageKey>> = {
  'file-too-large': 'importFail.fileTooLarge',
  'uncompressed-too-large': 'importFail.uncompressedTooLarge',
  'too-many-sheets': 'importFail.tooManySheets',
  'sheet-too-large': 'importFail.sheetTooLarge',
  'too-many-cells': 'importFail.tooManyCells',
  'target-not-empty': 'importFail.targetNotEmpty',
  'target-invalid-index': 'importFail.targetInvalidIndex',
  'invalid-sheet-name': 'importFail.invalidSheetName',
  'duplicate-sheet-name': 'importFail.duplicateSheetName',
};

function codeOf(error: unknown): string | null {
  if (error instanceof XlsxImportError) return error.reason;
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return null;
}

/**
 * 写新目录的结果。**不含 tabId**：真正的"在哪个窗口、开成哪个标签"是主进程的事
 * （`runImport` 拿到目录后再开标签），这样这个模块的单测不需要 Electron。
 */
export type ImportWritten =
  | { readonly status: 'ok'; readonly summary: ImportSummary }
  | { readonly status: 'error'; readonly code: string | null; readonly message: string };

function failure(code: string | null, error: unknown): ImportWritten {
  const raw = error instanceof Error ? error.message : String(error);
  const key = code === null ? undefined : FAILURE_MESSAGE_KEYS[code];
  return {
    status: 'error',
    code,
    message: key === undefined ? raw : t('import.failWithTarget', { message: t(key), raw }),
  };
}

function sheetSummaries(
  sheets: readonly { name: string; rows: readonly (readonly unknown[])[] }[],
): ImportSheetSummary[] {
  return sheets.map((sheet) => ({
    name: sheet.name,
    rows: sheet.rows.length,
    cols: sheet.rows[0]?.length ?? 0,
  }));
}

/**
 * 真写：读 xlsx → 写新目录。**不打开窗口**（那是主进程的事，这样单测不需要 Electron）。
 *
 * 目录名不合法、目标非空、容量超限、sheet 名非法：全部在写第一个字节之前拒。
 */
export async function importXlsxToWorkbook(request: ImportRequest): Promise<ImportWritten> {
  const problem = directoryNameProblem(request.name);
  if (problem !== null) {
    return { status: 'error', code: 'invalid-name', message: problem };
  }

  const target = path.join(request.parentDir, request.name);
  const storage = createFileSystemStorage();

  let imported: Awaited<ReturnType<typeof importXlsxFile>>;
  try {
    imported = await importXlsxFile(request.sourceFile);
  } catch (error) {
    return failure(codeOf(error), error);
  }

  try {
    await writeWorkbook(storage, target, {
      sheets: imported.sheets.map((sheet) => ({
        name: sheet.name,
        rows: sheet.rows,
        formulas: sheet.formulas,
      })),
    });
  } catch (error) {
    return failure(codeOf(error), error);
  }

  return {
    status: 'ok',
    summary: {
      dir: target,
      title: request.name,
      sheets: sheetSummaries(imported.sheets),
      discards: summarizeDiscards(imported.discards),
    },
  };
}
