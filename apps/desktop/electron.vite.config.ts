import path from 'node:path';
import { defineConfig, externalizeDepsPlugin } from 'electron-vite';

const uiRoot = path.resolve(__dirname, '../ui');

/**
 * apps/desktop 只负责壳：主进程 / preload / 渲染层的构建配置。
 *
 * 渲染层的源码在 `apps/ui`（electron-vite 的 `renderer.root` 指过去）：两个 app 一个是一半的
 * 壳、一半是界面，构建产物仍然落在 `apps/desktop/out/renderer`。
 *
 * `@sheetdown/*` 不外部化，直接打进主进程包里：它们是 ESM 的 workspace 包，`require()` 进去
 * 要走 Node 的 ESM 互操作，能省掉就省掉。`@sheetdown/xlsx` 也一起打——它依赖的 exceljs / jszip
 * 是普通 CJS 包，rollup 自己处理，不靠运行时解析。
 *
 * `electron-updater` 同理：`files` 白名单里没有 node_modules，asar 里也没有第二份依赖。它现在在
 * devDependencies 里（`externalizeDepsPlugin` 只外部化 `dependencies`），但这里仍把名字写进排除表：
 * 哪天有人把它挪进 dependencies，也不能让它变回一个"打包后 require 不到"的外部依赖。
 */
export default defineConfig({
  main: {
    plugins: [
      externalizeDepsPlugin({
        exclude: [
          '@sheetdown/workbook',
          '@sheetdown/codec',
          '@sheetdown/model',
          '@sheetdown/check',
          '@sheetdown/xlsx',
          'electron-updater',
        ],
      }),
    ],
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
  },
  renderer: {
    root: uiRoot,
    build: {
      outDir: path.resolve(__dirname, 'out/renderer'),
      emptyOutDir: true,
      rollupOptions: {
        input: path.resolve(uiRoot, 'index.html'),
      },
    },
  },
});
