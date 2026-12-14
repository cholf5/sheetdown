/**
 * 末尾扩展：`加行` 是一笔事务，`加列` 只是把网格往右多画几格。
 *
 * 两者不一样，原因在**文件能不能表达**，不在界面想不想：
 *
 * - **行**：一条物理行 = 一行数据，空行就是它的行终符（spec 02 §3：`a\n\n\n` 是 3 行）。
 *   所以"加 3 行"真的换了字节：一个 `rows.append` 事务，进 dirty、能保存、能重新读回来。
 * - **列**：列数 = 全文件最大列数，而行末空单元格写出时一律省略（spec 02 §8.1）。
 *   "某列存在但全空"在 `data.tsv` 里没有任何写法，`sd fmt` 也会把它吃掉。
 *   所以"加 2 列"**不能**是数据改动：它只是把可编辑范围往右拓到能落笔，
 *   真的有一格写进了内容，那几列才作为那些字节的一部分出现在文件里。
 *
 * 什么都能做的话就不需要这一节了；写着是为了让下一个人先看见"列不能落盘"，
 * 而不是写一个看起来成功、重开就没了的按钮。
 */
import type { Transaction } from '@sheetdown/model';

/** 一次点"加行"加几行（菜单 / 右键入口就是 1；命令可以带 N）。 */
export const DEFAULT_APPEND = 1;

/**
 * 命令参数 → 要加多少。
 *
 * `undefined`（菜单 / 右键入口没带参）就是 1；带了但不是 ≥ 1 的整数就返回 `null`，
 * 调用方说明一句、什么都不做——不把"3.5 行"四舍五入成一个没人要求过的数字。
 */
export function appendCount(text: string | undefined): number | null {
  if (text === undefined) return DEFAULT_APPEND;
  const trimmed = text.trim();
  if (trimmed === '') return DEFAULT_APPEND;
  // 只认十进制数字串：`1e3` / `1.5` / `+2` 都不是"加几"，四舍五入或按科学计数法解释都是自作主张。
  if (!/^\d+$/u.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) && value >= 1 ? value : null;
}

/** 末尾追加 `count` 个空行的那笔事务。空行会落盘，它是一行真的数据。 */
export function appendRowsTransaction(sheet: string, count: number): Transaction {
  return { ops: [{ op: 'rows.append', sheet, count }] };
}

/** 把可编辑范围往右拓 `count` 列（视图状态，不产生事务：空列写不进文件）。 */
export function appendedColumns(current: number, count: number): number {
  return current + count;
}
