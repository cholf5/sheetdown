/**
 * 从 xlsx 新建一个 workbook 目录。
 *
 * 只服务"新建"：目标不存在，或存在且是**空的 workbook**（只有一个 index.sd）。别的非空情形 → 直接拒，
 * 不覆盖。`sd init` 建的就是前者，所以 `init` 之后可以直接 `import`。
 *
 * 目标里已经有 index.sd 时**原样保留它的字节**（空文件还是空文件、未知键与 v3 都不动），
 * 只补 sheet 文件；读不出来的 index.sd 说明那不是 workbook，直接拒。
 *
 * 两条写入路径，都保证"不删自己没写过的东西"：
 * - 目标不存在：先写同级临时目录，全部成功再 rename 一次（原子）。
 * - 目标存在且为空：**原地逐个写**，不 removeDir、不 rename。失败时按写入清单逆向删自己写的那批文件，
 *   目录本身留着。
 *
 * "刚看过是空的，所以现在还是空的"不是可以依赖的假设：那中间有窗口，别的进程可能刚好往里放了东西。
 */

import {
  loadIndex,
  saveIndex,
  saveMeta,
  serializeFormulaTsv,
  serializeTsv,
} from '@sheetdown/codec';
import type { WriteWorkbookInput, WriteWorkbookResult } from '@sheetdown/model';
import { INDEX_FILE } from './sheets.js';
import { joinPath, type Storage } from './storage.js';

export type WriteWorkbookFailure =
  'target-not-empty' | 'target-invalid-index' | 'invalid-sheet-name' | 'duplicate-sheet-name';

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

/** 控制字符：逐个码点判，不用正则。 */
function hasControlCharacters(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * sheet 名合法才写：路径分隔符、控制字符、Windows 保留名、首尾空格或点的，直接拒。
 *
 * **不做转义、不改名**——改名是应用层策略，不是格式层的事。
 */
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
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  return `${dir}.sheetdown-tmp-${suffix}`;
}

/**
 * 把一份 workbook 输入排成"相对路径 → 文本"。
 *
 * 唯一做受管文件序列化的地方；`writeWorkbook` 与「更新已有 workbook」都走这里，
 * 不另开一套写盘格式。`index.sd` 永远排在第一项。
 */
export function buildWorkbookFiles(input: WriteWorkbookInput): { path: string; content: string }[] {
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
    if (sheet.formulas !== undefined && sheet.formulas.length > 0) {
      files.push({
        path: `${sheet.name}/formula.tsv`,
        content: serializeFormulaTsv(sheet.formulas),
      });
    }
  }

  return files;
}

export async function writeWorkbook(
  storage: Storage,
  dir: string,
  input: WriteWorkbookInput,
): Promise<WriteWorkbookResult> {
  // 1. 内容先在内存里排好：名字不合法就一个字节也不写
  const files = buildWorkbookFiles(input);
  const trimmed = dir.replace(/[\\/]+$/u, '');

  // 2. 目标状态：不存在 / 空的 workbook（只有一个 index.sd）/ 非空（非空直接拒）
  let exists = true;
  let emptyWorkbook = false;
  try {
    const entries = await storage.listDir(trimmed);
    emptyWorkbook =
      entries.length === 1 && entries[0]?.name === INDEX_FILE && entries[0]?.kind === 'file';
    if (entries.length > 0 && !emptyWorkbook) {
      throw new WriteWorkbookError(
        'target-not-empty',
        `目标目录非空：${trimmed}（导入不覆盖任何东西）`,
      );
    }
  } catch (error) {
    if (error instanceof WriteWorkbookError) throw error;
    exists = false;
  }

  // 2b. 已有的 index.sd 要先证实是合法 workbook：读不出来就是"这不是空 workbook"，照旧拒。
  //     反过来，能读出来就原样保留它的字节 —— 空文件不能因为导入就多出一行 version。
  if (emptyWorkbook) {
    const source = await storage.readText(joinPath(trimmed, INDEX_FILE));
    if (loadIndex(source).index === null) {
      throw new WriteWorkbookError(
        'target-invalid-index',
        `目标目录里的 index.sd 读不出来：${trimmed}（那不是合法 workbook，导入不覆盖）`,
      );
    }
  }

  const toWrite = emptyWorkbook ? files.filter((file) => file.path !== INDEX_FILE) : files;

  // 3a. 不存在：临时目录 → 全部写完 → rename 一次性提交
  if (!exists) {
    const tmp = temporaryDir(trimmed);
    try {
      await storage.createDir(tmp);
      for (const file of toWrite) {
        await storage.writeText(joinPath(tmp, ...file.path.split('/')), file.content);
      }
      await storage.rename(tmp, trimmed);
    } catch (error) {
      await storage.removeDir(tmp).catch(() => undefined);
      throw error;
    }
    return { written: toWrite.map((file) => file.path) };
  }

  // 3b. 存在且是空 workbook：原地逐个写，失败只删自己写的那批文件（不递归删目录）
  const writtenHere: string[] = [];
  try {
    for (const file of toWrite) {
      const target = joinPath(trimmed, ...file.path.split('/'));
      await storage.writeText(target, file.content);
      writtenHere.push(target);
    }
  } catch (error) {
    for (const target of writtenHere.reverse()) {
      await storage.removeFile(target).catch(() => undefined);
    }
    throw error;
  }

  return { written: toWrite.map((file) => file.path) };
}
