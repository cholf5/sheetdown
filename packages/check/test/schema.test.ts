import { numberCell, textCell } from '@sheetdown/model';
import { describe, expect, it } from 'vitest';
import {
  checkHeaderConsistency,
  checkSchemaData,
  checkSchemaSource,
  parseSchema,
  type SchemaSheetData,
} from '../src/index.js';

function sheet(dir: string, rows: (string | number)[][]): SchemaSheetData {
  return {
    dir,
    data: rows.map((row) =>
      row.map((value) => (typeof value === 'number' ? numberCell(String(value)) : textCell(value))),
    ),
  };
}

function codes(issues: readonly { code: string }[]): string[] {
  return issues.map((issue) => issue.code);
}

describe('parseSchema', () => {
  it('解析出列规则；空文件是合法空 schema', () => {
    expect(parseSchema('')).toEqual({ schema: { sheets: new Map() }, issues: [] });

    const parsed = parseSchema(`
version = 1

[sheets.items]
id = { type = "int", required = true }
hp = { type = "float", min = 0, max = 10 }
rarity = { type = "enum", values = ["common", "rare"] }
`);
    expect(parsed.issues).toEqual([]);
    const items = parsed.schema?.sheets.get('items');
    expect(items?.columns.get('id')).toEqual({ type: 'int', required: true });
    expect(items?.columns.get('hp')).toEqual({ type: 'float', required: false, min: 0, max: 10 });
    expect(items?.columns.get('rarity')).toEqual({
      type: 'enum',
      required: false,
      values: ['common', 'rare'],
    });
  });

  it('TOML 坏掉 → 一条 schema/bad-file，带行号，整个 schema 为 null', () => {
    const parsed = parseSchema('version = 1\n[sheets.items\nid = { type = "int" }\n');
    expect(parsed.schema).toBeNull();
    expect(parsed.issues).toHaveLength(1);
    expect(parsed.issues[0]).toMatchObject({
      level: 'warn',
      code: 'schema/bad-file',
      file: 'schema.toml',
    });
    expect(parsed.issues[0]?.row).toBeGreaterThan(0);
  });

  it('语义不合法 → schema/bad-file 说清字段，整个 schema 当不存在', () => {
    const cases: [string, RegExp][] = [
      ['version = 2\n', /version/u],
      ['[sheets.items]\nid = { type = "date" }\n', /type/u],
      ['[sheets.items]\nid = { type = "string", nope = 1 }\n', /nope/u],
      ['[sheets.items]\nid = { type = "enum" }\n', /values/u],
      ['[sheets.items]\nid = { type = "string", min = 0 }\n', /min/u],
      ['[sheets.items]\nid = { type = "int", min = 5, max = 1 }\n', /min/u],
      ['[sheets.items]\nid = { type = "string", required = "yes" }\n', /required/u],
      ['unknown = 1\n', /unknown/u],
    ];
    for (const [source, pattern] of cases) {
      const parsed = parseSchema(source);
      expect(parsed.schema, source).toBeNull();
      expect(parsed.issues, source).toHaveLength(1);
      expect(parsed.issues[0]?.code, source).toBe('schema/bad-file');
      expect(parsed.issues[0]?.message, source).toMatch(pattern);
    }
  });
});

describe('五种列类型', () => {
  const source = `
[sheets.items]
s = { type = "string" }
i = { type = "int" }
f = { type = "float" }
b = { type = "bool" }
e = { type = "enum", values = ["common", "rare", "epic"] }
`;
  const parsed = parseSchema(source);
  const schema = parsed.schema;

  it('全部合法 → 零诊断', () => {
    expect(schema).not.toBeNull();
    const issues = checkSchemaData(schema as NonNullable<typeof schema>, [
      sheet('items', [
        ['s', 'i', 'f', 'b', 'e'],
        ['hello', 42, 1.5, 'true', 'common'],
        ['007', -3, 2, 'false', 'epic'],
      ]),
    ]);
    expect(issues).toEqual([]);
  });

  it('string 不接受数字格；int 不接受小数 / 文本；float 不接受文本；bool 只认 true/false', () => {
    const issues = checkSchemaData(schema as NonNullable<typeof schema>, [
      sheet('items', [
        ['s', 'i', 'f', 'b', 'e'],
        [123, 'abc', 'xyz', 'yes', 'legendary'],
        ['ok', 1.5, 3, 'TRUE', 'common'],
      ]),
    ]);
    expect(issues.map((issue) => [issue.code, issue.row, issue.column])).toEqual([
      ['schema/type-mismatch', 2, 1],
      ['schema/type-mismatch', 2, 2],
      ['schema/type-mismatch', 2, 3],
      ['schema/type-mismatch', 2, 4],
      ['schema/enum', 2, 5],
      ['schema/type-mismatch', 3, 2],
      ['schema/type-mismatch', 3, 4],
    ]);
    expect(issues[0]?.message).toMatch(/items!A2：s 的值 123 类型不对（期望 string/u);
    expect(issues[4]?.message).toBe('items!E2：e 的值 “legendary” 不在枚举 common/rare/epic 里。');
  });

  it('message 形状：列名 + 行号 + 值 + 期望（可直接照着改）', () => {
    const issues = checkSchemaData(schema as NonNullable<typeof schema>, [
      sheet('items', [
        ['s', 'i', 'f', 'b', 'e'],
        [123, 1.5, 'x', 1, 'bad'],
      ]),
    ]);
    expect(issues.find((issue) => issue.code === 'schema/enum')?.message).toBe(
      'items!E2：e 的值 “bad” 不在枚举 common/rare/epic 里。',
    );
    expect(issues.find((issue) => issue.column === 2)?.message).toMatch(
      /items!B2：i 的值 1\.5 类型不对（期望 int/u,
    );
  });
});

describe('required / 范围 / 未知列 / 未知表', () => {
  const schema = parseSchema(`
[sheets.items]
id = { type = "int", required = true }
hp = { type = "int", required = true, min = 0, max = 100 }
rate = { type = "float", min = 0, max = 1 }
`).schema as NonNullable<ReturnType<typeof parseSchema>['schema']>;
  const schemaWithGhost = parseSchema(`
[sheets.items]
id = { type = "int", required = true }
hp = { type = "int", required = true, min = 0, max = 100 }
rate = { type = "float", min = 0, max = 1 }
ghost = { type = "string" }

[sheets.missing]
x = { type = "string" }
`).schema as NonNullable<ReturnType<typeof parseSchema>['schema']>;

  it('required：空文本、纯空白、短行缺列都算空；非必填列空着不报', () => {
    const issues = checkSchemaData(schema, [
      sheet('items', [['id', 'hp', 'rate'], ['', 10, ''], ['   ', 11, ''], []]),
    ]);
    // 第 4 行是空行（解析后补齐 3 个空单元格）：id / hp 都缺
    expect(issues.map((issue) => [issue.code, issue.row, issue.column])).toEqual([
      ['schema/required', 2, 1],
      ['schema/required', 3, 1],
      ['schema/required', 4, 1],
      ['schema/required', 4, 2],
    ]);
    expect(issues[0]?.message).toBe('items!A2：id 是必填列，不能为空。');
    expect(issues[0]).toMatchObject({ file: 'items/data.tsv', sheet: 'items', level: 'warn' });
  });

  it('min / max：闭区间，前后越界都报；类型不匹配时不叠范围', () => {
    const issues = checkSchemaData(schema, [
      sheet('items', [
        ['id', 'hp', 'rate'],
        [1, -5, 0],
        [2, 101, 1],
        [3, 100, 1.0001],
        [4, 'oops', -0.1],
      ]),
    ]);
    expect(issues.map((issue) => [issue.code, issue.row, issue.column])).toEqual([
      ['schema/range', 2, 2],
      ['schema/range', 3, 2],
      ['schema/range', 4, 3],
      ['schema/type-mismatch', 5, 2],
      ['schema/range', 5, 3],
    ]);
    expect(issues[0]?.message).toBe('items!B2：hp 的值 -5 超出范围（应 0..100）。');
    expect(issues[2]?.message).toBe('items!C4：rate 的值 1.0001 超出范围（应 0..1）。');
  });

  it('未知列与未知表各报一条，跳转目标是表头行', () => {
    const issues = checkSchemaData(schemaWithGhost, [
      sheet('items', [
        ['id', 'hp', 'rate'],
        [1, 2, 0.5],
      ]),
    ]);
    expect(codes(issues)).toEqual(['schema/unknown-sheet', 'schema/unknown-column']);
    expect(issues[0]).toMatchObject({ code: 'schema/unknown-sheet', file: 'schema.toml' });
    expect(issues[0]?.message).toMatch(/missing/u);
    expect(issues[1]).toMatchObject({
      code: 'schema/unknown-column',
      file: 'schema.toml',
      sheet: 'items',
      row: 1,
      column: 1,
    });
    expect(issues[1]?.message).toMatch(/ghost/u);
  });

  it('schema 没提到的列不校验（默认宽容）', () => {
    const permissive = parseSchema('[sheets.items]\nid = { type = "int" }\n').schema;
    const issues = checkSchemaData(permissive as NonNullable<typeof permissive>, [
      sheet('items', [
        ['id', 'anything'],
        [1, 'whatever'],
        [2, ''],
      ]),
    ]);
    expect(issues).toEqual([]);
  });
});

describe('表头一致性（不依赖 schema）', () => {
  it('无 schema 时只跑表头检查；表头正常的表零诊断（回归）', () => {
    expect(
      checkSchemaSource(null, [
        sheet('items', [
          ['id', 'name'],
          [1, '史莱姆'],
        ]),
      ]),
    ).toEqual([]);
  });

  it('重复列名 → header/duplicate-column，指向后出现的那一列', () => {
    const issues = checkHeaderConsistency([
      sheet('items', [
        ['id', 'name', 'id'],
        [1, 'a', 2],
      ]),
    ]);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      level: 'warn',
      code: 'header/duplicate-column',
      file: 'items/data.tsv',
      sheet: 'items',
      row: 1,
      column: 3,
    });
    expect(issues[0]?.message).toBe('items!C1：表头列名 “id” 与第 1 列重名。');
  });

  it('空表头（含纯空白）→ header/empty-column', () => {
    const issues = checkHeaderConsistency([
      sheet('items', [
        ['id', '   ', 'hp'],
        [1, 'x', 2],
      ]),
    ]);
    expect(issues.map((issue) => [issue.code, issue.row, issue.column])).toEqual([
      ['header/empty-column', 1, 2],
    ]);
    expect(issues[0]?.message).toEqual('items!B1：表头列名为空。');
  });

  it('某行比表头宽 → header/row-too-wide，指向多出来的第一列', () => {
    const issues = checkHeaderConsistency([
      sheet('items', [
        ['id', 'name'],
        [1, 'a', 'extra', 3],
        [2, 'b'],
      ]),
    ]);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      code: 'header/row-too-wide',
      file: 'items/data.tsv',
      sheet: 'items',
      row: 2,
      column: 3,
    });
    expect(issues[0]?.message).toMatch(/items!C2/u);
  });

  it('行末空单元格不算超宽（与 spec 02 §3 等价）', () => {
    const issues = checkHeaderConsistency([
      sheet('items', [
        ['id', 'name'],
        [1, 'a', ''],
      ]),
    ]);
    expect(issues).toEqual([]);
  });

  it('坏 schema 时仍然只报表头问题 + 一条 schema/bad-file', () => {
    const issues = checkSchemaSource('version = 1\n[sheets.items\n', [
      sheet('items', [
        ['id', 'id'],
        [1, 2],
      ]),
    ]);
    expect(codes(issues)).toEqual(['header/duplicate-column', 'schema/bad-file']);
  });
});
