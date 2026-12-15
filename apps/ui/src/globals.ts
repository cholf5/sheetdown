import type { SheetdownApi } from '../../desktop/src/shared/ipc';
import type { SheetdownProbe } from './univer/adapter';

declare global {
  interface Window {
    /** preload 暴露的全部能力（见 apps/desktop/src/preload/index.ts） */
    readonly sheetdown: SheetdownApi;
    /** e2e 的只读探针：Univer 画在 canvas 上，除了它没有别的可断言口子 */
    sheetdownProbe: SheetdownProbe;
    /**
     * 当前活动标签的 id（渲染层写、e2e 读）。主进程的 `getSnapshot(tabId)` 不接受省略，
     * e2e 拿它去拉"眼前这一份"；业务代码不读这个全局。
     */
    sheetdownActiveTabId: string | null;
  }
}
