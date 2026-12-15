/**
 * 新建 workbook 的非 UI 部分：目录名校验、目标状态守卫、写 `index.sd`。
 *
 * 三条口径：
 * 1. **只有一个写路径**：目录 + `index.sd` 全部交给 `writeWorkbook`（ADR-003 的延伸），
 *    这里不手写 `index.sd` 的字节，也不自己拼 sheet 文件。
 * 2. **不覆盖**：目标不存在就建；存在且**空**允许（与 `sd init` 同口径，`writeWorkbook`
 *    对空目录是原地写）；存在且非空 / 是文件一律拒，一个字节都不写。
 * 3. **名字用 `sheetNameProblem`**：workbook 目录名与 sheet 目录名守同一套规则，不另写一份。
 *
 * 不 import electron：单测直接拿临时目录真跑。
 */
import { stat } from 'node:fs/promises';
import {
  baseName,
  createFileSystemStorage,
  sheetNameProblem,
  writeWorkbook,
} from '@sheetdown/workbook';
import { t } from '../shared/i18n/index.js';

/** 保存框里预填的目录名。 */
export const DEFAULT_WORKBOOK_NAME = 'untitled';

export type CreateWorkbookFailure =
  'invalid-name' | 'target-is-file' | 'target-not-empty' | 'write-failed';

export class CreateWorkbookError extends Error {
  readonly code: CreateWorkbookFailure;

  constructor(code: CreateWorkbookFailure, message: string) {
    super(message);
    this.name = 'CreateWorkbookError';
    this.code = code;
  }
}

type TargetKind = 'missing' | 'empty' | 'non-empty' | 'file';

/** 目标现在是什么：不存在 / 空目录 / 非空目录 / 是一个文件。 */
async function targetKind(target: string): Promise<TargetKind> {
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw error;
  }
  if (!info.isDirectory()) return 'file';
  const entries = await createFileSystemStorage().listDir(target);
  return entries.length === 0 ? 'empty' : 'non-empty';
}

/**
 * 建一个最小 workbook（只写 `index.sd`，不编示例表）。
 *
 * 返回真正的目录路径（去掉尾部 `\` / `/`）。失败时抛 `CreateWorkbookError`；
 * 目录内容在写第一个字节之前就已经判完，非空 / 是文件的情形**零写入**。
 */
export async function createWorkbookDir(target: string): Promise<string> {
  const trimmed = target.replace(/[\\/]+$/u, '');
  const name = baseName(trimmed);
  const problem = sheetNameProblem(name);
  if (problem !== null) {
    throw new CreateWorkbookError(
      'invalid-name',
      t('newWorkbook.invalidName', {
        name: name === '' ? t('common.emptyParens') : name,
        problem,
      }),
    );
  }

  const kind = await targetKind(trimmed);
  if (kind === 'file') {
    throw new CreateWorkbookError(
      'target-is-file',
      t('newWorkbook.targetIsFile', { target: trimmed }),
    );
  }
  if (kind === 'non-empty') {
    throw new CreateWorkbookError(
      'target-not-empty',
      t('newWorkbook.targetNotEmpty', { target: trimmed }),
    );
  }

  try {
    // `index.sd` 的字节只从这里产生：空 workbook 就是 `version = 2` 那一行。
    await writeWorkbook(createFileSystemStorage(), trimmed, { sheets: [] });
  } catch (error) {
    throw new CreateWorkbookError(
      'write-failed',
      error instanceof Error ? error.message : String(error),
    );
  }
  return trimmed;
}
