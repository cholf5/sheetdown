/**
 * 比较原语：诊断的多重集、工作区文件树（逐字节）、xlsx 往返快照（逐值）。
 *
 * 三条口径都在 `spec/conformance.md` 里写死了：
 * - 诊断只比 `(level, code, file, sheet, row, col)`，**不比 message**；重复的键按多重集算。
 * - `fmt` 比整个工作区文件树，文件存在 / 缺失也算差异，文本按字节（不做行尾归一）。
 * - `import` / `export` 不比 xlsx 字节（压缩器会漂），只比值、公式、表名。
 */

import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { CheckIssue } from '@sheetdown/model';
import type { ExpectedIssue } from './case.js';

/** 诊断的稳定比较键：`message` 不在里面。空字段统一成空串。 */
function issueKey(issue: {
  readonly level: string;
  readonly code: string;
  readonly file?: string;
  readonly sheet?: string;
  readonly row?: number;
  readonly col?: number;
}): string {
  return JSON.stringify([
    issue.level,
    issue.code,
    issue.file ?? '',
    issue.sheet ?? '',
    issue.row ?? '',
    issue.col ?? '',
  ]);
}

/** 给人看的诊断文本：`error tsv/unknown-escape file=s/data.tsv sheet=s row=1 col=2`。 */
function issueText(key: string): string {
  const [level, code, file, sheet, row, col] = JSON.parse(key) as [
    string,
    string,
    string,
    string,
    number | '',
    number | '',
  ];
  const parts = [`${level} ${code}`, `file=${file === '' ? '-' : file}`];
  if (sheet !== '') parts.push(`sheet=${sheet}`);
  if (row !== '') parts.push(`row=${row}`);
  if (col !== '') parts.push(`col=${col}`);
  return parts.join(' ');
}

/**
 * 期望诊断 vs 实际诊断，按多重集比较。
 *
 * 同一个键可能出现多次（比如 meta.toml 里两个未知键都是 `sheet/unknown-key`，没有行列可区分），
 * 所以不能去重成集合，否则这类用例会"少报不报都通过"。
 */
export function compareIssues(
  expected: readonly ExpectedIssue[],
  actual: readonly CheckIssue[],
): string[] {
  const remaining = new Map<string, number>();
  for (const issue of expected) {
    const key = issueKey(issue);
    remaining.set(key, (remaining.get(key) ?? 0) + 1);
  }

  const extra: string[] = [];
  for (const issue of actual) {
    const key = issueKey(issue);
    const count = remaining.get(key) ?? 0;
    if (count === 0) extra.push(key);
    else remaining.set(key, count - 1);
  }

  const missing: string[] = [];
  for (const [key, count] of remaining) {
    for (let index = 0; index < count; index += 1) missing.push(key);
  }

  const problems: string[] = [];
  if (missing.length > 0) {
    problems.push(
      `诊断少了 ${missing.length} 条（期望里有、实际没有）：\n${missing
        .sort()
        .map((key) => `- ${issueText(key)}`)
        .join('\n')}`,
    );
  }
  if (extra.length > 0) {
    problems.push(
      `诊断多了 ${extra.length} 条（实际有、期望没有）：\n${extra
        .sort()
        .map((key) => `+ ${issueText(key)}`)
        .join('\n')}`,
    );
  }
  return problems;
}

/** 把目录读成"相对路径 → 字节"，路径统一用 `/`；目录本身不参与（空目录不比较）。 */
export async function readTree(dir: string): Promise<Map<string, Buffer>> {
  const files = new Map<string, Buffer>();

  const walk = async (relative: string): Promise<void> => {
    const entries = await readdir(path.join(dir, ...relative.split('/').filter(Boolean)), {
      withFileTypes: true,
    });
    for (const entry of entries) {
      const child = relative === '' ? entry.name : `${relative}/${entry.name}`;
      if (entry.isDirectory()) await walk(child);
      else if (entry.isFile()) {
        files.set(child, await readFile(path.join(dir, ...child.split('/'))));
      }
    }
  };

  await walk('');
  return files;
}

function escapeText(text: string): string {
  return JSON.stringify(text);
}

/** 逐行定位第一处字节差异，并把两侧那一行原样（带转义）打出来。 */
export function describeByteDifference(
  relative: string,
  expected: Buffer,
  actual: Buffer,
): string[] {
  if (expected.equals(actual)) return [];

  const wanted = expected.toString('utf8').split('\n');
  const got = actual.toString('utf8').split('\n');
  const common = Math.min(wanted.length, got.length);

  for (let index = 0; index < common; index += 1) {
    if (wanted[index] !== got[index]) {
      return [
        `${relative} 第 ${index + 1} 行不同：`,
        `期望 ${escapeText(wanted[index] as string)}`,
        `实际 ${escapeText(got[index] as string)}`,
      ];
    }
  }

  if (wanted.length !== got.length) {
    const label = wanted.length > got.length ? '期望' : '实际';
    const longer = wanted.length > got.length ? wanted : got;
    return [
      `${relative} 行数不同：期望 ${wanted.length} 段、实际 ${got.length} 段（按 \\n 切）`,
      `${label}多出来：${escapeText(longer.slice(common).join('\n'))}`,
    ];
  }

  // 文本相同、字节不同：只可能是编码层（非法 UTF-8 之类）。给出首个不同字节的偏移。
  const limit = Math.min(expected.length, actual.length);
  let offset = 0;
  while (offset < limit && expected[offset] === actual[offset]) offset += 1;
  return [
    `${relative} 第 ${offset} 字节不同（解码后的文本相同，差异在编码层）：`,
    `期望 ${expected.subarray(offset, offset + 8).toString('hex')}`,
    `实际 ${actual.subarray(offset, offset + 8).toString('hex')}`,
  ];
}

/** 整个文件树比较：顺序稳定（按键排序），先报文件集合差异，再报内容差异。 */
export function compareTrees(
  expected: ReadonlyMap<string, Buffer>,
  actual: ReadonlyMap<string, Buffer>,
): string[] {
  const problems: string[] = [];
  const names = [...new Set([...expected.keys(), ...actual.keys()])].sort();

  for (const name of names) {
    const wanted = expected.get(name);
    const got = actual.get(name);
    if (wanted === undefined) {
      problems.push(`多出文件：${name}（实际有、期望没有）`);
      continue;
    }
    if (got === undefined) {
      problems.push(`缺少文件：${name}（期望有、实际没有）`);
      continue;
    }
    problems.push(...describeByteDifference(name, wanted, got));
  }

  return problems;
}

function show(value: unknown): string {
  return value === undefined ? 'undefined' : JSON.stringify(value);
}

/** 快照逐值比较：数组按位、对象按字段，报出最短可定位路径。 */
export function diffValues(where: string, expected: unknown, actual: unknown): string[] {
  if (expected === actual) return [];
  if (expected === null || actual === null) {
    return [`${where} 不同：期望 ${show(expected)}，实际 ${show(actual)}`];
  }

  if (Array.isArray(expected) || Array.isArray(actual)) {
    if (!Array.isArray(expected) || !Array.isArray(actual)) {
      return [`${where} 类型不同：期望 ${show(expected)}，实际 ${show(actual)}`];
    }
    const problems: string[] = [];
    if (expected.length !== actual.length) {
      problems.push(`${where} 长度不同：期望 ${expected.length}，实际 ${actual.length}`);
    }
    for (let index = 0; index < Math.min(expected.length, actual.length); index += 1) {
      problems.push(...diffValues(`${where}[${index}]`, expected[index], actual[index]));
    }
    return problems;
  }

  if (typeof expected !== 'object' || typeof actual !== 'object') {
    return [`${where} 不同：期望 ${show(expected)}，实际 ${show(actual)}`];
  }

  const left = expected as Record<string, unknown>;
  const right = actual as Record<string, unknown>;
  const problems: string[] = [];
  const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])].sort();
  for (const key of keys) {
    const at = `${where}.${key}`;
    if (!Object.hasOwn(left, key)) problems.push(`多出字段：${at}（实际有 ${show(right[key])}）`);
    else if (!Object.hasOwn(right, key))
      problems.push(`缺少字段：${at}（期望是 ${show(left[key])}）`);
    else problems.push(...diffValues(at, left[key], right[key]));
  }
  return problems;
}
