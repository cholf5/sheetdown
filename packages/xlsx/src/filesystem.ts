/**
 * 路径入口：读文件后交给 `importXlsx`。fs 只出现在这个适配器里。
 */
import { readFile } from 'node:fs/promises';
import type { ImportResult } from '@sheetdown/model';
import { importXlsx } from './import.js';

export async function importXlsxFile(file: string): Promise<ImportResult> {
  return importXlsx(await readFile(file));
}
