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
    include: ['packages/*/test/**/*.test.ts'],
  },
});
