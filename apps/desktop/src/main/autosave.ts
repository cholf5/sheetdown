/**
 * 自动保存的节流与"失败不重试"（设计见 `docs/design/draft.md` §5）。
 *
 * 口径只有三条：
 * 1. **默认关**，由设置里的 `autoSave` 决定；关掉时取消所有待执行的窗口。
 * 2. **≥2s 尾部防抖**：内容真的变了才重新计时；只发布（诊断刷新 / 切标签）不算内容变化。
 * 3. **失败不自动重试**：一次保存没成功（check 阻断 / 冲突 / 写失败）就记住这个键，
 *    直到**下一次真实改动**（`changed()`）才重新计时——诊断永远红的表不会变成每 2s 一次的死循环。
 *
 * 这个类不 import Electron，也不碰 fs：真正保存由调用方注入；单测可以拿假计时器跑。
 */

/** 自动保存的防抖窗。 */
export const AUTO_SAVE_DELAY_MS = 2000;

export interface AutoSaveHost {
  /** 真正保存一次；返回 `true` = 成功（失败后本次改动期间不再自动尝试）。 */
  save(key: string): Promise<boolean>;
}

export class AutoSave {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** 上一次自动保存失败过的键：等下一次真实改动才解除。 */
  private readonly blocked = new Set<string>();
  private readonly running = new Set<string>();
  private enabled = false;

  constructor(
    private readonly host: AutoSaveHost,
    private readonly delayMs: number = AUTO_SAVE_DELAY_MS,
  ) {}

  /** 开 / 关自动保存；关掉时把待执行的窗口一起取消。 */
  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (enabled) return;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.blocked.clear();
  }

  /** 这个键现在有没有待执行的窗口（测试 / 诊断用）。 */
  pending(key: string): boolean {
    return this.timers.has(key);
  }

  /** 内容真的变了：解除"上次失败"的闸，重新计时。 */
  changed(key: string): void {
    this.blocked.delete(key);
    this.request(key);
  }

  /**
   * 只是发布一次快照（诊断刷新 / 保存之后 / 切标签）：不解除失败的闸，
   * 否则一次失败的保存会被下一次 `publish()` 重新排上，变成死循环。
   */
  tick(key: string): void {
    if (this.blocked.has(key)) return;
    this.request(key);
  }

  /** 手动保存 / 关标签：取消待执行的窗口。 */
  cancel(key: string): void {
    const timer = this.timers.get(key);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.timers.delete(key);
  }

  private request(key: string): void {
    if (!this.enabled) return;
    this.cancel(key);
    const timer = setTimeout(() => {
      this.timers.delete(key);
      void this.fire(key);
    }, this.delayMs);
    this.timers.set(key, timer);
  }

  private async fire(key: string): Promise<void> {
    // 同一份文档不叠第二次保存；结束后如果没有新改动，下一次 `tick` 会重新排。
    if (!this.enabled || this.running.has(key)) return;
    this.running.add(key);
    try {
      const ok = await this.host.save(key);
      if (!ok) this.blocked.add(key);
    } catch {
      this.blocked.add(key);
    } finally {
      this.running.delete(key);
    }
  }
}
