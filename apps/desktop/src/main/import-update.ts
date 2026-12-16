/**
 * 「更新已有 workbook」的非 UI 部分：预览、指纹、备份目录、确认写入。
 *
 * 不 import electron：单测拿临时目录真跑。口径（`docs/design/import-update.md`）：
 * 1. 预览只读：xlsx 解析 + 目标 `openWorkbook` + 纯差异，不写任何状态；
 * 2. 指纹是 xlsx 字节的 SHA-256，确认时重算一次，不一致就拒绝；
 * 3. 备份是 `<dir>.bak-<时间戳>`（同级）；备份失败 → `applyWorkbookUpdate` 不写；
 * 4. 写盘只走 `applyWorkbookUpdate`（内部复用 `buildWorkbookFiles`），不另开序列化。
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { WorkbookUpdateDiff } from '@sheetdown/model';
import { XlsxImportError } from '@sheetdown/model';
import {
  applyWorkbookUpdate,
  baseName,
  createFileSystemStorage,
  openWorkbook,
  parentPath,
  planWorkbookUpdate,
  type Storage,
  WorkbookUpdateError,
} from '@sheetdown/workbook';
import { importXlsx } from '@sheetdown/xlsx';
import { t } from '../shared/i18n/index.js';
import type { ImportUpdateConfirmRequest, ImportUpdatePreview } from '../shared/ipc.js';
import { summarizeDiscards } from './import-xlsx.js';

/** 预览结果：成功只回差异与指纹，**一个字节都没写**。 */
export type ImportUpdatePreviewOutcome =
  | { readonly status: 'ok'; readonly preview: ImportUpdatePreview }
  | { readonly status: 'error'; readonly code: string | null; readonly message: string };

/** 主进程确认写入的结果（不含 tabId：开标签是 `index.ts` 的事）。 */
export type ImportUpdateWritten =
  | {
      readonly status: 'ok';
      readonly backupDir: string;
      readonly diff: WorkbookUpdateDiff;
    }
  | { readonly status: 'error'; readonly code: string | null; readonly message: string };

/** `YYYYMMDDTHHmmssZ`：可排序、跨平台安全（Windows 不允许冒号）。 */
function backupStamp(date: Date): string {
  const iso = date.toISOString();
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}T${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}Z`;
}

async function existsAny(storage: Storage, target: string): Promise<boolean> {
  try {
    const entries = await storage.listDir(parentPath(target));
    return entries.some((entry) => entry.name === baseName(target));
  } catch {
    return false;
  }
}

/** 挑一个不存在的同级备份目录：`<dir>.bak-<时间戳>`，撞车就 `-2` / `-3` … */
export async function backupDirectoryFor(
  storage: Storage,
  targetDir: string,
  date: Date = new Date(),
): Promise<string> {
  const base = `${targetDir.replace(/[\\/]+$/u, '')}.bak-${backupStamp(date)}`;
  let candidate = base;
  for (let index = 2; await existsAny(storage, candidate); index += 1) {
    candidate = `${base}-${index}`;
  }
  return candidate;
}

function codeOf(error: unknown): string | null {
  if (error instanceof XlsxImportError) return error.reason;
  if (error instanceof WorkbookUpdateError) return error.code;
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return null;
}

interface UpdateFailure {
  readonly status: 'error';
  readonly code: string | null;
  readonly message: string;
}

function failure(code: string | null, error: unknown): UpdateFailure {
  const raw = error instanceof Error ? error.message : String(error);
  return {
    status: 'error',
    code,
    message: t('importUpdate.fail', { message: raw }),
  };
}

/**
 * 预览：读 xlsx → 目标 workbook → 差异。**不写盘、不改任何状态。**
 *
 * 目标不是 workbook 时不在这里判断（调用方已经确认有 `index.sd`）；这里只负责
 * "目标读不出来 / meta 非法 / 会撞车"这类更新层面的拒绝。
 */
export async function previewImportUpdate(
  sourceFile: string,
  targetDir: string,
  storage: Storage = createFileSystemStorage(),
): Promise<ImportUpdatePreviewOutcome> {
  try {
    const bytes = await readFile(sourceFile);
    const fingerprint = createHash('sha256').update(bytes).digest('hex');
    const imported = await importXlsx(bytes);
    const entries = await storage.listDir(targetDir);
    const opened = await openWorkbook(storage, targetDir);
    const plan = planWorkbookUpdate(opened, imported.sheets, entries);
    return {
      status: 'ok',
      preview: {
        sourceFile,
        targetDir,
        fingerprint,
        diff: plan.diff,
        discards: summarizeDiscards(imported.discards),
      },
    };
  } catch (error) {
    return failure(codeOf(error), error);
  }
}

/**
 * 确认更新：重算指纹 → 解析同一份字节 → 备份 → 全有或全无地写。
 *
 * 指纹对不上时**连备份都不做**；这是"预览之后有人换了包"的闸门，不是数据校验。
 */
export async function confirmImportUpdate(
  request: ImportUpdateConfirmRequest,
  options: { readonly storage?: Storage; readonly date?: Date } = {},
): Promise<ImportUpdateWritten> {
  const storage = options.storage ?? createFileSystemStorage();
  try {
    const bytes = await readFile(request.sourceFile);
    const fingerprint = createHash('sha256').update(bytes).digest('hex');
    if (fingerprint !== request.fingerprint) {
      return {
        status: 'error',
        code: 'source-changed',
        message: t('importUpdate.sourceChanged'),
      };
    }

    const imported = await importXlsx(bytes);
    const backupDir = await backupDirectoryFor(storage, request.targetDir, options.date);
    const applied = await applyWorkbookUpdate(storage, request.targetDir, imported.sheets, {
      backupDir,
      ...(options.date === undefined ? {} : { date: options.date }),
    });
    return { status: 'ok', backupDir, diff: applied.plan.diff };
  } catch (error) {
    return failure(codeOf(error), error);
  }
}

/** 目录是否像一个 workbook：里面有没有 `index.sd`（内容合法性交给预览去判）。 */
export async function targetHasIndex(
  targetDir: string,
  storage: Storage = createFileSystemStorage(),
): Promise<boolean> {
  try {
    return (await storage.readText(path.join(targetDir, 'index.sd'))) !== null;
  } catch {
    // 路径是文件 / 没权限：都按"不是 workbook"处理，交给原来的新建导入路径去拒。
    return false;
  }
}
