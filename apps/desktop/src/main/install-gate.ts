/**
 * 重启安装前的脏闸（纯逻辑，不 import electron，单测直接跑）。
 *
 * 口径：
 * 1. 点上「立即重启安装」后，先看**所有标签**（跨窗口，由调用方把全部会话传进 `tabs`）；
 * 2. 没有未保存改动 → 直接放行；
 * 3. 有 → 三选一：保存并重启 / 不保存直接重启 / 取消；
 * 4. 选保存就逐个保存，**任一失败立即中止**（不再尝试后面的标签，也不调安装），把失败原因交回去；
 * 5. 「不保存直接重启」只对脏标签调 `discard`（例如删掉崩溃草稿），不写盘。
 *
 * 这个模块只负责决定流程；弹框、保存、擦草稿都由主进程通过依赖注入接进来。
 */

export interface InstallGateTab {
  readonly id: string;
  readonly title: string;
  readonly dirtyCount: number;
}

export type InstallGateChoice = 'save' | 'discard' | 'cancel';

export type InstallGateOutcome =
  | { readonly status: 'proceed' }
  | { readonly status: 'canceled' }
  | { readonly status: 'failed'; readonly tab: InstallGateTab; readonly message: string };

export interface InstallGateSaveResult {
  readonly ok: boolean;
  /** 保存失败时的原因（`ok: false` 时用） */
  readonly message?: string;
}

export interface InstallGateDeps {
  /** 当前所有标签（可含干净标签；这里只筛出 `dirtyCount > 0` 的） */
  readonly tabs: () => readonly InstallGateTab[];
  /** 弹三选一；只有存在脏标签时才会调用 */
  readonly confirm: (dirty: readonly InstallGateTab[]) => InstallGateChoice;
  /** 保存一个脏标签；抛错或 `ok: false` 都算失败 */
  readonly save: (tab: InstallGateTab) => Promise<InstallGateSaveResult>;
  /** 用户选择不保存直接重启时，对每个脏标签做清理（不写盘） */
  readonly discard: (tab: InstallGateTab) => void;
}

/** 从全部标签里筛出有未保存改动的（保留原顺序）。 */
export function dirtyTabsOf(tabs: readonly InstallGateTab[]): InstallGateTab[] {
  return tabs.filter((tab) => tab.dirtyCount > 0);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function runInstallGate(deps: InstallGateDeps): Promise<InstallGateOutcome> {
  const dirty = dirtyTabsOf(deps.tabs());
  if (dirty.length === 0) return { status: 'proceed' };

  const choice = deps.confirm(dirty);
  if (choice === 'cancel') return { status: 'canceled' };
  if (choice === 'discard') {
    for (const tab of dirty) deps.discard(tab);
    return { status: 'proceed' };
  }

  for (const tab of dirty) {
    let result: InstallGateSaveResult;
    try {
      result = await deps.save(tab);
    } catch (error) {
      return { status: 'failed', tab, message: messageOf(error) };
    }
    if (!result.ok) {
      return { status: 'failed', tab, message: result.message ?? '' };
    }
  }
  return { status: 'proceed' };
}
