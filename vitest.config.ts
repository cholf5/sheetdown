import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const packages = ['model', 'codec', 'workbook', 'xlsx', 'check', 'conformance', 'cli'] as const;

export default defineConfig({
  resolve: {
    // 测试直接跑源码：不依赖 dist，品牌包名也能在改代码后立刻被测到。
    alias: packages.map((name) => ({
      find: `@sheetdown/${name}`,
      replacement: fileURLToPath(new URL(`./packages/${name}/src/index.ts`, import.meta.url)),
    })),
  },
  test: {
    include: ['packages/*/test/**/*.test.ts', 'apps/*/test/**/*.test.ts'],
    // 黄金用例单独跑（`npm run conformance`）：那里要的是自定义差异报告，不是单测输出。
    exclude: ['**/node_modules/**', '**/dist/**', 'packages/conformance/**'],
  },
});
