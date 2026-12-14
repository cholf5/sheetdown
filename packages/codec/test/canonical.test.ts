import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { canonicalizeTsv, isCanonicalTsv, parseTsv } from '../src/index.js';
import { normalizeRows, text } from './helpers.js';

const read = (name: string): string =>
  readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), 'utf8');

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

const fixtures = [
  {
    name: 'bom',
    canonicalSha256: '7dee9f8576f7dfe39316d6fe91d10f0883935a93a556797b97a10f19ccbc8c85',
    codes: ['file/bom'],
  },
  {
    name: 'crlf',
    canonicalSha256: '5954573974458e20cc7caebabb351884ff995bef0e08fb062f0012833c205b05',
    codes: [],
  },
  {
    name: 'escapes',
    canonicalSha256: 'f738b1f9b3c00fbecc518dbb17246a3831eebee9d90d9a3ca1a8b09553b80781',
    codes: [],
  },
  {
    name: 'ragged',
    canonicalSha256: '28a3090a856ffb66ae58bdd652fdb95e3d22df4ed416fd7691b1d94b10a5a0b3',
    codes: [],
  },
];

describe('黄金用例', () => {
  for (const fixture of fixtures) {
    describe(fixture.name, () => {
      const input = read(`${fixture.name}/in.tsv`);
      const expected = read(`${fixture.name}/out.tsv`);

      it('写出规范形态与期望字节一致', () => {
        const { text } = canonicalizeTsv(input);
        expect(text).toBe(expected);
        if (text === null) throw new Error('黄金用例不应产生 error 诊断');
        expect(sha256(text)).toBe(fixture.canonicalSha256);
      });

      it('期望输出本身已经是规范形态', () => {
        expect(isCanonicalTsv(expected)).toBe(true);
        expect(sha256(expected)).toBe(fixture.canonicalSha256);
      });

      it('输入不是规范形态（否则这条用例没有意义）', () => {
        expect(isCanonicalTsv(input)).toBe(false);
      });

      it('规范化不改语义：输入与输出解析出同样的数据', () => {
        expect(normalizeRows(parseTsv(expected).data)).toEqual(normalizeRows(parseTsv(input).data));
      });

      it('诊断码符合预期', () => {
        expect(parseTsv(input).issues.map((issue) => issue.code)).toEqual([...fixture.codes]);
      });
    });
  }
});

describe('错误输入不产出规范文本', () => {
  it('未知转义与结尾孤立反斜杠都是 error，且 text 为 null', () => {
    const source = 'a\tb\\q\nc\td\\\n';
    const result = canonicalizeTsv(source);
    expect(result.text).toBeNull();
    expect(result.issues.map((issue) => issue.code)).toEqual([
      'tsv/unknown-escape',
      'tsv/lone-escape',
    ]);
    expect(result.issues.every((issue) => issue.level === 'error')).toBe(true);
    expect(isCanonicalTsv(source)).toBe(false);
  });

  it('出错时数据仍然解析出来，供界面展示与修复', () => {
    expect(parseTsv('a\tb\\q\n').data).toEqual([[text('a'), text('b\\q')]]);
  });

  it('只有 warn（BOM）时照常产出规范文本', () => {
    const result = canonicalizeTsv('\uFEFFa\n');
    expect(result.text).toBe('a\n');
    expect(result.issues[0]?.code).toBe('file/bom');
  });
});
