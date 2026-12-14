/**
 * 黄金用例 runner：读用例 → 在临时副本上跑 → 与 `expected/` 或 `case.json` 比。
 *
 * 一次也不碰仓库工作区：每个用例把 `input/` 拷到系统临时目录，跑完删掉。
 *
 * 命令语义直接复用现成 API（不起子进程），但**退出码按 CLI 契约模拟**：
 * - `check`：有 error → 1，否则 0；
 * - `fmt`：有 error 或语义自检拦住 → 1（一个字节也不写），否则 0；
 * - `fmt-check`：有 error / 需要格式化 → 1，已规范 → 0（永远不写）；
 * - `import`：写不进去（目标非空等）→ 1，且目标目录一个字节不变；
 * - `roundtrip`：源有 error → 1（与 `sd export` 一样不导），否则导出→导入，0。
 *
 * 这里没有 `--update`，也不会自动写回 `expected/`：拿实现覆盖期望值，等于把 bug 洗成规范。
 */

import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type {
  Cell,
  DiscardItem,
  ExportSheetInput,
  FormulaCell,
  ImportedSheet,
} from '@sheetdown/model';
import { colName } from '@sheetdown/model';
import {
  applyFormat,
  checkWorkbook,
  createFileSystemStorage,
  openWorkbook,
  planFormat,
  WriteWorkbookError,
  writeWorkbook,
} from '@sheetdown/workbook';
import { exportXlsx, importXlsx } from '@sheetdown/xlsx';
import { type ConformanceCommand, type LoadedCase, loadCases } from './case.js';
import { compareIssues, compareTrees, diffValues, readTree } from './compare.js';

export interface CaseResult {
  readonly name: string;
  readonly command: ConformanceCommand;
  /** 这条用例守的是哪条规范（失败时一起打出来，省得回头翻 case.json）。 */
  readonly why: string;
  /** 空数组 = 通过；否则每条是一段给人看的差异说明。 */
  readonly problems: readonly string[];
}

/** `expected/sheets.json` 里的单元格：文本是 JSON 字符串，数字写 `{ "number": "字面量" }`。 */
type SnapshotCell = string | { readonly number: string };

interface Snapshot {
  readonly sheets: readonly {
    readonly name: string;
    readonly rows: readonly (readonly SnapshotCell[])[];
    readonly formulas: readonly { readonly cell: string; readonly source: string }[];
  }[];
}

function snapshotCell(cell: Cell): SnapshotCell {
  return cell.kind === 'text' ? cell.value : { number: cell.literal };
}

function snapshotFormulas(
  formulas: readonly FormulaCell[],
): Snapshot['sheets'][number]['formulas'] {
  return [...formulas]
    .sort((a, b) => a.coordinate.row - b.coordinate.row || a.coordinate.col - b.coordinate.col)
    .map((formula) => ({
      cell: `${colName(formula.coordinate.col)}${formula.coordinate.row}`,
      source: formula.source,
    }));
}

function discardSnapshot(discards: readonly DiscardItem[]): unknown[] {
  // `detail` 是给人看的句子，不进契约；`count` 与 `location` 是数据。
  return discards.map((item) => ({
    sheet: item.sheet,
    feature: item.feature,
    count: item.count,
    location: item.location,
  }));
}

function snapshotOf(sheets: readonly ImportedSheet[]): Snapshot {
  return {
    sheets: sheets.map((sheet) => ({
      name: sheet.name,
      rows: sheet.rows.map((row) => row.map(snapshotCell)),
      formulas: snapshotFormulas(sheet.formulas),
    })),
  };
}

/** CLI 的 `export` 把 sheet 目录名当 Excel 表名（`meta.name` 只是显示名）。 */
function exportInput(
  sheets: Awaited<ReturnType<typeof openWorkbook>>['sheets'],
): ExportSheetInput[] {
  return sheets.map((sheet) => ({
    name: sheet.dir,
    rows: sheet.data,
    formulas: sheet.formulas,
    ...(sheet.freezeRows === null && sheet.freezeCols === null
      ? {}
      : { freeze: { rows: sheet.freezeRows ?? 0, cols: sheet.freezeCols ?? 0 } }),
  }));
}

function compareSheets(expected: readonly string[], actual: readonly string[]): string[] {
  if (expected.length === actual.length && expected.every((name, i) => name === actual[i])) {
    return [];
  }
  return [`发现的 sheet 不同：\n期望 ${JSON.stringify(expected)}\n实际 ${JSON.stringify(actual)}`];
}

export async function runCase(loaded: LoadedCase): Promise<CaseResult> {
  const { dir, testCase, name } = loaded;
  const problems: string[] = [];
  const storage = createFileSystemStorage();
  const workspace = await mkdtemp(path.join(tmpdir(), 'sheetdown-conformance-'));

  try {
    const copiedInput = path.join(workspace, 'input');
    await cp(path.join(dir, 'input'), copiedInput, { recursive: true });

    const workbookRelative = testCase.workbook ?? 'input';
    const workbook = path.join(workspace, ...workbookRelative.split('/'));

    const report = await checkWorkbook(storage, workbook);
    const opened = await openWorkbook(storage, workbook);

    problems.push(...compareIssues(testCase.expect.issues, report.issues));
    if (testCase.expect.sheets !== undefined) {
      problems.push(
        ...compareSheets(
          testCase.expect.sheets,
          opened.sheets.map((sheet) => sheet.dir),
        ),
      );
    }

    let exitCode = 0;

    switch (testCase.command) {
      case 'check': {
        exitCode = report.summary.errors > 0 ? 1 : 0;
        break;
      }
      case 'fmt-check': {
        // 与 `sd fmt --check` 同序：先看有没有 error，再看需不需要格式化；两种都写盘。
        if (report.summary.errors > 0) {
          exitCode = 1;
        } else {
          const plan = await planFormat(storage, workbook);
          exitCode = plan.blocked.length > 0 || plan.changes.length > 0 ? 1 : 0;
        }
        problems.push(
          ...compareTrees(await readTree(path.join(dir, 'input')), await readTree(copiedInput)),
        );
        break;
      }
      case 'import': {
        // 输入 xlsx 由导出造出来（仓库里不放二进制）；目标目录用夹具的非空目录，
        // 断言拒写 + 目标逐字节不变。与 `sd import` 一样：任何写入失败都折成退出码 1。
        const targetFixture = path.join(dir, ...(testCase.target ?? '').split('/'));
        const target = path.join(workspace, 'target');
        await cp(targetFixture, target, { recursive: true });

        const bytes = await exportXlsx({ sheets: exportInput(opened.sheets) });
        const imported = await importXlsx(bytes);
        try {
          await writeWorkbook(storage, target, {
            sheets: imported.sheets.map((sheet) => ({
              name: sheet.name,
              rows: sheet.rows,
              formulas: sheet.formulas,
            })),
          });
        } catch (error) {
          exitCode = 1;
          if (!(error instanceof WriteWorkbookError)) {
            const message = error instanceof Error ? error.message : String(error);
            problems.push(`import 失败的不是 WriteWorkbookError（${message}），退出码对但原因不对`);
          }
        }
        problems.push(...compareTrees(await readTree(targetFixture), await readTree(target)));
        break;
      }
      case 'fmt': {
        // 与 `sd fmt` 完全同序：有 error 先拒；语义自检拦住也拒；没有要改的就不写。
        if (report.summary.errors > 0) {
          exitCode = 1;
        } else {
          const plan = await planFormat(storage, workbook);
          if (plan.blocked.length > 0) {
            exitCode = 1;
            for (const blocked of plan.blocked) {
              problems.push(`fmt 被拦住：${blocked.file}（${blocked.reason}）${blocked.message}`);
            }
          } else if (plan.changes.length > 0) {
            await applyFormat(storage, workbook, plan.changes);
          }
        }
        break;
      }
      case 'roundtrip': {
        if (report.summary.errors > 0) {
          exitCode = 1;
          break;
        }
        const bytes = await exportXlsx({ sheets: exportInput(opened.sheets) });
        const imported = await importXlsx(bytes);
        let expectedSnapshot: unknown;
        try {
          expectedSnapshot = JSON.parse(
            await readFile(path.join(dir, 'expected', 'sheets.json'), 'utf8'),
          );
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === 'ENOENT') {
            problems.push('缺少 expected/sheets.json（roundtrip 用例的语义快照）');
            break;
          }
          throw error;
        }
        problems.push(...diffValues('sheets.json', expectedSnapshot, snapshotOf(imported.sheets)));
        const expectedDiscards = testCase.expect.discards;
        if (expectedDiscards !== undefined) {
          problems.push(
            ...diffValues('discards', expectedDiscards, discardSnapshot(imported.discards)),
          );
        }
        break;
      }
    }

    if (exitCode !== testCase.expect.exitCode) {
      problems.push(`退出码不同：期望 ${testCase.expect.exitCode}，实际 ${exitCode}`);
    }

    if (testCase.command === 'fmt') {
      if (testCase.expect.exitCode === 0) {
        const expectedDir = path.join(dir, 'expected');
        const expectedTree = await readTree(expectedDir).catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') {
            throw new Error('退出码 0 的 fmt 用例必须带 expected/ 期望字节');
          }
          throw error;
        });
        const actualTree = await readTree(workbook);
        problems.push(...compareTrees(expectedTree, actualTree));
      } else {
        // 拒绝写的路径：输出必须与 input 一个字节都不差。
        const before = await readTree(path.join(dir, 'input'));
        const after = await readTree(copiedInput);
        problems.push(...compareTrees(before, after));
      }
    }
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }

  return { name, command: testCase.command, why: testCase.why, problems };
}

export async function runAll(
  casesDir: string,
  onCase?: (result: CaseResult) => void,
): Promise<CaseResult[]> {
  const cases = await loadCases(casesDir);
  const results: CaseResult[] = [];
  for (const loaded of cases) {
    const result = await runCase(loaded);
    results.push(result);
    onCase?.(result);
  }
  return results;
}
