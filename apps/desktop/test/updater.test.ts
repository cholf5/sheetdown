import { describe, expect, it } from 'vitest';
import {
  createUpdateController,
  isNewerVersion,
  pickLatestRelease,
  type ReleaseCandidate,
  type UpdateBackend,
  type UpdateController,
  unsupportedState,
  updaterGate,
} from '../src/main/updater.js';
import type { UpdateProgress, UpdateState } from '../src/shared/updater.js';

interface FakeBackend {
  readonly backend: UpdateBackend;
  readonly calls: { check: number; download: number; install: number };
  emitProgress(progress: UpdateProgress): void;
  emitDownloaded(version: string): void;
}

function fakeBackend(overrides: Partial<UpdateBackend> = {}): FakeBackend {
  let progressListener: ((progress: UpdateProgress) => void) | null = null;
  let downloadedListener: ((version: string) => void) | null = null;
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
    emitDownloaded: (version) => downloadedListener?.(version),
  };
}

function makeController(
  backend: UpdateBackend,
  options: {
    mode?: 'auto' | 'manual';
    initialState?: UpdateState;
    openExternal?: (url: string) => Promise<void>;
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

describe('createUpdateController / 自动路', () => {
  it('检查 → 有新版 → 下载 → 进度 → 就绪 → 安装', async () => {
    const fake = fakeBackend({
      check: async () => ({
        version: '0.1.0-alpha.2',
        releaseUrl: 'https://github.com/cholf5/sheetdown/releases/tag/v0.1.0-alpha.2',
      }),
    });
    const { controller, states } = makeController(fake.backend);

    expect(controller.state()).toEqual({ kind: 'idle', mode: 'auto' });
    await controller.check();
    expect(controller.state()).toEqual({
      kind: 'available',
      mode: 'auto',
      version: '0.1.0-alpha.2',
      releaseUrl: 'https://github.com/cholf5/sheetdown/releases/tag/v0.1.0-alpha.2',
    });
    expect(states.map((state) => state.kind)).toEqual(['checking', 'available']);

    const downloading = controller.download();
    expect(controller.state()).toEqual({
      kind: 'downloading',
      mode: 'auto',
      version: '0.1.0-alpha.2',
      progress: { percent: 0, transferred: 0, total: 0, bytesPerSecond: 0 },
    });

    fake.emitProgress(PROGRESS);
    expect(controller.state()).toEqual({
      kind: 'downloading',
      mode: 'auto',
      version: '0.1.0-alpha.2',
      progress: PROGRESS,
    });

    fake.emitDownloaded('0.1.0-alpha.2');
    await downloading;
    expect(controller.state()).toEqual({
      kind: 'ready',
      mode: 'auto',
      version: '0.1.0-alpha.2',
    });

    controller.install();
    expect(fake.calls.install).toBe(1);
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
        return { version: '0.1.0-alpha.2', releaseUrl: null };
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
      check: async () => ({ version: '0.1.0-alpha.2', releaseUrl: null }),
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

  it('没有就绪时点安装什么都不做', () => {
    const fake = fakeBackend();
    const { controller } = makeController(fake.backend);
    controller.install();
    expect(fake.calls.install).toBe(0);
  });
});

describe('createUpdateController / macOS 手动路', () => {
  it('有新版 → 打开下载页；不下载、不安装', async () => {
    const fake = fakeBackend({
      check: async () => ({
        version: '0.1.0-alpha.2',
        releaseUrl: 'https://github.com/cholf5/sheetdown/releases/tag/v0.1.0-alpha.2',
      }),
    });
    const { controller, opened } = makeController(fake.backend, { mode: 'manual' });

    await controller.check();
    expect(controller.state()).toMatchObject({
      kind: 'available',
      mode: 'manual',
      version: '0.1.0-alpha.2',
    });

    await controller.download();
    expect(fake.calls.download).toBe(0);
    expect(controller.state()).toMatchObject({ kind: 'available', mode: 'manual' });

    await controller.openReleasePage();
    expect(opened).toEqual(['https://github.com/cholf5/sheetdown/releases/tag/v0.1.0-alpha.2']);
    expect(controller.state()).toMatchObject({ kind: 'available', mode: 'manual' });
  });

  it('打开下载页失败会报出来（不是静默吞掉）', async () => {
    const fake = fakeBackend({
      check: async () => ({ version: '0.1.0-alpha.2', releaseUrl: 'https://example.com' }),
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
    expect(controller.install()).toBe(initial);
    expect(await controller.openReleasePage()).toBe(initial);
    expect(fake.calls).toEqual({ check: 0, download: 0, install: 0 });
  });
});
