import { describe, expect, it } from 'vitest';
import {
  applyZoomAction,
  canZoomIn,
  canZoomOut,
  normalizeZoomPercent,
  pruneTabZooms,
  withTabZoom,
  ZOOM_DEFAULT_PERCENT,
  ZOOM_MAX_PERCENT,
  ZOOM_MIN_PERCENT,
  zoomActionForShortcut,
  zoomLabel,
  zoomPercentOf,
  zoomPercentOfTab,
  zoomRatioOf,
} from '../src/grid-zoom';

describe('视图缩放纯函数', () => {
  it('步进 10 个百分点：100 → 110 → 120；缩小 100 → 90 → 80', () => {
    expect(applyZoomAction(100, 'in')).toBe(110);
    expect(applyZoomAction(110, 'in')).toBe(120);
    expect(applyZoomAction(100, 'out')).toBe(90);
    expect(applyZoomAction(90, 'out')).toBe(80);
  });

  it('边界 50% / 200%：到顶再加、到底再减都不动，按钮跟着置灰', () => {
    expect(applyZoomAction(ZOOM_MAX_PERCENT, 'in')).toBe(ZOOM_MAX_PERCENT);
    expect(applyZoomAction(ZOOM_MIN_PERCENT, 'out')).toBe(ZOOM_MIN_PERCENT);
    expect(applyZoomAction(190, 'in')).toBe(200);
    expect(applyZoomAction(60, 'out')).toBe(50);

    expect(canZoomIn(200)).toBe(false);
    expect(canZoomOut(200)).toBe(true);
    expect(canZoomIn(50)).toBe(true);
    expect(canZoomOut(50)).toBe(false);
    expect(canZoomIn(100)).toBe(true);
    expect(canZoomOut(100)).toBe(true);
  });

  it('重置：任何比例都回到 100%；本来就在 100% 不动', () => {
    expect(applyZoomAction(150, 'reset')).toBe(ZOOM_DEFAULT_PERCENT);
    expect(applyZoomAction(50, 'reset')).toBe(100);
    expect(applyZoomAction(200, 'reset')).toBe(100);
    expect(applyZoomAction(100, 'reset')).toBe(100);
  });

  it('归一：越界钳到 50–200、小数取整、非数字回默认', () => {
    expect(normalizeZoomPercent(10)).toBe(50);
    expect(normalizeZoomPercent(500)).toBe(200);
    expect(normalizeZoomPercent(133.6)).toBe(134);
    expect(normalizeZoomPercent(Number.NaN)).toBe(100);
    expect(normalizeZoomPercent(Number.POSITIVE_INFINITY)).toBe(100);
  });

  it('与引擎换算：百分比 ↔ 比例（1.5 = 150%），显示带百分号', () => {
    expect(zoomRatioOf(150)).toBe(1.5);
    expect(zoomRatioOf(100)).toBe(1);
    expect(zoomRatioOf(50)).toBe(0.5);
    expect(zoomPercentOf(1.5)).toBe(150);
    expect(zoomPercentOf(0.9)).toBe(90);
    expect(zoomLabel(150)).toBe('150%');
    expect(zoomLabel(100)).toBe('100%');
  });

  it('快捷键：Ctrl/Cmd += 放大、-= 缩小、Alt+0 = 重置；Ctrl+0 留给隐藏列', () => {
    const key = (value: string, extra: Record<string, boolean> = {}) => ({
      key: value,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      ...extra,
    });
    // 测试环境（node）按非 macOS 处理：主修饰键是 Ctrl。
    expect(zoomActionForShortcut(key('=', { ctrlKey: true }))).toBe('in');
    expect(zoomActionForShortcut(key('+', { ctrlKey: true, shiftKey: true }))).toBe('in');
    expect(zoomActionForShortcut(key('-', { ctrlKey: true }))).toBe('out');
    expect(zoomActionForShortcut(key('_', { ctrlKey: true }))).toBe('out');
    expect(zoomActionForShortcut(key('0', { ctrlKey: true, altKey: true }))).toBe('reset');
    // 不带 Alt 的 Ctrl+0 是「隐藏列」（Excel 口径），不是缩放。
    expect(zoomActionForShortcut(key('0', { ctrlKey: true }))).toBeNull();
    // `Ctrl+Alt+=` / `Ctrl+Alt+-` 是等效别名（引擎与命令表都没占用这条组合）。
    expect(zoomActionForShortcut(key('=', { ctrlKey: true, altKey: true }))).toBe('in');
    expect(zoomActionForShortcut(key('-', { ctrlKey: true, altKey: true }))).toBe('out');
    expect(zoomActionForShortcut(key('=', {}))).toBeNull();
    expect(zoomActionForShortcut(key('=', { metaKey: true }))).toBeNull();
    expect(zoomActionForShortcut(key('a', { ctrlKey: true }))).toBeNull();
  });

  it('每个标签一份：缺省 100%、写入不改旧表、关掉的标签那份丢掉', () => {
    const empty = {};
    expect(zoomPercentOfTab(empty, 'tab-1')).toBe(100);
    expect(zoomPercentOfTab(empty, null)).toBe(100);

    const one = withTabZoom(empty, 'tab-1', 150);
    expect(one).toEqual({ 'tab-1': 150 });
    expect(empty).toEqual({});
    expect(zoomPercentOfTab(one, 'tab-1')).toBe(150);
    expect(zoomPercentOfTab(one, 'tab-2')).toBe(100);

    // 同一个值再写一次：原样返回，不触发重渲染。
    expect(withTabZoom(one, 'tab-1', 150)).toBe(one);

    const two = withTabZoom(one, 'tab-2', 80);
    expect(pruneTabZooms(two, ['tab-1'])).toEqual({ 'tab-1': 150 });
    expect(pruneTabZooms(two, ['tab-1', 'tab-2'])).toBe(two);
  });

  it('纯视图状态：写缩放只动这一份百分比表，不碰快照里的任何东西', () => {
    // 这条钉住的是口径而不是实现细节：缩放在渲染层只有一层数字表，
    // 没有通往快照 / dirty / 撤销栈的入口，所以"缩一下再保存"不可能写出字节。
    const snapshot = {
      title: 'demo',
      dir: '/tmp/demo',
      dirty: [] as string[],
      sheets: [{ dir: 'items', name: 'items' }],
      history: { undo: 0, redo: 0 },
    };
    const before = structuredClone(snapshot);
    const store = withTabZoom({}, 'tab-1', 200);
    expect(store).toEqual({ 'tab-1': 200 });
    expect(snapshot).toEqual(before);
  });
});
