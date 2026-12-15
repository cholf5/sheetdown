import type { CheckIssue } from '@sheetdown/model';
import { describe, expect, it } from 'vitest';
import { diagnosticCellTarget, resolveSheetDir } from '../src/diagnostic-target';

function issue(overrides: Partial<CheckIssue>): CheckIssue {
  return {
    level: 'warn',
    code: 'formula/ref-self',
    file: 'calc/formula.tsv',
    sheet: 'calc',
    row: 2,
    col: 3,
    message: 'x',
    ...overrides,
  };
}

describe('diagnosticCellTarget', () => {
  it('公式引用类诊断的 sheet/row/col 就是机器可读的目标格（1 起算）', () => {
    for (const code of [
      'formula/ref-sheet-missing',
      'formula/ref-self',
      'formula/ref-cycle',
      'formula/ref-unparsed',
    ]) {
      expect(diagnosticCellTarget(issue({ code }))).toEqual({ sheet: 'calc', row: 2, col: 3 });
    }
  });

  it('schema 与表头类诊断带格坐标；schema/bad-file 不带', () => {
    for (const code of [
      'schema/type-mismatch',
      'schema/required',
      'schema/enum',
      'schema/range',
      'schema/unknown-column',
      'header/duplicate-column',
      'header/empty-column',
      'header/row-too-wide',
    ]) {
      expect(diagnosticCellTarget(issue({ code, file: 'items/data.tsv', sheet: 'items' }))).toEqual(
        {
          sheet: 'items',
          row: 2,
          col: 3,
        },
      );
    }
    expect(
      diagnosticCellTarget({
        level: 'warn',
        code: 'schema/bad-file',
        file: 'schema.toml',
        row: 2,
        col: 1,
        message: 'x',
      }),
    ).toBeNull();
  });

  it('不带格坐标的码 / 缺字段 / 非法坐标 → null（不解析文案）', () => {
    const notVerified: CheckIssue = {
      level: 'warn',
      code: 'formula/not-verified',
      file: 'calc/formula.tsv',
      message: 'x',
    };
    expect(diagnosticCellTarget(notVerified)).toBeNull();
    expect(diagnosticCellTarget(issue({ code: 'tsv/unknown-escape', row: 3, col: 2 }))).toBeNull();
    expect(
      diagnosticCellTarget({
        level: 'warn',
        code: 'formula/ref-self',
        file: 'calc/formula.tsv',
        sheet: 'calc',
        col: 2,
        message: 'x',
      }),
    ).toBeNull();
    expect(diagnosticCellTarget(issue({ col: 0 }))).toBeNull();
    expect(diagnosticCellTarget(issue({ sheet: '' }))).toBeNull();
  });
});

describe('resolveSheetDir', () => {
  const sheets = [{ dir: 'calc' }, { dir: 'items' }, { dir: 'My Sheet' }];

  it('精确匹配优先，其次大小写不敏感', () => {
    expect(resolveSheetDir(sheets, 'items')).toBe('items');
    expect(resolveSheetDir(sheets, 'ITEMS')).toBe('items');
    expect(resolveSheetDir(sheets, 'my sheet')).toBe('My Sheet');
  });

  it('不存在的表返回 null', () => {
    expect(resolveSheetDir(sheets, 'Sheet9')).toBeNull();
  });
});
