/**
 * e2e 的 fixture workbook：**现造**，不依赖任何真实业务数据。
 *
 * 用仓库里现成的写库工具（`writeWorkbook` + `createFileSystemStorage`）生成，形状是：
 *
 * - `zzz-notes`：`order = 0`，目录名却排在最后 —— 用来证明侧栏按 `order` 而不是按名字排；
 * - `monsters`：`order = 1`，带一条公式 → `checkWorkbook` 会报 `formula/not-verified`（warn）；
 * - `items`：没有 `meta.toml`，按目录名参与排序；B2 = 史莱姆。
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { numberCell, textCell } from '@sheetdown/model';
import { createFileSystemStorage, writeWorkbook } from '@sheetdown/workbook';

function row(...values) {
  return values.map((value) =>
    typeof value === 'number' ? numberCell(String(value)) : textCell(value),
  );
}

function meta(order) {
  return { version: null, name: null, order, freezeRows: null, freezeCols: null, raw: { order } };
}

export async function createFixtureWorkbook() {
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-e2e-'));
  const dir = path.join(root, 'fixture-book');

  await writeWorkbook(createFileSystemStorage(), dir, {
    sheets: [
      {
        name: 'zzz-notes',
        rows: [row('备忘'), row('样式渲染下一轮')],
        meta: meta(0),
      },
      {
        name: 'monsters',
        rows: [row('name', 'atk'), row('史莱姆王', 12), row('哥布林酋长', 20)],
        meta: meta(1),
        // 一条公式就是为了让 check 报一条 warn：`formula/not-verified`。
        // `CellPosition` 是 1 起算（与 A1 记法一致），所以 `{row:2, col:2}` 是 B2。
        formulas: [{ coordinate: { row: 2, col: 2 }, source: '=1+1' }],
      },
      {
        name: 'items',
        rows: [row('id', 'name', 'hp'), row(1, '史莱姆', 30), row(2, '哥布林', 50)],
      },
    ],
  });

  return {
    dir,
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}
