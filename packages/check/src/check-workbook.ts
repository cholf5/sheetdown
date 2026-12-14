/**
 * 把 workbook 的错误与警告摊平成 `sd check --json` 的形状。
 *
 * 这一层只做"分配与统计"：读取靠 `openWorkbook`，规范化比较靠 codec 的 parse→serialize。
 * `layout/not-canonical` 只在这一层产生：它描述"字节不是规范形态，但语义没问题"。
 */

import {
  canonicalizeIndex,
  canonicalizeTsv,
  loadMeta,
  parseFormulaTsv,
  parseStyleCss,
  saveMeta,
  serializeFormulaTsv,
  serializeStyleCss,
} from '@sheetdown/codec';
import type { CheckIssue, CheckReport, IssueLevel, WorkbookIssue } from '@sheetdown/model';
import { CHECK_JSON_VERSION } from '@sheetdown/model';
import { joinPath, openWorkbook, type Storage } from '@sheetdown/workbook';

function toCheckIssue(issue: WorkbookIssue): CheckIssue {
  return {
    level: issue.level,
    code: issue.code,
    file: issue.file ?? '',
    ...(issue.sheet === undefined ? {} : { sheet: issue.sheet }),
    ...(issue.row === undefined ? {} : { row: issue.row }),
    ...(issue.column === undefined ? {} : { col: issue.column }),
    message: issue.message,
  };
}

/** 各受管文件的规范形态；返回 `null` 表示有 error，谈不上"只是格式不规范"。 */
type Canonicalize = (source: string) => string | null;

const canonicalData: Canonicalize = (source) => canonicalizeTsv(source).text;

const canonicalStyle: Canonicalize = (source) => {
  const parsed = parseStyleCss(source);
  if (parsed.issues.some((issue) => issue.level === 'error')) return null;
  return serializeStyleCss(parsed.rules);
};

const canonicalFormula: Canonicalize = (source) => {
  const parsed = parseFormulaTsv(source);
  if (parsed.issues.some((issue) => issue.level === 'error')) return null;
  return serializeFormulaTsv(parsed.formulas);
};

const canonicalMeta: Canonicalize = (source) => {
  const parsed = loadMeta(source);
  if (parsed.meta === null) return null;
  return saveMeta(parsed.meta);
};

const canonicalIndex: Canonicalize = (source) => canonicalizeIndex(source);

export async function checkWorkbook(storage: Storage, dir: string): Promise<CheckReport> {
  const opened = await openWorkbook(storage, dir);
  const issues: CheckIssue[] = opened.issues.map(toCheckIssue);

  const errorFiles = new Set(
    opened.issues
      .filter((issue) => issue.level === 'error' && issue.file !== undefined)
      .map((issue) => issue.file as string),
  );
  const unreadableLayout = opened.issues.some((issue) => issue.code === 'workbook/v1-layout');

  if (!unreadableLayout) {
    const consider = async (
      file: string,
      read: () => Promise<string | null>,
      canonicalize: Canonicalize,
    ): Promise<void> => {
      if (errorFiles.has(file)) return;
      const source = await read();
      if (source === null) return;
      const normalized = canonicalize(source);
      if (normalized === null || normalized === source) return;
      const level: IssueLevel = 'warn';
      issues.push({
        level,
        code: 'layout/not-canonical',
        file,
        message: '字节不是规范形态（语义没问题）；可以用 sd fmt 规范化。',
      });
    };

    await consider(
      'index.sd',
      async () =>
        opened.project.index.exists ? storage.readText(joinPath(dir, 'index.sd')) : null,
      canonicalIndex,
    );

    for (const sheet of opened.sheets) {
      const base = `${sheet.dir}/`;
      await consider(
        `${base}data.tsv`,
        () => storage.readText(joinPath(dir, sheet.dir, 'data.tsv')),
        canonicalData,
      );
      await consider(
        `${base}style.css`,
        () => storage.readText(joinPath(dir, sheet.dir, 'style.css')),
        canonicalStyle,
      );
      await consider(
        `${base}meta.toml`,
        () => storage.readText(joinPath(dir, sheet.dir, 'meta.toml')),
        canonicalMeta,
      );
      await consider(
        `${base}formula.tsv`,
        () => storage.readText(joinPath(dir, sheet.dir, 'formula.tsv')),
        canonicalFormula,
      );
    }
  }

  const errors = issues.filter((issue) => issue.level === 'error').length;
  return {
    version: CHECK_JSON_VERSION,
    issues,
    summary: { errors, warnings: issues.length - errors },
  };
}
