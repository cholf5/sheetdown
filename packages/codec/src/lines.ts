/**
 * 物理行切分：接受 `\r\n` 与 `\n`；文件末尾的换行不额外产生空行。
 *
 * `data.tsv` 与 `formula.tsv` 共用同一套行规则。
 */
export function splitLines(text: string): string[] {
  const lines = text.split(/\r\n|\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}
