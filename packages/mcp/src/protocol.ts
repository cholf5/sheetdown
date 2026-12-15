/**
 * 手写的最小 MCP 协议层：JSON-RPC 2.0 over stdio（换行分隔的 JSON）。
 *
 * 为什么不用官方 SDK：见 docs/decisions.md ADR-016。这里只实现 `initialize` / `ping` /
 * `tools/list` / `tools/call` 与 `notifications/initialized`；resources / prompts / sampling /
 * 订阅通知 / HTTP 传输都明确不支持（请求它们会得到 -32601 Method not found）。
 *
 * 协议版本：最新支持 2025-11-25；客户端请求 2025-06-18 / 2025-03-26 / 2024-11-05 时按请求版本回应，
 * 其余版本回 2025-11-25（与官方 SDK 的协商行为一致）。
 */
import { createInterface } from 'node:readline';
import type { ToolOutcome, ToolSpec } from './tools.js';

export const SERVER_NAME = 'sheetdown';
export const SERVER_VERSION = '0.1.0';

export const LATEST_PROTOCOL_VERSION = '2025-11-25';
export const SUPPORTED_PROTOCOL_VERSIONS = [
  LATEST_PROTOCOL_VERSION,
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
] as const;

/** `structuredContent` 从 2025-06-18 起进入 CallToolResult；更早的版本只给 content 文本块。 */
const STRUCTURED_CONTENT_VERSIONS = new Set<string>(['2025-11-25', '2025-06-18']);

const MAX_MESSAGE_LENGTH = 10 * 1024 * 1024;

export interface ProtocolHost {
  readonly allowWrite: boolean;
  listTools(): readonly ToolSpec[];
  hasTool(name: string): boolean;
  callTool(name: string, args: unknown): Promise<ToolOutcome>;
}

export interface ProtocolOutput {
  write(chunk: string): unknown;
}

interface ProtocolState {
  protocolVersion: string;
}

interface JsonRpcError {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

type JsonRpcId = string | number | null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rpcResult(id: JsonRpcId, result: unknown): Record<string, unknown> {
  return { jsonrpc: '2.0', id, result };
}

function rpcError(
  id: JsonRpcId,
  code: number,
  message: string,
  data?: unknown,
): Record<string, unknown> {
  const error: JsonRpcError = data === undefined ? { code, message } : { code, message, data };
  return { jsonrpc: '2.0', id, error };
}

function callToolResult(outcome: ToolOutcome, protocolVersion: string): Record<string, unknown> {
  const result: Record<string, unknown> = {
    content: [{ type: 'text', text: JSON.stringify(outcome.payload) }],
    isError: outcome.isError,
  };
  if (STRUCTURED_CONTENT_VERSIONS.has(protocolVersion)) {
    result.structuredContent = outcome.payload;
  }
  return result;
}

function instructionsFor(allowWrite: boolean): string {
  const mode = allowWrite
    ? '读写模式：启动时显式加了 --allow-write。'
    : '只读模式：启动时没有加 --allow-write，所有写工具不可用。';
  return [
    `Sheetdown workbook MCP server（${mode}）`,
    '坐标口径：工具参数与返回值一律用 A1 写法——单元格 "B2"、范围 "B2:D10"、跨表 "items!B2"（表名带空格或 ! 时用单引号，如 \'My Sheet\'!B2）；内部再转 0 起算。',
    '修改只进内存快照，必须调用 save 才落盘；写入只经 Document 事务，保存遇到外部冲突会返回冲突详情而不是覆盖。',
  ].join('\n');
}

async function handleMessage(
  host: ProtocolHost,
  state: ProtocolState,
  text: string,
): Promise<Record<string, unknown> | null> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return rpcError(null, -32700, 'Parse error: 不是合法的 JSON。');
  }
  if (!isRecord(parsed)) {
    return rpcError(null, -32600, 'Invalid Request: 消息必须是 JSON 对象（不支持 batch 数组）。');
  }

  const id = parsed.id;
  const hasId = Object.hasOwn(parsed, 'id') && id !== undefined;
  if (hasId && typeof id !== 'string' && typeof id !== 'number') {
    return rpcError(null, -32600, 'Invalid Request: id 只能是字符串或数字。');
  }
  if (parsed.jsonrpc !== '2.0' || typeof parsed.method !== 'string') {
    return rpcError(
      hasId ? (id as JsonRpcId) : null,
      -32600,
      'Invalid Request: 需要 jsonrpc "2.0" 与字符串 method。',
    );
  }

  // 通知没有 id，不回应。`notifications/initialized` / `notifications/cancelled` 等一律静默忽略。
  if (!hasId) return null;

  const requestId = id as JsonRpcId;
  const method = parsed.method;
  const params = isRecord(parsed.params) ? parsed.params : {};

  try {
    switch (method) {
      case 'initialize': {
        const requested = params.protocolVersion;
        if (typeof requested !== 'string') {
          return rpcError(requestId, -32602, 'Invalid params: protocolVersion 必须是字符串。');
        }
        const protocolVersion = (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(
          requested,
        )
          ? requested
          : LATEST_PROTOCOL_VERSION;
        state.protocolVersion = protocolVersion;
        return rpcResult(requestId, {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          instructions: instructionsFor(host.allowWrite),
        });
      }

      case 'ping':
        return rpcResult(requestId, {});

      case 'tools/list':
        return rpcResult(requestId, { tools: host.listTools() });

      case 'tools/call': {
        const name = params.name;
        if (typeof name !== 'string' || name.length === 0) {
          return rpcError(requestId, -32602, 'Invalid params: tools/call 需要字符串 name。');
        }
        const args = params.arguments;
        if (args !== undefined && !isRecord(args)) {
          return rpcError(requestId, -32602, 'Invalid params: arguments 必须是对象。');
        }
        if (!host.hasTool(name)) {
          return rpcError(requestId, -32602, `Unknown tool: ${name}`);
        }
        const outcome = await host.callTool(name, args ?? {});
        return rpcResult(requestId, callToolResult(outcome, state.protocolVersion));
      }

      default:
        return rpcError(requestId, -32601, `Method not found: ${method}`);
    }
  } catch (error) {
    return rpcError(
      requestId,
      -32603,
      `Internal error: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * 读 stdin（换行分隔的 JSON-RPC 消息）→ 处理 → 写 stdout。输入流关闭时 resolve。
 * stdout 只写 JSON-RPC 响应；启动失败与日志走 stderr。
 */
export async function serveProtocol(
  host: ProtocolHost,
  input: NodeJS.ReadableStream,
  output: ProtocolOutput,
): Promise<void> {
  const state: ProtocolState = { protocolVersion: LATEST_PROTOCOL_VERSION };
  const lines = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
  for await (const raw of lines) {
    if (raw.trim().length === 0) continue;
    if (raw.length > MAX_MESSAGE_LENGTH) {
      output.write(`${JSON.stringify(rpcError(null, -32600, 'Invalid Request: 消息过大。'))}\n`);
      continue;
    }
    const response = await handleMessage(host, state, raw);
    if (response !== null) output.write(`${JSON.stringify(response)}\n`);
  }
}
