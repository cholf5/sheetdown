/**
 * 从 xlsx 新建一个 workbook 目录。
 *
 * 只服务"新建"：目标目录必须是空的（或不存在）。已存在且有内容 → 直接拒，不覆盖。
 * 过半成品不如没有：所有文件先写进同级临时目录，全部成功后再 rename 一次；失败清干净。
 */

import { saveIndex, saveMeta, serializeTsv } from '@sheetdown/codec';
import type { WriteWorkbookInput, WriteWorkbookResult } from '@sheetdown/model';
import { joinPath, type Storage } from './storage.js';

export type WriteWorkbookFailure =
  'target-not-empty' | 'invalid-sheet-name' | 'duplicate-sheet-name';

export class WriteWorkbookError extends Error {
  readonly code: WriteWorkbookFailure;

  constructor(code: WriteWorkbookFailure, message: string) {
    super(message);
    this.name = 'WriteWorkbookError';
    this.code = code;
  }
}

/** Windows 保留名：不分大小写，带扩展名也算（CON、con.txt）。 */
const RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/**
 * sheet 名合法才写：含路径分隔符、控制字符、Windows 保留名、首尾空格或点的，直接拒。
 *
 * **不做转义、不改名**——改名是应用层策略，不是格式层的事。
 */
/** 控制字符（不含制表/换行以外的可打印字符）：逐个码点判，不用正则。 */
function hasControlCharacters(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function sheetNameProblem(name: string): string | null {
  if (name.length === 0) return 'sheet 名为空';
  if (name.includes('/') || name.includes('\\')) return 'sheet 名不能含路径分隔符';
  if (hasControlCharacters(name)) return 'sheet 名不能含控制字符';
  if (RESERVED_NAMES.test(name)) return `sheet 名 ${name} 是 Windows 保留名`;
  if (name !== name.trim()) return 'sheet 名不能有首尾空格';
  if (name.startsWith('.') || name.endsWith('.')) return 'sheet 名不能以点开头或结尾';
  return null;
}

function temporaryDir(dir: string): string {
  const trimmed = dir.replace(/[\\/]+$/u, '');
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  return `${trimmed}.sheetdown-tmp-${suffix}`;
}

export async function writeWorkbook(
  storage: Storage,
  dir: string,
  input: WriteWorkbookInput,
): Promise<WriteWorkbookResult> {
  // 1. 先把所有内容在内存里排好；名字不合法就一个字节也不写
  const files: { path: string; content: string }[] = [];
  const seen = new Set<string>();

  const indexText =
    input.index === undefined
      ? saveIndex({ version: null, raw: {}, exists: false })
      : saveIndex(input.index);
  files.push({ path: 'index.sd', content: indexText });

  for (const sheet of input.sheets) {
    const problem = sheetNameProblem(sheet.name);
    if (problem !== null) {
      throw new WriteWorkbookError('invalid-sheet-name', `${sheet.name}：${problem}`);
    }
    if (seen.has(sheet.name)) {
      throw new WriteWorkbookError('duplicate-sheet-name', `sheet 名重复：${sheet.name}`);
    }
    seen.add(sheet.name);

    files.push({ path: `${sheet.name}/data.tsv`, content: serializeTsv(sheet.rows) });
    if (sheet.meta !== undefined) {
      files.push({ path: `${sheet.name}/meta.toml`, content: saveMeta(sheet.meta) });
    }
  }

  // 2. 目标目录：不存在 → 建；存在且非空 → 拒
  const trimmed = dir.replace(/[\\/]+$/u, '');
  let exists = true;
  try {
    const entries = await storage.listDir(trimmed);
    if (entries.length > 0) {
      throw new WriteWorkbookError(
        'target-not-empty',
        `目标目录非空：${trimmed}（导入不覆盖任何东西）`,
      );
    }
  } catch (error) {
    if (error instanceof WriteWorkbookError) throw error;
    exists = false;
  }

  // 3. 同级临时目录 → 全部写完 → rename 一次性提交
  const tmp = temporaryDir(trimmed);
  try {
    await storage.createDir(tmp);
    for (const file of files) {
      await storage.writeText(joinPath(tmp, ...file.path.split('/')), file.content);
    }
    if (exists) await storage.removeDir(trimmed); // 已确认为空
    await storage.rename(tmp, trimmed);
  } catch (error) {
    await storage.removeDir(tmp).catch(() => undefined);
    throw error;
  }

  return { written: files.map((file) => file.path) };
}
