/**
 * `data.tsv` 的解析：字节（字符串）→ 行与单元格。
 *
 * 不做任何 I/O，也不猜编码：输入已经是解好码的 UTF-8 字符串。
 */
import type { Cell, DataIssue, ParsedTsv } from '@sheetdown/model';
import { EMPTY_CELL, isNumberLiteral, numberCell, textCell } from '@sheetdown/model';
import { decodeCell, isQuotedCell } from './escape.js';

const BOM = '\uFEFF';

/** 按物理行切分：接受 `\r\n` 与 `\n`；末尾的换行不额外产生空行。 */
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
      code: 'data/bom-stripped',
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

      for (const sequence of decoded.invalidEscapes) {
        issues.push({
          level: 'warn',
          code: 'data/escape-invalid',
          message: `无法识别的转义序列 ${sequence}，已按原样保留。`,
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
