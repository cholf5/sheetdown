/**
 * `data.tsv` 的写出：行与单元格 → 规范形态的文本。
 *
 * 规范形态：LF 结尾、无 BOM、行末空单元格省略、整行全空写成一个空行。
 */
import type { Row, SheetData } from '@sheetdown/model';
import { isEmptyCell } from '@sheetdown/model';
import { encodeCell } from './escape.js';

/**
 * 一行数据 → 文件里的一行**内容**（不含行终符）。
 *
 * 导出的唯一理由是 Document 的行级 patch：它只替换行内容，行终符由原文件继承。
 * 不许在别处复制一份转义逻辑——那就是第二条序列化路径。
 */
export function serializeRow(row: Row): string {
  // 行末空单元格一律省略：解析会把短行补齐，省略不丢信息；不省则每次保存都会多一排制表符。
  let end = row.length;
  while (end > 0) {
    const last = row[end - 1];
    if (last === undefined || !isEmptyCell(last)) break;
    end -= 1;
  }

  const parts: string[] = [];
  for (let i = 0; i < end; i += 1) {
    const cell = row[i];
    if (cell !== undefined) parts.push(encodeCell(cell));
  }
  return parts.join('\t');
}

export function serializeTsv(data: SheetData): string {
  if (data.length === 0) return '';
  let out = '';
  for (const row of data) out += `${serializeRow(row)}\n`;
  return out;
}
