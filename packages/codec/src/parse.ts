/**
 * `data.tsv` 的解析：字节（字符串）→ 行与单元格。
 *
 * 不做任何 I/O，也不猜编码：输入已经是解好码的 UTF-8 字符串。
 * 非法输入照旧解析出数据（方便界面展示给人修），但会产生 error 级诊断，
 * 阻断后续产出可保存的规范文本。
 */
import type { Cell, DataIssue, ParsedTsv } from '@sheetdown/model';
import { EMPTY_CELL, isNumberLiteral, numberCell, textCell } from '@sheetdown/model';
import { decodeCell, isQuotedCell } from './escape.js';

const BOM = '\uFEFF';

/** 物理行切分：接受 `\r\n` 与 `\n`；末尾换行不额外产生空行。 */
function splitLines(text: string): string[] {
  const lines = text.split(/\r\n|\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

export function parseTsv(source: string): ParsedTsv {
  const issues: DataIssue[] = [];

  let text = source;
  if (text.startsWith(BOM)) {
    text = text.slice(1);
    issues.push({
      level: 'warn',
      code: 'file/bom',
      message: '文件以 UTF-8 BOM 开头；已剥离，写出时不带 BOM。',
      row: 1,
      column: 1,
    });
  }

  const lines = splitLines(text);
  const rows: Cell[][] = [];
  let width = 0;

  for (let rowIndex = 0; rowIndex < lines.length; rowIndex += 1) {
    const rawCells = (lines[rowIndex] as string).split('\t');
    const row: Cell[] = [];

    for (let columnIndex = 0; columnIndex < rawCells.length; columnIndex += 1) {
      const raw = rawCells[columnIndex] as string;
      const quoted = isQuotedCell(raw);
      const decoded = decodeCell(raw);

      for (const invalid of decoded.invalidEscapes) {
        const lone = invalid.kind === 'lone';
        issues.push({
          level: 'error',
          code: lone ? 'tsv/lone-escape' : 'tsv/unknown-escape',
          message: lone
            ? '反斜杠出现在单元格末尾，后面缺少转义字符。'
            : `未知的转义序列 ${invalid.sequence}。`,
          row: rowIndex + 1,
          column: columnIndex + 1,
        });
      }

      // 只有未加引号的数字字面量才是数字；加引号的永远是文本。
      row.push(
        !quoted && isNumberLiteral(decoded.value)
          ? numberCell(decoded.value)
          : textCell(decoded.value),
      );
    }

    if (row.length > width) width = row.length;
    rows.push(row);
  }

  const data = rows.map((row) => {
    if (row.length === width) return row;
    const padded = row.slice();
    while (padded.length < width) padded.push(EMPTY_CELL);
    return padded;
  });

  return { data, issues };
}
