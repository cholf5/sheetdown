/**
 * 新表的默认目录名：`Sheet1` / `Sheet2` …，跳过所有还占着名字的目录。
 *
 * 为什么是自动名而不是弹一个输入框：新建表是高频动作，多一个模态就多一步；
 * 名字不满意可以立刻在侧栏重命名（同一条 `sheet.rename` 事务）。
 *
 * `taken` 必须包含**磁盘上还占着名字**的那些：删掉的 / 改名前的旧目录要等保存完成
 * 才真正腾出来，而渲染层看不见磁盘——主进程把这份清单放在快照的 `reservedSheetDirs` 里。
 *
 * 比较不分大小写：Windows / macOS 的目录名本来就不分；只差大小写的两个 sheet 会在保存时
 * 撞成同一个目录，所以默认名先避开它们。`Document.apply` 仍是最终判据。
 */
export function nextSheetDir(taken: Iterable<string>): string {
  const used = new Set<string>();
  for (const name of taken) used.add(name.toLowerCase());
  for (let index = 1; ; index += 1) {
    const candidate = `Sheet${index}`;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
}
