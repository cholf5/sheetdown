/**
 * 拖放打开：把拖进窗口的路径分类，取第一个可打开的 workbook。
 *
 * 口径（见 `docs/design/workspace.md` §13）：
 * 1. 含 `index.sd` 的目录 → 打开该目录；直接拖 `index.sd` → 打开它所在的目录。
 * 2. 没有 `index.sd` 的目录：在当前工作区里 → 只是树上的目录（"这是一个目录，不是 workbook"）；
 *    否则 → "这个目录里没有 workbook"。两者都不打开。
 * 3. 普通文件（非 `index.sd`）→ 点名拒绝；不存在的路径 → 明确说找不到，不崩。
 * 4. 多路径按顺序只取第一个可打开项；最多检查 20 个；其余忽略并写进提示。
 * 5. 这里只 `stat` / 读 `index.sd` 判据，不写任何文件；真正打开由调用方走现有 `openDir`
 *    （按绝对路径去重、记最近列表）。这个模块不 import electron，单测直接拿临时目录真跑。
 */
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { t } from '../shared/i18n/index.js';
import type { DroppedOpenOutcome, DroppedRejectReason } from '../shared/ipc.js';
import { type PathCaseMode, pathCaseModeFor } from './recent.js';
import { isInsideWorkspace, isWorkbookDir, WORKBOOK_INDEX_NAME } from './workspace.js';

/** 一次拖放最多检查多少个路径（多出来的忽略，并在提示里说清）。 */
export const DROPPED_PATHS_LIMIT = 20;

export type DroppedPathClassification =
  /** 可打开：带 `index.sd` 的目录（`source: 'dir'`）或拖进来的 `index.sd` 文件（`source: 'index'`） */
  | { readonly kind: 'workbook'; readonly dir: string; readonly source: 'dir' | 'index' }
  /** 没有 `index.sd` 的目录，但在当前工作区里：只是树上的目录 */
  | { readonly kind: 'workspace-dir'; readonly dir: string; readonly name: string }
  /** 没有 `index.sd` 的目录，且不在当前工作区里 */
  | { readonly kind: 'no-workbook'; readonly dir: string; readonly name: string }
  /** 普通文件（非 `index.sd`）：点名拒绝 */
  | { readonly kind: 'file'; readonly name: string; readonly path: string }
  | { readonly kind: 'missing'; readonly path: string }
  | { readonly kind: 'unreadable'; readonly path: string; readonly detail: string };

export interface ClassifyDroppedOptions {
  /** 当前工作区根；没有工作区时为 `null` */
  readonly workspaceRoot: string | null;
  /** 判重大小写策略；生产不传，按当前平台。 */
  readonly caseMode?: PathCaseMode;
}

function isIndexFileName(name: string, mode: PathCaseMode): boolean {
  return mode === 'insensitive'
    ? name.toLowerCase() === WORKBOOK_INDEX_NAME
    : name === WORKBOOK_INDEX_NAME;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 分类一条拖入的路径：只 stat，不写盘、不读受管文件内容。 */
export async function classifyDroppedPath(
  rawPath: string,
  options: ClassifyDroppedOptions,
): Promise<DroppedPathClassification> {
  // 空串不能 `path.resolve` 成 cwd——那不是用户拖进来的东西。
  if (rawPath.trim() === '') return { kind: 'missing', path: rawPath };
  const resolved = path.resolve(rawPath);
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(resolved);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'missing', path: resolved };
    return { kind: 'unreadable', path: resolved, detail: messageOf(error) };
  }
  const mode = options.caseMode ?? pathCaseModeFor();
  if (info.isDirectory()) {
    if (await isWorkbookDir(resolved)) {
      return { kind: 'workbook', dir: resolved, source: 'dir' };
    }
    const name = path.basename(resolved);
    if (options.workspaceRoot !== null && isInsideWorkspace(options.workspaceRoot, resolved)) {
      return { kind: 'workspace-dir', dir: resolved, name };
    }
    return { kind: 'no-workbook', dir: resolved, name };
  }
  const name = path.basename(resolved);
  if (info.isFile() && isIndexFileName(name, mode)) {
    return { kind: 'workbook', dir: path.dirname(resolved), source: 'index' };
  }
  // 普通文件，以及 FIFO / 设备等其它类型：一律当文件拒，并点名。
  return { kind: 'file', name, path: resolved };
}

export interface DroppedPathCheck {
  readonly path: string;
  readonly classification: DroppedPathClassification;
}

export interface DroppedPathsInspection {
  /** 拖入的路径总数（含被上限截掉没检查的） */
  readonly total: number;
  readonly limit: number;
  /** 实际检查过的结果，按输入顺序；命中第一个 workbook 就停 */
  readonly checked: readonly DroppedPathCheck[];
  /** 第一个可打开的 workbook 目录及其在 `checked` 里的下标；没有为 `null` */
  readonly chosen: { readonly dir: string; readonly index: number } | null;
}

export interface InspectDroppedOptions extends ClassifyDroppedOptions {
  readonly limit?: number;
}

/**
 * 按输入顺序检查路径，找到第一个可打开的就停；最多检查 `limit`（默认 20）个。
 *
 * 停在第一个可打开的项：后面的路径根本不 stat（"只处理第一个可打开项"）；
 * 但它前面的文件 / 缺目录会被检查、跳过，最后在提示里一起算作"被忽略的其余路径"。
 */
export async function inspectDroppedPaths(
  paths: readonly string[],
  options: InspectDroppedOptions,
): Promise<DroppedPathsInspection> {
  const limit = options.limit ?? DROPPED_PATHS_LIMIT;
  const checked: DroppedPathCheck[] = [];
  let chosen: DroppedPathsInspection['chosen'] = null;
  for (const raw of paths.slice(0, limit)) {
    const classification = await classifyDroppedPath(raw, options);
    checked.push({ path: raw, classification });
    if (classification.kind === 'workbook') {
      chosen = { dir: classification.dir, index: checked.length - 1 };
      break;
    }
  }
  return { total: paths.length, limit, checked, chosen };
}

/** "其余 N 个路径已忽略 / 只检查了前 20 个"的补充说明；没有可说的返回 `null`。 */
export function droppedPathsNote(total: number, limit: number): string | null {
  const parts: string[] = [];
  if (total > 1) parts.push(t('drop.ignoredRest', { count: total - 1 }));
  if (total > limit) parts.push(t('drop.limited', { limit, total }));
  return parts.length === 0 ? null : parts.join(t('common.sentenceSep'));
}

/** 把主提示和"其余忽略 / 上限"说明拼成一句（说明为空时原样返回）。 */
export function withDroppedNote(message: string, total: number, limit: number): string {
  const note = droppedPathsNote(total, limit);
  return note === null ? message : t('drop.withNote', { message, note });
}

/** 成功打开时的提示：已打开谁 + 其余忽略 / 上限说明。 */
export function droppedOpenedMessage(dir: string, total: number, limit: number): string {
  return withDroppedNote(t('drop.opened', { name: path.basename(dir) }), total, limit);
}

function rejectionOf(classification: DroppedPathClassification): {
  readonly reason: DroppedRejectReason;
  readonly message: string;
} {
  switch (classification.kind) {
    case 'workspace-dir':
      return {
        reason: 'workspace-dir',
        message: t('drop.workspaceDir', { name: classification.name }),
      };
    case 'no-workbook':
      return {
        reason: 'no-workbook',
        message: t('drop.noWorkbook', { name: classification.name }),
      };
    case 'file':
      return { reason: 'file', message: t('drop.notIndex', { name: classification.name }) };
    case 'missing':
      return { reason: 'missing', message: t('drop.missing', { path: classification.path }) };
    case 'unreadable':
      return {
        reason: 'unreadable',
        message: t('drop.unreadable', {
          path: classification.path,
          detail: classification.detail,
        }),
      };
    case 'workbook':
      // 有可打开的项就不会走到这里（调用方先看 chosen）；兜底按打不开说。
      return {
        reason: 'open-failed',
        message: t('drop.noWorkbook', { name: path.basename(classification.dir) }),
      };
  }
}

/** 没有任何可打开项时的结论：按**第一个**检查过的路径说明原因，再补上忽略 / 上限说明。 */
export function droppedRejection(inspection: DroppedPathsInspection): {
  readonly reason: DroppedRejectReason;
  readonly message: string;
} {
  const first = inspection.checked[0];
  if (first === undefined) {
    return {
      reason: 'empty',
      message: withDroppedNote(t('drop.empty'), inspection.total, inspection.limit),
    };
  }
  const base = rejectionOf(first.classification);
  return {
    reason: base.reason,
    message: withDroppedNote(base.message, inspection.total, inspection.limit),
  };
}

export type DroppedRejectedOutcome = Extract<DroppedOpenOutcome, { readonly status: 'rejected' }>;
