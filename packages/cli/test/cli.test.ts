import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { CheckReport } from '@sheetdown/model';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { run } from '../src/index.js';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'sheetdown-cli-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function write(rel: string, content: string): Promise<void> {
  const file = path.join(root, rel);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content, 'utf8');
}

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

const check = async (args: readonly string[]) => {
  const captured = capture();
  const code = await run(['check', root, ...args], captured.io);
  return { code, out: captured.stdout(), err: captured.stderr() };
};

describe('退出码', () => {
  it('无问题 → 0，输出“无问题。”', async () => {
    await write('index.sd', 'version = 2\n');
    await write('a/data.tsv', 'x\n');

    const { code, out, err } = await check([]);
    expect(code).toBe(0);
    expect(out).toBe('无问题。\n');
    expect(err).toBe('');
  });

  it('只有 warn → 0', async () => {
    await write('index.sd', 'version = 2\n');
    await write('a/data.tsv', 'x\n');
    await write('a/meta.toml', 'hidden = true\n');

    const { code, out } = await check([]);
    expect(code).toBe(0);
    expect(out).toContain('[warn]');
  });

  it('有 error → 1', async () => {
    await write('index.sd', 'version = 2\n');
    await write('a/data.tsv', 'x\\q\n');

    const { code } = await check([]);
    expect(code).toBe(1);
  });

  it('用法错 → 2：缺参数、路径不存在、路径是文件、未知参数、不认识的命令', async () => {
    const missingArg = capture();
    expect(await run(['check'], missingArg.io)).toBe(2);
    expect(missingArg.stderr()).toContain('用法');

    const missingPath = capture();
    expect(await run(['check', path.join(root, 'nope')], missingPath.io)).toBe(2);
    expect(missingPath.stderr()).toContain('不存在');

    await write('file.txt', 'x');
    const isFile = capture();
    expect(await run(['check', path.join(root, 'file.txt')], isFile.io)).toBe(2);
    expect(isFile.stderr()).toContain('不是目录');

    const unknownFlag = capture();
    expect(await run(['check', root, '--pretty'], unknownFlag.io)).toBe(2);

    const wrongCommand = capture();
    expect(await run(['frobnicate', root], wrongCommand.io)).toBe(2);
    expect(wrongCommand.stderr()).toContain('用法');
  });
});

describe('人读输出', () => {
  it('一行一条，带位置；末尾一行汇总', async () => {
    await write('index.sd', 'version = 2\n');
    await write('a/data.tsv', 'x\\q\n');

    const { out } = await check([]);
    const lines = out.trimEnd().split('\n');
    expect(lines[0]).toBe('  [error] a/data.tsv:1:1  未知的转义序列 \\q。');
    expect(lines[1]).toBe('发现 1 个错误、0 个警告。');
    expect(lines).toHaveLength(2);
  });
});

describe('JSON 输出', () => {
  it('字节可断言：就是报告对象的序列化加一个换行', async () => {
    await write('index.sd', 'version = 2\n');
    await write('a/data.tsv', 'x\n');
    await write('a/meta.toml', 'hidden = true\n');

    const { out } = await check(['--json']);
    expect(out).toBe(
      '{"version":1,"issues":[{"level":"warn","code":"sheet/unknown-key","file":"a/meta.toml","sheet":"a","message":"未知字段 hidden；已忽略，但保存时会原样写回。"}],"summary":{"errors":0,"warnings":1}}\n',
    );
  });

  it('--json 放在前面也认', async () => {
    await write('index.sd', 'version = 2\n');
    await write('a/data.tsv', 'x\n');
    const captured = capture();
    expect(await run(['check', '--json', root], captured.io)).toBe(0);
    expect(JSON.parse(captured.stdout())).toMatchObject({ version: 1, issues: [] });
  });

  it('与人类输出结论一致（条数与汇总相同）', async () => {
    await write('index.sd', 'version = 2\n');
    await write('a/data.tsv', 'x\\q\n');
    await write('b/data.tsv', 'y\r\n');
    await write('b/meta.toml', 'hidden = true\n');

    const human = await check([]);
    const machine = await check(['--json']);

    const report = JSON.parse(machine.out) as CheckReport;
    const issueLines = human.out.trimEnd().split('\n').slice(0, -1);
    expect(issueLines).toHaveLength(report.issues.length);
    expect(report.summary.errors + report.summary.warnings).toBe(report.issues.length);
    expect(human.code).toBe(machine.code);
  });
});

describe('--strict-schema', () => {
  async function schemaWorkbook(): Promise<void> {
    await write('index.sd', 'version = 2\n');
    await write('items/data.tsv', 'id\trarity\n1\tlegendary\n');
    await write(
      'schema.toml',
      'version = 1\n[sheets.items]\nrarity = { type = "enum", values = ["common", "rare"] }\n',
    );
  }

  it('默认把 schema/header 诊断当 warn：退出码 0', async () => {
    await schemaWorkbook();
    const { code, out, err } = await check([]);
    expect(code).toBe(0);
    expect(out).toContain('[warn]');
    expect(out).toContain('不在枚举 common/rare 里');
    expect(err).toBe('');
  });

  it('带 --strict-schema 时 schema/header 诊断非零退出；JSON 仍是 v1 形状、level 仍是 warn', async () => {
    await schemaWorkbook();
    const strict = await check(['--strict-schema']);
    expect(strict.code).toBe(1);
    expect(strict.out).toContain('不在枚举 common/rare 里');

    const strictJson = await check(['--json', '--strict-schema']);
    expect(strictJson.code).toBe(1);
    const report = JSON.parse(strictJson.out) as {
      version: number;
      issues: { level: string; code: string }[];
      summary: { errors: number; warnings: number };
    };
    expect(report.version).toBe(1);
    expect(report.summary.errors).toBe(0);
    expect(report.summary.warnings).toBe(1);
    expect(report.issues[0]).toMatchObject({ level: 'warn', code: 'schema/enum' });
  });

  it('strict 只提升 schema/header：普通 warn、以及文档 error 的既有语义都不变', async () => {
    await write('index.sd', 'version = 2\n');
    await write('a/data.tsv', 'id\n1\n');
    await write('a/meta.toml', 'hidden = true\n');
    expect((await check(['--strict-schema'])).code).toBe(0);

    await write('a/data.tsv', 'id\\q\n');
    expect((await check([])).code).toBe(1);
    expect((await check(['--strict-schema'])).code).toBe(1);
  });

  it('表头诊断也受 strict 影响；clean 工作簿 strict 仍 0', async () => {
    await write('index.sd', 'version = 2\n');
    await write('items/data.tsv', 'id\tid\n1\t2\n');
    expect((await check([])).code).toBe(0);
    const strict = await check(['--strict-schema']);
    expect(strict.code).toBe(1);
    expect(strict.out).toContain('表头列名 “id” 与第 1 列重名');

    await write('items/data.tsv', 'id\tname\n1\t2\n');
    expect((await check(['--strict-schema'])).code).toBe(0);
  });

  it('其它命令不接受 --strict-schema（用法错 → 2）', async () => {
    await write('index.sd', 'version = 2\n');
    const captured = capture();
    expect(await run(['fmt', root, '--strict-schema'], captured.io)).toBe(2);
    expect(captured.stderr()).toContain('--strict-schema');
  });
});
