/**
 * `sd` 的命令行入口逻辑。
 *
 * 这一层只做：解析参数 → 拿 fs 适配器 → 调 `checkWorkbook` → 打印 → 给退出码。
 * 任何校验规则都不允许写在这里。
 */
import { statSync } from 'node:fs';
import { checkWorkbook } from '@sheetdown/check';
import type { CheckReport } from '@sheetdown/model';
import { createFileSystemStorage } from '@sheetdown/workbook';

export const EXIT_OK = 0;
export const EXIT_ERRORS = 1;
export const EXIT_USAGE = 2;

export interface RunIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

const USAGE = `用法：
  sd check <目录>          人读输出
  sd check <目录> --json   输出 sd check --json 契约（version 1）

退出码：0 = 无 error（有 warn 也是 0），1 = 有 error，2 = 用法错。
`;

function statKind(path: string): 'file' | 'directory' | null {
  try {
    const stats = statSync(path);
    return stats.isDirectory() ? 'directory' : 'file';
  } catch {
    return null;
  }
}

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

export async function run(argv: readonly string[], io: RunIo): Promise<number> {
  const [command, ...rest] = argv;
  if (command !== 'check') {
    io.stderr(USAGE);
    return EXIT_USAGE;
  }

  let json = false;
  const positional: string[] = [];
  for (const arg of rest) {
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg.startsWith('-')) {
      io.stderr(`未知参数：${arg}\n${USAGE}`);
      return EXIT_USAGE;
    }
    positional.push(arg);
  }

  if (positional.length !== 1) {
    io.stderr(USAGE);
    return EXIT_USAGE;
  }

  const target = positional[0] as string;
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
  io.stdout(json ? formatJson(report) : formatHuman(report));
  return report.summary.errors > 0 ? EXIT_ERRORS : EXIT_OK;
}
