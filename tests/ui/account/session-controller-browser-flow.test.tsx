import { captureDiagnosticEvents } from '../../helpers/diagnosticEvents';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, fireEvent, render, renderHook, waitFor } from '@testing-library/react-native';
import React, { createRef } from 'react';
import { createRoot } from 'test-renderer';
import { NativeModules } from 'react-native';
import type { WebView } from 'react-native-webview';
import * as SecureStore from 'expo-secure-store';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
import { useSessionController } from '@/features/account/useSessionController';
import { HiddenBrowserHost } from '@/features/account/HiddenBrowserHost';
import { getCurrentUserIdentity, getTopic } from '@/sources/sourceRead';
import { isLinuxDoCloudflareError } from '@/sources/errors';
import { useHiddenBrowserFetchController } from '@/features/account/useHiddenBrowserFetchController';
import { createAccountHostStyles } from '@/features/account/accountHostStyles';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import { resolveReaderStyleSettings, createTheme } from '@/ui/theme/tokens';
import type { ScopedSiteSessionEvent } from '@/domain/session/siteSessionState';
import {
  getReadNetworkRuntimeSnapshot,
  publishReadNetworkRuntimeRotation
} from '@/platform/network/readNetworkRuntime';
import { proveForumReadResponse, runForumSourceReadAttempt } from '@/sources/forumSourceReadAttempt';
import { withBrowserFetchIntent, type BrowserFetchPriority } from '@/platform/network/browserFetchIntent';
import type { ManagedCookieNativeModule } from '@/platform/network/managedCookies';
import { prepareRequestToSend, withRequestBeforeSend } from '@/platform/network/request';

jest.mock('react-native-webview', () => {
  const ReactModule = require('react') as typeof React;
  const Native = require('react-native') as typeof import('react-native');
  return {
    WebView: ReactModule.forwardRef(function MockWebView(props: Record<string, unknown>, ref) {
      ReactModule.useImperativeHandle(ref, () => ({
        injectJavaScript: jest.fn(),
        stopLoading: jest.fn()
      }));
      return ReactModule.createElement(Native.View, { ...props, testID: 'hidden-browser' });
    })
  };
});

jest.mock('expo-secure-store', () => ({
  deleteItemAsync: jest.fn(async () => undefined),
  getItemAsync: jest.fn(async () => null),
  setItemAsync: jest.fn(async () => undefined)
}));

const mockRecoverReadNetworkRuntime =
  jest.fn<(source: unknown, expectedGeneration: unknown, options: unknown) => Promise<unknown>>();

jest.mock('@/platform/network/networkProxy', () => ({
  recoverReadNetworkRuntime: (source: unknown, expectedGeneration: unknown, options: unknown) =>
    mockRecoverReadNetworkRuntime(source, expectedGeneration, options)
}));

jest.mock('@/platform/storage/legacyCookieSnapshotMigration', () => ({
  LEGACY_COOKIE_SNAPSHOT_KEYS: [
    'nodeseek-access',
    'nodeseek-cookie-header',
    'linuxdo-clearance',
    'yaohuo-cookie-header'
  ],
  migrateLegacyCookieSnapshots: jest.fn(async () => ({
    linuxdo: 'retained',
    nodeseek: 'retained',
    yaohuo: 'retained'
  }))
}));

function renderSessionController(
  defaultFetcher: typeof fetch,
  onSiteSessionEvent: (event: ScopedSiteSessionEvent) => void = jest.fn()
) {
  return renderHook(() =>
    useSessionController({
      commitLinuxDoWebViewUserAgent: jest.fn(),
      commitNodeSeekWebViewUserAgent: jest.fn(),
      defaultFetcher,
      forumSessionEpochsRef: { current: initialForumSessionEpochs },
      linuxDoBrowserWebViewRef: { current: null },
      nodeSeekBrowserWebViewRef: { current: null },
      nodeSeekRecoveryThreshold: 1,
      notify: jest.fn(),
      onSiteSessionEvent
    })
  );
}

describe('session controller browser flow', () => {
  let originalNetworkProxy: PropertyDescriptor | undefined;
  beforeEach(() => {
    originalNetworkProxy = Object.getOwnPropertyDescriptor(NativeModules, 'NetworkProxyModule');
    // React Native's lazy setter caches any module assigned through it.
    Object.defineProperty(NativeModules, 'NetworkProxyModule', {
      configurable: true,
      enumerable: originalNetworkProxy?.enumerable ?? true,
      writable: true,
      value: NativeModules.NetworkProxyModule
    });
    jest.mocked(SecureStore.deleteItemAsync).mockReset().mockResolvedValue(undefined);
  });
  afterEach(() => {
    mockRecoverReadNetworkRuntime.mockReset();
    if (originalNetworkProxy) Object.defineProperty(NativeModules, 'NetworkProxyModule', originalNetworkProxy);
    else delete NativeModules.NetworkProxyModule;
  });

  it.each(['nodeseek', 'linuxdo'] as const)(
    'retires active and queued %s work when its controller unmounts',
    async (site) => {
      jest.useFakeTimers();
      const hook = await renderSessionController(
        jest.fn(async () => new Response('challenge', { status: 403, headers: { 'cf-mitigated': 'challenge' } }))
      );
      const fetcher =
        site === 'nodeseek'
          ? hook.result.current.nodeSeekFetchWithWebViewFallback
          : hook.result.current.forumFetchWithWebViewFallback;
      const baseUrl = site === 'nodeseek' ? 'https://www.nodeseek.com' : 'https://linux.do';
      const settled: string[] = [];
      const request = (index: number) =>
        fetcher(`${baseUrl}/request-${index}`).then(
          () => settled.push('resolved'),
          (error: Error) => settled.push(error.message)
        );
      let requests: Promise<number>[] = [];
      try {
        await act(async () => {
          requests = [request(1), request(2)];
        });
        expect(
          hook.result.current.hiddenBrowserFetchRequests[site === 'nodeseek' ? 'nodeSeek' : 'linuxDo']
        ).not.toBeNull();

        await hook.unmount();

        expect(settled).toEqual(['请求已取消', '请求已取消']);
      } finally {
        await act(async () => {
          await jest.runAllTimersAsync();
        });
        await Promise.allSettled(requests);
        jest.useRealTimers();
      }
    }
  );

  it.each(['nodeseek', 'linuxdo'] as const)(
    'rejects a captured %s browser fetcher after its controller unmounts',
    async (site) => {
      jest.useFakeTimers();
      const hook = await renderSessionController(
        jest.fn(async () => new Response('challenge', { status: 403, headers: { 'cf-mitigated': 'challenge' } }))
      );
      const fetcher =
        site === 'nodeseek'
          ? hook.result.current.nodeSeekFetchWithWebViewFallback
          : hook.result.current.forumFetchWithWebViewFallback;
      const url = site === 'nodeseek' ? 'https://www.nodeseek.com/' : 'https://linux.do/latest.json';
      let settled: string | undefined;
      let request: Promise<void> = Promise.resolve();
      try {
        await hook.unmount();
        request = fetcher(url).then(
          () => {
            settled = 'resolved';
          },
          (error: Error) => {
            settled = error.message;
          }
        );
        await act(async () => {
          await Promise.resolve();
        });

        expect(settled).toBe('请求已取消');
      } finally {
        await act(async () => {
          await jest.runAllTimersAsync();
        });
        await request;
        jest.useRealTimers();
      }
    }
  );

  it.each([1, 2])(
    'retires both browser slots and preserves %i renderer errors during unmount',
    async (failureCount) => {
      jest.useFakeTimers();
      const timer = jest.spyOn(global, 'setTimeout');
      const clearTimer = jest.spyOn(global, 'clearTimeout');
      const nodeSeekError = new Error('NodeSeek stop failed');
      const linuxDoError = new Error('LinuxDo stop failed');
      const controllers = Array.from({ length: 4 }, () => new AbortController());
      const listeners = controllers.map(({ signal }) => ({
        added: jest.spyOn(signal, 'addEventListener'),
        removed: jest.spyOn(signal, 'removeEventListener')
      }));
      const defaultFetcher = jest.fn(
        async () => new Response('challenge', { status: 403, headers: { 'cf-mitigated': 'challenge' } })
      );
      const hook = await renderHook(() =>
        useSessionController({
          commitLinuxDoWebViewUserAgent: jest.fn(),
          commitNodeSeekWebViewUserAgent: jest.fn(),
          defaultFetcher,
          forumSessionEpochsRef: { current: initialForumSessionEpochs },
          linuxDoBrowserWebViewRef: {
            current: {
              stopLoading: () => {
                if (failureCount === 2) throw linuxDoError;
              }
            }
          },
          nodeSeekBrowserWebViewRef: {
            current: {
              stopLoading: () => {
                throw nodeSeekError;
              }
            }
          },
          nodeSeekRecoveryThreshold: 1,
          notify: jest.fn()
        })
      );
      const settled: Error[] = [];
      let requests: Promise<Response | void>[] = [];
      try {
        await act(async () => {
          requests = controllers.map((controller, index) => {
            const fetcher =
              index < 2
                ? hook.result.current.nodeSeekFetchWithWebViewFallback
                : hook.result.current.forumFetchWithWebViewFallback;
            const base = index < 2 ? 'https://www.nodeseek.com' : 'https://linux.do';
            return fetcher(`${base}/request-${index}`, { signal: controller.signal }).catch((error: Error) => {
              settled.push(error);
            });
          });
        });
        expect(hook.result.current.hiddenBrowserFetchRequests.nodeSeek).not.toBeNull();
        expect(hook.result.current.hiddenBrowserFetchRequests.linuxDo).not.toBeNull();
        const activeTimers = timer.mock.calls.flatMap((call, index) => {
          const result = timer.mock.results[index];
          return call[1] === 15_000 && result?.type === 'return' ? [result.value] : [];
        });
        expect(activeTimers).toHaveLength(2);

        let failure: unknown;
        try {
          await hook.unmount();
        } catch (error) {
          failure = error;
        }

        if (failureCount === 1) {
          expect(failure).toBe(nodeSeekError);
        } else {
          expect(failure).toBeInstanceOf(AggregateError);
          if (!(failure instanceof AggregateError)) throw new Error('Cleanup did not preserve both failures');
          expect(failure.errors).toHaveLength(2);
          expect(failure.errors[0]).toBe(nodeSeekError);
          expect(failure.errors[1]).toBe(linuxDoError);
        }
        await Promise.all(requests);
        expect(settled.map((error) => error.message)).toEqual(Array(4).fill('请求已取消'));
        for (const handle of activeTimers) expect(clearTimer).toHaveBeenCalledWith(handle);
        for (const listener of listeners) {
          for (const [type, handler] of listener.added.mock.calls) {
            if (type === 'abort') expect(listener.removed).toHaveBeenCalledWith('abort', handler);
          }
        }
      } finally {
        await act(async () => {
          await jest.runAllTimersAsync();
        });
        await Promise.allSettled(requests);
        timer.mockRestore();
        clearTimer.mockRestore();
        jest.useRealTimers();
      }
    }
  );

  it.each(['nodeseek', 'linuxdo'] as const)(
    'starts fresh %s work after StrictMode retires its first effect lifetime',
    async (site) => {
      const firstNative = Promise.withResolvers<Response>();
      const defaultFetcher = jest.fn<typeof fetch>(async (input) =>
        String(input).includes('effect=1')
          ? firstNative.promise
          : new Response('challenge', { status: 403, headers: { 'cf-mitigated': 'challenge' } })
      );
      const url = site === 'nodeseek' ? 'https://www.nodeseek.com/post-1-1' : 'https://linux.do/latest.json';
      const requests: Promise<Response | Error>[] = [];
      const nodeSeekBrowserWebViewRef = { current: null };
      const linuxDoBrowserWebViewRef = { current: null };
      let effectRuns = 0;
      let retiredResult: Response | Error | undefined;
      const latest = createRef<ReturnType<typeof useSessionController>>();
      function Session() {
        const session = useSessionController({
          commitLinuxDoWebViewUserAgent: jest.fn(),
          commitNodeSeekWebViewUserAgent: jest.fn(),
          defaultFetcher,
          forumSessionEpochsRef: { current: initialForumSessionEpochs },
          linuxDoBrowserWebViewRef,
          nodeSeekBrowserWebViewRef,
          nodeSeekRecoveryThreshold: 1,
          notify: jest.fn()
        });
        const fetcher =
          site === 'nodeseek' ? session.nodeSeekFetchWithWebViewFallback : session.forumFetchWithWebViewFallback;
        React.useLayoutEffect(() => {
          latest.current = session;
        });
        React.useEffect(() => {
          effectRuns += 1;
          const request = fetcher(`${url}?effect=${effectRuns}`).catch((error: Error) => error);
          requests.push(request);
          if (effectRuns === 1)
            void request.then((result) => {
              retiredResult = result;
            });
        }, [fetcher]);
        return null;
      }
      const root = createRoot({ isStrictMode: true });
      await act(async () => root.render(<Session />));
      try {
        const events = captureDiagnosticEvents();
        expect(effectRuns).toBe(2);
        const session = latest.current;
        if (!session) throw new Error('Session did not mount');
        const current = session.hiddenBrowserFetchRequests[site === 'nodeseek' ? 'nodeSeek' : 'linuxDo'];
        expect(current).not.toBeNull();
        await act(async () =>
          firstNative.resolve(new Response('challenge', { status: 403, headers: { 'cf-mitigated': 'challenge' } }))
        );
        expect(retiredResult).toEqual(expect.objectContaining({ message: '请求已取消' }));
        const body = site === 'nodeseek' ? '<main>fresh document</main>' : '{}';
        await act(async () => {
          if (site === 'nodeseek') {
            await session.completeNodeSeekBrowserFetch({
              id: current?.id,
              url,
              html: body
            });
          } else {
            await session.completeLinuxDoBrowserFetch({ id: current?.id, url, body });
          }
        });
        const [retired, fresh] = await Promise.all(requests);

        expect(retired).toEqual(expect.objectContaining({ message: '请求已取消' }));
        expect(fresh).toEqual(expect.objectContaining({ status: 200, url }));
        const receipts = events.filter(
          (event) => event.phase === 'parse' && event.channel === 'webview' && event.source === site
        );
        expect(receipts).toMatchObject([{ status: 200, contentLength: body.length, isChallenge: false }]);
        expect(receipts[0]).not.toHaveProperty('hasCredential');
      } finally {
        setDiagnosticWriter(null);
        await act(async () => root.unmount());
        await Promise.allSettled(requests);
      }
    }
  );

  it.each<['nodeseek' | 'linuxdo', 'private-access-stale' | 'source-disabled']>([
    ['nodeseek', 'private-access-stale'],
    ['nodeseek', 'source-disabled'],
    ['linuxdo', 'private-access-stale'],
    ['linuxdo', 'source-disabled']
  ])(
    'rejects a private %s read revoked by %s before handing a native challenge to its browser',
    async (site, reason) => {
      const direct = Promise.withResolvers<Response>();
      const defaultFetcher = jest.fn<typeof fetch>(async (_url, init) => {
        prepareRequestToSend(init);
        return direct.promise;
      });
      const hook = await renderSessionController(defaultFetcher);
      const controller = new AbortController();
      const stale = Object.assign(new Error(reason === 'source-disabled' ? '内容源已停用' : '账号状态已变化'), {
        reason,
        source: site
      });
      let current = true;
      let settled: Response | Error | undefined;
      const browser = site === 'linuxdo' ? 'linuxDo' : 'nodeSeek';
      const siteFetcher =
        site === 'linuxdo'
          ? hook.result.current.forumFetchWithWebViewFallback
          : hook.result.current.nodeSeekFetchWithWebViewFallback;
      const fetcher = withRequestBeforeSend(siteFetcher, () => {
        if (!current) throw stale;
      });
      let request!: Promise<Response | Error>;
      try {
        await act(async () => {
          request = fetcher(
            site === 'linuxdo'
              ? 'https://linux.do/notifications.json'
              : 'https://www.nodeseek.com/api/notification/unread-count',
            withBrowserFetchIntent({ signal: controller.signal }, { owner: 'account', priority: 'background' })
          ).then(
            (response) => (settled = response),
            (error: Error) => (settled = error)
          );
        });
        expect(defaultFetcher).toHaveBeenCalledTimes(1);
        await act(async () => {
          current = false;
          direct.resolve(new Response('challenge', { status: 403, headers: { 'cf-mitigated': 'challenge' } }));
        });
        await waitFor(() => expect(settled || hook.result.current.hiddenBrowserFetchRequests[browser]).toBeTruthy());

        expect(hook.result.current.hiddenBrowserFetchRequests[browser]).toBeNull();
        await expect(request).resolves.toBe(stale);
      } finally {
        await act(async () => controller.abort());
        await request;
        await hook.unmount();
      }
    }
  );

  it.each<['nodeseek' | 'linuxdo', 'identity' | 'abort' | 'disabled']>([
    ['nodeseek', 'identity'],
    ['nodeseek', 'abort'],
    ['nodeseek', 'disabled'],
    ['linuxdo', 'identity'],
    ['linuxdo', 'abort'],
    ['linuxdo', 'disabled']
  ])('skips a queued %s private read after %s and continues with the next allowed read', async (site, change) => {
    const defaultFetcher = jest.fn<typeof fetch>(async (_url, init) => {
      prepareRequestToSend(init);
      return new Response('challenge', { status: 403, headers: { 'cf-mitigated': 'challenge' } });
    });
    const hook = await renderSessionController(defaultFetcher);
    const controllers = Array.from({ length: 3 }, () => new AbortController());
    const urls = ['held', 'private', 'allowed'].map((part) =>
      site === 'linuxdo'
        ? `https://linux.do/notifications.json?fixture=${part}`
        : `https://www.nodeseek.com/api/notification/${part}`
    );
    const browser = site === 'linuxdo' ? 'linuxDo' : 'nodeSeek';
    const siteFetcher =
      site === 'linuxdo'
        ? hook.result.current.forumFetchWithWebViewFallback
        : hook.result.current.nodeSeekFetchWithWebViewFallback;
    const complete = async (body: string) => {
      const active = hook.result.current.hiddenBrowserFetchRequests[browser]!;
      if (site === 'linuxdo') await hook.result.current.completeLinuxDoBrowserFetch({ ...active, body });
      else await hook.result.current.completeNodeSeekBrowserFetch({ ...active, html: body });
    };
    const stale = Object.assign(new Error(change === 'disabled' ? '内容源已停用' : '账号状态已变化'), {
      reason: change === 'disabled' ? 'source-disabled' : 'private-access-stale',
      source: site
    });
    let current = true;
    const protectedFetcher = withRequestBeforeSend(siteFetcher, () => {
      if (!current) throw stale;
    });
    const requests: Promise<Response | Error>[] = [];
    const start = (index: number) =>
      (index === 1 ? protectedFetcher : siteFetcher)(
        urls[index]!,
        withBrowserFetchIntent({ signal: controllers[index]!.signal }, { owner: 'account', priority: 'background' })
      ).catch((error: Error) => error);
    try {
      await act(async () => {
        requests.push(start(0));
      });
      await waitFor(() => expect(hook.result.current.hiddenBrowserFetchRequests[browser]?.url).toBe(urls[0]));
      await act(async () => {
        requests.push(start(1), start(2));
      });
      expect(defaultFetcher).toHaveBeenCalledTimes(3);
      expect(hook.result.current.hiddenBrowserFetchRequests[browser]?.url).toBe(urls[0]);
      await act(async () => {
        if (change === 'abort') controllers[1]!.abort();
        else current = false;
        await complete('{"held":true}');
      });

      expect(hook.result.current.hiddenBrowserFetchRequests[browser]?.url).toBe(urls[2]);
      await expect(requests[1]).resolves.toEqual(change === 'abort' ? new Error('请求已取消') : stale);
      if (change !== 'abort') await expect(requests[1]).resolves.toBe(stale);
      await act(async () => {
        await complete('{"allowed":true}');
      });
      await expect(
        requests[0]!.then((response) => (response instanceof Response ? response.json() : response))
      ).resolves.toEqual({ held: true });
      await expect(
        requests[2]!.then((response) => (response instanceof Response ? response.json() : response))
      ).resolves.toEqual({ allowed: true });
      expect(hook.result.current.hiddenBrowserFetchRequests[browser]).toBeNull();
    } finally {
      await act(async () => controllers.forEach((controller) => controller.abort()));
      await Promise.all(requests);
      await hook.unmount();
    }
  });

  it('recognizes a proven empty 404 for the current LinuxDo account without waiting for a browser body', async () => {
    jest.useFakeTimers();
    const hook = await renderSessionController(() => new Promise<Response>(() => {}));
    const controller = new AbortController();
    const read = getCurrentUserIdentity({
      source: 'linuxdo',
      fetcher: hook.result.current.forumFetchWithWebViewFallback,
      discourseAuth: { userAgent: 'fixture' },
      signal: controller.signal
    }).catch((error: unknown) => error);
    try {
      await act(async () => jest.advanceTimersByTimeAsync(8_000));
      const request = hook.result.current.hiddenBrowserFetchRequests.linuxDo;
      const url = 'https://linux.do/session/current.json';
      expect(request?.url).toBe(url);
      const error = {
        url,
        title: '',
        canGoBack: false,
        canGoForward: false,
        loading: true,
        lockIdentifier: 0,
        statusCode: 404,
        description: 'Not Found'
      };
      await act(async () => {
        hook.result.current.markLinuxDoBrowserFetchHttpError(request!.id, error);
        hook.result.current.markLinuxDoBrowserFetchHttpError(request!.id, {
          ...error,
          url: 'https://linux.do/other',
          hasEmptyResponseBody: true
        });
      });
      expect(hook.result.current.hiddenBrowserFetchRequests.linuxDo?.id).toBe(request!.id);
      await act(async () => {
        hook.result.current.markLinuxDoBrowserFetchHttpError(request!.id, { ...error, hasEmptyResponseBody: true });
      });
      await expect(read).resolves.toMatchObject({ accountEvidence: 'session-404' });
      expect(hook.result.current.hiddenBrowserFetchRequests.linuxDo).toBeNull();
    } finally {
      await act(async () => controller.abort());
      await read;
      await hook.unmount();
      jest.useRealTimers();
    }
  });

  it('reports a linux.do topic challenge from the main-frame response before load-end', async () => {
    jest.useFakeTimers();
    const hook = await renderSessionController(() => new Promise<Response>(() => {}));
    const controller = new AbortController();
    let failure: unknown;
    const read = getTopic({
      source: 'linuxdo',
      id: '42',
      fetcher: hook.result.current.forumFetchWithWebViewFallback,
      signal: controller.signal
    }).catch((error: unknown) => {
      failure = error;
    });
    try {
      await act(async () => jest.advanceTimersByTimeAsync(8_000));
      const request = hook.result.current.hiddenBrowserFetchRequests.linuxDo;
      expect(request?.url).toBe('https://linux.do/t/42.json');
      const view = await render(
        <HiddenBrowserHost
          blockedMessage=""
          failLinuxDoBrowserFetchById={hook.result.current.failLinuxDoBrowserFetchById}
          failNodeSeekBrowserFetchById={jest.fn()}
          handleLinuxDoBrowserFetchMessage={jest.fn()}
          handleNodeSeekBrowserFetchMessage={jest.fn()}
          linuxDoBrowserWebViewRef={createRef<WebView>()}
          nodeSeekBrowserWebViewRef={createRef<WebView>()}
          onLinuxDoHttpErrorStatus={hook.result.current.markLinuxDoBrowserFetchHttpError}
          onNodeSeekHttpErrorStatus={jest.fn()}
          onNodeSeekAccountHomeLoaded={jest.fn()}
          state={{ linuxDo: { request, userAgent: '' }, nodeSeek: { request: null, userAgent: '' } }}
          styles={createAccountHostStyles(
            createTheme({ theme: 'light' }),
            resolveReaderStyleSettings(createEmptyReaderData().settings)
          )}
        />
      );
      const page = view.getByTestId('hidden-browser');
      const url = request!.url;
      await fireEvent(page, 'mainFrameLoadStart', { nativeEvent: { url } });
      await fireEvent(page, 'httpError', { nativeEvent: { url, statusCode: 403 } });
      await fireEvent(page, 'httpError', {
        nativeEvent: { url: 'https://outside.invalid/', statusCode: 403, hasCfMitigatedChallenge: true }
      });
      expect(hook.result.current.hiddenBrowserFetchRequests.linuxDo?.id).toBe(request!.id);
      expect(failure).toBeUndefined();

      await fireEvent(page, 'httpError', { nativeEvent: { url, statusCode: 403, hasCfMitigatedChallenge: true } });
      expect(isLinuxDoCloudflareError(failure)).toBe(true);
      expect(hook.result.current.hiddenBrowserFetchRequests.linuxDo).toBeNull();
      expect(mockRecoverReadNetworkRuntime).not.toHaveBeenCalled();
    } finally {
      await act(async () => controller.abort());
      await read;
      await hook.unmount();
      jest.useRealTimers();
    }
  });

  it.each([403, 404])(
    'uses the current NodeSeek document status after an earlier %i and ignores late events from an old request',
    async (initialStatus) => {
      const hook = await renderSessionController(
        jest.fn(async () => new Response('challenge', { status: 403, headers: { 'cf-mitigated': 'challenge' } }))
      );
      const bridge = await renderHook(() =>
        useHiddenBrowserFetchController({
          completeLinuxDoBrowserFetch: hook.result.current.completeLinuxDoBrowserFetch,
          completeNodeSeekBrowserFetch: hook.result.current.completeNodeSeekBrowserFetch
        })
      );
      const host = () => (
        <HiddenBrowserHost
          blockedMessage=""
          failLinuxDoBrowserFetchById={hook.result.current.failLinuxDoBrowserFetchById}
          failNodeSeekBrowserFetchById={hook.result.current.failNodeSeekBrowserFetchById}
          handleLinuxDoBrowserFetchMessage={bridge.result.current.handleLinuxDoBrowserFetchMessage}
          handleNodeSeekBrowserFetchMessage={bridge.result.current.handleNodeSeekBrowserFetchMessage}
          linuxDoBrowserWebViewRef={createRef<WebView>()}
          nodeSeekBrowserWebViewRef={createRef<WebView>()}
          onLinuxDoHttpErrorStatus={hook.result.current.markLinuxDoBrowserFetchHttpError}
          onNodeSeekHttpErrorStatus={hook.result.current.markNodeSeekBrowserFetchHttpError}
          onNodeSeekAccountHomeLoaded={hook.result.current.markNodeSeekAccountHomeLoaded}
          state={{
            linuxDo: { request: null, userAgent: '' },
            nodeSeek: { request: hook.result.current.hiddenBrowserFetchRequests.nodeSeek, userAgent: '' }
          }}
          styles={createAccountHostStyles(
            createTheme({ theme: 'light' }),
            resolveReaderStyleSettings(createEmptyReaderData().settings)
          )}
        />
      );
      const urls = ['https://www.nodeseek.com/post-11-1', 'https://www.nodeseek.com/post-12-1'];
      const controllers = urls.map(() => new AbortController());
      let responses!: Promise<Response>[];
      await act(async () => {
        responses = urls.map((url, index) => {
          const response = hook.result.current.forumFetchWithWebViewFallback(url, {
            signal: controllers[index]!.signal
          });
          void response.catch(() => undefined);
          return response;
        });
      });
      await waitFor(() => expect(hook.result.current.hiddenBrowserFetchRequests.nodeSeek?.url).toBe(urls[0]));
      const view = await render(host());
      const firstDocument = view.getByTestId('hidden-browser');
      const oldLoadStart = firstDocument.props.onMainFrameLoadStart;
      const oldHttpError = firstDocument.props.onHttpError;
      const postDocument = async (html: string) => {
        const request = hook.result.current.hiddenBrowserFetchRequests.nodeSeek!;
        await fireEvent(view.getByTestId('hidden-browser'), 'message', {
          nativeEvent: {
            url: request.url,
            data: JSON.stringify({ type: 'nodeseek-browser-fetch', id: request.id, url: request.url, html })
          }
        });
      };
      try {
        await fireEvent(firstDocument, 'mainFrameLoadStart', { nativeEvent: { url: urls[0] } });
        await fireEvent(firstDocument, 'httpError', { nativeEvent: { url: urls[0], statusCode: initialStatus } });
        // A new main document succeeds after the site's security page redirects.
        await fireEvent(firstDocument, 'mainFrameLoadStart', { nativeEvent: { url: urls[0] } });
        await postDocument('<article class="post-content">recovered document</article>');
        const recovered = await responses[0]!;
        expect(recovered.status).toBe(200);
        await expect(recovered.text()).resolves.toContain('recovered document');

        await waitFor(() => expect(hook.result.current.hiddenBrowserFetchRequests.nodeSeek?.url).toBe(urls[1]));
        await view.rerender(host());
        const currentDocument = view.getByTestId('hidden-browser');
        await fireEvent(currentDocument, 'mainFrameLoadStart', { nativeEvent: { url: urls[1] } });
        await fireEvent(currentDocument, 'httpError', {
          nativeEvent: { url: urls[1], statusCode: initialStatus }
        });
        await act(async () => {
          oldLoadStart?.({ nativeEvent: { url: urls[0] } });
          oldHttpError({ nativeEvent: { url: urls[0], statusCode: initialStatus === 403 ? 404 : 403 } });
        });
        await postDocument('<main>still unavailable</main>');
        const unavailable = await responses[1]!;
        expect(unavailable.status).toBe(initialStatus);
        await expect(unavailable.text()).resolves.toContain('still unavailable');
      } finally {
        await act(async () => {
          controllers.forEach((controller) => controller.abort());
          await Promise.allSettled(responses);
        });
        await view.unmount();
        await bridge.unmount();
        await hook.unmount();
      }
    }
  );

  it('drains repeated two-site browser bursts by priority without timing out queued or canceled work', async () => {
    jest.useFakeTimers();
    const defaultFetcher = jest.fn<typeof fetch>(
      async () => new Response('challenge', { status: 403, headers: { 'cf-mitigated': 'challenge' } })
    );
    const hook = await renderSessionController(defaultFetcher);
    const sources = ['nodeseek', 'linuxdo'] as const;
    const controllers: AbortController[] = [];
    let requests: Promise<string | Error>[] = [];
    const active = (source: (typeof sources)[number]) =>
      hook.result.current.hiddenBrowserFetchRequests[source === 'nodeseek' ? 'nodeSeek' : 'linuxDo'];
    const complete = async (source: (typeof sources)[number], request: { id: number; url: string }) => {
      if (source === 'nodeseek') {
        await hook.result.current.completeNodeSeekBrowserFetch({ ...request, html: `done:${request.url}` });
      } else {
        await hook.result.current.completeLinuxDoBrowserFetch({ ...request, body: `done:${request.url}` });
      }
    };
    await act(async () => jest.advanceTimersByTimeAsync(0));
    const initialTimers = jest.getTimerCount();
    try {
      for (let round = 0; round < 3; round++) {
        const work = sources.flatMap((source) =>
          [
            { label: 'held', priority: 'background' as BrowserFetchPriority, canceled: false },
            ...(['background', 'foreground', 'write'] as const).flatMap((priority) =>
              Array.from({ length: 8 }, (_, index) => ({
                label: `${priority}-${index}`,
                priority,
                canceled: index === 3
              }))
            )
          ].map((entry) => {
            const controller = new AbortController();
            controllers.push(controller);
            return {
              ...entry,
              source,
              controller,
              url: `${source === 'nodeseek' ? 'https://www.nodeseek.com' : 'https://linux.do'}/?pressure=${round}-${entry.label}`
            };
          })
        );
        await act(async () => {
          requests = work.map(({ url, controller, priority }) =>
            hook.result.current
              .forumFetchWithWebViewFallback(
                url,
                withBrowserFetchIntent(
                  { signal: controller.signal },
                  { owner: priority === 'write' ? 'write' : 'topic', priority }
                )
              )
              .then((response) => response.text())
              .catch((error: Error) => error)
          );
        });
        await waitFor(() => {
          sources.forEach((source) =>
            expect(active(source)?.url).toBe(work.find((entry) => entry.source === source)!.url)
          );
        });
        await act(async () => jest.advanceTimersByTimeAsync(0));
        const first = sources.map((source) => ({ ...active(source)! }));
        expect(jest.getTimerCount()).toBe(initialTimers + 2);
        await act(async () => {
          jest.advanceTimersByTime(14_000);
          work.filter(({ canceled }) => canceled).forEach(({ controller }) => controller.abort());
        });
        sources.forEach((source, index) => expect(active(source)?.id).toBe(first[index].id));
        await act(async () => {
          for (const [index, source] of sources.entries()) await complete(source, first[index]);
          jest.advanceTimersByTime(1_001);
        });
        // The first queued request gets its own 15-second deadline, not the first request's age.
        await act(async () => jest.advanceTimersByTimeAsync(0));
        expect(jest.getTimerCount()).toBe(initialTimers + 2);
        for (const priority of ['write', 'foreground', 'background'] as const) {
          for (let index = 0; index < 8; index++) {
            if (index === 3) continue;
            for (const source of sources) {
              const expected = work.find((entry) => entry.source === source && entry.label === `${priority}-${index}`)!;
              expect(active(source)?.url).toBe(expected.url);
            }
            await act(async () => {
              for (const [siteIndex, source] of sources.entries()) {
                await complete(source, first[siteIndex]);
                await complete(source, active(source)!);
              }
            });
          }
        }
        expect(hook.result.current.hiddenBrowserFetchRequests).toEqual({ linuxDo: null, nodeSeek: null });
        expect(await Promise.all(requests)).toEqual(
          work.map(({ canceled, url }) => (canceled ? expect.any(Error) : `done:${url}`))
        );
        expect(defaultFetcher).toHaveBeenCalledTimes((round + 1) * 50);
        await act(async () => jest.advanceTimersByTimeAsync(0));
        expect(jest.getTimerCount()).toBe(initialTimers);
      }
    } finally {
      await act(async () => controllers.forEach((controller) => controller.abort()));
      await Promise.all(requests);
      await hook.unmount();
      jest.useRealTimers();
    }
  });

  it('cancels active and queued LinuxDo challenge fallback work at handoff without changing account identity', async () => {
    const onSiteSessionEvent = jest.fn<(event: ScopedSiteSessionEvent) => void>();
    const hook = await renderSessionController(
      jest.fn(async () => new Response('challenge', { status: 403, headers: { 'cf-mitigated': 'challenge' } })),
      onSiteSessionEvent
    );
    const epoch = hook.result.current.forumSessionEpochs.linuxdo;
    let requests!: Promise<Response | Error>[];
    await act(async () => {
      requests = [0, 1].map(() =>
        hook.result.current.forumFetchWithWebViewFallback('https://linux.do/latest.json').catch((error: Error) => error)
      );
    });
    await waitFor(() => expect(hook.result.current.hiddenBrowserFetchRequests.linuxDo).not.toBeNull());
    const oldId = hook.result.current.hiddenBrowserFetchRequests.linuxDo!.id;
    await act(async () => {
      hook.result.current.cancelLinuxDoBrowserHandoff();
      const results = await Promise.all(requests);
      expect(results.every((result) => result instanceof Error)).toBe(true);
      await hook.result.current.completeLinuxDoBrowserFetch({
        id: oldId,
        url: 'https://linux.do/latest.json',
        body: '{"topic_list":{"topics":[]}}'
      });
    });
    expect(hook.result.current.hiddenBrowserFetchRequests.linuxDo).toBeNull();
    expect(hook.result.current.forumSessionEpochs.linuxdo).toBe(epoch);
    expect(onSiteSessionEvent).not.toHaveBeenCalled();
  });

  it('wires a parsed fallback to the generation captured before HiddenBrowserHost starts', async () => {
    const requestStartGeneration = getReadNetworkRuntimeSnapshot().generation;
    mockRecoverReadNetworkRuntime.mockResolvedValue({
      ok: true,
      rotated: false,
      previousGeneration: requestStartGeneration,
      generation: requestStartGeneration + 1,
      canceledQueued: 0,
      canceledRunning: 0
    });
    const defaultFetcher = jest.fn<typeof fetch>(async () => {
      throw new TypeError('Network request failed');
    });
    const hook = await renderSessionController(defaultFetcher);
    let responsePromise!: Promise<string>;

    await act(async () => {
      responsePromise = runForumSourceReadAttempt(
        'nodeseek',
        hook.result.current.forumFetchWithWebViewFallback,
        async (fetcher) => {
          const response = await fetcher('https://www.nodeseek.com/?sortBy=postTime');
          return proveForumReadResponse(response, async () => {
            const body = await response.text();
            if (!body.includes('captured before WebView')) {
              throw new Error('NodeSeek source parse failed');
            }
            return body;
          });
        },
        () => true
      );
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(hook.result.current.hiddenBrowserFetchRequests.nodeSeek?.url).toBe(
        'https://www.nodeseek.com/?sortBy=postTime'
      )
    );
    publishReadNetworkRuntimeRotation(requestStartGeneration + 1, 'linuxdo');

    await act(async () => {
      await hook.result.current.completeNodeSeekBrowserFetch({
        id: hook.result.current.hiddenBrowserFetchRequests.nodeSeek?.id,
        url: 'https://www.nodeseek.com/?sortBy=postTime',
        html: `
            <ul class="post-list">
              <li class="post-list-item">
                <div class="post-title"><a href="/post-743018-1">captured before WebView</a></div>
                <div class="post-info"><time datetime="2026-05-21T00:00:00.000Z"></time></div>
              </li>
            </ul>
          `
      });
    });

    await expect(responsePromise).resolves.toContain('captured before WebView');
    expect(mockRecoverReadNetworkRuntime).toHaveBeenCalledWith(
      'nodeseek',
      requestStartGeneration,
      expect.objectContaining({ trace: expect.objectContaining({ traceId: expect.any(String) }) })
    );
  });

  it.each([
    { source: 'nodeseek', legacyFailure: false },
    { source: 'linuxdo', legacyFailure: false },
    { source: 'yaohuo', legacyFailure: false },
    { source: 'nodeseek', legacyFailure: true }
  ] as const)(
    'publishes an authoritative $source clear after legacy cleanup (partial failure: $legacyFailure)',
    async ({ source, legacyFailure }) => {
      const clearManagedLoginCookies = jest.fn<NonNullable<ManagedCookieNativeModule['clearManagedLoginCookies']>>(
        async () => true
      );
      NativeModules.NetworkProxyModule = { ...NativeModules.NetworkProxyModule, clearManagedLoginCookies };
      if (legacyFailure)
        jest.mocked(SecureStore.deleteItemAsync).mockRejectedValueOnce(new Error('legacy cleanup failed'));
      const onSiteSessionEvent = jest.fn<(event: ScopedSiteSessionEvent) => void>();
      const hook = await renderSessionController(
        jest.fn(async () => new Response('{}')),
        onSiteSessionEvent
      );

      await act(async () => {
        await expect(
          hook.result.current[
            source === 'nodeseek'
              ? 'clearNodeSeekLoginState'
              : source === 'linuxdo'
                ? 'clearLinuxDoLoginState'
                : 'clearYaohuoLoginState'
          ]()
        ).resolves.toBe(true);
      });

      expect(clearManagedLoginCookies).toHaveBeenCalledWith(source, {
        appSessionId: expect.stringMatching(/^session-/),
        traceId: expect.stringMatching(/^trace-/)
      });
      expect(onSiteSessionEvent).toHaveBeenCalledWith({ site: source, type: 'cleared' });
      expect(hook.result.current.forumSessionEpochs[source]).toBe(initialForumSessionEpochs[source]);
      if (legacyFailure) {
        expect(jest.mocked(SecureStore.deleteItemAsync).mock.calls).toEqual([
          ['nodeseek-access'],
          ['nodeseek-cookie-header']
        ]);
        expect(onSiteSessionEvent).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'check-failed' }));
      }
    }
  );

  it.each(['nodeseek', 'linuxdo', 'yaohuo'] as const)('keeps a failed %s clear non-terminal', async (source) => {
    NativeModules.NetworkProxyModule = {
      ...NativeModules.NetworkProxyModule,
      clearManagedLoginCookies: jest.fn(async () => {
        throw new Error('native clear failed');
      })
    };
    const onSiteSessionEvent = jest.fn<(event: ScopedSiteSessionEvent) => void>();
    const hook = await renderSessionController(
      jest.fn(async () => new Response('{}')),
      onSiteSessionEvent
    );

    await act(async () => {
      await expect(
        hook.result.current[
          source === 'nodeseek'
            ? 'clearNodeSeekLoginState'
            : source === 'linuxdo'
              ? 'clearLinuxDoLoginState'
              : 'clearYaohuoLoginState'
        ]()
      ).rejects.toThrow('native clear failed');
    });

    expect(onSiteSessionEvent).toHaveBeenCalledWith(expect.objectContaining({ site: source, type: 'check-failed' }));
    expect(onSiteSessionEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ site: source, type: expect.stringMatching(/^(?:cleared|login-expired)$/) })
    );
  });

  it('rejects an old NodeSeek document result after a local clear and keeps the anonymous account event', async () => {
    NativeModules.NetworkProxyModule = {
      ...NativeModules.NetworkProxyModule,
      clearManagedLoginCookies: jest.fn(async () => true)
    };
    const events = jest.fn<(event: ScopedSiteSessionEvent) => void>();
    const hook = await renderSessionController(
      jest.fn(async () => {
        throw new TypeError('Network request failed');
      }),
      events
    );
    const url = 'https://www.nodeseek.com/';
    let read!: Promise<Response | Error>;
    try {
      await act(async () => {
        read = hook.result.current.nodeSeekFetchWithWebViewFallback(url).catch((error: Error) => error);
      });
      await waitFor(() => expect(hook.result.current.hiddenBrowserFetchRequests.nodeSeek?.url).toBe(url));
      const documentId = hook.result.current.hiddenBrowserFetchRequests.nodeSeek!.id;
      await act(async () => {
        await hook.result.current.clearNodeSeekLoginState();
      });
      await act(async () => {
        await hook.result.current.completeNodeSeekBrowserFetch({ id: documentId, url, html: '<main>fixture</main>' });
      });
      expect(await read).toBeInstanceOf(Error);
      expect(events.mock.calls.map(([event]) => event.type)).toEqual(['cleared']);
    } finally {
      await hook.unmount();
    }
  });

  it('publishes no terminal event for a stale clear', async () => {
    const firstNativeClear = Promise.withResolvers<boolean>();
    const clearManagedLoginCookies = jest
      .fn<() => Promise<boolean>>()
      .mockImplementationOnce(async () => firstNativeClear.promise)
      .mockResolvedValueOnce(true);
    NativeModules.NetworkProxyModule = { ...NativeModules.NetworkProxyModule, clearManagedLoginCookies };
    const onSiteSessionEvent = jest.fn<(event: ScopedSiteSessionEvent) => void>();
    const hook = await renderSessionController(
      jest.fn(async () => new Response('{}')),
      onSiteSessionEvent
    );
    let stale!: ReturnType<typeof hook.result.current.clearNodeSeekLoginState>;
    let current!: ReturnType<typeof hook.result.current.clearNodeSeekLoginState>;

    await act(async () => {
      stale = hook.result.current.clearNodeSeekLoginState();
      await Promise.resolve();
    });
    await waitFor(() => expect(clearManagedLoginCookies).toHaveBeenCalledTimes(1));
    await act(async () => {
      current = hook.result.current.clearNodeSeekLoginState();
      firstNativeClear.resolve(true);
      await expect(stale).resolves.toBe(false);
      await expect(current).resolves.toBe(true);
    });

    expect(onSiteSessionEvent.mock.calls.filter(([event]) => event.type === 'cleared')).toEqual([
      [{ site: 'nodeseek', type: 'cleared' }]
    ]);
  });

  it.each(['nodeseek', 'linuxdo', 'yaohuo'] as const)(
    'does not publish a %s clear after identity changes during legacy cleanup',
    async (source) => {
      NativeModules.NetworkProxyModule = {
        ...NativeModules.NetworkProxyModule,
        clearManagedLoginCookies: jest.fn(async () => true)
      };
      const cleanup = Promise.withResolvers<void>();
      jest.mocked(SecureStore.deleteItemAsync).mockImplementationOnce(() => cleanup.promise);
      const onSiteSessionEvent = jest.fn<(event: ScopedSiteSessionEvent) => void>();
      const hook = await renderSessionController(
        jest.fn(async () => new Response('{}')),
        onSiteSessionEvent
      );
      const clear =
        source === 'nodeseek'
          ? hook.result.current.clearNodeSeekLoginState
          : source === 'linuxdo'
            ? hook.result.current.clearLinuxDoLoginState
            : hook.result.current.clearYaohuoLoginState;
      let clearing: Promise<boolean> = Promise.resolve(false);
      await act(async () => {
        clearing = clear();
      });
      await waitFor(() => expect(SecureStore.deleteItemAsync).toHaveBeenCalled());
      await act(async () => {
        hook.result.current.commitAccountStatusChange(source);
        cleanup.resolve();
        await expect(clearing).resolves.toBe(false);
      });
      expect(onSiteSessionEvent).not.toHaveBeenCalled();
    }
  );

  it.each(['nodeseek', 'linuxdo', 'yaohuo'] as const)(
    'ignores a late %s native clear failure after identity changes',
    async (source) => {
      const native = Promise.withResolvers<boolean>();
      const nativeClear = jest.fn(() => native.promise);
      NativeModules.NetworkProxyModule = { ...NativeModules.NetworkProxyModule, clearManagedLoginCookies: nativeClear };
      const onSiteSessionEvent = jest.fn<(event: ScopedSiteSessionEvent) => void>();
      const hook = await renderSessionController(
        jest.fn(async () => new Response('{}')),
        onSiteSessionEvent
      );
      const clear =
        source === 'nodeseek'
          ? hook.result.current.clearNodeSeekLoginState
          : source === 'linuxdo'
            ? hook.result.current.clearLinuxDoLoginState
            : hook.result.current.clearYaohuoLoginState;
      let clearing: Promise<boolean | Error> = Promise.resolve(false);
      await act(async () => {
        clearing = clear().catch((error: Error) => error);
      });
      await waitFor(() => expect(nativeClear).toHaveBeenCalledTimes(1));
      await act(async () => {
        hook.result.current.commitAccountStatusChange(source);
        native.reject(new Error('late native failure'));
        await expect(clearing).resolves.toBe(false);
      });
      expect(onSiteSessionEvent).not.toHaveBeenCalled();
    }
  );

  it.each(['nodeseek', 'linuxdo', 'yaohuo'] as const)(
    'lets only the latest %s clear publish while the earlier legacy cleanup finishes',
    async (source) => {
      NativeModules.NetworkProxyModule = {
        ...NativeModules.NetworkProxyModule,
        clearManagedLoginCookies: jest.fn(async () => true)
      };
      const cleanup = Promise.withResolvers<void>();
      jest.mocked(SecureStore.deleteItemAsync).mockImplementationOnce(() => cleanup.promise);
      const onSiteSessionEvent = jest.fn<(event: ScopedSiteSessionEvent) => void>();
      const hook = await renderSessionController(
        jest.fn(async () => new Response('{}')),
        onSiteSessionEvent
      );
      const clear =
        source === 'nodeseek'
          ? hook.result.current.clearNodeSeekLoginState
          : source === 'linuxdo'
            ? hook.result.current.clearLinuxDoLoginState
            : hook.result.current.clearYaohuoLoginState;
      let clearing: Promise<boolean> = Promise.resolve(false);
      await act(async () => {
        clearing = clear();
      });
      await waitFor(() => expect(SecureStore.deleteItemAsync).toHaveBeenCalled());
      await act(async () => {
        await expect(clear()).resolves.toBe(true);
        cleanup.resolve();
        await expect(clearing).resolves.toBe(false);
      });
      expect(onSiteSessionEvent.mock.calls).toEqual([[{ site: source, type: 'cleared' }]]);
    }
  );
});
