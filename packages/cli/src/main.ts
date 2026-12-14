/**
 * `sd` 的命令行入口逻辑。
 *
 * 这一层只做：解析参数 → 拿现成的适配器 → 调 check / import → 打印 → 给退出码。
 * 任何校验或写入规则都不允许写在这里。
 */
import { existsSync, statSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import type { CheckReport, ExportSheetInput, ImportResult } from '@sheetdown/model';
import {
  checkWorkbook,
  createFileSystemStorage,
  openWorkbook,
  writeWorkbook,
} from '@sheetdown/workbook';
import { exportXlsx, importXlsxFile } from '@sheetdown/xlsx';

export const EXIT_OK = 0;
export const EXIT_ERRORS = 1;
export const EXIT_USAGE = 2;

export interface RunIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

const USAGE = `用法：
  sd check <目录>                人读输出
  sd check <目录> --json         输出 sd check --json 契约（version 1）
  sd import <xlsx> <目标目录> [--json]
                                 把 xlsx 写成新的 workbook 目录（目标必须为空）
  sd export <目录> <输出.xlsx> [--force]
                                 把 workbook 目录导出成 xlsx；源有 error 就不导

退出码：0 = 成功（有 warn 也算 0），1 = 有 error / 写入失败 / 目标已存在，2 = 用法错。
`;

function statKind(target: string): 'file' | 'directory' | null {
  try {
    return statSync(target).isDirectory() ? 'directory' : 'file';
  } catch {
    return null;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface ParsedArgs {
  readonly positional: readonly string[];
  readonly json: boolean;
  readonly force: boolean;
  readonly problem: string | null;
}

function parseArgs(args: readonly string[]): ParsedArgs {
  const positional: string[] = [];
  let json = false;
  let force = false;
  for (const arg of args) {
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--force') {
      force = true;
      continue;
    }
    if (arg.startsWith('-')) return { positional, json, force, problem: `未知参数：${arg}` };
    positional.push(arg);
  }
  return { positional, json, force, problem: null };
}

const columnsOf = (rows: readonly (readonly unknown[])[]): number => rows[0]?.length ?? 0;

/** 人读输出：位置信息只在这里出现（不进 JSON）。 */
export function formatHuman(report: CheckReport): string {
  if (report.issues.length === 0) return '无问题。\n';

  const lines = report.issues.map((issue) => {
    const location =
      issue.file === ''
        ? ''
        : issue.row === undefined
          ? issue.file
          : `${issue.file}:${issue.row}${issue.col === undefined ? '' : `:${issue.col}`}`;
    return `  [${issue.level}] ${location}  ${issue.message}`;
  });
  lines.push(`发现 ${report.summary.errors} 个错误、${report.summary.warnings} 个警告。`);
  return `${lines.join('\n')}\n`;
}

/** JSON 输出：契约要求固定键序，所以直接序列化报告对象；带一个结尾换行。 */
export function formatJson(report: CheckReport): string {
  return `${JSON.stringify(report)}\n`;
}

export const IMPORT_JSON_VERSION = 1;

export function formatImportHuman(target: string, result: ImportResult): string {
  const lines = [`已写入 ${target}：`];
  for (const sheet of result.sheets) {
    lines.push(`  ${sheet.name}  ${sheet.rows.length} 行 × ${columnsOf(sheet.rows)} 列`);
  }

  if (result.discards.length === 0) {
    lines.push('丢弃报告：无。');
  } else {
    lines.push(`丢弃报告（共 ${result.discards.length} 条）：`);
    for (const discard of result.discards) {
      lines.push(`  ${discard.sheet}  ${discard.feature}  ${discard.detail}`);
    }
  }

  return `${lines.join('\n')}\n`;
}

export function formatImportJson(result: ImportResult, written: readonly string[]): string {
  const payload = {
    version: IMPORT_JSON_VERSION,
    sheets: result.sheets.map((sheet) => ({
      name: sheet.name,
      rows: sheet.rows.length,
      cols: columnsOf(sheet.rows),
    })),
    written,
    discards: result.discards,
  };
  return `${JSON.stringify(payload)}\n`;
}

async function runCheck(args: readonly string[], io: RunIo): Promise<number> {
  const parsed = parseArgs(args);
  if (parsed.problem !== null) {
    io.stderr(`${parsed.problem}\n${USAGE}`);
    return EXIT_USAGE;
  }
  if (parsed.force) {
    io.stderr(`check 不接受 --force\n${USAGE}`);
    return EXIT_USAGE;
  }
  if (parsed.positional.length !== 1) {
    io.stderr(USAGE);
    return EXIT_USAGE;
  }

  const target = parsed.positional[0] as string;
  const kind = statKind(target);
  if (kind === null) {
    io.stderr(`路径不存在：${target}\n`);
    return EXIT_USAGE;
  }
  if (kind !== 'directory') {
    io.stderr(`不是目录：${target}\n`);
    return EXIT_USAGE;
  }

  const report = await checkWorkbook(createFileSystemStorage(), target);
  io.stdout(parsed.json ? formatJson(report) : formatHuman(report));
  return report.summary.errors > 0 ? EXIT_ERRORS : EXIT_OK;
}

async function runImport(args: readonly string[], io: RunIo): Promise<number> {
  const parsed = parseArgs(args);
  if (parsed.problem !== null) {
    io.stderr(`${parsed.problem}\n${USAGE}`);
    return EXIT_USAGE;
  }
  if (parsed.force) {
    io.stderr(`import 不接受 --force（目标非空就是不导）\n${USAGE}`);
    return EXIT_USAGE;
  }
  if (parsed.positional.length !== 2) {
    io.stderr(USAGE);
    return EXIT_USAGE;
  }

  const [source, target] = parsed.positional as [string, string];
  if (statKind(source) !== 'file') {
    io.stderr(`不是文件或不存在：${source}\n`);
    return EXIT_USAGE;
  }
  if (statKind(target) === 'file') {
    io.stderr(`目标不是目录：${target}\n`);
    return EXIT_USAGE;
  }

  try {
    const imported = await importXlsxFile(source);
    const { written } = await writeWorkbook(createFileSystemStorage(), target, {
      sheets: imported.sheets.map((sheet) => ({
        name: sheet.name,
        rows: sheet.rows,
        formulas: sheet.formulas,
      })),
    });
    io.stdout(
      parsed.json ? formatImportJson(imported, written) : formatImportHuman(target, imported),
    );
    return EXIT_OK;
  } catch (error) {
    io.stderr(`${errorMessage(error)}\n`);
    return EXIT_ERRORS;
  }
}

export function formatExportHuman(
  output: string,
  sheets: readonly { name: string; rows: number; cols: number }[],
): string {
  const lines = [`已导出 ${sheets.length} 个 sheet 到 ${output}：`];
  for (const sheet of sheets) {
    lines.push(`  ${sheet.name}  ${sheet.rows} 行 × ${sheet.cols} 列`);
  }
  return `${lines.join('\n')}\n`;
}

async function runExport(args: readonly string[], io: RunIo): Promise<number> {
  const parsed = parseArgs(args);
  if (parsed.problem !== null) {
    io.stderr(`${parsed.problem}\n${USAGE}`);
    return EXIT_USAGE;
  }
  if (parsed.json) {
    io.stderr(`export 没有 --json（导出的结果就是那个 xlsx 文件）\n${USAGE}`);
    return EXIT_USAGE;
  }
  if (parsed.positional.length !== 2) {
    io.stderr(USAGE);
    return EXIT_USAGE;
  }

  const [dir, output] = parsed.positional as [string, string];
  if (statKind(dir) !== 'directory') {
    io.stderr(`不是目录或不存在：${dir}\n`);
    return EXIT_USAGE;
  }
  if (statKind(output) === 'directory') {
    io.stderr(`输出是目录，不是文件：${output}\n`);
    return EXIT_USAGE;
  }
  if (existsSync(output) && !parsed.force) {
    io.stderr(`输出已存在：${output}（要覆盖就加 --force）\n`);
    return EXIT_ERRORS;
  }

  const storage = createFileSystemStorage();

  // 先检查：源有 error 就一个字节也不导。半个表比没有表更糟。
  const report = await checkWorkbook(storage, dir);
  if (report.summary.errors > 0) {
    io.stderr(formatHuman(report));
    io.stderr(`源有 ${report.summary.errors} 个错误，不导出。\n`);
    return EXIT_ERRORS;
  }

  try {
    const opened = await openWorkbook(storage, dir);
    const sheets: readonly ExportSheetInput[] = opened.sheets.map((sheet) => ({
      // Excel 表名用目录名（sheet 的规范名）；meta.name 是显示名，不参与
      name: sheet.dir,
      rows: sheet.data,
      formulas: sheet.formulas,
      ...(sheet.freezeRows === null && sheet.freezeCols === null
        ? {}
        : { freeze: { rows: sheet.freezeRows ?? 0, cols: sheet.freezeCols ?? 0 } }),
    }));
    const bytes = await exportXlsx({ sheets });
    await writeFile(output, bytes);
    io.stdout(
      formatExportHuman(
        output,
        sheets.map((sheet) => ({
          name: sheet.name,
          rows: sheet.rows.length,
          cols: sheet.rows[0]?.length ?? 0,
        })),
      ),
    );
    return EXIT_OK;
  } catch (error) {
    io.stderr(`${errorMessage(error)}\n`);
    return EXIT_ERRORS;
  }
}

export async function run(argv: readonly string[], io: RunIo): Promise<number> {
  const [command, ...rest] = argv;
  if (command === 'check') return runCheck(rest, io);
  if (command === 'import') return runImport(rest, io);
  if (command === 'export') return runExport(rest, io);

  io.stderr(USAGE);
  return EXIT_USAGE;
}
