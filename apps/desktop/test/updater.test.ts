import { describe, expect, it } from 'vitest';
import {
  createUpdateController,
  type InstallGateDecision,
  isNewerVersion,
  pickLatestRelease,
  type ReleaseCandidate,
  type UpdateBackend,
  type UpdateController,
  unsupportedState,
  updaterGate,
} from '../src/main/updater.js';
import {
  extractReleaseNotes,
  RELEASE_NOTES_SUMMARY_CHARS,
  RELEASE_NOTES_SUMMARY_LINES,
  summarizeReleaseNotes,
  type UpdateProgress,
  type UpdateState,
} from '../src/shared/updater.js';

interface FakeBackend {
  readonly backend: UpdateBackend;
  readonly calls: { check: number; download: number; install: number };
  emitProgress(progress: UpdateProgress): void;
  emitDownloaded(version: string, releaseNotes?: string | null): void;
}

function fakeBackend(overrides: Partial<UpdateBackend> = {}): FakeBackend {
  let progressListener: ((progress: UpdateProgress) => void) | null = null;
  let downloadedListener: ((version: string, releaseNotes: string | null) => void) | null = null;
  const calls = { check: 0, download: 0, install: 0 };
  const backend: UpdateBackend = {
    check: async () => {
      calls.check += 1;
      return null;
    },
    download: async () => {
      calls.download += 1;
    },
    install: () => {
      calls.install += 1;
    },
    onProgress: (listener) => {
      progressListener = listener;
      return () => {
        progressListener = null;
      };
    },
    onDownloaded: (listener) => {
      downloadedListener = listener;
      return () => {
        downloadedListener = null;
      };
    },
    ...overrides,
  };
  return {
    backend,
    calls,
    emitProgress: (progress) => progressListener?.(progress),
    emitDownloaded: (version, releaseNotes = null) => downloadedListener?.(version, releaseNotes),
  };
}

function makeController(
  backend: UpdateBackend,
  options: {
    mode?: 'auto' | 'manual';
    initialState?: UpdateState;
    openExternal?: (url: string) => Promise<void>;
    beforeInstall?: () => Promise<InstallGateDecision> | InstallGateDecision;
  } = {},
): {
  controller: UpdateController;
  states: UpdateState[];
  opened: string[];
} {
  const states: UpdateState[] = [];
  const opened: string[] = [];
  const controller = createUpdateController({
    mode: options.mode ?? 'auto',
    backend,
    onState: (state) => states.push(state),
    ...(options.initialState === undefined ? {} : { initialState: options.initialState }),
    ...(options.beforeInstall === undefined ? {} : { beforeInstall: options.beforeInstall }),
    openExternal:
      options.openExternal ??
      (async (url) => {
        opened.push(url);
      }),
    now: () => '2026-12-15T00:00:00.000Z',
  });
  return { controller, states, opened };
}

const PROGRESS: UpdateProgress = {
  percent: 42,
  transferred: 420,
  total: 1000,
  bytesPerSecond: 10,
};

describe('updaterGate', () => {
  it('Windows 打包版走自动更新', () => {
    expect(updaterGate({ platform: 'win32', isPackaged: true, appImagePath: undefined })).toEqual({
      kind: 'supported',
      mode: 'auto',
    });
  });

  it('macOS 打包版只走手动下载页', () => {
    expect(updaterGate({ platform: 'darwin', isPackaged: true, appImagePath: undefined })).toEqual({
      kind: 'supported',
      mode: 'manual',
    });
  });

  it('Linux 只有从 AppImage 启动才走自动更新', () => {
    expect(
      updaterGate({ platform: 'linux', isPackaged: true, appImagePath: '/tmp/x.AppImage' }),
    ).toEqual({ kind: 'supported', mode: 'auto' });
    expect(updaterGate({ platform: 'linux', isPackaged: true, appImagePath: undefined })).toEqual({
      kind: 'unsupported',
      reason: 'linux-not-appimage',
    });
    expect(updaterGate({ platform: 'linux', isPackaged: true, appImagePath: '' })).toEqual({
      kind: 'unsupported',
      reason: 'linux-not-appimage',
    });
  });

  it('开发态 / 未打包一律没有更新入口', () => {
    for (const platform of ['win32', 'darwin', 'linux'] as const) {
      expect(updaterGate({ platform, isPackaged: false, appImagePath: '/tmp/x.AppImage' })).toEqual(
        { kind: 'unsupported', reason: 'not-packaged' },
      );
    }
  });

  it('不认识的平台不猜', () => {
    expect(updaterGate({ platform: 'freebsd', isPackaged: true, appImagePath: undefined })).toEqual(
      { kind: 'unsupported', reason: 'unsupported-platform' },
    );
  });
});

describe('isNewerVersion', () => {
  it('按 semver 比，包括预发布', () => {
    expect(isNewerVersion('0.1.0-alpha.2', '0.1.0-alpha.1')).toBe(true);
    expect(isNewerVersion('0.1.0', '0.1.0-alpha.1')).toBe(true);
    expect(isNewerVersion('0.1.0-alpha.1', '0.1.0-alpha.1')).toBe(false);
    expect(isNewerVersion('0.1.0-alpha.1', '0.1.0')).toBe(false);
    expect(isNewerVersion('0.0.9', '0.1.0')).toBe(false);
  });

  it('解析不了就当作没有更新（不猜）', () => {
    expect(isNewerVersion('not-a-version', '0.1.0')).toBe(false);
    expect(isNewerVersion('0.2.0', 'nope')).toBe(false);
  });
});

describe('pickLatestRelease', () => {
  const candidate = (version: string, extra: Partial<ReleaseCandidate> = {}): ReleaseCandidate => ({
    version,
    releaseUrl: null,
    releaseNotes: null,
    prerelease: false,
    draft: false,
    ...extra,
  });

  it('稳定版只认正式 Release（不往 alpha 通道跳）', () => {
    const best = pickLatestRelease(
      [candidate('0.2.0-alpha.1', { prerelease: true }), candidate('0.1.1'), candidate('0.1.0')],
      '0.1.0',
    );
    expect(best?.version).toBe('0.1.1');
  });

  it('预发布版本能看到预发布 Release，并挑最高的', () => {
    const best = pickLatestRelease(
      [
        candidate('0.1.0-alpha.3', { prerelease: true }),
        candidate('0.1.0-alpha.2', { prerelease: true }),
        candidate('0.1.0-alpha.1', { prerelease: true }),
      ],
      '0.1.0-alpha.1',
    );
    expect(best?.version).toBe('0.1.0-alpha.3');
  });

  it('跳过草稿与解析不了的 tag', () => {
    const best = pickLatestRelease(
      [candidate('9.9.9', { draft: true }), candidate('not-semver'), candidate('0.1.1')],
      '0.1.0',
    );
    expect(best?.version).toBe('0.1.1');
  });

  it('没有可用版本时返回 null', () => {
    expect(pickLatestRelease([], '0.1.0')).toBeNull();
    expect(
      pickLatestRelease([candidate('0.2.0-alpha.1', { prerelease: true })], '0.1.0'),
    ).toBeNull();
  });
});

describe('更新说明（release notes）：提取与摘要', () => {
  it('字符串原样保留（统一换行、去掉首尾空白）', () => {
    expect(extractReleaseNotes('  第一行\r\n第二行  ')).toBe('第一行\n第二行');
    expect(extractReleaseNotes('- 修复 A\n- 新增 B')).toBe('- 修复 A\n- 新增 B');
  });

  it('数组形状（fullChangelog）逐条取出 note 并用空行连接', () => {
    expect(
      extractReleaseNotes([
        { version: '0.2.0', note: '新功能' },
        { version: '0.1.5', note: '修 bug' },
        { version: '0.1.4', note: null },
        { version: '0.1.3', note: '   ' },
      ]),
    ).toBe('新功能\n\n修 bug');
  });

  it('拿不到 notes 一律返回 null，不编造', () => {
    for (const raw of [
      null,
      undefined,
      '',
      '   \n\t  ',
      'No content.',
      [],
      [{ version: '0.2.0', note: null }],
      [{ version: '0.2.0', note: '' }],
      [{ version: '0.2.0', note: 'No content.' }],
      42,
      { note: '对象不是合法形状' },
    ]) {
      expect(extractReleaseNotes(raw)).toBeNull();
    }
  });

  it('摘要只取前 3 行，并标记 truncation', () => {
    const notes = '第一行\n第二行\n第三行\n第四行\n第五行';
    const summary = summarizeReleaseNotes(notes);
    expect(summary.summary).toBe('第一行\n第二行\n第三行');
    expect(summary.summary).not.toContain('第四行');
    expect(summary.truncated).toBe(true);
    expect(RELEASE_NOTES_SUMMARY_LINES).toBe(3);
  });

  it('不超过 3 行且不超过 2000 字符时不算截断', () => {
    expect(summarizeReleaseNotes('只有一行')).toEqual({ summary: '只有一行', truncated: false });
    const exact = 'a'.repeat(RELEASE_NOTES_SUMMARY_CHARS);
    expect(summarizeReleaseNotes(exact)).toEqual({ summary: exact, truncated: false });
    expect(summarizeReleaseNotes('第一行\n第二行')).toEqual({
      summary: '第一行\n第二行',
      truncated: false,
    });
  });

  it('超过 2000 字符会被截断到 2000 字符以内并标记 truncation', () => {
    const long = 'x'.repeat(RELEASE_NOTES_SUMMARY_CHARS + 500);
    const summary = summarizeReleaseNotes(long);
    expect(summary.summary.length).toBe(RELEASE_NOTES_SUMMARY_CHARS);
    expect(summary.summary).toBe('x'.repeat(RELEASE_NOTES_SUMMARY_CHARS));
    expect(summary.truncated).toBe(true);
  });

  it('2000 字符截断不拆 UTF-16 代理对', () => {
    const long = `${'x'.repeat(RELEASE_NOTES_SUMMARY_CHARS - 1)}😀😀`;
    const summary = summarizeReleaseNotes(long);
    expect(summary.summary.length).toBeLessThanOrEqual(RELEASE_NOTES_SUMMARY_CHARS);
    expect(summary.summary.endsWith('😀')).toBe(false);
    expect(summary.truncated).toBe(true);
  });

  it('空 notes 的摘要为空（UI 显示"没有提供说明"）', () => {
    expect(summarizeReleaseNotes('')).toEqual({ summary: '', truncated: false });
    expect(summarizeReleaseNotes('   ')).toEqual({ summary: '', truncated: false });
    expect(summarizeReleaseNotes('No content.')).toEqual({ summary: '', truncated: false });
  });
});

describe('createUpdateController / 自动路', () => {
  it('检查 → 有新版 → 下载 → 进度 → 就绪 → 安装', async () => {
    const fake = fakeBackend({
      check: async () => ({
        version: '0.1.0-alpha.2',
        releaseUrl: 'https://github.com/sheetdown/sheetdown/releases/tag/v0.1.0-alpha.2',
        releaseNotes: '本次更新说明',
      }),
    });
    const { controller, states } = makeController(fake.backend);

    expect(controller.state()).toEqual({ kind: 'idle', mode: 'auto' });
    await controller.check();
    expect(controller.state()).toEqual({
      kind: 'available',
      mode: 'auto',
      version: '0.1.0-alpha.2',
      releaseUrl: 'https://github.com/sheetdown/sheetdown/releases/tag/v0.1.0-alpha.2',
      releaseNotes: '本次更新说明',
    });
    expect(states.map((state) => state.kind)).toEqual(['checking', 'available']);

    const downloading = controller.download();
    expect(controller.state()).toEqual({
      kind: 'downloading',
      mode: 'auto',
      version: '0.1.0-alpha.2',
      releaseNotes: '本次更新说明',
      progress: { percent: 0, transferred: 0, total: 0, bytesPerSecond: 0 },
    });

    fake.emitProgress(PROGRESS);
    expect(controller.state()).toEqual({
      kind: 'downloading',
      mode: 'auto',
      version: '0.1.0-alpha.2',
      releaseNotes: '本次更新说明',
      progress: PROGRESS,
    });

    fake.emitDownloaded('0.1.0-alpha.2', '本次更新说明');
    await downloading;
    expect(controller.state()).toEqual({
      kind: 'ready',
      mode: 'auto',
      version: '0.1.0-alpha.2',
      releaseNotes: '本次更新说明',
    });
    expect(fake.calls.install, '下载完成只到 ready，绝不自动安装').toBe(0);

    await controller.install();
    expect(fake.calls.install).toBe(1);
  });

  it('没有 notes 时 releaseNotes 为 null（不编）', async () => {
    const fake = fakeBackend({
      check: async () => ({
        version: '0.1.0-alpha.2',
        releaseUrl: null,
        releaseNotes: null,
      }),
    });
    const { controller } = makeController(fake.backend);
    await controller.check();
    expect(controller.state()).toMatchObject({
      kind: 'available',
      releaseNotes: null,
    });
    const downloading = controller.download();
    fake.emitDownloaded('0.1.0-alpha.2', null);
    await downloading;
    expect(controller.state()).toEqual({
      kind: 'ready',
      mode: 'auto',
      version: '0.1.0-alpha.2',
      releaseNotes: null,
    });
  });

  it('update-downloaded 事件没带 notes 时保留检查阶段拿到的说明', async () => {
    const fake = fakeBackend({
      check: async () => ({
        version: '0.1.0-alpha.2',
        releaseUrl: null,
        releaseNotes: '检查时拿到的说明',
      }),
    });
    const { controller } = makeController(fake.backend);
    await controller.check();
    const downloading = controller.download();
    fake.emitDownloaded('0.1.0-alpha.2', null);
    await downloading;
    expect(controller.state()).toEqual({
      kind: 'ready',
      mode: 'auto',
      version: '0.1.0-alpha.2',
      releaseNotes: '检查时拿到的说明',
    });
  });

  it('没有新版本时安静地回到 none，不报错', async () => {
    const fake = fakeBackend();
    const { controller } = makeController(fake.backend);

    await controller.check();
    expect(controller.state()).toEqual({
      kind: 'none',
      mode: 'auto',
      checkedAt: '2026-12-15T00:00:00.000Z',
    });
  });

  it('检查失败可以重试；重试成功就回到 available', async () => {
    let attempt = 0;
    const fake = fakeBackend({
      check: async () => {
        attempt += 1;
        if (attempt === 1) throw new Error('网络不通');
        return { version: '0.1.0-alpha.2', releaseUrl: null, releaseNotes: null };
      },
    });
    const { controller } = makeController(fake.backend);

    await controller.check();
    expect(controller.state()).toEqual({
      kind: 'error',
      mode: 'auto',
      phase: 'check',
      message: '网络不通',
    });

    await controller.check();
    expect(controller.state()).toMatchObject({ kind: 'available', version: '0.1.0-alpha.2' });
  });

  it('下载失败 → error（phase=download），不假装就绪', async () => {
    const fake = fakeBackend({
      check: async () => ({ version: '0.1.0-alpha.2', releaseUrl: null, releaseNotes: null }),
      download: async () => {
        throw new Error('写盘失败');
      },
    });
    const { controller } = makeController(fake.backend);
    await controller.check();
    await controller.download();

    expect(controller.state()).toEqual({
      kind: 'error',
      mode: 'auto',
      phase: 'download',
      message: '写盘失败',
    });
  });

  it('检查中重复点不会发第二个请求', async () => {
    const gate: { release?: () => void } = {};
    let checks = 0;
    const fake = fakeBackend({
      check: async () => {
        checks += 1;
        await new Promise<void>((resolve) => {
          gate.release = resolve;
        });
        return null;
      },
    });
    const { controller } = makeController(fake.backend);

    const first = controller.check();
    const second = await controller.check();
    expect(second).toEqual({ kind: 'checking', mode: 'auto' });
    gate.release?.();
    await first;
    expect(checks).toBe(1);
  });

  it('不是 downloading 时忽略进度事件', async () => {
    const fake = fakeBackend();
    const { controller } = makeController(fake.backend);
    fake.emitProgress(PROGRESS);
    expect(controller.state()).toEqual({ kind: 'idle', mode: 'auto' });
  });

  it('没有就绪时点安装什么都不做', async () => {
    const fake = fakeBackend();
    const { controller } = makeController(fake.backend);
    await controller.install();
    expect(fake.calls.install).toBe(0);
  });
});

describe('createUpdateController / 安装前脏闸', () => {
  const readyBackend = () =>
    fakeBackend({
      check: async () => ({
        version: '0.1.0-alpha.2',
        releaseUrl: null,
        releaseNotes: null,
      }),
    });

  async function readyController(
    beforeInstall: () => Promise<InstallGateDecision> | InstallGateDecision,
  ): Promise<{ controller: UpdateController; fake: FakeBackend; states: UpdateState[] }> {
    const fake = readyBackend();
    const { controller, states } = makeController(fake.backend, { beforeInstall });
    await controller.check();
    const downloading = controller.download();
    fake.emitDownloaded('0.1.0-alpha.2');
    await downloading;
    expect(controller.state().kind).toBe('ready');
    return { controller, fake, states };
  }

  it('放行才调用 backend.install（用户确认后不自动重启之外的那一步）', async () => {
    let calls = 0;
    const { controller, fake } = await readyController(() => {
      calls += 1;
      return { kind: 'proceed' };
    });
    await controller.install();
    expect(calls).toBe(1);
    expect(fake.calls.install).toBe(1);
  });

  it('取消：不调用 backend.install，状态保持 ready', async () => {
    const { controller, fake } = await readyController(() => ({ kind: 'cancel' }));
    const state = await controller.install();
    expect(fake.calls.install).toBe(0);
    expect(state).toEqual({
      kind: 'ready',
      mode: 'auto',
      version: '0.1.0-alpha.2',
      releaseNotes: null,
    });
  });

  it('保存失败：不调用 backend.install，进入 error(phase=install) 说明原因', async () => {
    const { controller, fake } = await readyController(() => ({
      kind: 'failed',
      message: '保存「A」失败，安装已中止：磁盘冲突',
    }));
    const state = await controller.install();
    expect(fake.calls.install).toBe(0);
    expect(state).toEqual({
      kind: 'error',
      mode: 'auto',
      phase: 'install',
      message: '保存「A」失败，安装已中止：磁盘冲突',
    });
  });

  it('闸门本身抛错：同样中止安装并报错', async () => {
    const { controller, fake } = await readyController(async () => {
      throw new Error('闸门炸了');
    });
    const state = await controller.install();
    expect(fake.calls.install).toBe(0);
    expect(state).toEqual({
      kind: 'error',
      mode: 'auto',
      phase: 'install',
      message: '闸门炸了',
    });
  });

  it('非 ready 状态不调用闸门', async () => {
    const fake = fakeBackend({
      check: async () => ({ version: '0.1.0-alpha.2', releaseUrl: null, releaseNotes: null }),
    });
    let gate = 0;
    const { controller } = makeController(fake.backend, {
      beforeInstall: () => {
        gate += 1;
        return { kind: 'proceed' };
      },
    });
    await controller.install();
    await controller.check();
    await controller.install();
    expect(gate).toBe(0);
    expect(fake.calls.install).toBe(0);
  });
});

describe('createUpdateController / macOS 手动路', () => {
  it('有新版 → 打开下载页；不下载、不安装；带着 notes', async () => {
    const fake = fakeBackend({
      check: async () => ({
        version: '0.1.0-alpha.2',
        releaseUrl: 'https://github.com/sheetdown/sheetdown/releases/tag/v0.1.0-alpha.2',
        releaseNotes: 'Release 正文',
      }),
    });
    const { controller, opened } = makeController(fake.backend, { mode: 'manual' });

    await controller.check();
    expect(controller.state()).toMatchObject({
      kind: 'available',
      mode: 'manual',
      version: '0.1.0-alpha.2',
      releaseNotes: 'Release 正文',
    });

    await controller.download();
    expect(fake.calls.download).toBe(0);
    expect(controller.state()).toMatchObject({ kind: 'available', mode: 'manual' });

    await controller.openReleasePage();
    expect(opened).toEqual(['https://github.com/sheetdown/sheetdown/releases/tag/v0.1.0-alpha.2']);
    expect(controller.state()).toMatchObject({ kind: 'available', mode: 'manual' });
  });

  it('打开下载页失败会报出来（不是静默吞掉）', async () => {
    const fake = fakeBackend({
      check: async () => ({
        version: '0.1.0-alpha.2',
        releaseUrl: 'https://example.com',
        releaseNotes: null,
      }),
    });
    const { controller } = makeController(fake.backend, {
      mode: 'manual',
      openExternal: async () => {
        throw new Error('浏览器没起来');
      },
    });
    await controller.check();
    await controller.openReleasePage();
    expect(controller.state()).toEqual({
      kind: 'error',
      mode: 'manual',
      phase: 'open',
      message: '浏览器没起来',
    });
  });
});

describe('createUpdateController / 不支持的路', () => {
  it('unsupported 是终态：所有命令都原样返回，不碰 backend', async () => {
    const fake = fakeBackend();
    const initial = unsupportedState('not-packaged');
    const { controller } = makeController(fake.backend, {
      mode: 'auto',
      initialState: initial,
    });

    expect(controller.state()).toBe(initial);
    expect(await controller.check()).toBe(initial);
    expect(await controller.download()).toBe(initial);
    expect(await controller.install()).toBe(initial);
    expect(await controller.openReleasePage()).toBe(initial);
    expect(fake.calls).toEqual({ check: 0, download: 0, install: 0 });
  });
});
