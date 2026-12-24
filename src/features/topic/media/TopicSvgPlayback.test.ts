import { afterEach, expect, it, vi } from 'vitest';
import { TopicSvgPlayback, topicSvgDistance } from './TopicSvgPlayback';

afterEach(() => {
  vi.useRealTimers();
});

it('excludes offscreen slides and clipped columns when choosing the closest animation', () => {
  const screen = { width: 360, height: 640 };
  const row = { top: 270, bottom: 370, height: 100 };
  const clip = { left: 30, right: 320 };
  expect(topicSvgDistance({ ...row, left: 360, right: 600 }, screen)).toBe(Infinity);
  expect(topicSvgDistance({ ...row, left: -40, right: 0 }, screen)).toBe(Infinity);
  expect(topicSvgDistance({ ...row, left: 321, right: 340 }, screen, clip)).toBe(Infinity);
  expect(topicSvgDistance({ ...row, left: 319, right: 340 }, screen, clip)).toBe(0);
});

it('lets only the closest visible SVG play, and never measures on a drag or fling', () => {
  vi.useFakeTimers();
  let quietAt = Date.now();
  const playback = new TopicSvgPlayback(() => quietAt - Date.now());
  const active = new Set<string>();
  const changes: string[] = [];
  const add = (name: string, distance: () => number) =>
    playback.register({
      distance,
      select: (on) => {
        changes.push((on ? '+' : '-') + name);
        if (on) active.add(name);
        else active.delete(name);
        expect(active.size).toBeLessThanOrEqual(1);
      }
    });
  const distance = vi.fn(() => 40);
  add('top', distance);
  add('center', () => 10);
  add('outside', () => Infinity);
  vi.runAllTimers();
  expect(changes).toEqual(['+center']);
  distance.mockClear();
  playback.motion('begin');
  vi.advanceTimersByTime(1000);
  expect(changes).toEqual(['+center', '-center']);
  playback.motion('end');
  for (let i = 0; i < 50; i++) {
    quietAt = Date.now() + 300;
    playback.motion('scroll');
    vi.advanceTimersByTime(16);
  }
  expect(distance).not.toHaveBeenCalled();
  expect(active.size).toBe(0);
  distance.mockReturnValue(5);
  vi.advanceTimersByTime(300);
  expect([...active]).toEqual(['top']);
  expect(distance).toHaveBeenCalledTimes(1);
  distance.mockReturnValue(Infinity);
  playback.schedule();
  vi.runAllTimers();
  expect(changes.slice(-2)).toEqual(['-top', '+center']);
});

it('keeps a drag active while the first SVG is decoding', () => {
  vi.useFakeTimers();
  const playback = new TopicSvgPlayback(() => 0);
  playback.motion('begin');
  const candidate = { distance: vi.fn(() => 0), select: vi.fn() };
  playback.register(candidate);
  vi.runAllTimers();
  expect(candidate.distance).not.toHaveBeenCalled();
  playback.motion('end');
  vi.runAllTimers();
  expect(candidate.select.mock.calls).toEqual([[true]]);
});

it('keeps a drag active while the last SVG leaves the viewport and returns', () => {
  vi.useFakeTimers();
  const playback = new TopicSvgPlayback(() => 0);
  const candidate = { distance: () => 0, select: vi.fn() };
  const remove = playback.register(candidate);
  vi.runAllTimers();
  playback.motion('begin');
  remove();
  playback.register(candidate);
  vi.runAllTimers();
  expect(candidate.select.mock.calls).toEqual([[true], [false]]);
  playback.motion('end');
  vi.runAllTimers();
  expect(candidate.select.mock.calls).toEqual([[true], [false], [true]]);
});

it.each(['vertical', 'horizontal'])('keeps the %s drag active after the other owner releases', (held) => {
  vi.useFakeTimers();
  const playback = new TopicSvgPlayback(() => 0);
  const horizontal = {};
  const candidate = { distance: vi.fn(() => 0), select: vi.fn() };
  playback.register(candidate);
  playback.motion('begin');
  playback.motion('begin', horizontal);
  playback.motion('end', held === 'vertical' ? horizontal : undefined);
  vi.runAllTimers();
  expect(candidate.distance).not.toHaveBeenCalled();
  playback.motion('end', held === 'vertical' ? undefined : horizontal);
  vi.runAllTimers();
  expect(candidate.select.mock.calls).toEqual([[true]]);
});

it('withdraws the current selection and ignores late registrations after dispose', () => {
  vi.useFakeTimers();
  const playback = new TopicSvgPlayback(() => 0);
  const candidate = { distance: () => 0, select: vi.fn() };
  playback.register(candidate);
  vi.runAllTimers();
  playback.dispose();
  playback.register(candidate);
  vi.runAllTimers();
  expect(candidate.select.mock.calls).toEqual([[true], [false]]);
});

it('cancels pending playback when a recycled row or the entire topic leaves', () => {
  vi.useFakeTimers();
  const playback = new TopicSvgPlayback(() => 0);
  const retired = { distance: vi.fn(() => 0), select: vi.fn() };
  const current = { distance: vi.fn(() => 100), select: vi.fn() };
  const remove = playback.register(retired);
  playback.register(current);
  remove();
  vi.runAllTimers();
  expect(retired.distance).not.toHaveBeenCalled();
  expect(retired.select).not.toHaveBeenCalled();
  expect(current.select).toHaveBeenCalledWith(true);
  playback.motion('scroll');
  playback.dispose();
  vi.runAllTimers();
  expect(current.select.mock.calls).toEqual([[true], [false]]);
  expect(vi.getTimerCount()).toBe(0);
});
