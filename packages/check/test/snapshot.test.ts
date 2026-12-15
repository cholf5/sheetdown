import type { CheckIssue, WorkbookIssue } from '@sheetdown/model';
import { numberCell, textCell } from '@sheetdown/model';
import { describe, expect, it } from 'vitest';
import {
  checkSnapshotData,
  composeSnapshotIssues,
  createSnapshotCheckCache,
  mergeSnapshotIssues,
  SNAPSHOT_CHECK_CODES,
  type SnapshotCheckSheet,
  updateSnapshotCheck,
} from '../src/index.js';

const text = textCell;
const num = numberCell;

const SCHEMA = `version = 1

[sheets.items]
id = { type = "int", required = true }
name = { type = "string", required = true }
rarity = { type = "enum", values = ["common"] }
hp = { type = "int", min = 0, max = 100 }
ghost = { type = "string" }

[sheets.lost]
x = { type = "string" }
`;

function sheets(): SnapshotCheckSheet[] {
  return [
    {
      dir: 'items',
      data: [
        [text('id'), text('name'), text('name'), text('hp')],
        [text('x'), text(''), text('legendary'), num('120')],
        [num('1'), text('a'), text('b'), text('c'), text('extra')],
      ],
      formulas: [
        { coordinate: { row: 2, col: 1 }, source: '=Nowhere!A1' },
        { coordinate: { row: 2, col: 2 }, source: '=B2' },
        { coordinate: { row: 2, col: 3 }, source: '=INDIRECT("A1")' },
        { coordinate: { row: 3, col: 1 }, source: '=C3' },
        { coordinate: { row: 3, col: 3 }, source: '=A3' },
      ],
    },
    {
      dir: 'other',
      data: [[text('a')], [num('1')]],
      formulas: [],
    },
  ];
}

function codes(issues: readonly { code: string }[]): string[] {
  return issues.map((issue) => issue.code);
}

describe('checkSnapshotData：一份数据，所有"数据可判"的码', () => {
  it('表头、schema、公式引用四组码都能从数据算出来', () => {
    const issues = checkSnapshotData(sheets(), SCHEMA);
    expect(codes(issues)).toEqual([
      'formula/ref-sheet-missing',
      'formula/ref-self',
      'formula/ref-unparsed',
      'formula/ref-cycle',
      'header/duplicate-column',
      'header/row-too-wide',
      'schema/unknown-sheet',
      'schema/unknown-column',
      'schema/unknown-column',
      'schema/type-mismatch',
      'schema/required',
      'schema/range',
      'schema/type-mismatch',
    ]);
    expect(SNAPSHOT_CHECK_CODES.has('formula/ref-cycle')).toBe(true);
    expect(SNAPSHOT_CHECK_CODES.has('formula/not-verified')).toBe(false);
    expect(SNAPSHOT_CHECK_CODES.has('layout/not-canonical')).toBe(false);
  });

  it('坏 schema 只给一条 schema/bad-file，与"没有 schema"区别开来', () => {
    expect(codes(checkSnapshotData(sheets(), null))).not.toContain('schema/bad-file');
    expect(codes(checkSnapshotData(sheets(), '[sheets.items\n'))).toEqual([
      'formula/ref-sheet-missing',
      'formula/ref-self',
      'formula/ref-unparsed',
      'formula/ref-cycle',
      'header/duplicate-column',
      'header/row-too-wide',
      'schema/bad-file',
    ]);
  });

  it('空表头与 enum 也能从快照报出来', () => {
    const input: SnapshotCheckSheet[] = [
      {
        dir: 'items',
        data: [
          [text('id'), text(''), text('rarity')],
          [num('1'), text('x'), text('bogus')],
        ],
        formulas: [],
      },
    ];
    const schema =
      'version = 1\n[sheets.items]\nid = { type = "int" }\nrarity = { type = "enum", values = ["ok"] }\n';
    expect(codes(checkSnapshotData(input, schema))).toEqual(['header/empty-column', 'schema/enum']);
  });
});

describe('增量缓存与全量结果一致，且只重算受影响的表', () => {
  it('全量缓存 == 一次性算完', () => {
    const input = sheets();
    const cache = updateSnapshotCheck(createSnapshotCheckCache(SCHEMA), input, {
      changedSheets: null,
      formulasChanged: true,
    });
    expect(composeSnapshotIssues(cache, input)).toEqual(checkSnapshotData(input, SCHEMA));
    expect(cache.stats.checkedSheets).toEqual(['items', 'other']);
    expect(cache.stats.formulaRecomputed).toBe(true);
  });

  it('只改一张表的值：只重算这张表，不重算公式引用', () => {
    const before = sheets();
    const cache = updateSnapshotCheck(createSnapshotCheckCache(SCHEMA), before, {
      changedSheets: null,
      formulasChanged: true,
    });

    const items = before[0] as SnapshotCheckSheet;
    const editedItems: SnapshotCheckSheet = {
      ...items,
      data: [
        items.data[0] as SnapshotCheckSheet['data'][number],
        [text('x'), text(''), text('legendary'), num('50')],
        items.data[2] as SnapshotCheckSheet['data'][number],
      ],
    };
    const after: SnapshotCheckSheet[] = [editedItems, before[1] as SnapshotCheckSheet];
    const next = updateSnapshotCheck(cache, after, {
      changedSheets: ['items'],
      formulasChanged: false,
    });

    expect(next.stats.checkedSheets).toEqual(['items']);
    expect(next.stats.formulaRecomputed).toBe(false);
    expect(composeSnapshotIssues(next, after)).toEqual(checkSnapshotData(after, SCHEMA));
    // 越界修好了：range 只剩第 3 行那条文本 hp（type-mismatch）
    expect(codes(composeSnapshotIssues(next, after))).not.toContain('schema/range');
  });

  it('公式变了：整块重算公式引用（跨表环不按表拆）', () => {
    const input = sheets();
    const cache = updateSnapshotCheck(createSnapshotCheckCache(SCHEMA), input, {
      changedSheets: null,
      formulasChanged: true,
    });
    const items = input[0] as SnapshotCheckSheet;
    const after: SnapshotCheckSheet[] = [
      { ...items, formulas: items.formulas.slice(0, 1) },
      input[1] as SnapshotCheckSheet,
    ];
    const next = updateSnapshotCheck(cache, after, {
      changedSheets: ['items'],
      formulasChanged: true,
    });
    expect(next.stats.formulaRecomputed).toBe(true);
    expect(composeSnapshotIssues(next, after)).toEqual(checkSnapshotData(after, SCHEMA));
    expect(codes(composeSnapshotIssues(next, after))).not.toContain('formula/ref-cycle');
  });
});

describe('mergeSnapshotIssues：脏的时候只留一套', () => {
  it('内存覆盖的码替换磁盘同名条目；文件级码原样保留，不重复', () => {
    const disk: CheckIssue[] = [
      {
        level: 'warn',
        code: 'formula/not-verified',
        file: 'items/formula.tsv',
        message: '公式值以 data.tsv 为准。',
      },
      {
        level: 'warn',
        code: 'schema/range',
        file: 'items/data.tsv',
        sheet: 'items',
        row: 2,
        col: 4,
        message: '磁盘上的旧消息',
      },
      {
        level: 'error',
        code: 'tsv/unknown-escape',
        file: 'items/data.tsv',
        row: 5,
        message: '坏转义',
      },
    ];
    const live: WorkbookIssue[] = [
      {
        level: 'warn',
        code: 'schema/range',
        file: 'items/data.tsv',
        sheet: 'items',
        row: 2,
        column: 4,
        message: '内存里的新消息',
      },
    ];

    const merged = mergeSnapshotIssues(disk, live);
    expect(merged).toEqual([
      {
        level: 'warn',
        code: 'schema/range',
        file: 'items/data.tsv',
        sheet: 'items',
        row: 2,
        col: 4,
        message: '内存里的新消息',
      },
      {
        level: 'warn',
        code: 'formula/not-verified',
        file: 'items/formula.tsv',
        message: '公式值以 data.tsv 为准。',
      },
      {
        level: 'error',
        code: 'tsv/unknown-escape',
        file: 'items/data.tsv',
        row: 5,
        message: '坏转义',
      },
    ]);
    expect(merged.filter((issue) => issue.code === 'schema/range')).toHaveLength(1);
  });
});
