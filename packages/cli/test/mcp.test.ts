import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { run } from '../src/index.js';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'sheetdown-cli-mcp-'));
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

describe('sd mcp 参数与启动校验', () => {
  it('缺目录 / 未知参数 / 不接受的开关 → 用法错 2', async () => {
    for (const args of [
      ['mcp'],
      ['mcp', root, '--bogus'],
      ['mcp', root, '--json'],
      ['mcp', root, '--allow-write', '--force'],
    ]) {
      const captured = capture();
      expect(await run(args, captured.io)).toBe(2);
      expect(captured.stderr()).toContain('用法');
    }
  });

  it('路径不存在或不是目录 → 2', async () => {
    const missing = capture();
    expect(await run(['mcp', path.join(root, 'nope')], missing.io)).toBe(2);
    expect(missing.stderr()).toContain('不存在');

    const file = path.join(root, 'file.txt');
    await writeFile(file, 'x', 'utf8');
    const notDir = capture();
    expect(await run(['mcp', file], notDir.io)).toBe(2);
    expect(notDir.stderr()).toContain('不是目录');
  });

  it('目录不是 v2 workbook → 启动失败 1，说清为什么，stdout 不输出半截 JSON', async () => {
    const captured = capture();
    const code = await run(['mcp', root], captured.io);
    expect(code).toBe(1);
    expect(captured.stdout()).toBe('');
    expect(captured.stderr()).toContain('不是可用的 workbook');
    expect(captured.stderr()).toContain('index.sd');
  });

  it('其它命令不接受 --allow-write', async () => {
    await writeFile(path.join(root, 'index.sd'), 'version = 2\n', 'utf8');
    for (const args of [
      ['check', root, '--allow-write'],
      ['fmt', root, '--allow-write'],
      ['init', path.join(root, 'new'), '--allow-write'],
      ['export', root, path.join(root, 'out.xlsx'), '--allow-write'],
    ]) {
      const captured = capture();
      expect(await run(args, captured.io)).toBe(2);
      expect(captured.stderr()).toContain('allow-write');
    }
  });
});
