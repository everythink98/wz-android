import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, fireEvent, render, waitFor } from '../render';
import React from 'react';
import { Linking } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import type { Source } from '@/domain/forum/models';
import {
  createInitialAuthBaseline,
  createUnknownAuthBaseline,
  type InitialAuthBaseline
} from '@/domain/session/customLoginMachine';
import { LOGIN_FORM_ADAPTERS } from '@/domain/session/loginFormAdapters';
import { accountSessionSnapshotFromEvent, createAccountSessionSnapshot } from '@/domain/session/siteSessionState';
import { CleanAuthSubmitWebView } from '@/features/account/components/CleanAuthSubmitWebView';
import { CaptchaOnlyWebView } from '@/features/account/components/CaptchaOnlyWebView';
import { useAccountRuntime } from '@/features/account/useAccountRuntime';
import { createSiteAccountViews } from '@/features/more/accountCenter';
import { useAppDeepLinkNavigation, type DiscourseAuthRedirectEvent } from '@/app/useAppDeepLinkNavigation';
import { nativeSecureRandomHex } from '@/platform/android/secureRandom';
import { buildStage1TurnstileResetScript } from '@/platform/network/customLoginScripts';
import { waitForLinuxDoLoginInitialization } from '@/platform/network/linuxDoLoginInitialization';
import {
  clearManagedLoginCookies,
  readManagedCookieHeader,
  setLinuxDoCookieResponseBarrier
} from '@/platform/network/managedCookies';
import type { Fetcher } from '@/platform/network/request';
import type { CurrentNetworkProxyStatus } from '@/platform/network/useNetworkProxyRuntime';
import { accountQueryKeys, appQueryClient } from '@/platform/query/serverState';
import * as accountSessionStore from '@/platform/storage/accountSessionStore';
import {
  saveAccountSessionSnapshot,
  savePendingLinuxDoOtpAuth,
  type PendingLinuxDoOtpAuth
} from '@/platform/storage/accountSessionStore';
import { credentialVault } from '@/platform/storage/credentialVault';
import { QueryTestWrapper } from '../QueryTestWrapper';
import { seedLinuxDoAccount } from '../seedLinuxDoAccount';
import { settleLocalIdentityRestore } from '../settleLocalIdentityRestore';

type MockWebViewRecord = {
  testID: string;
  props: Record<string, unknown>;
  injectJavaScript: jest.Mock<(script: string) => void>;
};

let mockMountedWebViews: Map<string, MockWebViewRecord> = new Map();
let mockInlineStage1MountCount = 0;
let mockStage2MountCount = 0;
let mockStage2InjectedScripts: string[] = [];
let mockDecryptCallback =
  jest.fn<(keyAlias: string, payloadB64: string, otpB64: string) => Promise<{ payloadJson: string; otp: string }>>();
let mockGenerateKeyPair = jest.fn<(keyAlias: string) => Promise<string>>();
let mockDeleteKeyAlias = jest.fn<(keyAlias: string) => Promise<void>>();
let mockCleanupExpiredKeyAliases = jest.fn<(maxAgeMs?: number) => Promise<number>>();

jest.mock('react-native-safe-area-context', () => ({
  ...jest.requireActual<typeof import('react-native-safe-area-context')>('react-native-safe-area-context'),
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 })
}));

jest.mock('expo', () => ({
  ...jest.requireActual<typeof import('expo')>('expo'),
  requireOptionalNativeModule: jest.fn((name: string) =>
    name === 'UserApiKeyCrypto'
      ? {
          generateKeyPair: (...args: [string]) => mockGenerateKeyPair(...args),
          decryptCallback: (...args: [string, string, string]) => mockDecryptCallback(...args),
          deleteKeyAlias: (...args: [string]) => mockDeleteKeyAlias(...args),
          cleanupExpiredKeyAliases: (...args: [number?]) => mockCleanupExpiredKeyAliases(...args)
        }
      : null
  )
}));

jest.mock('expo-web-browser', () => ({
  openBrowserAsync: jest.fn(async () => ({ type: 'opened' }))
}));

jest.mock('react-native-webview', () => {
  const ReactModule = require('react') as typeof React;
  const { View } = require('react-native') as typeof import('react-native');
  return {
    WebView: ReactModule.forwardRef(function MockWebView(
      props: Record<string, unknown>,
      ref: React.ForwardedRef<unknown>
    ) {
      const testID = typeof props.testID === 'string' ? props.testID : 'unnamed-webview';
      const injectJavaScript = ReactModule.useMemo(
        () =>
          jest.fn((script: string) => {
            if (testID === 'stage2-clean-submit-webview') {
              mockStage2InjectedScripts.push(script);
            }
          }),
        [testID]
      );
      ReactModule.useImperativeHandle(
        ref,
        () => ({
          stopLoading: jest.fn(),
          injectJavaScript,
          reload: jest.fn(),
          postMessage: jest.fn()
        }),
        [injectJavaScript]
      );
      ReactModule.useLayoutEffect(() => {
        if (testID === 'inline-turnstile-webview') {
          mockInlineStage1MountCount += 1;
        }
      }, [testID]);
      ReactModule.useLayoutEffect(() => {
        if (testID === 'stage2-clean-submit-webview') {
          mockStage2MountCount += 1;
        }
        const record: MockWebViewRecord = { testID, props, injectJavaScript };
        mockMountedWebViews.set(testID, record);
        return () => {
          if (mockMountedWebViews.get(testID) === record) {
            mockMountedWebViews.delete(testID);
          }
        };
      }, [injectJavaScript, props, testID]);
      return ReactModule.createElement(View, { ...props, testID });
    })
  };
});

jest.mock('@/platform/network/managedCookies', () => ({
  ...jest.requireActual<typeof import('@/platform/network/managedCookies')>('@/platform/network/managedCookies'),
  setLinuxDoCookieResponseBarrier: jest.fn(async () => undefined),
  setLinuxDoMediaRecheck: jest.fn(async () => undefined),
  clearManagedLoginCookies: jest.fn(async () => true),
  readManagedCookieHeader: jest.fn(async () => ({ status: 'ok', header: '_t=tok; _rt=ref' }))
}));

jest.mock('@/platform/network/linuxDoLoginInitialization', () => ({
  waitForLinuxDoLoginInitialization: jest.fn(async () => true)
}));

jest.mock('@/platform/android/secureRandom', () => ({
  nativeSecureRandomHex: jest.fn()
}));

const VALID_HEX_OTP = '0123456789abcdef0123456789abcdef';
const VALID_PEM = '-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A\n-----END PUBLIC KEY-----';
const { waitForLinuxDoLoginInitialization: waitForActualLinuxDoInitialization } = jest.requireActual<
  typeof import('@/platform/network/linuxDoLoginInitialization')
>('@/platform/network/linuxDoLoginInitialization');

function seedNodeSeekAccount(id = '42', username = 'alice') {
  return accountSessionSnapshotFromEvent(createAccountSessionSnapshot('nodeseek'), {
    type: 'cookie-loaded',
    cookieSummary: ['session'],
    loggedIn: true,
    currentUser: {
      source: 'nodeseek',
      id,
      username,
      displayName: username,
      url: `https://www.nodeseek.com/space/${id}`
    }
  });
}

function emitWebViewMessage(
  testID: string,
  url: string,
  payload: Record<string, unknown>,
  record = mockMountedWebViews.get(testID)
) {
  if (!record) {
    throw new Error(`Expected mounted WebView "${testID}", mounted: [${[...mockMountedWebViews.keys()].join(', ')}]`);
  }
  const onMessage = record.props.onMessage as
    ((event: { nativeEvent: { data: string; url: string } }) => void) | undefined;
  if (!onMessage) {
    throw new Error(`WebView "${testID}" has no onMessage prop`);
  }
  onMessage({
    nativeEvent: {
      url,
      data: JSON.stringify(payload)
    }
  });
}

async function reportLinuxDoLoginPage(
  view: Awaited<ReturnType<typeof renderUnifiedRuntime>>['view'],
  path: string,
  status: 'logged-in' | 'logged-out',
  hasSessionInitialization = false,
  testID = 'login-webview'
) {
  const webView = view.getByTestId(testID, { includeHiddenElements: true });
  const url = 'https://linux.do' + path;
  await fireEvent(webView, 'mainFrameLoadStart', { nativeEvent: { url } });
  await fireEvent(webView, 'loadEnd', { nativeEvent: { url } });
  const probeId = mockMountedWebViews
    .get(testID)
    ?.injectJavaScript.mock.calls.map(([script]) => script.match(/__WZ_LINUXDO_LOGIN_PROBE_ID__ = (\d+)/)?.[1])
    .findLast(Boolean);
  expect(probeId).toBeDefined();
  const page = {
    type: 'linuxdo-webview',
    probeId: Number(probeId),
    documentKey: `${url}:${probeId}`,
    status,
    hasChallengeMarker: false,
    hasSessionInitialization
  };
  await act(async () => emitWebViewMessage(testID, 'https://linux.do', page));
  return page;
}

function extractStage1Nonce(testID: string): string {
  const record = mockMountedWebViews.get(testID);
  if (!record) throw new Error(`Missing Stage 1 WebView ${testID}`);
  const html = String((record.props.source as { html?: string })?.html || '');
  const match = /const nonce = ("[^"]+")/.exec(html);
  if (!match) throw new Error(`Could not extract nonce from ${testID}`);
  return JSON.parse(match[1]) as string;
}

function extractStage2AttemptId(testID = 'stage2-clean-submit-webview'): string {
  const record = mockMountedWebViews.get(testID);
  if (!record) throw new Error(`Missing Stage 2 WebView ${testID}`);
  const html = String((record.props.source as { html?: string })?.html || '');
  const match = /attemptId:\s*("[^"]+")/.exec(html);
  if (!match) throw new Error(`Could not extract attemptId from ${testID}`);
  return JSON.parse(match[1]) as string;
}

type HarnessProps = {
  appActive?: boolean;
  beforeRequest?: () => Promise<void>;
  contentSourcesReady?: boolean;
  discourseAuthRedirect?: DiscourseAuthRedirectEvent | null;
  enabledSources?: readonly Source[];
  initialAuthDeepLinkSettled?: boolean;
  onInitialAuthDeepLinkSettled?: () => void;
  openBrowserUrl?: (url: string) => Promise<unknown>;
  proxyEnabled?: boolean;
  readCurrentNetworkProxyStatus?: () => CurrentNetworkProxyStatus;
  webViewBlockMessage?: string;
};

async function renderUnifiedRuntime(
  site: 'linuxdo' | 'nodeseek' | 'yaohuo',
  fetcher: Fetcher,
  initialProps: HarnessProps = {}
) {
  const notify = jest.fn();
  let runtime!: ReturnType<typeof useAccountRuntime>;
  const enabledSources = initialProps.enabledSources ?? [site];

  function Harness(props: HarnessProps) {
    runtime = useAccountRuntime({
      appActive: props.appActive ?? true,
      beforeRequest: props.beforeRequest,
      contentSourcesReady: props.contentSourcesReady,
      discourseAuthRedirect: props.discourseAuthRedirect ?? null,
      enabledSources: props.enabledSources ?? enabledSources,
      fetcher,
      initialAuthDeepLinkSettled: props.initialAuthDeepLinkSettled ?? true,
      loginNavigation: { linuxdo: () => true, nodeseek: () => true, yaohuo: () => true, nodeimage: () => true },
      notify,
      nodeSeekRecoveryThreshold: 1,
      onInitialAuthDeepLinkSettled: props.onInitialAuthDeepLinkSettled,
      openBrowserUrl: props.openBrowserUrl,
      openUser: async () => undefined,
      proxyEnabled: props.proxyEnabled,
      readCurrentNetworkProxyStatus: props.readCurrentNetworkProxyStatus,
      ready: true,
      screen: 'more',
      webViewBlockMessage: props.webViewBlockMessage ?? ''
    });
    return runtime.hosts.element;
  }

  const view = await settleLocalIdentityRestore(site, () =>
    render(<Harness {...initialProps} />, { wrapper: QueryTestWrapper })
  );
  await waitFor(() => expect(runtime.read.sessionsReady).toBe(true));
  return {
    view,
    runtime: () => runtime,
    notify,
    rerender: (nextProps: HarnessProps) => view.rerender(<Harness {...initialProps} {...nextProps} />)
  };
}

let secureStoreGetSpy: jest.SpiedFunction<typeof SecureStore.getItemAsync>;
let secureStoreDeleteSpy: jest.SpiedFunction<typeof SecureStore.deleteItemAsync>;
let randomSeq = 0;

beforeEach(async () => {
  await AsyncStorage.clear();
  await AsyncStorage.setItem('account-session.migration.v1', '1');
  appQueryClient.clear();
  mockMountedWebViews = new Map();
  mockInlineStage1MountCount = 0;
  mockStage2MountCount = 0;
  mockStage2InjectedScripts = [];
  randomSeq = 0;
  secureStoreGetSpy = jest.spyOn(SecureStore, 'getItemAsync').mockResolvedValue(null);
  secureStoreDeleteSpy = jest.spyOn(SecureStore, 'deleteItemAsync').mockResolvedValue(undefined);
  jest.mocked(nativeSecureRandomHex).mockImplementation(async () => `deadbeef${String(++randomSeq).padStart(24, '0')}`);
  jest.mocked(setLinuxDoCookieResponseBarrier).mockReset().mockResolvedValue(undefined);
  jest.mocked(readManagedCookieHeader).mockReset().mockResolvedValue({ status: 'ok', header: '_t=tok; _rt=ref' });
  jest.mocked(waitForLinuxDoLoginInitialization).mockReset().mockResolvedValue(true);
  mockGenerateKeyPair.mockReset().mockResolvedValue(VALID_PEM);
  mockDecryptCallback.mockReset();
  mockDeleteKeyAlias.mockReset().mockResolvedValue(undefined);
  mockCleanupExpiredKeyAliases.mockReset().mockResolvedValue(0);
});

afterEach(() => {
  secureStoreGetSpy.mockRestore();
  secureStoreDeleteSpy.mockRestore();
  jest.useRealTimers();
});

describe('linux.do login close and cookie handoff', () => {
  it('blocks every login method after the native cookie barrier failed to prepare', async () => {
    await saveAccountSessionSnapshot(seedLinuxDoAccount());
    jest.mocked(setLinuxDoCookieResponseBarrier).mockImplementation(async (_blocked, reason) => {
      if (reason === 'surface-open') throw new Error('native cookie barrier unavailable');
    });
    const { view, runtime } = await renderUnifiedRuntime('linuxdo', async () => new Response('unused'));
    try {
      await act(async () => runtime().center.handleAccountCenterCommand({ type: 'open-login', site: 'linuxdo' }));
      expect(await view.findByText(/登录会话交接未完成/)).toBeTruthy();
      expect(view.queryByTestId('custom-login-account-input')).toBeNull();
      expect(view.queryByTestId('login-method-legacy-webview')).toBeNull();
      expect(mockMountedWebViews.size).toBe(0);
    } finally {
      await view.unmount();
    }
  });

  it('waits for the linux.do WebView to unmount when another site replaces it', async () => {
    await saveAccountSessionSnapshot(seedLinuxDoAccount());
    const { view, runtime } = await renderUnifiedRuntime(
      'linuxdo',
      async () => Response.json({ current_user: { id: 'alice', username: 'alice' } }),
      { enabledSources: ['linuxdo', 'yaohuo'] }
    );
    const barrier = jest.mocked(setLinuxDoCookieResponseBarrier);
    const mountedAtRelease = jest.fn();
    try {
      await act(async () => runtime().center.handleAccountCenterCommand({ type: 'open-login', site: 'linuxdo' }));
      await fireEvent.press(await view.findByTestId('login-method-legacy-webview'));
      await view.findByTestId('login-webview');
      barrier.mockImplementation(async (blocked, reason) => {
        if (!blocked && reason === 'surface-close') mountedAtRelease(mockMountedWebViews.has('login-webview'));
      });
      await act(async () => {
        await runtime().center.handleAccountCenterCommand({ type: 'open-login', site: 'yaohuo' });
      });
      await waitFor(() => expect(mountedAtRelease).toHaveBeenCalledWith(false));
      expect(mountedAtRelease).not.toHaveBeenCalledWith(true);
    } finally {
      await view.unmount();
    }
  });

  it.each(['clean', 'unknown identity', 'LDC handoff'] as const)(
    'settles an untouched login after %s',
    async (entry) => {
      const alice = seedLinuxDoAccount();
      await saveAccountSessionSnapshot(alice);
      const probe = jest.fn(async () => Response.json({ current_user: { id: 'alice', username: 'alice' } }));
      const { view, runtime } = await renderUnifiedRuntime('linuxdo', probe);
      try {
        await act(async () => {
          if (entry === 'unknown identity') {
            appQueryClient.setQueryData(accountQueryKeys.snapshot('linuxdo'), { ...alice, identityTrust: 'unknown' });
          } else if (entry === 'LDC handoff') {
            runtime().center.linuxDoCredit.open();
          }
          await runtime().center.handleAccountCenterCommand({ type: 'open-login', site: 'linuxdo' });
        });
        await view.findByTestId('custom-login-account-input');
        await fireEvent.press(view.getByTestId('unified-login-close'));
        await waitFor(() =>
          expect(runtime().read.notificationPrivateAccessAllowed('linuxdo', 'linuxdo:alice', 'foreground-read')).toBe(
            true
          )
        );
        expect(probe).toHaveBeenCalledTimes(entry === 'clean' ? 0 : 1);
        expect((await accountSessionStore.loadAccountSessionSnapshot('linuxdo'))?.handoffPending).toBeUndefined();
      } finally {
        await view.unmount();
      }
    }
  );

  it.each(['restart', 'original verification page'] as const)(
    'settles immediate close according to initialization evidence after %s',
    async (entry) => {
      await saveAccountSessionSnapshot(seedLinuxDoAccount());
      const probe = jest.fn(async () => Response.json({ current_user: { id: '9', username: 'bob' } }));
      const fetcher: Fetcher = async (url) =>
        String(url).endsWith('/session/current.json') ? probe() : new Response('ip=192.0.2.17\nhttp=h2\n');
      const ui = await renderUnifiedRuntime('linuxdo', fetcher);
      const { view, runtime } = ui;
      const openCustomLogin = () =>
        act(async () => runtime().center.handleAccountCenterCommand({ type: 'open-login', site: 'linuxdo' }));
      try {
        if (entry === 'restart') {
          const finishSubmit = await submitFixtureLogin('linuxdo', ui, 'bob');
          jest.mocked(waitForLinuxDoLoginInitialization).mockResolvedValueOnce(false);
          await finishSubmit({ outcome: 'discourse-session', userId: '9', username: 'bob' });
          await view.findByTestId('login-confirmation-pending');
          await fireEvent.press(view.getByText('重新登录'));
        } else {
          await act(async () => runtime().hosts.showLinuxDoVerification('登录'));
          await view.findByTestId('unnamed-webview');
          expect(view.getByText('检测登录')).toBeTruthy();
          await openCustomLogin();
        }
        await view.findByTestId('custom-login-account-input');
        expect(probe).not.toHaveBeenCalled();
        await fireEvent.press(view.getByTestId('unified-login-close'));
        if (entry === 'restart') {
          expect(probe).not.toHaveBeenCalled();
          expect(runtime().read.accountSessionViewModels.linuxdo.canWrite).toBe(false);
          expect((await accountSessionStore.loadAccountSessionSnapshot('linuxdo'))?.handoffPending).toBe(true);
          return;
        }
        await waitFor(() => expect(probe).toHaveBeenCalledTimes(1));
        await waitFor(() =>
          expect(runtime().read.notificationPrivateAccessAllowed('linuxdo', 'linuxdo:bob', 'foreground-read')).toBe(
            true
          )
        );
        expect(runtime().read.notificationPrivateAccessAllowed('linuxdo', 'linuxdo:alice', 'foreground-read')).toBe(
          false
        );
        const saved = await accountSessionStore.loadAccountSessionSnapshot('linuxdo');
        expect(saved?.currentUser?.username).toBe('bob');
        expect(saved?.handoffPending).toBeUndefined();
      } finally {
        await view.unmount();
      }
    }
  );

  it.each(['legacy-webview', 'github-oauth', 'rejected', 'preflight-error'] as const)(
    'reconciles on close from %s without waiting for session initialization',
    async (entry) => {
      await saveAccountSessionSnapshot(seedLinuxDoAccount());
      const probe = jest.fn(async () => Response.json({ current_user: { id: 'alice', username: 'alice' } }));
      const ui = await renderUnifiedRuntime('linuxdo', probe);
      const { view, runtime } = ui;
      try {
        if (entry === 'legacy-webview' || entry === 'github-oauth') {
          await act(async () => runtime().center.handleAccountCenterCommand({ type: 'open-login', site: 'linuxdo' }));
          await fireEvent.press(view.getByTestId(`login-method-${entry}`));
          await view.findByTestId('login-webview');
        } else {
          const finishSubmit = await submitFixtureLogin('linuxdo', ui);
          await finishSubmit({
            outcome: entry === 'rejected' ? 'rejected' : 'uncertain',
            writeSent: entry === 'rejected',
            message: '登录失败 fixture',
            reason: 'timeout'
          });
          await view.findByText('登录失败 fixture');
        }
        await fireEvent.press(view.getByTestId('unified-login-close'));
        await waitFor(() => expect(probe).toHaveBeenCalledTimes(1));
        await waitFor(() =>
          expect(runtime().read.notificationPrivateAccessAllowed('linuxdo', 'linuxdo:alice', 'foreground-read')).toBe(
            true
          )
        );
      } finally {
        await view.unmount();
      }
    }
  );

  it('holds private access when a submitted login closes before initialization completes', async () => {
    await saveAccountSessionSnapshot(seedLinuxDoAccount());
    const probe = jest.fn(async () => Response.json({ current_user: { id: 9, username: 'bob' } }));
    const ui = await renderUnifiedRuntime('linuxdo', probe);
    const { view, runtime } = ui;
    try {
      const finishSubmit = await submitFixtureLogin('linuxdo', ui, 'bob');
      jest.mocked(waitForLinuxDoLoginInitialization).mockResolvedValueOnce(false);
      await finishSubmit({ outcome: 'discourse-session', userId: '9', username: 'bob' });
      await view.findByTestId('login-confirmation-pending');
      await fireEvent.press(view.getByTestId('unified-login-close'));

      expect(probe).not.toHaveBeenCalled();
      expect(runtime().read.notificationPrivateAccessAllowed('linuxdo', 'linuxdo:alice', 'foreground-read')).toBe(
        false
      );
      expect((await accountSessionStore.loadAccountSessionSnapshot('linuxdo'))?.handoffPending).toBe(true);
    } finally {
      await view.unmount();
    }
  });

  it('waits for a new durable marker when login is reopened during the previous identity save', async () => {
    const site = 'linuxdo';
    await saveAccountSessionSnapshot(seedLinuxDoAccount());
    const ui = await renderUnifiedRuntime(site, async () =>
      Response.json({ current_user: { id: 'alice', username: 'alice' } })
    );
    const { view, runtime } = ui;
    const releaseSave = Promise.withResolvers<void>();
    const saveStarted = jest.fn();
    const storage = jest.spyOn(AsyncStorage, 'setItem');
    const write = storage.getMockImplementation()!;
    storage.mockImplementation(async (key, value) => {
      if (key === 'account-session.v1.linuxdo' && !JSON.parse(value).handoffPending && !saveStarted.mock.calls.length) {
        saveStarted();
        await releaseSave.promise;
      }
      return write(key, value);
    });
    try {
      const finishSubmit = await submitFixtureLogin(site, ui);
      await finishSubmit({ outcome: 'discourse-session', userId: 'alice', username: 'alice' });
      await waitFor(() => expect(saveStarted).toHaveBeenCalledTimes(1));

      await act(async () => runtime().center.handleAccountCenterCommand({ type: 'open-login', site }));
      expect(view.queryByTestId('custom-login-account-input')).toBeNull();
      await act(async () => releaseSave.resolve());
      expect(await view.findByTestId('custom-login-account-input')).toBeTruthy();
      expect((await accountSessionStore.loadAccountSessionSnapshot(site))?.handoffPending).toBe(true);
      expect(runtime().read.notificationPrivateAccessAllowed(site, 'linuxdo:alice', 'foreground-read')).toBe(false);
    } finally {
      await act(async () => releaseSave.resolve());
      storage.mockImplementation(write);
      await view.unmount();
    }
  });

  it.each([
    'anonymous',
    'observed logout',
    'observed logout then backed out',
    'observed logout then reopened',
    'restarted login',
    'existing session',
    'existing session reopened'
  ] as const)('closes the legacy WebView with an unfinished page probe after %s', async (entry) => {
    const site = 'linuxdo';
    const existingSession = entry === 'existing session' || entry === 'existing session reopened';
    await saveAccountSessionSnapshot(
      entry === 'anonymous' ? { ...createAccountSessionSnapshot(site), identityTrust: 'none' } : seedLinuxDoAccount()
    );
    const probe = jest.fn(async () =>
      Response.json({
        current_user: existingSession ? { id: 'alice', username: 'alice' } : { id: '9', username: 'bob' }
      })
    );
    const ui = await renderUnifiedRuntime(site, probe);
    const { view, runtime } = ui;
    try {
      if (entry === 'restarted login') {
        const finishSubmit = await submitFixtureLogin(site, ui, 'bob');
        jest.mocked(waitForLinuxDoLoginInitialization).mockResolvedValueOnce(false);
        await finishSubmit({ outcome: 'discourse-session', userId: '9', username: 'bob' });
        await view.findByTestId('login-confirmation-pending');
        await fireEvent.press(view.getByText('重新登录'));
      } else {
        await act(async () => runtime().center.handleAccountCenterCommand({ type: 'open-login', site }));
      }
      async function openLegacy() {
        await fireEvent.press(await view.findByTestId('login-method-legacy-webview'));
        await view.findByTestId('login-webview');
      }
      await openLegacy();
      if (entry.startsWith('observed logout')) {
        await reportLinuxDoLoginPage(view, '/login', 'logged-out');
      }
      await reportLinuxDoLoginPage(view, '/latest', 'logged-in');
      if (entry === 'observed logout then backed out' || entry.endsWith('reopened')) {
        await fireEvent.press(view.getByTestId('unified-login-back'));
        if (entry.endsWith('reopened')) {
          await openLegacy();
          await reportLinuxDoLoginPage(view, '/latest', 'logged-in');
        }
      }
      await fireEvent.press(view.getByTestId('unified-login-close'));
      if (existingSession) {
        await waitFor(() =>
          expect(runtime().read.notificationPrivateAccessAllowed(site, 'linuxdo:alice', 'foreground-read')).toBe(true)
        );
        expect(probe).toHaveBeenCalledTimes(1);
      } else {
        expect(probe).not.toHaveBeenCalled();
        expect(runtime().read.accountSessionViewModels.linuxdo.canWrite).toBe(false);
        expect((await accountSessionStore.loadAccountSessionSnapshot(site))?.handoffPending).toBe(true);
      }
    } finally {
      await view.unmount();
    }
  });

  it('holds the handoff when GitHub OAuth is closed while the native Cookie proof is pending', async () => {
    await saveAccountSessionSnapshot(seedLinuxDoAccount());
    const cookies = Promise.withResolvers<{ status: 'ok'; header: string }>();
    const probe = jest.fn<Fetcher>(async () => Response.json({ current_user: { id: 9, username: 'bob' } }));
    const { view, runtime } = await renderUnifiedRuntime('linuxdo', probe);
    try {
      await act(async () => runtime().center.handleAccountCenterCommand({ type: 'open-login', site: 'linuxdo' }));
      await fireEvent.press(await view.findByTestId('login-method-github-oauth'));
      await view.findByTestId('login-webview');
      jest.mocked(readManagedCookieHeader).mockImplementationOnce(() => cookies.promise);
      await reportLinuxDoLoginPage(view, '/latest', 'logged-in', true);
      await fireEvent.press(view.getByTestId('unified-login-close'));

      expect(probe).not.toHaveBeenCalled();
      expect(runtime().read.accountSessionViewModels.linuxdo.canWrite).toBe(false);
      expect((await accountSessionStore.loadAccountSessionSnapshot('linuxdo'))?.handoffPending).toBe(true);
    } finally {
      await act(async () => cookies.resolve({ status: 'ok', header: '_t=tok' }));
      await view.unmount();
    }
  });

  it.each(['anonymous', 'logged-in'] as const)(
    'reports logout only when the previous session was logged in (%s)',
    async (previous) => {
      const site = 'linuxdo';
      await saveAccountSessionSnapshot(
        previous === 'anonymous'
          ? { ...createAccountSessionSnapshot(site), identityTrust: 'none' }
          : seedLinuxDoAccount()
      );
      const probe = jest.fn(async () => Response.json({ current_user: null }));
      const { view, runtime, notify } = await renderUnifiedRuntime(site, probe);
      try {
        await act(async () => runtime().center.handleAccountCenterCommand({ type: 'open-login', site }));
        await fireEvent.press(await view.findByTestId('login-method-legacy-webview'));
        await view.findByTestId('login-webview');
        await fireEvent.press(view.getByTestId('unified-login-close'));
        await waitFor(async () =>
          expect(await accountSessionStore.loadAccountSessionSnapshot(site)).toMatchObject({ identityTrust: 'none' })
        );
        expect(probe).toHaveBeenCalledTimes(1);
        const logoutNotices = notify.mock.calls.filter(([message]) => message === '已退出登录，已切换为匿名模式');
        expect(logoutNotices).toHaveLength(previous === 'logged-in' ? 1 : 0);
      } finally {
        await view.unmount();
      }
    }
  );
});

describe('UnifiedLoginModal Section 8.2 #4: inline Turnstile zero auto-submit & Aliyun V3 contract', () => {
  it('fills native NodeSeek credentials without submitting and emits 0 login POSTs when inline Turnstile completes (LIVE-ACCOUNT-02)', async () => {
    const readForFill = jest.spyOn(credentialVault, 'readForFill').mockResolvedValue({
      site: 'nodeseek',
      account: 'ns_alice',
      password: 'top-secret-fixture',
      updatedAt: 1
    });
    const getSummary = jest.spyOn(credentialVault, 'getSummary').mockImplementation(async (site) => ({
      site,
      state: 'saved',
      hasCredential: true,
      protection: 'biometric'
    }));
    const fetcher = jest.fn<Fetcher>(
      async () => new Response('<html><a class="Username" href="/space/42">ns_alice</a></html>')
    );

    const { view, runtime } = await renderUnifiedRuntime('nodeseek', fetcher);
    try {
      await waitFor(() => expect(runtime().center.credentials.credentialSummaries.nodeseek.hasCredential).toBe(true));
      const entry = createSiteAccountViews(
        runtime().read.accountSessionViewModels,
        runtime().center.credentials.credentialSummaries
      ).find((item) => item.site === 'nodeseek')?.primaryCommand;
      if (!entry) throw new Error('Missing NodeSeek account action');
      await act(async () => {
        await runtime().center.handleAccountCenterCommand(entry);
      });
      await waitFor(() => expect(view.getByTestId('inline-turnstile-webview')).toBeTruthy());
      expect(readForFill).not.toHaveBeenCalled();
      expect(view.getByTestId('custom-login-account-input').props.value).toBe('');
      expect(view.getByTestId('custom-login-secret-input').props.value).toBe('');

      // Saved credential fill populates inputs only and never auto-submits.
      await fireEvent.press(view.getByTestId('fill-saved-credential-button'));
      await waitFor(() => {
        expect(view.getByTestId('custom-login-account-input').props.value).toBe('ns_alice');
        expect(view.getByTestId('custom-login-secret-input').props.value).toBe('top-secret-fixture');
      });
      expect(readForFill).toHaveBeenCalledTimes(1);

      // Stage 1 inline Turnstile never receives credentials.
      const stage1Html = String(
        (mockMountedWebViews.get('inline-turnstile-webview')?.props.source as { html?: string })?.html
      );
      expect(stage1Html).not.toContain('top-secret-fixture');
      expect(stage1Html).not.toContain('ns_alice');

      // Inline Turnstile completes on its own -> MUST NOT mount Stage 2 or send any POST!
      const nonce = extractStage1Nonce('inline-turnstile-webview');
      await act(async () => {
        emitWebViewMessage('inline-turnstile-webview', 'https://www.nodeseek.com', {
          type: 'stage1-token',
          site: 'nodeseek',
          provider: 'turnstile',
          nonce,
          token: 'turnstile-tok-123',
          obtainedAt: Date.now()
        });
      });

      expect(mockStage2MountCount).toBe(0);
      expect(mockStage2InjectedScripts).toHaveLength(0);
      expect(view.queryByTestId('stage2-clean-submit-webview', { includeHiddenElements: true })).toBeNull();
      expect(view.getByTestId('inline-turnstile-webview')).toBeTruthy();

      // Explicit user click on 登录 -> Stage 1 unmounts FIRST, then Stage 2 mounts & executes once.
      await fireEvent.press(view.getByTestId('custom-login-submit-button'));
      await waitFor(() => expect(view.queryByTestId('inline-turnstile-webview')).toBeNull());
      await waitFor(() =>
        expect(view.getByTestId('stage2-clean-submit-webview', { includeHiddenElements: true })).toBeTruthy()
      );
      expect(mockStage2MountCount).toBe(1);

      const attemptId = extractStage2AttemptId();
      await act(async () => {
        emitWebViewMessage('stage2-clean-submit-webview', 'https://www.nodeseek.com', {
          type: 'stage2-ready',
          site: 'nodeseek',
          attemptId
        });
      });
      expect(mockStage2InjectedScripts).toHaveLength(1);
      expect(mockStage2InjectedScripts[0]).toContain('/api/account/signIn');
    } finally {
      readForFill.mockRestore();
      getSummary.mockRestore();
      await view.unmount();
    }
  });

  it('handles Yaohuo Aliyun V3 userDismiss cleanly, then unmounts Stage 1 on success(param) + hide() and displays waiting-for-site status while Stage 2 runs', async () => {
    const fetcher = jest.fn<Fetcher>(
      async () =>
        new Response(
          '<div class="top2"><a href="/myfile.aspx">我的地盘</a><a href="/bbs/userinfo.aspx?touserid=7">yh_alice</a><a href="/bbs/book_list_search.aspx">帖子</a><a href="/bbs/messagelist.aspx">信箱</a></div>'
        )
    );
    const { view, runtime } = await renderUnifiedRuntime('yaohuo', fetcher);
    try {
      await act(async () => {
        await runtime().center.handleAccountCenterCommand({ type: 'open-login-with-fill', site: 'yaohuo' });
      });
      await waitFor(() => expect(view.getByTestId('custom-login-form-view')).toBeTruthy());

      // Switch to Aliyun engine and enter credentials.
      await fireEvent.press(view.getByText('阿里云'));
      await waitFor(() => expect(view.getByTestId('yaohuo-captcha-status-aliyun')).toBeTruthy());
      await fireEvent.changeText(view.getByTestId('custom-login-account-input'), 'yh_alice');
      await fireEvent.changeText(view.getByTestId('custom-login-secret-input'), 'yh-secret');

      // Click 登录 -> expands popup Stage 1 for Aliyun V3 inside the same Modal.
      await fireEvent.press(view.getByTestId('custom-login-submit-button'));
      await waitFor(() => expect(view.getByTestId('popup-stage1-webview-aliyun')).toBeTruthy());
      expect(mockStage2MountCount).toBe(0);
      expect(view.getByTestId('custom-login-form-view', { includeHiddenElements: true })).toBeTruthy();
      expect(view.queryByTestId('custom-login-form-view')).toBeNull();

      const sheetWebView = mockMountedWebViews.get('popup-stage1-webview-aliyun');
      await fireEvent.press(view.getByRole('button', { name: '全屏显示验证码' }));
      expect(view.getByRole('button', { name: '收起验证码' })).toBeTruthy();
      expect(mockMountedWebViews.get('popup-stage1-webview-aliyun')?.injectJavaScript).toBe(
        sheetWebView?.injectJavaScript
      );
      expect(mockMountedWebViews.get('popup-stage1-webview-aliyun')?.props.source).toBe(sheetWebView?.props.source);
      await fireEvent.press(view.getByRole('button', { name: '收起验证码' }));
      expect(view.getByRole('button', { name: '全屏显示验证码' })).toBeTruthy();
      expect(mockMountedWebViews.get('popup-stage1-webview-aliyun')?.injectJavaScript).toBe(
        sheetWebView?.injectJavaScript
      );

      // Verify Aliyun V3 HTML uses initAliyunCaptcha + instance.hide() and never receives credentials.
      const aliyunHtml = String(
        (mockMountedWebViews.get('popup-stage1-webview-aliyun')?.props.source as { html?: string })?.html
      );
      expect(aliyunHtml).toContain('initAliyunCaptcha');
      expect(aliyunHtml).toContain('.hide');
      expect(aliyunHtml).not.toContain('yh-secret');

      // userDismiss returns cleanly to custom_form without error.
      const firstNonce = extractStage1Nonce('popup-stage1-webview-aliyun');
      await act(async () => {
        emitWebViewMessage('popup-stage1-webview-aliyun', 'https://www.yaohuo.me', {
          type: 'stage1-close',
          site: 'yaohuo',
          provider: 'aliyun',
          nonce: firstNonce,
          reason: 'userDismiss'
        });
      });
      await waitFor(() => expect(view.getByTestId('custom-login-form-view')).toBeTruthy());
      expect(view.queryByTestId('custom-login-notice')).toBeNull();
      expect(mockStage2MountCount).toBe(0);

      // Re-open Aliyun popup and emit V3 success(param) payload.
      await fireEvent.press(view.getByTestId('custom-login-submit-button'));
      await waitFor(() => expect(view.getByTestId('popup-stage1-webview-aliyun')).toBeTruthy());
      const secondNonce = extractStage1Nonce('popup-stage1-webview-aliyun');
      await act(async () => {
        emitWebViewMessage('popup-stage1-webview-aliyun', 'https://www.yaohuo.me', {
          type: 'stage1-token',
          site: 'yaohuo',
          provider: 'aliyun',
          nonce: secondNonce,
          captchaVerifyParam: '{"scene":"1nbwpa1e","token":"v3-ok"}',
          obtainedAt: Date.now()
        });
      });

      // Stage 1 unmounted, UI shows exact waiting copy, Stage 2 executes GET -> POST /waplogin.aspx.
      await waitFor(() => expect(view.queryByTestId('popup-stage1-webview-aliyun')).toBeNull());
      expect(view.getByText('已取得验证参数，正在等待站点确认…')).toBeTruthy();
      await waitFor(() =>
        expect(view.getByTestId('stage2-clean-submit-webview', { includeHiddenElements: true })).toBeTruthy()
      );
      const attemptId = extractStage2AttemptId();
      await act(async () => {
        emitWebViewMessage('stage2-clean-submit-webview', 'https://www.yaohuo.me', {
          type: 'stage2-ready',
          site: 'yaohuo',
          attemptId
        });
      });
      expect(mockStage2InjectedScripts).toHaveLength(1);
      expect(mockStage2InjectedScripts[0]).toContain('/waplogin.aspx');
    } finally {
      await view.unmount();
    }
  });

  it('keeps Yaohuo inline Cloudflare Turnstile at 0 POSTs until explicit submit and supports EngageLab popup Stage 1 -> Stage 2', async () => {
    const fetcher = jest.fn<Fetcher>(
      async () =>
        new Response(
          '<div class="top2"><a href="/myfile.aspx">我的地盘</a><a href="/bbs/userinfo.aspx?touserid=7">yh_alice</a><a href="/bbs/book_list_search.aspx">帖子</a><a href="/bbs/messagelist.aspx">信箱</a></div>'
        )
    );
    const { view, runtime } = await renderUnifiedRuntime('yaohuo', fetcher);
    try {
      await act(async () => {
        await runtime().center.handleAccountCenterCommand({ type: 'open-login-with-fill', site: 'yaohuo' });
      });
      await waitFor(() => expect(view.getByTestId('inline-turnstile-webview')).toBeTruthy());
      await fireEvent.changeText(view.getByTestId('custom-login-account-input'), 'yh_alice');
      await fireEvent.changeText(view.getByTestId('custom-login-secret-input'), 'yh-secret');

      // Cloudflare Turnstile ready NEVER auto-submits.
      const cfNonce = extractStage1Nonce('inline-turnstile-webview');
      await act(async () => {
        emitWebViewMessage('inline-turnstile-webview', 'https://www.yaohuo.me', {
          type: 'stage1-token',
          site: 'yaohuo',
          provider: 'turnstile',
          nonce: cfNonce,
          token: 'yh-cf-tok',
          obtainedAt: Date.now()
        });
      });
      expect(mockStage2MountCount).toBe(0);
      expect(mockStage2InjectedScripts).toHaveLength(0);

      // Switch to EngageLab -> popup Stage 1 -> Stage 2.
      await fireEvent.press(view.getByText('EngageLab'));
      await waitFor(() => expect(view.getByTestId('yaohuo-captcha-status-engagelab')).toBeTruthy());
      await fireEvent.press(view.getByTestId('custom-login-submit-button'));
      await waitFor(() => expect(view.getByTestId('popup-stage1-webview-engagelab')).toBeTruthy());

      const elHtml = String(
        (mockMountedWebViews.get('popup-stage1-webview-engagelab')?.props.source as { html?: string })?.html
      );
      expect(elHtml).toContain('initGeetest');
      expect(elHtml).not.toContain('yh-secret');

      const elNonce = extractStage1Nonce('popup-stage1-webview-engagelab');
      await act(async () => {
        emitWebViewMessage('popup-stage1-webview-engagelab', 'https://www.yaohuo.me', {
          type: 'stage1-token',
          site: 'yaohuo',
          provider: 'engagelab',
          nonce: elNonce,
          lotNumber: 'lot-1',
          captchaOutput: 'out-1',
          passToken: 'pass-1',
          genTime: '1700000000',
          obtainedAt: Date.now()
        });
      });
      await waitFor(() => expect(view.queryByTestId('popup-stage1-webview-engagelab')).toBeNull());
      await waitFor(() =>
        expect(view.getByTestId('stage2-clean-submit-webview', { includeHiddenElements: true })).toBeTruthy()
      );
      const attemptId = extractStage2AttemptId();
      await act(async () => {
        emitWebViewMessage('stage2-clean-submit-webview', 'https://www.yaohuo.me', {
          type: 'stage2-ready',
          site: 'yaohuo',
          attemptId
        });
      });
      expect(mockStage2InjectedScripts).toHaveLength(1);
      expect(mockStage2InjectedScripts[0]).toContain('elLotNumber');
    } finally {
      await view.unmount();
    }
  });
});

async function submitFixtureLogin(
  site: 'linuxdo' | 'nodeseek' | 'yaohuo',
  ui: Awaited<ReturnType<typeof renderUnifiedRuntime>>,
  account = 'alice'
) {
  await act(async () => ui.runtime().center.handleAccountCenterCommand({ type: 'open-login', site }));
  return submitFixtureCredentials(site, ui.view, account);
}

async function submitFixtureCredentials(
  site: 'linuxdo' | 'nodeseek' | 'yaohuo',
  view: Awaited<ReturnType<typeof renderUnifiedRuntime>>['view'],
  account: string
) {
  const origin = new URL(LOGIN_FORM_ADAPTERS[site].loginUrl).origin;
  await fireEvent.changeText(await view.findByTestId('custom-login-account-input'), account);
  await fireEvent.changeText(view.getByTestId('custom-login-secret-input'), 'fixture');
  if (site === 'linuxdo') await fireEvent.press(view.getByTestId('custom-login-submit-button'));
  const widget = site === 'linuxdo' ? 'popup-stage1-webview-hcaptcha' : 'inline-turnstile-webview';
  const nonce = extractStage1Nonce(widget);
  await act(async () =>
    emitWebViewMessage(widget, origin, {
      type: 'stage1-token',
      site,
      provider: site === 'linuxdo' ? 'hcaptcha' : 'turnstile',
      nonce,
      token: 'fixture',
      obtainedAt: Date.now()
    })
  );
  if (site !== 'linuxdo') await fireEvent.press(view.getByTestId('custom-login-submit-button'));
  const attemptId = extractStage2AttemptId();
  return async (result: Record<string, unknown>) =>
    act(async () =>
      emitWebViewMessage('stage2-clean-submit-webview', origin, {
        type: 'stage2-result',
        site,
        attemptId,
        writeSent: true,
        ...result
      })
    );
}

describe('Account confirmation requests', () => {
  it.each([false, true])(
    'confirms a Yaohuo credential receipt only for the reported account (match: %s)',
    async (matches) => {
      const site = 'yaohuo';
      await saveAccountSessionSnapshot({ ...createAccountSessionSnapshot(site), identityTrust: 'none' });
      const page =
        '<div class="top2"><a href="/myfile.aspx">我的地盘</a><a href="/bbs/userinfo.aspx?touserid=42">空间</a><a href="/bbs/book_list_search.aspx">帖子</a><a href="/bbs/messagelist.aspx">信箱</a></div>';
      const ui = await renderUnifiedRuntime(site, async () => new Response(page));
      try {
        const submit = await submitFixtureLogin(site, ui);
        await submit({ outcome: 'credential-submit', userId: matches ? '42' : '7' });
        if (matches) {
          await waitFor(() => expect(ui.view.queryByTestId('unified-login-header')).toBeNull());
          expect(ui.runtime().read.accountSessionViewModels.yaohuo.currentUser?.id).toBe('42');
        } else {
          expect(await ui.view.findByText(/站点返回身份与当前读取到的/)).toBeTruthy();
          expect(ui.view.getByTestId('unified-login-header')).toBeTruthy();
          expect((await accountSessionStore.loadAccountSessionSnapshot(site))?.handoffPending).toBe(true);
        }
      } finally {
        await ui.view.unmount();
      }
    }
  );
  it.each(['initial', 'during-key-generation'] as const)(
    'requires a healthy system route before external browser handoff (%s)',
    async (when) => {
      const blocked = { mode: 'system', applyKind: 'failed', blockMessage: '代理读取失败' } as const;
      let live: CurrentNetworkProxyStatus =
        when === 'initial' ? blocked : { mode: 'system', applyKind: 'disabled', blockMessage: '' };
      const key = Promise.withResolvers<string>();
      mockGenerateKeyPair.mockImplementation(() => key.promise);
      const open = jest.fn(async () => ({ type: 'opened' }));
      const ui = await renderUnifiedRuntime('linuxdo', async () => Response.json({}), {
        readCurrentNetworkProxyStatus: () => live,
        openBrowserUrl: open
      });
      try {
        await act(async () => ui.runtime().center.handleAccountCenterCommand({ type: 'open-login', site: 'linuxdo' }));
        const button = await ui.view.findByTestId('login-method-browser-otp');
        await fireEvent.press(button);
        if (when === 'initial') expect(button.props.accessibilityState.disabled).toBe(true);
        else await waitFor(() => expect(mockGenerateKeyPair).toHaveBeenCalledTimes(1));
        live = blocked;
        await act(async () => key.resolve(VALID_PEM));
        expect(open).not.toHaveBeenCalled();
      } finally {
        key.resolve(VALID_PEM);
        await ui.view.unmount();
      }
    }
  );

  it('keeps the browser attempt while reopening is blocked and explains the network failure', async () => {
    let live: CurrentNetworkProxyStatus = { mode: 'system', applyKind: 'disabled', blockMessage: '' };
    const open = jest.fn(async () => ({ type: 'opened' }));
    const ui = await renderUnifiedRuntime('linuxdo', async () => Response.json({}), {
      openBrowserUrl: open,
      readCurrentNetworkProxyStatus: () => live
    });
    try {
      await act(async () => ui.runtime().center.handleAccountCenterCommand({ type: 'open-login', site: 'linuxdo' }));
      await fireEvent.press(await ui.view.findByTestId('login-method-browser-otp'));
      await waitFor(() => expect(open).toHaveBeenCalledTimes(1));
      live = { mode: 'system', applyKind: 'failed', blockMessage: '代理读取失败' };
      await ui.rerender({ webViewBlockMessage: live.blockMessage });
      expect(ui.view.getByText('代理读取失败')).toBeTruthy();
      await fireEvent.press(ui.view.getByTestId('browser-otp-reopen'));
      expect(mockGenerateKeyPair).toHaveBeenCalledTimes(1);
      expect(open).toHaveBeenCalledTimes(1);
    } finally {
      await ui.view.unmount();
    }
  });

  it.each(['nodeseek', 'linuxdo', 'yaohuo'] as const)(
    'does not resubmit %s login across a proxy interruption',
    async (site) => {
      let live: CurrentNetworkProxyStatus = { mode: 'system', applyKind: 'disabled', blockMessage: '' };
      const ui = await renderUnifiedRuntime(site, async () => Response.json({}), {
        readCurrentNetworkProxyStatus: () => live
      });
      try {
        await submitFixtureLogin(site, ui);
        const attemptId = extractStage2AttemptId();
        const origin = new URL(LOGIN_FORM_ADAPTERS[site].loginUrl).origin;
        const ready = () =>
          act(async () =>
            emitWebViewMessage('stage2-clean-submit-webview', origin, { type: 'stage2-ready', site, attemptId })
          );
        await ready();
        expect(mockStage2InjectedScripts).toHaveLength(1);
        live = { mode: 'system', applyKind: 'failed', blockMessage: '网络切换中' };
        await ui.rerender({ webViewBlockMessage: live.blockMessage });
        expect(mockMountedWebViews.has('stage2-clean-submit-webview')).toBe(false);
        live = { mode: 'system', applyKind: 'disabled', blockMessage: '' };
        await ui.rerender({ webViewBlockMessage: '' });
        if (mockMountedWebViews.has('stage2-clean-submit-webview')) await ready();
        expect(mockStage2InjectedScripts).toHaveLength(1);
      } finally {
        await ui.view.unmount();
      }
    }
  );

  it('does not report a superseded manual refresh as successful', async () => {
    await saveAccountSessionSnapshot(seedLinuxDoAccount());
    const reply = Promise.withResolvers<Response>();
    const read = jest.fn(() => reply.promise);
    const ui = await renderUnifiedRuntime('linuxdo', async (url) =>
      String(url).endsWith('/session/current.json') ? read() : Response.json({})
    );
    let refresh!: Promise<void>;
    try {
      await act(async () => {
        refresh = ui.runtime().center.handleAccountCenterCommand({ type: 'refresh' });
      });
      await waitFor(() => expect(read).toHaveBeenCalled());
      await act(async () => ui.runtime().center.handleAccountCenterCommand({ type: 'open-login', site: 'linuxdo' }));
      await act(async () => {
        reply.resolve(Response.json({ current_user: { id: 9, username: 'newidentity' } }));
        await refresh;
      });
      expect(ui.runtime().read.accountSessionViewModels.linuxdo.currentUser?.username).not.toBe('newidentity');
      expect(ui.notify).not.toHaveBeenCalledWith('账号状态已刷新');
    } finally {
      reply.resolve(Response.json({}));
      await ui.view.unmount();
    }
  });

  it.each(['security-key-only', 'unreported'] as const)(
    'honors linux.do second-factor method availability (%s)',
    async (availability) => {
      const ui = await renderUnifiedRuntime('linuxdo', async () => Response.json({}));
      try {
        const finish = await submitFixtureLogin('linuxdo', ui);
        await finish({
          outcome: 'require-2fa',
          reason: 'invalid_second_factor',
          ...(availability === 'security-key-only' ? { totpEnabled: false, backupEnabled: false } : {}),
          securityKeyEnabled: true
        });
        expect(ui.view.getByTestId('two-factor-fallback-legacy')).toBeTruthy();
        if (availability === 'unreported') {
          expect(ui.view.getByTestId('two-factor-method-1')).toBeTruthy();
          expect(ui.view.getByTestId('two-factor-method-2')).toBeTruthy();
          return;
        }
        expect(ui.view.queryByTestId('two-factor-code-input')).toBeNull();
        expect(ui.view.queryByTestId('two-factor-submit-button')).toBeNull();
        await fireEvent.press(ui.view.getByTestId('two-factor-fallback-legacy'));
        expect(await ui.view.findByTestId('login-webview')).toBeTruthy();
      } finally {
        await ui.view.unmount();
      }
    }
  );

  it('shows the remaining authenticator time slot on NodeSeek two-factor login', async () => {
    const ui = await renderUnifiedRuntime('nodeseek', async () => Response.json({}));
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_800_000_029_000);
    try {
      const finish = await submitFixtureLogin('nodeseek', ui);
      await finish({ outcome: 'require-2fa', otpSession: 'fixture-session' });
      expect(ui.view.getByTestId('nodeseek-2fa-countdown').props.children).toBe('验证码将在 1 秒后刷新');
    } finally {
      now.mockRestore();
      await ui.view.unmount();
    }
  });
  it('requires a fresh LinuxDo initialization page after leaving a logged-in legacy document', async () => {
    const site = 'linuxdo';
    await saveAccountSessionSnapshot(seedLinuxDoAccount());
    const checkIdentity = jest.fn(async () => Response.json({ current_user: { id: '9', username: 'bob' } }));
    const { view, runtime } = await renderUnifiedRuntime(site, async (url) =>
      String(url).endsWith('/session/current.json') ? checkIdentity() : Response.json({})
    );
    try {
      await act(async () => runtime().center.handleAccountCenterCommand({ type: 'open-login', site }));
      await fireEvent.press(await view.findByTestId('login-method-legacy-webview'));
      await reportLinuxDoLoginPage(view, '/latest', 'logged-in', true);
      await fireEvent.press(view.getByTestId('unified-login-back'));
      const submit = await submitFixtureCredentials(site, view, 'bob');
      const readCookies = jest.mocked(readManagedCookieHeader).mockClear();
      jest.mocked(waitForLinuxDoLoginInitialization).mockImplementationOnce(waitForActualLinuxDoInitialization);

      await submit({ outcome: 'discourse-session', userId: '9', username: 'bob' });
      expect(readCookies).not.toHaveBeenCalled();
      expect(checkIdentity).not.toHaveBeenCalled();
      await reportLinuxDoLoginPage(view, '/latest', 'logged-in', true, 'linuxdo-session-init-webview');
      await waitFor(() => expect(runtime().read.accountSessionViewModels.linuxdo.currentUser?.username).toBe('bob'));
    } finally {
      await view.unmount();
    }
  });

  it.each(['linuxdo', 'nodeseek', 'yaohuo'] as const)(
    'checks only %s when all three sites are enabled, including a read-only retry',
    async (site) => {
      const sites = ['linuxdo', 'nodeseek', 'yaohuo'] as const;
      for (const source of sites) {
        const base = createAccountSessionSnapshot(source);
        await saveAccountSessionSnapshot(
          source === site
            ? { ...base, identityTrust: 'none' }
            : accountSessionSnapshotFromEvent(base, {
                type: 'cookie-loaded',
                loggedIn: true,
                currentUser: { source, id: '23', username: 'other-user', url: LOGIN_FORM_ADAPTERS[source].loginUrl }
              })
        );
      }
      const fetcher = jest.fn<Fetcher>(async () => new Response('unexpected format'));
      const ui = await renderUnifiedRuntime(site, fetcher, { enabledSources: sites });
      try {
        fetcher.mockClear();
        const submit = await submitFixtureLogin(site, ui);
        await submit(
          site === 'linuxdo'
            ? { outcome: 'discourse-session', userId: '7', username: 'alice' }
            : { outcome: 'credential-submit' }
        );
        expect(await ui.view.findByTestId('login-confirmation-pending')).toBeTruthy();
        const posted = mockStage2MountCount;
        fetcher.mockImplementation(async () =>
          site === 'linuxdo'
            ? Response.json({ current_user: { id: 7, username: 'alice' } })
            : new Response(
                site === 'nodeseek'
                  ? '<a class="Username" href="/space/7">alice</a>'
                  : '<div class="top2"><a href="/myfile.aspx">我的地盘</a><a href="/bbs/userinfo.aspx?touserid=7">空间</a><a href="/bbs/book_list_search.aspx">帖子</a><a href="/bbs/messagelist.aspx">信箱</a></div>'
              )
        );
        await fireEvent.press(ui.view.getByRole('button', { name: '重新核对当前账号' }));
        await waitFor(() => expect(ui.runtime().read.accountSessionViewModels[site].isLoggedIn).toBe(true));
        const origins = fetcher.mock.calls.map(([url]) => new URL(String(url)).hostname);
        expect([...new Set(origins)]).toEqual([new URL(LOGIN_FORM_ADAPTERS[site].loginUrl).hostname]);
        for (const other of sites.filter((source) => source !== site)) {
          expect(ui.runtime().read.accountSessionViewModels[other]).toMatchObject({
            isLoggedIn: true,
            identityTrust: 'confirmed',
            currentUser: { id: '23', username: 'other-user' }
          });
        }
        expect(ui.view.queryByTestId('unified-login-header')).toBeNull();
        expect(mockStage2MountCount).toBe(posted);
      } finally {
        await ui.view.unmount();
      }
    }
  );

  it('retains the NodeSeek two-factor session on a wrong code and returns to credentials when the server declares it expired', async () => {
    const ui = await renderUnifiedRuntime('nodeseek', jest.fn<Fetcher>());
    try {
      const submit = await submitFixtureLogin('nodeseek', ui);
      await submit({ outcome: 'require-2fa', otpSession: 'local-session' });
      for (const message of ['验证码错误', '会话已过期']) {
        await fireEvent.changeText(ui.view.getByTestId('two-factor-code-input'), '123456');
        await fireEvent.press(ui.view.getByTestId('two-factor-submit-button'));
        const attemptId = extractStage2AttemptId();
        await act(async () =>
          emitWebViewMessage('stage2-clean-submit-webview', 'https://www.nodeseek.com', {
            type: 'stage2-result',
            site: 'nodeseek',
            attemptId,
            writeSent: true,
            outcome: 'rejected',
            message
          })
        );
        if (message === '验证码错误') expect(ui.view.getByTestId('two-factor-code-input').props.value).toBe('');
      }
      expect(ui.view.getByTestId('custom-login-account-input')).toBeTruthy();
    } finally {
      await ui.view.unmount();
    }
  });

  it('keeps the original linux.do form until the current initialization page explicitly reports a challenge', async () => {
    await saveAccountSessionSnapshot({ ...createAccountSessionSnapshot('linuxdo'), identityTrust: 'none' });
    const initialization = Promise.withResolvers<boolean>();
    jest
      .mocked(waitForLinuxDoLoginInitialization)
      .mockImplementationOnce(() => initialization.promise)
      .mockImplementationOnce(waitForActualLinuxDoInitialization);
    const ui = await renderUnifiedRuntime(
      'linuxdo',
      jest.fn<Fetcher>(async () => Response.json({ current_user: { id: 7, username: 'alice' } }))
    );
    try {
      const submit = await submitFixtureLogin('linuxdo', ui);
      await submit({ outcome: 'discourse-session', userId: '7', username: 'alice' });
      expect(ui.view.getByTestId('custom-login-form-view')).toBeTruthy();
      const id = 'linuxdo-session-init-webview';
      const page = ui.view.getByTestId(id, { includeHiddenElements: true });
      const url = 'https://linux.do/latest';
      await fireEvent(page, 'httpError', { nativeEvent: { url, statusCode: 403 } });
      expect(ui.view.queryByText('linux.do 安全验证')).toBeNull();
      await fireEvent(page, 'httpError', { nativeEvent: { url, statusCode: 403, hasCfMitigatedChallenge: true } });
      expect(await ui.view.findByText('linux.do 安全验证')).toBeTruthy();
      await act(async () => initialization.resolve(true));
      expect(ui.view.getByTestId(id)).toBeTruthy();
      expect(mockStage2MountCount).toBe(1);
      await reportLinuxDoLoginPage(ui.view, '/latest', 'logged-in', true, id);
      await waitFor(() => expect(ui.view.queryByTestId('unified-login-header')).toBeNull());
    } finally {
      await ui.view.unmount();
    }
  });
});

describe('Account center logout', () => {
  it.each(['preparing', 'submitting'] as const)(
    'blocks other authentication surfaces while logout is %s',
    async (phase) => {
      await saveAccountSessionSnapshot(seedLinuxDoAccount());
      const proxyReady = Promise.withResolvers<void>();
      const { view, runtime } = await renderUnifiedRuntime('linuxdo', async () => new Response('unused'), {
        enabledSources: ['linuxdo', 'nodeseek', 'yaohuo'],
        ...(phase === 'preparing' ? { beforeRequest: () => proxyReady.promise } : {})
      });
      try {
        await act(async () => {
          void runtime().center.handleAccountCenterCommand({ type: 'logout-site', site: 'linuxdo' });
        });
        if (phase === 'submitting') {
          await waitFor(() => expect(mockMountedWebViews.has('site-logout-webview')).toBe(true));
        }
        const openSurfaces = [
          () => runtime().center.linuxDoCredit.open(),
          () => runtime().hosts.showLinuxDoVerification('验证请求'),
          () => runtime().hosts.requestNodeSeekVerification(),
          () => runtime().hosts.showYaohuoLogin()
        ];
        for (const open of openSurfaces) {
          await act(async () => {
            void open();
          });
          expect(runtime().hosts.surfaces).toMatchObject({
            linuxdo: false,
            linuxdoCredit: false,
            nodeseek: false,
            yaohuo: false
          });
          expect(view.queryByTestId('custom-login-form-view')).toBeNull();
          expect(view.queryByTestId('unified-login-preparing')).toBeNull();
        }
      } finally {
        await act(() => proxyReady.resolve());
        await view.unmount();
      }
    }
  );

  it('does not inject the logout script after the live proxy became blocked', async () => {
    await saveAccountSessionSnapshot(seedLinuxDoAccount());
    let liveProxy: CurrentNetworkProxyStatus = { mode: 'system', applyKind: 'applied', blockMessage: '' };
    const { view, runtime } = await renderUnifiedRuntime('linuxdo', async () => new Response('unused'), {
      readCurrentNetworkProxyStatus: () => liveProxy
    });
    try {
      let completion!: Promise<void>;
      await act(async () => {
        completion = runtime().center.handleAccountCenterCommand({ type: 'logout-site', site: 'linuxdo' });
      });
      const logout = mockMountedWebViews.get('site-logout-webview');
      const attemptId = extractStage2AttemptId('site-logout-webview');
      liveProxy = { mode: 'system', applyKind: 'loading', blockMessage: '代理正在切换' };
      await act(async () =>
        emitWebViewMessage('site-logout-webview', 'https://linux.do', {
          type: 'stage2-ready',
          site: 'linuxdo',
          attemptId
        })
      );
      expect(logout?.injectJavaScript).not.toHaveBeenCalled();
      await act(async () => completion);
      expect(runtime().read.accountSessionViewModels.linuxdo.logoutPending).toBeUndefined();
    } finally {
      await view.unmount();
    }
  });

  it('refuses to mount the logout WebView if the proxy blocks during preparation', async () => {
    await saveAccountSessionSnapshot(seedLinuxDoAccount());
    let liveProxy: CurrentNetworkProxyStatus = { mode: 'system', applyKind: 'applied', blockMessage: '' };
    const readiness = Promise.withResolvers<void>();
    const { view, runtime } = await renderUnifiedRuntime('linuxdo', async () => new Response('unused'), {
      beforeRequest: () => readiness.promise,
      readCurrentNetworkProxyStatus: () => liveProxy
    });
    try {
      let completion!: Promise<void>;
      await act(async () => {
        completion = runtime().center.handleAccountCenterCommand({ type: 'logout-site', site: 'linuxdo' });
      });
      liveProxy = { mode: 'system', applyKind: 'loading', blockMessage: '代理正在切换' };
      await act(() => readiness.resolve());
      expect(mockMountedWebViews.has('site-logout-webview')).toBe(false);
      await act(async () => completion);
      expect((await accountSessionStore.loadAccountSessionSnapshot('linuxdo'))?.logoutPending).toBeUndefined();
    } finally {
      await act(() => readiness.resolve());
      await view.unmount();
    }
  });

  it('retires the in-flight hidden LinuxDo read before the logout document can mount', async () => {
    await saveAccountSessionSnapshot(seedLinuxDoAccount());
    const fetcher = jest.fn<Fetcher>(
      async () => new Response('challenge', { status: 403, headers: { 'cf-mitigated': 'challenge' } })
    );
    const { view, runtime } = await renderUnifiedRuntime('linuxdo', fetcher);
    const readSettled = jest.fn();
    try {
      await act(async () => {
        void runtime()
          .read.readGateway.getLinuxDoTopicCreationContext({ source: 'linuxdo' })
          .then(
            () => readSettled('read'),
            () => readSettled('interrupted')
          );
      });
      await waitFor(() => expect(mockMountedWebViews.has('unnamed-webview')).toBe(true));
      await act(async () => {
        void runtime().center.handleAccountCenterCommand({ type: 'logout-site', site: 'linuxdo' });
      });
      await waitFor(() => expect(mockMountedWebViews.has('site-logout-webview')).toBe(true));
      expect(mockMountedWebViews.has('unnamed-webview')).toBe(false);
      expect(readSettled).toHaveBeenCalledWith('interrupted');
    } finally {
      await view.unmount();
    }
  });

  it('keeps logout pending in memory if removing the durable marker fails', async () => {
    await saveAccountSessionSnapshot(seedLinuxDoAccount());
    const { view, runtime } = await renderUnifiedRuntime('linuxdo', async () => new Response('unused'));
    const storage = jest.spyOn(AsyncStorage, 'setItem');
    const save = storage.getMockImplementation()!;
    try {
      let completion!: Promise<void>;
      await act(async () => {
        completion = runtime().center.handleAccountCenterCommand({ type: 'logout-site', site: 'linuxdo' });
      });
      const attemptId = extractStage2AttemptId('site-logout-webview');
      storage.mockImplementation(async (key, value) => {
        if (key === 'account-session.v1.linuxdo' && !JSON.parse(value).logoutPending) throw new Error('disk full');
        await save(key, value);
      });
      await act(async () =>
        emitWebViewMessage('site-logout-webview', 'https://linux.do', {
          type: 'stage2-result',
          site: 'linuxdo',
          attemptId,
          outcome: 'uncertain',
          writeSent: false,
          reason: 'stale'
        })
      );
      await act(async () => completion);
      expect(runtime().read.accountSessionViewModels.linuxdo).toMatchObject({ logoutPending: true, canWrite: false });
      expect((await accountSessionStore.loadAccountSessionSnapshot('linuxdo'))?.logoutPending).toBe(true);
    } finally {
      storage.mockImplementation(save);
      await view.unmount();
    }
  });

  it.each(['ready', 'missing _rt'] as const)(
    'requires current initialization proof when confirming the same account after an unconfirmed logout (%s)',
    async (cookieState) => {
      await saveAccountSessionSnapshot({ ...seedLinuxDoAccount(), logoutPending: true });
      const fetcher = jest.fn<Fetcher>(async () => new Response('', { status: 503 }));
      const { view, runtime } = await renderUnifiedRuntime('linuxdo', fetcher);
      try {
        expect(runtime().read.accountSessionViewModels.linuxdo.logoutPending).toBe(true);
        await act(async () => runtime().center.handleAccountCenterCommand({ type: 'open-login', site: 'linuxdo' }));
        await fireEvent.press(await view.findByTestId('login-method-legacy-webview'));
        fetcher.mockImplementation(async () => Response.json({ current_user: { id: 'alice', username: 'alice' } }));
        await fireEvent.press(await view.findByText('检测登录'));
        const confirm = await view.findByText('确认使用 @alice');
        expect(view.queryByTestId('login-webview')).toBeNull();
        const initialization = Promise.withResolvers<boolean>();
        if (cookieState === 'missing _rt') {
          jest.mocked(readManagedCookieHeader).mockResolvedValueOnce({ status: 'ok', header: '_t=tok' });
          jest.mocked(waitForLinuxDoLoginInitialization).mockImplementationOnce(() => initialization.promise);
        }
        const identityReads = fetcher.mock.calls.length;
        await fireEvent.press(confirm);
        if (cookieState === 'missing _rt') {
          await view.findByTestId('linuxdo-session-init-webview', { includeHiddenElements: true });
          expect(fetcher.mock.calls.length).toBe(identityReads);
          expect(runtime().read.notificationPrivateAccessAllowed('linuxdo', 'linuxdo:alice', 'foreground-read')).toBe(
            false
          );
          expect((await accountSessionStore.loadAccountSessionSnapshot('linuxdo'))?.handoffPending).toBe(true);
          await act(async () => initialization.resolve(true));
        }
        await waitFor(() => expect(runtime().read.accountSessionViewModels.linuxdo.canWrite).toBe(true));
        expect((await accountSessionStore.loadAccountSessionSnapshot('linuxdo'))?.logoutPending).toBeUndefined();
      } finally {
        await view.unmount();
      }
    }
  );

  it('releases the native Cookie barrier when clearing a pending linux.do logout fails', async () => {
    await saveAccountSessionSnapshot(seedLinuxDoAccount());
    const fetcher = jest.fn<Fetcher>(async () => new Response('unrecognized response'));
    const { view, runtime } = await renderUnifiedRuntime('linuxdo', fetcher);
    const barrier = jest.mocked(setLinuxDoCookieResponseBarrier);
    const clear = jest.mocked(clearManagedLoginCookies).mockClear();
    try {
      let completion!: Promise<void>;
      await act(async () => {
        completion = runtime().center.handleAccountCenterCommand({ type: 'logout-site', site: 'linuxdo' });
      });
      await waitFor(() => expect(mockMountedWebViews.has('site-logout-webview')).toBe(true));
      const attemptId = extractStage2AttemptId('site-logout-webview');
      await act(async () =>
        emitWebViewMessage('site-logout-webview', 'https://linux.do', {
          type: 'stage2-result',
          site: 'linuxdo',
          attemptId,
          writeSent: true,
          outcome: 'uncertain',
          reason: 'timeout'
        })
      );
      await act(async () => completion);
      expect(runtime().read.accountSessionViewModels.linuxdo.logoutPending).toBe(true);
      expect(barrier.mock.lastCall?.slice(0, 2)).toEqual([false, 'surface-close']);

      barrier.mockClear();
      clear.mockRejectedValueOnce(new Error('native clear failed'));
      fetcher.mockImplementation(async () => Response.json({ current_user: null }));
      await act(async () => {
        await runtime().read.reconcileAccountStatus('linuxdo');
      });
      expect(clear).toHaveBeenCalledTimes(1);
      expect(barrier.mock.lastCall?.slice(0, 2)).toEqual([false, 'surface-close']);
      expect((await accountSessionStore.loadAccountSessionSnapshot('linuxdo'))?.logoutPending).toBe(true);
    } finally {
      await view.unmount();
    }
  });

  it.each([
    ['nodeseek', 'preparing'],
    ['nodeseek', 'submitting'],
    ['linuxdo', 'submitting']
  ] as const)('settles a %s logout while %s when the site is disabled', async (site, phase) => {
    await saveAccountSessionSnapshot(site === 'linuxdo' ? seedLinuxDoAccount() : seedNodeSeekAccount());
    const { view, runtime, rerender } = await renderUnifiedRuntime(site, async () => new Response('unused'), {
      enabledSources: [site, 'yaohuo']
    });
    const pending = Promise.withResolvers<void>();
    const disabledBarrier = Promise.withResolvers<void>();
    const saveStarted = jest.fn();
    const storage = jest.spyOn(AsyncStorage, 'setItem');
    const save = storage.getMockImplementation()!;
    if (phase === 'preparing') {
      storage.mockImplementation(async (key, value) => {
        if (key === 'account-session.v1.nodeseek' && JSON.parse(value).logoutPending) {
          saveStarted();
          await pending.promise;
        }
        await save(key, value);
      });
    }
    try {
      let completion!: Promise<void>;
      await act(async () => {
        completion = runtime().center.handleAccountCenterCommand({ type: 'logout-site', site });
      });
      if (phase === 'preparing') await waitFor(() => expect(saveStarted).toHaveBeenCalledTimes(1));
      else await waitFor(() => expect(mockMountedWebViews.has('site-logout-webview')).toBe(true));
      if (site === 'linuxdo') {
        jest.mocked(setLinuxDoCookieResponseBarrier).mockImplementation(async () => disabledBarrier.promise);
      }
      await rerender({ enabledSources: ['yaohuo'] });
      await act(async () => pending.resolve());
      await waitFor(() => expect(mockMountedWebViews.has('site-logout-webview')).toBe(false));
      await act(async () => completion);
      expect((await accountSessionStore.loadAccountSessionSnapshot(site))?.logoutPending).toBe(
        phase === 'submitting' ? true : undefined
      );
      await act(async () => runtime().center.handleAccountCenterCommand({ type: 'open-login', site: 'yaohuo' }));
      expect(await view.findByTestId('custom-login-account-input')).toBeTruthy();
    } finally {
      await act(async () => {
        pending.resolve();
        disabledBarrier.resolve();
      });
      storage.mockImplementation(save);
      await view.unmount();
    }
  });

  it('retains a confirmed linux.do session when the user closes the untouched login form offline', async () => {
    await saveAccountSessionSnapshot(seedLinuxDoAccount());
    const fetcher = jest.fn<Fetcher>(async () => {
      throw new Error('offline');
    });
    const { view, runtime } = await renderUnifiedRuntime('linuxdo', fetcher);
    try {
      await act(async () => {
        await runtime().center.handleAccountCenterCommand({ type: 'open-login', site: 'linuxdo' });
      });
      await waitFor(() => expect(view.getByTestId('custom-login-form-view')).toBeTruthy());
      fetcher.mockClear();
      await fireEvent.press(view.getByTestId('unified-login-close'));
      await waitFor(async () => {
        const stored = await accountSessionStore.loadAccountSessionSnapshot('linuxdo');
        expect(stored).toMatchObject({ identityTrust: 'confirmed' });
        expect(stored?.handoffPending).toBeUndefined();
        expect(runtime().read.accountSessionViewModels.linuxdo.canWrite).toBe(true);
      });
      expect(fetcher).not.toHaveBeenCalled();
    } finally {
      await view.unmount();
    }
  });

  it.each([true, false])(
    'finishes without a remote identity read for a definitive result (write sent %s)',
    async (sent) => {
      await saveAccountSessionSnapshot(seedLinuxDoAccount());
      const fetcher = jest.fn<Fetcher>(async () => {
        throw new Error('unexpected identity request');
      });
      const clear = jest.mocked(clearManagedLoginCookies).mockClear();
      const { view, runtime } = await renderUnifiedRuntime('linuxdo', fetcher);
      try {
        let completion!: Promise<void>;
        await act(async () => {
          completion = runtime().center.handleAccountCenterCommand({ type: 'logout-site', site: 'linuxdo' });
        });
        const attemptId = extractStage2AttemptId('site-logout-webview');
        fetcher.mockClear();
        await act(async () =>
          emitWebViewMessage('site-logout-webview', 'https://linux.do', {
            type: 'stage2-result',
            site: 'linuxdo',
            attemptId,
            writeSent: sent,
            ...(sent
              ? { outcome: 'logout-submit', status: 200, receipt: 'discourse-logout' }
              : { outcome: 'rejected', message: '准备失败' })
          })
        );
        await act(async () => completion);
        expect(fetcher).not.toHaveBeenCalled();
        expect(clear).toHaveBeenCalledTimes(sent ? 1 : 0);
        expect(runtime().read.accountSessionViewModels.linuxdo.isLoggedIn).toBe(!sent);
        expect(runtime().read.accountSessionViewModels.linuxdo.logoutPending).toBeUndefined();
      } finally {
        await view.unmount();
      }
    }
  );

  it.each([false, true])(
    'settles a pending logout from a later anonymous read (after closing login: %s)',
    async (openLogin) => {
      await saveAccountSessionSnapshot(seedNodeSeekAccount());
      const fetcher = jest.fn<Fetcher>(async () => new Response('<html>unrecognized page</html>'));
      const clear = jest.mocked(clearManagedLoginCookies).mockClear();
      const { view, runtime } = await renderUnifiedRuntime('nodeseek', fetcher);
      try {
        let completion!: Promise<void>;
        await act(async () => {
          completion = runtime().center.handleAccountCenterCommand({ type: 'logout-site', site: 'nodeseek' });
        });
        const attemptId = extractStage2AttemptId('site-logout-webview');
        await act(async () =>
          emitWebViewMessage('site-logout-webview', 'https://www.nodeseek.com', {
            type: 'stage2-result',
            site: 'nodeseek',
            attemptId,
            writeSent: true,
            outcome: 'uncertain',
            reason: 'timeout'
          })
        );
        await act(async () => completion);
        expect(runtime().read.accountSessionViewModels.nodeseek).toMatchObject({
          logoutPending: true,
          canWrite: false
        });
        expect((await accountSessionStore.loadAccountSessionSnapshot('nodeseek'))?.logoutPending).toBe(true);
        expect(clear).not.toHaveBeenCalled();
        const submissions = mockStage2MountCount;
        if (openLogin) {
          await act(async () => {
            await runtime().center.handleAccountCenterCommand({ type: 'open-login', site: 'nodeseek' });
          });
          await waitFor(() => expect(view.getByTestId('custom-login-form-view')).toBeTruthy());
        }
        fetcher.mockImplementation(
          async () => new Response('<header><a href="/signIn.html">登录</a><a href="/register.html">注册</a></header>')
        );
        if (openLogin) await fireEvent.press(view.getByTestId('unified-login-close'));
        await act(async () => {
          await runtime().read.reconcileAccountStatus('nodeseek');
        });
        expect(mockStage2MountCount).toBe(submissions);
        expect(clear).toHaveBeenCalledTimes(1);
        expect(runtime().read.accountSessionViewModels.nodeseek.isLoggedIn).toBe(false);
        expect((await accountSessionStore.loadAccountSessionSnapshot('nodeseek'))?.logoutPending).toBeUndefined();
      } finally {
        await view.unmount();
      }
    }
  );
  it.each([true, false])(
    'clears just the selected site after verifying an anonymous session (%s)',
    async (anonymous) => {
      await saveAccountSessionSnapshot(seedNodeSeekAccount());
      const clear = jest.mocked(clearManagedLoginCookies).mockClear();
      const loggedIn = '<html><a class="Username" href="/space/42">alice</a></html>';
      const loggedOut = '<header><a href="/signIn.html">登录</a><a href="/register.html">注册</a></header>';
      const probe = Promise.withResolvers<Response>();
      const fetcher = jest.fn<Fetcher>(async () => new Response(loggedIn));
      const { view, runtime, notify } = await renderUnifiedRuntime('nodeseek', fetcher);
      try {
        let logout!: Promise<void>;
        await act(async () => {
          logout = runtime().center.handleAccountCenterCommand({ type: 'logout-site', site: 'nodeseek' });
        });
        const attemptId = extractStage2AttemptId('site-logout-webview');
        expect(clear).not.toHaveBeenCalled();
        const webView = mockMountedWebViews.get('site-logout-webview');
        await act(async () => {
          emitWebViewMessage('site-logout-webview', 'https://www.nodeseek.com', {
            type: 'stage2-ready',
            site: 'nodeseek',
            attemptId
          });
        });
        expect(webView?.injectJavaScript).toHaveBeenCalledWith(expect.stringContaining('/api/account/signOut'));
        fetcher.mockClear().mockReturnValueOnce(probe.promise);
        await act(async () => {
          emitWebViewMessage('site-logout-webview', 'https://www.nodeseek.com', {
            type: 'stage2-result',
            site: 'nodeseek',
            attemptId,
            outcome: 'logout-submit',
            writeSent: true
          });
        });
        await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
        expect(mockMountedWebViews.has('site-logout-webview')).toBe(false);
        expect(clear).not.toHaveBeenCalled();
        await act(async () => probe.resolve(new Response(anonymous ? loggedOut : loggedIn)));
        await act(async () => logout);
        if (anonymous) {
          expect(notify).toHaveBeenCalledWith('已退出登录。');
          expect(clear).toHaveBeenCalledTimes(1);
          expect(clear).toHaveBeenCalledWith('nodeseek', undefined, expect.any(Object));
          expect(runtime().read.accountSessionViewModels.nodeseek.isLoggedIn).toBe(false);
        } else {
          expect(clear).not.toHaveBeenCalled();
          expect(notify).toHaveBeenCalledWith('原站仍然登录，可以重新退出。');
          expect(runtime().read.accountSessionViewModels.nodeseek.isLoggedIn).toBe(true);
        }
      } finally {
        await act(async () => probe.resolve(new Response(loggedIn)));
        await view.unmount();
      }
    }
  );
});

describe('UnifiedLoginModal Section 8.2 #5: account switch & baseline recovery criteria', () => {
  it.each([
    { site: 'nodeseek', action: 'confirm' },
    { site: 'nodeseek', action: 'navigate' },
    { site: 'yaohuo', action: 'refresh' }
  ] as const)('keeps the $site account confirmation on the first frame before $action', async ({ site, action }) => {
    await saveAccountSessionSnapshot(createAccountSessionSnapshot(site));
    const identity = Promise.withResolvers<Response>();
    const fetcher = jest.fn<Fetcher>(async () => new Response('', { status: 503 }));
    const { view, runtime } = await renderUnifiedRuntime(site, fetcher);
    const url = LOGIN_FORM_ADAPTERS[site].loginUrl;
    const body =
      site === 'nodeseek'
        ? '<a class="Username" href="/space/42">bob</a>'
        : '<div class="top2"><a href="/myfile.aspx">我的地盘</a><a href="/bbs/userinfo.aspx?touserid=42">bob</a><a href="/bbs/book_list_search.aspx">帖子</a><a href="/bbs/messagelist.aspx">信箱</a></div>';
    try {
      await act(async () => runtime().center.handleAccountCenterCommand({ type: 'open-login', site }));
      await fireEvent.press(await view.findByTestId('login-method-legacy-webview'));
      await fireEvent(view.getByTestId('login-webview'), 'mainFrameLoadStart', { nativeEvent: { url } });
      fetcher.mockReturnValueOnce(identity.promise).mockImplementation(async () => new Response(body));
      await fireEvent.press(view.getByText('检测登录'));
      expect(view.queryByTestId('login-webview')).toBeNull();
      await act(() => identity.resolve(new Response(body)));
      await view.findByText(/^确认使用 @/);

      const remounted = view.getByTestId('login-webview');
      await fireEvent(remounted, 'mainFrameLoadStart', { nativeEvent: { url } });
      const confirm = view.getByText(/^确认使用 @/);
      if (action === 'confirm') {
        await fireEvent.press(confirm);
        await waitFor(() => expect(runtime().read.accountSessionViewModels[site].currentUser?.id).toBe('42'));
        expect(view.queryByTestId('unified-login-header')).toBeNull();
        return;
      }

      if (action === 'navigate') {
        await fireEvent(remounted, 'loadEnd', { nativeEvent: { url } });
        await fireEvent(remounted, 'mainFrameLoadStart', { nativeEvent: { url: new URL('/feed', url).href } });
      } else {
        await fireEvent.press(view.getByTestId('legacy-webview-refresh-button'));
      }
      expect(view.queryByText(/^确认使用 @/)).toBeNull();
      expect(view.getByText('检测登录')).toBeTruthy();
    } finally {
      identity.resolve(new Response(body));
      await view.unmount();
    }
  });

  it('keeps the logged-out warning when a reopened LinuxDo page starts and reports a guest document', async () => {
    const site = 'linuxdo';
    const { view, runtime } = await renderUnifiedRuntime(site, async () => Response.json({ current_user: null }));
    try {
      await act(async () => runtime().center.handleAccountCenterCommand({ type: 'open-login', site }));
      await fireEvent.press(await view.findByTestId('login-method-legacy-webview'));
      await fireEvent.press(await view.findByText('检测登录'));
      await view.findByText(/站点尚未确认登录状态/);
      await reportLinuxDoLoginPage(view, '/login', 'logged-out');
      expect(view.getByText(/站点尚未确认登录状态/)).toBeTruthy();
    } finally {
      await view.unmount();
    }
  });

  it.each([true, false])('checks Yaohuo after a submitted verification response (logged in: %s)', async (loggedIn) => {
    await saveAccountSessionSnapshot({ ...createAccountSessionSnapshot('yaohuo'), identityTrust: 'none' });
    const homepage = '请先登录网站 <a href="/waplogin.aspx">登录</a>';
    const probe = Promise.withResolvers<Response>();
    const fetcher = jest.fn<Fetcher>(async () => new Response(homepage));
    const { view, runtime } = await renderUnifiedRuntime('yaohuo', fetcher);
    try {
      await act(async () => runtime().center.handleAccountCenterCommand({ type: 'open-login', site: 'yaohuo' }));
      await fireEvent.changeText(view.getByTestId('custom-login-account-input'), '42');
      await fireEvent.changeText(view.getByTestId('custom-login-secret-input'), 'password-fixture');
      const nonce = extractStage1Nonce('inline-turnstile-webview');
      await act(async () => {
        emitWebViewMessage('inline-turnstile-webview', 'https://www.yaohuo.me', {
          type: 'stage1-token',
          site: 'yaohuo',
          provider: 'turnstile',
          nonce,
          token: 'captcha-fixture',
          obtainedAt: Date.now()
        });
      });
      await fireEvent.press(view.getByTestId('custom-login-submit-button'));
      const attemptId = extractStage2AttemptId();
      fetcher.mockClear().mockReturnValue(probe.promise);
      await act(async () => {
        emitWebViewMessage('stage2-clean-submit-webview', 'https://www.yaohuo.me', {
          type: 'stage2-result',
          site: 'yaohuo',
          attemptId,
          outcome: 'redirect-legacy',
          reason: 'yaohuo-risk',
          writeSent: true,
          status: 200
        });
      });

      await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
      expect(view.queryByTestId('unified-login-legacy-webview')).toBeNull();
      const accountPage =
        '<div class="top2"><a href="/myfile.aspx">我的地盘</a><a href="/bbs/userinfo.aspx?touserid=42">空间</a><a href="/bbs/book_list_search.aspx">帖子</a><a href="/bbs/messagelist.aspx">信箱</a></div>';
      await act(async () => probe.resolve(new Response(loggedIn ? accountPage : homepage)));
      if (loggedIn) {
        await waitFor(() => expect(view.queryByTestId('unified-login-header')).toBeNull());
        expect(runtime().read.accountSessionViewModels.yaohuo.currentUser?.id).toBe('42');
        expect(fetcher).toHaveBeenCalledTimes(1);
      } else {
        expect(await view.findByTestId('unified-login-legacy-webview')).toBeTruthy();
      }
    } finally {
      await act(async () => probe.resolve(new Response(homepage)));
      await view.unmount();
    }
  });

  it('confirms account switch A -> B even when cache already wrote B and reconcile returns same', async () => {
    await saveAccountSessionSnapshot(seedNodeSeekAccount('42', 'alice'));
    const fetcher = jest.fn<Fetcher>(
      async () => new Response('<html><a class="Username" href="/space/99">bob</a></html>')
    );

    const { view, runtime, notify } = await renderUnifiedRuntime('nodeseek', fetcher);
    try {
      expect(runtime().read.accountSessionViewModels.nodeseek.currentUser?.username).toBe('alice');

      await act(async () => {
        await runtime().center.handleAccountCenterCommand({ type: 'open-login', site: 'nodeseek' });
      });
      await waitFor(() => expect(view.getByTestId('inline-turnstile-webview')).toBeTruthy());

      // Simulate an intermediate reconcile or snapshot refresh writing B into query cache before Stage 2 finishes,
      // so the final reconcileAccountStatus returns status: 'same' for B.
      await act(async () => {
        await runtime().read.reconcileAccountStatus('nodeseek');
      });
      expect(runtime().read.accountSessionViewModels.nodeseek.currentUser?.username).toBe('bob');

      await fireEvent.changeText(view.getByTestId('custom-login-account-input'), 'bob');
      await fireEvent.changeText(view.getByTestId('custom-login-secret-input'), 'bob-secret');
      const nonce = extractStage1Nonce('inline-turnstile-webview');
      await act(async () => {
        emitWebViewMessage('inline-turnstile-webview', 'https://www.nodeseek.com', {
          type: 'stage1-token',
          site: 'nodeseek',
          provider: 'turnstile',
          nonce,
          token: 'tok-switch',
          obtainedAt: Date.now()
        });
      });
      await fireEvent.press(view.getByTestId('custom-login-submit-button'));
      await waitFor(() =>
        expect(view.getByTestId('stage2-clean-submit-webview', { includeHiddenElements: true })).toBeTruthy()
      );
      const attemptId = extractStage2AttemptId();
      await act(async () => {
        emitWebViewMessage('stage2-clean-submit-webview', 'https://www.nodeseek.com', {
          type: 'stage2-result',
          site: 'nodeseek',
          attemptId,
          outcome: 'credential-submit',
          writeSent: true
        });
      });

      // Modal closes cleanly and confirms switch to bob despite reconcile returning 'same'.
      await waitFor(() => expect(view.queryByTestId('unified-login-header')).toBeNull());
      expect(notify).toHaveBeenCalledWith('已切换为 bob，正在刷新该站数据');
      expect(runtime().read.accountSessionViewModels.nodeseek.currentUser?.username).toBe('bob');
    } finally {
      await view.unmount();
    }
  });

  it('never closes modal or reports B on uncertain switch A -> B when authoritative read still returns A (still-previous-account)', async () => {
    await saveAccountSessionSnapshot(seedNodeSeekAccount('42', 'alice'));
    const fetcher = jest.fn<Fetcher>(
      async () => new Response('<html><a class="Username" href="/space/42">alice</a></html>')
    );

    const { view, runtime, notify } = await renderUnifiedRuntime('nodeseek', fetcher);
    try {
      await act(async () => {
        await runtime().center.handleAccountCenterCommand({ type: 'open-login', site: 'nodeseek' });
      });
      await waitFor(() => expect(view.getByTestId('inline-turnstile-webview')).toBeTruthy());

      await fireEvent.changeText(view.getByTestId('custom-login-account-input'), 'bob');
      await fireEvent.changeText(view.getByTestId('custom-login-secret-input'), 'bob-secret');
      const nonce = extractStage1Nonce('inline-turnstile-webview');
      await act(async () => {
        emitWebViewMessage('inline-turnstile-webview', 'https://www.nodeseek.com', {
          type: 'stage1-token',
          site: 'nodeseek',
          provider: 'turnstile',
          nonce,
          token: 'tok-uncertain',
          obtainedAt: Date.now()
        });
      });
      await fireEvent.press(view.getByTestId('custom-login-submit-button'));
      await waitFor(() =>
        expect(view.getByTestId('stage2-clean-submit-webview', { includeHiddenElements: true })).toBeTruthy()
      );
      const attemptId = extractStage2AttemptId();
      await act(async () => {
        emitWebViewMessage('stage2-clean-submit-webview', 'https://www.nodeseek.com', {
          type: 'stage2-result',
          site: 'nodeseek',
          attemptId,
          outcome: 'uncertain',
          writeSent: true,
          reason: 'timeout'
        });
      });

      // Must NOT retry write, must NOT close modal, must show actual read @alice.
      await waitFor(() => expect(view.getByTestId('custom-login-notice')).toBeTruthy());
      expect(view.getByTestId('unified-login-header')).toBeTruthy();
      expect(view.getByText(/当前登录账号仍为 @alice/)).toBeTruthy();
      expect(mockStage2MountCount).toBe(1);
      expect(notify).not.toHaveBeenCalledWith(expect.stringContaining('bob'));
    } finally {
      await view.unmount();
    }
  });

  it.each(['available', 'unavailable', 'retry login'] as const)(
    'keeps a cold OTP handoff pending until the explicitly chosen account can be saved (%s)',
    async (storageState) => {
      const unknownBaseline: InitialAuthBaseline = createUnknownAuthBaseline('linuxdo');
      const pending: PendingLinuxDoOtpAuth = {
        version: 1,
        attemptId: 'attempt_unknown_base_001',
        keyAlias: 'wz_linuxdo_otp_rsa_attempt_unknown_base_001',
        nonce: 'nonce-unknown-01',
        clientId: 'wz-reader-android-linuxdo',
        createdAt: Date.now(),
        initialBaseline: unknownBaseline
      };
      await savePendingLinuxDoOtpAuth(pending);
      mockDecryptCallback.mockResolvedValue({
        payloadJson: JSON.stringify({ key: 'user-api-key-ambig', nonce: 'nonce-unknown-01' }),
        otp: VALID_HEX_OTP
      });

      const revokeRequests: string[] = [];
      const fetcher = jest.fn<Fetcher>(async (input) => {
        if (String(input).endsWith('/session/current.json')) {
          return Response.json({ current_user: { id: 88, username: 'carol' } });
        }
        if (String(input).endsWith('/user-api-key/revoke')) {
          revokeRequests.push(String(input));
          return new Response('', { status: 200 });
        }
        return Response.json({});
      });

      const settled = jest.fn();
      const { view, runtime } = await renderUnifiedRuntime('linuxdo', fetcher, {
        discourseAuthRedirect: {
          id: 1,
          origin: 'cold',
          url: 'discourse://auth_redirect?payload=YWJjZA==&oneTimePassword=ZWZnaA=='
        },
        initialAuthDeepLinkSettled: false,
        onInitialAuthDeepLinkSettled: settled
      });

      const storage = jest.spyOn(AsyncStorage, 'setItem');
      const write = storage.getMockImplementation()!;
      let blockCompletion = storageState === 'unavailable';
      storage.mockImplementation(async (key, value) => {
        if (blockCompletion && key === 'account-session.v1.linuxdo' && !JSON.parse(value).handoffPending) {
          throw new Error('snapshot save unavailable');
        }
        return write(key, value);
      });
      try {
        expect(settled).toHaveBeenCalledTimes(1);
        await waitFor(() =>
          expect(view.getByTestId('stage2-clean-submit-webview', { includeHiddenElements: true })).toBeTruthy()
        );
        const attemptId = extractStage2AttemptId();
        await act(async () => {
          emitWebViewMessage('stage2-clean-submit-webview', 'https://linux.do', {
            type: 'stage2-result',
            site: 'linuxdo',
            attemptId,
            outcome: 'otp-redirected',
            writeSent: true
          });
        });

        // Unknown baseline + otp-redirected -> ambiguous-baseline-account (stays open showing actual @carol).
        await waitFor(() => expect(view.getByTestId('ambiguous-baseline-banner')).toBeTruthy());
        expect(view.getByText(/当前读取到的账号为 @carol/)).toBeTruthy();
        expect(revokeRequests).toHaveLength(0);
        expect(await accountSessionStore.loadAccountSessionSnapshot('linuxdo')).toMatchObject({
          handoffPending: true,
          identityTrust: 'unknown'
        });

        if (storageState === 'retry login') {
          await fireEvent.press(view.getByTestId('retry-ambiguous-account-button'));
          expect(view.queryByTestId('ambiguous-baseline-banner')).toBeNull();
          expect(view.getByTestId('custom-login-account-input')).toBeTruthy();
          expect(runtime().read.notificationPrivateAccessAllowed('linuxdo', 'linuxdo:carol', 'foreground-read')).toBe(
            false
          );
          return;
        }

        // Explicit user confirmation closes modal and triggers independent best-effort revoke.
        await fireEvent.press(view.getByTestId('confirm-ambiguous-account-button'));
        if (blockCompletion) {
          await view.findByTestId('login-confirmation-pending');
          expect(revokeRequests).toHaveLength(0);
          expect(runtime().read.notificationPrivateAccessAllowed('linuxdo', 'linuxdo:carol', 'foreground-read')).toBe(
            false
          );
          expect((await accountSessionStore.loadAccountSessionSnapshot('linuxdo'))?.handoffPending).toBe(true);
          blockCompletion = false;
          await fireEvent.press(view.getByRole('button', { name: '重新核对当前账号' }));
        }
        await waitFor(() => expect(view.queryByTestId('unified-login-header')).toBeNull());
        await waitFor(() => expect(revokeRequests).toHaveLength(1));
        expect(runtime().read.accountSessionViewModels.linuxdo.currentUser?.username).toBe('carol');
        const confirmed = await accountSessionStore.loadAccountSessionSnapshot('linuxdo');
        expect(confirmed).toMatchObject({ identityTrust: 'confirmed', currentUser: { username: 'carol' } });
        expect(confirmed?.handoffPending).toBeUndefined();
      } finally {
        storage.mockImplementation(write);
        await view.unmount();
      }
    }
  );

  it('recovers confirmed A baseline from PendingLinuxDoOtpAuth on cold start and reports still-previous-account when otp-redirected still reads A', async () => {
    const aliceBaseline = createInitialAuthBaseline(seedLinuxDoAccount());
    await saveAccountSessionSnapshot(seedLinuxDoAccount());
    await accountSessionStore.markAccountSessionHandoffPending('linuxdo');

    const pending: PendingLinuxDoOtpAuth = {
      version: 1,
      attemptId: 'attempt_cold_same_a_001',
      keyAlias: 'wz_linuxdo_otp_rsa_attempt_cold_same_a_001',
      nonce: 'nonce-cold-same-a',
      clientId: 'wz-reader-android-linuxdo',
      createdAt: Date.now(),
      initialBaseline: aliceBaseline
    };
    await savePendingLinuxDoOtpAuth(pending);
    mockDecryptCallback.mockResolvedValue({
      payloadJson: JSON.stringify({ key: 'user-api-key-same-a', nonce: 'nonce-cold-same-a' }),
      otp: VALID_HEX_OTP
    });

    const fetcher = jest.fn<Fetcher>(async (input) => {
      if (String(input).endsWith('/session/current.json')) {
        return Response.json({ current_user: { id: 7, username: 'alice' } });
      }
      return Response.json({});
    });

    const { view } = await renderUnifiedRuntime('linuxdo', fetcher, {
      discourseAuthRedirect: {
        id: 1,
        origin: 'cold',
        url: 'discourse://auth_redirect?payload=YWJjZA==&otp=ZWZnaA=='
      }
    });

    try {
      await waitFor(() =>
        expect(view.getByTestId('stage2-clean-submit-webview', { includeHiddenElements: true })).toBeTruthy()
      );
      const attemptId = extractStage2AttemptId();
      await act(async () => {
        emitWebViewMessage('stage2-clean-submit-webview', 'https://linux.do', {
          type: 'stage2-result',
          site: 'linuxdo',
          attemptId,
          outcome: 'otp-redirected',
          writeSent: true
        });
      });

      // Baseline recovered as confirmed A (alice); otp-redirected has no target identity -> still-previous-account!
      await waitFor(() => expect(view.getByTestId('custom-login-notice')).toBeTruthy());
      expect(view.getByTestId('unified-login-header')).toBeTruthy();
      expect(view.getByText(/当前登录账号仍为 @alice/)).toBeTruthy();
    } finally {
      await view.unmount();
    }
  });
});

describe('UnifiedLoginModal Section 8.2 #6: slow-start OTP preparation gate, coexistence fallback & independent revoke', () => {
  it('opens one browser when the user taps authorization twice during key generation', async () => {
    const keyReady = Promise.withResolvers<string>();
    mockGenerateKeyPair.mockImplementation(() => keyReady.promise);
    const openBrowserUrl = jest.fn(async (_url: string) => ({ type: 'opened' }));
    const { view, runtime } = await renderUnifiedRuntime('linuxdo', async () => Response.json({}), { openBrowserUrl });
    try {
      await act(async () => {
        await runtime().center.handleAccountCenterCommand({ type: 'open-login', site: 'linuxdo' });
      });
      await waitFor(() => expect(view.getByTestId('login-method-browser-otp')).toBeTruthy());
      await fireEvent.press(view.getByTestId('login-method-browser-otp'));
      await fireEvent.press(view.getByTestId('login-method-browser-otp'));
      await act(async () => keyReady.resolve(VALID_PEM));
      await waitFor(() => expect(openBrowserUrl).toHaveBeenCalled());
      expect(openBrowserUrl).toHaveBeenCalledTimes(1);
    } finally {
      keyReady.resolve(VALID_PEM);
      await view.unmount();
    }
  });

  it.each(['continue', 'close'] as const)(
    'handles %s after an OTP preflight challenge and duplicate callback',
    async (action) => {
      const redirect = {
        id: 1,
        origin: 'cold' as const,
        url: 'discourse://auth_redirect?payload=YWJjZA==&otp=ZWZnaA=='
      };
      await savePendingLinuxDoOtpAuth({
        version: 1,
        attemptId: 'repeated_callback_01',
        keyAlias: 'wz_linuxdo_otp_rsa_repeated_callback_01',
        nonce: 'repeat-nonce',
        clientId: 'wz-reader-android-linuxdo',
        createdAt: Date.now() - 11 * 60_000,
        initialBaseline: createUnknownAuthBaseline('linuxdo')
      });
      mockDecryptCallback.mockResolvedValue({
        payloadJson: JSON.stringify({ key: 'fixture-key', nonce: 'repeat-nonce' }),
        otp: VALID_HEX_OTP
      });
      const checkIdentity = jest.fn(async () => Response.json({ current_user: { id: '9', username: 'bob' } }));
      const fetcher: Fetcher = async (url) =>
        String(url).endsWith('/session/current.json') ? checkIdentity() : Response.json({});
      const { view, rerender, runtime } = await renderUnifiedRuntime('linuxdo', fetcher, {
        discourseAuthRedirect: redirect,
        initialAuthDeepLinkSettled: false
      });
      try {
        await waitFor(() => expect(mockMountedWebViews.has('stage2-clean-submit-webview')).toBe(true));
        const attemptId = extractStage2AttemptId();
        await rerender({
          initialAuthDeepLinkSettled: true,
          discourseAuthRedirect: { ...redirect, id: 2, origin: 'warm' }
        });
        expect(extractStage2AttemptId()).toBe(attemptId);
        expect(mockDecryptCallback).toHaveBeenCalledTimes(1);

        await act(async () =>
          emitWebViewMessage('stage2-clean-submit-webview', 'https://linux.do', {
            type: 'stage2-result',
            site: 'linuxdo',
            attemptId,
            outcome: 'redirect-legacy',
            reason: 'cf-challenge',
            writeSent: false
          })
        );
        const initializationWebView = 'linuxdo-session-init-webview';
        expect(view.getByTestId(initializationWebView)).toBeTruthy();
        expect(view.getByRole('button', { name: '继续浏览器授权' }).props.accessibilityState.disabled).toBe(true);
        if (action === 'close') {
          const submitMounts = mockStage2MountCount;
          await fireEvent.press(view.getByTestId('unified-login-close'));
          await waitFor(() => expect(checkIdentity).toHaveBeenCalledTimes(1));
          await waitFor(() =>
            expect(runtime().read.notificationPrivateAccessAllowed('linuxdo', 'linuxdo:bob', 'foreground-read')).toBe(
              true
            )
          );
          expect(mockStage2MountCount).toBe(submitMounts);
          return;
        }
        const preflightPage = await reportLinuxDoLoginPage(view, '/latest', 'logged-out', false, initializationWebView);
        const preflight = mockMountedWebViews.get(initializationWebView)!;
        expect(mockMountedWebViews.has('stage2-clean-submit-webview')).toBe(false);
        expect(waitForLinuxDoLoginInitialization).not.toHaveBeenCalled();
        await fireEvent.press(view.getByRole('button', { name: '继续浏览器授权' }));
        await waitFor(() => expect(mockMountedWebViews.has('stage2-clean-submit-webview')).toBe(true));
        expect(extractStage2AttemptId()).toBe(attemptId);
        jest.mocked(waitForLinuxDoLoginInitialization).mockImplementationOnce(waitForActualLinuxDoInitialization);
        await act(async () =>
          emitWebViewMessage('stage2-clean-submit-webview', 'https://linux.do', {
            type: 'stage2-result',
            site: 'linuxdo',
            attemptId,
            outcome: 'otp-redirected',
            writeSent: true
          })
        );
        expect(checkIdentity).not.toHaveBeenCalled();
        await act(async () =>
          emitWebViewMessage(
            initializationWebView,
            'https://linux.do',
            { ...preflightPage, hasInterstitial: true },
            preflight
          )
        );
        expect(view.queryByText('linux.do 安全验证')).toBeNull();
        await reportLinuxDoLoginPage(view, '/latest', 'logged-in', true, initializationWebView);
        expect(await view.findByText(/当前读取到的账号为 @bob/)).toBeTruthy();
      } finally {
        await view.unmount();
      }
    }
  );

  it('positive slow-start: mounts 0 WebViews while proxy=loading & handoffPending is slow, reads live system status on settle, fires 1 redemption, and keeps confirmed login even when revoke fails', async () => {
    const aliceBaseline = createInitialAuthBaseline(seedLinuxDoAccount());
    // Persist handoffPending snapshot on disk simulating process kill during browser auth.
    await saveAccountSessionSnapshot(seedLinuxDoAccount());
    await accountSessionStore.markAccountSessionHandoffPending('linuxdo');

    const pending: PendingLinuxDoOtpAuth = {
      version: 1,
      attemptId: 'attempt_slow_start_001',
      keyAlias: 'wz_linuxdo_otp_rsa_attempt_slow_start_001',
      nonce: 'nonce-slow-01',
      clientId: 'wz-reader-android-linuxdo',
      createdAt: Date.now(),
      initialBaseline: aliceBaseline
    };
    await savePendingLinuxDoOtpAuth(pending);
    mockDecryptCallback.mockResolvedValue({
      payloadJson: JSON.stringify({ key: 'user-api-key-slow', nonce: 'nonce-slow-01' }),
      otp: VALID_HEX_OTP
    });

    const proxyReadyDeferred = Promise.withResolvers<void>();
    const handoffMarkerDeferred = Promise.withResolvers<void>();
    const markSpy = jest
      .spyOn(accountSessionStore, 'markAccountSessionHandoffPending')
      .mockReturnValueOnce(handoffMarkerDeferred.promise);

    // Simulate stale render-closure webViewBlockMessage === '代理状态读取中。' while live ref updates to system.
    let liveProxyStatus: CurrentNetworkProxyStatus = {
      mode: 'system',
      applyKind: 'loading',
      blockMessage: '代理状态读取中。'
    };

    const revokeHeaders: string[] = [];
    const fetcher = jest.fn<Fetcher>(async (input, init) => {
      if (String(input).endsWith('/session/current.json')) {
        return Response.json({ current_user: { id: 99, username: 'bob' } });
      }
      if (String(input).endsWith('/user-api-key/revoke')) {
        const headers = new Headers(init?.headers);
        revokeHeaders.push(headers.get('User-Api-Key') || '');
        // Revoke fails with 500 — must NOT overwrite confirmed login!
        return new Response('server error', { status: 500 });
      }
      return Response.json({});
    });

    const onInitialSettled = jest.fn();
    const { view, runtime, notify, rerender } = await renderUnifiedRuntime('linuxdo', fetcher, {
      beforeRequest: () => proxyReadyDeferred.promise,
      discourseAuthRedirect: {
        id: 1,
        origin: 'cold',
        url: 'discourse://auth_redirect?payload=YWJjZA==&otp=ZWZnaA=='
      },
      initialAuthDeepLinkSettled: false,
      onInitialAuthDeepLinkSettled: onInitialSettled,
      readCurrentNetworkProxyStatus: () => liveProxyStatus,
      // Intentionally kept stale on render prop to prove controller reads live readCurrentNetworkProxyStatus()!
      webViewBlockMessage: '代理状态读取中。'
    });

    try {
      // Cold-start callback synchronously opened linuxdo-login ticket before settling startup gate.
      expect(onInitialSettled).toHaveBeenCalledTimes(1);
      await rerender({ initialAuthDeepLinkSettled: true, webViewBlockMessage: '代理状态读取中。' });

      // While preparing: 0 Stage 2 WebViews mounted, 0 redemption requests fired, 0 racing startup reconciles.
      await waitFor(() => expect(view.getByTestId('browser-otp-progress-view')).toBeTruthy());
      expect(mockStage2MountCount).toBe(0);
      expect(mockStage2InjectedScripts).toHaveLength(0);
      expect(fetcher).not.toHaveBeenCalled();

      // Now both proxy and handoff persistence resolve; live proxy status becomes system + empty blockMessage.
      liveProxyStatus = { mode: 'system', applyKind: 'applied', blockMessage: '' };
      await act(async () => {
        handoffMarkerDeferred.resolve();
        proxyReadyDeferred.resolve();
      });

      // Stage 2 mounts ONCE and injects EXACTLY 1 OTP redemption script.
      await waitFor(() =>
        expect(view.getByTestId('stage2-clean-submit-webview', { includeHiddenElements: true })).toBeTruthy()
      );
      expect(mockStage2MountCount).toBe(1);
      const attemptId = extractStage2AttemptId();
      await act(async () => {
        emitWebViewMessage('stage2-clean-submit-webview', 'https://linux.do', {
          type: 'stage2-ready',
          site: 'linuxdo',
          attemptId
        });
      });
      expect(mockStage2InjectedScripts).toHaveLength(1);
      expect(mockStage2InjectedScripts[0]).toContain(`/session/otp/`);

      // Stage 2 receives opaqueredirect -> session_init (_rt) -> unmount -> handoff -> reconcile -> confirmed switch!
      await act(async () => {
        emitWebViewMessage('stage2-clean-submit-webview', 'https://linux.do', {
          type: 'stage2-result',
          site: 'linuxdo',
          attemptId,
          outcome: 'otp-redirected',
          writeSent: true
        });
      });

      await waitFor(() => expect(view.queryByTestId('unified-login-header')).toBeNull());
      expect(waitForLinuxDoLoginInitialization).toHaveBeenCalledTimes(1);
      expect(notify).toHaveBeenCalledWith('已切换为 bob，正在刷新该站数据');
      expect(runtime().read.accountSessionViewModels.linuxdo.currentUser?.username).toBe('bob');

      // Best-effort revoke fired independently with User-Api-Key after confirmation; 500 failure did not break login.
      await waitFor(() => expect(revokeHeaders).toEqual(['user-api-key-slow']));
      expect(runtime().read.accountSessionViewModels.linuxdo.isLoggedIn).toBe(true);
      expect(runtime().read.accountSessionViewModels.linuxdo.currentUser?.username).toBe('bob');
    } finally {
      handoffMarkerDeferred.resolve();
      proxyReadyDeferred.resolve();
      markSpy.mockRestore();
      await view.unmount();
    }
  });

  it('sends no requests while the proxy blocks redemption and revokes once after the login is closed and the route is healthy', async () => {
    const pending: PendingLinuxDoOtpAuth = {
      version: 1,
      attemptId: 'attempt_proxy_enabled_001',
      keyAlias: 'wz_linuxdo_otp_rsa_attempt_proxy_enabled_001',
      nonce: 'nonce-proxy-01',
      clientId: 'wz-reader-android-linuxdo',
      createdAt: Date.now(),
      initialBaseline: createInitialAuthBaseline(createAccountSessionSnapshot('linuxdo'))
    };
    await savePendingLinuxDoOtpAuth(pending);
    mockDecryptCallback.mockResolvedValue({
      payloadJson: JSON.stringify({ key: 'user-api-key-blocked', nonce: 'nonce-proxy-01' }),
      otp: VALID_HEX_OTP
    });

    let liveProxyStatus: CurrentNetworkProxyStatus = {
      mode: 'proxy',
      applyKind: 'applied',
      blockMessage: ''
    };
    const fetcher = jest.fn<Fetcher>(async () => Response.json({}));
    const { view, rerender } = await renderUnifiedRuntime('linuxdo', fetcher, {
      discourseAuthRedirect: {
        id: 1,
        origin: 'cold',
        url: 'discourse://auth_redirect?payload=YWJjZA==&otp=ZWZnaA=='
      },
      proxyEnabled: true,
      readCurrentNetworkProxyStatus: () => liveProxyStatus
    });

    try {
      await waitFor(() => expect(view.getByTestId('custom-login-notice')).toBeTruthy());
      expect(view.getByText(/已启用应用内代理，浏览器授权兑换已取消/)).toBeTruthy();
      expect(mockStage2MountCount).toBe(0);
      expect(mockStage2InjectedScripts).toHaveLength(0);
      expect(fetcher).not.toHaveBeenCalled();
      await fireEvent.press(view.getByTestId('unified-login-close'));
      expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith('/user-api-key/revoke'))).toHaveLength(0);
      liveProxyStatus = { mode: 'system', applyKind: 'disabled', blockMessage: '' };
      await rerender({ proxyEnabled: false });
      await waitFor(() =>
        expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith('/user-api-key/revoke'))).toHaveLength(1)
      );
    } finally {
      await view.unmount();
    }
  });

  it.each(['barrier rejection', 'proxy rejection before the barrier'] as const)(
    'keeps browser OTP login blocked without a native barrier after %s',
    async (failure) => {
      const pending: PendingLinuxDoOtpAuth = {
        version: 1,
        attemptId: 'attempt_barrier_reject_001',
        keyAlias: 'wz_linuxdo_otp_rsa_attempt_barrier_reject_001',
        nonce: 'nonce-barrier-01',
        clientId: 'wz-reader-android-linuxdo',
        createdAt: Date.now(),
        initialBaseline: createInitialAuthBaseline(createAccountSessionSnapshot('linuxdo'))
      };
      await savePendingLinuxDoOtpAuth(pending);
      mockDecryptCallback.mockResolvedValue({
        payloadJson: JSON.stringify({ key: 'user-api-key-reject', nonce: 'nonce-barrier-01' }),
        otp: VALID_HEX_OTP
      });
      const barrier = Promise.withResolvers<void>();
      const arming = jest.fn();
      const proxy = Promise.withResolvers<void>();
      const beforeRequest = failure === 'proxy rejection before the barrier' ? jest.fn(() => proxy.promise) : undefined;
      jest.mocked(setLinuxDoCookieResponseBarrier).mockImplementation(async (_blocked, reason) => {
        if (reason !== 'surface-open') return;
        if (!beforeRequest) throw new Error('native barrier unavailable');
        arming();
        await barrier.promise;
      });

      const fetcher = jest.fn<Fetcher>(async () => Response.json({}));
      const { view } = await renderUnifiedRuntime('linuxdo', fetcher, {
        beforeRequest,
        discourseAuthRedirect: {
          id: 1,
          origin: 'cold',
          url: 'discourse://auth_redirect?payload=YWJjZA==&otp=ZWZnaA=='
        }
      });

      try {
        if (beforeRequest) {
          await waitFor(() => expect(arming).toHaveBeenCalledTimes(1));
          expect(beforeRequest).toHaveBeenCalled();
          expect(view.queryByTestId('custom-login-form-view')).toBeNull();
          await act(() => proxy.reject(new Error('proxy unavailable')));
        }
        expect(await view.findByText(beforeRequest ? 'proxy unavailable' : 'native barrier unavailable')).toBeTruthy();
        expect(view.queryByTestId('login-method-legacy-webview')).toBeNull();
        expect(view.queryByTestId('custom-login-account-input')).toBeNull();
        expect(mockStage2MountCount).toBe(0);
        expect(mockStage2InjectedScripts).toHaveLength(0);
        expect(fetcher).not.toHaveBeenCalled();
      } finally {
        barrier.resolve();
        proxy.resolve();
        await view.unmount();
      }
    }
  );

  it.each(['cancel', 'callback', 'reopen'] as const)(
    'handles %s around the 1500ms browser fallback',
    async (outcome) => {
      const browserOpen = Promise.withResolvers<unknown>();
      const decrypt = Promise.withResolvers<{ payloadJson: string; otp: string }>();
      const reopenedKey = Promise.withResolvers<string>();
      const openBrowserUrl = jest.fn((_url: string) => browserOpen.promise);
      const fetcher = jest.fn<Fetcher>(async () => Response.json({}));

      const { view, runtime, rerender } = await renderUnifiedRuntime('linuxdo', fetcher, {
        appActive: true,
        openBrowserUrl,
        proxyEnabled: false,
        readCurrentNetworkProxyStatus: () => ({ mode: 'system', applyKind: 'applied', blockMessage: '' })
      });

      try {
        await act(async () => {
          await runtime().center.handleAccountCenterCommand({ type: 'open-login', site: 'linuxdo' });
        });
        await waitFor(() => expect(view.getByTestId('login-method-browser-otp')).toBeTruthy());

        jest.useFakeTimers();
        await fireEvent.press(view.getByTestId('login-method-browser-otp'));
        await waitFor(() => expect(view.getByTestId('browser-otp-wait-view')).toBeTruthy());
        expect(openBrowserUrl).toHaveBeenCalledWith(expect.stringContaining('https://linux.do/user-api-key/new?'));
        expect(view.queryByTestId('browser-otp-fallback-notice')).toBeNull();

        // App goes background while browser is open, then returns foreground without callback.
        await rerender({ appActive: false });
        await rerender({ appActive: true });

        await act(async () => {
          jest.advanceTimersByTime(1400);
        });
        expect(view.queryByTestId('browser-otp-fallback-notice')).toBeNull();

        if (outcome === 'callback') {
          mockDecryptCallback.mockReturnValue(decrypt.promise);
          await rerender({
            discourseAuthRedirect: {
              id: 1,
              origin: 'warm',
              url: 'discourse://auth_redirect?payload=YWJjZA==&otp=ZWZnaA=='
            }
          });
          await waitFor(() => expect(mockDecryptCallback).toHaveBeenCalledTimes(1));
        } else if (outcome === 'reopen') {
          mockGenerateKeyPair.mockReturnValueOnce(reopenedKey.promise);
          await fireEvent.press(view.getByTestId('browser-otp-reopen'));
          await waitFor(() => expect(mockGenerateKeyPair).toHaveBeenCalledTimes(2));
        }
        await act(async () => {
          jest.advanceTimersByTime(150);
        });
        expect(view.getByTestId('browser-otp-fallback-notice')).toBeTruthy();

        jest.useRealTimers();
        if (outcome === 'callback') {
          const nonce = new URL(openBrowserUrl.mock.calls[0]![0]).searchParams.get('nonce');
          await act(async () =>
            decrypt.resolve({ payloadJson: JSON.stringify({ key: 'test-key', nonce }), otp: VALID_HEX_OTP })
          );
          await waitFor(() => expect(mockMountedWebViews.has('stage2-clean-submit-webview')).toBe(true));
        } else if (outcome === 'reopen') {
          await act(async () => reopenedKey.resolve(VALID_PEM));
          await waitFor(() => expect(openBrowserUrl).toHaveBeenCalledTimes(2));
        } else {
          await fireEvent.press(view.getByTestId('browser-otp-cancel'));
          await waitFor(() => expect(view.getByTestId('custom-login-form-view')).toBeTruthy());
        }
        expect(mockDeleteKeyAlias).toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
        browserOpen.resolve(undefined);
        reopenedKey.resolve(VALID_PEM);
        await view.unmount();
      }
    }
  );
});

describe('UnifiedLoginModal routing, NodeSeek emailSignIn & deep-link interception', () => {
  it('releases the pending credential fill when a plain Yaohuo login replaces it', async () => {
    const { view, runtime } = await renderUnifiedRuntime('yaohuo', async () => new Response('unused'));
    const prepared = Promise.withResolvers<void>();
    const storage = jest.spyOn(AsyncStorage, 'setItem');
    const save = storage.getMockImplementation()!;
    storage.mockImplementation(async (key, value) => {
      if (key === 'account-session.v1.yaohuo' && JSON.parse(value).handoffPending) await prepared.promise;
      await save(key, value);
    });
    try {
      await act(async () =>
        runtime().center.handleAccountCenterCommand({ type: 'open-login-with-fill', site: 'yaohuo' })
      );
      expect(runtime().center.credentials.pendingCredentialFillSite).toBe('yaohuo');
      await view.findByTestId('unified-login-preparing');
      await act(async () => runtime().hosts.showYaohuoLogin());
      await act(async () => prepared.resolve());
      await view.findByTestId('custom-login-account-input');
      expect(runtime().center.credentials.pendingCredentialFillSite).toBeNull();
    } finally {
      await act(async () => prepared.resolve());
      storage.mockImplementation(save);
      await view.unmount();
    }
  });

  it('accepts a NodeSeek login user agent only from the site', async () => {
    const { view, runtime } = await renderUnifiedRuntime('nodeseek', async () => new Response('unused'));
    try {
      await act(async () => runtime().center.handleAccountCenterCommand({ type: 'open-login', site: 'nodeseek' }));
      await fireEvent.press(await view.findByTestId('login-method-legacy-webview'));
      await view.findByTestId('login-webview');
      await act(async () =>
        emitWebViewMessage('login-webview', 'https://www.nodeseek.com/signIn.html', {
          type: 'nodeseek-login',
          userAgent: 'NodeSeek test browser'
        })
      );
      expect(runtime().read.getNodeSeekUserAgent()).toBe('NodeSeek test browser');
      await act(async () =>
        emitWebViewMessage('login-webview', 'https://example.test', {
          type: 'nodeseek-login',
          userAgent: 'Other test browser'
        })
      );
      expect(runtime().read.getNodeSeekUserAgent()).toBe('NodeSeek test browser');
    } finally {
      await view.unmount();
    }
  });

  it('waits for the GitHub document to land even when Android supplies only the message origin', async () => {
    await saveAccountSessionSnapshot(seedLinuxDoAccount());
    const fetcher = jest.fn<Fetcher>(async () => Response.json({ current_user: { id: 7, username: 'alice' } }));
    const { view, runtime } = await renderUnifiedRuntime('linuxdo', fetcher);
    try {
      await act(async () => {
        await runtime().center.handleAccountCenterCommand({ type: 'open-login', site: 'linuxdo' });
      });
      await waitFor(() => expect(view.getByTestId('login-method-github-oauth')).toBeTruthy());
      await fireEvent.press(view.getByTestId('login-method-github-oauth'));
      await waitFor(() => expect(view.getByTestId('unified-login-github-oauth')).toBeTruthy());
      const url = 'https://linux.do/auth/github';
      await fireEvent(view.getByTestId('login-webview'), 'loadEnd', { nativeEvent: { url } });
      fetcher.mockClear();
      await act(async () =>
        emitWebViewMessage('login-webview', 'https://linux.do', {
          type: 'linuxdo-webview',
          probeId: 1,
          documentKey: url + ':100',
          status: 'logged-in',
          hasChallengeMarker: false,
          hasSessionInitialization: true
        })
      );
      expect(view.getByTestId('unified-login-github-oauth')).toBeTruthy();
      expect(fetcher).not.toHaveBeenCalled();
    } finally {
      await view.unmount();
    }
  });

  it('fills saved NodeSeek credentials only in the current trusted login WebView (LIVE-ACCOUNT-02)', async () => {
    const credential = { site: 'nodeseek' as const, account: 'ns_alice', password: 'form-fixture', updatedAt: 1 };
    const authentication = Promise.withResolvers<typeof credential>();
    const readForFill = jest
      .spyOn(credentialVault, 'readForFill')
      .mockReturnValueOnce(authentication.promise)
      .mockResolvedValue(credential);
    const getSummary = jest.spyOn(credentialVault, 'getSummary').mockImplementation(async (site) => ({
      site,
      state: 'saved',
      hasCredential: true,
      protection: 'biometric'
    }));
    const fetcher = jest.fn<Fetcher>(async () => Response.json({}));
    const { view, runtime } = await renderUnifiedRuntime('nodeseek', fetcher);
    const adapter = LOGIN_FORM_ADAPTERS.nodeseek;
    const fillButton = () => view.getByLabelText('填入已保存登录信息');
    try {
      await act(async () => {
        await runtime().center.handleAccountCenterCommand({ type: 'open-login', site: 'nodeseek' });
      });
      await fireEvent.press(await view.findByTestId('login-method-legacy-webview'));
      const webView = await view.findByTestId('login-webview');
      expect(fillButton()).toBeDisabled();
      await fireEvent(webView, 'loadEnd', { nativeEvent: { url: 'https://www.nodeseek.com/' } });
      expect(fillButton()).toBeDisabled();

      const inject = mockMountedWebViews.get('login-webview')?.injectJavaScript;
      const requestFill = async () => {
        await fireEvent(webView, 'loadEnd', { nativeEvent: { url: adapter.loginUrl } });
        await fireEvent.press(fillButton());
        const probeScript = inject?.mock.lastCall?.[0] ?? '';
        const attempt = Number(/const attempt = (\d+);/.exec(probeScript)?.[1]);
        expect(probeScript).toBe(adapter.probeScript(attempt));
        return { type: 'login-form-probe', site: 'nodeseek', attempt, ok: true, url: adapter.loginUrl };
      };
      const previousReply = await requestFill();
      expect(readForFill).not.toHaveBeenCalled();
      await act(async () => emitWebViewMessage('login-webview', adapter.loginUrl, previousReply));
      expect(readForFill).toHaveBeenCalledWith('nodeseek');
      await fireEvent(webView, 'mainFrameLoadStart', { nativeEvent: { url: 'https://www.nodeseek.com/' } });
      await act(async () => authentication.resolve(credential));
      expect(fillButton()).toBeDisabled();
      expect(inject).toHaveBeenCalledTimes(1);

      const reply = await requestFill();
      await act(async () => emitWebViewMessage('login-webview', adapter.loginUrl, reply));
      expect(readForFill).toHaveBeenCalledTimes(2);
      expect(inject).toHaveBeenLastCalledWith(adapter.fillScript(credential, reply.attempt));
      expect(mockStage2MountCount).toBe(0);
      expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
    } finally {
      getSummary.mockRestore();
      readForFill.mockRestore();
      await view.unmount();
    }
  });

  it('transitions NodeSeek /emailSignIn.html same-origin redirect to legacy WebView under the same auth ticket', async () => {
    const fetcher = jest.fn<Fetcher>(async () => Response.json({}));
    const { view, runtime } = await renderUnifiedRuntime('nodeseek', fetcher);
    try {
      await act(async () => {
        await runtime().center.handleAccountCenterCommand({ type: 'open-login', site: 'nodeseek' });
      });
      await waitFor(() => expect(view.getByTestId('inline-turnstile-webview')).toBeTruthy());

      await fireEvent.changeText(view.getByTestId('custom-login-account-input'), 'ns_alice');
      await fireEvent.changeText(view.getByTestId('custom-login-secret-input'), 'ns-secret');
      const nonce = extractStage1Nonce('inline-turnstile-webview');
      await act(async () => {
        emitWebViewMessage('inline-turnstile-webview', 'https://www.nodeseek.com', {
          type: 'stage1-token',
          site: 'nodeseek',
          provider: 'turnstile',
          nonce,
          token: 'tok-email',
          obtainedAt: Date.now()
        });
      });
      await fireEvent.press(view.getByTestId('custom-login-submit-button'));
      await waitFor(() =>
        expect(view.getByTestId('stage2-clean-submit-webview', { includeHiddenElements: true })).toBeTruthy()
      );
      const attemptId = extractStage2AttemptId();
      await act(async () => {
        emitWebViewMessage('stage2-clean-submit-webview', 'https://www.nodeseek.com', {
          type: 'stage2-result',
          site: 'nodeseek',
          attemptId,
          outcome: 'redirect-legacy',
          writeSent: true,
          reason: 'nodeseek-email-signin',
          targetUrl: '/emailSignIn.html?token=abc123',
          message: '请完成邮箱验证以继续登录。'
        });
      });

      await waitFor(() => expect(view.getByTestId('unified-login-legacy-webview')).toBeTruthy());
      expect((mockMountedWebViews.get('login-webview')?.props.source as { uri?: string })?.uri).toBe(
        'https://www.nodeseek.com/emailSignIn.html?token=abc123'
      );
      expect(runtime().hosts.surfaces.nodeseek).toBe(true);
    } finally {
      await view.unmount();
    }
  });

  it('intercepts discourse://auth_redirect on cold & warm start without triggering topic navigation', async () => {
    let urlListener: ((event: { url: string }) => void) | undefined;
    const pushTopic = jest.fn(() => true);
    const onDiscourseAuthRedirect = jest.fn();
    const onInitialAuthDeepLinkSettled = jest.fn();
    const linking: Pick<typeof Linking, 'addEventListener' | 'getInitialURL'> = {
      addEventListener: ((_type: 'url', listener: (event: { url: string }) => void) => {
        urlListener = listener;
        return { remove: jest.fn() };
      }) as typeof Linking.addEventListener,
      getInitialURL: async () => 'discourse://auth_redirect?payload=YWJj&oneTimePassword=ZGVm'
    };

    function DeepLinkProbe() {
      useAppDeepLinkNavigation(linking, pushTopic as never, {
        onDiscourseAuthRedirect,
        onInitialAuthDeepLinkSettled
      });
      return null;
    }

    const view = await render(<DeepLinkProbe />);
    try {
      await waitFor(() => expect(onDiscourseAuthRedirect).toHaveBeenCalledTimes(1));
      expect(onDiscourseAuthRedirect).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          origin: 'cold',
          url: 'discourse://auth_redirect?payload=YWJj&oneTimePassword=ZGVm'
        })
      );
      expect(onInitialAuthDeepLinkSettled).toHaveBeenCalledWith(true);
      expect(pushTopic).not.toHaveBeenCalled();

      await act(async () => {
        urlListener?.({ url: 'discourse://auth_redirect?payload=MTIz&otp=NDU2' });
      });
      expect(onDiscourseAuthRedirect).toHaveBeenCalledTimes(2);
      expect(onDiscourseAuthRedirect).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          origin: 'warm',
          url: 'discourse://auth_redirect?payload=MTIz&otp=NDU2'
        })
      );
      expect(pushTopic).not.toHaveBeenCalled();
    } finally {
      await view.unmount();
    }
  });

  it('bypasses custom login form straight to LinuxDoVerifyModal for route-level CF emergency recovery', async () => {
    await saveAccountSessionSnapshot(seedLinuxDoAccount());
    const fetcher = jest.fn<Fetcher>(async () => Response.json({ current_user: { id: 7, username: 'alice' } }));
    const { view, runtime } = await renderUnifiedRuntime('linuxdo', fetcher);
    try {
      await act(async () => {
        await runtime().center.handleAccountCenterCommand({ type: 'open-linuxdo-verification' });
      });
      await waitFor(() => expect(view.getByText('linux.do 安全验证')).toBeTruthy());
      expect(view.queryByTestId('unified-login-header')).toBeNull();
    } finally {
      await view.unmount();
    }
  });

  it('disables linux.do Path B when proxy is enabled, runs 2FA + _rt initialization on discourse-session, and skips _rt on uncertain', async () => {
    let currentUserPayload: { id: number; username: string } | null = null;
    const fetcher = jest.fn<Fetcher>(async (input) => {
      if (String(input).endsWith('/session/current.json')) {
        return Response.json({ current_user: currentUserPayload });
      }
      return Response.json({});
    });

    const { view, runtime } = await renderUnifiedRuntime('linuxdo', fetcher, {
      proxyEnabled: true,
      readCurrentNetworkProxyStatus: () => ({ mode: 'proxy', applyKind: 'applied', blockMessage: '' })
    });
    try {
      await act(async () => {
        await runtime().center.handleAccountCenterCommand({ type: 'open-login', site: 'linuxdo' });
      });
      await waitFor(() => expect(view.getByTestId('login-method-browser-otp')).toBeTruthy());
      expect(view.getByTestId('login-method-browser-otp').props.accessibilityState?.disabled).toBe(true);

      // Submit credentials -> popup hCaptcha -> Stage 2 -> require-2fa -> submit backup code (method=2) -> _rt init.
      await fireEvent.changeText(view.getByTestId('custom-login-account-input'), 'alice');
      await fireEvent.changeText(view.getByTestId('custom-login-secret-input'), 'ld-secret');
      await fireEvent.press(view.getByTestId('custom-login-submit-button'));
      await waitFor(() => expect(view.getByTestId('popup-stage1-webview-hcaptcha')).toBeTruthy());

      const hNonce = extractStage1Nonce('popup-stage1-webview-hcaptcha');
      const captchaWebView = mockMountedWebViews.get('popup-stage1-webview-hcaptcha');
      const showChallenge = (open: boolean) =>
        act(async () => {
          emitWebViewMessage('popup-stage1-webview-hcaptcha', 'https://linux.do', {
            type: 'stage1-challenge',
            site: 'linuxdo',
            provider: 'hcaptcha',
            nonce: hNonce,
            open
          });
        });
      await showChallenge(true);
      expect(view.getByRole('button', { name: '收起验证码' })).toBeTruthy();
      await showChallenge(false);
      expect(view.getByRole('button', { name: '全屏显示验证码' })).toBeTruthy();
      expect(mockMountedWebViews.get('popup-stage1-webview-hcaptcha')?.injectJavaScript).toBe(
        captchaWebView?.injectJavaScript
      );
      expect(mockMountedWebViews.get('popup-stage1-webview-hcaptcha')?.props.source).toBe(captchaWebView?.props.source);
      expect(mockStage2MountCount).toBe(0);
      await act(async () => {
        emitWebViewMessage('popup-stage1-webview-hcaptcha', 'https://linux.do', {
          type: 'stage1-token',
          site: 'linuxdo',
          provider: 'hcaptcha',
          nonce: hNonce,
          token: 'hcap-tok-1',
          obtainedAt: Date.now()
        });
      });
      await waitFor(() =>
        expect(view.getByTestId('stage2-clean-submit-webview', { includeHiddenElements: true })).toBeTruthy()
      );
      const attempt1 = extractStage2AttemptId();
      await act(async () => {
        emitWebViewMessage('stage2-clean-submit-webview', 'https://linux.do', {
          type: 'stage2-result',
          site: 'linuxdo',
          attemptId: attempt1,
          outcome: 'require-2fa',
          writeSent: true,
          reason: 'invalid_second_factor',
          totpEnabled: true,
          backupEnabled: true,
          securityKeyEnabled: false
        });
      });
      await waitFor(() => expect(view.getByText('备用恢复码')).toBeTruthy());
      await fireEvent.press(view.getByText('备用恢复码'));
      await fireEvent.changeText(view.getByTestId('two-factor-code-input'), 'BACKUP-1234');
      await fireEvent.press(view.getByTestId('two-factor-submit-button'));

      await waitFor(() =>
        expect(view.getByTestId('stage2-clean-submit-webview', { includeHiddenElements: true })).toBeTruthy()
      );
      const attempt2 = extractStage2AttemptId();
      await act(async () => {
        emitWebViewMessage('stage2-clean-submit-webview', 'https://linux.do', {
          type: 'stage2-ready',
          site: 'linuxdo',
          attemptId: attempt2
        });
      });
      expect(mockStage2InjectedScripts.at(-1)).toContain('second_factor_method');

      // Uncertain result skips _rt init and goes directly to read-only reconcileAccountStatus!
      await act(async () => {
        emitWebViewMessage('stage2-clean-submit-webview', 'https://linux.do', {
          type: 'stage2-result',
          site: 'linuxdo',
          attemptId: attempt2,
          outcome: 'uncertain',
          writeSent: true,
          reason: 'timeout'
        });
      });
      await waitFor(() => expect(view.getByTestId('custom-login-notice')).toBeTruthy());
      expect(waitForLinuxDoLoginInitialization).not.toHaveBeenCalled();

      // Now complete with explicit discourse-session -> runs _rt initialization and confirms!
      currentUserPayload = { id: 7, username: 'alice' };
      await fireEvent.press(view.getByTestId('custom-login-submit-button'));
      await waitFor(() => expect(view.getByTestId('popup-stage1-webview-hcaptcha')).toBeTruthy());
      const hNonce2 = extractStage1Nonce('popup-stage1-webview-hcaptcha');
      await act(async () => {
        emitWebViewMessage('popup-stage1-webview-hcaptcha', 'https://linux.do', {
          type: 'stage1-token',
          site: 'linuxdo',
          provider: 'hcaptcha',
          nonce: hNonce2,
          token: 'hcap-tok-2',
          obtainedAt: Date.now()
        });
      });
      await waitFor(() =>
        expect(view.getByTestId('stage2-clean-submit-webview', { includeHiddenElements: true })).toBeTruthy()
      );
      expect(jest.mocked(setLinuxDoCookieResponseBarrier).mock.lastCall?.[0]).toBe(true);
      const attempt3 = extractStage2AttemptId();
      await act(async () => {
        emitWebViewMessage('stage2-clean-submit-webview', 'https://linux.do', {
          type: 'stage2-result',
          site: 'linuxdo',
          attemptId: attempt3,
          outcome: 'discourse-session',
          writeSent: true,
          userId: '7',
          username: 'alice'
        });
      });
      await waitFor(() => expect(view.queryByTestId('unified-login-header')).toBeNull());
      expect(waitForLinuxDoLoginInitialization).toHaveBeenCalledTimes(1);
    } finally {
      await view.unmount();
    }
  });

  it('rejects cross-origin NodeSeek /emailSignIn.html redirect and guides opaque 403 to legacy WebView', async () => {
    const fetcher = jest.fn<Fetcher>(async () => Response.json({}));
    const { view, runtime } = await renderUnifiedRuntime('nodeseek', fetcher);
    try {
      await act(async () => {
        await runtime().center.handleAccountCenterCommand({ type: 'open-login', site: 'nodeseek' });
      });
      await waitFor(() => expect(view.getByTestId('inline-turnstile-webview')).toBeTruthy());
      await fireEvent.changeText(view.getByTestId('custom-login-account-input'), 'ns_alice');
      await fireEvent.changeText(view.getByTestId('custom-login-secret-input'), 'ns-secret');
      const nonce = extractStage1Nonce('inline-turnstile-webview');
      await act(async () => {
        emitWebViewMessage('inline-turnstile-webview', 'https://www.nodeseek.com', {
          type: 'stage1-token',
          site: 'nodeseek',
          provider: 'turnstile',
          nonce,
          token: 'tok-cross',
          obtainedAt: Date.now()
        });
      });
      await fireEvent.press(view.getByTestId('custom-login-submit-button'));
      await waitFor(() =>
        expect(view.getByTestId('stage2-clean-submit-webview', { includeHiddenElements: true })).toBeTruthy()
      );
      const attemptId = extractStage2AttemptId();
      // Cross-origin redirect MUST be rejected at the bridge boundary (never opens evil.example!).
      await act(async () => {
        emitWebViewMessage('stage2-clean-submit-webview', 'https://www.nodeseek.com', {
          type: 'stage2-result',
          site: 'nodeseek',
          attemptId,
          outcome: 'redirect-legacy',
          writeSent: true,
          reason: 'nodeseek-email-signin',
          targetUrl: 'https://evil.example/emailSignIn.html?token=steal',
          message: '请完成邮箱验证。'
        });
      });
      expect(view.queryByTestId('unified-login-legacy-webview')).toBeNull();
      expect(mockMountedWebViews.has('login-webview')).toBe(false);

      // Opaque 403 / high risk action guides cleanly to same-origin NodeSeek signIn.html legacy WebView.
      await act(async () => {
        emitWebViewMessage('stage2-clean-submit-webview', 'https://www.nodeseek.com', {
          type: 'stage2-result',
          site: 'nodeseek',
          attemptId,
          outcome: 'redirect-legacy',
          writeSent: true,
          reason: 'nodeseek-risk-403',
          message: '遇到站方高风险校验，请改用原站网页登录。'
        });
      });
      await waitFor(() => expect(view.getByTestId('unified-login-legacy-webview')).toBeTruthy());
      expect((mockMountedWebViews.get('login-webview')?.props.source as { uri?: string })?.uri).toBe(
        'https://www.nodeseek.com/signIn.html'
      );
    } finally {
      await view.unmount();
    }
  });

  it('does not remount inline Turnstile on sdk-error/load-timeout and recovers cleanly when user taps retry', async () => {
    const fetcher = jest.fn<Fetcher>(async () => Response.json({}));
    const { view, runtime } = await renderUnifiedRuntime('nodeseek', fetcher);
    try {
      await act(async () => {
        await runtime().center.handleAccountCenterCommand({ type: 'open-login', site: 'nodeseek' });
      });
      await waitFor(() => expect(view.getByTestId('inline-turnstile-webview')).toBeTruthy());
      expect(mockInlineStage1MountCount).toBe(1);
      const nonceBefore = extractStage1Nonce('inline-turnstile-webview');

      await act(async () => {
        emitWebViewMessage('inline-turnstile-webview', 'https://www.nodeseek.com', {
          type: 'stage1-error',
          site: 'nodeseek',
          provider: 'turnstile',
          nonce: nonceBefore,
          reason: 'load-timeout',
          message: '人机验证加载超时，请重试。'
        });
      });

      // Must NOT remount inline Turnstile on error/timeout; retry button stays visible!
      expect(mockInlineStage1MountCount).toBe(1);
      expect(extractStage1Nonce('inline-turnstile-webview')).toBe(nonceBefore);
      expect(view.getByTestId('inline-turnstile-retry-button')).toBeTruthy();

      // Explicit user tap on retry remounts cleanly with a fresh nonce and recovers on new token.
      await fireEvent.press(view.getByTestId('inline-turnstile-retry-button'));
      await waitFor(() => expect(mockInlineStage1MountCount).toBe(2));
      const nonceAfter = extractStage1Nonce('inline-turnstile-webview');
      expect(nonceAfter).not.toBe(nonceBefore);

      await fireEvent.changeText(view.getByTestId('custom-login-account-input'), 'ns_alice');
      await fireEvent.changeText(view.getByTestId('custom-login-secret-input'), 'ns-secret');
      await act(async () => {
        emitWebViewMessage('inline-turnstile-webview', 'https://www.nodeseek.com', {
          type: 'stage1-token',
          site: 'nodeseek',
          provider: 'turnstile',
          nonce: nonceAfter,
          token: 'tok-recovered',
          obtainedAt: Date.now()
        });
      });
      await waitFor(() =>
        expect(view.getByTestId('custom-login-submit-button').props.accessibilityState?.disabled).toBe(false)
      );
      expect(mockStage2MountCount).toBe(0);
    } finally {
      await view.unmount();
    }
  });

  it('settles initialAuthDeepLinkSettled even when a warm redirect overwrites a cold redirect before contentSourcesReady', async () => {
    const onSettled = jest.fn();
    const fetcher = jest.fn<Fetcher>(async () => Response.json({ current_user: null }));
    const { view, rerender } = await renderUnifiedRuntime('linuxdo', fetcher, {
      contentSourcesReady: false,
      discourseAuthRedirect: { id: 1, url: 'discourse://auth_redirect?payload=cold', origin: 'cold' },
      initialAuthDeepLinkSettled: false,
      onInitialAuthDeepLinkSettled: onSettled
    });
    try {
      expect(onSettled).not.toHaveBeenCalled();

      // Warm redirect overwrites the pending cold redirect before contentSourcesReady flips true.
      await rerender({
        contentSourcesReady: false,
        discourseAuthRedirect: { id: 2, url: 'discourse://auth_redirect?payload=warm', origin: 'warm' },
        initialAuthDeepLinkSettled: false,
        onInitialAuthDeepLinkSettled: onSettled
      });
      expect(onSettled).not.toHaveBeenCalled();

      await rerender({
        contentSourcesReady: true,
        discourseAuthRedirect: { id: 2, url: 'discourse://auth_redirect?payload=warm', origin: 'warm' },
        initialAuthDeepLinkSettled: false,
        onInitialAuthDeepLinkSettled: onSettled
      });
      await waitFor(() => expect(onSettled).toHaveBeenCalledTimes(1));
    } finally {
      await view.unmount();
    }
  });

  it('never calls injectJavaScript when unmounting Stage 1 CaptchaOnlyWebView on Stage 2 transition or modal close, while preserving mounted Turnstile resetTrigger', async () => {
    const fetcher = jest.fn<Fetcher>(async () => Response.json({}));
    const { view, runtime } = await renderUnifiedRuntime('nodeseek', fetcher);
    try {
      await act(async () => {
        await runtime().center.handleAccountCenterCommand({ type: 'open-login', site: 'nodeseek' });
      });
      await waitFor(() => expect(view.getByTestId('inline-turnstile-webview')).toBeTruthy());

      const stage1Record = mockMountedWebViews.get('inline-turnstile-webview');
      expect(stage1Record).toBeDefined();
      const stage1Inject = stage1Record!.injectJavaScript;
      expect(stage1Inject).not.toHaveBeenCalled();

      // Explicit in-place Turnstile reset while mounted still injects the Turnstile reset script.
      const nonce = extractStage1Nonce('inline-turnstile-webview');
      await act(async () => {
        emitWebViewMessage('inline-turnstile-webview', 'https://www.nodeseek.com', {
          type: 'stage1-status',
          site: 'nodeseek',
          provider: 'turnstile',
          nonce,
          status: 'slow'
        });
      });
      await fireEvent.press(view.getByTestId('inline-turnstile-retry-button'));
      await waitFor(() => expect(stage1Inject).toHaveBeenCalledTimes(1));
      expect(stage1Inject).toHaveBeenCalledWith(buildStage1TurnstileResetScript());
      expect(mockInlineStage1MountCount).toBe(1);

      // Clear prior mounted reset call, then transition Stage 1 -> Stage 2: unmount must call injectJavaScript 0 times.
      stage1Inject.mockClear();
      await fireEvent.changeText(view.getByTestId('custom-login-account-input'), 'ns_alice');
      await fireEvent.changeText(view.getByTestId('custom-login-secret-input'), 'ns-secret');
      await act(async () => {
        emitWebViewMessage('inline-turnstile-webview', 'https://www.nodeseek.com', {
          type: 'stage1-token',
          site: 'nodeseek',
          provider: 'turnstile',
          nonce,
          token: 'tok-stage1-unmount',
          obtainedAt: Date.now()
        });
      });
      await fireEvent.press(view.getByTestId('custom-login-submit-button'));
      await waitFor(() => expect(view.queryByTestId('inline-turnstile-webview')).toBeNull());
      await waitFor(() =>
        expect(view.getByTestId('stage2-clean-submit-webview', { includeHiddenElements: true })).toBeTruthy()
      );
      expect(stage1Inject).not.toHaveBeenCalled();

      // Close modal, re-open NodeSeek login, and close modal while Stage 1 Turnstile is mounted: 0 unmount injections.
      await fireEvent.press(view.getByTestId('unified-login-close'));
      await waitFor(() => expect(view.queryByTestId('unified-login-header')).toBeNull());

      await act(async () => {
        await runtime().center.handleAccountCenterCommand({ type: 'open-login', site: 'nodeseek' });
      });
      await waitFor(() => expect(view.getByTestId('inline-turnstile-webview')).toBeTruthy());
      const closeStage1Inject = mockMountedWebViews.get('inline-turnstile-webview')!.injectJavaScript;
      expect(closeStage1Inject).not.toHaveBeenCalled();

      await fireEvent.press(view.getByTestId('unified-login-close'));
      await waitFor(() => expect(view.queryByTestId('unified-login-header')).toBeNull());
      expect(view.queryByTestId('inline-turnstile-webview')).toBeNull();
      expect(closeStage1Inject).not.toHaveBeenCalled();
    } finally {
      await view.unmount();
    }
  });

  it('ignores renderer failures from a replaced clean submit document', async () => {
    const onResult = jest.fn();
    const request = { site: 'yaohuo' as const, attemptId: 'attempt_first', submitScript: 'true;' };
    const view = await render(<CleanAuthSubmitWebView testID="owned-submit" request={request} onResult={onResult} />);
    try {
      const previous = mockMountedWebViews.get('owned-submit')!;
      await view.rerender(
        <CleanAuthSubmitWebView
          testID="owned-submit"
          request={{ ...request, attemptId: 'attempt_second' }}
          onResult={onResult}
        />
      );
      await act(() => (previous.props.onRenderProcessGone as () => void)());
      expect(onResult).not.toHaveBeenCalled();
      await act(() => (mockMountedWebViews.get('owned-submit')!.props.onRenderProcessGone as () => void)());
      expect(onResult).toHaveBeenCalledTimes(1);
      expect(onResult).toHaveBeenCalledWith(
        expect.objectContaining({ attemptId: 'attempt_second', reason: 'renderer-gone', writeSent: false })
      );
    } finally {
      await view.unmount();
    }
  });

  it('guards CaptchaOnlyWebView resetTrigger while mounted and never injects on key swap or unmount', async () => {
    const firstUnmount = jest.fn();
    const secondUnmount = jest.fn();
    const onMount = jest.fn(() => firstUnmount);
    const onSecondMount = jest.fn(() => secondUnmount);
    const onError = jest.fn();
    const view = await render(
      <CaptchaOnlyWebView
        site="nodeseek"
        provider="turnstile"
        nonce="nonce_a10000"
        theme="light"
        resetTrigger={0}
        testID="direct-stage1-webview"
        onToken={jest.fn()}
        onError={onError}
        onWebViewMount={onMount}
      />
    );
    try {
      const firstDocument = mockMountedWebViews.get('direct-stage1-webview')!;
      const firstInject = firstDocument.injectJavaScript;
      expect(firstInject).not.toHaveBeenCalled();
      expect(onMount).toHaveBeenCalledTimes(1);

      await view.rerender(
        <CaptchaOnlyWebView
          site="nodeseek"
          provider="turnstile"
          nonce="nonce_a10000"
          theme="light"
          resetTrigger={1}
          testID="direct-stage1-webview"
          onToken={jest.fn()}
          onWebViewMount={onMount}
        />
      );
      expect(firstInject).toHaveBeenCalledTimes(1);
      expect(firstInject).toHaveBeenCalledWith(buildStage1TurnstileResetScript());

      // Swapping nonce remounts <WebView key=...>: previous WebView instance receives 0 unmount injectJavaScript calls.
      firstInject.mockClear();
      await view.rerender(
        <CaptchaOnlyWebView
          site="nodeseek"
          provider="turnstile"
          nonce="nonce_b20000"
          theme="light"
          resetTrigger={1}
          testID="direct-stage1-webview"
          onToken={jest.fn()}
          onError={onError}
          onWebViewMount={onSecondMount}
        />
      );
      expect(firstInject).not.toHaveBeenCalled();

      const secondInject = mockMountedWebViews.get('direct-stage1-webview')!.injectJavaScript;
      expect(secondInject).not.toBe(firstInject);
      await act(() => (firstDocument.props.onRenderProcessGone as () => void)());
      expect(onError).not.toHaveBeenCalled();
      expect(firstUnmount).toHaveBeenCalledTimes(1);
      expect(secondUnmount).not.toHaveBeenCalled();
      expect(secondInject).not.toHaveBeenCalled();

      await view.unmount();
      expect(secondInject).not.toHaveBeenCalled();
      expect(onMount).toHaveBeenCalledTimes(1);
      expect(onSecondMount).toHaveBeenCalledTimes(1);
      expect(secondUnmount).toHaveBeenCalledTimes(1);
    } finally {
      await view.unmount();
    }
  });
});
