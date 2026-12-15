/**
 * 一个 `sd mcp` 进程 = 一个 workbook + 一个 Document 会话（不做多 workbook、不做自动保存）。
 */
import { createFileSystemStorage, openDocument, type Storage } from '@sheetdown/workbook';
import { type ProtocolHost, serveProtocol } from './protocol.js';
import {
  findTool,
  runTool,
  type ToolContext,
  type ToolOutcome,
  type ToolSpec,
  toolSpecs,
} from './tools.js';

export interface OpenMcpSessionOptions {
  readonly dir: string;
  /** 默认 false（只读）；写入必须在启动参数里显式开启（CLI 的 `--allow-write`）。 */
  readonly allowWrite?: boolean;
  /** 测试可注入内存 Storage；缺省用 Node fs 实现。 */
  readonly storage?: Storage;
}

export interface McpSession {
  readonly dir: string;
  readonly allowWrite: boolean;
  /** 当前模式下暴露给 tools/list 的工具（只读模式下不含写工具）。 */
  listTools(): readonly ToolSpec[];
  /** 工具名是否在本 server 的定义里（只读模式下写工具也算"已知"，调用时被明确拒绝）。 */
  hasTool(name: string): boolean;
  callTool(name: string, args?: unknown): Promise<ToolOutcome>;
  /** 在任意输入 / 输出流上跑 JSON-RPC over stdio，直到输入流关闭。 */
  serve(input: NodeJS.ReadableStream, output: { write(chunk: string): unknown }): Promise<void>;
}

export async function openMcpSession(options: OpenMcpSessionOptions): Promise<McpSession> {
  const allowWrite = options.allowWrite === true;
  const storage = options.storage ?? createFileSystemStorage();
  // 打开即校验：不是 v2 workbook（缺 index.sd / v1 布局）或目录读不到 → 抛错，由 CLI 打印原因并退出。
  const document = await openDocument(storage, options.dir);
  const context: ToolContext = { document, storage, dir: options.dir };
  const specs = toolSpecs(allowWrite);

  const session: McpSession = {
    dir: options.dir,
    allowWrite,
    listTools: () => specs,
    hasTool: (name) => findTool(name) !== undefined,
    async callTool(name, rawArgs) {
      const definition = findTool(name);
      if (definition === undefined) {
        return {
          isError: true,
          payload: {
            ok: false,
            problems: [{ code: 'mcp/unknown-tool', message: `未知工具：${name}` }],
          },
        };
      }
      if (definition.group === 'write' && !allowWrite) {
        return {
          isError: true,
          payload: {
            ok: false,
            problems: [
              {
                code: 'mcp/read-only',
                message: `只读模式（启动时未加 --allow-write）：工具 ${name} 不可用，只能读。`,
              },
            ],
          },
        };
      }
      return runTool(context, definition, rawArgs);
    },
    serve(input, output) {
      const host: ProtocolHost = {
        allowWrite,
        listTools: () => specs,
        hasTool: (name) => findTool(name) !== undefined,
        callTool: (name, args) => session.callTool(name, args),
      };
      return serveProtocol(host, input, output);
    },
  };
  return session;
}
