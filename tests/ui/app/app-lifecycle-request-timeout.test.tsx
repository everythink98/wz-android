import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, renderHook } from '@testing-library/react-native';
import { actAndWait } from '../../helpers/actAndWait';
import { AppState, type AppStateStatus, type NativeEventSubscription } from 'react-native';
import { useLayoutEffect } from 'react';
import { useAppLifecycleRuntime } from '@/app/useAppLifecycleRuntime';
import { fetchWithTimeout, RequestTimeoutError } from '@/platform/network/request';
import { userPresent } from '@/platform/activity/userPresence';

jest.mock('@/app/useAppDeepLinkNavigation', () => ({
  useAppDeepLinkNavigation: () => jest.fn()
}));

describe('App lifecycle request timeout', () => {
  let onAppStateChange: ((state: AppStateStatus) => void) | undefined;
  let originalState: typeof AppState.currentState;

  async function transitionTo(state: AppStateStatus) {
    AppState.currentState = state;
    await act(async () => onAppStateChange?.(state));
  }

  beforeEach(() => {
    originalState = AppState.currentState;
    AppState.currentState = 'active';
    onAppStateChange = undefined;
    jest.useFakeTimers();
    jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, listener) => {
      onAppStateChange = listener;
      return { remove: jest.fn() } as NativeEventSubscription;
    });
  });

  afterEach(() => {
    AppState.currentState = originalState;
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('adopts a foreground transition that happens before the lifecycle listener mounts', async () => {
    AppState.currentState = 'background';
    const runtime = await renderHook(() => {
      const lifecycle = useAppLifecycleRuntime();
      useLayoutEffect(() => {
        AppState.currentState = 'active';
      }, []);
      return lifecycle;
    });
    try {
      expect(runtime.result.current.appActive).toBe(true);
    } finally {
      await runtime.unmount();
    }
  });

  it('renews presence on foreground startup and resume without letting rerenders renew it', async () => {
    const runtime = await renderHook(useAppLifecycleRuntime);
    try {
      expect(userPresent()).toBe(true);
      await act(async () => jest.advanceTimersByTime(60_000));
      await runtime.rerender({});
      expect(userPresent()).toBe(false);
      for (const state of ['background', 'unknown', 'active'] as const) {
        await transitionTo(state);
        expect(userPresent()).toBe(state === 'active');
      }
    } finally {
      await runtime.unmount();
    }
  });

  it('counts background wall time toward the existing request deadline', async () => {
    const caller = new AbortController();
    let requestSignal: AbortSignal | undefined;
    let outcome: 'pending' | 'timeout' | 'other' = 'pending';
    const request = fetchWithTimeout(
      'https://example.com/stalled',
      {},
      {
        fetcher: jest.fn(
          (_input: string, init?: RequestInit) =>
            new Promise<Response>((_resolve, reject) => {
              requestSignal = init?.signal ?? undefined;
              init?.signal?.addEventListener('abort', () => {
                reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
              });
            })
        ),
        signal: caller.signal,
        timeoutMs: 1_000
      }
    );
    void request.then(
      () => {
        outcome = 'other';
      },
      (error: unknown) => {
        outcome = error instanceof RequestTimeoutError ? 'timeout' : 'other';
      }
    );
    const runtime = await renderHook(() => useAppLifecycleRuntime());

    try {
      await actAndWait(() => Promise.resolve());
      expect(requestSignal?.aborted).toBe(false);

      await transitionTo('background');
      expect(runtime.result.current.appActive).toBe(false);
      expect(requestSignal?.aborted).toBe(false);

      await act(async () => {
        jest.advanceTimersByTime(1_000);
        await Promise.resolve();
      });
      await transitionTo('active');
      expect(runtime.result.current.appActive).toBe(true);

      expect(outcome).toBe('timeout');
      expect(requestSignal?.aborted).toBe(true);
    } finally {
      caller.abort();
      await runtime.unmount();
      await Promise.resolve();
    }
  });

  it('keeps the original request when it completes within the wall-clock deadline', async () => {
    let requestSignal: AbortSignal | undefined;
    let resolveRequest: ((response: Response) => void) | undefined;
    const fetcher = jest.fn(
      (_input: string, init?: RequestInit) =>
        new Promise<Response>((resolve) => {
          requestSignal = init?.signal ?? undefined;
          resolveRequest = resolve;
        })
    );
    const runtime = await renderHook(() => useAppLifecycleRuntime());
    const request = fetchWithTimeout('https://example.com/completes-in-background', {}, { fetcher, timeoutMs: 1_000 });

    try {
      await actAndWait(() => Promise.resolve());
      await transitionTo('background');
      expect(runtime.result.current.appActive).toBe(false);
      await act(async () => {
        jest.advanceTimersByTime(500);
        await Promise.resolve();
      });

      expect(requestSignal?.aborted).toBe(false);
      await act(async () => resolveRequest?.(new Response('ok')));
      await expect(request).resolves.toMatchObject({ ok: true });
      await transitionTo('active');
      expect(runtime.result.current.appActive).toBe(true);
      await act(async () => {
        jest.advanceTimersByTime(1_000);
        await Promise.resolve();
      });

      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(requestSignal?.aborted).toBe(false);
    } finally {
      await runtime.unmount();
    }
  });
});
