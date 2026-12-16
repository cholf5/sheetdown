/**
 * 崩溃草稿 + 自动保存的单测（设计见 `docs/design/draft.md`）。
 *
 * 这里不启动 Electron：草稿服务只认 `WorkbookSession` 与文件系统，自动保存只认时钟。
 * 直读 `userData/drafts` 下的草稿文件与 workbook 的受管文件字节，不信任何内存自述。
 */
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { textCell } from '@sheetdown/model';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AutoSave } from '../src/main/autosave.js';
import {
  createDraftService,
  DRAFT_TTL_MS,
  type DraftService,
  draftFileName,
} from '../src/main/drafts.js';
import {
  applyTransaction,
  loadSession,
  saveSession,
  type WorkbookSession,
} from '../src/main/session.js';

const INDEX = 'version = 2\n';
const DATA = 'id\tname\tval\n1\tslime\t30\n2\tgoblin\t50\n';
const STYLE = '/* keep */\nA:A { width: 120 }\n';
const FORMULA = 'C2\t=A2*10\n';
const META = 'version = 2\nname = "Items"\nupdated = 2024-01-02T03:04:05Z\n';

const DELAY = 10;

let root: string;
let draftsRoot: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'sheetdown-draft-'));
  draftsRoot = path.join(root, 'profile', 'drafts');
});

afterEach(async () => {
  vi.useRealTimers();
  await rm(root, { recursive: true, force: true });
});

async function makeWorkbook(): Promise<string> {
  const dir = path.join(root, 'wb');
  const files: Record<string, string> = {
    'index.sd': INDEX,
    'items/data.tsv': DATA,
    'items/style.css': STYLE,
    'items/formula.tsv': FORMULA,
    'items/meta.toml': META,
  };
  for (const [relative, content] of Object.entries(files)) {
    const file = path.join(dir, ...relative.split('/'));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content, 'utf8');
  }
  return dir;
}

function edit(session: WorkbookSession, value: string): void {
  const result = applyTransaction(session, {
    ops: [{ op: 'cells.set', sheet: 'items', row: 1, col: 1, rows: [[textCell(value)]] }],
  });
  expect(result.ok).toBe(true);
}

function service(overrides: Partial<Parameters<typeof createDraftService>[0]> = {}): DraftService {
  return createDraftService({ root: draftsRoot, delayMs: DELAY, ...overrides });
}

async function draftNames(): Promise<string[]> {
  try {
    return (await readdir(draftsRoot)).filter((name) => name.endsWith('.json'));
  } catch {
    return [];
  }
}

async function exists(file: string): Promise<boolean> {
  return stat(file).then(
    () => true,
    () => false,
  );
}

async function waitForDraft(dir: string, timeout = 2000): Promise<void> {
  const file = path.join(draftsRoot, draftFileName(dir));
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (await exists(file)) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('草稿没有按时落盘');
}

async function workbookBytes(dir: string): Promise<Record<string, Buffer>> {
  return {
    data: await readFile(path.join(dir, 'items', 'data.tsv')),
    style: await readFile(path.join(dir, 'items', 'style.css')),
    formula: await readFile(path.join(dir, 'items', 'formula.tsv')),
    meta: await readFile(path.join(dir, 'items', 'meta.toml')),
  };
}

describe('草稿服务', () => {
  it('防抖：窗口内不写，窗到只写一份', async () => {
    const dir = await makeWorkbook();
    const session = await loadSession(dir);
    const drafts = service();
    await drafts.attach(session);

    edit(session, 'hero');
    drafts.changed(session);
    drafts.changed(session);

    expect(drafts.pending(session)).toBe(true);
    expect(await draftNames()).toEqual([]);

    await waitForDraft(dir);
    expect(await draftNames()).toEqual([draftFileName(dir)]);
    // 防抖窗到之后不再有待执行的写。
    expect(drafts.pending(session)).toBe(false);
  });

  it('超限降级：只存摘要，横幅明示不可恢复', async () => {
    const dir = await makeWorkbook();
    const session = await loadSession(dir);
    const drafts = service({ maxBytes: 64 });
    await drafts.attach(session);

    edit(session, 'hero');
    drafts.changed(session);
    await waitForDraft(dir);

    const record = JSON.parse(
      await readFile(path.join(draftsRoot, draftFileName(dir)), 'utf8'),
    ) as Record<string, unknown>;
    expect(record.tooLarge).toBe(true);
    expect(record.snapshot).toBeNull();
    expect(record.dirtyUnits).toBeGreaterThan(0);

    const reopened = await loadSession(dir);
    await drafts.attach(reopened);
    expect(reopened.payload.draft).toMatchObject({ tooLarge: true });
    expect((await drafts.restore(reopened)).status).toBe('error');
  });

  it('7 天过期：打开时删掉，不提示也不恢复', async () => {
    const dir = await makeWorkbook();
    const session = await loadSession(dir);
    const drafts = service();
    await drafts.attach(session);

    edit(session, 'hero');
    drafts.changed(session);
    await waitForDraft(dir);
    const file = path.join(draftsRoot, draftFileName(dir));
    const old = new Date(Date.now() - DRAFT_TTL_MS - 60_000);
    await utimes(file, old, old);

    const reopened = await loadSession(dir);
    await drafts.attach(reopened);
    expect(reopened.payload.draft).toBeNull();
    expect(await exists(file)).toBe(false);
  });

  it('保存成功 / 丢弃之后草稿删除', async () => {
    const dir = await makeWorkbook();
    const session = await loadSession(dir);
    const drafts = service();
    await drafts.attach(session);

    edit(session, 'hero');
    drafts.changed(session);
    await waitForDraft(dir);

    const detail = await saveSession(session);
    expect(detail.result.ok).toBe(true);
    await drafts.saved(session);
    expect(await draftNames()).toEqual([]);

    edit(session, 'again');
    drafts.changed(session);
    await waitForDraft(dir);
    await drafts.discard(session);
    expect(await draftNames()).toEqual([]);
  });

  it('恢复：注入为未保存改动，dirty > 0 且磁盘字节不变', async () => {
    const dir = await makeWorkbook();
    const dirtySession = await loadSession(dir);
    const drafts = service();

    await drafts.attach(dirtySession);
    edit(dirtySession, 'hero');
    drafts.changed(dirtySession);
    await waitForDraft(dir);
    const before = await workbookBytes(dir);

    const reopened = await loadSession(dir);
    await drafts.attach(reopened);
    expect(reopened.payload.draft).toMatchObject({ tooLarge: false, diskChanged: false });
    expect(reopened.payload.dirty).toEqual([]);

    expect((await drafts.restore(reopened)).status).toBe('ok');
    expect(reopened.payload.dirty.length).toBeGreaterThan(0);
    expect(reopened.payload.draft).toBeNull();
    expect(reopened.payload.sheets[0]?.data[1]?.[1]).toEqual(textCell('hero'));
    // 恢复只动内存：磁盘一个字节都没变，草稿文件也还在（保存成功才删）。
    expect(await workbookBytes(dir)).toEqual(before);
    expect(await draftNames()).toEqual([draftFileName(dir)]);
  });

  it('查看差异：临时注入取模型后换回，文档仍是干净的、草稿还在', async () => {
    const dir = await makeWorkbook();
    const dirtySession = await loadSession(dir);
    const drafts = service();
    await drafts.attach(dirtySession);
    edit(dirtySession, 'hero');
    drafts.changed(dirtySession);
    await waitForDraft(dir);
    const before = await workbookBytes(dir);

    const reopened = await loadSession(dir);
    await drafts.attach(reopened);
    const result = await drafts.review(reopened);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.model.total).toBeGreaterThan(0);
    // 看了一眼不改任何状态：dirty 仍是 0、横幅还在、磁盘一个字节没变。
    expect(reopened.payload.dirty).toEqual([]);
    expect(reopened.payload.draft).not.toBeNull();
    expect(await workbookBytes(dir)).toEqual(before);
    expect(await draftNames()).toEqual([draftFileName(dir)]);
  });

  it('meta 的 TOML datetime 往返还是 Date（不会被 JSON 变成字符串）', async () => {
    const dir = await makeWorkbook();
    const dirtySession = await loadSession(dir);
    const drafts = service();
    await drafts.attach(dirtySession);
    edit(dirtySession, 'hero');
    drafts.changed(dirtySession);
    await waitForDraft(dir);

    const reopened = await loadSession(dir);
    await drafts.attach(reopened);
    expect((await drafts.restore(reopened)).status).toBe('ok');
    const sheet = reopened.document.snapshot().sheets.get('items');
    expect(sheet?.metaRaw?.updated).toBeInstanceOf(Date);
  });

  it('磁盘指纹变过：不硬注入（横幅改说不可恢复）', async () => {
    const dir = await makeWorkbook();
    const dirtySession = await loadSession(dir);
    const drafts = service();
    await drafts.attach(dirtySession);
    edit(dirtySession, 'hero');
    drafts.changed(dirtySession);
    await waitForDraft(dir);

    // 模拟"保留旧 mtime 的外部修改"：内容变了、mtime 仍是旧的。
    const file = path.join(dir, 'items', 'style.css');
    const info = await stat(file);
    await writeFile(file, 'A:A { width: 120 }\nB:B { bold }\n', 'utf8');
    await utimes(file, info.atime, info.mtime);

    const reopened = await loadSession(dir);
    await drafts.attach(reopened);
    expect(reopened.payload.draft).toMatchObject({ diskChanged: true });
    expect(await drafts.restore(reopened)).toEqual({ status: 'error', reason: 'disk-changed' });
    expect(reopened.payload.dirty).toEqual([]);
  });

  it('会话已经有未保存改动：拒绝注入，什么都不动', async () => {
    const dir = await makeWorkbook();
    const dirtySession = await loadSession(dir);
    const drafts = service();
    await drafts.attach(dirtySession);
    edit(dirtySession, 'hero');
    drafts.changed(dirtySession);
    await waitForDraft(dir);

    const reopened = await loadSession(dir);
    await drafts.attach(reopened);
    edit(reopened, 'my own edit');
    const before = reopened.document.dirtyUnits();

    expect(await drafts.restore(reopened)).toEqual({ status: 'error', reason: 'dirty-session' });
    expect(reopened.document.dirtyUnits()).toEqual(before);
    expect(reopened.document.snapshot().sheets.get('items')?.data[1]?.[1]).toEqual(
      textCell('my own edit'),
    );
    expect(reopened.payload.draft).not.toBeNull();
  });
});

describe('自动保存', () => {
  it('内容变化 2s 后保存一次；失败后 tick 不再重排，changed 才重排', async () => {
    vi.useFakeTimers();
    const save = vi.fn(async () => false);
    const auto = new AutoSave({ save }, 2000);
    auto.setEnabled(true);

    auto.changed('tab');
    await vi.advanceTimersByTimeAsync(1999);
    expect(save).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(save).toHaveBeenCalledTimes(1);

    // 失败之后：发布（tick）不再重排，避免每 2s 撞一次同样的错误。
    auto.tick('tab');
    await vi.advanceTimersByTimeAsync(4000);
    expect(save).toHaveBeenCalledTimes(1);

    // 下一次真实改动才重新计时。
    auto.changed('tab');
    await vi.advanceTimersByTimeAsync(2000);
    expect(save).toHaveBeenCalledTimes(2);
  });

  it('关掉之后取消待执行的窗口', async () => {
    vi.useFakeTimers();
    const save = vi.fn(async () => true);
    const auto = new AutoSave({ save }, 2000);
    auto.setEnabled(true);
    auto.changed('tab');
    auto.setEnabled(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(save).not.toHaveBeenCalled();
  });
});
