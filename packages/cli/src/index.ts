/**
 * @sheetdown/cli — `sd` 命令。
 *
 * `sd check` / `sd fmt` / `sd init` / `sd import` / `sd export` / `sd mcp`。
 * 校验与格式化逻辑都在 `@sheetdown/check` / `@sheetdown/workbook`，这里只负责参数、输出与退出码。
 */

export {
  EXIT_ERRORS,
  EXIT_OK,
  EXIT_USAGE,
  formatFileList,
  formatHuman,
  formatImportHuman,
  formatImportJson,
  formatInitHuman,
  formatJson,
  IMPORT_JSON_VERSION,
  type RunIo,
  run,
} from './main.js';
