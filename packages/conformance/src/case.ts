/**
 * 用例格式的读取与校验。
 *
 * `case.json` 是语言无关的约定，格式见 `spec/conformance.md`。这里只做"读进来、形状对不对"，
 * 不做任何比较：比较规则在 `compare.ts`，执行在 `runner.ts`。
 *
 * 校验从严：形状不对的用例直接抛 `CaseFormatError`，不许"跳过这条"——悄悄少跑一条黄金用例
 * 比跑失败还糟。
 */

import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * 用例命令。`fmt-check` 是 `fmt --check`（只检查不写），`import` 是 `import <xlsx> <目录>`。
 * 用例名里的命令和 CLI 子命令一一对应，方便第二实现照着写 runner。
 */
export type ConformanceCommand = 'fmt' | 'fmt-check' | 'check' | 'import' | 'roundtrip';

const COMMANDS: readonly ConformanceCommand[] = [
  'fmt',
  'fmt-check',
  'check',
  'import',
  'roundtrip',
];

/** 期望的一条诊断。只比这五个键，不比 `message`（文案可以改，code 不能改）。 */
export interface ExpectedIssue {
  readonly level: 'error' | 'warn';
  readonly code: string;
  readonly file?: string;
  readonly sheet?: string;
  readonly row?: number;
  readonly col?: number;
}

/**
 * 一条期望的丢弃报告（导入侧 `{sheet, feature, count, location}`）。
 *
 * `detail` 是给人看的句子（"共 N 处，首个在 …"），不进契约；`count` 与 `location` 进。
 */
export interface ExpectedDiscard {
  readonly sheet: string;
  readonly feature: string;
  readonly count: number;
  readonly location: string;
}

export interface CaseExpect {
  /** 用例命令（`check` / `fmt` / `fmt-check` / `import` / `roundtrip`）的退出码。 */
  readonly exitCode: number;
  /** `sd check --json` 在 `input/` 上的诊断，按多重集比较。 */
  readonly issues: readonly ExpectedIssue[];
  /** 期望发现的 sheet 目录名，按显示顺序。不给就不比。 */
  readonly sheets?: readonly string[];
  /** 期望的丢弃报告，按顺序比（roundtrip / import 用）。不给就不比。 */
  readonly discards?: readonly ExpectedDiscard[];
}

export interface ConformanceCase {
  readonly version: 1;
  readonly name: string;
  readonly command: ConformanceCommand;
  /** workbook 相对用例根的路径，默认 `input`。 */
  readonly workbook?: string;
  /** `import` 用例的目标目录（相对用例根，必须已存在且非空）。 */
  readonly target?: string;
  /** 这条用例守的是哪条规范、为什么值得一条。 */
  readonly why: string;
  /** 对应 `spec/` 的章节号，如 `02 §4`。 */
  readonly spec: readonly string[];
  readonly expect: CaseExpect;
}

export interface LoadedCase {
  /** `cases/` 下的相对路径（`/` 分隔），也是 `case.json` 里的 `name`。 */
  readonly name: string;
  /** 用例目录的绝对路径。 */
  readonly dir: string;
  readonly testCase: ConformanceCase;
}

export class CaseFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CaseFormatError';
  }
}

function fail(where: string, message: string): never {
  throw new CaseFormatError(`${where}：${message}`);
}

function readString(value: unknown, where: string, key: string): string {
  if (typeof value !== 'string' || value.length === 0) fail(where, `${key} 必须是非空字符串`);
  return value;
}

function readIssue(value: unknown, where: string, index: number): ExpectedIssue {
  const at = `${where} issues[${index}]`;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail(at, '必须是一个对象');
  }
  const record = value as Record<string, unknown>;
  const level = record.level;
  if (level !== 'error' && level !== 'warn') fail(at, "level 必须是 'error' 或 'warn'");
  const code = readString(record.code, at, 'code');

  const file = record.file === undefined ? undefined : readString(record.file, at, 'file');
  const sheet = record.sheet === undefined ? undefined : readString(record.sheet, at, 'sheet');
  const position = (key: 'row' | 'col'): number | undefined => {
    const raw = record[key];
    if (raw === undefined) return undefined;
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1) {
      fail(at, `${key} 必须是 ≥ 1 的整数`);
    }
    return raw;
  };
  const row = position('row');
  const col = position('col');

  return {
    level,
    code,
    ...(file === undefined ? {} : { file }),
    ...(sheet === undefined ? {} : { sheet }),
    ...(row === undefined ? {} : { row }),
    ...(col === undefined ? {} : { col }),
  };
}

function readExpect(value: unknown, where: string): CaseExpect {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail(`${where} expect`, '必须是一个对象');
  }
  const record = value as Record<string, unknown>;
  const exitCode = record.exitCode;
  if (typeof exitCode !== 'number' || !Number.isInteger(exitCode)) {
    fail(`${where} expect.exitCode`, '必须是整数');
  }
  if (!Array.isArray(record.issues)) fail(`${where} expect.issues`, '必须是数组');
  const issues = record.issues.map((issue, index) => readIssue(issue, `${where} expect`, index));

  const sheets = record.sheets;
  let names: readonly string[] | undefined;
  if (sheets !== undefined) {
    if (!Array.isArray(sheets)) fail(`${where} expect.sheets`, '必须是字符串数组');
    names = sheets.map((sheet, index) =>
      readString(sheet, `${where} expect.sheets[${index}]`, 'sheet 目录名'),
    );
  }

  const discards = record.discards;
  let expectedDiscards: readonly ExpectedDiscard[] | undefined;
  if (discards !== undefined) {
    if (!Array.isArray(discards)) fail(`${where} expect.discards`, '必须是数组');
    expectedDiscards = discards.map((discard, index) => {
      const at = `${where} expect.discards[${index}]`;
      if (typeof discard !== 'object' || discard === null || Array.isArray(discard)) {
        fail(at, '必须是一个对象');
      }
      const item = discard as Record<string, unknown>;
      if (typeof item.count !== 'number' || !Number.isInteger(item.count) || item.count < 0) {
        fail(at, 'count 必须是非负整数');
      }
      return {
        sheet: readString(item.sheet, at, 'sheet'),
        feature: readString(item.feature, at, 'feature'),
        count: item.count,
        location: readString(item.location, at, 'location'),
      };
    });
  }

  return {
    exitCode,
    issues,
    ...(names === undefined ? {} : { sheets: names }),
    ...(expectedDiscards === undefined ? {} : { discards: expectedDiscards }),
  };
}

/** 解析一份 `case.json`；形状不对就抛。 */
export function parseCase(source: unknown, name: string): ConformanceCase {
  const where = `cases/${name}/case.json`;
  if (typeof source !== 'object' || source === null || Array.isArray(source)) {
    fail(where, '顶层必须是对象');
  }
  const record = source as Record<string, unknown>;

  if (record.version !== 1) fail(where, 'version 必须是 1（用例格式只升版，不猜旧格式）');
  const declaredName = readString(record.name, where, 'name');
  if (declaredName !== name) {
    fail(where, `name 必须等于用例目录的相对路径 ${JSON.stringify(name)}`);
  }
  const command = record.command;
  if (!COMMANDS.includes(command as ConformanceCommand)) {
    fail(where, `command 必须是 ${COMMANDS.join(' / ')} 之一`);
  }
  const why = readString(record.why, where, 'why');
  if (!Array.isArray(record.spec)) fail(where, 'spec 必须是字符串数组');
  const spec = record.spec.map((item, index) =>
    readString(item, `${where} spec[${index}]`, '章节'),
  );

  const workbook =
    record.workbook === undefined ? undefined : readString(record.workbook, where, 'workbook');

  return {
    version: 1,
    name: declaredName,
    command: command as ConformanceCommand,
    ...(workbook === undefined ? {} : { workbook }),
    why,
    spec,
    expect: readExpect(record.expect, where),
  };
}

async function findCaseFiles(dir: string, relative: string, out: string[]): Promise<void> {
  const entries = await readdir(path.join(dir, relative), { withFileTypes: true });
  for (const entry of entries) {
    const child = relative === '' ? entry.name : `${relative}/${entry.name}`;
    if (entry.isDirectory()) await findCaseFiles(dir, child, out);
    else if (entry.isFile() && entry.name === 'case.json') out.push(child);
  }
}

/**
 * 收集 `cases/` 下所有 `case.json`，按路径排序。
 *
 * 用例目录里除了 `case.json` / `input` / `expected` 之外的东西不参与（允许 README）。
 */
export async function loadCases(casesDir: string): Promise<LoadedCase[]> {
  const found: string[] = [];
  await findCaseFiles(casesDir, '', found);
  found.sort();

  const loaded: LoadedCase[] = [];
  for (const file of found) {
    const name = file.slice(0, -'/case.json'.length);
    const dir = path.join(casesDir, ...name.split('/'));
    const raw = await readFile(path.join(dir, 'case.json'), 'utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new CaseFormatError(`cases/${name}/case.json 不是合法 JSON：${message}`);
    }
    loaded.push({ name, dir, testCase: parseCase(parsed, name) });
  }

  return loaded;
}
