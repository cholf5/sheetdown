/**
 * @sheetdown/cli — `sd` 命令。
 *
 * 这一轮只有 `sd check`；校验逻辑全在 `@sheetdown/check`，这里只负责参数、输出与退出码。
 */

export {
  EXIT_ERRORS,
  EXIT_OK,
  EXIT_USAGE,
  formatHuman,
  formatImportHuman,
  formatImportJson,
  formatJson,
  IMPORT_JSON_VERSION,
  type RunIo,
  run,
} from './main.js';
