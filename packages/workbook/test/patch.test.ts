import { parseTsv, serializeRow } from '@sheetdown/codec';
import { textCell } from '@sheetdown/model';
import { array, assert, constantFrom, integer, property, string } from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  appendSplices,
  applySplices,
  eolHabit,
  type LineSpan,
  replaceLineSplice,
  scanLines,
} from '../src/patch.js';

interface Shown {
  readonly content: string;
  readonly eol: string;
}

const shown = (text: string): Shown[] =>
  scanLines(text).map(({ content, eol }) => ({ content, eol }));
describe('scanLines：内容与行终符分开', () => {
  it('空文件是 0 行；只有一个换行是 1 行空单元格', () => {
    expect(shown('')).toEqual([]);
    expect(shown('\n')).toEqual([{ content: '', eol: '\n' }]);
    expect(shown('\r\n')).toEqual([{ content: '', eol: '\r\n' }]);
  });

  it('末尾的换行不额外产生空行；末尾没有换行时 eol 是空串', () => {
    expect(shown('a\tb\n1\t2\n')).toEqual([
      { content: 'a\tb', eol: '\n' },
      { content: '1\t2', eol: '\n' },
    ]);
    expect(shown('a\tb\n1\t2')).toEqual([
      { content: 'a\tb', eol: '\n' },
      { content: '1\t2', eol: '' },
    ]);
  });

  it('BOM 不在首行的内容里：改首行不会剥掉它', () => {
    const lines = scanLines('\uFEFFa\nb\n');
    expect(lines.map((line) => line.start)).toEqual([1, 3]);
    expect(shown('\uFEFFa\nb\n')).toEqual([
      { content: 'a', eol: '\n' },
      { content: 'b', eol: '\n' },
    ]);
  });

  it('裸 CR 不是行尾（留在内容里），与 splitLines 口径一致', () => {
    expect(shown('a\rb\n')).toEqual([{ content: 'a\rb', eol: '\n' }]);
  });

  it('行终符习惯：出现过 CRLF 就用 CRLF', () => {
    expect(eolHabit(scanLines('a\r\nb\n'))).toBe('\r\n');
    expect(eolHabit(scanLines('a\nb\n'))).toBe('\n');
    expect(eolHabit(scanLines(''))).toBe('\n');
  });
});

describe('applySplices', () => {
  it('从后往前应用，偏移不漂移', () => {
    const base = 'aa\nbb\ncc\n';
    const lines = scanLines(base);
    const text = applySplices(base, [
      replaceLineSplice(lines, 0, 'AA'),
      replaceLineSplice(lines, 1, 'BBB'),
    ]);
    expect(text).toBe('AA\nBBB\ncc\n');
  });

  it('最后一行无终符、内容改成空：补一个行终符，行不会消失', () => {
    const base = 'a\tb\nc\td';
    const lines = scanLines(base);
    const next = applySplices(base, [replaceLineSplice(lines, 1, '')]);
    expect(next).toBe('a\tb\n\n');
    expect(parseTsv(next).data.length).toBe(2);
  });

  it('越界 / 倒置 / 重叠直接抛错（调用方构造错了值）', () => {
    expect(() => applySplices('ab', [{ start: 0, end: 3, text: 'x' }])).toThrow(/越界/);
    expect(() => applySplices('ab', [{ start: 2, end: 1, text: 'x' }])).toThrow(/越界/);
    expect(() =>
      applySplices('abcd', [
        { start: 0, end: 3, text: 'x' },
        { start: 2, end: 4, text: 'y' },
      ]),
    ).toThrow(/重叠/);
  });
});

/* ---------------------------------------------------------------- 属性测试 */

const RUNS = 200;

/** 行内容里不该出现行终符，其余字符都可能出现（制表符、引号、反斜杠都是转义输入）。 */
const arbContent = string({
  unit: constantFrom('a', '中', ' ', '\\', '"', '\t', '1', '.'),
  maxLength: 8,
});

const arbLines = array(arbContent, { maxLength: 6 });

/** 把随机行内容拼成一段文本：每个行终符从 `\n` / `\r\n` 里取，最后一行随机要不要末尾换行。 */
function assemble(contents: readonly string[], eols: readonly string[]): string {
  let text = '';
  for (let index = 0; index < contents.length; index += 1) {
    text += contents[index] as string;
    text += index < eols.length ? (eols[index] as string) : '';
  }
  return text;
}

describe('行级 patch 的属性：只动目标行', () => {
  it('任意文本 + 任意目标行：改完之后非目标行的内容与行终符逐项相同', () => {
    assert(
      property(
        arbLines,
        constantFrom('\n', '\r\n'),
        string({ unit: constantFrom('x', '中', ' ', '\t'), maxLength: 6 }),
        integer({ min: 0, max: 5 }),
        (contents, eol, replacement, pick) => {
          // 每一行都带行终符（这样目标行一定存在，且末尾换行原样保留）
          const base = contents.map((content) => `${content}${eol}`).join('');
          const lines = scanLines(base);
          if (lines.length === 0) return;

          const target = pick % lines.length;
          const line = lines[target] as LineSpan;
          const next = applySplices(base, [replaceLineSplice(lines, target, replacement)]);
          const after = scanLines(next);
          expect(after.length).toBe(lines.length);

          for (let index = 0; index < lines.length; index += 1) {
            const before = lines[index] as LineSpan;
            const now = after[index] as LineSpan;
            if (index === target) {
              expect(now.content).toBe(replacement);
              expect(now.eol).toBe(before.eol);
            } else {
              // 偏移会因目标行长度变化而平移，内容与行终符不能变
              expect({ content: now.content, eol: now.eol }).toEqual({
                content: before.content,
                eol: before.eol,
              });
            }
          }

          // 字节侧：目标行之外一个字节都不能变
          expect(next.slice(0, line.start)).toBe(base.slice(0, line.start));
          expect(next.slice(line.start + replacement.length)).toBe(base.slice(line.end));
        },
      ),
      { numRuns: RUNS },
    );
  });

  it('追加行：原行不动，新行沿用原文件的 EOL 与"末尾有没有换行"', () => {
    assert(
      property(
        arbLines,
        constantFrom('\n', '\r\n'),
        array(arbContent, { minLength: 1, maxLength: 3 }),
        (contents, eol, appended) => {
          const base = contents.map((content) => `${content}${eol}`).join('');
          // 空文件没有"原文件习惯"，退回 LF
          const habit = contents.length === 0 ? '\n' : eol;
          // 原文件以换行结尾时，新行全带终符；否则最后一条非空行不带（空行必须带，不然它不存在）
          const terminateLast = contents.length > 0 || appended[appended.length - 1] === '';
          const before = scanLines(base);
          const next = applySplices(base, appendSplices(base, before, appended));
          const after = scanLines(next);

          expect(after.length).toBe(before.length + appended.length);
          for (let index = 0; index < before.length; index += 1) {
            const line = before[index] as LineSpan;
            const now = after[index] as LineSpan;
            expect({ content: now.content, eol: now.eol }).toEqual({
              content: line.content,
              eol: line.eol,
            });
          }
          for (let index = 0; index < appended.length; index += 1) {
            const line = after[before.length + index];
            const last = index === appended.length - 1;
            expect(line?.content).toBe(appended[index]);
            expect(line?.eol).toBe(last && !terminateLast ? '' : habit);
          }
          if (contents.length > 0) expect(next.endsWith(eol)).toBe(true);
        },
      ),
      { numRuns: RUNS },
    );
  });

  it('末尾没有换行的文件：追加后仍然没有末尾换行', () => {
    const base = assemble(['a', 'b', 'c'], ['\n', '\n', '']);
    const lines = scanLines(base);
    const next = applySplices(base, appendSplices(base, lines, [serializeRow([textCell('d')])]));
    expect(next).toBe('a\nb\nc\nd');
    expect(parseTsv(next).data.length).toBe(4);
  });

  it('空文件追加：写出内容（0 字节 = 0 行，所以一行必须有行终符）', () => {
    const base = '';
    const lines = scanLines(base);
    expect(applySplices(base, appendSplices(base, lines, ['a\tb']))).toBe('a\tb');
    expect(applySplices(base, appendSplices(base, lines, ['']))).toBe('\n');
    expect(parseTsv('\n').data.length).toBe(1);
  });

  it('未尾无换行时追加空行：宁可多一个行终符，也不吞一行', () => {
    const base = 'a\nb';
    const next = applySplices(base, appendSplices(base, scanLines(base), ['']));
    expect(next).toBe('a\nb\n\n');
    expect(parseTsv(next).data.length).toBe(3);
  });
});
