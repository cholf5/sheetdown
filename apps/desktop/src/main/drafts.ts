/**
 * 崩溃草稿：把"有未保存改动"这件事按 workbook 落一份快照到 `userData/drafts/`。
 * 设计见 `docs/design/draft.md`，决策见 ADR-023。这里的六条纪律：
 *
 * 1. **只写 userData**：绝不进 workbook 目录；文件名是规范化绝对路径的哈希，payload 里仍写完整路径。
 * 2. **存快照本身**：恢复 = `Document.restoreSnapshot(快照)`，与撤销 / 重做同一条路径。
 * 3. **原子写 + 失败只记日志**：草稿是旁路，任何写 / 删失败都不打断编辑。
 * 4. **单份 20 MB 上限**：超了只存摘要（`tooLarge: true`），横幅明示"不可恢复"。
 * 5. **7 天过期**：按草稿文件 mtime 判；打开时与启动时清理。
 * 6. **恢复前校验 `diskStamp`**：写草稿时受管文件的 (相对路径, size, mtimeMs) 指纹；不一致不注入。
 */
import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type {
  Cell,
  DocumentSnapshot,
  FormulaCell,
  MetaTable,
  MetaValue,
  ReviewModel,
  SheetExtent,
  SheetMeta,
  SheetSnapshot,
  StyleRule,
} from '@sheetdown/model';
import {
  createFileSystemStorage,
  INDEX_FILE,
  listSheetDirs,
  MANAGED_FILES,
} from '@sheetdown/workbook';
import { recentKey } from './recent.js';
import {
  rebuildPayload,
  restoreDraftSnapshot,
  reviewDraftSnapshot,
  type WorkbookSession,
} from './session.js';

/** 草稿目录名（`userData` 下）。 */
export const DRAFT_DIR_NAME = 'drafts';
/** 有未保存改动时，1s 尾部防抖写一次。 */
export const DRAFT_DEBOUNCE_MS = 1000;
/** 单份草稿上限：超过就只存摘要。 */
export const DRAFT_MAX_BYTES = 20 * 1024 * 1024;
/** 7 天过期。 */
export const DRAFT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** 草稿文件名：规范化路径的哈希。身份仍是 payload 里的绝对路径。 */
export function draftFileName(workbookDir: string): string {
  const digest = createHash('sha256').update(recentKey(workbookDir)).digest('hex');
  return `draft-${digest.slice(0, 32)}.json`;
}

/** 一份草稿文件落在哪。参数 `root` 是 `userData/drafts`。 */
export function draftPath(root: string, workbookDir: string): string {
  return path.join(root, draftFileName(workbookDir));
}

/* ------------------------------------------------------------------ 快照序列化 */

const DATE_TAG = '$date';

interface SerializedSheet {
  readonly dir: string;
  readonly diskDir: string | null;
  readonly data: readonly (readonly Cell[])[];
  readonly extent: SheetExtent;
  readonly rules: readonly StyleRule[];
  readonly meta: unknown;
  readonly metaRaw: unknown;
  readonly formulas: readonly FormulaCell[];
}

export interface SerializedSnapshot {
  readonly sheets: readonly SerializedSheet[];
}

/** 快照 → 纯 JSON 值。`meta.toml` 的 datetime 是 `Date`，必须打标签，否则会退化成字符串。 */
export function serializeSnapshot(snapshot: DocumentSnapshot): SerializedSnapshot {
  return {
    sheets: [...snapshot.sheets.values()].map((sheet) => ({
      dir: sheet.dir,
      diskDir: sheet.diskDir,
      data: sheet.data,
      extent: { rows: sheet.extent.rows, cols: sheet.extent.cols },
      rules: sheet.rules.map((rule) => ({ selector: rule.selector, decl: rule.decl })),
      meta: encodeMeta(sheet.meta),
      metaRaw: encodeMetaValue(sheet.metaRaw),
      formulas: sheet.formulas.map((formula) => ({
        coordinate: { ...formula.coordinate },
        source: formula.source,
      })),
    })),
  };
}

function encodeMeta(meta: SheetMeta | null): unknown {
  if (meta === null) return null;
  return {
    version: meta.version,
    name: meta.name,
    order: meta.order,
    freezeRows: meta.freezeRows,
    freezeCols: meta.freezeCols,
    raw: encodeMetaValue(meta.raw),
  };
}

function encodeMetaValue(value: unknown): unknown {
  if (value instanceof Date) return { [DATE_TAG]: value.toISOString() };
  if (Array.isArray(value)) return value.map(encodeMetaValue);
  if (typeof value === 'object' && value !== null) {
    const table: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) table[key] = encodeMetaValue(item);
    return table;
  }
  return value;
}

/** 草稿文件读不出来 / 形状不认识：当作"没有草稿"，不恢复也不崩。 */
export class DraftInvalidError extends Error {
  constructor(message = '草稿内容不可识别') {
    super(message);
    this.name = 'DraftInvalidError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isCell(value: unknown): value is Cell {
  if (!isRecord(value)) return false;
  if (value.kind === 'text') return typeof value.value === 'string';
  if (value.kind === 'number') return typeof value.literal === 'string';
  return false;
}

function isFormula(value: unknown): value is FormulaCell {
  if (!isRecord(value) || !isRecord(value.coordinate)) return false;
  return (
    typeof value.coordinate.row === 'number' &&
    typeof value.coordinate.col === 'number' &&
    typeof value.source === 'string'
  );
}

function decodeMetaValue(value: unknown): MetaValue {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (Array.isArray(value)) return value.map(decodeMetaValue);
  if (isRecord(value)) {
    const keys = Object.keys(value);
    if (keys.length === 1 && typeof value[DATE_TAG] === 'string') {
      const date = new Date(value[DATE_TAG]);
      if (Number.isNaN(date.getTime())) throw new DraftInvalidError('meta 日期非法');
      return date;
    }
    const table: Record<string, MetaValue> = {};
    for (const key of keys) table[key] = decodeMetaValue(value[key]);
    return table;
  }
  throw new DraftInvalidError('meta 值类型不认识');
}

function decodeMetaTable(value: unknown): MetaTable | null {
  if (value === null) return null;
  const decoded = decodeMetaValue(value);
  if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded)) {
    throw new DraftInvalidError('meta 表不是对象');
  }
  if (decoded instanceof Date) throw new DraftInvalidError('meta 表是日期');
  return decoded as MetaTable;
}

function nullableNumber(value: unknown, what: string): number | null {
  if (value === null) return null;
  if (typeof value !== 'number') throw new DraftInvalidError(`${what} 不是数字`);
  return value;
}

function nullableString(value: unknown, what: string): string | null {
  if (value === null) return null;
  if (typeof value !== 'string') throw new DraftInvalidError(`${what} 不是字符串`);
  return value;
}

function decodeMeta(value: unknown): SheetMeta | null {
  if (value === null) return null;
  if (!isRecord(value)) throw new DraftInvalidError('meta 不是对象');
  const raw = decodeMetaTable(value.raw);
  if (raw === null) throw new DraftInvalidError('meta.raw 缺失');
  return {
    version: nullableNumber(value.version, 'version'),
    name: nullableString(value.name, 'name'),
    order: nullableNumber(value.order, 'order'),
    freezeRows: nullableNumber(value.freezeRows, 'freeze_rows'),
    freezeCols: nullableNumber(value.freezeCols, 'freeze_cols'),
    raw,
  };
}

function decodeSheet(raw: unknown, seen: Set<string>): SheetSnapshot {
  if (!isRecord(raw) || typeof raw.dir !== 'string' || raw.dir === '') {
    throw new DraftInvalidError('sheet 目录名缺失');
  }
  if (seen.has(raw.dir)) throw new DraftInvalidError(`sheet 重复：${raw.dir}`);
  seen.add(raw.dir);

  const diskDir = raw.diskDir;
  if (diskDir !== null && typeof diskDir !== 'string') throw new DraftInvalidError('diskDir 非法');
  if (!Array.isArray(raw.data)) throw new DraftInvalidError('data 不是数组');
  const data = raw.data.map((row) => {
    if (!Array.isArray(row) || !row.every(isCell)) throw new DraftInvalidError('单元格形状非法');
    return row.slice();
  });

  if (!isRecord(raw.extent) || !isCount(raw.extent.rows) || !isCount(raw.extent.cols)) {
    throw new DraftInvalidError('extent 非法');
  }
  if (!Array.isArray(raw.rules)) throw new DraftInvalidError('rules 不是数组');
  const rules = raw.rules.map((rule) => {
    if (!isRecord(rule) || typeof rule.selector !== 'string' || typeof rule.decl !== 'string') {
      throw new DraftInvalidError('样式规则形状非法');
    }
    return { selector: rule.selector, decl: rule.decl };
  });
  if (!Array.isArray(raw.formulas) || !raw.formulas.every(isFormula)) {
    throw new DraftInvalidError('formulas 形状非法');
  }

  return {
    dir: raw.dir,
    diskDir,
    data,
    extent: { rows: raw.extent.rows, cols: raw.extent.cols },
    rules,
    meta: decodeMeta(raw.meta),
    metaRaw: decodeMetaTable(raw.metaRaw),
    formulas: raw.formulas.map((formula) => ({
      coordinate: { row: formula.coordinate.row, col: formula.coordinate.col },
      source: formula.source,
    })),
  };
}

/** 草稿里的快照 → `DocumentSnapshot`（revision 不参与恢复，给 0）。 */
export function deserializeSnapshot(value: unknown): DocumentSnapshot {
  if (!isRecord(value) || !Array.isArray(value.sheets)) {
    throw new DraftInvalidError('snapshot 缺少 sheets');
  }
  const sheets = new Map<string, SheetSnapshot>();
  const seen = new Set<string>();
  for (const raw of value.sheets) {
    const sheet = decodeSheet(raw, seen);
    sheets.set(sheet.dir, sheet);
  }
  return { revision: 0, sheets };
}

/* ------------------------------------------------------------------ 磁盘指纹 */

export interface WorkbookStamp {
  /** 受管文件 (相对路径, size, mtimeMs) 的哈希。 */
  readonly digest: string;
  /** 这些文件里最新的 mtime（没有文件时是 0）。 */
  readonly latestMtimeMs: number;
}

/**
 * workbook 受管文件的指纹。两侧（写草稿 / 恢复前）用同一份实现，才能比。
 *
 * 枚举的是**磁盘上的 sheet 目录**（`listSheetDirs`），不是快照里的：草稿里有"未保存的删表"时，
 * 快照已经看不到那张表，但磁盘上它的文件还在——指纹必须两侧一致，才能区分"磁盘变过"与
 * "只是本地还没保存"。
 */
export async function workbookStamp(workbookDir: string): Promise<WorkbookStamp> {
  let sheetDirs: readonly string[] = [];
  try {
    sheetDirs = await listSheetDirs(createFileSystemStorage(), workbookDir);
  } catch {
    sheetDirs = [];
  }
  const files = [INDEX_FILE];
  for (const sheet of sheetDirs) {
    for (const file of MANAGED_FILES) files.push(`${sheet}/${file}`);
  }
  const entries: [string, number, number][] = [];
  let latest = 0;
  await Promise.all(
    files.map(async (relative) => {
      try {
        const info = await stat(path.join(workbookDir, ...relative.split('/')));
        if (!info.isFile()) return;
        entries.push([relative, info.size, info.mtimeMs]);
        if (info.mtimeMs > latest) latest = info.mtimeMs;
      } catch {
        // 不存在 / 读不到：指纹里不记它。两侧都跳过，仍然可比。
      }
    }),
  );
  entries.sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0));
  const digest = createHash('sha256').update(JSON.stringify(entries)).digest('hex');
  return { digest, latestMtimeMs: latest };
}

/* ------------------------------------------------------------------ 草稿文件 */

interface DraftRecord {
  readonly version: 1;
  readonly workbook: string;
  readonly savedAt: string;
  readonly diskStamp: string;
  readonly dirtyUnits: number;
  readonly tooLarge: boolean;
  readonly snapshot: unknown;
}

interface FoundDraft {
  readonly file: string;
  readonly mtimeMs: number;
  readonly record: DraftRecord | null;
}

function parseRecord(raw: unknown, workbookDir: string): DraftRecord | null {
  if (!isRecord(raw)) return null;
  if (raw.version !== 1) return null;
  if (typeof raw.workbook !== 'string' || recentKey(raw.workbook) !== recentKey(workbookDir)) {
    return null;
  }
  if (typeof raw.savedAt !== 'string' || Number.isNaN(Date.parse(raw.savedAt))) return null;
  if (typeof raw.diskStamp !== 'string' || raw.diskStamp === '') return null;
  if (!isCount(raw.dirtyUnits)) return null;
  if (typeof raw.tooLarge !== 'boolean') return null;
  if (raw.snapshot !== null && !isRecord(raw.snapshot)) return null;
  if (raw.tooLarge !== (raw.snapshot === null)) return null;
  return {
    version: 1,
    workbook: raw.workbook,
    savedAt: raw.savedAt,
    diskStamp: raw.diskStamp,
    dirtyUnits: raw.dirtyUnits,
    tooLarge: raw.tooLarge,
    snapshot: raw.snapshot,
  };
}

async function findDraft(root: string, workbookDir: string): Promise<FoundDraft | null> {
  const file = draftPath(root, workbookDir);
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(file);
  } catch {
    return null;
  }
  if (!info.isFile()) return null;
  let record: DraftRecord | null = null;
  try {
    record = parseRecord(JSON.parse(await readFile(file, 'utf8')) as unknown, workbookDir);
  } catch {
    record = null;
  }
  return { file, mtimeMs: info.mtimeMs, record };
}

/* ------------------------------------------------------------------ 服务 */

/** 恢复 / 查看差异失败的原因；主进程把它翻成人话。 */
export type DraftFailure =
  | 'missing'
  | 'expired'
  | 'too-large'
  | 'disk-changed'
  | 'not-newer'
  | 'dirty-session'
  | 'unreadable';

export type DraftResult =
  { readonly status: 'ok' } | { readonly status: 'error'; readonly reason: DraftFailure };

export type DraftReviewResult =
  | { readonly status: 'ok'; readonly model: ReviewModel }
  | { readonly status: 'error'; readonly reason: DraftFailure };

type Prepared =
  | { readonly status: 'ok'; readonly snapshot: DocumentSnapshot }
  | { readonly status: 'error'; readonly reason: DraftFailure };

export interface DraftServiceOptions {
  /** `userData/drafts` 的绝对路径。 */
  readonly root: string;
  readonly delayMs?: number;
  readonly maxBytes?: number;
  readonly ttlMs?: number;
  /** 测试注入时钟。 */
  readonly now?: () => number;
  readonly log?: (message: string) => void;
}

export interface DraftService {
  /** 启动时清理过期草稿。失败只记日志。 */
  prune(): Promise<void>;
  /**
   * 打开会话之后调用：找到"草稿比磁盘新"的那份就挂到 `session.draftNotice` 上（不注入）。
   * 过期草稿在这里删掉；读坏 / 不新的不动。
   */
  attach(session: WorkbookSession): Promise<void>;
  /** 内容变了（apply / 撤销 / 重做 / 恢复）：1s 防抖写；干净了就删。 */
  changed(session: WorkbookSession): void;
  /** 保存成功之后：删草稿、收起横幅。 */
  saved(session: WorkbookSession): Promise<void>;
  /** 丢弃草稿（用户点了「丢弃」）：删文件、收起横幅；不碰会话内容。 */
  discard(session: WorkbookSession): Promise<DraftResult>;
  /** 按目录删草稿（例如「更新已有 workbook」把整份内容换掉之后）。 */
  remove(workbookDir: string): Promise<void>;
  /** 把草稿注入为未保存改动。 */
  restore(session: WorkbookSession): Promise<DraftResult>;
  /** 临时注入 → 取审阅模型 → 立刻换回（不留下注入状态）。 */
  review(session: WorkbookSession): Promise<DraftReviewResult>;
  /** 停止跟踪一个会话（关标签 / 换会话）；不删草稿。 */
  retire(session: WorkbookSession): void;
  /** 关标签 / 关窗口时选择放弃改动：同步删草稿，别等进程退出。 */
  forget(session: WorkbookSession): void;
  /** 立刻落盘一次（测试 / 关窗用）。 */
  flush(session: WorkbookSession): Promise<void>;
  /** 这个会话有没有待执行的防抖写（测试用）。 */
  pending(session: WorkbookSession): boolean;
}

export function createDraftService(options: DraftServiceOptions): DraftService {
  const root = path.resolve(options.root);
  const delayMs = options.delayMs ?? DRAFT_DEBOUNCE_MS;
  const maxBytes = options.maxBytes ?? DRAFT_MAX_BYTES;
  const ttlMs = options.ttlMs ?? DRAFT_TTL_MS;
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => undefined);

  const alive = new Set<WorkbookSession>();
  const timers = new Map<WorkbookSession, ReturnType<typeof setTimeout>>();
  /**
   * "草稿在磁盘上的有效期"代次：保存成功 / 丢弃 / 关闭之后 +1。
   *
   * 一次异步写盘可能在 `saved()` 删文件之后才落 rename——那样会在保存成功后凭空复活一份旧草稿。
   * 所以写盘在 rename 之前再核一次代次与"还脏不脏"，代次变了就把临时文件扔掉。
   */
  const generations = new Map<WorkbookSession, number>();
  const generationOf = (session: WorkbookSession): number => generations.get(session) ?? 0;
  const bumpGeneration = (session: WorkbookSession): void => {
    generations.set(session, generationOf(session) + 1);
  };

  const removeFile = async (workbookDir: string): Promise<void> => {
    try {
      await rm(draftPath(root, workbookDir), { force: true });
    } catch (error) {
      log(`Failed to remove draft for ${workbookDir}: ${messageOf(error)}`);
    }
  };

  const cancelTimer = (session: WorkbookSession): void => {
    const timer = timers.get(session);
    if (timer === undefined) return;
    clearTimeout(timer);
    timers.delete(session);
  };

  const clearNotice = (session: WorkbookSession): void => {
    if (session.draftNotice === null) return;
    session.draftNotice = null;
    rebuildPayload(session);
  };

  const writeDraft = async (session: WorkbookSession): Promise<void> => {
    if (!alive.has(session)) return;
    const dirtyUnits = session.payload.dirty.length;
    if (dirtyUnits === 0) {
      await removeFile(session.dir);
      return;
    }
    const generation = generationOf(session);
    try {
      const snapshot = session.document.snapshot();
      const stamp = await workbookStamp(session.dir);
      const body = JSON.stringify({
        version: 1,
        workbook: path.resolve(session.dir),
        savedAt: new Date(now()).toISOString(),
        diskStamp: stamp.digest,
        dirtyUnits,
        tooLarge: false,
        snapshot: serializeSnapshot(snapshot),
      });
      const payload =
        Buffer.byteLength(body, 'utf8') > maxBytes
          ? JSON.stringify({
              version: 1,
              workbook: path.resolve(session.dir),
              savedAt: new Date(now()).toISOString(),
              diskStamp: stamp.digest,
              dirtyUnits,
              tooLarge: true,
              snapshot: null,
            })
          : body;
      // 临时文件 + rename：要么看到旧草稿，要么看到完整的新草稿。
      const file = draftPath(root, session.dir);
      await mkdir(path.dirname(file), { recursive: true });
      const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const temp = path.join(path.dirname(file), `.${path.basename(file)}.${suffix}.tmp`);
      await writeFile(temp, payload, 'utf8');
      // 写盘期间发生了保存 / 丢弃 / 关标签：这份草稿已经作废，别再让它复活。
      if (
        !alive.has(session) ||
        generationOf(session) !== generation ||
        session.payload.dirty.length === 0
      ) {
        await rm(temp, { force: true });
        return;
      }
      await rename(temp, file);
    } catch (error) {
      // 草稿写盘失败只记日志：它不能把编辑本身拖下水。
      log(`Failed to write draft for ${session.dir}: ${messageOf(error)}`);
    }
  };

  const scheduleWrite = (session: WorkbookSession): void => {
    cancelTimer(session);
    if (session.payload.dirty.length === 0) {
      void removeFile(session.dir);
      return;
    }
    const timer = setTimeout(() => {
      timers.delete(session);
      void writeDraft(session);
    }, delayMs);
    timers.set(session, timer);
  };

  /**
   * 恢复 / 查看差异的共同前置：草稿在、没过期、比磁盘新、没超限、磁盘指纹没变、
   * 而且当前会话是干净的（注入会盖掉用户现在的编辑，不能默默发生）。
   */
  const prepare = async (session: WorkbookSession): Promise<Prepared> => {
    if (session.payload.dirty.length > 0) {
      return { status: 'error', reason: 'dirty-session' };
    }
    const found = await findDraft(root, session.dir);
    if (found === null) {
      // 文件在打开之后消失了：横幅也该跟着消失。
      clearNotice(session);
      return { status: 'error', reason: 'missing' };
    }
    if (now() - found.mtimeMs > ttlMs) {
      await removeFile(session.dir);
      clearNotice(session);
      return { status: 'error', reason: 'expired' };
    }
    if (found.record === null) {
      clearNotice(session);
      return { status: 'error', reason: 'unreadable' };
    }

    const stamp = await workbookStamp(session.dir);
    if (found.mtimeMs <= stamp.latestMtimeMs) return { status: 'error', reason: 'not-newer' };
    if (found.record.tooLarge) return { status: 'error', reason: 'too-large' };
    if (found.record.diskStamp !== stamp.digest) {
      return { status: 'error', reason: 'disk-changed' };
    }
    try {
      return { status: 'ok', snapshot: deserializeSnapshot(found.record.snapshot) };
    } catch (error) {
      log(`Draft for ${session.dir} is unreadable: ${messageOf(error)}`);
      return { status: 'error', reason: 'unreadable' };
    }
  };

  const service: DraftService = {
    async prune(): Promise<void> {
      let names: string[];
      try {
        names = await readdir(root);
      } catch {
        return;
      }
      const at = now();
      await Promise.all(
        names
          .filter(
            (name) =>
              (name.startsWith('draft-') && name.endsWith('.json')) ||
              (name.startsWith('.') && name.endsWith('.tmp')),
          )
          .map(async (name) => {
            const file = path.join(root, name);
            try {
              const info = await stat(file);
              // 过期草稿与崩溃留下的临时文件（1 小时以上）一起清。
              const ttl = name.endsWith('.tmp') ? 60 * 60 * 1000 : ttlMs;
              if (at - info.mtimeMs > ttl) await rm(file, { force: true });
            } catch (error) {
              log(`Failed to prune draft ${name}: ${messageOf(error)}`);
            }
          }),
      );
    },

    async attach(session: WorkbookSession): Promise<void> {
      alive.add(session);
      cancelTimer(session);
      const found = await findDraft(root, session.dir);
      if (found === null) {
        session.draftNotice = null;
        return;
      }
      if (now() - found.mtimeMs > ttlMs) {
        await removeFile(session.dir);
        session.draftNotice = null;
        return;
      }
      if (found.record === null) {
        // 读坏 / 形状不认识：当作没有草稿（文件留给 TTL 清理），不拿它恢复。
        log(`Ignoring unreadable draft for ${session.dir}`);
        session.draftNotice = null;
        return;
      }
      const stamp = await workbookStamp(session.dir);
      // 磁盘不比草稿旧（例如保存成功后没来得及删）：不提示。文件留给 TTL，不在打开时删。
      if (found.mtimeMs <= stamp.latestMtimeMs) {
        session.draftNotice = null;
        return;
      }
      session.draftNotice = {
        savedAt: found.record.savedAt,
        dirtyUnits: found.record.dirtyUnits,
        tooLarge: found.record.tooLarge,
        diskChanged: found.record.diskStamp !== stamp.digest,
      };
      rebuildPayload(session);
    },

    changed(session: WorkbookSession): void {
      if (!alive.has(session)) return;
      // 用户没恢复就开始编辑：等于放弃了那次崩溃的内容，横幅收起，草稿改为跟踪当前状态。
      clearNotice(session);
      cancelTimer(session);
      scheduleWrite(session);
    },

    async saved(session: WorkbookSession): Promise<void> {
      bumpGeneration(session);
      cancelTimer(session);
      clearNotice(session);
      await removeFile(session.dir);
    },

    async discard(session: WorkbookSession): Promise<DraftResult> {
      bumpGeneration(session);
      cancelTimer(session);
      clearNotice(session);
      await removeFile(session.dir);
      return { status: 'ok' };
    },

    async remove(workbookDir: string): Promise<void> {
      const key = recentKey(workbookDir);
      for (const [session, timer] of timers) {
        if (recentKey(session.dir) !== key) continue;
        clearTimeout(timer);
        timers.delete(session);
        session.draftNotice = null;
      }
      for (const session of alive) {
        if (recentKey(session.dir) === key) bumpGeneration(session);
      }
      await removeFile(workbookDir);
    },

    async restore(session: WorkbookSession): Promise<DraftResult> {
      const prepared = await prepare(session);
      if (prepared.status !== 'ok') return prepared;
      cancelTimer(session);
      restoreDraftSnapshot(session, prepared.snapshot);
      return { status: 'ok' };
    },

    async review(session: WorkbookSession): Promise<DraftReviewResult> {
      const prepared = await prepare(session);
      if (prepared.status !== 'ok') return prepared;
      return { status: 'ok', model: reviewDraftSnapshot(session, prepared.snapshot) };
    },

    retire(session: WorkbookSession): void {
      cancelTimer(session);
      alive.delete(session);
      generations.delete(session);
    },

    forget(session: WorkbookSession): void {
      service.retire(session);
      session.draftNotice = null;
      try {
        rmSync(draftPath(root, session.dir), { force: true });
      } catch (error) {
        log(`Failed to remove draft for ${session.dir}: ${messageOf(error)}`);
      }
    },

    async flush(session: WorkbookSession): Promise<void> {
      cancelTimer(session);
      await writeDraft(session);
    },

    pending(session: WorkbookSession): boolean {
      return timers.has(session);
    },
  };

  return service;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
