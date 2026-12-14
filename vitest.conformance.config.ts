import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

/**
 * conformance 单独一套配置：`npm test` 跑单元测试，`npm run conformance` 跑黄金用例。
 *
 * 分开不是洁癖：黄金用例要给出"哪个文件哪一行差"的自定义报告，混在单元测试输出里会被淹掉。
 * 两者都进 `npm run verify` 与 CI。
 */

const packages = ['model', 'codec', 'workbook', 'xlsx', 'check', 'conformance', 'cli'] as const;

export default defineConfig({
  resolve: {
    alias: packages.map((name) => ({
      find: `@sheetdown/${name}`,
      replacement: fileURLToPath(new URL(`./packages/${name}/src/index.ts`, import.meta.url)),
    })),
  },
  test: {
    include: ['packages/conformance/test/**/*.test.ts'],
  },
});
