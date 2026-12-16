/**
 * 存储端口：workbook 层只认这几个操作，不 import Node 内置模块。
 *
 * 实现由调用方注入：桌面端接 fs / Electron，测试接内存实现。
 */
export interface StorageEntry {
  readonly name: string;
  readonly kind: 'file' | 'directory';
}

export interface Storage {
  /** 列一层目录；路径不存在时抛出（调用方负责处理根目录不存在的情况）。 */
  listDir(path: string): Promise<readonly StorageEntry[]>;
  /** 读文本；文件不存在返回 `null`，不抛异常。 */
  readText(path: string): Promise<string | null>;
  /**
   * 读原始字节；文件不存在返回 `null`，不抛异常。
   *
   * 可选：Document 的 baseline 是**字节**（设计 `docs/design/document.md` §2.1），
   * 它必须能校验 `encode(text) === bytes`——`readText` 会把非法 UTF-8 换成 U+FFFD，
   * 写回去就是静默数据损坏。缺这个方法时实现只能退化成"读文本 + 认为可逆"，
   * 那条路不许用来 patch。
   */
  readBytes?(path: string): Promise<Uint8Array | null>;
  /**
   * 覆盖写一个文本文件。父目录不存在要自己创建。
   *
   * **契约：要么完全成功，要么目标文件不变。** 实现必须用"同目录临时文件 → rename"这类原子替换，
   * 不能直接截断目标文件再写：写到一半崩了会留下半截的 `data.tsv`，比写失败可怕得多。
   */
  writeText(path: string, content: string): Promise<void>;
  /** 递归创建目录；已存在不算错 */
  createDir(path: string): Promise<void>;
  /** 同一文件系统内的 rename：写 workbook 时用“临时目录 → 目标目录”一次性提交 */
  rename(from: string, to: string): Promise<void>;
  /**
   * 递归复制一个目录（文件 + 子目录）。
   *
   * 只用于「更新已有 workbook」：先把整个目标复制到同级临时目录，在副本上做全部改动，
   * 再用两次 rename 换入。缺这个方法时更新路径**拒绝写盘**，不退回"原地逐个覆盖"。
   */
  copyDir?(from: string, to: string): Promise<void>;
  /** 删除单个文件；不存在不算错 */
  removeFile(path: string): Promise<void>;
  /**
   * 递归删除目录；不存在不算错。
   *
   * **只用于删自己刚创建的同级临时目录**（写入失败后的清理），不要拿它当通用清理：
   * 删一个自己没写过的目录是不可逆的破坏。
   */
  removeDir(path: string): Promise<void>;
}

const TRAILING_SEPARATORS = /[\\/]+$/u;

/** 拼路径：统一用 `/`，Windows 的文件 API 也吃这个分隔符。 */
export function joinPath(base: string, ...parts: readonly string[]): string {
  const segments = [base, ...parts].filter((part) => part.length > 0);
  let out = '';
  for (const part of segments) {
    if (out === '') out = part;
    else if (out.endsWith('/') || out.endsWith('\\')) out += part;
    else out += `/${part}`;
  }
  return out;
}

/** 取路径最后一段（`C:/a/b/` → `b`）；`/` 与 `\\` 都算分隔符。 */
export function baseName(path: string): string {
  const trimmed = path.replace(TRAILING_SEPARATORS, '');
  const cut = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  return cut === -1 ? trimmed : trimmed.slice(cut + 1);
}

/** 取父目录（`C:/a/b` → `C:/a`）；单段相对路径返回 `.`。 */
export function parentPath(path: string): string {
  const trimmed = path.replace(TRAILING_SEPARATORS, '');
  const cut = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  if (cut === -1) return '.';
  if (cut === 0) return trimmed.slice(0, 1);
  return trimmed.slice(0, cut);
}
