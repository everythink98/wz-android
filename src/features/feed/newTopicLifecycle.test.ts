import { afterEach, expect, it, vi } from 'vitest';
import { focusManager } from '@tanstack/react-query';
import { holdNewTopicSubscription } from '@/platform/android/newTopicBackground';
import { followNewTopicFocus } from './newTopicLifecycle';

vi.mock('@/platform/android/newTopicBackground', () => ({ holdNewTopicSubscription: vi.fn() }));

afterEach(() => {
  focusManager.setFocused(undefined);
  vi.restoreAllMocks();
});

it('does not start in the background and ignores a system stop from a previous background visit', () => {
  const hold = vi.mocked(holdNewTopicSubscription);
  const release = vi.fn();
  hold.mockReturnValue(release);
  focusManager.setFocused(false);
  const start = vi.fn<Parameters<typeof followNewTopicFocus>[0]>();
  const dispose = followNewTopicFocus(start);
  try {
    expect(start).not.toHaveBeenCalled();
    focusManager.setFocused(true);
    const first = start.mock.calls[0]![0];
    focusManager.setFocused(false);
    expect(first.signal.aborted).toBe(false);
    expect(hold).toHaveBeenCalledWith(300_000, expect.any(Function));
    focusManager.setFocused(true);
    expect(first.signal.aborted).toBe(true);
    expect(release).toHaveBeenCalledTimes(1);
    const second = start.mock.calls[1]![0];
    focusManager.setFocused(false);
    hold.mock.calls[0]![1]();
    expect(second.signal.aborted).toBe(false);
    hold.mock.calls[1]![1]();
    expect(second.signal.aborted).toBe(true);
    expect(start).toHaveBeenCalledTimes(2);
    focusManager.setFocused(true);
    expect(start).toHaveBeenCalledTimes(3);
  } finally {
    dispose();
  }
  expect(start.mock.calls[2]![0].signal.aborted).toBe(true);
});
