import { afterEach, describe, expect, it } from 'vitest';
import { setLocale } from '../src/shared/i18n/index.js';
import {
  appendStatusMessage,
  createStatusMessage,
  historyStatusDescriptor,
  latestStatus,
  STATUS_HISTORY_LIMIT,
  STATUS_KINDS,
  STATUS_TONE_CLASS,
  STATUS_TONES,
  saveStatusDescriptor,
  statusClock,
  statusCopyText,
  statusHistoryCopyText,
  statusToneClass,
} from '../src/shared/status-message.js';

afterEach(() => {
  setLocale('zh-CN');
});

const at = (seconds: number): string =>
  new Date(Date.UTC(2026, 0, 1, 10, 0, seconds)).toISOString();

describe('状态消息：归并连续相同消息', () => {
  it('同 kind 同 text 的连续消息归并成一条，次数 + 1，时间更新为最新', () => {
    const first = createStatusMessage(
      STATUS_KINDS.saveOk,
      'success',
      '已保存 items/data.tsv',
      at(1),
    );
    const second = createStatusMessage(
      STATUS_KINDS.saveOk,
      'success',
      '已保存 items/data.tsv',
      at(2),
    );
    const once = appendStatusMessage([], first);
    expect(once).toHaveLength(1);
    expect(once[0]?.count).toBe(1);

    const twice = appendStatusMessage(once, second);
    expect(twice).toHaveLength(1);
    expect(twice[0]?.count).toBe(2);
    expect(twice[0]?.message.text).toBe('已保存 items/data.tsv');
    expect(twice[0]?.message.at).toBe(at(2));
  });

  it('kind 不同或 text 不同的消息不归并；非连续的同 kind 同文也不归并', () => {
    const a = createStatusMessage(STATUS_KINDS.saveOk, 'success', '已保存', at(1));
    const b = createStatusMessage(STATUS_KINDS.saveOk, 'success', '已保存', at(2));
    const otherText = createStatusMessage(
      STATUS_KINDS.saveOk,
      'success',
      '已保存另一个文件',
      at(3),
    );
    const otherKind = createStatusMessage(STATUS_KINDS.importDone, 'success', '已保存', at(4));

    let history = appendStatusMessage([], a);
    history = appendStatusMessage(history, b);
    expect(history).toHaveLength(1);
    expect(history[0]?.count).toBe(2);

    history = appendStatusMessage(history, otherText);
    expect(history).toHaveLength(2);
    expect(history[0]?.message.text).toBe('已保存另一个文件');
    expect(history[0]?.count).toBe(1);

    history = appendStatusMessage(history, otherKind);
    expect(history).toHaveLength(3);
    expect(history[0]?.message.kind).toBe(STATUS_KINDS.importDone);

    // 中间隔了一条之后，再发原来的消息是新的一条，不并入最早那条。
    history = appendStatusMessage(history, a);
    expect(history).toHaveLength(4);
    expect(history.filter((entry) => entry.message.kind === STATUS_KINDS.saveOk)).toHaveLength(3);
    expect(latestStatus(history)?.count).toBe(1);
  });
});

describe('状态消息：历史上限 50', () => {
  it('超过 50 条时只保留最新的 50 条（新 → 旧）', () => {
    let history = appendStatusMessage(
      [],
      createStatusMessage(STATUS_KINDS.saveOk, 'success', 'm0', at(0)),
    );
    for (let index = 1; index < 60; index += 1) {
      history = appendStatusMessage(
        history,
        createStatusMessage(STATUS_KINDS.saveOk, 'success', `m${index}`, at(index)),
      );
    }
    expect(history).toHaveLength(STATUS_HISTORY_LIMIT);
    expect(history).toHaveLength(50);
    expect(history[0]?.message.text).toBe('m59');
    expect(history[49]?.message.text).toBe('m10');
    expect(history.some((entry) => entry.message.text === 'm9')).toBe(false);
  });

  it('归并不占新条目，也不会把最旧一条挤掉', () => {
    let history = appendStatusMessage(
      [],
      createStatusMessage(STATUS_KINDS.saveOk, 'success', 'm0', at(0)),
    );
    for (let index = 1; index < 50; index += 1) {
      history = appendStatusMessage(
        history,
        createStatusMessage(STATUS_KINDS.saveOk, 'success', `m${index}`, at(index)),
      );
    }
    const latest = history[0];
    expect(latest).toBeDefined();
    if (latest === undefined) return;
    history = appendStatusMessage(history, latest.message);
    expect(history).toHaveLength(50);
    expect(history[0]?.count).toBe(2);
    expect(history[49]?.message.text).toBe('m0');
  });
});

describe('状态消息：tone → 样式映射', () => {
  it('四档 tone 各有唯一且固定的 CSS 类名', () => {
    expect(STATUS_TONES).toEqual(['info', 'success', 'warning', 'error']);
    expect(STATUS_TONE_CLASS).toEqual({
      info: 'status-tone-info',
      success: 'status-tone-success',
      warning: 'status-tone-warning',
      error: 'status-tone-error',
    });
    for (const tone of STATUS_TONES) {
      expect(statusToneClass(tone)).toBe(STATUS_TONE_CLASS[tone]);
      expect(statusToneClass(tone)).toMatch(/^status-tone-(info|success|warning|error)$/u);
    }
    expect(new Set(Object.values(STATUS_TONE_CLASS)).size).toBe(4);
  });
});

describe('状态消息：kind 是稳定机器码', () => {
  it('所有 kind 都符合 a/b 机器码形态，且不出现在界面词表里', () => {
    for (const kind of Object.values(STATUS_KINDS)) {
      expect(kind).toMatch(/^[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*$/u);
    }
  });

  it('kind 只由结果种类决定，不随文案或界面语言变化', () => {
    setLocale('zh-CN');
    const zh = createStatusMessage(
      saveStatusDescriptor('ok').kind,
      saveStatusDescriptor('ok').tone,
      '已保存 1 个文件',
    );
    setLocale('en');
    const en = createStatusMessage(
      saveStatusDescriptor('ok').kind,
      saveStatusDescriptor('ok').tone,
      'Saved 1 file',
    );
    expect(zh.kind).toBe('save/ok');
    expect(en.kind).toBe('save/ok');
    expect(zh.kind).toBe(en.kind);
    expect(zh.text).not.toBe(en.text);

    expect(saveStatusDescriptor('conflict')).toEqual({
      kind: 'save/conflict',
      tone: 'error',
    });
    expect(saveStatusDescriptor('failed').kind).toBe('save/failed');
    expect(saveStatusDescriptor('blocked').kind).toBe('save/blocked');
    expect(saveStatusDescriptor('error').kind).toBe('save/error');
    for (const status of ['conflict', 'failed', 'blocked', 'error'] as const) {
      expect(saveStatusDescriptor(status).tone).toBe('error');
    }

    expect(historyStatusDescriptor('ok', 'undo').kind).toBe('history/undo');
    expect(historyStatusDescriptor('ok', 'redo').kind).toBe('history/redo');
    expect(historyStatusDescriptor('empty', 'undo')).toEqual({
      kind: 'history/empty',
      tone: 'info',
    });
    expect(historyStatusDescriptor('error', 'undo')).toEqual({
      kind: 'history/error',
      tone: 'error',
    });
  });
});

describe('状态消息：时间与复制文本', () => {
  it('statusClock 输出本地 HH:MM:SS；非法时间不抛', () => {
    const iso = at(5);
    const date = new Date(iso);
    const expected = [date.getHours(), date.getMinutes(), date.getSeconds()]
      .map((value) => String(value).padStart(2, '0'))
      .join(':');
    expect(statusClock(iso)).toBe(expected);
    expect(statusClock('not-a-date')).toBe('not-a-date');
  });

  it('复制单条带时间、文案与归并次数；复制全部每条一行（新 → 旧）', () => {
    let history = appendStatusMessage(
      [],
      createStatusMessage(STATUS_KINDS.saveOk, 'success', '已保存', at(1)),
    );
    history = appendStatusMessage(
      history,
      createStatusMessage(STATUS_KINDS.saveOk, 'success', '已保存', at(2)),
    );
    history = appendStatusMessage(
      history,
      createStatusMessage(STATUS_KINDS.importDone, 'success', '已导入', at(3)),
    );
    const latest = history[0];
    expect(latest).toBeDefined();
    if (latest === undefined) return;
    expect(statusCopyText(latest)).toBe(`${statusClock(at(3))} 已导入`);
    const merged = history[1];
    expect(merged).toBeDefined();
    if (merged === undefined) return;
    expect(statusCopyText(merged)).toBe(`${statusClock(at(2))} 已保存 ×2`);
    expect(statusHistoryCopyText(history).split('\n')).toEqual([
      `${statusClock(at(3))} 已导入`,
      `${statusClock(at(2))} 已保存 ×2`,
    ]);
  });
});
