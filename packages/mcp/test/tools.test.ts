import { describe, expect, it } from 'vitest';
import { type McpSession, openMcpSession, type ToolOutcome } from '../src/index.js';
import { BOOK, baseFiles, memoryStorage, storageText } from './helpers.js';

type Payload = Record<string, unknown>;

interface Problem {
  code: string;
  message: string;
  sheet?: string;
  row?: number;
  col?: number;
}

async function open(
  files: Record<string, string> = baseFiles(),
  allowWrite = true,
): Promise<{ session: McpSession; storage: ReturnType<typeof memoryStorage> }> {
  const prepared = Object.fromEntries(
    Object.entries(files).map(([key, value]) => [
      key.includes('/') ? key : `${BOOK}/${key}`,
      value,
    ]),
  );
  const storage = memoryStorage(prepared);
  const session = await openMcpSession({ dir: BOOK, allowWrite, storage });
  return { session, storage };
}

function problemsOf(outcome: ToolOutcome): Problem[] {
  return outcome.payload.problems as Problem[];
}

const WRITE_TOOLS = [
  'set_cells',
  'set_formula',
  'clear_cells',
  'append_rows',
  'insert_rows',
  'delete_rows',
  'insert_cols',
  'delete_cols',
  'create_sheet',
  'rename_sheet',
  'delete_sheet',
  'review_changes',
  'save',
] as const;

const READ_TOOLS = ['list_sheets', 'read_range', 'get_schema', 'check_workbook'] as const;

describe('工具清单与只读模式', () => {
  it('只读模式只暴露 4 个读工具；写工具一律被拒（mcp/read-only）', async () => {
    const { session } = await open(baseFiles(), false);
    expect(session.listTools().map((tool) => tool.name)).toEqual([...READ_TOOLS]);
    for (const tool of session.listTools()) {
      expect(tool.description).toContain('A1');
    }
    for (const name of WRITE_TOOLS) {
      const outcome = await session.callTool(name, {});
      expect(outcome.isError).toBe(true);
      expect(problemsOf(outcome)[0]?.code).toBe('mcp/read-only');
    }
  });

  it('读写模式暴露全部 17 个工具，描述都写明 A1 口径', async () => {
    const { session } = await open(baseFiles(), true);
    const names = session.listTools().map((tool) => tool.name);
    expect(names).toHaveLength(17);
    expect([...names].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    for (const tool of session.listTools()) {
      expect(tool.description).toContain('A1');
      expect(tool.inputSchema.type).toBe('object');
    }
  });
});

describe('只读工具', () => {
  it('list_sheets：目录名、显示名、行列范围、hasMeta', async () => {
    const { session } = await open();
    const outcome = await session.callTool('list_sheets', {});
    expect(outcome.isError).toBe(false);
    const p = outcome.payload as Payload;
    expect(p.ok).toBe(true);
    expect(p.dirty).toBe(false);
    const sheets = p.sheets as Payload[];
    expect(sheets.map((s) => s.dir)).toEqual(['items', 'notes']);
    expect(sheets[0]).toEqual({
      dir: 'items',
      name: '物品',
      rows: 3,
      cols: 3,
      range: 'A1:C3',
      hasMeta: true,
    });
    expect(sheets[1]).toEqual({
      dir: 'notes',
      name: 'notes',
      rows: 2,
      cols: 2,
      range: 'A1:B2',
      hasMeta: false,
    });
  });

  it('read_range：矩形范围、跨表、公式夹带缓存值与 valueIsCached', async () => {
    const { session } = await open();
    const outcome = await session.callTool('read_range', {
      sheet: 'items',
      range: 'A1:C2',
    });
    expect(outcome.isError).toBe(false);
    const p = outcome.payload as Payload;
    expect(p.sheet).toBe('items');
    expect(p.range).toBe('A1:C2');
    expect(p.rows).toBe(2);
    expect(p.cols).toBe(3);
    const cells = p.cells as Payload[][];
    expect(cells[0]?.[0]).toEqual({ coord: 'A1', type: 'text', value: 'id' });
    expect(cells[1]?.[1]).toEqual({ coord: 'B2', type: 'text', value: '史莱姆' });
    expect(cells[1]?.[2]).toEqual({
      coord: 'C2',
      type: 'number',
      value: '30',
      formula: '=A2*2',
      valueIsCached: true,
    });
    expect(String(p.note)).toContain('缓存值');

    const cross = await session.callTool('read_range', { range: 'notes!A1:B2' });
    expect(cross.isError).toBe(false);
    expect((cross.payload as Payload).sheet).toBe('notes');
  });

  it('read_range：非法 A1、颠倒、越界、缺 sheet、跨表前缀冲突都拒绝', async () => {
    const { session } = await open();
    const invalid = await session.callTool('read_range', { sheet: 'items', range: '1A' });
    expect(invalid.isError).toBe(true);
    expect(problemsOf(invalid)[0]?.code).toBe('mcp/invalid-a1');

    const reversed = await session.callTool('read_range', { sheet: 'items', range: 'C3:A1' });
    expect(reversed.isError).toBe(true);
    expect(problemsOf(reversed)[0]?.code).toBe('mcp/invalid-a1');

    const over = await session.callTool('read_range', { sheet: 'items', range: 'A1:D10' });
    expect(over.isError).toBe(true);
    expect(problemsOf(over)[0]?.code).toBe('mcp/out-of-range');

    const excelLimit = await session.callTool('read_range', { sheet: 'items', range: 'XFE1' });
    expect(excelLimit.isError).toBe(true);
    expect(problemsOf(excelLimit)[0]?.code).toBe('mcp/out-of-range');

    const missing = await session.callTool('read_range', { sheet: 'nope', range: 'A1' });
    expect(missing.isError).toBe(true);
    expect(problemsOf(missing)[0]?.code).toBe('mcp/sheet-not-found');

    const mismatch = await session.callTool('read_range', { sheet: 'notes', range: 'items!A1' });
    expect(mismatch.isError).toBe(true);
    expect(problemsOf(mismatch)[0]?.code).toBe('mcp/bad-argument');
  });

  it('get_schema：没有 / 合法 / 坏文件', async () => {
    const none = await open();
    const missing = await none.session.callTool('get_schema', {});
    expect(missing.isError).toBe(false);
    expect(missing.payload.present).toBe(false);

    const valid = await open(
      baseFiles({
        'schema.toml':
          'version = 1\n\n[sheets.items]\nhp = { type = "int", min = 0, max = 100 }\nname = { type = "string", required = true }\n',
      }),
    );
    const got = await valid.session.callTool('get_schema', {});
    expect(got.isError).toBe(false);
    const p = got.payload as Payload;
    expect(p.present).toBe(true);
    expect(p.valid).toBe(true);
    expect(String(p.source)).toContain('[sheets.items]');
    const schema = p.schema as { sheets: Record<string, { columns: Record<string, unknown> }> };
    expect(schema.sheets.items?.columns.hp).toEqual({
      type: 'int',
      required: false,
      min: 0,
      max: 100,
    });

    const bad = await open(baseFiles({ 'schema.toml': 'version = 9\n' }));
    const gotBad = await bad.session.callTool('get_schema', {});
    expect(gotBad.payload.valid).toBe(false);
    expect(gotBad.payload.schema).toBeNull();
    const issues = gotBad.payload.issues as Problem[];
    expect(issues[0]?.code).toBe('schema/bad-file');
  });

  it('check_workbook：带可定位的 sheet/row/col 与 A1；有未保存改动时检查 pending', async () => {
    const files = baseFiles({
      'items/data.tsv': 'id\tname\thp\n1\t史莱姆\t300\n',
      'schema.toml': 'version = 1\n\n[sheets.items]\nhp = { type = "int", min = 0, max = 100 }\n',
    });
    const { session } = await open(files);
    const outcome = await session.callTool('check_workbook', {});
    expect(outcome.isError).toBe(false);
    const p = outcome.payload as Payload;
    expect(p.source).toBe('disk');
    const issues = p.issues as (Problem & { level: string; a1?: string })[];
    const range = issues.find((issue) => issue.code === 'schema/range');
    expect(range).toMatchObject({
      level: 'warn',
      sheet: 'items',
      row: 2,
      col: 3,
      a1: 'items!C2',
    });

    await session.callTool('set_cells', { sheet: 'items', range: 'B2', values: '改名' });
    const pending = await session.callTool('check_workbook', {});
    expect(pending.payload.source).toBe('pending');
    expect((pending.payload.summary as Payload).warnings).toBeGreaterThan(0);
  });
});

describe('写工具成功路径', () => {
  it('set_cells：矩形块、文本/数字/空/显式字面量；只改内存不写盘', async () => {
    const { session, storage } = await open();
    const before = await storageText(storage, 'items/data.tsv');
    const outcome = await session.callTool('set_cells', {
      sheet: 'items',
      range: 'A2:C2',
      values: [['7', 3, { type: 'number', value: '1.50' }]],
    });
    expect(outcome.isError).toBe(false);
    expect(outcome.payload).toMatchObject({
      ok: true,
      revision: 1,
      dirty: true,
      sheet: 'items',
      range: 'A2:C2',
    });
    expect(await storageText(storage, 'items/data.tsv')).toBe(before);

    const read = await session.callTool('read_range', { sheet: 'items', range: 'A2:C2' });
    const cells = (read.payload as Payload).cells as Payload[][];
    expect(cells[0]?.[0]).toMatchObject({ type: 'text', value: '7' });
    expect(cells[0]?.[1]).toMatchObject({ type: 'number', value: '3' });
    expect(cells[0]?.[2]).toMatchObject({
      type: 'number',
      value: '1.50',
      formula: '=A2*2',
      valueIsCached: true,
    });

    const scalar = await session.callTool('set_cells', {
      sheet: 'items',
      range: 'B2',
      values: '史莱姆改',
    });
    expect(scalar.isError).toBe(false);
    const cleared = await session.callTool('set_cells', {
      sheet: 'items',
      range: 'B3',
      values: null,
    });
    expect(cleared.isError).toBe(false);
    const readB3 = await session.callTool('read_range', { sheet: 'items', range: 'B3' });
    expect(((readB3.payload as Payload).cells as Payload[][])[0]?.[0]).toEqual({
      coord: 'B3',
      type: 'text',
      value: '',
    });
  });

  it('set_formula / clear_cells', async () => {
    const { session, storage } = await open();
    const formula = await session.callTool('set_formula', {
      sheet: 'items',
      cell: 'A3',
      formula: '=SUM(A2:B2)',
    });
    expect(formula.isError).toBe(false);
    expect(formula.payload).toMatchObject({ ok: true, sheet: 'items', cell: 'A3' });
    const read = await session.callTool('read_range', { sheet: 'items', range: 'A3' });
    expect(((read.payload as Payload).cells as Payload[][])[0]?.[0]).toMatchObject({
      coord: 'A3',
      formula: '=SUM(A2:B2)',
      valueIsCached: true,
    });

    const clear = await session.callTool('clear_cells', { sheet: 'items', range: 'C2' });
    expect(clear.isError).toBe(false);
    expect(clear.payload.range).toBe('C2');
    const after = await session.callTool('read_range', { sheet: 'items', range: 'C2' });
    const cell = ((after.payload as Payload).cells as Payload[][])[0]?.[0];
    expect(cell).toEqual({ coord: 'C2', type: 'text', value: '' });
    expect((cell as Payload).formula).toBeUndefined();

    const saved = await session.callTool('save', {});
    expect(saved.isError).toBe(false);
    expect(saved.payload.written).toEqual(['items/data.tsv', 'items/formula.tsv']);
    expect(await storageText(storage, 'items/formula.tsv')).toBe('A3\t=SUM(A2:B2)\n');
  });

  it('append_rows / insert_rows / delete_rows（含重映射）', async () => {
    const { session } = await open();
    const appended = await session.callTool('append_rows', { sheet: 'items', count: 2 });
    expect(appended.isError).toBe(false);
    expect(appended.payload).toMatchObject({ sheet: 'items', count: 2 });
    let sheets = (await session.callTool('list_sheets', {})).payload.sheets as Payload[];
    expect(sheets[0]).toMatchObject({ dir: 'items', rows: 5, cols: 3 });

    const inserted = await session.callTool('insert_rows', { sheet: 'items', at: 'A2', count: 1 });
    expect(inserted.isError).toBe(false);
    expect(inserted.payload).toMatchObject({ sheet: 'items', atRow: 2, count: 1 });
    // 原第 2 行下移到第 3 行；公式 C2 的坐标与引用一起下移。
    const row3 = await session.callTool('read_range', { sheet: 'items', range: 'B3' });
    expect(((row3.payload as Payload).cells as Payload[][])[0]?.[0]).toMatchObject({
      value: '史莱姆',
    });
    const formula = await session.callTool('read_range', { sheet: 'items', range: 'C3' });
    expect(((formula.payload as Payload).cells as Payload[][])[0]?.[0]).toMatchObject({
      formula: '=A3*2',
      valueIsCached: true,
    });

    const deleted = await session.callTool('delete_rows', { range: '3:3', sheet: 'items' });
    expect(deleted.isError).toBe(false);
    expect(deleted.payload).toMatchObject({ sheet: 'items', fromRow: 3, toRow: 3, count: 1 });
    sheets = (await session.callTool('list_sheets', {})).payload.sheets as Payload[];
    expect(sheets[0]).toMatchObject({ rows: 5 });
  });

  it('insert_cols / delete_cols（含重映射）', async () => {
    const { session } = await open();
    const inserted = await session.callTool('insert_cols', { sheet: 'items', at: 'B1', count: 1 });
    expect(inserted.isError).toBe(false);
    expect(inserted.payload).toMatchObject({ sheet: 'items', atColumn: 'B', count: 1 });
    const header = await session.callTool('read_range', { sheet: 'items', range: 'A1:D1' });
    expect(
      ((header.payload as Payload).cells as Payload[][])[0]?.map((cell) => cell.value),
    ).toEqual(['id', '', 'name', 'hp']);
    const shifted = await session.callTool('read_range', { sheet: 'items', range: 'D2' });
    expect(((shifted.payload as Payload).cells as Payload[][])[0]?.[0]).toMatchObject({
      formula: '=A2*2',
      valueIsCached: true,
    });

    const deleted = await session.callTool('delete_cols', { sheet: 'items', range: 'B' });
    expect(deleted.isError).toBe(false);
    expect(deleted.payload).toMatchObject({
      sheet: 'items',
      fromColumn: 'B',
      toColumn: 'B',
      count: 1,
    });
  });

  it('create_sheet / rename_sheet / delete_sheet', async () => {
    const files = baseFiles({ 'notes/formula.tsv': 'A2\t=items!A2\n' });
    const { session, storage } = await open(files);

    const created = await session.callTool('create_sheet', { sheet: 'newsheet' });
    expect(created.isError).toBe(false);
    let sheets = (await session.callTool('list_sheets', {})).payload.sheets as Payload[];
    expect(sheets.find((s) => s.dir === 'newsheet')).toMatchObject({
      rows: 0,
      cols: 0,
      range: null,
      hasMeta: false,
    });

    const renamed = await session.callTool('rename_sheet', { sheet: 'items', to: 'goods' });
    expect(renamed.isError).toBe(false);
    expect(renamed.payload.sheet).toBe('items');
    expect(renamed.payload.to).toBe('goods');
    expect((renamed.payload.warnings as string[]).join('')).toContain('items');
    sheets = (await session.callTool('list_sheets', {})).payload.sheets as Payload[];
    expect(sheets.map((s) => s.dir)).toEqual(['goods', 'newsheet', 'notes']);
    expect(sheets.find((s) => s.dir === 'goods')?.name).toBe('goods');

    const deleted = await session.callTool('delete_sheet', { sheet: 'notes' });
    expect(deleted.isError).toBe(false);
    sheets = (await session.callTool('list_sheets', {})).payload.sheets as Payload[];
    expect(sheets.map((s) => s.dir)).toEqual(['goods', 'newsheet']);

    const saved = await session.callTool('save', {});
    expect(saved.isError).toBe(false);
    expect(saved.payload.written).toContain('newsheet/data.tsv');
    expect(saved.payload.written).toContain('goods/meta.toml');
    const applied = saved.payload.applied as string[];
    expect(applied).toContain('rename items -> goods');
    expect(applied.some((step) => step.startsWith('trash notes -> .trash/notes-'))).toBe(true);
    expect(await storageText(storage, 'newsheet/data.tsv')).toBe('');
    expect(await storageText(storage, 'items/data.tsv')).toBeNull();
    expect(await storageText(storage, 'goods/data.tsv')).toBe(
      'id\tname\thp\n1\t史莱姆\t30\n2\t哥布林\t50\n',
    );
    const trash = await storage.listDir(`${BOOK}/.trash`);
    expect(trash.some((entry) => entry.name.startsWith('notes-'))).toBe(true);
    expect(await storageText(storage, 'goods/meta.toml')).toContain('name = "goods"');
  });

  it('review_changes：复用审阅模型并附 A1；保存后归零', async () => {
    const { session } = await open();
    const clean = await session.callTool('review_changes', {});
    expect(clean.isError).toBe(false);
    expect(clean.payload.total).toBe(0);
    expect(clean.payload.dirty).toBe(false);

    await session.callTool('set_cells', { sheet: 'items', range: 'B2', values: '史莱姆改' });
    const review = await session.callTool('review_changes', {});
    expect(review.isError).toBe(false);
    const p = review.payload as Payload;
    expect(p.dirty).toBe(true);
    expect(p.total).toBeGreaterThan(0);
    expect(p.limit).toBe(500);
    const sheets = p.sheets as { sheet: string; files: { file: string; changes: Payload[] }[] }[];
    const items = sheets.find((sheet) => sheet.sheet === 'items');
    const data = items?.files.find((file) => file.file === 'data.tsv');
    expect(data?.changes[0]).toMatchObject({
      kind: 'cell-modified',
      row: 1,
      column: 'B',
      a1: 'B2',
      oldValue: '史莱姆',
      newValue: '史莱姆改',
    });

    await session.callTool('save', {});
    const after = await session.callTool('review_changes', {});
    expect(after.payload.total).toBe(0);
    expect(after.payload.dirty).toBe(false);
  });

  it('save：写入并列出写的文件；无改动再存是空列表', async () => {
    const { session, storage } = await open();
    await session.callTool('set_cells', {
      sheet: 'items',
      range: 'B2',
      values: [['史莱姆改']],
    });
    const saved = await session.callTool('save', {});
    expect(saved.isError).toBe(false);
    expect(saved.payload).toMatchObject({ ok: true, dirty: false });
    expect(saved.payload.written).toEqual(['items/data.tsv']);
    expect(await storageText(storage, 'items/data.tsv')).toBe(
      'id\tname\thp\n1\t史莱姆改\t30\n2\t哥布林\t50\n',
    );

    const again = await session.callTool('save', {});
    expect(again.isError).toBe(false);
    expect(again.payload.written).toEqual([]);
  });
});

describe('写工具拒单路径（Document problems 原样返回）', () => {
  it('set_cells：非法 A1 / 越界 / 形状不符 / Document 拒单带坐标', async () => {
    const { session } = await open();
    const invalid = await session.callTool('set_cells', {
      sheet: 'items',
      range: 'B',
      values: [[1]],
    });
    expect(invalid.isError).toBe(true);
    expect(problemsOf(invalid)[0]?.code).toBe('mcp/invalid-a1');

    const over = await session.callTool('set_cells', {
      sheet: 'items',
      range: 'XFE1',
      values: [[1]],
    });
    expect(over.isError).toBe(true);
    expect(problemsOf(over)[0]?.code).toBe('mcp/out-of-range');

    const shape = await session.callTool('set_cells', {
      sheet: 'items',
      range: 'A1:B2',
      values: [['x']],
    });
    expect(shape.isError).toBe(true);
    expect(problemsOf(shape)[0]?.code).toBe('mcp/bad-argument');

    const badValue = await session.callTool('set_cells', {
      sheet: 'items',
      range: 'B2',
      values: [[{ type: 'number', value: 'abc' }]],
    });
    expect(badValue.isError).toBe(true);
    expect(problemsOf(badValue)[0]).toMatchObject({
      code: 'transaction/bad-cell',
      sheet: 'items',
      row: 1,
      col: 1,
    });
    expect(problemsOf(badValue)[0]?.message).toContain('数字字面量');
  });

  it('set_formula：非法坐标、缺 =、不存在的 sheet', async () => {
    const { session } = await open();
    const badCell = await session.callTool('set_formula', {
      sheet: 'items',
      cell: 'A1:B2',
      formula: '=1',
    });
    expect(badCell.isError).toBe(true);
    expect(problemsOf(badCell)[0]?.code).toBe('mcp/invalid-a1');

    const noEquals = await session.callTool('set_formula', {
      sheet: 'items',
      cell: 'A3',
      formula: '1+2',
    });
    expect(noEquals.isError).toBe(true);
    expect(problemsOf(noEquals)[0]).toMatchObject({
      code: 'transaction/bad-formula',
      sheet: 'items',
    });
    expect(problemsOf(noEquals)[0]?.message).toContain('必须以 = 开头');

    const missing = await session.callTool('set_formula', {
      cell: 'missing!A1',
      formula: '=1',
    });
    expect(missing.isError).toBe(true);
    expect(problemsOf(missing)[0]?.code).toBe('transaction/sheet-not-found');
  });

  it('delete_rows：删除被公式引用的行整笔拒绝，状态不变', async () => {
    const { session } = await open(baseFiles({ 'items/formula.tsv': 'C3\t=A2*2\n' }));
    const before = (await session.callTool('list_sheets', {})).payload.revision;
    const outcome = await session.callTool('delete_rows', { sheet: 'items', range: '2' });
    expect(outcome.isError).toBe(true);
    const problem = problemsOf(outcome)[0];
    expect(problem?.code).toBe('transaction/bad-formula');
    expect(problem?.message).toContain('删除行被公式引用');
    expect(problem?.message).toContain('items!C3');
    expect(problem?.message).toContain('=A2*2');
    expect(problem?.message).toContain('A2');

    expect((await session.callTool('list_sheets', {})).payload.revision).toBe(before);
    const read = await session.callTool('read_range', { sheet: 'items', range: 'A2' });
    expect(((read.payload as Payload).cells as Payload[][])[0]?.[0]).toMatchObject({ value: '1' });
  });

  it('delete_cols：删除被公式引用的列整笔拒绝；越界原样返回', async () => {
    const { session } = await open();
    const outcome = await session.callTool('delete_cols', { sheet: 'items', range: 'A' });
    expect(outcome.isError).toBe(true);
    const problem = problemsOf(outcome)[0];
    expect(problem?.code).toBe('transaction/bad-formula');
    expect(problem?.message).toContain('删除列被公式引用');
    expect(problem?.message).toContain('items!C2');
    expect(problem?.message).toContain('=A2*2');

    const outOfRange = await session.callTool('delete_cols', { sheet: 'items', range: 'D' });
    expect(outOfRange.isError).toBe(true);
    expect(problemsOf(outOfRange)[0]?.code).toBe('transaction/out-of-range');
  });

  it('insert_rows / insert_cols：越界与表尾插列原样返回 Document problems', async () => {
    const { session } = await open();
    const rowOver = await session.callTool('insert_rows', { sheet: 'items', at: 'A99', count: 1 });
    expect(rowOver.isError).toBe(true);
    expect(problemsOf(rowOver)[0]?.code).toBe('transaction/out-of-range');

    const badAnchor = await session.callTool('insert_rows', { sheet: 'items', at: 'nope' });
    expect(badAnchor.isError).toBe(true);
    expect(problemsOf(badAnchor)[0]?.code).toBe('mcp/invalid-a1');

    const tail = await session.callTool('insert_cols', { sheet: 'items', at: 'D1', count: 1 });
    expect(tail.isError).toBe(true);
    const problem = problemsOf(tail)[0];
    expect(problem?.code).toBe('transaction/out-of-range');
    expect(problem?.message).toContain('末尾加列');
  });

  it('append_rows：count 不合法原样返回 Document problem', async () => {
    const { session } = await open();
    const outcome = await session.callTool('append_rows', { sheet: 'items', count: 0 });
    expect(outcome.isError).toBe(true);
    expect(problemsOf(outcome)[0]?.code).toBe('transaction/bad-op');
    expect(problemsOf(outcome)[0]?.message).toContain('rows.append');
  });

  it('sheet 结构操作：重名 / 非法名 / 不存在的 sheet', async () => {
    const { session } = await open();
    const duplicate = await session.callTool('create_sheet', { sheet: 'items' });
    expect(duplicate.isError).toBe(true);
    expect(problemsOf(duplicate)[0]?.code).toBe('save/dir-taken');

    const illegal = await session.callTool('create_sheet', { sheet: '../outside' });
    expect(illegal.isError).toBe(true);
    expect(problemsOf(illegal)[0]?.code).toBe('save/path-outside');

    const renameMissing = await session.callTool('rename_sheet', { sheet: 'nope', to: 'x' });
    expect(renameMissing.isError).toBe(true);
    expect(problemsOf(renameMissing)[0]?.code).toBe('transaction/sheet-not-found');

    const deleteMissing = await session.callTool('delete_sheet', { sheet: 'nope' });
    expect(deleteMissing.isError).toBe(true);
    expect(problemsOf(deleteMissing)[0]?.code).toBe('transaction/sheet-not-found');
  });

  it('非法参数：缺 sheet / 非对象 arguments / sheet 与跨表前缀冲突', async () => {
    const { session } = await open();
    const noSheet = await session.callTool('set_cells', { range: 'A1', values: [[1]] });
    expect(noSheet.isError).toBe(true);
    expect(problemsOf(noSheet)[0]?.code).toBe('mcp/bad-argument');

    const mismatch = await session.callTool('set_cells', {
      sheet: 'notes',
      range: 'items!A1',
      values: [[1]],
    });
    expect(mismatch.isError).toBe(true);
    expect(problemsOf(mismatch)[0]?.code).toBe('mcp/bad-argument');

    const notObject = await session.callTool('list_sheets', 'nope');
    expect(notObject.isError).toBe(true);
    expect(problemsOf(notObject)[0]?.code).toBe('mcp/bad-argument');
  });

  it('save：有 error 被 check 闸门拦下，一个字节不写', async () => {
    const files = baseFiles({
      'items/data.tsv': 'id\tname\thp\n1\t史莱姆\t30\n2\t哥布林\t50\n3\t坏\t\\q\n',
    });
    const { session, storage } = await open(files);
    const before = await storageText(storage, 'items/data.tsv');
    const edit = await session.callTool('set_cells', {
      sheet: 'notes',
      range: 'B2',
      values: '2',
    });
    expect(edit.isError).toBe(false);
    const saved = await session.callTool('save', {});
    expect(saved.isError).toBe(true);
    expect(saved.payload.ok).toBe(false);
    expect(saved.payload.blocked).toBe(true);
    expect(saved.payload.written).toEqual([]);
    const issues = saved.payload.issues as { code: string; level: string }[];
    expect(issues.some((issue) => issue.level === 'error')).toBe(true);
    expect(await storageText(storage, 'items/data.tsv')).toBe(before);
    expect(await storageText(storage, 'notes/data.tsv')).toBe('k\tv\na\t1\n');
  });
});
