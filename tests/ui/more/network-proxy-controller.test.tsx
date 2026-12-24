import { FakeUploadXhr } from '../../helpers/fakeUploadXhr';
import { htmlResponse, withResponseUrl } from '../../helpers/jsonResponse';
import { yaohuoLoginWithTurnstile } from '../../helpers/yaohuoLogin';
import type { DiagnosticEvent } from '@/platform/diagnostics/diagnosticPolicy';
import { captureDiagnosticEvents } from '../../helpers/diagnosticEvents';
import { checkForumConnectivity } from '@/sources/forumConnectivity';
import { useEffect } from 'react';
import { createRoot } from 'test-renderer';
import { QueryClientProvider, useQuery } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, renderHook, waitFor, type RenderHookResult } from '@testing-library/react-native';
import { actRejectAndWait, actResolveAndWait, actAndWait } from '../../helpers/actAndWait';
import {
  beginDiagnosticTrace,
  finishDiagnosticTrace,
  setDiagnosticWriter,
  withDiagnosticFetcher
} from '@/platform/diagnostics/diagnostics';
import { useSessionController } from '@/features/account/useSessionController';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { useNetworkProxyRuntime } from '@/platform/network/useNetworkProxyRuntime';
import type { NetworkProxyProfile, NetworkProxyState, NetworkRoute } from '@/platform/network/networkProxy';
import { withBrowserFetchIntent } from '@/platform/network/browserFetchIntent';
import {
  fetchWithTimeout,
  RequestCanceledError,
  RequestTimeoutError,
  UPLOAD_SINGLE_SHOT_HEADER,
  withRequestBeforeSend,
  withUploadTransport,
  type Fetcher,
  type UploadProgressEvent
} from '@/platform/network/request';
import { createAppQueryClient } from '@/platform/query/serverState';
import * as SecureStore from 'expo-secure-store';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import { getLinuxDoCurrentUserIdentity } from '@/sources/linuxdo/account';
import { createLinuxDoReadingSender } from '@/sources/readingDelivery';
import { withLinuxDoPresence } from '@/sources/presenceTransport';
import { recordUserInteraction } from '@/platform/network/userPresence';
import { AppState, DeviceEventEmitter } from 'react-native';
import { linuxDoNotificationAdapter } from '@/sources/discourseNotifications';
import { createNotificationGateway } from '@/sources/notificationGateway';
import {
  beginAuthSurface,
  createAuthSurfaceRegistry,
  hasAuthSurfaceBarrierForSource
} from '@/domain/session/authSurfaceCoordinator';
import { expectCalledOnce, expectNoCalls } from '../checks';
import { privateConversationMessage } from '../../helpers/notificationFixtures';

const mockLoadNetworkProxyState = jest.fn<() => Promise<NetworkProxyState>>();
const mockSaveNetworkProxyState = jest.fn<(state: NetworkProxyState) => Promise<NetworkProxyState>>();
const mockApplyNetworkProxy = jest.fn<(profile: NetworkRoute | null) => Promise<unknown>>();
const mockSystemNetwork = jest.fn<() => Promise<string>>();

jest.mock('expo-task-manager', () => ({ isTaskDefined: () => false, defineTask: jest.fn() }));
jest.mock('expo-background-task', () => ({ BackgroundTaskResult: { Failed: 'failed', Success: 'success' } }));
jest.mock('@/platform/storage/readerDataStore', () => ({ withReaderSettings: jest.fn() }));
jest.mock('@/platform/network/networkProxy', () => ({
  ...jest.requireActual<typeof import('@/platform/network/networkProxy')>('@/platform/network/networkProxy'),
  applyNetworkProxy: (profile: NetworkRoute | null) => mockApplyNetworkProxy(profile),
  readSystemNetworkType: () => mockSystemNetwork(),
  loadNetworkProxyState: () => mockLoadNetworkProxyState(),
  saveNetworkProxyState: (state: NetworkProxyState) => mockSaveNetworkProxyState(state)
}));

function restoreProxyFromNotificationTask() {
  const { runNotificationBackgroundTask } = jest.requireActual<typeof import('@/app/notificationBackgroundTask')>(
    '@/app/notificationBackgroundTask'
  );
  return runNotificationBackgroundTask(
    (task) => task(async () => createEmptyReaderData().settings),
    async ({ network }) => {
      await network.restoreProxy();
      return { status: 'success', delivered: 0, failedSources: 0, timedOut: false };
    }
  );
}

const deferred = <T,>() => Promise.withResolvers<T>();

const EMPTY_PROXY_STATE: NetworkProxyState = { enabled: false, activeId: null, profiles: [] };
const dohUrl = 'https://dns.example/';
const DOH_STATE = { ...EMPTY_PROXY_STATE, dohUrl };

const profileA: NetworkProxyProfile = {
  id: 'proxy-a',
  name: 'A',
  protocol: 'http',
  host: 'a.proxy.example',
  port: 8080
};

const profileB: NetworkProxyProfile = {
  id: 'proxy-b',
  name: 'B',
  protocol: 'socks5',
  host: 'b.proxy.example',
  port: 1080
};

const alternate = { ...profileA, id: profileB.id, name: profileB.name };

type ProxyRuntimeHook = RenderHookResult<ReturnType<typeof useNetworkProxyRuntime>, void>;
type ProxyRuntimeOptions = Partial<Parameters<typeof useNetworkProxyRuntime>[0]>;

function proxyState(
  active: NetworkProxyProfile,
  profiles: NetworkProxyProfile[] = [active],
  enabled = true
): NetworkProxyState {
  return { enabled, activeId: active.id, profiles };
}

function resetProxyMocks() {
  jest.clearAllMocks();
  mockLoadNetworkProxyState.mockResolvedValue(EMPTY_PROXY_STATE);
  mockSaveNetworkProxyState.mockImplementation(async (state) => state);
  mockApplyNetworkProxy.mockResolvedValue({ ok: true });
  mockSystemNetwork.mockReset().mockResolvedValue('wifi');
}

async function changeSystemNetwork(type: string) {
  mockSystemNetwork.mockResolvedValue(type);
  await act(async () => DeviceEventEmitter.emit('forumDefaultNetworkChanged'));
}

function renderProxyRuntime(options: ProxyRuntimeOptions = {}) {
  return renderHook(() => useNetworkProxyRuntime({ notify: jest.fn(), ...options }));
}

async function waitForProxyRuntime(hook: ProxyRuntimeHook, expected: 'loaded' | 'applied' | 'disabled' | 'failed') {
  await waitFor(() =>
    expected === 'loaded'
      ? expect(hook.result.current.loaded).toBe(true)
      : expect(hook.result.current.applyStatus).toBe(expected)
  );
}

async function renderProxyRuntimeUntil(
  expected: 'loaded' | 'applied' | 'disabled' | 'failed',
  options: ProxyRuntimeOptions = {}
) {
  const hook = await renderProxyRuntime(options);
  await waitForProxyRuntime(hook, expected);
  return hook;
}

const jsonFetcher = (body = '{}') => jest.fn<Fetcher>(async () => new Response(body));

const flushMicrotasks = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

const actualNetworkProxy = () =>
  jest.requireActual<typeof import('@/platform/network/networkProxy')>('@/platform/network/networkProxy');

async function withActiveAppState<T>(run: () => Promise<T>): Promise<T> {
  const previousState = AppState.currentState;
  AppState.currentState = 'active';
  recordUserInteraction();
  try {
    return await run();
  } finally {
    AppState.currentState = previousState;
  }
}

function trackOutcome(promise: Promise<unknown>) {
  const state = {
    outcome: 'pending' as 'pending' | 'resolved' | 'rejected',
    get settled() {
      return this.outcome !== 'pending';
    }
  };
  const tracked = promise.then(
    () => {
      state.outcome = 'resolved';
    },
    () => {
      state.outcome = 'rejected';
    }
  );
  return { state, tracked };
}

function installFakeXhr(beforeCreate?: () => void) {
  const OriginalXhr = globalThis.XMLHttpRequest;
  const xhrs: FakeUploadXhr[] = [];
  const ctor = jest.fn();
  globalThis.XMLHttpRequest = function FakeXhrCtor() {
    ctor();
    beforeCreate?.();
    const instance = new FakeUploadXhr();
    xhrs.push(instance);
    return instance;
  } as unknown as typeof XMLHttpRequest;
  return {
    xhrs,
    ctor,
    restore() {
      globalThis.XMLHttpRequest = OriginalXhr;
    }
  };
}

function guardedRuntimeFetcher(hook: ProxyRuntimeHook, beforeSend: () => void = () => {}) {
  const dispatchState = { mayHaveSent: false };
  const fetcher = withRequestBeforeSend(hook.result.current.networkProxyFetcher, beforeSend, dispatchState);
  return { dispatchState, fetcher };
}

function sendUpload(
  target: 'linuxdo' | 'third-party',
  options: {
    fetcher: Fetcher;
    headers?: Record<string, string>;
    body?: string;
    credentials?: RequestCredentials;
    upload?: Parameters<typeof withUploadTransport>[1];
    signal?: AbortSignal;
    timeoutMs?: number;
  }
) {
  const isLinuxDo = target === 'linuxdo';
  const init: RequestInit = {
    method: 'POST',
    credentials: options.credentials ?? (isLinuxDo ? 'include' : 'omit'),
    body: options.body ?? 'image-bytes'
  };
  const headers = options.headers ?? (isLinuxDo ? { 'X-Requested-With': 'XMLHttpRequest' } : undefined);
  if (headers) init.headers = headers;
  return fetchWithTimeout(
    isLinuxDo ? 'https://linux.do/uploads.json' : 'https://tc.qdqqd.com/uploadmt',
    withUploadTransport(init, options.upload ?? { stallTimeoutMs: 4_000, responseTimeoutMs: 4_000 }),
    { fetcher: options.fetcher, signal: options.signal, timeoutMs: options.timeoutMs ?? 2_000 }
  );
}

describe('network proxy controller', () => {
  it('reapplies the selected profile after startup application fails without saving it again', async () => {
    mockLoadNetworkProxyState.mockResolvedValue(proxyState(profileA));
    mockApplyNetworkProxy.mockRejectedValueOnce(new Error('temporarily unavailable'));
    const hook = await renderProxyRuntimeUntil('failed');
    await act(() => hook.result.current.selectProxyProfile(profileA.id));
    expect(hook.result.current.applyStatus).toBe('applied');
    expect(mockApplyNetworkProxy).toHaveBeenCalledTimes(2);
    expect(mockSaveNetworkProxyState).not.toHaveBeenCalled();
  });

  it('retries an active proxy edit after native failure without writing the same settings twice', async () => {
    const edited = { ...profileA, host: 'retry.example' };
    mockLoadNetworkProxyState.mockResolvedValue(proxyState(profileA));
    const hook = await renderProxyRuntimeUntil('applied');
    mockApplyNetworkProxy.mockRejectedValueOnce(new Error('offline'));
    const save = () => hook.result.current.upsertProxyProfile(edited);
    await actAndWait(() => expect(save()).rejects.toThrow('offline'));
    await actAndWait(save);
    expect(mockApplyNetworkProxy.mock.calls).toEqual([[profileA], [edited], [edited]]);
    expect(mockSaveNetworkProxyState).toHaveBeenCalledTimes(1);
    expect(hook.result.current.applyStatus).toBe('applied');
  });

  it('retries a failed route when the user selects a different profile for the same proxy', async () => {
    mockLoadNetworkProxyState.mockResolvedValue(proxyState(profileA, [profileA, alternate]));
    mockApplyNetworkProxy.mockRejectedValueOnce(new Error('temporarily unavailable'));
    const hook = await renderProxyRuntimeUntil('failed');

    await act(() => hook.result.current.selectProxyProfile(alternate.id));

    expect(hook.result.current.proxyState.activeId).toBe(alternate.id);
    expect(hook.result.current.applyStatus).toBe('applied');
    expect(mockApplyNetworkProxy.mock.calls).toEqual([[profileA], [alternate]]);
    await expect(hook.result.current.ensureNetworkProxyReady()).resolves.toBeUndefined();
  });

  it.each(['account', 'source'] as const)(
    'stops a private reply when %s access closes during proxy preparation',
    async (blockedBy) => {
      const loaded = deferred<NetworkProxyState>();
      const enteredProxy = deferred<void>();
      mockLoadNetworkProxyState.mockReturnValue(loaded.promise);
      const authSurfaces = createAuthSurfaceRegistry();
      const controller = new AbortController();
      const baseFetcher = jest.fn<Fetcher>(async () => Response.json({ success: true }));
      const hook = await renderProxyRuntime({ baseFetcher });
      let sourceEnabled = true;
      const gateway = createNotificationGateway({
        sourceAllowed: () => sourceEnabled,
        privateAccessAllowed: (source) => !hasAuthSurfaceBarrierForSource(authSurfaces, source),
        privateWriteAllowed: (source) => !hasAuthSurfaceBarrierForSource(authSurfaces, source),
        requestSessionEpoch: () => 1,
        onSessionExpired: jest.fn(),
        requestAccountRecheck: () => undefined,
        readAccess: async (source) => ({
          identityKey: `${source}:7`,
          userId: '7',
          fetcher: (input, init) => {
            enteredProxy.resolve();
            return hook.result.current.networkProxyFetcher(input, init);
          }
        })
      });
      const item = privateConversationMessage('9', {
        source: 'nodeseek',
        id: 'message:9',
        actor: { name: 'Bob' },
        title: 'Private message',
        unread: false
      });
      try {
        const request = gateway.replyToConversation(item, 'fixture', {
          expectedIdentityKey: 'nodeseek:7',
          expectedSessionEpoch: 1,
          signal: controller.signal,
          dispatchState: { mayHaveSent: false }
        });
        const rejected = expect(request).rejects.toThrow(blockedBy === 'account' ? '账号状态已变化' : '内容源已停用');
        await enteredProxy.promise;
        if (blockedBy === 'account')
          beginAuthSurface(authSurfaces, {
            source: 'nodeseek',
            surface: 'nodeseek-login',
            identityKey: 'nodeseek:7',
            sessionEpoch: 1
          });
        else sourceEnabled = false;
        await act(async () => loaded.resolve(EMPTY_PROXY_STATE));
        await rejected;
        expect(controller.signal.aborted).toBe(false);
        expect(baseFetcher).not.toHaveBeenCalled();
      } finally {
        await act(async () => loaded.resolve(EMPTY_PROXY_STATE));
        await hook.unmount();
      }
    }
  );

  it('rechecks a write after proxy preparation and keeps its guard off the transport', async () => {
    const loaded = deferred<NetworkProxyState>();
    mockLoadNetworkProxyState.mockReturnValue(loaded.promise);
    let current = true;
    const baseFetcher = jsonFetcher();
    const hook = await renderProxyRuntime({ baseFetcher });
    const send = withRequestBeforeSend(hook.result.current.networkProxyFetcher, () => {
      if (!current) throw new Error('stale ticket');
    });
    const request = send('https://linux.do/posts/1.json', { method: 'PUT', body: 'raw=fixture' });
    const failed = expect(request).rejects.toThrow('stale ticket');
    current = false;
    await act(async () => loaded.resolve(EMPTY_PROXY_STATE));
    await failed;
    expect(baseFetcher).not.toHaveBeenCalled();
    current = true;
    await send('https://linux.do/posts/1.json', { method: 'PUT', body: 'raw=fixture' });
    expect(baseFetcher).toHaveBeenCalledTimes(1);
    const init = baseFetcher.mock.calls[0]?.[1];
    expect(Object.getOwnPropertySymbols(init ?? {}).map(String)).not.toContain('Symbol(wz.requestBeforeSend)');
  });

  beforeEach(resetProxyMocks);

  it('suspends DoH under VPN at startup and resumes the saved endpoint without overwriting it', async () => {
    mockLoadNetworkProxyState.mockResolvedValue(DOH_STATE);
    mockSystemNetwork.mockResolvedValue('vpn');
    const hook = await renderProxyRuntimeUntil('disabled');
    const { networkReads, readCurrentNetworkProxyStatus } = hook.result.current;
    expect(mockApplyNetworkProxy.mock.calls).toEqual([[null]]);
    expect(hook.result.current.proxyState).toEqual(DOH_STATE);
    expect(hook.result.current.summary).toContain('VPN');
    expect(readCurrentNetworkProxyStatus()).toEqual({ mode: 'system', applyKind: 'disabled', blockMessage: '' });
    expect(networkReads.allowWebViewFallback(dohUrl, 'transport')).toBe(true);
    const viaVpn = await networkReads.signal();
    await changeSystemNetwork('vpn');
    expect(viaVpn.aborted).toBe(false);
    await changeSystemNetwork('wifi');
    expect(viaVpn.aborted).toBe(true);
    expect(readCurrentNetworkProxyStatus()).toEqual({ mode: 'doh', applyKind: 'applied', blockMessage: '' });
    expect(networkReads.allowWebViewFallback(dohUrl, 'transport')).toBe(false);
    const encrypted = await networkReads.signal();
    await changeSystemNetwork('vpn');
    expect(encrypted.aborted).toBe(true);
    expect(mockApplyNetworkProxy.mock.calls).toEqual([[null], [{ protocol: 'doh', endpoint: dohUrl }], [null]]);
    expect(mockSaveNetworkProxyState).not.toHaveBeenCalled();
  });

  it('honors a forced resolver under VPN, then restores the latest selection when the VPN disconnects', async () => {
    mockLoadNetworkProxyState.mockResolvedValue(DOH_STATE);
    mockSystemNetwork.mockResolvedValue('vpn');
    const hook = await renderProxyRuntimeUntil('disabled');
    const { setNetworkMode } = hook.result.current;
    await actAndWait(() => setNetworkMode('doh', dohUrl, true));
    expect(mockSaveNetworkProxyState).toHaveBeenLastCalledWith({ ...DOH_STATE, forceDoh: true });
    expect(hook.result.current.effectiveMode).toBe('doh');
    await changeSystemNetwork('wifi');
    await changeSystemNetwork('vpn');
    expect(mockApplyNetworkProxy).toHaveBeenCalledTimes(2);
    await actAndWait(() => setNetworkMode('doh', dohUrl, false));
    expect(mockApplyNetworkProxy).toHaveBeenLastCalledWith(null);
    const next = 'https://next.example/';
    await actAndWait(() => setNetworkMode('doh', next));
    expect(mockApplyNetworkProxy).toHaveBeenCalledTimes(3);
    await changeSystemNetwork('cellular');
    expect(mockApplyNetworkProxy).toHaveBeenLastCalledWith({ protocol: 'doh', endpoint: next });
    await actAndWait(() => setNetworkMode('system'));
    await changeSystemNetwork('vpn');
    await changeSystemNetwork('wifi');
    expect(mockApplyNetworkProxy).toHaveBeenCalledTimes(5);
    expect(hook.result.current.proxyState.dohUrl).toBeUndefined();
  });

  it('starts on the latest VPN observation even when the first network read is still pending', async () => {
    mockLoadNetworkProxyState.mockResolvedValue(DOH_STATE);
    const old = deferred<string>();
    mockSystemNetwork.mockReturnValueOnce(old.promise);
    const hook = await renderProxyRuntime();
    try {
      await changeSystemNetwork('vpn');
      expect(hook.result.current.applyStatus).toBe('disabled');
      expect(mockApplyNetworkProxy.mock.calls).toEqual([[null]]);
    } finally {
      await act(async () => old.resolve('wifi'));
    }
    expect(mockApplyNetworkProxy.mock.calls).toEqual([[null]]);
    expect(hook.result.current.effectiveMode).toBe('system');
  });

  it('blocks after failed DoH restoration and can retry without discarding the VPN preference', async () => {
    mockLoadNetworkProxyState.mockResolvedValue(DOH_STATE);
    mockSystemNetwork.mockResolvedValue('vpn');
    const hook = await renderProxyRuntimeUntil('disabled');
    mockApplyNetworkProxy.mockRejectedValueOnce(new Error('restore failed'));
    await changeSystemNetwork('wifi');
    await expect(hook.result.current.ensureNetworkProxyReady()).rejects.toThrow('restore failed');
    expect(hook.result.current.effectiveMode).toBe('system');
    expect(hook.result.current.proxyState).toEqual(DOH_STATE);
    await actAndWait(() => hook.result.current.setNetworkMode('doh', dohUrl));
    expect(hook.result.current.effectiveMode).toBe('doh');
    expect(mockSaveNetworkProxyState).not.toHaveBeenCalled();
  });

  it('keeps requests blocked while a superseded VPN switch finishes and ignores stale network reads', async () => {
    mockLoadNetworkProxyState.mockResolvedValue(DOH_STATE);
    const hook = await renderProxyRuntimeUntil('applied');
    const stale = deferred<string>();
    mockSystemNetwork.mockReturnValueOnce(stale.promise);
    await changeSystemNetwork('wifi');
    const pending = deferred<void>();
    mockApplyNetworkProxy.mockReturnValueOnce(pending.promise);
    await changeSystemNetwork('vpn');
    expect(hook.result.current.applyStatus).toBe('applying');
    await changeSystemNetwork('wifi');
    await act(async () => stale.resolve('vpn'));
    expect(hook.result.current.readCurrentNetworkProxyStatus().blockMessage).toBeTruthy();
    await act(async () => pending.resolve());
    expect(mockApplyNetworkProxy.mock.calls.map(([route]) => route?.protocol)).toEqual(['doh', undefined, 'doh']);
    expect(hook.result.current.effectiveMode).toBe('doh');
    expect(hook.result.current.applyStatus).toBe('applied');
  });

  it('keeps an explicit app proxy in place when VPN connectivity changes', async () => {
    mockLoadNetworkProxyState.mockResolvedValue(proxyState(profileA));
    const hook = await renderProxyRuntimeUntil('applied');
    await changeSystemNetwork('vpn');
    await changeSystemNetwork('wifi');
    expect(hook.result.current.effectiveMode).toBe('proxy');
    expect(mockApplyNetworkProxy.mock.calls).toEqual([[profileA]]);
  });

  it('uses VPN priority and the saved force option for background notification requests', async () => {
    mockSystemNetwork.mockResolvedValue('vpn');
    mockLoadNetworkProxyState.mockResolvedValueOnce(DOH_STATE).mockResolvedValueOnce({ ...DOH_STATE, forceDoh: true });
    await expect(restoreProxyFromNotificationTask()).resolves.toBe('success');
    await expect(restoreProxyFromNotificationTask()).resolves.toBe('success');
    expect(mockApplyNetworkProxy.mock.calls).toEqual([[null], [{ protocol: 'doh', endpoint: dohUrl }]]);
  });

  it.each([
    ['nodeseek', 'round trip'],
    ['linuxdo', 'switch'],
    ['nodeseek', 'handshake failure'],
    ['linuxdo', 'handshake failure'],
    ['nodeseek', 'challenge'],
    ['linuxdo', 'challenge'],
    ['linuxdo', 'system failure'],
    ['nodeseek', 'system failure']
  ] as const)('keeps %s browser fallback tied to the original route and response on %s', async (site, scenario) => {
    const system = scenario === 'system failure';
    mockLoadNetworkProxyState.mockResolvedValue(system ? EMPTY_PROXY_STATE : DOH_STATE);
    const direct = deferred<Response>();
    const started = deferred<void>();
    const baseFetcher = async () => {
      started.resolve();
      return direct.promise;
    };
    const { result } = await renderHook(() => {
      const network = useNetworkProxyRuntime({ notify: jest.fn(), baseFetcher });
      const session = useSessionController({
        networkReads: network.networkReads,
        defaultFetcher: network.networkProxyFetcher,
        linuxDoBrowserWebViewRef: { current: null },
        nodeSeekBrowserWebViewRef: { current: null },
        refreshAnonymousUserAgent: async () => undefined,
        onSiteSessionEvent: () => true,
        commitLinuxDoWebViewUserAgent: jest.fn(),
        commitNodeSeekWebViewUserAgent: jest.fn(),
        forumSessionEpochsRef: { current: initialForumSessionEpochs },
        nodeSeekRecoveryThreshold: 1,
        notify: jest.fn()
      });
      return { session, network };
    });
    await waitFor(() => expect(result.current.network.applyStatus).toBe(system ? 'disabled' : 'applied'));
    const controller = new AbortController();
    const url = site === 'nodeseek' ? 'https://www.nodeseek.com/' : 'https://linux.do/session/current.json';
    let failure: unknown;
    const read = result.current.session
      .forumFetchWithWebViewFallback(
        url,
        withBrowserFetchIntent({ signal: controller.signal }, { owner: 'account', priority: 'background' })
      )
      .catch((error: unknown) => {
        failure = error;
      });
    try {
      await started.promise;
      if (scenario === 'switch' || scenario === 'round trip') {
        await actAndWait(() => result.current.network.setNetworkMode('system'));
        if (scenario === 'round trip') {
          await actAndWait(() => result.current.network.setNetworkMode('doh', dohUrl));
        }
      }
      await act(async () => {
        if (scenario === 'challenge') {
          direct.resolve(
            new Response('Challenge', {
              status: 403,
              headers: { 'cf-mitigated': 'challenge', 'Content-Type': 'text/html' }
            })
          );
        } else direct.reject(new TypeError('Network request failed'));
      });
      const pending = () =>
        result.current.session.hiddenBrowserFetchRequests[site === 'linuxdo' ? 'linuxDo' : 'nodeSeek'];
      await waitFor(() => expect(failure || pending()).toBeTruthy());
      expect(controller.signal.aborted).toBe(false);
      if (scenario === 'challenge' || system) {
        expect(pending()).toMatchObject({ url });
      } else {
        expect(pending()).toBeNull();
        expect(failure).toBeInstanceOf(Error);
      }
    } finally {
      await act(async () => {
        controller.abort();
        await read;
      });
    }
  });

  it('can edit the fallback proxy while the encrypted route is unavailable', async () => {
    mockLoadNetworkProxyState.mockResolvedValue(DOH_STATE);
    mockApplyNetworkProxy.mockRejectedValueOnce(new Error('DoH unavailable'));
    const hook = await renderProxyRuntimeUntil('failed');
    await actAndWait(() => hook.result.current.upsertProxyProfile(profileA));
    await actAndWait(() => hook.result.current.selectProxyProfile(profileA.id));
    expect(hook.result.current.applyStatus).toBe('failed');
    expect(mockApplyNetworkProxy).toHaveBeenCalledTimes(1);
    await actAndWait(() => hook.result.current.setNetworkMode('proxy'));
    expect(mockApplyNetworkProxy).toHaveBeenLastCalledWith(profileA);
    expect(hook.result.current.effectiveMode).toBe('proxy');
  });

  it('retries an unchanged failed resolver once without rewriting the saved route', async () => {
    mockLoadNetworkProxyState.mockResolvedValue(DOH_STATE);
    mockApplyNetworkProxy.mockRejectedValue(new Error('DoH unavailable'));
    const hook = await renderProxyRuntimeUntil('failed');
    await actAndWait(() =>
      expect(hook.result.current.setNetworkMode('doh', dohUrl)).rejects.toThrow('DoH unavailable')
    );
    expect(mockApplyNetworkProxy).toHaveBeenCalledTimes(2);
    expect(mockSaveNetworkProxyState).not.toHaveBeenCalled();
    expect(hook.result.current.applyStatus).toBe('failed');
  });

  it('does not reapply an unconfirmed route while rolling back a second failure', async () => {
    mockLoadNetworkProxyState.mockResolvedValue(DOH_STATE);
    mockApplyNetworkProxy
      .mockRejectedValueOnce(new Error('old failure'))
      .mockRejectedValueOnce(new Error('new failure'));
    const hook = await renderProxyRuntimeUntil('failed');
    await actAndWait(() =>
      expect(hook.result.current.setNetworkMode('doh', 'https://next.example/')).rejects.toThrow('new failure')
    );
    expect(mockApplyNetworkProxy).toHaveBeenCalledTimes(2);
    expect(hook.result.current.proxyState.dohUrl).toBe(dohUrl);
    expect(hook.result.current.applyError).toBe('new failure');
  });

  it('switches between encrypted DNS and an existing proxy without reusing the previous resolver', async () => {
    mockLoadNetworkProxyState.mockResolvedValue(proxyState(profileA));
    const hook = await renderProxyRuntimeUntil('applied');
    for (const endpoint of ['https://one.example/dns-query', 'https://two.example/dns-query']) {
      await actAndWait(() => hook.result.current.setNetworkMode('doh', endpoint));
      expect(mockApplyNetworkProxy).toHaveBeenLastCalledWith({ protocol: 'doh', endpoint });
      expect(hook.result.current.effectiveMode).toBe('doh');
      expect(hook.result.current.readCurrentNetworkProxyStatus().blockMessage).toBe('');
    }
    await actAndWait(() => hook.result.current.setNetworkMode('proxy'));
    expect(mockApplyNetworkProxy).toHaveBeenLastCalledWith(profileA);
    expect(hook.result.current.proxyState.dohUrl).toBeUndefined();
  });

  afterEach(() => {
    setDiagnosticWriter(null);
  });

  it('marks foreground account checks and reading reports at the actual transport', async () => {
    await withActiveAppState(async () => {
      const calls: { url: string; init?: RequestInit }[] = [];
      const actualFetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = String(input);
        calls.push({ url, init });
        if (url.endsWith('/session/current.json'))
          return new Response(JSON.stringify({ current_user: { username: 'alice' } }));
        if (url.endsWith('/session/csrf')) return new Response(JSON.stringify({ csrf: 'fixture' }));
        return new Response('');
      });
      try {
        const baseFetcher = withLinuxDoPresence((input, init) => fetch(input, init));
        const hook = await renderProxyRuntime({ baseFetcher });
        const fetcher = hook.result.current.networkProxyFetcher;
        await getLinuxDoCurrentUserIdentity({ fetcher });
        const send = createLinuxDoReadingSender({ fetcher, scope: () => 'alice', userAgent: () => 'fixture' });
        await send({ topicId: '12', topicTime: 1000, timings: { 1: 1000 } }, 'alice', new AbortController().signal);
        expect(calls.map(({ url }) => new URL(url).pathname)).toEqual([
          '/session/current.json',
          '/session/csrf',
          '/topics/timings'
        ]);
        expect(calls.map(({ init }) => new Headers(init?.headers).get('Discourse-Present'))).toEqual([
          'true',
          'true',
          'true'
        ]);
        expect(calls[2].init?.body).toBe('topic_id=12&topic_time=1000&timings%5B1%5D=1000');
      } finally {
        actualFetch.mockRestore();
      }
    });
  });

  it('uses the same presence rule for foreground notifications and omits it after backgrounding', async () => {
    await withActiveAppState(async () => {
      const dispatch = jsonFetcher(JSON.stringify({ notifications: [] }));
      const hook = await renderProxyRuntime({ baseFetcher: withLinuxDoPresence(dispatch) });
      const access = { identityKey: 'linuxdo:42', userId: '42', fetcher: hook.result.current.networkProxyFetcher };
      await linuxDoNotificationAdapter.listPage(access);
      AppState.currentState = 'background';
      await linuxDoNotificationAdapter.listPage(access);
      expect(dispatch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(['/notifications', '/notifications']);
      expect(dispatch.mock.calls.map(([, init]) => new Headers(init?.headers).get('Discourse-Present'))).toEqual([
        'true',
        null
      ]);
    });
  });

  it('decides presence after an already pending proxy setup completes', async () => {
    await withActiveAppState(async () => {
      const load = deferred<NetworkProxyState>();
      mockLoadNetworkProxyState.mockImplementationOnce(() => load.promise);
      const dispatch = jsonFetcher();
      const hook = await renderProxyRuntime({ baseFetcher: withLinuxDoPresence(dispatch) });
      const pending = hook.result.current.networkProxyFetcher('https://linux.do/latest.json', {
        headers: { 'X-Requested-With': 'XMLHttpRequest', 'Discourse-Present': 'true' }
      });
      expect(dispatch).not.toHaveBeenCalled();
      AppState.currentState = 'background';
      await actResolveAndWait(load, () => pending, EMPTY_PROXY_STATE);
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(new Headers(dispatch.mock.calls[0][1]?.headers).has('Discourse-Present')).toBe(false);
    });
  });

  it.each(['reset', 'add'] as const)(
    'preserves saved profiles when storage is readable again and the user chooses %s',
    async (action) => {
      let persisted: NetworkProxyState = proxyState(profileA);
      mockLoadNetworkProxyState
        .mockRejectedValueOnce(new Error('temporarily unavailable'))
        .mockImplementation(async () => persisted);
      mockSaveNetworkProxyState.mockImplementation(async (state) => {
        persisted = state;
        return state;
      });
      const hook = await renderProxyRuntimeUntil('failed');
      await expect(hook.result.current.ensureNetworkProxyReady()).rejects.toThrow('代理配置读取失败');

      await act(async () => {
        if (action === 'reset') await hook.result.current.setNetworkMode('system');
        else await hook.result.current.upsertProxyProfile(profileB);
      });

      expect(persisted).toEqual({
        enabled: action === 'add',
        activeId: profileA.id,
        profiles: action === 'add' ? [profileA, profileB] : [profileA]
      });
      expect(mockLoadNetworkProxyState).toHaveBeenCalledTimes(2);
      expect(mockApplyNetworkProxy.mock.calls).toEqual([[action === 'add' ? profileA : null]]);
      await expect(hook.result.current.ensureNetworkProxyReady()).resolves.toBeUndefined();
    }
  );

  it('uses the active App proxy when the background notification task runs in the same bridge', async () => {
    mockLoadNetworkProxyState.mockResolvedValueOnce(proxyState(profileA));
    await renderProxyRuntimeUntil('applied');

    await expect(restoreProxyFromNotificationTask()).resolves.toBe('success');

    expect(mockLoadNetworkProxyState).toHaveBeenCalledTimes(1);
    expect(mockApplyNetworkProxy.mock.calls).toEqual([[profileA]]);
  });

  it.each([
    {
      page: 'readable list',
      html:
        '<script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script>' +
        '<ul class="post-list"><li class="post-list-item"><a href="/post-42-1">A forum topic</a></li></ul>',
      status: 200,
      message: '可访问 · HTTP 200'
    },
    {
      page: 'site verification',
      html: '<html><title>NodeSeek | Security Check</title></html>',
      status: 403,
      message: '需网站验证 · HTTP 403'
    }
  ])('reports a NodeSeek $page from the current network', async ({ html, status, message }) => {
    const response = new Response(html, { status, headers: { 'Content-Type': 'text/html' } });
    await expect(
      checkForumConnectivity('nodeseek', async () => response, new AbortController().signal)
    ).resolves.toMatchObject({ message });
  });

  it('reports an ordinary Yaohuo login 401 after redirection without requiring site verification (LIVE-LOCAL-03)', async () => {
    const response = withResponseUrl(
      htmlResponse(yaohuoLoginWithTurnstile, { status: 401 }),
      'https://www.yaohuo.me/waplogin.aspx?siteid=1000'
    );
    await expect(
      checkForumConnectivity('yaohuo', async () => response, new AbortController().signal)
    ).resolves.toMatchObject({ message: '站点返回错误 · HTTP 401', failed: true });
  });

  it.each([true, false])('measures elapsed time across a wall-clock correction (reachable=%s)', async (reachable) => {
    let wallTime = 100_000;
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => wallTime);
    try {
      const result = await checkForumConnectivity(
        'nodeseek',
        async () => {
          wallTime -= 60_000;
          if (!reachable) throw new Error('offline');
          return new Response('ok');
        },
        new AbortController().signal
      );
      expect(result.failed).toBe(!reachable);
      expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    } finally {
      clock.mockRestore();
    }
  });

  it.each(['system', 'http', 'socks5'] as const)('tests the website through the confirmed %s route', async (mode) => {
    const proxy = { ...profileA, protocol: mode === 'http' ? ('http' as const) : ('socks5' as const) };
    mockLoadNetworkProxyState.mockResolvedValueOnce(proxyState(proxy, [proxy], mode !== 'system'));
    const applying = deferred<{ ok: boolean }>();
    mockApplyNetworkProxy.mockImplementationOnce(() => applying.promise);
    const baseFetcher = jsonFetcher('ok');
    const hook = await renderProxyRuntime({ baseFetcher });
    try {
      const test = checkForumConnectivity(
        'nodeseek',
        hook.result.current.networkProxyFetcher,
        new AbortController().signal
      );
      await waitFor(() => expect(mockApplyNetworkProxy).toHaveBeenCalledWith(mode === 'system' ? null : proxy));
      expect(baseFetcher).not.toHaveBeenCalled();
      await actResolveAndWait(
        applying,
        () => expect(test).resolves.toMatchObject({ failed: false, message: '可访问 · HTTP 200' }),
        { ok: true }
      );
      expect(baseFetcher).toHaveBeenCalledTimes(1);
      expect(baseFetcher.mock.calls[0][0]).toBe('https://www.nodeseek.com/');
    } finally {
      applying.resolve({ ok: true });
      await hook.unmount();
    }
  });

  it('restores the profiles read from recovered storage when applying the new mode fails', async () => {
    const saved = proxyState(profileA);
    mockLoadNetworkProxyState.mockRejectedValueOnce(new Error('temporarily unavailable')).mockResolvedValue(saved);
    const hook = await renderProxyRuntimeUntil('failed');
    mockApplyNetworkProxy.mockRejectedValueOnce(new Error('cannot restore system network'));

    await actAndWait(() =>
      expect(hook.result.current.setNetworkMode('system')).rejects.toThrow('cannot restore system network')
    );

    expect(mockSaveNetworkProxyState).toHaveBeenLastCalledWith(saved);
    expect(mockApplyNetworkProxy).toHaveBeenLastCalledWith(profileA);
    expect(hook.result.current.effectiveMode).toBe('proxy');
  });

  it.each(['succeeds', 'fails'] as const)(
    'waits for the dispatched background apply before installing the foreground profile when it %s',
    async (outcome) => {
      const headless = deferred<unknown>();
      mockLoadNetworkProxyState
        .mockResolvedValueOnce(proxyState(profileA, [profileA, profileB]))
        .mockResolvedValueOnce(proxyState(profileB, [profileA, profileB]));
      mockApplyNetworkProxy.mockReturnValueOnce(headless.promise);
      const background = restoreProxyFromNotificationTask();
      await waitFor(() => expect(mockApplyNetworkProxy).toHaveBeenCalledWith(profileA));
      const hook = await renderProxyRuntime();
      try {
        expect(mockApplyNetworkProxy.mock.calls).toEqual([[profileA]]);
        await act(async () => {
          if (outcome === 'succeeds') headless.resolve({ ok: true });
          else headless.reject(new Error('old headless profile failed'));
          await background;
        });
        expect(mockApplyNetworkProxy.mock.calls).toEqual([[profileA], [profileB]]);
        expect(hook.result.current.applyStatus).toBe('applied');
      } finally {
        await actResolveAndWait(headless, () => background.catch(() => undefined), { ok: true });
        await hook.unmount();
      }
    }
  );

  it('restores the saved proxy for a cold notification task without an App owner', async () => {
    mockLoadNetworkProxyState.mockResolvedValueOnce(proxyState(profileA));

    await expect(restoreProxyFromNotificationTask()).resolves.toBe('success');

    expect(mockLoadNetworkProxyState).toHaveBeenCalledTimes(1);
    expect(mockApplyNetworkProxy.mock.calls).toEqual([[profileA]]);
  });

  it.each(['mounted', 'retired'] as const)(
    'does not apply a stale headless snapshot when a %s App has already applied a new profile',
    async (owner) => {
      const previous = proxyState(profileA, [profileA], false);
      const started = deferred<void>();
      const saved = deferred<NetworkProxyState>();
      mockLoadNetworkProxyState
        .mockImplementationOnce(() => {
          started.resolve();
          return saved.promise;
        })
        .mockResolvedValue(previous);
      const run = restoreProxyFromNotificationTask();
      await started.promise;
      const hook = await renderProxyRuntime();
      try {
        await waitForProxyRuntime(hook, 'disabled');
        await act(() => hook.result.current.setNetworkMode('proxy'));
        expect(mockSaveNetworkProxyState).toHaveBeenCalledWith({ ...previous, enabled: true });
        expect(hook.result.current.applyStatus).toBe('applied');
        if (owner === 'retired') await hook.unmount();

        const settled =
          owner === 'retired' ? expect(run).rejects.toThrow('代理运行时已变化') : expect(run).resolves.toBe('success');
        saved.resolve(previous);
        await settled;
        expect(mockApplyNetworkProxy.mock.calls).toEqual([[null], [profileA]]);
      } finally {
        saved.resolve(previous);
        await run.catch(() => undefined);
      }
    }
  );

  it.each(['headless', 'mounted'] as const)(
    'keeps a %s notification task blocked after a proxy storage failure',
    async (owner) => {
      mockLoadNetworkProxyState.mockRejectedValueOnce(new Error('temporarily unavailable'));
      if (owner === 'mounted') await renderProxyRuntimeUntil('failed');

      await expect(restoreProxyFromNotificationTask()).rejects.toThrow(
        owner === 'headless' ? 'temporarily unavailable' : '代理配置读取失败'
      );
      expect(mockLoadNetworkProxyState).toHaveBeenCalledTimes(1);
      expect(mockApplyNetworkProxy).not.toHaveBeenCalled();
    }
  );

  it('keeps storage untouched and networking blocked while a saved configuration is still unavailable', async () => {
    mockLoadNetworkProxyState.mockRejectedValue(new Error('temporarily unavailable'));
    const hook = await renderProxyRuntimeUntil('failed');

    await act(async () => {
      await expect(hook.result.current.upsertProxyProfile(profileA)).rejects.toThrow('temporarily unavailable');
      await expect(hook.result.current.setNetworkMode('system')).rejects.toThrow('temporarily unavailable');
    });

    expectNoCalls({ mockSaveNetworkProxyState, mockApplyNetworkProxy });
    await expect(hook.result.current.ensureNetworkProxyReady()).rejects.toThrow('代理配置读取失败');
  });

  it('requires a new reset confirmation when the retry first reveals damaged network settings', async () => {
    const { InvalidSavedNetworkProxyStateError } = actualNetworkProxy();
    mockLoadNetworkProxyState
      .mockRejectedValueOnce(new Error('temporarily unavailable'))
      .mockRejectedValue(new InvalidSavedNetworkProxyStateError());
    const hook = await renderProxyRuntimeUntil('failed');
    expect(hook.result.current.canResetDamagedConfiguration).toBe(false);

    await actAndWait(() => expect(hook.result.current.setNetworkMode('system')).rejects.toThrow('已损坏'));
    expectNoCalls({ mockSaveNetworkProxyState, mockApplyNetworkProxy });
    expect(hook.result.current.canResetDamagedConfiguration).toBe(true);
    await expect(hook.result.current.ensureNetworkProxyReady()).rejects.toThrow('已损坏');

    await actAndWait(() => hook.result.current.setNetworkMode('system'));
    expect(mockSaveNetworkProxyState).toHaveBeenCalledWith(EMPTY_PROXY_STATE);
    expect(mockApplyNetworkProxy).toHaveBeenCalledWith(null);
  });

  it('requires an explicit reset before replacing a confirmed damaged proxy configuration', async () => {
    const read = jest.spyOn(SecureStore, 'getItemAsync').mockResolvedValue('{broken');
    mockLoadNetworkProxyState.mockImplementation(actualNetworkProxy().loadNetworkProxyState);
    const notify = jest.fn();
    try {
      const hook = await renderProxyRuntimeUntil('failed', { notify });
      await expect(hook.result.current.ensureNetworkProxyReady()).rejects.toThrow('代理配置读取失败');
      expect(notify).toHaveBeenCalledWith(expect.stringContaining('代理配置读取失败'));
      expect(hook.result.current.applyError).toContain('跟随系统');
      expect(hook.result.current.canResetDamagedConfiguration).toBe(true);

      await actAndWait(() =>
        expect(hook.result.current.upsertProxyProfile(profileA)).rejects.toThrow('代理配置已损坏')
      );
      expectNoCalls({ mockSaveNetworkProxyState, mockApplyNetworkProxy });

      await actAndWait(() => hook.result.current.setNetworkMode('system'));

      expect(mockSaveNetworkProxyState).toHaveBeenCalledWith(EMPTY_PROXY_STATE);
      expect(mockApplyNetworkProxy).toHaveBeenCalledWith(null);
      expect(hook.result.current.applyStatus).toBe('disabled');
      await expect(hook.result.current.ensureNetworkProxyReady()).resolves.toBeUndefined();
    } finally {
      read.mockRestore();
    }
  });

  it('blocks transport and native direct apply when the persisted active proxy is missing', async () => {
    const stored = jest
      .spyOn(SecureStore, 'getItemAsync')
      .mockResolvedValueOnce(JSON.stringify({ enabled: true, activeId: 'lost', profiles: [] }));
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'));
    mockLoadNetworkProxyState.mockImplementationOnce(actualNetworkProxy().loadNetworkProxyState);
    try {
      const hook = await renderProxyRuntimeUntil('failed');
      await expect(hook.result.current.networkProxyFetcher('https://example.invalid/private')).rejects.toThrow(
        '代理配置读取失败'
      );
      expectNoCalls({ mockApplyNetworkProxy, fetchSpy });
    } finally {
      stored.mockRestore();
      fetchSpy.mockRestore();
    }
  });

  it.each([
    ['releases an already-waiting request fail-closed when the saved proxy read times out', 'timeout'],
    ['releases a waiting request when its proxy runtime unmounts before storage settles', 'unmount'],
    ['rejects a waiting request when storage resolves after its proxy runtime unmounts', 'late read']
  ] as const)('%s', async (_title, outcome) => {
    const useDeadline = outcome !== 'late read';
    if (useDeadline) jest.useFakeTimers();
    const load = deferred<NetworkProxyState>();
    mockLoadNetworkProxyState.mockReturnValueOnce(load.promise);
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'));
    const { result, unmount } = await renderProxyRuntime();
    const reachDeadline = () => actAndWait(() => jest.advanceTimersByTimeAsync(3_000));

    try {
      const request = result.current.networkProxyFetcher('https://example.com/private');
      if (outcome === 'unmount') {
        const { state } = trackOutcome(request);
        await unmount();
        await reachDeadline();
        expect(state.settled).toBe(true);
      } else if (outcome === 'late read') {
        const rejection = expect(request).rejects.toThrow('代理运行时已结束');
        await unmount();
        load.resolve(EMPTY_PROXY_STATE);
        await rejection;
      } else {
        const rejection = expect(request).rejects.toThrow('超时');
        expect(result.current.loaded).toBe(false);
        expect(fetchSpy).not.toHaveBeenCalled();
        await reachDeadline();
        await rejection;
        expect(result.current.loaded).toBe(true);
        expect(result.current.applyStatus).toBe('failed');
      }
      expect(fetchSpy).not.toHaveBeenCalled();
      if (outcome !== 'timeout') return;

      await actAndWait(() => result.current.setNetworkMode('system'));
      expect(result.current.applyStatus).toBe('disabled');
      load.resolve(proxyState(profileA));
      await actAndWait(() => Promise.resolve());
      expect(result.current.proxyState).toEqual(EMPTY_PROXY_STATE);
      expect(result.current.applyStatus).toBe('disabled');
    } finally {
      load.resolve(EMPTY_PROXY_STATE);
      fetchSpy.mockRestore();
      if (useDeadline) jest.useRealTimers();
    }
  });

  it('keeps a slow native startup apply authoritative and serializes a newer reset behind it', async () => {
    jest.useFakeTimers();
    const startupApply = deferred<unknown>();
    mockLoadNetworkProxyState.mockResolvedValueOnce(proxyState(profileA));
    mockApplyNetworkProxy.mockImplementationOnce(() => startupApply.promise);
    const hook = await renderProxyRuntime();

    try {
      await actAndWait(() => jest.advanceTimersByTimeAsync(0));
      expect(hook.result.current.applyStatus).toBe('applying');

      await actAndWait(() => jest.advanceTimersByTimeAsync(5_000));
      expect(hook.result.current.applyStatus).toBe('applying');

      let reset!: Promise<void>;
      await act(async () => {
        reset = hook.result.current.setNetworkMode('system');
        await Promise.resolve();
      });
      expect(mockApplyNetworkProxy).toHaveBeenCalledTimes(1);

      await actResolveAndWait(startupApply, () => reset, { ok: true });
      expect(mockApplyNetworkProxy.mock.calls).toEqual([[profileA], [null]]);
      expect(hook.result.current.proxyState.enabled).toBe(false);
      expect(hook.result.current.applyStatus).toBe('disabled');
    } finally {
      startupApply.resolve({ ok: true });
      jest.useRealTimers();
    }
  });

  it('ignores a late startup apply failure after the runtime unmounts', async () => {
    const startupApply = deferred<unknown>();
    mockLoadNetworkProxyState.mockResolvedValueOnce(proxyState(profileA));
    mockApplyNetworkProxy.mockImplementationOnce(() => startupApply.promise);
    const notify = jest.fn();
    const hook = await renderProxyRuntime({ notify });
    await waitFor(() => expect(mockApplyNetworkProxy).toHaveBeenCalledWith(profileA));

    await hook.unmount();
    const rejection = expect(startupApply.promise).rejects.toThrow('late native failure');
    startupApply.reject(new Error('late native failure'));
    await rejection;
    await flushMicrotasks();

    expect(notify).not.toHaveBeenCalled();
  });

  it('serializes profile persistence and builds a later edit from the committed state', async () => {
    const firstSave = deferred<NetworkProxyState>();
    const secondSave = deferred<NetworkProxyState>();
    mockSaveNetworkProxyState
      .mockImplementationOnce(() => firstSave.promise)
      .mockImplementationOnce(() => secondSave.promise);
    const hook = await renderProxyRuntimeUntil('loaded');

    let firstTask!: Promise<void>;
    let secondTask!: Promise<void>;
    await act(async () => {
      firstTask = hook.result.current.upsertProxyProfile(profileA);
      await Promise.resolve();
    });
    await waitFor(() => expect(mockSaveNetworkProxyState).toHaveBeenCalledTimes(1));
    await act(async () => {
      secondTask = hook.result.current.upsertProxyProfile(profileB);
      await Promise.resolve();
    });

    expect(mockSaveNetworkProxyState).toHaveBeenCalledTimes(1);
    const firstState = mockSaveNetworkProxyState.mock.calls[0]?.[0];
    expect(firstState?.profiles.map((profile) => profile.id)).toEqual(['proxy-a']);

    await actResolveAndWait(firstSave, () => firstTask, firstState!);
    await waitFor(() => expect(mockSaveNetworkProxyState).toHaveBeenCalledTimes(2));
    const secondState = mockSaveNetworkProxyState.mock.calls[1]?.[0];
    expect(secondState?.profiles.map((profile) => profile.id)).toEqual(['proxy-a', 'proxy-b']);

    await actResolveAndWait(secondSave, () => secondTask, secondState!);
    await waitFor(() =>
      expect(hook.result.current.proxyState.profiles.map((profile) => profile.id)).toEqual(['proxy-a', 'proxy-b'])
    );
  });

  it('rolls back a failed save before dispatching a queued edit from the retained state', async () => {
    const saving = deferred<NetworkProxyState>();
    const failure = new Error('controlled profile save failure');
    const events: string[] = [];
    mockLoadNetworkProxyState.mockResolvedValue(proxyState(profileA));
    mockSaveNetworkProxyState
      .mockImplementationOnce(() => {
        events.push('first:save');
        return saving.promise;
      })
      .mockImplementationOnce(async (state) => {
        events.push('second:save');
        return state;
      });
    setDiagnosticWriter((event) => {
      if (
        event.area === 'proxy' &&
        event.operation === 'save' &&
        event.phase === 'finish' &&
        event.outcome === 'failure'
      )
        events.push('rollback:finished');
    });
    const hook = await renderProxyRuntimeUntil('applied');
    let first!: Promise<void>;
    let observed!: Promise<unknown>;
    let second!: Promise<void>;
    await act(async () => {
      first = hook.result.current.upsertProxyProfile({ ...profileA, host: 'uncommitted.proxy.example' });
      observed = first.catch((error: unknown) => {
        events.push('first:rejected');
        queueMicrotask(() => events.push('observer:microtask'));
        return error;
      });
      second = hook.result.current.upsertProxyProfile(profileB);
    });
    await waitFor(() => expect(mockSaveNetworkProxyState).toHaveBeenCalledTimes(1));
    await act(async () => {
      saving.reject(failure);
      await expect(observed).resolves.toBe(failure);
      await second;
    });

    expect(events).toEqual(['first:save', 'rollback:finished', 'first:rejected', 'observer:microtask', 'second:save']);
    const committed = mockSaveNetworkProxyState.mock.calls[1]?.[0];
    expect(committed?.profiles).toEqual([profileA, profileB]);
    expect(hook.result.current.proxyState).toEqual(committed);
    expect(mockApplyNetworkProxy).toHaveBeenCalledTimes(1);
    expect(hook.result.current.applyStatus).toBe('applied');
  });

  it.each(['success', 'failure'])(
    'waits for an older native apply before applying the newly selected profile (older result: %s)',
    async (olderResult) => {
      const firstApply = deferred<unknown>();
      const secondApply = deferred<unknown>();
      mockLoadNetworkProxyState.mockResolvedValue(proxyState(profileA, [profileA, profileB]));
      mockApplyNetworkProxy
        .mockResolvedValueOnce({ ok: true })
        .mockImplementationOnce(() => firstApply.promise)
        .mockImplementationOnce(() => secondApply.promise);
      const notify = jest.fn();
      const baseFetcher = jsonFetcher();
      const hook = await renderProxyRuntime({ notify, baseFetcher });
      let editing: Promise<unknown> | undefined;
      let selection: Promise<void> | undefined;
      let request: Promise<unknown> | undefined;
      try {
        await waitForProxyRuntime(hook, 'applied');
        const readStatus = hook.result.current.readCurrentNetworkProxyStatus;
        await act(async () => {
          editing = hook.result.current
            .upsertProxyProfile({ ...profileA, host: 'older.proxy.example' })
            .catch((error: unknown) => error);
        });
        await waitFor(() => expect(mockApplyNetworkProxy).toHaveBeenCalledTimes(2));
        request = hook.result.current.networkProxyFetcher('https://example.invalid/changing-profile');
        await act(async () => {
          selection = hook.result.current.selectProxyProfile(profileB.id);
        });
        await waitFor(() => expect(mockSaveNetworkProxyState).toHaveBeenCalledTimes(2));
        expect(mockApplyNetworkProxy).toHaveBeenCalledTimes(2);
        await act(async () => {
          if (olderResult === 'success') firstApply.resolve({ ok: true });
          else firstApply.reject(new Error('superseded native apply failure'));
          await editing;
        });
        await waitFor(() => expect(mockApplyNetworkProxy).toHaveBeenCalledTimes(3));
        expect(mockApplyNetworkProxy.mock.calls[2]?.[0]).toEqual(profileB);
        await actAndWait(() => hook.result.current.upsertProxyProfile({ ...profileB, name: 'Renamed while applying' }));
        expect(hook.result.current.confirmedState?.activeId).toBe(profileA.id);
        const pendingApply = {
          status: hook.result.current.applyStatus,
          error: hook.result.current.applyError,
          loaded: hook.result.current.loaded
        };

        expect(readStatus()).toEqual({
          mode: 'proxy',
          applyKind: 'applying',
          blockMessage: hook.result.current.webViewBlockMessage
        });
        expect(readStatus().blockMessage).not.toBe('');
        expect(baseFetcher).not.toHaveBeenCalled();
        await actResolveAndWait(secondApply, () => Promise.all([selection, request]), { ok: true });
        expect(pendingApply).toEqual({ status: 'applying', error: '', loaded: true });
        await waitForProxyRuntime(hook, 'applied');
        expect(hook.result.current.confirmedState).toEqual(hook.result.current.proxyState);
        expect(readStatus()).toEqual({ mode: 'proxy', applyKind: 'applied', blockMessage: '' });
        expect(baseFetcher).toHaveBeenCalledTimes(1);
        expect(notify).not.toHaveBeenCalled();
      } finally {
        await act(async () => {
          firstApply.resolve({ ok: true });
          secondApply.resolve({ ok: true });
          await Promise.allSettled([editing, selection, request]);
        });
        await hook.unmount();
      }
    }
  );

  it('preserves the proxy readiness gate while using the read-only native cookie jar', async () => {
    const apply = deferred<unknown>();
    mockLoadNetworkProxyState.mockResolvedValue(proxyState(profileA));
    mockApplyNetworkProxy.mockImplementationOnce(() => apply.promise);
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'));
    const hook = await renderProxyRuntime();
    await waitFor(() => expect(mockApplyNetworkProxy).toHaveBeenCalledWith(profileA));

    const request = fetchWithTimeout(
      'https://example.com/private',
      {
        method: 'POST',
        credentials: 'include',
        headers: { Cookie: 'session=explicit' },
        body: 'payload'
      },
      {
        fetcher: hook.result.current.networkProxyFetcher,
        timeoutMs: 0
      }
    );
    await flushMicrotasks();

    expect(fetchSpy).not.toHaveBeenCalled();

    await actResolveAndWait(apply, () => request, { ok: true });

    expect(fetchSpy).toHaveBeenCalledWith(
      'https://example.com/private',
      expect.objectContaining({
        method: 'POST',
        credentials: 'include',
        headers: { Cookie: 'session=explicit' },
        body: 'payload',
        signal: expect.any(AbortSignal)
      })
    );
    fetchSpy.mockRestore();
  });

  it('classifies native content reads without exposing health probes to rotation cancellation', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'));
    try {
      const hook = await renderProxyRuntimeUntil('loaded');

      await hook.result.current.networkProxyFetcher(
        'https://www.nodeseek.com/post-1-1',
        withBrowserFetchIntent({}, { owner: 'topic', priority: 'foreground' })
      );
      await hook.result.current.networkProxyFetcher(
        'https://www.nodeseek.com/api/account/status',
        withBrowserFetchIntent({}, { owner: 'account', priority: 'background' })
      );

      const contentHeaders = new Headers(fetchSpy.mock.calls[0]?.[1]?.headers);
      const healthHeaders = new Headers(fetchSpy.mock.calls[1]?.[1]?.headers);
      expect(contentHeaders.get('X-WZ-Forum-Read-Source')).toBe('nodeseek');
      expect(contentHeaders.get('X-WZ-Forum-Read-Cancel-Class')).toBe('content');
      expect(healthHeaders.get('X-WZ-Forum-Read-Source')).toBe('nodeseek');
      expect(healthHeaders.get('X-WZ-Forum-Read-Cancel-Class')).toBe('health');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('does not apply a selected profile before its persistence succeeds', async () => {
    const save = deferred<NetworkProxyState>();
    mockLoadNetworkProxyState.mockResolvedValue(proxyState(profileA, [profileA, profileB]));
    mockSaveNetworkProxyState.mockImplementationOnce(() => save.promise);
    const hook = await renderProxyRuntimeUntil('applied');
    expect(mockApplyNetworkProxy).toHaveBeenCalledTimes(1);

    let selection!: Promise<void>;
    await act(async () => {
      selection = hook.result.current.selectProxyProfile(profileB.id);
      await Promise.resolve();
    });
    await waitFor(() => expect(mockSaveNetworkProxyState).toHaveBeenCalledTimes(1));

    expect(mockApplyNetworkProxy).toHaveBeenCalledTimes(1);
    await actRejectAndWait(
      save,
      () => expect(selection).rejects.toThrow('SecureStore write failed'),
      new Error('SecureStore write failed')
    );
    expect(hook.result.current.proxyState.activeId).toBe(profileA.id);
    expect(hook.result.current.applyStatus).toBe('applied');
    expect(mockApplyNetworkProxy).toHaveBeenCalledTimes(1);
  });

  it('keeps an enabled proxy usable when an unchanged profile is saved', async () => {
    const recordedEvents = captureDiagnosticEvents();
    mockLoadNetworkProxyState.mockResolvedValue(proxyState(profileA));
    const hook = await renderProxyRuntimeUntil('applied');

    await actAndWait(() => hook.result.current.upsertProxyProfile(profileA));

    expect(hook.result.current.applyStatus).toBe('applied');
    await expect(hook.result.current.ensureNetworkProxyReady()).resolves.toBeUndefined();
    expect(mockApplyNetworkProxy).toHaveBeenCalledTimes(1);

    const loadEvents = recordedEvents.filter((event) => event.operation === 'load');
    expect(loadEvents).toEqual([
      expect.objectContaining({ area: 'proxy', phase: 'intent' }),
      expect.objectContaining({ phase: 'persist', store: 'secure-store', hasProxy: true, isEnabled: true }),
      expect.objectContaining({ phase: 'finish', outcome: 'success', hasProxy: true, isEnabled: true })
    ]);
    expect(JSON.stringify(recordedEvents)).not.toMatch(/proxy-a|a\.proxy\.example|"A"|8080/);
  });

  it.each([true, false])(
    'keeps confirmed names and equivalent selections current without restarting (enabled: %s)',
    async (enabled) => {
      mockLoadNetworkProxyState.mockResolvedValue(proxyState(profileA, [profileA, alternate], enabled));
      const status = enabled ? 'applied' : 'disabled';
      const hook = await renderProxyRuntimeUntil(status);

      const renamed = { ...profileA, name: 'Renamed' };
      await actAndWait(() => hook.result.current.upsertProxyProfile(renamed));
      expect(mockSaveNetworkProxyState).toHaveBeenCalledWith(proxyState(renamed, [renamed, alternate], enabled));
      expect(hook.result.current.confirmedState?.profiles[0]).toEqual(renamed);

      await actAndWait(() => hook.result.current.selectProxyProfile(alternate.id));
      expect(hook.result.current.confirmedState?.activeId).toBe(alternate.id);
      expect(mockApplyNetworkProxy).toHaveBeenCalledTimes(1);
      expect(hook.result.current.applyStatus).toBe(status);
    }
  );

  it('settles rapid enable then disable commands in order', async () => {
    const events: DiagnosticEvent[] = [];
    const commandOrder: string[] = [];
    setDiagnosticWriter((event) => {
      events.push(event);
      if (event.operation === 'set-mode' && event.phase === 'intent')
        commandOrder.push(event.isEnabled ? 'enable:start' : 'disable:start');
    });
    mockLoadNetworkProxyState.mockResolvedValue(EMPTY_PROXY_STATE);
    const hook = await renderProxyRuntimeUntil('disabled');
    await actAndWait(() => hook.result.current.upsertProxyProfile(profileA));

    let enable!: Promise<void>;
    let disable!: Promise<void>;
    let observed!: Promise<void>;
    await act(async () => {
      enable = hook.result.current.setNetworkMode('proxy');
      observed = enable.then(() => {
        commandOrder.push('enable:done');
        queueMicrotask(() => commandOrder.push('observer:microtask'));
      });
      disable = hook.result.current.setNetworkMode('system');
      await Promise.resolve();
    });
    await waitFor(() => expect(mockApplyNetworkProxy).toHaveBeenCalledTimes(3));
    await Promise.all([enable, disable, observed]);
    expect(commandOrder).toEqual(['enable:start', 'enable:done', 'observer:microtask', 'disable:start']);

    expect(hook.result.current.proxyState.enabled).toBe(false);
    expect(hook.result.current.applyStatus).toBe('disabled');
    expect(mockApplyNetworkProxy.mock.calls).toEqual([[null], [profileA], [null]]);

    const enableTraceId = events.find(
      (event) => event.operation === 'set-mode' && event.phase === 'intent' && event.isEnabled === true
    )?.traceId;
    const enableEvents = events.filter((event) => event.traceId === enableTraceId);
    const persistIndex = enableEvents.findIndex((event) => event.phase === 'persist');
    const nativeApplyIndex = enableEvents.findIndex(
      (event) => event.phase === 'apply' && event.channel === 'native' && event.state === 'start'
    );
    const finishIndex = enableEvents.findIndex((event) => event.phase === 'finish');
    expect(enableTraceId).toEqual(expect.any(String));
    expect(persistIndex).toBeLessThan(nativeApplyIndex);
    expect(nativeApplyIndex).toBeLessThan(finishIndex);
    expect(enableEvents[finishIndex]).toEqual(expect.objectContaining({ outcome: 'success', state: 'applied' }));
  });

  it('does not roll back a newer selected proxy when enabling the original proxy fails', async () => {
    const originalApply = deferred<unknown>();
    mockLoadNetworkProxyState.mockResolvedValue(proxyState(profileA, [profileA, profileB], false));
    mockApplyNetworkProxy.mockResolvedValueOnce({ ok: true }).mockReturnValueOnce(originalApply.promise);
    const hook = await renderProxyRuntime();
    try {
      await waitForProxyRuntime(hook, 'disabled');
      const launched: Promise<unknown>[] = [];
      await act(async () => {
        launched.push(hook.result.current.setNetworkMode('proxy').catch((error: unknown) => error));
      });
      await waitFor(() => expect(mockApplyNetworkProxy).toHaveBeenCalledWith(profileA));
      await act(async () => {
        launched.push(hook.result.current.selectProxyProfile(profileB.id));
      });
      await waitFor(() => expect(hook.result.current.proxyState.activeId).toBe(profileB.id));
      await actRejectAndWait(originalApply, () => Promise.all(launched), new Error('Original proxy unavailable'));
      expect(hook.result.current.proxyState).toMatchObject({ activeId: profileB.id, enabled: true });
      expect(mockApplyNetworkProxy.mock.calls).toEqual([[null], [profileA], [profileB]]);
    } finally {
      originalApply.resolve({ ok: true });
      await hook.unmount();
    }
  });

  it('keeps the saved mode and permits retry when both native apply and rollback fail', async () => {
    mockLoadNetworkProxyState.mockResolvedValue(proxyState(profileA));
    const hook = await renderProxyRuntimeUntil('applied');
    mockApplyNetworkProxy
      .mockRejectedValueOnce(new Error('native disable failed'))
      .mockRejectedValueOnce(new Error('native rollback failed'));

    await actAndWait(() =>
      expect(hook.result.current.setNetworkMode('system')).rejects.toThrow('native disable failed')
    );

    expect(hook.result.current.proxyState.enabled).toBe(true);
    expect(hook.result.current.applyStatus).toBe('failed');
    await expect(hook.result.current.ensureNetworkProxyReady()).rejects.toThrow('native rollback failed');
    await actAndWait(() => hook.result.current.setNetworkMode('proxy'));
    expect(hook.result.current.proxyState.enabled).toBe(true);
    expect(hook.result.current.applyStatus).toBe('applied');
    expect(mockApplyNetworkProxy).toHaveBeenLastCalledWith(profileA);
  });

  it.each(['success', 'failure'] as const)(
    'waits for a newer proxy disable after the previous apply completes with eventual %s',
    async (outcome) => {
      mockLoadNetworkProxyState.mockResolvedValue(proxyState(profileA, [profileA, profileB]));
      const baseFetcher = jsonFetcher();
      const hook = await renderProxyRuntimeUntil('applied', { baseFetcher });
      const previousApply = deferred<unknown>();
      const latestApply = deferred<unknown>();
      mockApplyNetworkProxy.mockReturnValueOnce(previousApply.promise).mockReturnValueOnce(latestApply.promise);
      if (outcome === 'failure') mockApplyNetworkProxy.mockRejectedValueOnce(new Error('latest apply failed'));
      let selection: Promise<void> | undefined;
      let disable: Promise<void> | undefined;
      let request: Promise<Response> | undefined;
      try {
        await act(async () => {
          selection = hook.result.current.selectProxyProfile(profileB.id);
        });
        await waitFor(() => expect(mockApplyNetworkProxy).toHaveBeenCalledTimes(2));
        request = hook.result.current.networkProxyFetcher('https://example.invalid/feed');
        const { state } = trackOutcome(request);
        await act(async () => {
          disable = hook.result.current.setNetworkMode('system');
          void disable.catch(() => undefined);
        });
        await waitFor(() => expect(hook.result.current.proxyState.enabled).toBe(false));
        await act(async () => previousApply.resolve({ ok: true }));
        await waitFor(() => expect(mockApplyNetworkProxy).toHaveBeenCalledTimes(3));
        expect(state.settled).toBe(false);
        expect(baseFetcher).not.toHaveBeenCalled();
        if (outcome === 'failure') {
          await act(async () => latestApply.reject(new Error('latest apply failed')));
          await expect(request).rejects.toThrow('latest apply failed');
          await expect(disable).rejects.toThrow('latest apply failed');
          expect(baseFetcher).not.toHaveBeenCalled();
        } else {
          await act(async () => latestApply.resolve({ ok: true }));
          await expect(request).resolves.toBeInstanceOf(Response);
          await disable;
          expect(baseFetcher).toHaveBeenCalledTimes(1);
        }
      } finally {
        await act(async () => {
          previousApply.resolve({ ok: true });
          latestApply.resolve({ ok: true });
          await Promise.allSettled([selection, disable, request]);
        });
        await hook.unmount();
      }
    }
  );
});

function pendingBootstrap() {
  const loading = deferred<NetworkProxyState>();
  const applying = deferred<unknown>();
  mockLoadNetworkProxyState.mockReturnValue(loading.promise);
  mockApplyNetworkProxy.mockReturnValue(applying.promise);
  return { loading, applying };
}

function replayedRequest() {
  const { loading, applying } = pendingBootstrap();
  const notify = jest.fn();
  const baseFetcher = jsonFetcher();
  const trackedStates: { outcome: string }[] = [];
  const requests: Promise<unknown>[] = [];
  function useTrackedRequest(fetcher: Fetcher) {
    useEffect(() => {
      const { state, tracked } = trackOutcome(fetcher('https://example.invalid/owned'));
      trackedStates.push(state);
      requests.push(tracked);
    }, [fetcher]);
  }
  function Owner() {
    const runtime = useNetworkProxyRuntime({ notify, baseFetcher });
    useTrackedRequest(runtime.networkProxyFetcher);
    return null;
  }
  function Consumer({ fetcher }: { fetcher: Fetcher }) {
    useTrackedRequest(fetcher);
    return null;
  }
  function Parent() {
    const runtime = useNetworkProxyRuntime({ notify, baseFetcher });
    return <Consumer fetcher={runtime.networkProxyFetcher} />;
  }
  const root = createRoot({ isStrictMode: true });
  async function dispose() {
    await act(async () => {
      loading.resolve(EMPTY_PROXY_STATE);
      applying.resolve({ ok: true });
      await Promise.allSettled(requests);
    });
    await act(() => root.unmount());
  }
  function applyAndFinish() {
    return actResolveAndWait(applying, () => requests[1], { ok: true });
  }
  return { loading, baseFetcher, trackedStates, root, Owner, Parent, applyAndFinish, dispose };
}

describe('network proxy lifetime ownership', () => {
  beforeEach(resetProxyMocks);

  it('lets a layout request wait for the persisted proxy before passive effects run', async () => {
    const react = jest.requireActual<typeof import('react')>('react');
    const usePassiveEffect = react.useEffect;
    const pending: (() => void)[] = [];
    let inRuntime = false;
    const effect = jest.spyOn(react, 'useEffect').mockImplementation((setup, deps) => {
      if (!inRuntime) return usePassiveEffect(setup, deps);
      return usePassiveEffect(() => {
        let cleanup: ReturnType<typeof setup>;
        pending.push(() => {
          cleanup = setup();
        });
        return () => {
          cleanup?.();
        };
      }, deps);
    });
    const loaded = deferred<NetworkProxyState>();
    const baseFetcher = jsonFetcher('ready');
    mockLoadNetworkProxyState.mockReturnValue(loaded.promise);
    const hook = await renderHook(() => {
      inRuntime = true;
      const runtime = useNetworkProxyRuntime({ notify: jest.fn(), baseFetcher });
      inRuntime = false;
      return runtime;
    });
    const request = hook.result.current.networkProxyFetcher('https://example.invalid/first');
    try {
      await flushMicrotasks();
      expect(mockLoadNetworkProxyState).toHaveBeenCalledTimes(1);
      expect(baseFetcher).not.toHaveBeenCalled();
    } finally {
      await act(async () => {
        pending.forEach((run) => run());
        loaded.resolve(EMPTY_PROXY_STATE);
        await request;
      });
      effect.mockRestore();
      await hook.unmount();
    }
    expect(baseFetcher).toHaveBeenCalledTimes(1);
  });

  it('keeps one bootstrap read deadline when the current StrictMode observer adopts it', async () => {
    jest.useFakeTimers();
    const loading = deferred<NetworkProxyState>();
    mockLoadNetworkProxyState.mockReturnValue(loading.promise);
    const notify = jest.fn();
    const baseFetcher = jsonFetcher();
    const requests: Promise<unknown>[] = [];
    const failures: unknown[] = [];
    function Harness() {
      const runtime = useNetworkProxyRuntime({ notify, baseFetcher });
      useEffect(() => {
        requests.push(
          runtime.networkProxyFetcher('https://example.invalid/owned').catch((error) => {
            failures.push(error);
          })
        );
      }, [runtime.networkProxyFetcher]);
      return null;
    }
    const root = createRoot({ isStrictMode: true });
    try {
      await act(() => root.render(<Harness />));
      expect(requests).toHaveLength(2);
      expect(mockLoadNetworkProxyState).toHaveBeenCalledTimes(1);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(3_000);
        await Promise.allSettled(requests);
      });
      expect(failures).toHaveLength(2);
      expect(failures[0]).toMatchObject({ message: '代理运行时已结束' });
      expect(failures[1]).toMatchObject({ message: expect.stringContaining('代理配置读取超时') });
      expect(notify).toHaveBeenCalledTimes(1);
      expectNoCalls({ mockApplyNetworkProxy, baseFetcher });
    } finally {
      try {
        await actResolveAndWait(loading, () => Promise.allSettled(requests), EMPTY_PROXY_STATE);
        await act(() => root.unmount());
      } finally {
        jest.useRealTimers();
      }
    }
  });

  it('retires an owned waiter while the physical native startup apply is still pending', async () => {
    const applying = deferred<unknown>();
    mockLoadNetworkProxyState.mockResolvedValue(proxyState(profileA));
    mockApplyNetworkProxy.mockReturnValueOnce(applying.promise);
    const baseFetcher = jsonFetcher();
    const hook = await renderProxyRuntime({ baseFetcher });
    let request: Promise<unknown> | undefined;
    try {
      await waitFor(() => expect(mockApplyNetworkProxy).toHaveBeenCalledTimes(1));
      const tracked = trackOutcome(hook.result.current.networkProxyFetcher('https://example.invalid/owned'));
      request = tracked.tracked;
      await hook.unmount();
      await act(flushMicrotasks);
      expect(tracked.state.outcome).toBe('rejected');
      expect(baseFetcher).not.toHaveBeenCalled();
    } finally {
      await actResolveAndWait(applying, () => Promise.allSettled([request]), { ok: true });
      await hook.unmount();
    }
  });

  it('binds the replayed effect waiter to its new storage and apply lifetime', async () => {
    const { loading, baseFetcher, trackedStates, root, Owner, applyAndFinish, dispose } = replayedRequest();
    try {
      await act(() => root.render(<Owner />));
      expect(trackedStates).toHaveLength(2);
      await act(flushMicrotasks);
      expect(trackedStates.map((item) => item.outcome)).toEqual(['rejected', 'pending']);
      expect(baseFetcher).not.toHaveBeenCalled();
      await act(async () => loading.resolve(EMPTY_PROXY_STATE));
      await waitFor(() => expect(mockApplyNetworkProxy).toHaveBeenCalledTimes(1));
      expect(trackedStates.map((item) => item.outcome)).toEqual(['rejected', 'pending']);
      expect(baseFetcher).not.toHaveBeenCalled();
      await applyAndFinish();
      expect(trackedStates.map((item) => item.outcome)).toEqual(['rejected', 'resolved']);
      expect(baseFetcher).toHaveBeenCalledTimes(1);
    } finally {
      await dispose();
    }
  });

  async function retireDuringSave(queuedEdit?: NetworkProxyProfile) {
    const saving = deferred<NetworkProxyState>();
    const notify = jest.fn();
    const hook = await renderProxyRuntime(queuedEdit ? {} : { notify });
    const tasks: Promise<void>[] = [];
    const edit = (profile: NetworkProxyProfile) =>
      act(async () => {
        tasks.push(hook.result.current.upsertProxyProfile(profile));
      });
    let persisted: NetworkProxyState | undefined;
    const finishSave = (state: NetworkProxyState) => actResolveAndWait(saving, () => Promise.allSettled(tasks), state);
    try {
      await waitForProxyRuntime(hook, 'disabled');
      mockSaveNetworkProxyState.mockReturnValueOnce(saving.promise);
      await edit(profileA);
      await waitFor(() => expect(mockSaveNetworkProxyState).toHaveBeenCalledTimes(1));
      persisted = mockSaveNetworkProxyState.mock.calls[0][0];
      if (queuedEdit) await edit(queuedEdit);
      const appliedBeforeRetirement = mockApplyNetworkProxy.mock.calls.length;
      await hook.unmount();
      await finishSave(persisted);
      if (queuedEdit) expectCalledOnce({ mockSaveNetworkProxyState, mockApplyNetworkProxy });
      else {
        expect(mockApplyNetworkProxy).toHaveBeenCalledTimes(appliedBeforeRetirement);
        expect(notify).not.toHaveBeenCalled();
      }
    } finally {
      await finishSave(persisted ?? EMPTY_PROXY_STATE);
      await hook.unmount();
    }
  }

  it('does not enqueue native work from a durable save after its runtime is retired', () => retireDuringSave());

  it.each(['success', 'failure'] as const)(
    'waits for an older runtime durable %s before authorizing its replacement',
    async (commitOutcome) => {
      let disk: NetworkProxyState = proxyState(profileA, [profileA, profileB]);
      const saving = deferred<NetworkProxyState>();
      mockLoadNetworkProxyState.mockImplementation(async () => disk);
      mockSaveNetworkProxyState.mockImplementationOnce(() =>
        saving.promise.then((state) => {
          disk = state;
          return state;
        })
      );
      const first = await renderProxyRuntime();
      const baseFetcher = jsonFetcher();
      let replacement: ProxyRuntimeHook | undefined;
      let task: Promise<void> | undefined;
      let request: Promise<unknown> | undefined;
      let persisted: NetworkProxyState | undefined;
      try {
        await waitForProxyRuntime(first, 'applied');
        await act(async () => {
          task = first.result.current.selectProxyProfile(profileB.id);
        });
        await waitFor(() => expect(mockSaveNetworkProxyState).toHaveBeenCalledTimes(1));
        persisted = mockSaveNetworkProxyState.mock.calls[0][0];
        await first.unmount();
        replacement = await renderProxyRuntime({ baseFetcher });
        const tracked = trackOutcome(replacement.result.current.networkProxyFetcher('https://example.invalid/current'));
        request = tracked.tracked;
        await actAndWait(() => Promise.resolve());
        expect(tracked.state.outcome).toBe('pending');
        expect(baseFetcher).not.toHaveBeenCalled();
        const committed = persisted;
        await act(async () => {
          if (commitOutcome === 'success') saving.resolve(committed);
          else saving.reject(new Error('controlled durable write failure'));
          await Promise.allSettled([task, request]);
        });
        expect(replacement.result.current.proxyState.activeId).toBe(
          commitOutcome === 'success' ? profileB.id : profileA.id
        );
        expect(tracked.state.outcome).toBe('resolved');
        expect(baseFetcher).toHaveBeenCalledTimes(1);
      } finally {
        await actResolveAndWait(saving, () => Promise.allSettled([task, request]), persisted ?? disk);
        await first.unmount();
        await replacement?.unmount();
      }
    }
  );

  it('does not dispatch a queued edit after its runtime retires during the preceding durable save', () =>
    retireDuringSave(profileB));

  it('keeps a replacement gated behind an already dispatched native apply authority', async () => {
    const oldApply = deferred<unknown>();
    let nativeQueue: Promise<void> = Promise.resolve();
    const started: (NetworkRoute | null)[] = [];
    mockApplyNetworkProxy.mockImplementation((profile) => {
      const task = nativeQueue.then(async () => {
        started.push(profile);
        if (started.length === 1) await oldApply.promise;
        return { ok: true };
      });
      nativeQueue = task.then(() => undefined);
      return task;
    });
    mockLoadNetworkProxyState.mockResolvedValueOnce(proxyState(profileA)).mockResolvedValueOnce(proxyState(profileB));
    const first = await renderProxyRuntime();
    const baseFetcher = jsonFetcher();
    let replacement: ProxyRuntimeHook | undefined;
    let request: Promise<unknown> | undefined;
    let settled = false;
    try {
      await waitFor(() => expect(started).toEqual([profileA]));
      await first.unmount();
      replacement = await renderProxyRuntime({ baseFetcher });
      request = replacement.result.current.networkProxyFetcher('https://example.invalid/current').then(() => {
        settled = true;
      });
      await actAndWait(() => Promise.resolve());
      expect(settled).toBe(false);
      expect(started).toEqual([profileA]);
      expect(baseFetcher).not.toHaveBeenCalled();
      await actResolveAndWait(oldApply, () => request, { ok: true });
      expect(started).toEqual([profileA, profileB]);
      expect(settled).toBe(true);
    } finally {
      await actResolveAndWait(oldApply, () => Promise.allSettled([request, nativeQueue]), { ok: true });
      await first.unmount();
      await replacement?.unmount();
    }
  });
});

describe('network proxy child observer ownership', () => {
  beforeEach(resetProxyMocks);

  it('rebinds a child Query observer without retrying a retired proxy request', async () => {
    const { loading, applying } = pendingBootstrap();
    const client = createAppQueryClient();
    const notify = jest.fn();
    const baseFetcher = jsonFetcher('ready');
    let latest: { status: string; data: unknown; error: unknown } = { status: 'pending', data: undefined, error: null };
    function Consumer({ fetcher }: { fetcher: Fetcher }) {
      const query = useQuery({
        queryKey: ['network-lifetime-read'],
        queryFn: async ({ signal }) => {
          const currentRead = withRequestBeforeSend(fetcher, () => {
            if (signal.aborted) throw new RequestCanceledError();
          });
          const response = await fetchWithTimeout(
            'https://example.invalid/query',
            {},
            { fetcher: currentRead, signal }
          );
          return response.text();
        }
      });
      latest = { status: query.status, data: query.data, error: query.error };
      return null;
    }
    function Parent() {
      const runtime = useNetworkProxyRuntime({ notify, baseFetcher });
      return (
        <QueryClientProvider client={client}>
          <Consumer fetcher={runtime.networkProxyFetcher} />
        </QueryClientProvider>
      );
    }
    const root = createRoot({ isStrictMode: true });
    try {
      await act(() => root.render(<Parent />));
      expect(latest).toMatchObject({ status: 'pending', error: null });
      expect(baseFetcher).not.toHaveBeenCalled();
      await act(async () => loading.resolve(EMPTY_PROXY_STATE));
      await waitFor(() => expect(mockApplyNetworkProxy).toHaveBeenCalledTimes(1));
      expect(latest).toMatchObject({ status: 'pending', error: null });
      expect(baseFetcher).not.toHaveBeenCalled();
      await act(async () => applying.resolve({ ok: true }));
      await waitFor(() => expect(latest).toMatchObject({ status: 'success', data: 'ready', error: null }));
      expect(baseFetcher).toHaveBeenCalledTimes(1);
    } finally {
      try {
        await act(async () => {
          loading.resolve(EMPTY_PROXY_STATE);
          applying.resolve({ ok: true });
          root.unmount();
        });
      } finally {
        client.clear();
      }
    }
  });

  it('lets a replayed child await the parent runtime bootstrap', async () => {
    const { loading, baseFetcher, trackedStates, root, Parent, applyAndFinish, dispose } = replayedRequest();
    try {
      await act(() => root.render(<Parent />));
      expect(trackedStates.map((item) => item.outcome)).toEqual(['rejected', 'pending']);
      await act(async () => loading.resolve(EMPTY_PROXY_STATE));
      expect(baseFetcher).not.toHaveBeenCalled();
      await applyAndFinish();
      expect(trackedStates.map((item) => item.outcome)).toEqual(['rejected', 'resolved']);
      expect(baseFetcher).toHaveBeenCalledTimes(1);
    } finally {
      await dispose();
    }
  });
});

describe('network proxy upload transport handoff', () => {
  beforeEach(resetProxyMocks);

  afterEach(() => {
    setDiagnosticWriter(null);
    jest.useRealTimers();
  });

  function sendWhileWaitingForProxy(fetcher: Fetcher, timeoutMs: number) {
    return sendUpload('third-party', { fetcher, body: 'fixture', upload: { stallTimeoutMs: 10_000 }, timeoutMs });
  }

  function onSending(run: () => void) {
    return {
      onProgress: (event: UploadProgressEvent) => {
        if (event.phase === 'sending') run();
      },
      stallTimeoutMs: 4_000,
      responseTimeoutMs: 4_000
    };
  }

  it('hands off outer timeout to XHR on default transport, preserves credentials, and applies decorateTransport on linux.do uploads', async () => {
    jest.useFakeTimers();
    await withActiveAppState(async () => {
      const fakeXhr = installFakeXhr();
      const hook = await renderProxyRuntime({ decorateTransport: withLinuxDoPresence });
      try {
        await waitForProxyRuntime(hook, 'loaded');

        const { dispatchState, fetcher: guardedFetcher } = guardedRuntimeFetcher(hook);
        const progressEvents: UploadProgressEvent[] = [];
        const linuxDoUpload = sendUpload('linuxdo', {
          fetcher: guardedFetcher,
          headers: { 'X-Requested-With': 'XMLHttpRequest', 'X-CSRF-Token': 'csrf-fixture' },
          upload: { onProgress: (event) => progressEvents.push(event), stallTimeoutMs: 4_000, responseTimeoutMs: 4_000 }
        });

        await actAndWait(() => jest.advanceTimersByTimeAsync(0));
        expect(fakeXhr.xhrs).toHaveLength(1);
        const xhr = fakeXhr.xhrs[0];
        expect(dispatchState.mayHaveSent).toBe(true);
        expect(xhr.timeout).toBe(0);
        expect(xhr.responseType).toBe('text');
        expect(xhr.withCredentials).toBe(true);
        expect(xhr.requestHeaders[UPLOAD_SINGLE_SHOT_HEADER.toLowerCase()]).toBe('1');
        expect(xhr.requestHeaders['discourse-present']).toBe('true');
        expect(xhr.requestHeaders['x-csrf-token']).toBe('csrf-fixture');

        // Advance past outer fetchWithTimeout(2000ms) while upload makes steady progress.
        await act(async () => {
          await jest.advanceTimersByTimeAsync(1_500);
          xhr.emitUploadProgress(500, 1000);
          await jest.advanceTimersByTimeAsync(1_500);
          xhr.emitUploadProgress(1000, 1000);
          xhr.completeWith(200, '{"url":"/uploads/a.webp"}', 'https://linux.do/uploads.json');
        });

        const response = await linuxDoUpload;
        expect(response.status).toBe(200);
        expect(response.url).toBe('https://linux.do/uploads.json');
        expect(progressEvents.map((event) => event.phase)).toEqual([
          'sending',
          'uploading',
          'waiting-response',
          'receiving'
        ]);

        // Third-party upload with credentials: 'omit' sets withCredentials=false and skips Discourse-Present.
        const thirdPartyUpload = sendUpload('third-party', {
          fetcher: hook.result.current.networkProxyFetcher,
          headers: { 'X-API-Key': 'key-fixture' },
          body: 'img-bytes'
        });
        await actAndWait(() => jest.advanceTimersByTimeAsync(0));
        expect(fakeXhr.xhrs).toHaveLength(2);
        const thirdPartyXhr = fakeXhr.xhrs[1];
        expect(thirdPartyXhr.withCredentials).toBe(false);
        expect(thirdPartyXhr.requestHeaders['discourse-present']).toBeUndefined();
        expect(thirdPartyXhr.requestHeaders[UPLOAD_SINGLE_SHOT_HEADER.toLowerCase()]).toBe('1');
        thirdPartyXhr.completeWith(200, '{"data":"https://cdn.example/a.png"}', 'https://tc.qdqqd.com/uploadmt');
        await expect(thirdPartyUpload).resolves.toMatchObject({ status: 200, url: 'https://tc.qdqqd.com/uploadmt' });
      } finally {
        fakeXhr.restore();
        await hook.unmount();
      }
    });
  });

  it('keeps custom mock baseFetcher isolated from XHR, single-shot header, upload symbol, and timeout handoff', async () => {
    jest.useFakeTimers();
    const fakeXhr = installFakeXhr();
    const customBaseFetcher = jest.fn<Fetcher>(() => new Promise<Response>(() => {}));

    const hook = await renderProxyRuntime({
      baseFetcher: customBaseFetcher,
      decorateTransport: withLinuxDoPresence
    });
    try {
      await waitForProxyRuntime(hook, 'loaded');

      const request = sendUpload('linuxdo', {
        fetcher: hook.result.current.networkProxyFetcher,
        credentials: 'omit',
        body: 'fixture',
        upload: { stallTimeoutMs: 10_000, responseTimeoutMs: 10_000 },
        timeoutMs: 1_000
      });
      const assertion = expect(request).rejects.toBeInstanceOf(RequestTimeoutError);

      await actAndWait(() => jest.advanceTimersByTimeAsync(0));
      expect(customBaseFetcher).toHaveBeenCalledTimes(1);
      expect(fakeXhr.ctor).not.toHaveBeenCalled();

      const receivedInit = customBaseFetcher.mock.calls[0]?.[1];
      expect(Object.getOwnPropertySymbols(receivedInit ?? {}).map(String)).not.toContain('Symbol(wz.uploadTransport)');
      const headers = new Headers(receivedInit?.headers);
      expect(headers.has(UPLOAD_SINGLE_SHOT_HEADER)).toBe(false);
      expect(headers.has('Discourse-Present')).toBe(false);

      // Fixed fetchWithTimeout(1000ms) MUST still fire because custom baseFetcher never hands off timeout.
      await actAndWait(() => jest.advanceTimersByTimeAsync(1_000));
      await assertion;
    } finally {
      fakeXhr.restore();
      await hook.unmount();
    }
  });

  it('keeps uploads fail-closed at mayHaveSent=false when proxy readiness fails or times out before dispatch', async () => {
    jest.useFakeTimers();
    const fakeXhr = installFakeXhr();
    const load = deferred<NetworkProxyState>();
    mockLoadNetworkProxyState.mockReturnValueOnce(load.promise);
    const hook = await renderProxyRuntime();
    try {
      const { dispatchState, fetcher } = guardedRuntimeFetcher(hook);
      const request = sendWhileWaitingForProxy(fetcher, 1_000);
      const assertion = expect(request).rejects.toBeInstanceOf(RequestTimeoutError);

      await actAndWait(() => jest.advanceTimersByTimeAsync(1_000));
      await assertion;
      expect(dispatchState.mayHaveSent).toBe(false);
      expect(fakeXhr.ctor).not.toHaveBeenCalled();

      // Even after proxy load resolves late, the already-aborted upload must stay unsent.
      await actResolveAndWait(load, () => flushMicrotasks(), EMPTY_PROXY_STATE);
      expect(dispatchState.mayHaveSent).toBe(false);
      expect(fakeXhr.ctor).not.toHaveBeenCalled();
    } finally {
      load.resolve(EMPTY_PROXY_STATE);
      fakeXhr.restore();
      await hook.unmount();
    }
  });

  it('rejects an upload at mayHaveSent=false when proxy readiness fails closed', async () => {
    const fakeXhr = installFakeXhr();
    mockLoadNetworkProxyState.mockRejectedValueOnce(new Error('proxy storage unavailable'));
    const hook = await renderProxyRuntime();
    try {
      await waitForProxyRuntime(hook, 'failed');
      const { dispatchState, fetcher } = guardedRuntimeFetcher(hook);
      await expect(sendWhileWaitingForProxy(fetcher, 5_000)).rejects.toThrow('代理配置读取失败');
      expect(dispatchState.mayHaveSent).toBe(false);
      expect(fakeXhr.ctor).not.toHaveBeenCalled();
    } finally {
      fakeXhr.restore();
      await hook.unmount();
    }
  });

  it('defers mayHaveSent until immediately before xhr.send across sending abort, identity change, local prep throw, and post-send abort', async () => {
    await withActiveAppState(async () => {
      let throwInXhrCtor: Error | null = null;
      const fakeXhr = installFakeXhr(() => {
        if (throwInXhrCtor) throw throwInXhrCtor;
      });
      const hook = await renderProxyRuntime({ decorateTransport: withLinuxDoPresence });
      try {
        await waitForProxyRuntime(hook, 'loaded');

        // Case 1A: Synchronously abort inside onProgress('sending') -> xhr.send 0x, xhr.abort 0x, mayHaveSent=false, RequestCanceledError.
        {
          const controller = new AbortController();
          const { dispatchState, fetcher } = guardedRuntimeFetcher(hook);
          const request = sendUpload('linuxdo', {
            fetcher,
            signal: controller.signal,
            upload: onSending(() => controller.abort())
          });
          await expect(request).rejects.toBeInstanceOf(RequestCanceledError);
          expect(fakeXhr.xhrs).toHaveLength(1);
          expect(fakeXhr.xhrs[0]?.sendCount).toBe(0);
          expect(fakeXhr.xhrs[0]?.abortCount).toBe(0);
          expect(dispatchState.mayHaveSent).toBe(false);
        }

        // Case 1B: Mutate identity inside onProgress('sending') -> final beforeSend throws original identity error, xhr.send 0x, mayHaveSent=false.
        {
          let currentIdentity = 'alice';
          const identityError = new Error('账号状态已变化');
          const { dispatchState, fetcher } = guardedRuntimeFetcher(hook, () => {
            if (currentIdentity !== 'alice') throw identityError;
          });
          const request = sendUpload('linuxdo', {
            fetcher,
            upload: onSending(() => {
              currentIdentity = 'bob';
            })
          });
          await expect(request).rejects.toBe(identityError);
          expect(fakeXhr.xhrs).toHaveLength(2);
          expect(fakeXhr.xhrs[1]?.sendCount).toBe(0);
          expect(fakeXhr.xhrs[1]?.abortCount).toBe(0);
          expect(dispatchState.mayHaveSent).toBe(false);
        }

        // Case 1C: Abort AFTER xhr.send is called -> xhr.send 1x, xhr.abort 1x, mayHaveSent=true, RequestCanceledError.
        {
          const controller = new AbortController();
          const { dispatchState, fetcher } = guardedRuntimeFetcher(hook);
          const request = sendUpload('third-party', { fetcher, signal: controller.signal });
          await waitFor(() => expect(fakeXhr.xhrs).toHaveLength(3));
          expect(fakeXhr.xhrs[2]?.sendCount).toBe(1);
          expect(dispatchState.mayHaveSent).toBe(true);
          controller.abort();
          await expect(request).rejects.toBeInstanceOf(RequestCanceledError);
          expect(fakeXhr.xhrs[2]?.sendCount).toBe(1);
          expect(fakeXhr.xhrs[2]?.abortCount).toBe(1);
          expect(dispatchState.mayHaveSent).toBe(true);
        }

        // Local XHR prep failure keeps mayHaveSent=false, while sync throw inside xhr.send keeps mayHaveSent=true.
        {
          const prep = guardedRuntimeFetcher(hook);
          throwInXhrCtor = new Error('xhr init failed');
          await expect(sendUpload('third-party', { fetcher: prep.fetcher, upload: {} })).rejects.toBeInstanceOf(
            TypeError
          );
          throwInXhrCtor = null;
          expect(prep.dispatchState.mayHaveSent).toBe(false);

          const sendThrow = guardedRuntimeFetcher(hook);
          await expect(
            sendUpload('third-party', {
              fetcher: sendThrow.fetcher,
              upload: {
                onProgress: (event) => {
                  if (event.phase === 'sending') {
                    const current = fakeXhr.xhrs[fakeXhr.xhrs.length - 1];
                    if (current) current.throwOnSend = new Error('native send boom');
                  }
                }
              }
            })
          ).rejects.toBeInstanceOf(TypeError);
          expect(fakeXhr.xhrs).toHaveLength(4);
          expect(fakeXhr.xhrs[3]?.sendCount).toBe(1);
          expect(sendThrow.dispatchState.mayHaveSent).toBe(true);
        }

        // Preserves DIAGNOSTIC_REQUEST trace symbol through deferred prep so withLinuxDoPresence records transport stage.
        {
          const diagnosticEvents = captureDiagnosticEvents();
          const trace = beginDiagnosticTrace('media', 'image-upload', { source: 'linuxdo' });
          const { dispatchState, fetcher } = guardedRuntimeFetcher(hook);
          const tracedFetcher = withDiagnosticFetcher(trace, fetcher);
          try {
            const request = sendUpload('linuxdo', { fetcher: tracedFetcher });
            await waitFor(() => expect(fakeXhr.xhrs).toHaveLength(5));
            fakeXhr.xhrs[4]?.completeWith(200, '{"url":"/uploads/trace.webp"}', 'https://linux.do/uploads.json');
            await expect(request).resolves.toMatchObject({ status: 200 });
            expect(dispatchState.mayHaveSent).toBe(true);
            expect(
              diagnosticEvents.some(
                (event) =>
                  event.traceId === trace.traceId &&
                  event.phase === 'transport' &&
                  event.source === 'linuxdo' &&
                  event.state === 'applied' &&
                  event.hasDiscoursePresent === true
              )
            ).toBe(true);
          } finally {
            finishDiagnosticTrace(trace, 'success');
            setDiagnosticWriter(null);
          }
        }
      } finally {
        fakeXhr.restore();
        await hook.unmount();
      }
    });
  });
});
