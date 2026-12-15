/**
 * 等价性：干净（dirty = 0）的 workbook，内存快照算出的诊断必须与读盘算出的**完全相同**
 * （码、位置、消息、顺序）。
 *
 * 这条不成立就说明两条路径分叉了（有人在内存路径写了第二套校验器）。
 * 比较范围是 `SNAPSHOT_CHECK_CODES`：`formula/not-verified`、`layout/*` 这类文件形态码
 * 只属于磁盘路径，本来就不该出现在内存诊断里。
 */
import { checkSnapshotData, SNAPSHOT_CHECK_CODES, toCheckIssue } from '@sheetdown/check';
import { describe, expect, it } from 'vitest';
import { checkWorkbook, compareSheetRefs, joinPath, openDocument } from '../src/index.js';
import { memoryStorage } from './helpers.js';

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

function fixture() {
  const storage = memoryStorage({
    'book/index.sd': 'version = 2\n',
    'book/schema.toml': SCHEMA,
    // 表头重复 / 行比表头宽 / 类型 / 必填 / 范围 / 枚举全部覆盖
    'book/items/data.tsv': 'id\tname\tname\thp\nx\t\tlegendary\t120\n1\ta\tb\tc\textra\n',
    // 不存在表 / 自引用 / 环 / 认不出的写法
    'book/items/formula.tsv': 'A2\t=Nowhere!A1\nB2\t=B2\nC2\t=INDIRECT("A1")\nA3\t=C3\nC3\t=A3\n',
    'book/other/data.tsv': 'a\n1\n',
  });
  return { storage, dir: 'book' };
}

describe('干净 workbook 的等价性', () => {
  it('内存快照诊断与磁盘诊断逐条相同（码 / 文件 / 位置 / 消息 / 顺序）', async () => {
    const { storage, dir } = fixture();
    const document = await openDocument(storage, dir);
    const snapshot = document.snapshot();
    const sheets = [...snapshot.sheets.values()]
      .sort((left, right) =>
        compareSheetRefs(
          { dir: left.dir, order: left.meta?.order ?? null },
          { dir: right.dir, order: right.meta?.order ?? null },
        ),
      )
      .map((sheet) => ({ dir: sheet.dir, data: sheet.data, formulas: sheet.formulas }));
    const schemaSource = await storage.readText(joinPath(dir, 'schema.toml'));

    const memory = checkSnapshotData(sheets, schemaSource).map(toCheckIssue);
    const disk = (await checkWorkbook(storage, dir)).issues.filter((issue) =>
      SNAPSHOT_CHECK_CODES.has(issue.code),
    );

    expect(document.dirty).toBe(false);
    expect(memory.length).toBeGreaterThan(0);
    expect(memory).toEqual(disk);
  });

  it('没有 schema.toml 时也一致（只剩表头与公式引用）', async () => {
    const { storage, dir } = fixture();
    await storage.removeFile(joinPath(dir, 'schema.toml'));
    const document = await openDocument(storage, dir);
    const snapshot = document.snapshot();
    const sheets = [...snapshot.sheets.values()]
      .sort((left, right) =>
        compareSheetRefs(
          { dir: left.dir, order: left.meta?.order ?? null },
          { dir: right.dir, order: right.meta?.order ?? null },
        ),
      )
      .map((sheet) => ({ dir: sheet.dir, data: sheet.data, formulas: sheet.formulas }));
    const schemaSource = await storage.readText(joinPath(dir, 'schema.toml'));
    expect(schemaSource).toBeNull();

    const memory = checkSnapshotData(sheets, schemaSource).map(toCheckIssue);
    const disk = (await checkWorkbook(storage, dir)).issues.filter((issue) =>
      SNAPSHOT_CHECK_CODES.has(issue.code),
    );
    expect(memory).toEqual(disk);
    expect(memory.some((issue) => issue.code.startsWith('schema/'))).toBe(false);
  });
});
