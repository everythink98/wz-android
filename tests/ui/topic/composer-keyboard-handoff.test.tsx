import { useRef } from 'react';
import { AppState, Text } from 'react-native';
import { type SharedValue } from 'react-native-reanimated';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { useKeyboardHandoff } from '@/ui/hooks/useKeyboardHandoff';
import { act, render } from '../render';

jest.mock('react-native-reanimated', () => require('../reanimatedMock').createReanimatedMock({ directRunners: true }));

describe('Composer keyboard handoff', () => {
  let frames: FrameRequestCallback[];
  let frame: ReturnType<typeof jest.spyOn>;
  beforeEach(() => {
    frames = [];
    frame = jest.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });
  });
  afterEach(() => {
    frame.mockRestore();
    jest.useRealTimers();
  });
  const advance = () => act(() => frames.splice(0).forEach((callback) => callback(0)));

  async function renderHandoff(isReady: boolean) {
    const native = Promise.withResolvers<void>();
    const hideKeyboard = jest.fn((_signal?: AbortSignal) => native.promise);
    let wait!: () => Promise<void>;
    function Harness({ active = true }: { active?: boolean }) {
      const ready = useRef({ value: isReady } as SharedValue<boolean>).current;
      const host = useRef({ hideKeyboard });
      wait = useKeyboardHandoff(ready, active, host);
      return <Text>正文</Text>;
    }
    const view = await render(<Harness />);
    return { view, native, wait, hideKeyboard, close: () => view.rerender(<Harness active={false} />) };
  }

  it('waits for native control completion before checking two ready UI frames', async () => {
    const { view, native, wait, hideKeyboard } = await renderHandoff(true);
    const opened = jest.fn();
    const waiting = wait().then(opened);
    try {
      await advance();
      await advance();
      expect(opened).not.toHaveBeenCalled();
      expect(hideKeyboard).toHaveBeenCalledTimes(1);
      await act(() => native.resolve());
      expect(opened).not.toHaveBeenCalled();
      await advance();
      await waiting;
      expect(opened).toHaveBeenCalledTimes(1);
    } finally {
      await view.unmount();
      await waiting.catch(() => undefined);
    }
  });

  it.each(['close', 'unmount', 'background', 'timeout'] as const)(
    'cancels native control and rejects a pending %s handoff',
    async (end) => {
      jest.useFakeTimers();
      const subscriptions = jest.mocked(AppState.addEventListener).mock.calls.length;
      const { view, native, wait, hideKeyboard, close } = await renderHandoff(false);
      const waiting = wait();
      const rejected = expect(waiting).rejects.toThrow();
      if (end === 'close') await close();
      else if (end === 'unmount') await view.unmount();
      else if (end === 'background')
        await act(() =>
          jest
            .mocked(AppState.addEventListener)
            .mock.calls.slice(subscriptions)
            .forEach(([event, callback]) => {
              if (event === 'change') callback('background');
            })
        );
      else await act(() => jest.advanceTimersByTime(2500));
      await rejected;
      expect(hideKeyboard.mock.lastCall?.[0]?.aborted).toBe(true);
      await act(() => native.resolve());
      expect(frames).toHaveLength(0);
    }
  );
});
