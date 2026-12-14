import type { Cell } from '@sheetdown/model';
import { numberCell, textCell } from '@sheetdown/model';
import {
  array,
  assert,
  constantFrom,
  integer,
  oneof,
  option,
  property,
  string,
  tuple,
} from 'fast-check';
import { describe, expect, it } from 'vitest';
import { canonicalizeTsv, parseTsv, serializeTsv } from '../src/index.js';
import { normalizeRows, padRows } from './helpers.js';

const RUNS = 200;

/** 容易踩坑的字符：首尾空格、制表符、换行、反斜杠、引号。 */
const trickyChars = [' ', '\t', '\n', '\r', '\\', '"', '中', '1', '.', '-', '+'];

const arbNumberLiteral = tuple(
  constantFrom('', '-', '+'),
  integer({ min: 0, max: 99999 }),
  option(integer({ min: 0, max: 99 }), { nil: undefined }),
).map(([sign, whole, fraction]) => {
  const decimals = fraction === undefined ? '' : `.${String(fraction).padStart(2, '0')}`;
  return `${sign}${whole}${decimals}`;
});

const arbCell: import('fast-check').Arbitrary<Cell> = oneof(
  string({ maxLength: 12 }).map(textCell),
  string({ unit: constantFrom(...trickyChars), maxLength: 12 }).map(textCell),
  arbNumberLiteral.map(numberCell),
);

const arbTable = array(array(arbCell, { minLength: 1, maxLength: 4 }), { maxLength: 4 }).map(
  padRows,
);

const plain = (rows: readonly (readonly Cell[])[]): Cell[][] => rows.map((r) => [...r]);

describe('属性测试', () => {
  it('任意单元格：写出再读回与原值相同', () => {
    assert(
      property(arbCell, (cell) => {
        const { data } = parseTsv(serializeTsv([[cell]]));
        expect(data.length).toBe(1);
        expect(data[0]?.[0]).toEqual(cell);
      }),
      { numRuns: RUNS },
    );
  });

  it('任意表格：serialize → parse → 与原表相同（行末空格子不属于语义）', () => {
    assert(
      property(arbTable, (data) => {
        const reparsed = parseTsv(serializeTsv(data)).data;
        expect(plain(reparsed)).toEqual(normalizeRows(data));
      }),
      { numRuns: RUNS },
    );
  });

  it('规范形态幂等：规范化两次与一次字节相同', () => {
    assert(
      property(string({ maxLength: 40 }), (source) => {
        const once = canonicalizeTsv(source);
        if (once.text === null) return;
        expect(canonicalizeTsv(once.text).text).toBe(once.text);
      }),
      { numRuns: RUNS },
    );
  });

  it('规范化不改语义：规范化前后解析出同样的数据', () => {
    assert(
      property(string({ maxLength: 40 }), (source) => {
        const result = canonicalizeTsv(source);
        if (result.text === null) return;
        expect(plain(result.data)).toEqual(normalizeRows(parseTsv(source).data));
      }),
      { numRuns: RUNS },
    );
  });

  it('给不给文本，与有没有 error 诊断严格一致', () => {
    assert(
      property(string({ maxLength: 40 }), (source) => {
        const { text, issues } = canonicalizeTsv(source);
        expect(text === null).toBe(issues.some((issue) => issue.level === 'error'));
      }),
      { numRuns: RUNS },
    );
  });

  it('解析任何字符串都不抛异常', () => {
    assert(
      property(string({ maxLength: 60 }), (source) => {
        expect(() => parseTsv(source)).not.toThrow();
      }),
      { numRuns: RUNS },
    );
  });
});
