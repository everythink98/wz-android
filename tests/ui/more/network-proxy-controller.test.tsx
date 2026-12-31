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
import { actRejectAndWait, actResolveAndWait, actAndWait, actStart } from '../../helpers/actAndWait';
import {
  beginDiagnosticTrace,
  finishDiagnosticTrace,
  setDiagnosticWriter,
  withDiagnosticFetcher
} from '@/platform/diagnostics/diagnostics';
import { useSessionController } from '@/features/account/useSessionController';
import { useNetworkProxyRuntime } from '@/platform/network/useNetworkProxyRuntime';
import {
  NETWORK_PROXY_STORAGE_KEY,
  type NativeNetworkProxyModule,
  type NetworkProxyProfile,
  type NetworkProxyState,
  type NetworkRoute
} from '@/platform/network/networkProxy';
import { withBrowserFetchIntent } from '@/platform/network/browserFetchIntent';
import {
  fetchWithTimeout,
  prepareRequestToSend,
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
import { recordUserInteraction } from '@/platform/activity/userPresence';
import { AppState, DeviceEventEmitter, NativeModules } from 'react-native';
import { isolateNetworkProxyModule } from '../account/isolateNetworkProxyModule';
import { linuxDoNotificationAdapter } from '@/sources/linuxdo/notifications';
import { createNotificationGateway } from '@/sources/notificationGateway';
import {
  beginAuthSurface,
  createAuthSurfaceRegistry,
  hasAuthSurfaceBarrierForSource
} from '@/domain/session/authSurfaceCoordinator';
import { expectCalledOnce, expectNoCalls } from '../checks';
import { privateConversationMessage } from '../../helpers/notificationFixtures';

const readStoredSettings = jest.fn<() => Promise<NetworkProxyState | string>>();
const writeStoredSettings = jest.fn<(state: NetworkProxyState) => Promise<void>>();
const applyProxy = jest.fn<NonNullable<NativeNetworkProxyModule['applyProxy']>>();
const systemNetworkType = jest.fn<() => Promise<string>>();
const awaitProxyWebView = jest.fn<() => Promise<boolean>>();

jest.mock('expo-task-manager', () => ({ isTaskDefined: () => false, defineTask: jest.fn() }));
jest.mock('expo-background-task', () => ({ BackgroundTaskResult: { Failed: 'failed', Success: 'success' } }));
jest.mock('@/platform/storage/readerDataStore', () => ({ withReaderSettings: jest.fn() }));

function restoreProxyFromNotificationTask() {
  const { runNotificationBackgroundTask } = jest.requireActual<typeof import('@/app/notificationBackgroundTask')>(
    '@/app/notificationBackgroundTask'
  );
  return runNotificationBackgroundTask(
    (task) => task(async () => createEmptyReaderData().settings),
    async ({ network }) => {
      await network.restoreProxy();
      return { status: 'success', delivered: 0, failedSources: 0 };
    }
  );
}

const deferred = <T,>() => Promise.withResolvers<T>();

const EMPTY_PROXY_STATE: NetworkProxyState = { enabled: false, activeId: null, profiles: [] };
const dohUrl = 'https://dns.example/';
const DOH_STATE = { ...EMPTY_PROXY_STATE, dohUrl };
const pendingWebView = () => Object.assign(new Error('still starting'), { code: 'E_WEBVIEW_PENDING' });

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

type ProxyRuntimeHook = RenderHookResult<ReturnType<typeof useNetworkProxyRuntime>, void>;
type ProxyRuntimeOptions = Partial<Parameters<typeof useNetworkProxyRuntime>[0]>;

function proxyState(
  active: NetworkProxyProfile,
  profiles: NetworkProxyProfile[] = [active],
  enabled = true
): NetworkProxyState {
  return { enabled, activeId: active.id, profiles };
}

let restoreNetworkModule: () => void;

beforeEach(() => {
  readStoredSettings.mockReset().mockResolvedValue(EMPTY_PROXY_STATE);
  writeStoredSettings.mockReset().mockResolvedValue(undefined);
  applyProxy.mockReset().mockResolvedValue({ ok: true });
  systemNetworkType.mockReset().mockResolvedValue('wifi');
  awaitProxyWebView.mockReset();
  jest.spyOn(SecureStore, 'getItemAsync').mockImplementation(async (key) => {
    expect(key).toBe(NETWORK_PROXY_STORAGE_KEY);
    const value = await readStoredSettings();
    return typeof value === 'string' ? value : JSON.stringify(value);
  });
  jest.spyOn(SecureStore, 'setItemAsync').mockImplementation((key, raw) => {
    expect(key).toBe(NETWORK_PROXY_STORAGE_KEY);
    return writeStoredSettings(JSON.parse(raw));
  });
  restoreNetworkModule = isolateNetworkProxyModule();
  NativeModules.NetworkProxyModule = {
    getDefaultWebViewUserAgent: NativeModules.NetworkProxyModule.getDefaultWebViewUserAgent,
    applyProxy,
    awaitProxyWebView,
    getSystemNetworkState: async () => ({ type: await systemNetworkType() })
  } satisfies NativeNetworkProxyModule;
});

afterEach(() => {
  restoreNetworkModule();
  jest.restoreAllMocks();
});

async function changeSystemNetwork(type: string) {
  systemNetworkType.mockResolvedValue(type);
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
    readStoredSettings.mockResolvedValue(proxyState(profileA));
    applyProxy.mockRejectedValueOnce(new Error('temporarily unavailable'));
    const hook = await renderProxyRuntimeUntil('failed');
    await act(() => hook.result.current.selectProxyProfile(profileA.id));
    expect(hook.result.current.applyStatus).toBe('applied');
    expect(applyProxy).toHaveBeenCalledTimes(2);
    expect(writeStoredSettings).not.toHaveBeenCalled();
  });

  it('retries an active proxy edit after native failure without writing the same settings twice', async () => {
    const edited = { ...profileA, host: 'retry.example' };
    readStoredSettings.mockResolvedValue(proxyState(profileA));
    const hook = await renderProxyRuntimeUntil('applied');
    applyProxy.mockRejectedValueOnce(new Error('offline'));
    const save = () => hook.result.current.upsertProxyProfile(edited);
    await actAndWait(() => expect(save()).rejects.toThrow('offline'));
    await actAndWait(save);
    expect(applyProxy.mock.calls).toEqual([[profileA], [edited], [edited]]);
    expect(writeStoredSettings).toHaveBeenCalledTimes(1);
    expect(hook.result.current.applyStatus).toBe('applied');
  });

  it.each(['account', 'source'] as const)(
    'stops a private reply when %s access closes during proxy preparation',
    async (blockedBy) => {
      const loaded = deferred<NetworkProxyState>();
      const enteredProxy = deferred<void>();
      readStoredSettings.mockReturnValue(loaded.promise);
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
    readStoredSettings.mockReturnValue(loaded.promise);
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
    expect(init).toMatchObject({ method: 'PUT', body: 'raw=fixture' });
    current = false;
    expect(() => prepareRequestToSend(init)).not.toThrow();
  });

  it('suspends automatic reads across an offline gap without changing the selected route', async () => {
    const hook = await renderProxyRuntimeUntil('disabled');
    expect(hook.result.current.availableNetwork).toBe('wifi');
    await changeSystemNetwork('offline');
    expect(hook.result.current.availableNetwork).toBeNull();
    await changeSystemNetwork('wifi');
    expect(hook.result.current.availableNetwork).toBe('wifi');
    expect(applyProxy).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('recovers late WebView startup unless a user change won (changed=%s)', async (changed) => {
    const ready = deferred<boolean>();
    awaitProxyWebView.mockReturnValue(ready.promise);
    readStoredSettings.mockResolvedValue(DOH_STATE);
    applyProxy.mockRejectedValueOnce(pendingWebView());
    const hook = await renderProxyRuntimeUntil('failed');
    expect(hook.result.current.availableNetwork).toBeNull();
    await expect(hook.result.current.ensureNetworkProxyReady()).rejects.toThrow('still starting');
    if (changed) await actAndWait(() => hook.result.current.setNetworkMode('system'));
    await act(async () => ready.resolve(true));
    await waitForProxyRuntime(hook, changed ? 'disabled' : 'applied');
    const route = { protocol: 'doh', endpoint: dohUrl };
    expect(applyProxy.mock.calls).toEqual([[route], [changed ? null : route]]);
    expect(awaitProxyWebView).toHaveBeenCalledTimes(1);
  });

  it('resumes only the latest automatic route when VPN takes over during WebView startup', async () => {
    const first = deferred<{ ok: boolean }>();
    const ready = deferred<boolean>();
    const notify = jest.fn();
    readStoredSettings.mockResolvedValue(DOH_STATE);
    awaitProxyWebView.mockReturnValue(ready.promise);
    applyProxy.mockReturnValueOnce(first.promise).mockRejectedValueOnce(pendingWebView());
    const hook = await renderProxyRuntimeUntil('loaded', { notify });
    await changeSystemNetwork('vpn');
    await act(async () => first.reject(pendingWebView()));
    await waitForProxyRuntime(hook, 'failed');
    await expect(hook.result.current.ensureNetworkProxyReady()).rejects.toThrow('still starting');
    expect(notify.mock.calls).toEqual([['still starting']]);
    await act(async () => ready.resolve(true));
    expect(hook.result.current.applyStatus).toBe('disabled');
    await expect(hook.result.current.ensureNetworkProxyReady()).resolves.toBeUndefined();
    expect(applyProxy.mock.calls).toEqual([[{ protocol: 'doh', endpoint: dohUrl }], [null], [null]]);
    expect(awaitProxyWebView).toHaveBeenCalledTimes(1);
    expect(writeStoredSettings).not.toHaveBeenCalled();
  });

  it('ignores a stale WebView waiter rejection after the new route fails', async () => {
    const ready = deferred<boolean>();
    const notify = jest.fn();
    readStoredSettings.mockResolvedValue(DOH_STATE);
    awaitProxyWebView.mockReturnValue(ready.promise);
    applyProxy.mockRejectedValueOnce(pendingWebView()).mockRejectedValueOnce(new Error('new route failed'));
    const hook = await renderProxyRuntimeUntil('failed', { notify });
    await changeSystemNetwork('vpn');
    await act(async () => ready.reject(new Error('retired waiter')));
    expect(notify.mock.calls).toEqual([['still starting'], ['new route failed']]);
    await expect(hook.result.current.ensureNetworkProxyReady()).rejects.toThrow('new route failed');
  });

  it.each(['not ready', 'manual retry', 'second timeout'])(
    'keeps WebView startup blocked without another automatic retry after %s',
    async (outcome) => {
      const ready = deferred<boolean>();
      awaitProxyWebView.mockReturnValue(ready.promise);
      applyProxy.mockRejectedValueOnce(pendingWebView());
      if (outcome !== 'not ready') applyProxy.mockRejectedValueOnce(pendingWebView());
      const hook = await renderProxyRuntimeUntil('failed');
      if (outcome === 'manual retry')
        await actAndWait(() => expect(hook.result.current.setNetworkMode('system')).rejects.toThrow('still starting'));
      await act(async () => ready.resolve(outcome !== 'not ready'));
      expect(awaitProxyWebView).toHaveBeenCalledTimes(1);
      expect(applyProxy).toHaveBeenCalledTimes(outcome === 'not ready' ? 1 : 2);
      await expect(hook.result.current.ensureNetworkProxyReady()).rejects.toThrow('still starting');
    }
  );

  it('suspends DoH under VPN at startup and resumes the saved endpoint without overwriting it', async () => {
    readStoredSettings.mockResolvedValue(DOH_STATE);
    systemNetworkType.mockResolvedValue('vpn');
    const hook = await renderProxyRuntimeUntil('disabled');
    const { networkReads, readCurrentNetworkProxyStatus } = hook.result.current;
    expect(applyProxy.mock.calls).toEqual([[null]]);
    expect(hook.result.current.proxyState).toEqual(DOH_STATE);
    expect(hook.result.current.summary).toContain('VPN');
    expect(readCurrentNetworkProxyStatus()).toEqual({
      mode: 'system',
      applyKind: 'disabled',
      blockMessage: '',
      networkType: 'vpn'
    });
    expect(networkReads.allowWebViewFallback(dohUrl, 'transport')).toBe(true);
    const viaVpn = await networkReads.signal();
    await changeSystemNetwork('vpn');
    expect(viaVpn.aborted).toBe(false);
    await changeSystemNetwork('wifi');
    expect(viaVpn.aborted).toBe(true);
    expect(readCurrentNetworkProxyStatus()).toEqual({
      mode: 'doh',
      applyKind: 'applied',
      blockMessage: '',
      networkType: 'wifi'
    });
    expect(networkReads.allowWebViewFallback(dohUrl, 'transport')).toBe(false);
    const encrypted = await networkReads.signal();
    await changeSystemNetwork('vpn');
    expect(encrypted.aborted).toBe(true);
    expect(applyProxy.mock.calls).toEqual([[null], [{ protocol: 'doh', endpoint: dohUrl }], [null]]);
    expect(writeStoredSettings).not.toHaveBeenCalled();
  });

  it('honors a forced resolver under VPN, then restores the latest selection when the VPN disconnects', async () => {
    readStoredSettings.mockResolvedValue(DOH_STATE);
    systemNetworkType.mockResolvedValue('vpn');
    const hook = await renderProxyRuntimeUntil('disabled');
    const { setNetworkMode } = hook.result.current;
    await actAndWait(() => setNetworkMode('doh', dohUrl, true));
    expect(writeStoredSettings).toHaveBeenLastCalledWith({ ...DOH_STATE, forceDoh: true });
    expect(hook.result.current.effectiveMode).toBe('doh');
    await changeSystemNetwork('wifi');
    await changeSystemNetwork('vpn');
    expect(applyProxy).toHaveBeenCalledTimes(2);
    await actAndWait(() => setNetworkMode('doh', dohUrl, false));
    expect(applyProxy).toHaveBeenLastCalledWith(null);
    const next = 'https://next.example/';
    await actAndWait(() => setNetworkMode('doh', next));
    expect(applyProxy).toHaveBeenCalledTimes(3);
    await changeSystemNetwork('cellular');
    expect(applyProxy).toHaveBeenLastCalledWith({ protocol: 'doh', endpoint: next });
    await actAndWait(() => setNetworkMode('system'));
    await changeSystemNetwork('vpn');
    await changeSystemNetwork('wifi');
    expect(applyProxy).toHaveBeenCalledTimes(5);
    expect(hook.result.current.proxyState.dohUrl).toBeUndefined();
  });

  it('rebinds only changed DoH/ECH routes, retries both services after VPN and retains labels without a restart', async () => {
    const dns = { name: '解析', url: dohUrl, seeds: ['1.1.1.1'] };
    const ech = { name: '配置', url: 'https://ech.example/', seeds: ['8.8.8.8'] };
    const dohServices = [dns, ech];
    readStoredSettings.mockResolvedValue({ ...DOH_STATE, dohServices });
    const hook = await renderProxyRuntimeUntil('applied');
    const { setNetworkMode } = hook.result.current;
    const main = { protocol: 'doh', endpoint: dohUrl, seeds: dns.seeds } satisfies NetworkRoute;
    expect(applyProxy).toHaveBeenCalledWith(main);
    await actAndWait(() => setNetworkMode('doh', dohUrl, false, { echUrl: ech.url, dohServices }));
    const split = { ...main, echEndpoint: ech.url, echSeeds: ech.seeds };
    expect(applyProxy).toHaveBeenLastCalledWith(split);
    const changed = { ...ech, seeds: ['8.8.4.4'] };
    await actAndWait(() => setNetworkMode('doh', dohUrl, false, { echUrl: ech.url, dohServices: [dns, changed] }));
    const updated = { ...split, echSeeds: changed.seeds };
    expect(applyProxy).toHaveBeenLastCalledWith(updated);
    const renamed = { ...changed, name: '新名称' };
    await actAndWait(() => setNetworkMode('doh', dohUrl, false, { echUrl: ech.url, dohServices: [dns, renamed] }));
    expect(hook.result.current.proxyState.dohServices).toEqual([dns, renamed]);
    expect(applyProxy).toHaveBeenCalledTimes(3);
    await changeSystemNetwork('vpn');
    expect(applyProxy).toHaveBeenLastCalledWith(null);
    await changeSystemNetwork('cellular');
    expect(applyProxy).toHaveBeenLastCalledWith(updated);
    await actAndWait(() => setNetworkMode('doh', dohUrl, false, { dohServices: [dns, renamed] }));
    expect(applyProxy).toHaveBeenLastCalledWith(main);
    expect(hook.result.current.proxyState.echUrl).toBeUndefined();
  });

  it('holds edited preset bootstraps under VPN and applies them only on resume or explicit force', async () => {
    const endpoint = 'https://doh.pub/dns-query';
    const echUrl = 'https://dns.alidns.com/dns-query';
    readStoredSettings.mockResolvedValue({ ...DOH_STATE, dohUrl: endpoint, echUrl });
    systemNetworkType.mockResolvedValue('vpn');
    const hook = await renderProxyRuntimeUntil('disabled');
    const { setNetworkMode } = hook.result.current;
    const presetSeeds = { [endpoint]: ['1.1.1.1'], [echUrl]: ['8.8.8.8'] };
    await actAndWait(() => setNetworkMode('doh', endpoint, false, { echUrl, presetSeeds }));
    expect(applyProxy.mock.calls).toEqual([[null]]);
    await actAndWait(() => setNetworkMode('doh', endpoint, true));
    expect(applyProxy).toHaveBeenLastCalledWith({
      protocol: 'doh',
      endpoint,
      seeds: ['1.1.1.1'],
      echEndpoint: echUrl,
      echSeeds: ['8.8.8.8']
    });
    await actAndWait(() => setNetworkMode('doh', endpoint, false));
    expect(applyProxy).toHaveBeenLastCalledWith(null);
    await actAndWait(() =>
      setNetworkMode('doh', endpoint, false, { echUrl, presetSeeds: { [endpoint]: ['1.1.1.1'] } })
    );
    await changeSystemNetwork('wifi');
    expect(applyProxy).toHaveBeenLastCalledWith({
      protocol: 'doh',
      endpoint,
      seeds: ['1.1.1.1'],
      echEndpoint: echUrl
    });
  });

  it('restores the previous DoH route and list when only the ECH endpoint fails to apply', async () => {
    const dns = { name: '解析', url: dohUrl, seeds: ['1.1.1.1'] };
    const previous = { ...DOH_STATE, dohServices: [dns] };
    readStoredSettings.mockResolvedValue(previous);
    const hook = await renderProxyRuntimeUntil('applied');
    applyProxy.mockRejectedValueOnce(new Error('ECH 服务不可用'));
    const ech = { name: '配置', url: 'https://ech.example/' };
    await actAndWait(() =>
      expect(
        hook.result.current.setNetworkMode('doh', dohUrl, false, {
          echUrl: ech.url,
          dohServices: [dns, ech]
        })
      ).rejects.toThrow('ECH 服务不可用')
    );
    expect(writeStoredSettings).toHaveBeenLastCalledWith(previous);
    expect(applyProxy).toHaveBeenLastCalledWith({ protocol: 'doh', endpoint: dohUrl, seeds: dns.seeds });
    expect(hook.result.current.proxyState).toEqual(previous);
  });

  it('starts on the latest VPN observation even when the first network read is still pending', async () => {
    readStoredSettings.mockResolvedValue(DOH_STATE);
    const old = deferred<string>();
    systemNetworkType.mockReturnValueOnce(old.promise);
    const hook = await renderProxyRuntime();
    try {
      await changeSystemNetwork('vpn');
      expect(hook.result.current.applyStatus).toBe('disabled');
      expect(applyProxy.mock.calls).toEqual([[null]]);
    } finally {
      await act(async () => old.resolve('wifi'));
    }
    expect(applyProxy.mock.calls).toEqual([[null]]);
    expect(hook.result.current.effectiveMode).toBe('system');
  });

  it.each([
    [EMPTY_PROXY_STATE, 'vpn'],
    [DOH_STATE, 'vpn'],
    [DOH_STATE, 'wifi']
  ] as const)('bounds startup under repeated notifications for %j before %s', async (settings, network) => {
    jest.useFakeTimers();
    readStoredSettings.mockResolvedValue(settings);
    systemNetworkType.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve('wifi'), 1_800)));
    const baseFetcher = jsonFetcher();
    const { result, unmount } = await renderProxyRuntime({ baseFetcher });
    try {
      const request = trackOutcome(result.current.networkProxyFetcher('https://example.com/'));
      await actAndWait(async () => {
        for (let i = 0; i < 3; i++) {
          await jest.advanceTimersByTimeAsync(1_000);
          DeviceEventEmitter.emit('forumDefaultNetworkChanged');
        }
      });
      if (settings === EMPTY_PROXY_STATE) {
        expect(request.state.outcome).toBe('resolved');
        expect(baseFetcher).toHaveBeenCalledTimes(1);
      } else {
        expect(request.state.outcome).toBe('rejected');
        expect(result.current.applyStatus).toBe('failed');
        expect(result.current.applyError).toMatch(/网络/);
        expect(applyProxy).not.toHaveBeenCalled();
        expect(baseFetcher).not.toHaveBeenCalled();
      }
      await changeSystemNetwork(network);
      await actAndWait(() => jest.advanceTimersByTimeAsync(1_800));
      const route = network === 'vpn' ? null : { protocol: 'doh', endpoint: dohUrl };
      expect(applyProxy.mock.calls).toEqual([[route]]);
      expect(result.current.effectiveMode).toBe(route ? 'doh' : 'system');
      expect(result.current.proxyState).toEqual(settings);
      expect(writeStoredSettings).not.toHaveBeenCalled();
    } finally {
      await unmount();
      jest.useRealTimers();
    }
  });

  it.each(['ready', 'reading settings'] as const)(
    'bounds every VPN observation round after Wi-Fi is confirmed while %s',
    async (phase) => {
      jest.useFakeTimers();
      const settings = deferred<NetworkProxyState>();
      if (phase === 'ready') settings.resolve(DOH_STATE);
      readStoredSettings.mockReturnValue(settings.promise);
      systemNetworkType
        .mockResolvedValueOnce('wifi')
        .mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve('vpn'), 473)));
      const baseFetcher = jsonFetcher();
      const { result, unmount } = await renderProxyRuntime({ baseFetcher });
      try {
        const existing = phase === 'ready' ? await result.current.networkReads.signal() : undefined;
        const queued = trackOutcome(result.current.networkProxyFetcher('https://example.com/'));
        await act(async () => DeviceEventEmitter.emit('forumDefaultNetworkChanged'));
        const request = trackOutcome(result.current.networkProxyFetcher('https://example.com/'));
        const read = trackOutcome(result.current.networkReads.signal());
        await actAndWait(async () => {
          for (let i = 0; i < 19; i++) {
            await jest.advanceTimersByTimeAsync(220);
            if (i === 4) settings.resolve(DOH_STATE);
            DeviceEventEmitter.emit('forumDefaultNetworkChanged');
          }
        });
        expect(queued.state.outcome).toBe('rejected');
        expect([request.state.outcome, read.state.outcome]).toEqual(['rejected', 'rejected']);
        expect(result.current.applyError).toContain('VPN');
        if (existing) expect(existing.aborted).toBe(true);
        expect(applyProxy).toHaveBeenCalledTimes(phase === 'ready' ? 1 : 0);
        expect(baseFetcher).not.toHaveBeenCalled();
        await actAndWait(() => jest.advanceTimersByTimeAsync(473));
        await expect(result.current.ensureNetworkProxyReady()).resolves.toBeUndefined();
        expect(result.current.effectiveMode).toBe('system');
        expect(applyProxy).toHaveBeenLastCalledWith(null);
        expect(writeStoredSettings).not.toHaveBeenCalled();
      } finally {
        settings.resolve(DOH_STATE);
        await unmount();
        jest.useRealTimers();
      }
    }
  );

  it.each(['timeout', 'rejection', 'unknown', 'invalid'] as const)(
    'keeps automatic DoH blocked across background and foreground startup on a network %s',
    async (failure) => {
      jest.useFakeTimers();
      readStoredSettings.mockResolvedValue(DOH_STATE);
      if (failure === 'timeout') systemNetworkType.mockImplementation(() => new Promise(() => {}));
      else if (failure === 'rejection') systemNetworkType.mockRejectedValue(new Error('bridge unavailable'));
      else systemNetworkType.mockResolvedValue(failure);
      try {
        const background = trackOutcome(restoreProxyFromNotificationTask());
        await jest.advanceTimersByTimeAsync(3_000);
        const { result } = await renderProxyRuntime();
        const request = trackOutcome(result.current.ensureNetworkProxyReady());
        await actAndWait(() => jest.advanceTimersByTimeAsync(3_000));
        expect([background.state.outcome, request.state.outcome]).toEqual(['rejected', 'rejected']);
        expect(result.current.applyError).toContain('VPN');
        expect(applyProxy).not.toHaveBeenCalled();
        await changeSystemNetwork('vpn');
        expect(applyProxy.mock.calls).toEqual([[null]]);
        expect(result.current.proxyState).toEqual(DOH_STATE);
        expect(writeStoredSettings).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    }
  );

  it('requires a new VPN decision after losing a previously known network', async () => {
    readStoredSettings.mockResolvedValue(DOH_STATE);
    const { result } = await renderProxyRuntimeUntil('applied');
    systemNetworkType.mockRejectedValueOnce(new Error('network unavailable'));
    await act(async () => DeviceEventEmitter.emit('forumDefaultNetworkChanged'));
    await expect(result.current.ensureNetworkProxyReady()).rejects.toThrow(/VPN/);
    await changeSystemNetwork('vpn');
    expect(result.current.effectiveMode).toBe('system');
    expect(applyProxy).toHaveBeenCalledTimes(2);
    expect(applyProxy).toHaveBeenLastCalledWith(null);
  });

  it('rechecks VPN on manual retry after the initial network confirmation times out', async () => {
    jest.useFakeTimers();
    const slow = deferred<string>();
    readStoredSettings.mockResolvedValue(DOH_STATE);
    systemNetworkType.mockReturnValueOnce(slow.promise).mockResolvedValue('vpn');
    const { result } = await renderProxyRuntime();
    try {
      await actAndWait(() => jest.advanceTimersByTimeAsync(3_000));
      expect(result.current.applyStatus).toBe('failed');
      expect(applyProxy).not.toHaveBeenCalled();
      await actAndWait(() => result.current.setNetworkMode('doh', dohUrl));
      await act(async () => slow.resolve('wifi'));
      expect(result.current.effectiveMode).toBe('system');
      expect(applyProxy.mock.calls).toEqual([[null]]);
      expect(writeStoredSettings).not.toHaveBeenCalled();
    } finally {
      slow.resolve('wifi');
      jest.useRealTimers();
    }
  });

  it.each(['retry', 'rollback'] as const)(
    'uses the VPN route at save completion to %s a mode change',
    async (scenario) => {
      readStoredSettings.mockResolvedValue(DOH_STATE);
      const rollback = scenario === 'rollback';
      if (rollback) applyProxy.mockRejectedValueOnce(new Error('startup'));
      const hook = await renderProxyRuntimeUntil(rollback ? 'failed' : 'applied');
      const write = deferred<void>();
      writeStoredSettings.mockReturnValueOnce(write.promise);
      const choice = rollback
        ? hook.result.current.setNetworkMode('doh', 'https://next.example/', true)
        : hook.result.current.setNetworkMode('system');
      try {
        await waitFor(() => expect(writeStoredSettings).toHaveBeenCalledTimes(1));
        if (!rollback) applyProxy.mockRejectedValueOnce(new Error('vpn'));
        await changeSystemNetwork('vpn');
        await waitForProxyRuntime(hook, rollback ? 'disabled' : 'failed');
        if (rollback) applyProxy.mockRejectedValueOnce(new Error('resolver'));
        await actResolveAndWait(write, () => (rollback ? expect(choice).rejects.toThrow('resolver') : choice));
        expect(hook.result.current.applyStatus).toBe('disabled');
        expect(hook.result.current.proxyState.dohUrl).toBe(rollback ? dohUrl : undefined);
        await expect(hook.result.current.ensureNetworkProxyReady()).resolves.toBeUndefined();
      } finally {
        write.resolve();
        await choice.catch(() => undefined);
      }
    }
  );

  it('joins the matching VPN switch if it is still applying when a mode change is saved', async () => {
    readStoredSettings.mockResolvedValue(DOH_STATE);
    const hook = await renderProxyRuntimeUntil('applied');
    const vpn = deferred<{ ok: boolean }>();
    applyProxy.mockReturnValueOnce(vpn.promise);
    try {
      await changeSystemNetwork('vpn');
      const { pending: choice } = await actStart(() => hook.result.current.setNetworkMode('system'));
      const { state } = trackOutcome(choice);
      await waitFor(() => expect(hook.result.current.proxyState.dohUrl).toBeUndefined());
      expect(state.settled).toBe(false);
      await actResolveAndWait(vpn, () => choice, { ok: true });
      expect(applyProxy.mock.calls).toEqual([[{ protocol: 'doh', endpoint: dohUrl }], [null]]);
      await expect(hook.result.current.ensureNetworkProxyReady()).resolves.toBeUndefined();
    } finally {
      vpn.resolve({ ok: true });
    }
  });

  it('blocks after failed DoH restoration and can retry without discarding the VPN preference', async () => {
    readStoredSettings.mockResolvedValue(DOH_STATE);
    systemNetworkType.mockResolvedValue('vpn');
    const hook = await renderProxyRuntimeUntil('disabled');
    applyProxy.mockResolvedValueOnce({ ok: false, message: 'restore failed' });
    await changeSystemNetwork('wifi');
    await expect(hook.result.current.ensureNetworkProxyReady()).rejects.toThrow('restore failed');
    expect(hook.result.current.effectiveMode).toBe('system');
    expect(hook.result.current.proxyState).toEqual(DOH_STATE);
    await actAndWait(() => hook.result.current.setNetworkMode('doh', dohUrl));
    expect(hook.result.current.effectiveMode).toBe('doh');
    expect(writeStoredSettings).not.toHaveBeenCalled();
  });

  it('keeps requests blocked while a superseded VPN switch finishes and ignores stale network reads', async () => {
    readStoredSettings.mockResolvedValue(DOH_STATE);
    const hook = await renderProxyRuntimeUntil('applied');
    const stale = deferred<string>();
    systemNetworkType.mockReturnValueOnce(stale.promise);
    await changeSystemNetwork('wifi');
    const pending = deferred<{ ok: boolean }>();
    applyProxy.mockReturnValueOnce(pending.promise);
    await changeSystemNetwork('vpn');
    expect(hook.result.current.applyStatus).toBe('applying');
    await changeSystemNetwork('wifi');
    await act(async () => stale.resolve('vpn'));
    expect(hook.result.current.readCurrentNetworkProxyStatus().blockMessage).toBeTruthy();
    await act(async () => pending.resolve({ ok: true }));
    expect(applyProxy.mock.calls.map(([route]) => route?.protocol)).toEqual(['doh', undefined, 'doh']);
    expect(hook.result.current.effectiveMode).toBe('doh');
    expect(hook.result.current.applyStatus).toBe('applied');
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
    readStoredSettings.mockResolvedValue(system ? EMPTY_PROXY_STATE : DOH_STATE);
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
        readSessionEpoch: () => 0,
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

  it('keeps a failed proxy blocked when the VPN disconnects during rollback', async () => {
    const original = proxyState(profileA);
    readStoredSettings.mockResolvedValue(original);
    systemNetworkType.mockResolvedValue('vpn');
    applyProxy.mockRejectedValueOnce(new Error('old failure')).mockRejectedValueOnce(new Error('new failure'));
    const hook = await renderProxyRuntimeUntil('failed');
    const rollback = deferred<void>();
    writeStoredSettings.mockResolvedValueOnce(undefined).mockReturnValueOnce(rollback.promise);
    const choice = hook.result.current.setNetworkMode('doh', dohUrl);
    await waitFor(() => expect(writeStoredSettings).toHaveBeenLastCalledWith(original));
    await changeSystemNetwork('wifi');
    await actResolveAndWait(rollback, () => expect(choice).rejects.toThrow('new failure'));
    expect(applyProxy.mock.calls).toEqual([[profileA], [null]]);
    expect(hook.result.current.proxyState).toEqual(original);
    expect(hook.result.current.effectiveMode).toBeUndefined();
    await expect(hook.result.current.ensureNetworkProxyReady()).rejects.toThrow('new failure');
    expect(hook.result.current.applyError).toBe('new failure');
  });

  it('switches between encrypted DNS and an existing proxy without reusing the previous resolver', async () => {
    readStoredSettings.mockResolvedValue(proxyState(profileA));
    const hook = await renderProxyRuntimeUntil('applied');
    for (const endpoint of ['https://one.example/dns-query', 'https://two.example/dns-query']) {
      await actAndWait(() => hook.result.current.setNetworkMode('doh', endpoint));
      expect(applyProxy).toHaveBeenLastCalledWith({ protocol: 'doh', endpoint });
      expect(hook.result.current.effectiveMode).toBe('doh');
      expect(hook.result.current.readCurrentNetworkProxyStatus().blockMessage).toBe('');
    }
    await actAndWait(() => hook.result.current.setNetworkMode('proxy'));
    expect(applyProxy).toHaveBeenLastCalledWith(profileA);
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
        const hook = await renderProxyRuntime({ decorateTransport: withLinuxDoPresence });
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
      const hook = await renderProxyRuntime({ baseFetcher: dispatch, decorateTransport: withLinuxDoPresence });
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
      readStoredSettings.mockImplementationOnce(() => load.promise);
      const dispatch = jsonFetcher();
      const hook = await renderProxyRuntime({ baseFetcher: dispatch, decorateTransport: withLinuxDoPresence });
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

  it('retains recovered profiles without activating any until the user chooses a route', async () => {
    readStoredSettings
      .mockRejectedValueOnce(new Error('temporarily unavailable'))
      .mockResolvedValue(proxyState(profileA));
    const hook = await renderProxyRuntimeUntil('failed');
    await actAndWait(() => hook.result.current.upsertProxyProfile(profileB));
    expect(writeStoredSettings).toHaveBeenLastCalledWith(proxyState(profileA, [profileA, profileB]));
    expect(applyProxy).not.toHaveBeenCalled();
    await expect(hook.result.current.ensureNetworkProxyReady()).rejects.toThrow('请确认网络模式');
    await actAndWait(() => hook.result.current.setNetworkMode('system'));
    expect(writeStoredSettings).toHaveBeenLastCalledWith(proxyState(profileA, [profileA, profileB], false));
    expect(applyProxy.mock.calls).toEqual([[null]]);
    await expect(hook.result.current.ensureNetworkProxyReady()).resolves.toBeUndefined();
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
      page: 'restricted anonymous response without verification markup',
      html: 'Forbidden',
      status: 403,
      message: '连接正常 · HTTP 403'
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
    ).resolves.toMatchObject({ message: '站点返回错误 · HTTP 401', outcome: 'failure', transportFailed: false });
  });

  it.each([true, false])('measures elapsed time across a wall-clock correction (reachable=%s)', async (reachable) => {
    let wallTime = 100_000;
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => wallTime);
    let elapsed = 0;
    const monotonic = jest.spyOn(performance, 'now').mockImplementation(() => elapsed);
    try {
      const result = await checkForumConnectivity(
        'nodeseek',
        async () => {
          wallTime -= 60_000;
          elapsed += 37;
          if (!reachable) throw new Error('offline');
          return new Response('ok');
        },
        new AbortController().signal
      );
      expect(result.outcome).toBe(reachable ? 'success' : 'failure');
      expect(result.transportFailed).toBe(!reachable);
      expect(result.latencyMs).toBe(37);
    } finally {
      monotonic.mockRestore();
      clock.mockRestore();
    }
  });

  it.each(['system', 'http', 'socks5'] as const)('tests the website through the confirmed %s route', async (mode) => {
    const proxy = { ...profileA, protocol: mode === 'http' ? ('http' as const) : ('socks5' as const) };
    readStoredSettings.mockResolvedValueOnce(proxyState(proxy, [proxy], mode !== 'system'));
    const applying = deferred<{ ok: boolean }>();
    applyProxy.mockImplementationOnce(() => applying.promise);
    const baseFetcher = jsonFetcher('ok');
    const hook = await renderProxyRuntime({ baseFetcher });
    try {
      const test = checkForumConnectivity(
        'nodeseek',
        hook.result.current.networkProxyFetcher,
        new AbortController().signal
      );
      await waitFor(() => expect(applyProxy).toHaveBeenCalledWith(mode === 'system' ? null : proxy));
      expect(baseFetcher).not.toHaveBeenCalled();
      await actResolveAndWait(
        applying,
        () => expect(test).resolves.toMatchObject({ outcome: 'success', message: '可访问 · HTTP 200' }),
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
    readStoredSettings.mockRejectedValueOnce(new Error('temporarily unavailable')).mockResolvedValue(saved);
    const hook = await renderProxyRuntimeUntil('failed');
    applyProxy.mockRejectedValueOnce(new Error('cannot restore system network'));

    await actAndWait(() =>
      expect(hook.result.current.setNetworkMode('system')).rejects.toThrow('cannot restore system network')
    );

    expect(writeStoredSettings).toHaveBeenLastCalledWith(saved);
    expect(applyProxy.mock.calls).toEqual([[null]]);
    await expect(hook.result.current.ensureNetworkProxyReady()).rejects.toThrow('请确认网络模式');
    await actAndWait(() => hook.result.current.setNetworkMode('proxy'));
    expect(applyProxy.mock.calls).toEqual([[null], [profileA]]);
  });

  it.each(['succeeds', 'fails'] as const)(
    'waits for the dispatched background apply before installing the foreground profile when it %s',
    async (outcome) => {
      const headless = deferred<{ ok: boolean }>();
      readStoredSettings
        .mockResolvedValueOnce(proxyState(profileA, [profileA, profileB]))
        .mockResolvedValueOnce(proxyState(profileB, [profileA, profileB]));
      applyProxy.mockReturnValueOnce(headless.promise);
      const background = restoreProxyFromNotificationTask();
      await waitFor(() => expect(applyProxy).toHaveBeenCalledWith(profileA));
      const hook = await renderProxyRuntime();
      try {
        expect(applyProxy.mock.calls).toEqual([[profileA]]);
        await act(async () => {
          if (outcome === 'succeeds') headless.resolve({ ok: true });
          else headless.reject(new Error('old headless profile failed'));
          await background;
        });
        expect(applyProxy.mock.calls).toEqual([[profileA], [profileB]]);
        expect(hook.result.current.applyStatus).toBe('applied');
      } finally {
        await actResolveAndWait(headless, () => background.catch(() => undefined), { ok: true });
        await hook.unmount();
      }
    }
  );

  it.each(['mounted', 'retired'] as const)(
    'does not apply a stale headless snapshot when a %s App has already applied a new profile',
    async (owner) => {
      const previous = proxyState(profileA, [profileA], false);
      const started = deferred<void>();
      const saved = deferred<NetworkProxyState>();
      readStoredSettings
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
        expect(writeStoredSettings).toHaveBeenCalledWith({ ...previous, enabled: true });
        expect(hook.result.current.applyStatus).toBe('applied');
        if (owner === 'retired') await hook.unmount();

        const settled =
          owner === 'retired' ? expect(run).rejects.toThrow('代理运行时已变化') : expect(run).resolves.toBe('success');
        saved.resolve(previous);
        await settled;
        expect(applyProxy.mock.calls).toEqual([[null], [profileA]]);
      } finally {
        saved.resolve(previous);
        await run.catch(() => undefined);
      }
    }
  );

  it.each(['headless', 'mounted'] as const)(
    'keeps a %s notification task blocked after a proxy storage failure',
    async (owner) => {
      readStoredSettings.mockRejectedValueOnce(new Error('temporarily unavailable'));
      if (owner === 'mounted') await renderProxyRuntimeUntil('failed');

      await expect(restoreProxyFromNotificationTask()).rejects.toThrow(
        owner === 'headless' ? 'temporarily unavailable' : '代理配置读取失败'
      );
      expect(readStoredSettings).toHaveBeenCalledTimes(1);
      expect(applyProxy).not.toHaveBeenCalled();
    }
  );

  it('keeps storage untouched and networking blocked while a saved configuration is still unavailable', async () => {
    readStoredSettings.mockRejectedValue(new Error('temporarily unavailable'));
    const hook = await renderProxyRuntimeUntil('failed');

    await act(async () => {
      await expect(hook.result.current.upsertProxyProfile(profileA)).rejects.toThrow('temporarily unavailable');
      await expect(hook.result.current.setNetworkMode('system')).rejects.toThrow('temporarily unavailable');
    });

    expectNoCalls({ writeStoredSettings, applyProxy });
    await expect(hook.result.current.ensureNetworkProxyReady()).rejects.toThrow('代理配置读取失败');
  });

  it('requires a new reset confirmation when the retry first reveals damaged network settings', async () => {
    readStoredSettings.mockRejectedValueOnce(new Error('temporarily unavailable')).mockResolvedValue('{broken');
    const hook = await renderProxyRuntimeUntil('failed');
    expect(hook.result.current.canResetDamagedConfiguration).toBe(false);

    await actAndWait(() => expect(hook.result.current.setNetworkMode('system')).rejects.toThrow('已损坏'));
    expectNoCalls({ writeStoredSettings, applyProxy });
    expect(hook.result.current.canResetDamagedConfiguration).toBe(true);
    await expect(hook.result.current.ensureNetworkProxyReady()).rejects.toThrow('已损坏');

    await actAndWait(() => hook.result.current.setNetworkMode('system'));
    expect(writeStoredSettings).toHaveBeenCalledWith(EMPTY_PROXY_STATE);
    expect(applyProxy).toHaveBeenCalledWith(null);
  });

  it('requires an explicit reset before replacing a confirmed damaged proxy configuration', async () => {
    readStoredSettings.mockResolvedValue('{broken');
    const notify = jest.fn();
    const hook = await renderProxyRuntimeUntil('failed', { notify });
    await expect(hook.result.current.ensureNetworkProxyReady()).rejects.toThrow('代理配置读取失败');
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('代理配置读取失败'));
    expect(hook.result.current.applyError).toContain('跟随系统');
    expect(hook.result.current.canResetDamagedConfiguration).toBe(true);

    await actAndWait(() => expect(hook.result.current.upsertProxyProfile(profileA)).rejects.toThrow('代理配置已损坏'));
    expectNoCalls({ writeStoredSettings, applyProxy });

    await actAndWait(() => hook.result.current.setNetworkMode('system'));

    expect(writeStoredSettings).toHaveBeenCalledWith(EMPTY_PROXY_STATE);
    expect(applyProxy).toHaveBeenCalledWith(null);
    expect(hook.result.current.applyStatus).toBe('disabled');
    await expect(hook.result.current.ensureNetworkProxyReady()).resolves.toBeUndefined();
  });

  it('blocks transport and native direct apply when the persisted active proxy is missing', async () => {
    readStoredSettings.mockResolvedValueOnce({ enabled: true, activeId: 'lost', profiles: [] });
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'));
    const hook = await renderProxyRuntimeUntil('failed');
    await expect(hook.result.current.networkProxyFetcher('https://example.invalid/private')).rejects.toThrow(
      '代理配置读取失败'
    );
    expectNoCalls({ applyProxy, fetchSpy });
  });

  it.each([
    ['releases an already-waiting request fail-closed when the saved proxy read times out', 'timeout'],
    ['releases a waiting request when its proxy runtime unmounts before storage settles', 'unmount'],
    ['rejects a waiting request when storage resolves after its proxy runtime unmounts', 'late read']
  ] as const)('%s', async (_title, outcome) => {
    const useDeadline = outcome !== 'late read';
    if (useDeadline) jest.useFakeTimers();
    const load = deferred<NetworkProxyState>();
    readStoredSettings.mockReturnValueOnce(load.promise);
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'));
    const { result, unmount } = await renderProxyRuntime();
    const reachDeadline = () => actAndWait(() => jest.advanceTimersByTimeAsync(3_000));

    try {
      const request = result.current.networkProxyFetcher('https://example.com/private');
      if (outcome === 'unmount') {
        const { state } = trackOutcome(request);
        await unmount();
        expect(state.outcome).toBe('rejected');
        await expect(request).rejects.toThrow('代理运行时已结束');
        expect(fetchSpy).not.toHaveBeenCalled();
        load.resolve(EMPTY_PROXY_STATE);
        await reachDeadline();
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
    const startupApply = deferred<{ ok: boolean }>();
    readStoredSettings.mockResolvedValueOnce(proxyState(profileA));
    applyProxy.mockImplementationOnce(() => startupApply.promise);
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
      expect(applyProxy).toHaveBeenCalledTimes(1);

      await actResolveAndWait(startupApply, () => reset, { ok: true });
      expect(applyProxy.mock.calls).toEqual([[profileA], [null]]);
      expect(hook.result.current.proxyState.enabled).toBe(false);
      expect(hook.result.current.applyStatus).toBe('disabled');
    } finally {
      startupApply.resolve({ ok: true });
      jest.useRealTimers();
    }
  });

  it('serializes profile persistence and builds a later edit from the committed state', async () => {
    const firstSave = deferred<void>();
    const secondSave = deferred<void>();
    writeStoredSettings
      .mockImplementationOnce(() => firstSave.promise)
      .mockImplementationOnce(() => secondSave.promise);
    const hook = await renderProxyRuntimeUntil('loaded');

    let firstTask!: Promise<void>;
    let secondTask!: Promise<void>;
    await act(async () => {
      firstTask = hook.result.current.upsertProxyProfile(profileA);
      await Promise.resolve();
    });
    await waitFor(() => expect(writeStoredSettings).toHaveBeenCalledTimes(1));
    await act(async () => {
      secondTask = hook.result.current.upsertProxyProfile(profileB);
      await Promise.resolve();
    });

    expect(writeStoredSettings).toHaveBeenCalledTimes(1);
    const firstState = writeStoredSettings.mock.calls[0]?.[0];
    expect(firstState?.profiles.map((profile) => profile.id)).toEqual(['proxy-a']);

    await actResolveAndWait(firstSave, () => firstTask);
    await waitFor(() => expect(writeStoredSettings).toHaveBeenCalledTimes(2));
    const secondState = writeStoredSettings.mock.calls[1]?.[0];
    expect(secondState?.profiles.map((profile) => profile.id)).toEqual(['proxy-a', 'proxy-b']);

    await actResolveAndWait(secondSave, () => secondTask);
    await waitFor(() =>
      expect(hook.result.current.proxyState.profiles.map((profile) => profile.id)).toEqual(['proxy-a', 'proxy-b'])
    );
  });

  it('rolls back a failed save before dispatching a queued edit from the retained state', async () => {
    const saving = deferred<void>();
    const failure = new Error('controlled profile save failure');
    const events: string[] = [];
    readStoredSettings.mockResolvedValue(proxyState(profileA));
    writeStoredSettings
      .mockImplementationOnce(() => {
        events.push('first:save');
        return saving.promise;
      })
      .mockImplementationOnce(async () => {
        events.push('second:save');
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
    await waitFor(() => expect(writeStoredSettings).toHaveBeenCalledTimes(1));
    await act(async () => {
      saving.reject(failure);
      await expect(observed).resolves.toBe(failure);
      await second;
    });

    expect(events).toEqual(['first:save', 'rollback:finished', 'first:rejected', 'observer:microtask', 'second:save']);
    const committed = writeStoredSettings.mock.calls[1]?.[0];
    expect(committed?.profiles).toEqual([profileA, profileB]);
    expect(hook.result.current.proxyState).toEqual(committed);
    expect(applyProxy).toHaveBeenCalledTimes(1);
    expect(hook.result.current.applyStatus).toBe('applied');
  });

  it.each(['success', 'failure'])(
    'waits for an older native apply before applying the newly selected profile (older result: %s)',
    async (olderResult) => {
      const firstApply = deferred<{ ok: boolean }>();
      const secondApply = deferred<{ ok: boolean }>();
      readStoredSettings.mockResolvedValue(proxyState(profileA, [profileA, profileB]));
      applyProxy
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
        await waitFor(() => expect(applyProxy).toHaveBeenCalledTimes(2));
        request = hook.result.current.networkProxyFetcher('https://example.invalid/changing-profile');
        await act(async () => {
          selection = hook.result.current.selectProxyProfile(profileB.id);
        });
        await waitFor(() => expect(writeStoredSettings).toHaveBeenCalledTimes(2));
        expect(applyProxy).toHaveBeenCalledTimes(2);
        await act(async () => {
          if (olderResult === 'success') firstApply.resolve({ ok: true });
          else firstApply.reject(new Error('superseded native apply failure'));
          await editing;
        });
        await waitFor(() => expect(applyProxy).toHaveBeenCalledTimes(3));
        expect(applyProxy.mock.calls[2]?.[0]).toEqual(profileB);
        await actAndWait(() => hook.result.current.upsertProxyProfile({ ...profileB, name: 'Renamed while applying' }));
        expect(hook.result.current.confirmedState?.activeId).toBe(profileA.id);
        const pendingApply = {
          status: hook.result.current.applyStatus,
          error: hook.result.current.applyError,
          loaded: hook.result.current.loaded
        };

        expect(readStatus()).toMatchObject({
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
        expect(readStatus()).toMatchObject({ mode: 'proxy', applyKind: 'applied', blockMessage: '' });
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
    const apply = deferred<{ ok: boolean }>();
    readStoredSettings.mockResolvedValue(proxyState(profileA));
    applyProxy.mockImplementationOnce(() => apply.promise);
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'));
    const hook = await renderProxyRuntime();
    await waitFor(() => expect(applyProxy).toHaveBeenCalledWith(profileA));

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

  it('settles rapid enable then disable commands in order', async () => {
    const events: DiagnosticEvent[] = [];
    const commandOrder: string[] = [];
    setDiagnosticWriter((event) => {
      events.push(event);
      if (event.operation === 'set-mode' && event.phase === 'intent')
        commandOrder.push(event.isEnabled ? 'enable:start' : 'disable:start');
    });
    readStoredSettings.mockResolvedValue(EMPTY_PROXY_STATE);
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
    await waitFor(() => expect(applyProxy).toHaveBeenCalledTimes(3));
    await Promise.all([enable, disable, observed]);
    expect(commandOrder).toEqual(['enable:start', 'enable:done', 'observer:microtask', 'disable:start']);

    expect(hook.result.current.proxyState.enabled).toBe(false);
    expect(hook.result.current.applyStatus).toBe('disabled');
    expect(applyProxy.mock.calls).toEqual([[null], [profileA], [null]]);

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
    expect(persistIndex).toBeGreaterThanOrEqual(0);
    expect(persistIndex).toBeLessThan(nativeApplyIndex);
    expect(nativeApplyIndex).toBeLessThan(finishIndex);
    expect(enableEvents[finishIndex]).toEqual(expect.objectContaining({ outcome: 'success', state: 'applied' }));
  });

  it('does not roll back a newer selected proxy when enabling the original proxy fails', async () => {
    const originalApply = deferred<{ ok: boolean }>();
    readStoredSettings.mockResolvedValue(proxyState(profileA, [profileA, profileB], false));
    applyProxy.mockResolvedValueOnce({ ok: true }).mockReturnValueOnce(originalApply.promise);
    const hook = await renderProxyRuntime();
    try {
      await waitForProxyRuntime(hook, 'disabled');
      const launched: Promise<unknown>[] = [];
      await act(async () => {
        launched.push(hook.result.current.setNetworkMode('proxy').catch((error: unknown) => error));
      });
      await waitFor(() => expect(applyProxy).toHaveBeenCalledWith(profileA));
      await act(async () => {
        launched.push(hook.result.current.selectProxyProfile(profileB.id));
      });
      await waitFor(() => expect(hook.result.current.proxyState.activeId).toBe(profileB.id));
      await actRejectAndWait(originalApply, () => Promise.all(launched), new Error('Original proxy unavailable'));
      expect(hook.result.current.proxyState).toMatchObject({ activeId: profileB.id, enabled: true });
      expect(applyProxy.mock.calls).toEqual([[null], [profileA], [profileB]]);
    } finally {
      originalApply.resolve({ ok: true });
      await hook.unmount();
    }
  });

  it('keeps the saved mode and permits retry when both native apply and rollback fail', async () => {
    readStoredSettings.mockResolvedValue(proxyState(profileA));
    const hook = await renderProxyRuntimeUntil('applied');
    applyProxy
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
    expect(applyProxy).toHaveBeenLastCalledWith(profileA);
  });

  it.each(['success', 'failure'] as const)(
    'waits for a newer proxy disable after the previous apply completes with eventual %s',
    async (outcome) => {
      readStoredSettings.mockResolvedValue(proxyState(profileA, [profileA, profileB]));
      const baseFetcher = jsonFetcher();
      const hook = await renderProxyRuntimeUntil('applied', { baseFetcher });
      const previousApply = deferred<{ ok: boolean }>();
      const latestApply = deferred<{ ok: boolean }>();
      applyProxy.mockReturnValueOnce(previousApply.promise).mockReturnValueOnce(latestApply.promise);
      if (outcome === 'failure') applyProxy.mockRejectedValueOnce(new Error('latest apply failed'));
      let selection: Promise<void> | undefined;
      let disable: Promise<void> | undefined;
      let request: Promise<Response> | undefined;
      try {
        await act(async () => {
          selection = hook.result.current.selectProxyProfile(profileB.id);
        });
        await waitFor(() => expect(applyProxy).toHaveBeenCalledTimes(2));
        request = hook.result.current.networkProxyFetcher('https://example.invalid/feed');
        const { state } = trackOutcome(request);
        await act(async () => {
          disable = hook.result.current.setNetworkMode('system');
          void disable.catch(() => undefined);
        });
        await waitFor(() => expect(hook.result.current.proxyState.enabled).toBe(false));
        await act(async () => previousApply.resolve({ ok: true }));
        await waitFor(() => expect(applyProxy).toHaveBeenCalledTimes(3));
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
  const applying = deferred<{ ok: boolean }>();
  readStoredSettings.mockReturnValue(loading.promise);
  applyProxy.mockReturnValue(applying.promise);
  return { loading, applying };
}

describe('network proxy lifetime ownership', () => {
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
    readStoredSettings.mockReturnValue(loaded.promise);
    const hook = await renderHook(() => {
      inRuntime = true;
      const runtime = useNetworkProxyRuntime({ notify: jest.fn(), baseFetcher });
      inRuntime = false;
      return runtime;
    });
    const request = hook.result.current.networkProxyFetcher('https://example.invalid/first');
    try {
      await flushMicrotasks();
      expect(readStoredSettings).toHaveBeenCalledTimes(1);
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
    readStoredSettings.mockReturnValue(loading.promise);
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
      expect(readStoredSettings).toHaveBeenCalledTimes(1);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(3_000);
        await Promise.allSettled(requests);
      });
      expect(failures).toHaveLength(2);
      expect(failures[0]).toMatchObject({ message: '代理运行时已结束' });
      expect(failures[1]).toMatchObject({ message: expect.stringContaining('代理配置读取超时') });
      expect(notify).toHaveBeenCalledTimes(1);
      expectNoCalls({ applyProxy, baseFetcher });
    } finally {
      try {
        await actResolveAndWait(loading, () => Promise.allSettled(requests), EMPTY_PROXY_STATE);
        await act(() => root.unmount());
      } finally {
        jest.useRealTimers();
      }
    }
  });

  async function retireDuringSave(queuedEdit?: NetworkProxyProfile) {
    const saving = deferred<void>();
    const notify = jest.fn();
    const hook = await renderProxyRuntime(queuedEdit ? {} : { notify });
    const tasks: Promise<void>[] = [];
    const edit = (profile: NetworkProxyProfile) =>
      act(async () => {
        tasks.push(hook.result.current.upsertProxyProfile(profile));
      });
    const finishSave = () => actResolveAndWait(saving, () => Promise.allSettled(tasks));
    try {
      await waitForProxyRuntime(hook, 'disabled');
      writeStoredSettings.mockReturnValueOnce(saving.promise);
      await edit(profileA);
      await waitFor(() => expect(writeStoredSettings).toHaveBeenCalledTimes(1));
      if (queuedEdit) await edit(queuedEdit);
      const appliedBeforeRetirement = applyProxy.mock.calls.length;
      await hook.unmount();
      await finishSave();
      if (queuedEdit) expectCalledOnce({ writeStoredSettings, applyProxy });
      else {
        expect(applyProxy).toHaveBeenCalledTimes(appliedBeforeRetirement);
        expect(notify).not.toHaveBeenCalled();
      }
    } finally {
      await finishSave();
      await hook.unmount();
    }
  }

  it.each(['success', 'failure', 'timeout'] as const)(
    'checks the old runtime save before authorizing its replacement (%s)',
    async (commitOutcome) => {
      let disk: NetworkProxyState = proxyState(profileA, [profileA, profileB]);
      const saving = deferred<void>();
      readStoredSettings.mockImplementation(async () => disk);
      writeStoredSettings.mockImplementationOnce(async (state) => {
        await saving.promise;
        disk = state;
      });
      const first = await renderProxyRuntime();
      const baseFetcher = jsonFetcher();
      const notify = jest.fn();
      let replacement: ProxyRuntimeHook | undefined;
      let task: Promise<void> | undefined;
      let request: Promise<unknown> | undefined;
      try {
        await waitForProxyRuntime(first, 'applied');
        await act(async () => {
          task = first.result.current.selectProxyProfile(profileB.id);
        });
        await waitFor(() => expect(writeStoredSettings).toHaveBeenCalledTimes(1));
        await first.unmount();
        if (commitOutcome === 'timeout') jest.useFakeTimers();
        replacement = await renderProxyRuntime({ baseFetcher, notify });
        const tracked = trackOutcome(replacement.result.current.networkProxyFetcher('https://example.invalid/current'));
        request = tracked.tracked;
        await actAndWait(() => Promise.resolve());
        expect(tracked.state.outcome).toBe('pending');
        expect(baseFetcher).not.toHaveBeenCalled();
        if (commitOutcome === 'timeout') {
          await actAndWait(() => jest.advanceTimersByTimeAsync(3_000));
          expect(tracked.state.outcome).toBe('rejected');
          expect(replacement.result.current.applyStatus).toBe('failed');
          expect(notify).toHaveBeenCalledWith(expect.stringContaining('代理配置读取超时'));
          await actResolveAndWait(saving, () => Promise.allSettled([task]));
          await expect(replacement.result.current.ensureNetworkProxyReady()).rejects.toThrow('超时');
          expectCalledOnce({ readStoredSettings, applyProxy });
          expect(baseFetcher).not.toHaveBeenCalled();
          const { result } = replacement;
          await actAndWait(() => result.current.setNetworkMode('system'));
          expect(result.current.applyStatus).toBe('disabled');
          expect(result.current.proxyState.activeId).toBe(profileB.id);
          await expect(result.current.ensureNetworkProxyReady()).resolves.toBeUndefined();
          expect(baseFetcher).not.toHaveBeenCalled();
          return;
        }
        await act(async () => {
          if (commitOutcome === 'success') saving.resolve();
          else saving.reject(new Error('controlled durable write failure'));
          await Promise.allSettled([task, request]);
        });
        expect(replacement.result.current.proxyState.activeId).toBe(
          commitOutcome === 'success' ? profileB.id : profileA.id
        );
        expect(tracked.state.outcome).toBe('resolved');
        expect(baseFetcher).toHaveBeenCalledTimes(1);
      } finally {
        if (commitOutcome === 'timeout') jest.useRealTimers();
        await actResolveAndWait(saving, () => Promise.allSettled([task, request]));
        await first.unmount();
        await replacement?.unmount();
      }
    }
  );

  it('does not dispatch a queued edit after its runtime retires during the preceding durable save', () =>
    retireDuringSave(profileB));

  it('keeps a replacement gated behind an already dispatched native apply authority', async () => {
    const oldApply = deferred<{ ok: boolean }>();
    let nativeQueue: Promise<void> = Promise.resolve();
    const started: (NetworkRoute | null)[] = [];
    applyProxy.mockImplementation((profile) => {
      const task = nativeQueue.then(async () => {
        started.push(profile);
        if (started.length === 1) await oldApply.promise;
        return { ok: true };
      });
      nativeQueue = task.then(() => undefined);
      return task;
    });
    readStoredSettings.mockResolvedValueOnce(proxyState(profileA)).mockResolvedValueOnce(proxyState(profileB));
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
      expect(applyProxy.mock.calls).toEqual([[profileA]]);
      expect(baseFetcher).not.toHaveBeenCalled();
      await actResolveAndWait(oldApply, () => request, { ok: true });
      expect(started).toEqual([profileA, profileB]);
      expect(applyProxy.mock.calls).toEqual([[profileA], [profileB]]);
      expect(settled).toBe(true);
    } finally {
      await actResolveAndWait(oldApply, () => Promise.allSettled([request, nativeQueue]), { ok: true });
      await first.unmount();
      await replacement?.unmount();
    }
  });
});

describe('network proxy child observer ownership', () => {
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
      await waitFor(() => expect(applyProxy).toHaveBeenCalledTimes(1));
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
});

describe('network proxy upload transport handoff', () => {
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

  it('keeps uploads fail-closed at mayHaveSent=false when proxy readiness fails or times out before dispatch', async () => {
    jest.useFakeTimers();
    const fakeXhr = installFakeXhr();
    const load = deferred<NetworkProxyState>();
    readStoredSettings.mockReturnValueOnce(load.promise);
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
    readStoredSettings.mockRejectedValueOnce(new Error('proxy storage unavailable'));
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
