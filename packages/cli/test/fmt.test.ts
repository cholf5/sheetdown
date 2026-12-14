import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { CheckReport } from '@sheetdown/model';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { run } from '../src/index.js';

let root: string;
let demo: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'sheetdown-fmt-'));
  demo = path.join(root, 'demo');
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function write(rel: string, content: string): Promise<void> {
  const file = path.join(demo, rel);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content, 'utf8');
}

const read = (rel: string): Promise<string> => readFile(path.join(demo, rel), 'utf8');

function capture() {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    io: {
      stdout: (text: string) => stdout.push(text),
      stderr: (text: string) => stderr.push(text),
    },
    stdout: () => stdout.join(''),
    stderr: () => stderr.join(''),
  };
}

const fmt = async (args: readonly string[] = []) => {
  const captured = capture();
  const code = await run(['fmt', demo, ...args], captured.io);
  return { code, out: captured.stdout(), err: captured.stderr() };
};

const check = async (): Promise<CheckReport> => {
  const captured = capture();
  const code = await run(['check', demo, '--json'], captured.io);
  expect(code === 0 || code === 1).toBe(true);
  return JSON.parse(captured.stdout()) as CheckReport;
};

const notCanonical = (report: CheckReport): number =>
  report.issues.filter((issue) => issue.code === 'layout/not-canonical').length;

/** 故意弄乱的 workbook：CRLF、BOM、行末多余制表符、TOML 重排加注释、公式乱序、style 多行。 */
async function writeDirty(): Promise<void> {
  await write('index.sd', 'version=2\n');
  await write('readme.md', '不要动我\r\n');
  await write('a/data.tsv', '\uFEFFid\tname\r\n1\t哥布林\t\r\n');
  await write('a/style.css', 'A1 {\n  bold\n}\nB1{bg:#ddebf7;}\nC1 { bold; }\n');
  await write('a/meta.toml', '# 注释\nname = "英雄表"\norder = 1\n');
  await write('a/formula.tsv', 'B1\t=2\nA1\t=1\n');
  await write('b/data.tsv', 'x\n');
  await write('b/style.css', '');
  await write('b/formula.tsv', '');
}

const CANONICAL_FILES = [
  'index.sd',
  'a/data.tsv',
  'a/style.css',
  'a/meta.toml',
  'a/formula.tsv',
] as const;

const CANONICAL_TEXT: Record<(typeof CANONICAL_FILES)[number], string> = {
  'index.sd': 'version = 2\n',
  'a/data.tsv': 'id\tname\n1\t哥布林\n',
  // 注意最后一条：`C1 { bold; }` 的尾随分号按 spec/03 §1 原样保留 —— decl 不做等价改写
  'a/style.css': 'A1 { bold }\nB1 { bg:#ddebf7; }\nC1 { bold; }\n',
  'a/meta.toml': 'name = "英雄表"\norder = 1\n',
  'a/formula.tsv': 'A1\t=1\nB1\t=2\n',
};

describe('sd fmt：把受管文件写成规范形态', () => {
  it('弄乱的目录 → 只写该写的文件，语义不变，check 不再报 layout/not-canonical', async () => {
    await writeDirty();
    const before = await check();
    expect(before.summary.errors).toBe(0);
    expect(notCanonical(before)).toBeGreaterThan(0);

    const { code, out, err } = await fmt();
    expect(err).toBe('');
    expect(code).toBe(0);
    expect(out).toBe(
      '已格式化 5 个文件：\n  index.sd\n  a/data.tsv\n  a/style.css\n  a/meta.toml\n  a/formula.tsv\n',
    );

    for (const rel of CANONICAL_FILES) expect(await read(rel)).toBe(CANONICAL_TEXT[rel]);

    // 非受管文件按字节保持原样；空的 style.css / formula.tsv 保留（不删、不补内容）
    expect(await read('readme.md')).toBe('不要动我\r\n');
    expect(await read('b/style.css')).toBe('');
    expect(await read('b/formula.tsv')).toBe('');

    const after = await check();
    expect(notCanonical(after)).toBe(0);
    // error 的数量与内容一字不差（这正是"绝不改变语义"的对外可见面）
    expect(after.summary.errors).toBe(before.summary.errors);
    expect(after.issues.filter((issue) => issue.level === 'error')).toEqual(
      before.issues.filter((issue) => issue.level === 'error'),
    );
  });

  it('幂等：再跑一次一个字节也不写', async () => {
    await writeDirty();
    await fmt();

    const snapshot = await Promise.all(CANONICAL_FILES.map((rel) => read(rel)));
    const { code, out, err } = await fmt();
    expect(code).toBe(0);
    expect(err).toBe('');
    expect(out).toBe('无需格式化：所有受管文件都是规范形态。\n');
    expect(await Promise.all(CANONICAL_FILES.map((rel) => read(rel)))).toEqual(snapshot);
  });

  it('已是规范形态 → 0，且不动任何文件', async () => {
    await write('index.sd', 'version = 2\n');
    await write('a/data.tsv', 'id\n1\n');

    const { code, out } = await fmt();
    expect(code).toBe(0);
    expect(out).toBe('无需格式化：所有受管文件都是规范形态。\n');
    expect(await read('a/data.tsv')).toBe('id\n1\n');
  });

  it('没有 sheet 的 workbook 也能格式化（只有 index.sd）', async () => {
    await write('index.sd', 'version=2\n');

    const { code, out } = await fmt();
    expect(code).toBe(0);
    expect(out).toBe('已格式化 1 个文件：\n  index.sd\n');
    expect(await read('index.sd')).toBe('version = 2\n');
    // no-sheets 是 warn，不是它该管的事
    expect((await check()).issues.some((issue) => issue.code === 'workbook/no-sheets')).toBe(true);
  });
});

describe('sd fmt --check', () => {
  it('需要格式化 → 1，一个文件也不写，逐行列出', async () => {
    await writeDirty();

    const { code, out, err } = await fmt(['--check']);
    expect(code).toBe(1);
    expect(err).toBe('');
    expect(out).toBe(
      '需要格式化 5 个文件：\n  index.sd\n  a/data.tsv\n  a/style.css\n  a/meta.toml\n  a/formula.tsv\n',
    );
    // 只检查不写：脏文件还是脏的
    expect(await read('index.sd')).toBe('version=2\n');
    expect(await read('a/data.tsv')).toBe('\uFEFFid\tname\r\n1\t哥布林\t\r\n');
  });

  it('已规范 → 0', async () => {
    await write('index.sd', 'version = 2\n');
    await write('a/data.tsv', 'x\n');

    const { code, out } = await fmt(['--check']);
    expect(code).toBe(0);
    expect(out).toBe('无需格式化：所有受管文件都是规范形态。\n');
  });
});

describe('sd fmt：有 error 就不 fmt', () => {
  it('任一处 error → 1，所有文件保持字节不变（连 warn 级的脏也不修）', async () => {
    await writeDirty();
    await write('a/data.tsv', 'x\\q\r\n');

    const { code, out, err } = await fmt();
    expect(code).toBe(1);
    expect(out).toBe('');
    expect(err).toContain('不格式化');
    expect(await read('index.sd')).toBe('version=2\n');
    expect(await read('a/style.css')).toBe('A1 {\n  bold\n}\nB1{bg:#ddebf7;}\nC1 { bold; }\n');
    expect(await read('a/data.tsv')).toBe('x\\q\r\n');
  });

  it('--check 也不放过 error → 1', async () => {
    await write('index.sd', 'version = 2\n');
    await write('a/data.tsv', 'x\\q\n');

    const { code } = await fmt(['--check']);
    expect(code).toBe(1);
  });
});

describe('sd fmt：用法与边界', () => {
  it('用法错 → 2', async () => {
    await writeDirty();

    const missingArg = capture();
    expect(await run(['fmt'], missingArg.io)).toBe(2);
    expect(missingArg.stderr()).toContain('用法');

    const missingPath = capture();
    expect(await run(['fmt', path.join(root, 'nope')], missingPath.io)).toBe(2);

    const notDir = capture();
    await write('readme.md', 'x');
    expect(await run(['fmt', path.join(demo, 'readme.md')], notDir.io)).toBe(2);

    const json = capture();
    expect(await run(['fmt', demo, '--json'], json.io)).toBe(2);
    expect(json.stderr()).toContain('--json');

    const force = capture();
    expect(await run(['fmt', demo, '--force'], force.io)).toBe(2);

    const unknown = capture();
    expect(await run(['fmt', demo, '--write'], unknown.io)).toBe(2);
  });

  it('不是 workbook 的目录 → 1（缺 index.sd 是 error）', async () => {
    await write('a/data.tsv', 'x\n');

    const { code, err } = await fmt();
    expect(code).toBe(1);
    expect(err).toContain('不格式化');
    expect(err).toContain('index.sd');
  });

  it('不新建、不删除任何东西', async () => {
    await writeDirty();
    const before = (await readdir(demo)).sort();
    await fmt();
    expect((await readdir(demo)).sort()).toEqual(before);
  });
});
