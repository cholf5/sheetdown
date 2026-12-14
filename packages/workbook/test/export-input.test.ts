import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { numberCell, textCell } from '@sheetdown/model';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDocument } from '../src/document.js';
import { exportInputFromOpened, exportInputFromSnapshot } from '../src/export-input.js';
import { createFileSystemStorage } from '../src/filesystem.js';
import { openWorkbook } from '../src/open.js';
import { writeWorkbook } from '../src/write.js';

/**
 * 导出输入只有一条映射：快照（桌面端）与磁盘（CLI / 黄金用例）必须算出同一份东西。
 *
 * 之所以把它单拎出来测，是因为这两条来源的差异正是"用户看到的"与"盘上那份"的差异——
 * 只要有一处各写一份拼装，导出就会悄悄换一张表的名字、换一个冻结位置。
 */

let root: string;
let dir: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'sheetdown-export-input-'));
  dir = path.join(root, 'book');
  await writeWorkbook(createFileSystemStorage(), dir, {
    sheets: [
      {
        // 目录名排在最后，但 order = 0：导出顺序必须按显示顺序，不按名字。
        name: 'zzz-notes',
        rows: [[textCell('备忘')]],
        meta: {
          version: null,
          name: null,
          order: 0,
          freezeRows: null,
          freezeCols: null,
          raw: { order: 0 },
        },
      },
      {
        name: 'items',
        rows: [
          [textCell('id'), textCell('name')],
          [numberCell('1'), textCell('史莱姆')],
        ],
        meta: {
          version: null,
          name: null,
          order: null,
          freezeRows: 1,
          freezeCols: 1,
          raw: { freeze_rows: 1, freeze_cols: 1 },
        },
        formulas: [{ coordinate: { row: 2, col: 2 }, source: '=A2' }],
      },
    ],
  });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('导出入参：快照与磁盘算出来的是同一份', () => {
  it('表名 / 行 / 公式 / 冻结一致，顺序按显示顺序', async () => {
    const storage = createFileSystemStorage();
    const opened = await openWorkbook(storage, dir);
    const document = await openDocument(storage, dir);

    const fromSnapshot = exportInputFromSnapshot(document.snapshot());
    const fromOpened = exportInputFromOpened(opened);

    expect(fromSnapshot.sheets.map((sheet) => sheet.name)).toEqual(['zzz-notes', 'items']);
    expect(fromSnapshot).toEqual(fromOpened);
  });

  it('快照里改了值、没保存：导出输入跟着快照走，不跟盘', async () => {
    const storage = createFileSystemStorage();
    const opened = await openWorkbook(storage, dir);
    const document = await openDocument(storage, dir);

    const applied = document.apply({
      ops: [{ op: 'cells.set', sheet: 'items', row: 1, col: 1, rows: [[textCell('哥布林')]] }],
    });
    // 事务的 op 形状由 Document 校验；这里只要求它真的落进了快照。
    if (!applied.ok) throw new Error(`事务被拒：${applied.problems[0]?.message ?? '未知原因'}`);

    const fromSnapshot = exportInputFromSnapshot(document.snapshot());
    const fromOpened = exportInputFromOpened(opened);

    const snapshotItems = fromSnapshot.sheets.find((sheet) => sheet.name === 'items');
    const diskItems = fromOpened.sheets.find((sheet) => sheet.name === 'items');
    expect(snapshotItems?.rows[1]?.[1]).toEqual(textCell('哥布林'));
    expect(diskItems?.rows[1]?.[1]).toEqual(textCell('史莱姆'));
  });
});
