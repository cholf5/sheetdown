import {
  type ChildProcessWithoutNullStreams,
  execFileSync,
  spawn,
  spawnSync,
} from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const CLI_BIN = path.join(ROOT, 'packages', 'cli', 'dist', 'bin.js');
const TSC_BIN = path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');

const READ_TOOLS = ['list_sheets', 'read_range', 'get_schema', 'check_workbook'];
const WRITE_TOOLS = [
  'set_cells',
  'set_formula',
  'clear_cells',
  'append_rows',
  'insert_rows',
  'delete_rows',
  'insert_cols',
  'delete_cols',
  'create_sheet',
  'rename_sheet',
  'delete_sheet',
  'review_changes',
  'save',
];

const DATA_TSV = 'id\tname\thp\n1\t史莱姆\t30\n2\t哥布林\t50\n';

interface RpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

interface ToolCallResult {
  readonly isError: boolean;
  readonly payload: Record<string, unknown>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class McpProcess {
  readonly child: ChildProcessWithoutNullStreams;
  private readonly bufferState = { text: '' };
  private readonly stderrState = { text: '' };
  private readonly pending = new Map<
    number,
    {
      resolve: (response: RpcResponse) => void;
      reject: (error: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();
  private nextId = 1;
  private readonly exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;

  constructor(dir: string, extraArgs: readonly string[] = []) {
    this.child = spawn(process.execPath, [CLI_BIN, 'mcp', dir, ...extraArgs], {
      cwd: ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.stdout.setEncoding('utf8');
    this.child.stderr.setEncoding('utf8');
    this.child.stdout.on('data', (chunk: string) => {
      this.bufferState.text += chunk;
      for (;;) {
        const index = this.bufferState.text.indexOf('\n');
        if (index === -1) break;
        const line = this.bufferState.text.slice(0, index).replace(/\r$/u, '');
        this.bufferState.text = this.bufferState.text.slice(index + 1);
        if (line.trim().length === 0) continue;
        this.handleLine(line);
      }
    });
    this.child.stderr.on('data', (chunk: string) => {
      this.stderrState.text += chunk;
    });
    this.exitPromise = new Promise((resolve) => {
      this.child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    void this.exitPromise.then(() => {
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`sd mcp 子进程提前退出：${this.stderrState.text}`));
      }
      this.pending.clear();
    });
  }

  private handleLine(line: string): void {
    let message: RpcResponse;
    try {
      message = JSON.parse(line) as RpcResponse;
    } catch {
      return;
    }
    const id = message.id;
    if (typeof id !== 'number') return;
    const entry = this.pending.get(id);
    if (entry === undefined) return;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    entry.resolve(message);
  }

  request(method: string, params?: Record<string, unknown>): Promise<RpcResponse> {
    const id = this.nextId;
    this.nextId += 1;
    const message =
      params === undefined
        ? { jsonrpc: '2.0', id, method }
        : { jsonrpc: '2.0', id, method, params };
    return new Promise<RpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`等待 ${method} 响应超时；stderr：${this.stderrState.text}`));
      }, 20_000);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(`${JSON.stringify(message)}\n`);
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    const message =
      params === undefined ? { jsonrpc: '2.0', method } : { jsonrpc: '2.0', method, params };
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  async initialize(protocolVersion = '2025-11-25'): Promise<Record<string, unknown>> {
    const response = await this.request('initialize', {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: 'sheetdown-mcp-integration', version: '1.0.0' },
    });
    this.notify('notifications/initialized');
    return response.result ?? {};
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<ToolCallResult> {
    const response = await this.request('tools/call', { name, arguments: args });
    if (response.error !== undefined) {
      throw new Error(
        `tools/call ${name} 协议错误：${response.error.code} ${response.error.message}`,
      );
    }
    const result = response.result as {
      isError?: boolean;
      content?: { type: string; text: string }[];
    };
    const text = result.content?.[0]?.text ?? '{}';
    return {
      isError: result.isError === true,
      payload: JSON.parse(text) as Record<string, unknown>,
    };
  }

  async close(): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    this.child.stdin.end();
    const exited = await Promise.race([
      this.exitPromise.then(() => true),
      sleep(1500).then(() => false),
    ]);
    if (exited) return;
    this.child.kill('SIGKILL');
    if (process.platform === 'win32' && this.child.pid !== undefined) {
      spawnSync('taskkill', ['/pid', String(this.child.pid), '/T', '/F'], { stdio: 'ignore' });
    }
    await Promise.race([this.exitPromise, sleep(2000)]);
  }
}

let tempRoots: string[] = [];
let processes: McpProcess[] = [];

beforeAll(() => {
  // 真的启动 `sd mcp` 子进程：先确保 CLI（含 @sheetdown/mcp）已构建到 dist。
  execFileSync(
    process.execPath,
    [TSC_BIN, '-b', path.join(ROOT, 'packages', 'cli', 'tsconfig.build.json'), '--pretty', 'false'],
    { cwd: ROOT, stdio: 'pipe' },
  );
}, 120_000);

afterEach(async () => {
  for (const child of processes) await child.close();
  processes = [];
  for (const root of tempRoots) await rm(root, { recursive: true, force: true });
  tempRoots = [];
});

afterAll(async () => {
  for (const child of processes) await child.close();
  processes = [];
  for (const root of tempRoots) await rm(root, { recursive: true, force: true });
  tempRoots = [];
});

async function createWorkbook(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-mcp-int-'));
  tempRoots.push(root);
  const dir = path.join(root, 'book');
  await mkdir(path.join(dir, 'items'), { recursive: true });
  await writeFile(path.join(dir, 'index.sd'), 'version = 2\n', 'utf8');
  await writeFile(path.join(dir, 'items', 'data.tsv'), DATA_TSV, 'utf8');
  await writeFile(path.join(dir, 'items', 'formula.tsv'), 'C2\t=A2*30\n', 'utf8');
  return dir;
}

function launch(dir: string, extraArgs: readonly string[] = []): McpProcess {
  const child = new McpProcess(dir, extraArgs);
  processes.push(child);
  return child;
}

describe('sd mcp 集成（真实子进程 + stdio JSON-RPC）', () => {
  it('启动校验：目录不是合法 workbook 就失败并说清原因', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'sheetdown-mcp-bad-'));
    tempRoots.push(root);
    const result = spawnSync(process.execPath, [CLI_BIN, 'mcp', root], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('不是可用的 workbook');
    expect(result.stderr).toContain('index.sd');
  }, 30_000);

  it('initialize → tools/list → read_range → set_cells → review_changes → save，直读磁盘确认字节', async () => {
    const dir = await createWorkbook();
    const proc = launch(dir, ['--allow-write']);

    const init = await proc.initialize('2025-11-25');
    expect(init.protocolVersion).toBe('2025-11-25');
    expect((init.serverInfo as Record<string, unknown>).name).toBe('sheetdown');
    expect((init.capabilities as Record<string, unknown>).tools).toBeTruthy();

    const listed = await proc.request('tools/list');
    const tools = (listed.result?.tools ?? []) as { name: string; description: string }[];
    expect(tools).toHaveLength(17);
    expect(tools.map((tool) => tool.name).sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    const readRangeTool = tools.find((tool) => tool.name === 'read_range');
    expect(readRangeTool?.description).toContain('A1');

    const read = await proc.callTool('read_range', { sheet: 'items', range: 'A1:C2' });
    expect(read.isError).toBe(false);
    expect(read.payload.range).toBe('A1:C2');
    const cells = read.payload.cells as Record<string, unknown>[][];
    expect(cells[1]?.[1]).toMatchObject({ coord: 'B2', value: '史莱姆', type: 'text' });
    expect(cells[1]?.[2]).toMatchObject({
      coord: 'C2',
      value: '30',
      formula: '=A2*30',
      valueIsCached: true,
    });

    const set = await proc.callTool('set_cells', {
      sheet: 'items',
      range: 'B2',
      values: [['史莱姆改']],
    });
    expect(set.isError).toBe(false);
    expect(set.payload).toMatchObject({ ok: true, sheet: 'items', range: 'B2' });
    // 没有自动保存：磁盘字节还是旧的
    expect(await readFile(path.join(dir, 'items', 'data.tsv'), 'utf8')).toBe(DATA_TSV);

    const review = await proc.callTool('review_changes', {});
    expect(review.isError).toBe(false);
    expect(review.payload.dirty).toBe(true);
    expect(review.payload.total).toBeGreaterThan(0);
    const reviewText = JSON.stringify(review.payload);
    expect(reviewText).toContain('"a1":"B2"');
    expect(reviewText).toContain('史莱姆改');

    const saved = await proc.callTool('save', {});
    expect(saved.isError).toBe(false);
    expect(saved.payload.ok).toBe(true);
    expect(saved.payload.written).toEqual(['items/data.tsv']);
    expect(saved.payload.dirty).toBe(false);

    // 直读磁盘确认字节（只改该改的那一行，其余字节原样）
    const expected = 'id\tname\thp\n1\t史莱姆改\t30\n2\t哥布林\t50\n';
    const bytes = await readFile(path.join(dir, 'items', 'data.tsv'));
    expect(bytes.equals(Buffer.from(expected, 'utf8'))).toBe(true);
    expect(await readFile(path.join(dir, 'items', 'formula.tsv'), 'utf8')).toBe('C2\t=A2*30\n');

    await proc.close();
  }, 30_000);

  it('只读模式（默认）：写工具不出现在 tools/list，直接调用也被拒', async () => {
    const dir = await createWorkbook();
    const proc = launch(dir);

    const init = await proc.initialize('2025-11-25');
    expect(String(init.instructions)).toContain('只读模式');

    const listed = await proc.request('tools/list');
    const tools = (listed.result?.tools ?? []) as { name: string }[];
    expect(tools.map((tool) => tool.name)).toEqual(READ_TOOLS);

    const read = await proc.callTool('read_range', { sheet: 'items', range: 'A1:B2' });
    expect(read.isError).toBe(false);

    for (const name of ['set_cells', 'save', 'review_changes']) {
      const args = name === 'set_cells' ? { sheet: 'items', range: 'B2', values: [['x']] } : {};
      const outcome = await proc.callTool(name, args);
      expect(outcome.isError).toBe(true);
      const problems = outcome.payload.problems as { code: string }[];
      expect(problems[0]?.code).toBe('mcp/read-only');
    }

    expect(await readFile(path.join(dir, 'items', 'data.tsv'), 'utf8')).toBe(DATA_TSV);
    await proc.close();
  }, 30_000);

  it('冲突：MCP 打开期间外部改了 data.tsv，save 返回冲突详情且不覆盖，磁盘保持外部内容', async () => {
    const dir = await createWorkbook();
    const proc = launch(dir, ['--allow-write']);
    await proc.initialize('2025-11-25');

    const set = await proc.callTool('set_cells', {
      sheet: 'items',
      range: 'B2',
      values: [['LOCAL']],
    });
    expect(set.isError).toBe(false);

    const external = 'id\tname\thp\n1\tEXTERNAL\t30\n2\t哥布林\t50\n';
    await writeFile(path.join(dir, 'items', 'data.tsv'), external, 'utf8');

    const saved = await proc.callTool('save', {});
    expect(saved.isError).toBe(true);
    expect(saved.payload.ok).toBe(false);
    const conflict = saved.payload.conflict as {
      file: string;
      files: string[];
      conflicts: Record<string, unknown>[];
    };
    expect(conflict).toBeTruthy();
    expect(conflict.files).toContain('items/data.tsv');
    expect(conflict.conflicts.length).toBeGreaterThan(0);
    const first = conflict.conflicts[0] as {
      kind: string;
      category: string;
      code: string;
      unit: Record<string, unknown>;
      base: unknown;
      ours: unknown;
      theirs: unknown;
    };
    expect(first).toMatchObject({
      kind: 'row',
      category: 'conflicting',
      code: 'save/conflict',
      unit: { kind: 'row', sheet: 'items', row: 1 },
    });
    expect(JSON.stringify(first.base)).toContain('史莱姆');
    expect(JSON.stringify(first.ours)).toContain('LOCAL');
    expect(JSON.stringify(first.theirs)).toContain('EXTERNAL');

    // 磁盘保持外部内容（没有被覆盖）
    expect(await readFile(path.join(dir, 'items', 'data.tsv'), 'utf8')).toBe(external);

    // 再存一次仍是冲突，仍不写盘
    const again = await proc.callTool('save', {});
    expect(again.isError).toBe(true);
    expect(again.payload.conflict).toBeTruthy();
    expect(await readFile(path.join(dir, 'items', 'data.tsv'), 'utf8')).toBe(external);

    await proc.close();
  }, 30_000);
});
