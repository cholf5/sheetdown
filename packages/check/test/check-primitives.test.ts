import { describe, expect, it } from 'vitest';
import { buildReport, checkCanonical, managedFileKind } from '../src/index.js';

describe('buildReport', () => {
  it('计数与键序', () => {
    const report = buildReport([
      { level: 'error', code: 'tsv/unknown-escape', file: 'a/data.tsv', message: 'x' },
      { level: 'warn', code: 'file/bom', file: 'a/data.tsv', message: 'y' },
      { level: 'warn', code: 'sheet/unknown-key', file: '', message: 'z' },
    ]);

    expect(Object.keys(report)).toEqual(['version', 'issues', 'summary']);
    expect(Object.keys(report.summary)).toEqual(['errors', 'warnings']);
    expect(report.version).toBe(1);
    expect(report.summary).toEqual({ errors: 1, warnings: 2 });
  });

  it('空列表', () => {
    expect(JSON.stringify(buildReport([]))).toBe(
      '{"version":1,"issues":[],"summary":{"errors":0,"warnings":0}}',
    );
  });
});

describe('managedFileKind', () => {
  it('按文件名判断，带目录也能认', () => {
    expect(managedFileKind('index.sd')).toBe('index');
    expect(managedFileKind('Heroes/data.tsv')).toBe('data');
    expect(managedFileKind('Heroes/style.css')).toBe('style');
    expect(managedFileKind('Heroes/meta.toml')).toBe('meta');
    expect(managedFileKind('Heroes/formula.tsv')).toBe('formula');
    expect(managedFileKind('Heroes/readme.md')).toBeNull();
  });
});

describe('checkCanonical', () => {
  it('已经是规范形态 → null', () => {
    expect(checkCanonical('index.sd', 'version = 2\n')).toBeNull();
    expect(checkCanonical('a/data.tsv', 'x\ty\n')).toBeNull();
    expect(checkCanonical('a/style.css', 'A { bold }\n')).toBeNull();
    expect(checkCanonical('a/meta.toml', 'name = "x"\n')).toBeNull();
    expect(checkCanonical('a/formula.tsv', 'A1\t=1\n')).toBeNull();
  });

  it('字节不规范但语义没问题 → 一条 layout/not-canonical（warn）', () => {
    const cases: readonly (readonly [string, string])[] = [
      ['a/data.tsv', 'x\r\n'],
      ['a/style.css', 'A {\n  bold\n}\n'],
      ['a/meta.toml', 'name = "x" # 注释\n'],
      ['a/formula.tsv', 'B1\t=2\nA1\t=1\n'],
      ['index.sd', 'version=2\n'],
    ];
    for (const [file, text] of cases) {
      const issue = checkCanonical(file, text);
      expect(issue).toMatchObject({ level: 'warn', code: 'layout/not-canonical', file });
    }
  });

  it('内容本身有 error → null（谈不上“只是格式不规范”）', () => {
    expect(checkCanonical('a/data.tsv', 'x\\q\r\n')).toBeNull();
    expect(checkCanonical('a/style.css', 'A { \n')).toBeNull();
    expect(checkCanonical('a/meta.toml', 'order = "x"\n')).toBeNull();
    expect(checkCanonical('a/formula.tsv', 'A1\t=1\nA1\t=2\n')).toBeNull();
    expect(checkCanonical('index.sd', 'sheets = []\n')).toBeNull();
  });

  it('不认识的受管文件不管', () => {
    expect(checkCanonical('a/readme.md', 'hello')).toBeNull();
  });
});
