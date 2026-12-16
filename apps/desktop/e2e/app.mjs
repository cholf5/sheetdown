/**
 * e2e 共用的应用生命周期工具：**启动带 `SHEETDOWN_E2E=1`，收尾一律走这里**。
 *
 * 背景：用例里各自写 `app.close()` 时，只要窗口脏着（没保存改动），主进程就会弹一个模态确认框，
 * `close()` 永远等不到退出；electron 进程留在后台吃内存，最后把宿主拖到 OOM。这里把两件事固定下来：
 *
 * 1. 启动：环境里带上 `SHEETDOWN_E2E=1`，主进程在这种模式下不弹任何关窗 / 关标签 / 退出确认
 *    （见 `apps/desktop/src/main/e2e-mode.ts`；变量不在时产品行为不变）。
 * 2. 收尾：`t.after` 统一调用 `closeApp()`——先尽力正常关闭（顺手把确认框换成"放弃改动"，
 *    兼容**没带**这个变量的用例），超时或失败就**杀整棵进程树**（`killProcessTree`），绝不留下孤儿。
 *
 * 用例里不要再自己写 `app.close()`；需要提前关掉的（重开应用类用例）也调这里的 `closeApp`。
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright';
import { killProcessTree } from '../../../scripts/proc-tree.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
/** `apps/desktop`：开发态 Electron 的入口（`package.json` 的 `main` 指向 `out/main/index.js`）。 */
export const desktopDir = path.resolve(here, '..');
const require = createRequire(import.meta.url);

/** 正常关闭等多久；关不掉就杀树。 */
const CLOSE_TIMEOUT_MS = 15_000;

/** 同一个 app 只真正关一次：teardown 可能被注册了两遍（launch 一次 + 用例自己一次）。 */
const closed = new WeakSet();

const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * 启动 Electron、等空状态画出来，并把**兜底关闭**挂到 `t.after`。
 *
 * 返回 `{ app, page, pageErrors }`——与原来各文件里的 `launch()` 完全同形，调用方不用改用法。
 *
 * @param {import('node:test').TestContext} t 用例上下文；关闭钩子挂在它上面。
 * @param {object} [options]
 * @param {Record<string, string | undefined>} [options.env] 额外环境变量（会盖掉默认值）。
 * @param {number} [options.welcomeTimeout] 等 `welcome` 出来的上限，默认 30s。
 * @param {string} [options.executablePath] 指定可执行文件（打包冒烟用）；不给就用仓库里的 Electron。
 * @param {string} [options.cwd] 子进程工作目录，默认 `apps/desktop`。
 */
export async function launchApp(t, options = {}) {
  const { env = {}, welcomeTimeout = 30_000, executablePath, cwd } = options;
  const linuxArgs = process.platform === 'linux' ? ['--no-sandbox'] : [];
  const args =
    executablePath === undefined
      ? [desktopDir, ...linuxArgs, ...(options.args ?? [])]
      : [...linuxArgs, ...(options.args ?? [])];

  const app = await electron.launch({
    executablePath: executablePath ?? require('electron'),
    args,
    cwd: cwd ?? desktopDir,
    env: { ...process.env, SHEETDOWN_E2E: '1', ...env },
  });

  // 先挂兜底再做事：后面任何一步失败，用例结束都会把进程树收干净。
  if (t !== undefined && t !== null) t.after(() => closeApp(app));

  let page;
  const pageErrors = [];
  try {
    page = await app.firstWindow();
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await page.getByTestId('welcome').waitFor({ timeout: welcomeTimeout });
  } catch (error) {
    // 进程起来了、界面没就绪：立刻关掉再抛。否则它会挂在 event loop 上，
    // 一条失败的用例就能把整轮 `node --test` 拖成"永不退出"。
    await closeApp(app);
    throw error;
  }
  return { app, page, pageErrors };
}

/**
 * 关闭应用；**永不抛**。
 *
 * 先尝试正常关闭（把确认框临时换成"放弃改动"，覆盖没开 e2e 模式的用例），最多等 15s；
 * 无论成功、超时还是异常，最后都按进程树兜底，确保 renderer / GPU 等子进程一起消失。
 */
export async function closeApp(app) {
  if (app === null || app === undefined) return;
  let pid;
  try {
    pid = app.process()?.pid;
  } catch {
    // 已经断开了；只剩进程树兜底。
  }
  if (!closed.has(app)) {
    closed.add(app);
    try {
      await Promise.race([
        app
          .evaluate(({ dialog }) => {
            // 最后一个保险：正常走关窗守卫时选"放弃改动"，不让模态框把 close 拦下。
            dialog.showMessageBoxSync = () => 1;
          })
          .catch(() => undefined),
        sleep(1_500),
      ]);
      await Promise.race([app.close().catch(() => undefined), sleep(CLOSE_TIMEOUT_MS)]);
    } catch {
      // 半死的 app 常常在这里抛；交给下面的杀树。
    }
  }
  killProcessTree(pid);
}
