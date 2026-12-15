/**
 * `sd` 的命令行入口逻辑。
 *
 * 这一层只做：解析参数 → 拿现成的适配器 → 调 check / import → 打印 → 给退出码。
 * 任何校验或写入规则都不允许写在这里。
 */
import { existsSync, statSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { type McpSession, openMcpSession } from '@sheetdown/mcp';
import type { CheckReport, ImportResult } from '@sheetdown/model';
import {
  applyFormat,
  baseName,
  checkWorkbook,
  createFileSystemStorage,
  DocumentOpenError,
  exportInputFromOpened,
  openWorkbook,
  planFormat,
  sheetNameProblem,
  WriteWorkbookError,
  writeWorkbook,
} from '@sheetdown/workbook';
import { exportXlsx, importXlsxFile } from '@sheetdown/xlsx';

export const EXIT_OK = 0;
export const EXIT_ERRORS = 1;
export const EXIT_USAGE = 2;

export interface RunIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  /** `sd mcp` 从 stdin 读 JSON-RPC；其它命令不用。 */
  readonly stdin?: NodeJS.ReadableStream;
}

const USAGE = `用法：
  sd check <目录>                人读输出
  sd check <目录> --json         输出 sd check --json 契约（version 1）
  sd check <目录> --strict-schema
                                 把 schema/* 与 header/* 类诊断当失败（退出码 1）；
                                 可与其他选项同用，不改它们的 level / JSON 字段
  sd fmt <目录>                  把受管文件写成规范形态（已有 error 就不动）
  sd fmt <目录> --check          只检查不写：已规范 0，需要格式化 1
  sd init <目录>                 建一个最小 workbook（只写 index.sd，不编示例表）
  sd import <xlsx> <目标目录> [--json]
                                 把 xlsx 写成新的 workbook 目录（目标必须为空）
  sd export <目录> <输出.xlsx> [--force]
                                 把 workbook 目录导出成 xlsx；源有 error 就不导
  sd mcp <目录> [--allow-write]
                                 启动 MCP server（stdio）；默认只读，写入必须显式加 --allow-write

退出码：0 = 成功（有 warn 也算 0），1 = 有 error / 写入失败 / 目标已存在 / 需要格式化，
        2 = 用法错。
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
  /** `--check`：只检查不写（只有 `sd fmt` 认它） */
  readonly dryRun: boolean;
  /** `--strict-schema`：只给 `sd check`；schema/* 与 header/* 也返回非零退出 */
  readonly strictSchema: boolean;
  /** `--allow-write`：只给 `sd mcp`；默认只读 */
  readonly allowWrite: boolean;
  readonly problem: string | null;
}

function parseArgs(args: readonly string[]): ParsedArgs {
  const positional: string[] = [];
  let json = false;
  let force = false;
  let dryRun = false;
  let strictSchema = false;
  let allowWrite = false;
  for (const arg of args) {
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--force') {
      force = true;
      continue;
    }
    if (arg === '--check') {
      dryRun = true;
      continue;
    }
    if (arg === '--strict-schema') {
      strictSchema = true;
      continue;
    }
    if (arg === '--allow-write') {
      allowWrite = true;
      continue;
    }
    if (arg.startsWith('-'))
      return {
        positional,
        json,
        force,
        dryRun,
        strictSchema,
        allowWrite,
        problem: `未知参数：${arg}`,
      };
    positional.push(arg);
  }
  return { positional, json, force, dryRun, strictSchema, allowWrite, problem: null };
}

/** `--strict-schema` 只提升 schema 与表头类诊断；文档完整性类 error 的语义不变。 */
function isStrictSchemaCode(code: string): boolean {
  return code.startsWith('schema/') || code.startsWith('header/');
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
  if (parsed.force || parsed.dryRun || parsed.allowWrite) {
    io.stderr(`check 不接受 --force / --check / --allow-write（它本身就是只读的）\n${USAGE}`);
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
  if (report.summary.errors > 0) return EXIT_ERRORS;
  if (parsed.strictSchema && report.issues.some((issue) => isStrictSchemaCode(issue.code))) {
    return EXIT_ERRORS;
  }
  return EXIT_OK;
}

async function runImport(args: readonly string[], io: RunIo): Promise<number> {
  const parsed = parseArgs(args);
  if (parsed.problem !== null) {
    io.stderr(`${parsed.problem}\n${USAGE}`);
    return EXIT_USAGE;
  }
  if (parsed.force || parsed.dryRun || parsed.strictSchema || parsed.allowWrite) {
    io.stderr(
      `import 不接受 --force / --check / --strict-schema / --allow-write（目标非空就是不导）\n${USAGE}`,
    );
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
  if (parsed.json || parsed.dryRun || parsed.strictSchema || parsed.allowWrite) {
    io.stderr(
      `export 没有 --json / --check / --strict-schema / --allow-write（导出的结果就是那个 xlsx 文件）\n${USAGE}`,
    );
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
    const input = exportInputFromOpened(opened);
    const bytes = await exportXlsx(input);
    await writeFile(output, bytes);
    io.stdout(
      formatExportHuman(
        output,
        input.sheets.map((sheet) => ({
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

/** `sd fmt` 的人读输出：一行一个文件，末尾汇总。 */
export function formatFileList(verb: string, files: readonly string[]): string {
  const lines = [`${verb} ${files.length} 个文件：`];
  for (const file of files) lines.push(`  ${file}`);
  return `${lines.join('\n')}\n`;
}

export function formatInitHuman(target: string, written: readonly string[]): string {
  const lines = [`已创建 workbook：${target}`];
  for (const file of written) lines.push(`  ${file}`);
  lines.push('', '下一步（这个 workbook 还没有 sheet）：');
  lines.push(
    `  - 手工建：新建 ${target}/<sheet>/data.tsv，第一行是表头、单元格用 TAB 分隔；目录名就是 sheet 名。`,
  );
  lines.push(
    '  - 从 Excel 导入：sd import 表.xlsx <新目录>（import 要求目标为空，会自己建目录）。',
  );
  lines.push(`  - 检查与规范化：sd check ${target}、sd fmt ${target}`);
  return `${lines.join('\n')}\n`;
}

async function runFmt(args: readonly string[], io: RunIo): Promise<number> {
  const parsed = parseArgs(args);
  if (parsed.problem !== null) {
    io.stderr(`${parsed.problem}\n${USAGE}`);
    return EXIT_USAGE;
  }
  // fmt 不开 --json：机器接口是 sd check --json，再开一套只会多一份要维护的契约。
  if (parsed.json) {
    io.stderr(`fmt 没有 --json（机器接口用 sd check --json）\n${USAGE}`);
    return EXIT_USAGE;
  }
  if (parsed.force) {
    io.stderr(`fmt 不接受 --force\n${USAGE}`);
    return EXIT_USAGE;
  }
  if (parsed.strictSchema) {
    io.stderr(`fmt 不接受 --strict-schema（它是 sd check 的开关）\n${USAGE}`);
    return EXIT_USAGE;
  }
  if (parsed.allowWrite) {
    io.stderr(`fmt 不接受 --allow-write（它是 sd mcp 的开关）\n${USAGE}`);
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

  const storage = createFileSystemStorage();

  // 有 error 就不 fmt：一个字节也不写，先把 error 修掉（只处理 warn 级的 layout/not-canonical）。
  const report = await checkWorkbook(storage, target);
  if (report.summary.errors > 0) {
    io.stderr(formatHuman(report));
    io.stderr(`有 ${report.summary.errors} 个错误，不格式化（清单见 sd check）。\n`);
    return EXIT_ERRORS;
  }

  const plan = await planFormat(storage, target);
  if (plan.blocked.length > 0) {
    for (const item of plan.blocked) io.stderr(`  [跳过] ${item.file}  ${item.message}\n`);
    io.stderr(`有 ${plan.blocked.length} 个文件不能安全规范化，这次一个文件也不写。\n`);
    return EXIT_ERRORS;
  }

  if (plan.changes.length === 0) {
    io.stdout('无需格式化：所有受管文件都是规范形态。\n');
    return EXIT_OK;
  }

  const files = plan.changes.map((change) => change.file);
  if (parsed.dryRun) {
    io.stdout(formatFileList('需要格式化', files));
    return EXIT_ERRORS;
  }

  try {
    await applyFormat(storage, target, plan.changes);
  } catch (error) {
    io.stderr(`${errorMessage(error)}\n`);
    return EXIT_ERRORS;
  }
  io.stdout(formatFileList('已格式化', files));
  return EXIT_OK;
}

async function runInit(args: readonly string[], io: RunIo): Promise<number> {
  const parsed = parseArgs(args);
  if (parsed.problem !== null) {
    io.stderr(`${parsed.problem}\n${USAGE}`);
    return EXIT_USAGE;
  }
  if (parsed.json || parsed.force || parsed.dryRun || parsed.strictSchema || parsed.allowWrite) {
    io.stderr(`init 不接受 --json / --force / --check / --strict-schema / --allow-write\n${USAGE}`);
    return EXIT_USAGE;
  }
  if (parsed.positional.length !== 1) {
    io.stderr(USAGE);
    return EXIT_USAGE;
  }

  const target = (parsed.positional[0] as string).replace(/[\\/]+$/u, '');
  if (target === '..') {
    io.stderr(`workbook 名不合法：${target}（要给一个目录名，比如 sd init demo）\n`);
    return EXIT_USAGE;
  }
  // `.` 是"就在这个目录里建"：目录名已经存在，纠结的是它是空的还是非空的，不是名字好不好。
  if (target !== '.') {
    const problem = sheetNameProblem(baseName(target));
    if (problem !== null) {
      io.stderr(`workbook 名不合法：${baseName(target)}（${problem}）\n`);
      return EXIT_USAGE;
    }
  }
  if (statKind(target) === 'file') {
    io.stderr(`目标已存在且不是目录：${target}\n`);
    return EXIT_ERRORS;
  }

  // init 比 import 严：只认**空目录**。import 还认"只有 index.sd 的空 workbook"，
  // 但 `sd init` 对着已经建好的 workbook 再来一次，不该假装成功。
  const storage = createFileSystemStorage();
  if (statKind(target) === 'directory') {
    const entries = await storage.listDir(target);
    if (entries.length > 0) {
      io.stderr(`目标目录非空：${target}（init 不覆盖已有内容）\n`);
      return EXIT_ERRORS;
    }
  }

  try {
    // 只写 index.sd：不编示例表，不建 sheet 目录（空表会立刻变成"有 0 行数据"的真表）。
    const { written } = await writeWorkbook(storage, target, { sheets: [] });
    io.stdout(formatInitHuman(target, written));
    return EXIT_OK;
  } catch (error) {
    // 共用 writeWorkbook 的"不覆盖"守卫，只把话说给 init 听
    if (error instanceof WriteWorkbookError && error.code === 'target-not-empty') {
      io.stderr(`目标目录非空：${target}（init 不覆盖已有内容）\n`);
      return EXIT_ERRORS;
    }
    io.stderr(`${errorMessage(error)}\n`);
    return EXIT_ERRORS;
  }
}

async function runMcp(args: readonly string[], io: RunIo): Promise<number> {
  const parsed = parseArgs(args);
  if (parsed.problem !== null) {
    io.stderr(`${parsed.problem}\n${USAGE}`);
    return EXIT_USAGE;
  }
  if (parsed.json || parsed.force || parsed.dryRun || parsed.strictSchema) {
    io.stderr(
      `mcp 不接受 --json / --force / --check / --strict-schema（只认目录与 --allow-write）\n${USAGE}`,
    );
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

  let session: McpSession;
  try {
    session = await openMcpSession({
      dir: target,
      allowWrite: parsed.allowWrite,
      storage: createFileSystemStorage(),
    });
  } catch (error) {
    // 不是合法 workbook（缺 index.sd、v1 布局等）→ 启动即失败，说清为什么。
    const detail = errorMessage(error);
    const code = error instanceof DocumentOpenError ? `（${error.code}）` : '';
    io.stderr(`不是可用的 workbook：${target}${code}\n${detail}\n`);
    return EXIT_ERRORS;
  }

  try {
    await session.serve(io.stdin ?? process.stdin, {
      write: (chunk) => io.stdout(chunk),
    });
  } catch (error) {
    io.stderr(`${errorMessage(error)}\n`);
    return EXIT_ERRORS;
  }
  return EXIT_OK;
}

export async function run(argv: readonly string[], io: RunIo): Promise<number> {
  const [command, ...rest] = argv;
  if (command === 'check') return runCheck(rest, io);
  if (command === 'fmt') return runFmt(rest, io);
  if (command === 'init') return runInit(rest, io);
  if (command === 'import') return runImport(rest, io);
  if (command === 'export') return runExport(rest, io);
  if (command === 'mcp') return runMcp(rest, io);

  io.stderr(USAGE);
  return EXIT_USAGE;
}
