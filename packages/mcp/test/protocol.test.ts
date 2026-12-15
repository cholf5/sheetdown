import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  LATEST_PROTOCOL_VERSION,
  openMcpSession,
  SERVER_NAME,
  SUPPORTED_PROTOCOL_VERSIONS,
} from '../src/index.js';
import { baseFiles, memoryStorage } from './helpers.js';

interface RpcResponse {
  jsonrpc?: string;
  id?: string | number | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

async function exchange(
  messages: string[],
  options: { allowWrite?: boolean; files?: Record<string, string> } = {},
): Promise<RpcResponse[]> {
  const storage = memoryStorage(options.files ?? baseFiles());
  const session = await openMcpSession({
    dir: 'book',
    allowWrite: options.allowWrite ?? true,
    storage,
  });
  let output = '';
  const input = Readable.from(messages.map((message) => `${message}\n`));
  await session.serve(input, {
    write: (chunk) => {
      output += chunk;
    },
  });
  return output
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as RpcResponse);
}

const line = (message: unknown): string => JSON.stringify(message);

describe('MCP JSON-RPC 协议层', () => {
  it('initialize 协商版本、能力与 A1 口径说明；通知不回应；ping', async () => {
    const responses = await exchange([
      line({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0.0' },
        },
      }),
      line({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      line({ jsonrpc: '2.0', id: 2, method: 'ping' }),
    ]);
    expect(responses).toHaveLength(2);
    const init = responses[0]?.result as Record<string, unknown>;
    expect(init.protocolVersion).toBe('2025-11-25');
    expect(init.serverInfo).toEqual({ name: SERVER_NAME, version: '0.1.0' });
    expect((init.capabilities as { tools?: unknown }).tools).toBeTruthy();
    expect(String(init.instructions)).toContain('A1');
    expect(String(init.instructions)).toContain('--allow-write');
    expect(responses[1]).toEqual({ jsonrpc: '2.0', id: 2, result: {} });
  });

  it('版本协商：受支持的回显，不认识的回最新支持版本', async () => {
    for (const version of SUPPORTED_PROTOCOL_VERSIONS) {
      const responses = await exchange([
        line({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: version } }),
      ]);
      expect(responses[0]?.result?.protocolVersion).toBe(version);
    }
    const unknown = await exchange([
      line({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '1999-01-01' },
      }),
    ]);
    expect(unknown[0]?.result?.protocolVersion).toBe(LATEST_PROTOCOL_VERSION);
  });

  it('只读模式：tools/list 没有写工具；直接调用写工具得到 mcp/read-only', async () => {
    const responses = await exchange(
      [
        line({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-11-25' },
        }),
        line({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
        line({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'set_cells',
            arguments: { sheet: 'items', range: 'A1', values: [['x']] },
          },
        }),
      ],
      { allowWrite: false },
    );
    const tools = (responses[1]?.result?.tools ?? []) as { name: string }[];
    expect(tools.map((tool) => tool.name)).toEqual([
      'list_sheets',
      'read_range',
      'get_schema',
      'check_workbook',
    ]);
    const call = responses[2]?.result as Record<string, unknown>;
    expect(call.isError).toBe(true);
    const payload = JSON.parse((call.content as { text: string }[])[0]?.text ?? '{}') as {
      problems: { code: string }[];
    };
    expect(payload.problems[0]?.code).toBe('mcp/read-only');
  });

  it('tools/call 成功返回 content 文本与 structuredContent；旧协议版本不带 structuredContent', async () => {
    const modern = await exchange([
      line({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-11-25' },
      }),
      line({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'read_range', arguments: { sheet: 'items', range: 'A1:B2' } },
      }),
    ]);
    const result = modern[1]?.result as Record<string, unknown>;
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toBeTruthy();
    const text = (result.content as { type: string; text: string }[])[0];
    expect(text?.type).toBe('text');
    expect(JSON.parse(text?.text ?? '{}')).toEqual(result.structuredContent);

    const legacy = await exchange([
      line({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26' },
      }),
      line({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_sheets' } }),
    ]);
    const legacyResult = legacy[1]?.result as Record<string, unknown>;
    expect(legacyResult.isError).toBe(false);
    expect('structuredContent' in legacyResult).toBe(false);
  });

  it('JSON-RPC 错误：解析失败、未知工具、未实现方法、非法参数', async () => {
    const responses = await exchange([
      '{bad json',
      line({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'nope' } }),
      line({ jsonrpc: '2.0', id: 2, method: 'resources/list' }),
      line({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: {} }),
      line({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'list_sheets', arguments: [] },
      }),
      line({ jsonrpc: '2.0', id: 5, method: 'initialize', params: {} }),
    ]);
    expect(responses[0]?.error?.code).toBe(-32700);
    expect(responses[0]?.id).toBeNull();
    expect(responses[1]?.error?.code).toBe(-32602);
    expect(responses[1]?.error?.message).toContain('nope');
    expect(responses[2]?.error?.code).toBe(-32601);
    expect(responses[3]?.error?.code).toBe(-32602);
    expect(responses[4]?.error?.code).toBe(-32602);
    expect(responses[5]?.error?.code).toBe(-32602);
  });
});
