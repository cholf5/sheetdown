import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { CheckReport } from '@sheetdown/model';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { run } from '../src/index.js';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'sheetdown-init-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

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

const init = async (target: string, extra: readonly string[] = []) => {
  const captured = capture();
  const code = await run(['init', target, ...extra], captured.io);
  return { code, out: captured.stdout(), err: captured.stderr() };
};

describe('sd init：建一个最小 workbook', () => {
  it('目录不存在 → 创建，只写 index.sd，并给出下一步', async () => {
    const target = path.join(root, 'demo');
    const { code, out, err } = await init(target);

    expect(code).toBe(0);
    expect(err).toBe('');
    expect(await readdir(target)).toEqual(['index.sd']);
    expect(await readFile(path.join(target, 'index.sd'), 'utf8')).toBe('version = 2\n');
    // 不自己编示例表
    expect(existsSync(path.join(target, 'items'))).toBe(false);
    expect(out).toContain('已创建 workbook');
    expect(out).toContain('下一步');
    expect(out).toContain('sd import');
  });

  it('建出来的目录能过 check：只有 workbook/no-sheets 一条 warn', async () => {
    const target = path.join(root, 'demo');
    await init(target);

    const captured = capture();
    const code = await run(['check', target, '--json'], captured.io);
    const report = JSON.parse(captured.stdout()) as CheckReport;

    expect(code).toBe(0);
    expect(report.summary).toEqual({ errors: 0, warnings: 1 });
    expect(report.issues.map((issue) => issue.code)).toEqual(['workbook/no-sheets']);
  });

  it('已存在且为空 → 允许（就地把 index.sd 写进去）', async () => {
    const target = path.join(root, 'empty');
    await mkdir(target);

    const { code } = await init(target);
    expect(code).toBe(0);
    expect(await readdir(target)).toEqual(['index.sd']);
  });

  it('已存在且非空 → 拒绝，不覆盖任何东西', async () => {
    const target = path.join(root, 'taken');
    await mkdir(target);
    await writeFile(path.join(target, 'keep.txt'), 'x', 'utf8');

    const { code, err } = await init(target);
    expect(code).toBe(1);
    expect(err).toContain('非空');
    expect((await readdir(target)).sort()).toEqual(['keep.txt']);
  });

  it('目标是文件 → 1', async () => {
    const target = path.join(root, 'file.txt');
    await writeFile(target, 'x', 'utf8');

    const { code } = await init(target);
    expect(code).toBe(1);
    expect(await readFile(target, 'utf8')).toBe('x');
  });

  it('名字非法 → 2，且一个目录也不建', async () => {
    for (const name of ['CON', 'nul', '.hidden', 'trailing ', 'dot.']) {
      const target = path.join(root, name);
      const { code, err } = await init(target);
      expect(code).toBe(2);
      expect(err).toContain('不合法');
      expect(existsSync(target)).toBe(false);
    }
  });

  it('用法错 → 2：缺参数、多个参数、--json / --check / --force', async () => {
    const missing = capture();
    expect(await run(['init'], missing.io)).toBe(2);
    expect(missing.stderr()).toContain('用法');

    const extra = capture();
    expect(await run(['init', path.join(root, 'a'), path.join(root, 'b')], extra.io)).toBe(2);

    for (const flag of ['--json', '--check', '--force']) {
      const captured = capture();
      expect(await run(['init', path.join(root, 'x'), flag], captured.io)).toBe(2);
      expect(existsSync(path.join(root, 'x'))).toBe(false);
    }
  });

  it('再 init 一次同一目录 → 拒绝（非空），index.sd 不被重写', async () => {
    const target = path.join(root, 'demo');
    await init(target);
    const before = await readFile(path.join(target, 'index.sd'), 'utf8');

    const { code } = await init(target);
    expect(code).toBe(1);
    expect(await readFile(path.join(target, 'index.sd'), 'utf8')).toBe(before);
  });
});
