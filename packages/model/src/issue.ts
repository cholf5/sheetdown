/**
 * 诊断项（格式层）。
 *
 * `code` 是稳定契约：只能新增，不改名、不复用。文件 / sheet 这类上下文由上层补齐，
 * 格式层只知道"第几行第几列"。
 */
export type IssueLevel = 'error' | 'warn';

export interface DataIssue {
  readonly level: IssueLevel;
  /** 稳定诊断码，形如 `data/bom-stripped` */
  readonly code: string;
  /** 面向人的说明，不做程序判断依据 */
  readonly message: string;
  /** 1 起算的物理行号 */
  readonly row?: number;
  /** 1 起算的列号 */
  readonly column?: number;
}
