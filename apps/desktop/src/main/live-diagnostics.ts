/**
 * 编辑期间"基于未保存内容"的诊断：一个 300ms 的尾部防抖窗 + 一次重算。
 *
 * 为什么防抖而不是每格都算：5000 行的表连续输入时，每格触发一次全表扫描会把输入拖慢。
 * 窗内的多次改动合成一次；窗结束时只重算"受影响的那张表"（增量逻辑在 `@sheetdown/check`
 * 的 `updateSnapshotCheck`，这里只负责节流与发布）。
 *
 * 与保存闸门无关：`save()` 仍然对拟写出的字节跑磁盘检查。这里只是把面板提前刷新。
 */

/** 防抖窗。输入停下来 300ms 后更新面板；连续输入期间不会反复重算。 */
export const LIVE_CHECK_DELAY_MS = 300;

export interface LiveCheckHost {
  /** 按当前 Document 快照更新内存诊断（同步、不读盘、不写盘）。 */
  compute(): void;
  /** 把新快照推给渲染层（通常就是 `publish()`）。 */
  publish(): void;
}

export class LiveDiagnostics {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private host: LiveCheckHost | null = null;

  constructor(private readonly delayMs: number = LIVE_CHECK_DELAY_MS) {}

  /** 换 workbook / 重载时重新绑定；旧 host 的定时器先取消。 */
  bind(host: LiveCheckHost): void {
    this.cancel();
    this.host = host;
  }

  unbind(): void {
    this.cancel();
    this.host = null;
  }

  /** 这一刻有没有尚未执行的诊断。 */
  get pending(): boolean {
    return this.timer !== null;
  }

  /**
   * 请求一次诊断更新。
   *
   * 每来一次请求就把窗口往后推（尾部防抖）：连续输入期间不重算，手停下来 300ms 后
   * 只算最后那一次。这样 5000 行的表连续敲格子不会每格触发一次全表扫描。
   */
  request(): void {
    if (this.host === null) return;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.run();
    }, this.delayMs);
  }

  /** 立刻算一次（取消防抖窗）：保存 / 重载这类"盘变了"的路径用不到它，测试用。 */
  flush(): void {
    this.cancel();
    this.run();
  }

  /** 取消尚未执行的更新（保存前后必须调：别让旧内存诊断盖住新的磁盘诊断）。 */
  cancel(): void {
    if (this.timer === null) return;
    clearTimeout(this.timer);
    this.timer = null;
  }

  private run(): void {
    if (this.host === null) return;
    this.host.compute();
    this.host.publish();
  }
}
