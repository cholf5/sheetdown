/**
 * 存储端口：workbook 层只认这三个操作，不 import Node 内置模块。
 *
 * 实现由调用方注入：桌面端接 fs / Electron，测试接内存实现。
 */
export interface StorageEntry {
  readonly name: string;
  readonly kind: 'file' | 'directory';
}

export interface Storage {
  /** 列一层目录；路径不存在时按错误抛出（由调用方保证根目录存在）。 */
  listDir(path: string): Promise<readonly StorageEntry[]>;
  /** 读文本；文件不存在返回 `null`，不抛异常。 */
  readText(path: string): Promise<string | null>;
  writeText(path: string, content: string): Promise<void>;
}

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
