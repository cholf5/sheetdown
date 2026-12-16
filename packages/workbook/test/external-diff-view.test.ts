import { parseTsv } from '@sheetdown/codec';
import type { SheetSnapshot } from '@sheetdown/model';
import { describe, expect, it } from 'vitest';
import { diffSnapshots } from '../src/external-diff.js';
import { buildExternalDiffModel } from '../src/external-diff-view.js';

function sheet(dir: string, text: string): SheetSnapshot {
  const parsed = parseTsv(text);
  return {
    dir,
    diskDir: null,
    data: parsed.data,
    extent: {
      rows: parsed.data.length,
      cols: parsed.data.reduce((width, row) => Math.max(width, row.length), 0),
    },
    rules: [],
    meta: null,
    metaRaw: null,
    formulas: [],
  };
}

function linesOf(count: number, name: (index: number) => string): string {
  const out = ['id\tname'];
  for (let index = 1; index <= count; index += 1) out.push(`${index}\t${name(index)}`);
  return `${out.join('\n')}\n`;
}

describe('外部改动行级 diff 投影', () => {
  it('变更块上下各 3 行上下文；左右分别是 ours 与 theirs；块外行不出现', () => {
    const base = sheet(
      'items',
      linesOf(9, (index) => `slime-${index}`),
    );
    const ours = sheet(
      'items',
      linesOf(9, (index) => `slime-${index}`),
    );
    const theirs = sheet(
      'items',
      linesOf(9, (index) => (index === 5 ? 'slime-5-EXT' : `slime-${index}`)),
    );
    const changes = diffSnapshots({
      base: new Map([['items', base]]),
      ours: new Map([['items', ours]]),
      theirs: new Map([['items', theirs]]),
    });
    expect(changes).toHaveLength(1);

    const model = buildExternalDiffModel({
      dir: '/tmp/wb',
      title: 'wb',
      changes,
      ours: new Map([['items', ours]]),
      theirs: new Map([['items', theirs]]),
    });
    expect(model.total).toBe(1);
    const hunk = model.sheets[0]?.hunks[0];
    expect(hunk?.kind).toBe('row');
    if (hunk?.kind !== 'row') throw new Error('expected row hunk');
    expect(hunk.changedRows).toEqual([5]);
    expect(hunk.lines.map((line) => line.row)).toEqual([2, 3, 4, 5, 6, 7, 8]);
    expect(hunk.lines.map((line) => line.changed)).toEqual([
      false,
      false,
      false,
      true,
      false,
      false,
      false,
    ]);
    const changed = hunk.lines[3];
    expect(changed?.ours).toEqual(['5', 'slime-5']);
    expect(changed?.theirs).toEqual(['5', 'slime-5-EXT']);
    expect(changed?.category).toBe('untouched');
  });

  it('外部删行：theirs 为 null（不是空行）；相邻翻转冲突标 conflicting', () => {
    const base = sheet(
      'items',
      linesOf(3, (index) => `v${index}`),
    );
    const ours = sheet(
      'items',
      linesOf(3, (index) => (index === 1 ? 'mine' : `v${index}`)),
    );
    const theirs = sheet('items', 'id\tname\n1\tother\n3\tv3\n');
    const changes = diffSnapshots({
      base: new Map([['items', base]]),
      ours: new Map([['items', ours]]),
      theirs: new Map([['items', theirs]]),
    });

    const model = buildExternalDiffModel({
      dir: '/tmp/wb',
      title: 'wb',
      changes,
      ours: new Map([['items', ours]]),
      theirs: new Map([['items', theirs]]),
    });
    const hunk = model.sheets[0]?.hunks[0];
    if (hunk?.kind !== 'row') throw new Error('expected row hunk');
    expect(hunk.category).toBe('conflicting');
    // 第 2 行（0 起算 1）双方都改且不等 → conflicting
    const changed = hunk.lines.find((line) => line.row === 1);
    expect(changed?.category).toBe('conflicting');
    expect(changed?.ours).toEqual(['1', 'mine']);
    expect(changed?.theirs).toEqual(['1', 'other']);

    const deleted = buildExternalDiffModel({
      dir: '/tmp/wb',
      title: 'wb',
      changes: diffSnapshots({
        base: new Map([['items', base]]),
        ours: new Map([['items', base]]),
        theirs: new Map([['items', sheet('items', 'id\tname\n1\tv1\n2\tv2\n')]]),
      }),
      ours: new Map([['items', base]]),
      theirs: new Map([['items', sheet('items', 'id\tname\n1\tv1\n2\tv2\n')]]),
    });
    const rowHunk = deleted.sheets[0]?.hunks[0];
    if (rowHunk?.kind !== 'row') throw new Error('expected row hunk');
    const last = rowHunk.lines.find((line) => line.row === 3);
    expect(last?.changed).toBe(true);
    expect(last?.theirs).toBeNull();
    expect(last?.ours).toEqual(['3', 'v3']);
  });
});
