import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseTag, tagVersionProblem } from './check-release-version.mjs';

const desktop = JSON.parse(
  readFileSync(new URL('../apps/desktop/package.json', import.meta.url), 'utf8'),
);

describe('tagVersionProblem', () => {
  it('tag = v + version 时通过', () => {
    expect(tagVersionProblem(`v${desktop.version}`, desktop.version)).toBeNull();
  });

  it('版本不一致时给出非空的问题描述', () => {
    expect(tagVersionProblem('v0.2.0', desktop.version)).not.toBeNull();
    expect(tagVersionProblem(`v${desktop.version}-extra`, desktop.version)).not.toBeNull();
  });

  it('少了 v 前缀也算不一致（tag 命名只有一种）', () => {
    expect(tagVersionProblem(desktop.version, desktop.version)).not.toBeNull();
  });
});

describe('parseTag', () => {
  it('支持 --tag 与 --tag=', () => {
    expect(parseTag(['--tag', 'v1.2.3'])).toBe('v1.2.3');
    expect(parseTag(['--tag=v1.2.3'])).toBe('v1.2.3');
  });

  it('支持位置参数，其次才读环境变量', () => {
    expect(parseTag(['v1.2.3'])).toBe('v1.2.3');
    expect(parseTag([], { RELEASE_TAG: 'v9.9.9' })).toBe('v9.9.9');
    expect(parseTag([], { GITHUB_REF_NAME: 'v8.8.8' })).toBe('v8.8.8');
  });

  it('没有 tag 时返回空串（只打印版本）', () => {
    expect(parseTag([], {})).toBe('');
  });
});
