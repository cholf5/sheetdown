import { describe, expect, it } from 'vitest';
import { canonicalizeManagedFile } from '../src/canonical.js';
import { managedFileSemanticsEqual } from '../src/semantics.js';

describe('canonicalizeManagedFile', () => {
  it('受管文件给出规范文本，且与 checkCanonical 同一口径', () => {
    expect(canonicalizeManagedFile('index.sd', 'version=2\n')).toBe('version = 2\n');
    expect(canonicalizeManagedFile('a/data.tsv', 'x\r\n')).toBe('x\n');
    expect(canonicalizeManagedFile('a/style.css', 'A1 {\n bold\n}\n')).toBe('A1 { bold }\n');
    expect(canonicalizeManagedFile('a/meta.toml', 'name="x"\n')).toBe('name = "x"\n');
    expect(canonicalizeManagedFile('a/formula.tsv', 'B1\t=2\nA1\t=1\n')).toBe('A1\t=1\nB1\t=2\n');
  });

  it('不认识的文件、有 error 的内容 → null', () => {
    expect(canonicalizeManagedFile('a/readme.md', '# hi\n')).toBeNull();
    expect(canonicalizeManagedFile('a/data.tsv', 'x\\q\n')).toBeNull();
    expect(canonicalizeManagedFile('a/style.css', 'A1 { \n')).toBeNull();
    expect(canonicalizeManagedFile('a/meta.toml', 'order = "x"\n')).toBeNull();
    expect(canonicalizeManagedFile('index.sd', 'sheets = []\n')).toBeNull();
  });

  it('已经是规范形态 → 原样返回（幂等）', () => {
    for (const [file, text] of [
      ['index.sd', 'version = 2\n'],
      ['a/data.tsv', 'x\ty\n'],
      ['a/style.css', 'A1 { bold }\n'],
      ['a/meta.toml', 'name = "x"\n'],
      ['a/formula.tsv', 'A1\t=1\n'],
    ] as const) {
      expect(canonicalizeManagedFile(file, text)).toBe(text);
    }
  });
});

describe('managedFileSemanticsEqual：fmt 的写前自检', () => {
  it('data.tsv：CRLF / BOM / 行末多余制表符不算语义', () => {
    expect(
      managedFileSemanticsEqual(
        'a/data.tsv',
        '\uFEFFid\tname\r\n1\t哥布林\t\r\n',
        'id\tname\n1\t哥布林\n',
      ),
    ).toBe(true);
    // 行末空单元格省略后仍补齐到同样的列数
    expect(managedFileSemanticsEqual('a/data.tsv', 'a\t\t\n', 'a\n')).toBe(true);
  });

  it('data.tsv：值或类型变了就是不相等', () => {
    expect(managedFileSemanticsEqual('a/data.tsv', '1\n', '2\n')).toBe(false);
    // 加引号 = 文本，去掉引号 = 数字，这是语义变化
    expect(managedFileSemanticsEqual('a/data.tsv', '"001"\n', '001\n')).toBe(false);
    expect(managedFileSemanticsEqual('a/data.tsv', 'a\n', 'a\tb\n')).toBe(false);
  });

  it('style.css：空白 / 换行 / 注释不算语义，decl 原文算', () => {
    expect(managedFileSemanticsEqual('a/style.css', 'A1 {\n  bold\n}\n', 'A1 { bold }\n')).toBe(
      true,
    );
    expect(managedFileSemanticsEqual('a/style.css', 'A1 { /* c */ bold }\n', 'A1 { bold }\n')).toBe(
      true,
    );
    expect(managedFileSemanticsEqual('a/style.css', 'A1 { bold }\n', 'A1 { bold: false }\n')).toBe(
      false,
    );
    expect(managedFileSemanticsEqual('a/style.css', 'A1 { bold }\n', 'A2 { bold }\n')).toBe(false);
  });

  it('meta.toml：注释与键序不算语义，值算', () => {
    expect(
      managedFileSemanticsEqual(
        'a/meta.toml',
        '# 注释\nname = "英雄表"\norder = 1\n',
        'name = "英雄表"\norder = 1\n',
      ),
    ).toBe(true);
    expect(
      managedFileSemanticsEqual(
        'a/meta.toml',
        'order = 1\nname = "x"\n',
        'name = "x"\norder = 1\n',
      ),
    ).toBe(true);
    expect(managedFileSemanticsEqual('a/meta.toml', 'order = 1\n', 'order = 2\n')).toBe(false);
    expect(managedFileSemanticsEqual('a/meta.toml', 'freeze_rows = 0\n', '')).toBe(false);
  });

  it('index.sd：只比解析出来的表', () => {
    expect(managedFileSemanticsEqual('index.sd', 'version=2\n', 'version = 2\n')).toBe(true);
    expect(managedFileSemanticsEqual('index.sd', '', 'version = 2\n')).toBe(false);
  });

  it('formula.tsv：比集合（顺序不是语义）', () => {
    expect(managedFileSemanticsEqual('a/formula.tsv', 'B1\t=2\nA1\t=1\n', 'A1\t=1\nB1\t=2\n')).toBe(
      true,
    );
    expect(managedFileSemanticsEqual('a/formula.tsv', 'A01\t=1\n', 'A1\t=1\n')).toBe(true);
    expect(managedFileSemanticsEqual('a/formula.tsv', 'A1\t=1\n', 'A1\t=1 \n')).toBe(false);
  });

  it('不认识的文件、解析失败 → false（比不出来就不放行）', () => {
    expect(managedFileSemanticsEqual('a/readme.md', '# a\n', '# a\n')).toBe(false);
    expect(managedFileSemanticsEqual('a/data.tsv', 'x\\q\n', 'x\\q\n')).toBe(false);
  });
});
