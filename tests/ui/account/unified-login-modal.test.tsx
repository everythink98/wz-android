import { checkedAccountSnapshot } from '../../helpers/accountSessions';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, fireEvent, render, waitFor } from '../render';
import { actStart, actAndWait, actResolveAndWait } from '../../helpers/actAndWait';
import { Linking } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as webViewAgent from '@/platform/android/androidWebViewUserAgent';
import * as SecureStore from 'expo-secure-store';
import { emptyJsonFetcher, renderUnifiedRuntime } from './loginRuntimeFixture';
import {
  createInitialAuthBaseline,
  createUnknownAuthBaseline,
  type InitialAuthBaseline
} from '@/domain/session/customLoginMachine';
import { LOGIN_FORM_ADAPTERS } from '@/domain/session/loginFormAdapters';
import { createAccountSessionSnapshot } from '@/domain/session/siteSessionState';
import { CleanAuthSubmitWebView } from '@/features/account/components/CleanAuthSubmitWebView';
import { CaptchaOnlyWebView } from '@/features/account/components/CaptchaOnlyWebView';
import type { useAccountRuntime } from '@/features/account/useAccountRuntime';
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
import { REQUEST_CANCELED_MESSAGE, type Fetcher } from '@/platform/network/request';
import type { CurrentNetworkProxyStatus } from '@/platform/network/useNetworkProxyRuntime';
import { accountQueryKeys, appQueryClient } from '@/platform/query/serverState';
import * as accountSessionStore from '@/platform/storage/accountSessionStore';
import { saveAccountSessionSnapshot, savePendingLinuxDoOtpAuth } from '@/platform/storage/accountSessionStore';
import { credentialVault } from '@/platform/storage/credentialVault';
import { AccountVerificationPage } from '@/features/account/components/AccountVerificationPage';
import { hideAndroidKeyboard, showAndroidKeyboard } from '../androidKeyboard';
import { seedLinuxDoAccount } from '../seedLinuxDoAccount';

import { createLoginWebViewFixture } from './loginWebViewFixture';
import { layoutEvent, webViewMessage } from '../../helpers/nativeEvents';
import { htmlResponse, withResponseUrl } from '../../helpers/jsonResponse';
import { yaohuoLoginWithTurnstile } from '../../helpers/yaohuoLogin';
import { expectCalledOnce, expectExcludes, expectIncludes, expectNoCalls } from '../checks';

const {
  views: mockMountedWebViews,
  mount: mockMountWebView,
  emitWebViewMessage,
  extractStage1Nonce,
  extractStage2AttemptId,
  submitFixtureCredentials
} = createLoginWebViewFixture();
let mockInlineStage1MountCount = 0;
let mockStage2MountCount = 0;
let mockStage2InjectedScripts: string[] = [];
let mockDecryptCallback =
  jest.fn<(keyAlias: string, payloadB64: string, otpB64: string) => Promise<{ payloadJson: string; otp: string }>>();
let mockGenerateKeyPair = jest.fn<(keyAlias: string) => Promise<string>>();
let mockDeleteKeyAlias = jest.fn<(keyAlias: string) => Promise<void>>();
let mockCleanupExpiredKeyAliases = jest.fn<(maxAgeMs?: number) => Promise<number>>();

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

jest.mock('react-native-webview', () =>
  (require('../webViewMock') as typeof import('../webViewMock')).createWebViewMock({
    defaultTestID: 'unnamed-webview',
    onInjectJavaScript: (script, testID) => {
      if (testID === 'stage2-clean-submit-webview') mockStage2InjectedScripts.push(script);
    },
    onMountLayout: (testID) => {
      if (testID === 'inline-turnstile-webview') mockInlineStage1MountCount += 1;
    },
    onLayoutSync: (testID, record) => {
      if (testID === 'stage2-clean-submit-webview') mockStage2MountCount += 1;
      return mockMountWebView(testID, record);
    }
  })
);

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

const ALL_LOGIN_SITES = ['linuxdo', 'nodeseek', 'yaohuo'] as const;
const unusedFetcher: Fetcher = async () => new Response('unused');
const COLD_OTP_REDIRECT: DiscourseAuthRedirectEvent = {
  id: 1,
  origin: 'cold',
  url: 'discourse://auth_redirect?payload=YWJjZA==&otp=ZWZnaA=='
};
const SYSTEM_PROXY_IDLE: CurrentNetworkProxyStatus = { mode: 'system', applyKind: 'disabled', blockMessage: '' };
const SYSTEM_PROXY_APPLIED: CurrentNetworkProxyStatus = { mode: 'system', applyKind: 'applied', blockMessage: '' };
const APP_PROXY_APPLIED: CurrentNetworkProxyStatus = { mode: 'proxy', applyKind: 'applied', blockMessage: '' };
const failedProxyStatus = (blockMessage: string): CurrentNetworkProxyStatus => ({
  mode: 'system',
  applyKind: 'failed',
  blockMessage
});

const yaohuoAccountHtml = (id = '7', name = '空间') =>
  `<div class="top2"><a href="/myfile.aspx">我的地盘</a><a href="/bbs/userinfo.aspx?touserid=${id}">${name}</a><a href="/bbs/book_list_search.aspx">帖子</a><a href="/bbs/messagelist.aspx">信箱</a></div>`;
const nodeSeekAccountHtml = (id = '7', username = 'alice') => `<a class="Username" href="/space/${id}">${username}</a>`;
const linuxDoUserJson = (user: { id: string | number; username: string } | null) =>
  Response.json({ current_user: user });
const siteAccountResponse = (site: LoginSite, id = '7', username = 'alice', yaohuoName = '空间') =>
  site === 'linuxdo'
    ? linuxDoUserJson({ id: Number(id) || id, username })
    : new Response(site === 'nodeseek' ? nodeSeekAccountHtml(id, username) : yaohuoAccountHtml(id, yaohuoName));
const cfChallengeResponse = (body = 'blocked') =>
  new Response(body, { status: 403, headers: { 'cf-mitigated': 'challenge' } });

function seedNodeSeekAccount(id = '42', username = 'alice') {
  return checkedAccountSnapshot(
    'nodeseek',
    {
      source: 'nodeseek',
      id,
      username,
      displayName: username,
      url: `https://www.nodeseek.com/space/${id}`
    },
    ['session']
  );
}

const loginOrigins = {
  linuxdo: 'https://linux.do',
  nodeseek: 'https://www.nodeseek.com',
  yaohuo: 'https://www.yaohuo.me'
};

type LoginSite = keyof typeof loginOrigins;
type LoginFixture = Awaited<ReturnType<typeof renderUnifiedRuntime>>;
type CenterCommand = Parameters<ReturnType<typeof useAccountRuntime>['center']['handleAccountCenterCommand']>[0];

const seedLinuxDo = () => saveAccountSessionSnapshot(seedLinuxDoAccount());
const seedAnonymousAccount = (site: LoginSite) =>
  saveAccountSessionSnapshot({ ...createAccountSessionSnapshot(site), identityTrust: 'none' });
const seedSiteAccount = (site: LoginSite, id = '23', username = 'sample', url = loginOrigins[site]) =>
  saveAccountSessionSnapshot(checkedAccountSnapshot(site, { source: site, id, username, url }));
const loadSnapshot = (site: LoginSite) => accountSessionStore.loadAccountSessionSnapshot(site);
const canReadPrivate = (runtime: LoginFixture['runtime'], site: LoginSite, identity: string) =>
  runtime().read.notificationSessionMatches(site, identity, 'foreground-read');
const getWebViewHtml = (testID: string) =>
  String((mockMountedWebViews.get(testID)?.props.source as { html?: string })?.html);
const getWebViewUri = (testID: string) => (mockMountedWebViews.get(testID)?.props.source as { uri?: string })?.uri;

async function seedPendingOtpCallback(options: {
  attemptId: string;
  nonce: string;
  key: string;
  initialBaseline?: InitialAuthBaseline;
  createdAt?: number;
}) {
  await savePendingLinuxDoOtpAuth({
    version: 1,
    attemptId: options.attemptId,
    keyAlias: `wz_linuxdo_otp_rsa_${options.attemptId}`,
    nonce: options.nonce,
    clientId: 'wz-reader-android-linuxdo',
    createdAt: options.createdAt ?? Date.now(),
    initialBaseline: options.initialBaseline ?? createUnknownAuthBaseline('linuxdo')
  });
  mockDecryptCallback.mockResolvedValue({
    payloadJson: JSON.stringify({ key: options.key, nonce: options.nonce }),
    otp: VALID_HEX_OTP
  });
}

function sendCenterCommand(runtime: LoginFixture['runtime'], command: CenterCommand) {
  return actAndWait(() => runtime().center.handleAccountCenterCommand(command));
}

function openFixtureLogin(runtime: LoginFixture['runtime'], site: LoginSite, message?: string) {
  return sendCenterCommand(runtime, { type: 'open-login', site, ...(message ? { message } : {}) });
}

async function openLoginMethod(
  ui: Pick<LoginFixture, 'view' | 'runtime'>,
  site: LoginSite,
  method: 'site-webview' | 'github-oauth' = 'site-webview'
) {
  await openFixtureLogin(ui.runtime, site);
  await fireEvent.press(await ui.view.findByTestId(`login-method-${method}`));
  return ui.view.findByTestId('login-webview');
}

async function startLogout(runtime: LoginFixture['runtime'], site: LoginSite) {
  const { pending: completion } = await actStart(() =>
    runtime().center.handleAccountCenterCommand({ type: 'logout-site', site })
  );
  return () => act(async () => completion);
}

function sendCaptchaEvent(
  site: LoginSite,
  provider: 'hcaptcha' | 'turnstile' | 'aliyun' | 'engagelab',
  nonce: string,
  payload: { type: 'stage1-token' | 'stage1-close' | 'stage1-challenge' | 'stage1-error' | 'stage1-status' } & Record<
    string,
    unknown
  >
) {
  const target = provider === 'turnstile' ? 'inline-turnstile-webview' : `popup-stage1-webview-${provider}`;
  return act(async () => {
    emitWebViewMessage(target, loginOrigins[site], {
      site,
      provider,
      nonce,
      ...payload,
      ...(payload.type === 'stage1-token' ? { obtainedAt: Date.now() } : {})
    });
  });
}
function sendCaptchaToken(site: LoginSite, nonce: string, token: string) {
  return sendCaptchaEvent(site, site === 'linuxdo' ? 'hcaptcha' : 'turnstile', nonce, { type: 'stage1-token', token });
}

function waitForCleanSubmit(view: LoginFixture['view']) {
  return waitFor(() =>
    expect(view.getByTestId('stage2-clean-submit-webview', { includeHiddenElements: true })).toBeTruthy()
  );
}

function sendSubmitReady(site: LoginSite, attemptId: string, testID = 'stage2-clean-submit-webview') {
  return act(async () => {
    emitWebViewMessage(testID, loginOrigins[site], { type: 'stage2-ready', site, attemptId });
  });
}

function sendSubmitResult(
  site: LoginSite,
  attemptId: string,
  result: Record<string, unknown>,
  testID = 'stage2-clean-submit-webview'
) {
  return act(async () => {
    emitWebViewMessage(testID, loginOrigins[site], { type: 'stage2-result', site, attemptId, ...result });
  });
}

const logoutWebView = 'site-logout-webview';
function sendLogoutResult(
  site: LoginSite,
  result: Record<string, unknown>,
  attemptId = extractStage2AttemptId(logoutWebView)
) {
  return sendSubmitResult(site, attemptId, result, logoutWebView);
}

async function enterCredentials(view: LoginFixture['view'], account: string, secret = 'fixture') {
  await fireEvent.changeText(view.getByTestId('custom-login-account-input'), account);
  await fireEvent.changeText(view.getByTestId('custom-login-secret-input'), secret);
}

async function submitInlineTurnstile(
  site: 'nodeseek' | 'yaohuo',
  view: LoginFixture['view'],
  account: string,
  secret: string,
  token: string
) {
  await enterCredentials(view, account, secret);
  await sendCaptchaToken(site, extractStage1Nonce('inline-turnstile-webview'), token);
  await fireEvent.press(view.getByTestId('custom-login-submit-button'));
  await waitForCleanSubmit(view);
  return extractStage2AttemptId();
}

async function submitLinuxDoPendingInit(ui: LoginFixture, username = 'bob', userId = '9') {
  const finishSubmit = await submitFixtureLogin('linuxdo', ui, username);
  jest.mocked(waitForLinuxDoLoginInitialization).mockResolvedValueOnce(false);
  await finishSubmit({ outcome: 'discourse-session', userId, username });
  await ui.view.findByTestId('login-confirmation-pending');
}

function interceptStorageWrite(
  interceptor: (key: string, value: string, write: (key: string, value: string) => Promise<void>) => Promise<void>
) {
  const storage = jest.spyOn(AsyncStorage, 'setItem');
  const write = storage.getMockImplementation()!;
  storage.mockImplementation((key, value) => interceptor(key, value, write));
  return () => storage.mockImplementation(write);
}

async function reportLinuxDoLoginPage(
  view: LoginFixture['view'],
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

let secureStoreGetSpy: jest.SpiedFunction<typeof SecureStore.getItemAsync>;
let secureStoreDeleteSpy: jest.SpiedFunction<typeof SecureStore.deleteItemAsync>;
const afterTestSpies: { mockRestore(): void }[] = [];
let randomSeq = 0;

function trackSpy<T extends { mockRestore(): void }>(spy: T): T {
  afterTestSpies.push(spy);
  return spy;
}

function spyUserAgentRefresh(site: 'linuxdo' | 'nodeseek', saved = 'Previous browser', current = 'Current browser') {
  secureStoreGetSpy.mockImplementation(async (key) => (key === `${site}-user-agent` ? saved : null));
  const provider = trackSpy(jest.spyOn(webViewAgent, 'getDefaultAndroidWebViewUserAgent')).mockResolvedValue(current);
  const store = trackSpy(jest.spyOn(SecureStore, 'setItemAsync')).mockResolvedValue(undefined);
  return { provider, store };
}

function spySavedNodeSeekCredential(password: string) {
  const credential = { site: 'nodeseek' as const, account: 'ns_alice', password, updatedAt: 1 };
  const readForFill = trackSpy(jest.spyOn(credentialVault, 'readForFill')).mockResolvedValue(credential);
  const getSummary = trackSpy(jest.spyOn(credentialVault, 'getSummary')).mockImplementation(async (site) => ({
    site,
    state: 'saved',
    hasCredential: true,
    protection: 'biometric'
  }));
  return { credential, readForFill, getSummary };
}

beforeEach(async () => {
  await AsyncStorage.clear();
  await AsyncStorage.setItem('account-session.migration.v1', '1');
  appQueryClient.clear();
  mockMountedWebViews.clear();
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
  while (afterTestSpies.length) afterTestSpies.pop()!.mockRestore();
  secureStoreGetSpy.mockRestore();
  secureStoreDeleteSpy.mockRestore();
  jest.useRealTimers();
});

describe('linux.do login close and cookie handoff', () => {
  it('blocks every login method after the native cookie barrier failed to prepare', async () => {
    await seedLinuxDo();
    jest.mocked(setLinuxDoCookieResponseBarrier).mockImplementation(async (_blocked, reason) => {
      if (reason === 'surface-open') throw new Error('native cookie barrier unavailable');
    });
    const { view, runtime } = await renderUnifiedRuntime('linuxdo', unusedFetcher);
    await openFixtureLogin(runtime, 'linuxdo');
    expect(await view.findByText(/登录会话交接未完成/)).toBeTruthy();
    expect(view.queryByTestId('custom-login-account-input')).toBeNull();
    expect(view.queryByTestId('login-method-site-webview')).toBeNull();
    expect(mockMountedWebViews.size).toBe(0);
  });

  it('waits for the linux.do WebView to unmount when another site replaces it', async () => {
    await seedLinuxDo();
    const ui = await renderUnifiedRuntime('linuxdo', async () => linuxDoUserJson({ id: 'alice', username: 'alice' }), {
      visibleContentSources: ['linuxdo', 'yaohuo']
    });
    const barrier = jest.mocked(setLinuxDoCookieResponseBarrier);
    const mountedAtRelease = jest.fn();
    await openLoginMethod(ui, 'linuxdo');
    barrier.mockImplementation(async (blocked, reason) => {
      if (!blocked && reason === 'surface-close') mountedAtRelease(mockMountedWebViews.has('login-webview'));
    });
    await openFixtureLogin(ui.runtime, 'yaohuo');
    await waitFor(() => expect(mountedAtRelease).toHaveBeenCalledWith(false));
    expect(mountedAtRelease).not.toHaveBeenCalledWith(true);
  });

  it.each(['clean', 'unknown identity', 'LDC handoff'] as const)(
    'settles an untouched login after %s',
    async (entry) => {
      const alice = seedLinuxDoAccount();
      await saveAccountSessionSnapshot(alice);
      const probe = jest.fn(async () => linuxDoUserJson({ id: 'alice', username: 'alice' }));
      const { view, runtime } = await renderUnifiedRuntime('linuxdo', probe);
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
      await waitFor(() => expect(canReadPrivate(runtime, 'linuxdo', 'linuxdo:alice')).toBe(true));
      expect(probe).toHaveBeenCalledTimes(entry === 'clean' ? 0 : 1);
      expect((await loadSnapshot('linuxdo'))?.handoffPending).toBeUndefined();
    }
  );

  it.each(['restart', 'original verification page'] as const)(
    'settles immediate close according to initialization evidence after %s',
    async (entry) => {
      await seedLinuxDo();
      const probe = jest.fn(async () => linuxDoUserJson({ id: '9', username: 'bob' }));
      const fetcher: Fetcher = async (url) =>
        String(url).endsWith('/session/current.json') ? probe() : new Response('ip=192.0.2.17\nhttp=h2\n');
      const ui = await renderUnifiedRuntime('linuxdo', fetcher);
      const { view, runtime } = ui;
      if (entry === 'restart') {
        await submitLinuxDoPendingInit(ui);
        await fireEvent.press(view.getByText('重新登录'));
      } else {
        await act(async () => runtime().hosts.showLinuxDoVerification('登录'));
        await view.findByTestId('unnamed-webview');
        expect(view.getByText('检测登录')).toBeTruthy();
        await openFixtureLogin(runtime, 'linuxdo');
      }
      await view.findByTestId('custom-login-account-input');
      expect(probe).not.toHaveBeenCalled();
      await fireEvent.press(view.getByTestId('unified-login-close'));
      if (entry === 'restart') {
        expect(probe).not.toHaveBeenCalled();
        expect(runtime().read.accountSessionViewModels.linuxdo.hasConfirmedAccount).toBe(false);
        expect((await loadSnapshot('linuxdo'))?.handoffPending).toBe(true);
        return;
      }
      await waitFor(() => expect(probe).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(canReadPrivate(runtime, 'linuxdo', 'linuxdo:bob')).toBe(true));
      expect(canReadPrivate(runtime, 'linuxdo', 'linuxdo:alice')).toBe(false);
      const saved = await loadSnapshot('linuxdo');
      expect(saved?.currentUser?.username).toBe('bob');
      expect(saved?.handoffPending).toBeUndefined();
    }
  );

  it.each(['site-webview', 'github-oauth', 'rejected', 'preflight-error'] as const)(
    'reconciles on close from %s without waiting for session initialization',
    async (entry) => {
      await seedLinuxDo();
      const probe = jest.fn(async () => linuxDoUserJson({ id: 'alice', username: 'alice' }));
      const ui = await renderUnifiedRuntime('linuxdo', probe);
      const { view, runtime } = ui;
      if (entry === 'site-webview' || entry === 'github-oauth') {
        await openLoginMethod(ui, 'linuxdo', entry);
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
      await waitFor(() => expect(canReadPrivate(runtime, 'linuxdo', 'linuxdo:alice')).toBe(true));
    }
  );

  it('holds private access when a submitted login closes before initialization completes', async () => {
    await seedLinuxDo();
    const probe = jest.fn(async () => linuxDoUserJson({ id: 9, username: 'bob' }));
    const ui = await renderUnifiedRuntime('linuxdo', probe);
    await submitLinuxDoPendingInit(ui);
    await fireEvent.press(ui.view.getByTestId('unified-login-close'));

    expect(probe).not.toHaveBeenCalled();
    expect(canReadPrivate(ui.runtime, 'linuxdo', 'linuxdo:alice')).toBe(false);
    expect((await loadSnapshot('linuxdo'))?.handoffPending).toBe(true);
  });

  it('waits for a new durable marker when login is reopened during the previous identity save', async () => {
    const site = 'linuxdo';
    await seedLinuxDo();
    const ui = await renderUnifiedRuntime(site, async () => linuxDoUserJson({ id: 'alice', username: 'alice' }));
    const { view, runtime } = ui;
    const releaseSave = Promise.withResolvers<void>();
    const saveStarted = jest.fn();
    const restoreStorage = interceptStorageWrite(async (key, value, write) => {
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

      // Explicitly close before reopening. A duplicate prompt now keeps the pending save.
      await fireEvent.press(view.getByTestId('unified-login-close'));
      await openFixtureLogin(runtime, site);
      expect(view.queryByTestId('custom-login-account-input')).toBeNull();
      await act(async () => releaseSave.resolve());
      expect(await view.findByTestId('custom-login-account-input')).toBeTruthy();
      expect((await loadSnapshot(site))?.handoffPending).toBe(true);
      expect(canReadPrivate(runtime, site, 'linuxdo:alice')).toBe(false);
    } finally {
      await act(async () => releaseSave.resolve());
      restoreStorage();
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
  ] as const)('closes the site login WebView with an unfinished page probe after %s', async (entry) => {
    const site = 'linuxdo';
    const existingSession = entry === 'existing session' || entry === 'existing session reopened';
    await (entry === 'anonymous' ? seedAnonymousAccount(site) : seedLinuxDo());
    const probe = jest.fn(async () =>
      linuxDoUserJson(existingSession ? { id: 'alice', username: 'alice' } : { id: '9', username: 'bob' })
    );
    const ui = await renderUnifiedRuntime(site, probe);
    const { view, runtime } = ui;
    if (entry === 'restarted login') {
      await submitLinuxDoPendingInit(ui);
      await fireEvent.press(view.getByText('重新登录'));
    } else {
      await openFixtureLogin(runtime, site);
    }
    const openSiteLogin = async () => {
      await fireEvent.press(await view.findByTestId('login-method-site-webview'));
      await view.findByTestId('login-webview');
    };
    await openSiteLogin();
    if (entry.startsWith('observed logout')) await reportLinuxDoLoginPage(view, '/login', 'logged-out');
    await reportLinuxDoLoginPage(view, '/latest', 'logged-in');
    if (entry === 'observed logout then backed out' || entry.endsWith('reopened')) {
      await fireEvent.press(view.getByTestId('unified-login-back'));
      if (entry.endsWith('reopened')) {
        await openSiteLogin();
        await reportLinuxDoLoginPage(view, '/latest', 'logged-in');
      }
    }
    await fireEvent.press(view.getByTestId('unified-login-close'));
    if (existingSession) {
      await waitFor(() => expect(canReadPrivate(runtime, site, 'linuxdo:alice')).toBe(true));
      expect(probe).toHaveBeenCalledTimes(1);
    } else {
      expect(probe).not.toHaveBeenCalled();
      expect(runtime().read.accountSessionViewModels.linuxdo.hasConfirmedAccount).toBe(false);
      expect((await loadSnapshot(site))?.handoffPending).toBe(true);
    }
  });

  it.each(['unchanged', 'repeated', 'challenged'] as const)(
    'honors the first login check only while the page is still ready (%s)',
    async (observation) => {
      await seedLinuxDo();
      const probe = jest.fn(async () => linuxDoUserJson({ id: 'alice', username: 'alice' }));
      const ui = await renderUnifiedRuntime('linuxdo', probe);
      await openLoginMethod(ui, 'linuxdo');
      await reportLinuxDoLoginPage(ui.view, '/login', 'logged-out');
      const cookies = Promise.withResolvers<{ status: 'ok'; header: string }>();
      jest.mocked(readManagedCookieHeader).mockReturnValue(cookies.promise);
      const page = await reportLinuxDoLoginPage(ui.view, '/latest', 'logged-in', true);
      const tap = fireEvent.press(ui.view.getByTestId('site-login-webview-check-button'));
      if (observation !== 'unchanged') {
        emitWebViewMessage('login-webview', 'https://linux.do', {
          ...page,
          hasChallengeMarker: observation === 'challenged'
        });
      }
      cookies.resolve({ status: 'ok', header: '_t=tok; _rt=ref' });
      await tap;
      if (observation === 'challenged') {
        expect(probe).not.toHaveBeenCalled();
        expect(ui.view.getByTestId('login-webview')).toBeTruthy();
        return;
      }
      await waitFor(() => expect(probe).toHaveBeenCalledTimes(1));
      await ui.view.findByText(/当前登录账号仍为/);
    }
  );

  it('holds the handoff when GitHub OAuth is closed while the native Cookie proof is pending', async () => {
    await seedLinuxDo();
    const cookies = Promise.withResolvers<{ status: 'ok'; header: string }>();
    const probe = jest.fn<Fetcher>(async () => linuxDoUserJson({ id: 9, username: 'bob' }));
    const ui = await renderUnifiedRuntime('linuxdo', probe);
    try {
      await openLoginMethod(ui, 'linuxdo', 'github-oauth');
      jest.mocked(readManagedCookieHeader).mockImplementationOnce(() => cookies.promise);
      await reportLinuxDoLoginPage(ui.view, '/latest', 'logged-in', true);
      await fireEvent.press(ui.view.getByTestId('unified-login-close'));

      expect(probe).not.toHaveBeenCalled();
      expect(ui.runtime().read.accountSessionViewModels.linuxdo.hasConfirmedAccount).toBe(false);
      expect((await loadSnapshot('linuxdo'))?.handoffPending).toBe(true);
    } finally {
      await act(async () => cookies.resolve({ status: 'ok', header: '_t=tok' }));
    }
  });

  it.each(['anonymous', 'logged-in'] as const)(
    'reports logout only when the previous session was logged in (%s)',
    async (previous) => {
      const site = 'linuxdo';
      await (previous === 'anonymous' ? seedAnonymousAccount(site) : seedLinuxDo());
      const probe = jest.fn(async () => linuxDoUserJson(null));
      const ui = await renderUnifiedRuntime(site, probe);
      await openLoginMethod(ui, site);
      await fireEvent.press(ui.view.getByTestId('unified-login-close'));
      await waitFor(async () => expect(await loadSnapshot(site)).toMatchObject({ identityTrust: 'none' }));
      expect(probe).toHaveBeenCalledTimes(1);
      const logoutNotices = ui.notify.mock.calls.filter(([message]) => message === '已退出登录，已切换为匿名模式');
      expect(logoutNotices).toHaveLength(previous === 'logged-in' ? 1 : 0);
    }
  );
});

describe('Android login keyboard and autofill', () => {
  afterEach(() => hideAndroidKeyboard());

  it.each(ALL_LOGIN_SITES)('opts both %s credentials out of system autofill', async (site) => {
    const { view, runtime } = await renderUnifiedRuntime(site, unusedFetcher);
    await openFixtureLogin(runtime, site);
    const account = await view.findByTestId('custom-login-account-input');
    const secret = view.getByTestId('custom-login-secret-input');
    for (const field of [account, secret]) {
      expect(field.props.autoComplete).toBe('off');
      expect(field.props.importantForAutofill).toBe('no');
      expect(field.props.textContentType).toBeUndefined();
    }
    expect(secret.props.secureTextEntry).toBe(true);
  });

  it.each(['nodeseek', 'yaohuo'] as const)(
    'keeps the %s inputs, password visibility and inline challenge through keyboard cycles',
    async (site) => {
      const { view, runtime } = await renderUnifiedRuntime(site, unusedFetcher);
      await openFixtureLogin(runtime, site);
      const captcha = await view.findByTestId('inline-turnstile-webview');
      const account = view.getByTestId('custom-login-account-input');
      const secret = view.getByTestId('custom-login-secret-input');
      const viewport = view.getByTestId('unified-login-header').parent!;
      await fireEvent(viewport, 'layout', layoutEvent(400, 752, 24));
      await enterCredentials(view, 'alice', 'fixture');
      await fireEvent.press(view.getByTestId('custom-login-secret-toggle'));
      for (const top of [500, 460]) {
        await showAndroidKeyboard(top);
        expect(viewport).toHaveStyle({ paddingBottom: 776 - top });
        await hideAndroidKeyboard();
        expect(mockInlineStage1MountCount).toBe(1);
        expect(view.getByTestId('inline-turnstile-webview')).toBe(captcha);
        expect(view.getByTestId('custom-login-account-input')).toBe(account);
        expect(view.getByTestId('custom-login-secret-input')).toBe(secret);
        expect(account.props.value).toBe('alice');
        expect(secret.props.value).toBe('fixture');
        expect(secret.props.secureTextEntry).toBe(false);
        expect(viewport).toHaveStyle({ paddingBottom: 0 });
      }
    }
  );

  it('avoids an existing keyboard on opening and keeps the original login page mounted on dismissal', async () => {
    const { view, runtime } = await renderUnifiedRuntime('linuxdo');
    await showAndroidKeyboard(480);
    await openFixtureLogin(runtime, 'linuxdo');
    const webLogin = await view.findByTestId('login-method-site-webview');
    const viewport = view.getByTestId('unified-login-header').parent!;
    await fireEvent(viewport, 'layout', layoutEvent(400, 800));
    expect(viewport).toHaveStyle({ paddingBottom: 320 });
    await fireEvent.press(webLogin);
    const page = await view.findByTestId('login-webview');
    await hideAndroidKeyboard();
    expect(view.getByTestId('login-webview')).toBe(page);
  });

  it('keeps the second factor input and one-time code hint after keyboard dismissal', async () => {
    const ui = await renderUnifiedRuntime('linuxdo');
    const finish = await submitFixtureLogin('linuxdo', ui);
    await finish({
      outcome: 'require-2fa',
      reason: 'invalid_second_factor',
      totpEnabled: true,
      hCaptchaTempExpiresAt: Date.now() + 90000,
      securityKeyEnabled: false
    });
    const code = await ui.view.findByTestId('two-factor-code-input');
    await showAndroidKeyboard(500);
    await fireEvent.changeText(code, '123');
    await hideAndroidKeyboard();
    expect(ui.view.getByTestId('two-factor-code-input') === code).toBe(true);
    expect(code.props.value).toBe('123');
    expect(code.props.autoComplete).toBe('one-time-code');
  });
});

describe('UnifiedLoginModal Section 8.2 #4: inline Turnstile zero auto-submit & Aliyun V3 contract', () => {
  it.each(ALL_LOGIN_SITES)(
    'discards the account center fill after editing the %s account (LIVE-ACCOUNT-02)',
    async (site) => {
      const credential = { site, account: 'saved-user', password: 'saved-secret', updatedAt: 1 };
      const vault = Promise.withResolvers<typeof credential>();
      const read = trackSpy(jest.spyOn(credentialVault, 'readForFill')).mockReturnValueOnce(vault.promise);
      const { view, runtime } = await renderUnifiedRuntime(site, unusedFetcher);
      await sendCenterCommand(runtime, { type: 'open-login-with-fill', site });
      const account = await view.findByTestId('custom-login-account-input');
      expect(read).toHaveBeenCalledWith(site);
      await fireEvent.changeText(account, 'edited-user');
      expect(runtime().center.credentials.pendingCredentialFillSite).toBeNull();
      await act(async () => vault.resolve(credential));
      expect(account.props.value).toBe('edited-user');
      expect(view.getByTestId('custom-login-secret-input').props.value).toBe('');
      expect(mockStage2MountCount).toBe(0);
    }
  );

  it.each(['account', 'secret', 'both'] as const)(
    'keeps the displayed pair when editing %s after a fill resolves before the form updates (LIVE-ACCOUNT-02)',
    async (field) => {
      const { readForFill, credential } = spySavedNodeSeekCredential('saved-secret');
      const vault = Promise.withResolvers<typeof credential>();
      readForFill.mockReturnValueOnce(vault.promise);
      const { view, runtime, notify } = await renderUnifiedRuntime('nodeseek', unusedFetcher);
      await openFixtureLogin(runtime, 'nodeseek');
      await view.findByTestId('inline-turnstile-webview');
      await enterCredentials(view, 'manual-user', 'manual-secret');
      await sendCaptchaToken('nodeseek', extractStage1Nonce('inline-turnstile-webview'), 'turnstile-tok-123');
      const account = () => view.getByTestId('custom-login-account-input');
      const secret = () => view.getByTestId('custom-login-secret-input');
      const submit = () => view.getByTestId('custom-login-submit-button');
      await fireEvent.press(view.getByTestId('fill-saved-credential-button'));
      expect(readForFill).toHaveBeenCalledTimes(1);
      await act(async () => {
        vault.resolve(credential);
        await vault.promise;
        expect(account().props.value).toBe('manual-user');
        expect(secret().props.value).toBe('manual-secret');
        expect(submit()).toBeDisabled();
        if (field !== 'secret') await fireEvent.changeText(account(), 'edited-user');
        if (field !== 'account') await fireEvent.changeText(secret(), 'edited-secret');
      });
      expect(mockStage2MountCount).toBe(0);
      await fireEvent.press(submit());
      await waitForCleanSubmit(view);
      await sendSubmitReady('nodeseek', extractStage2AttemptId());
      expect(mockStage2InjectedScripts).toHaveLength(1);
      const script = mockStage2InjectedScripts[0]!;
      expect(script.includes(field === 'secret' ? 'manual-user' : 'edited-user')).toBe(true);
      expect(script.includes(field === 'account' ? 'manual-secret' : 'edited-secret')).toBe(true);
      expectExcludes(script, 'ns_alice', 'saved-secret');
      expect(notify).not.toHaveBeenCalledWith(expect.stringContaining('已填入保存的登录信息'));
    }
  );

  it.each(['finish', 'edit', 'switch'] as const)(
    'keeps credentials paired when a saved fill is pending and the user chooses to %s (LIVE-ACCOUNT-02)',
    async (action) => {
      const { readForFill, credential } = spySavedNodeSeekCredential('saved-secret');
      const vault = Promise.withResolvers<typeof credential>();
      readForFill.mockReturnValueOnce(vault.promise);
      const { view, runtime } = await renderUnifiedRuntime('nodeseek', unusedFetcher);
      await openFixtureLogin(runtime, 'nodeseek');
      await view.findByTestId('inline-turnstile-webview');
      await enterCredentials(view, 'manual-user', 'manual-secret');
      await sendCaptchaToken('nodeseek', extractStage1Nonce('inline-turnstile-webview'), 'turnstile-tok-123');
      const submit = () => view.getByTestId('custom-login-submit-button');
      await fireEvent.press(view.getByTestId('fill-saved-credential-button'));
      expect(readForFill).toHaveBeenCalledTimes(1);
      await fireEvent.press(submit());
      expect(mockStage2MountCount).toBe(0);
      expect(submit()).toBeDisabled();

      if (action === 'edit') {
        await fireEvent.changeText(view.getByTestId('custom-login-secret-input'), 'edited-secret');
        await fireEvent.press(submit());
        await waitForCleanSubmit(view);
      } else if (action === 'switch') {
        await fireEvent.press(view.getByTestId('login-method-site-webview'));
        await view.findByTestId('login-webview');
      }
      await act(async () => vault.resolve(credential));
      if (action === 'switch') {
        await fireEvent.press(view.getByTestId('unified-login-back'));
        expect(view.getByTestId('custom-login-account-input').props.value).toBe('manual-user');
        expect(view.getByTestId('custom-login-secret-input').props.value).toBe('manual-secret');
        return;
      }
      if (action === 'finish') {
        expect(mockStage2MountCount).toBe(0);
        await fireEvent.press(submit());
        await waitForCleanSubmit(view);
      }
      await sendSubmitReady('nodeseek', extractStage2AttemptId());
      expect(mockStage2InjectedScripts).toHaveLength(1);
      const script = mockStage2InjectedScripts[0]!;
      const saved = action === 'finish';
      expect(script.includes('ns_alice')).toBe(saved);
      expect(script.includes('saved-secret')).toBe(saved);
      expect(script.includes('manual-user')).toBe(!saved);
      expect(script.includes('edited-secret')).toBe(!saved);
    }
  );

  it('fills native NodeSeek credentials without submitting and emits 0 login POSTs when inline Turnstile completes (LIVE-ACCOUNT-02)', async () => {
    const { readForFill } = spySavedNodeSeekCredential('top-secret-fixture');
    const fetcher = jest.fn<Fetcher>(async () => new Response(`<html>${nodeSeekAccountHtml('42', 'ns_alice')}</html>`));

    const { view, runtime, notify } = await renderUnifiedRuntime('nodeseek', fetcher);
    await waitFor(() => expect(runtime().center.credentials.credentialSummaries.nodeseek.hasCredential).toBe(true));
    const entry = createSiteAccountViews(
      runtime().read.accountSessionViewModels,
      runtime().center.credentials.credentialSummaries
    ).find((item) => item.site === 'nodeseek')?.primaryCommand;
    if (!entry) throw new Error('Missing NodeSeek account action');
    await sendCenterCommand(runtime, entry);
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
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('已填入保存的登录信息'));

    // Stage 1 inline Turnstile never receives credentials.
    const stage1Html = getWebViewHtml('inline-turnstile-webview');
    expectExcludes(stage1Html, 'top-secret-fixture', 'ns_alice');

    // Inline Turnstile completes on its own -> MUST NOT mount Stage 2 or send any POST!
    const nonce = extractStage1Nonce('inline-turnstile-webview');
    await sendCaptchaToken('nodeseek', nonce, 'turnstile-tok-123');

    expect(mockStage2MountCount).toBe(0);
    expect(mockStage2InjectedScripts).toHaveLength(0);
    expect(view.queryByTestId('stage2-clean-submit-webview', { includeHiddenElements: true })).toBeNull();
    expect(view.getByTestId('inline-turnstile-webview')).toBeTruthy();

    // Explicit user click on 登录 -> Stage 1 unmounts FIRST, then Stage 2 mounts & executes once.
    await fireEvent.press(view.getByTestId('custom-login-submit-button'));
    await waitFor(() => expect(view.queryByTestId('inline-turnstile-webview')).toBeNull());
    await waitForCleanSubmit(view);
    expect(mockStage2MountCount).toBe(1);

    const attemptId = extractStage2AttemptId();
    await sendSubmitReady('nodeseek', attemptId);
    expect(mockStage2InjectedScripts).toHaveLength(1);
    expect(mockStage2InjectedScripts[0]).toContain('/api/account/signIn');
  });

  it('handles Yaohuo Aliyun V3 userDismiss cleanly, then unmounts Stage 1 on success(param) + hide() and displays waiting-for-site status while Stage 2 runs', async () => {
    const fetcher = jest.fn<Fetcher>(async () => new Response(yaohuoAccountHtml('7', 'yh_alice')));
    const { view, runtime } = await renderUnifiedRuntime('yaohuo', fetcher);
    await sendCenterCommand(runtime, { type: 'open-login-with-fill', site: 'yaohuo' });
    await waitFor(() => expect(view.getByTestId('custom-login-form-view')).toBeTruthy());

    // Switch to Aliyun engine and enter credentials.
    await fireEvent.press(view.getByText('阿里云'));
    await waitFor(() => expect(view.getByTestId('yaohuo-captcha-status-aliyun')).toBeTruthy());
    await enterCredentials(view, 'yh_alice', 'yh-secret');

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
    const aliyunHtml = getWebViewHtml('popup-stage1-webview-aliyun');
    expectIncludes(aliyunHtml, 'initAliyunCaptcha', '.hide');
    expect(aliyunHtml).not.toContain('yh-secret');

    // userDismiss returns cleanly to custom_form without error.
    const firstNonce = extractStage1Nonce('popup-stage1-webview-aliyun');
    await sendCaptchaEvent('yaohuo', 'aliyun', firstNonce, { type: 'stage1-close', reason: 'userDismiss' });
    await waitFor(() => expect(view.getByTestId('custom-login-form-view')).toBeTruthy());
    expect(view.queryByTestId('custom-login-notice')).toBeNull();
    expect(mockStage2MountCount).toBe(0);

    // Re-open Aliyun popup and emit V3 success(param) payload.
    await fireEvent.press(view.getByTestId('custom-login-submit-button'));
    await waitFor(() => expect(view.getByTestId('popup-stage1-webview-aliyun')).toBeTruthy());
    const secondNonce = extractStage1Nonce('popup-stage1-webview-aliyun');
    await sendCaptchaEvent('yaohuo', 'aliyun', secondNonce, {
      type: 'stage1-token',
      captchaVerifyParam: '{"scene":"1nbwpa1e","token":"v3-ok"}'
    });

    // Stage 1 unmounted, UI shows exact waiting copy, Stage 2 executes GET -> POST /waplogin.aspx.
    await waitFor(() => expect(view.queryByTestId('popup-stage1-webview-aliyun')).toBeNull());
    expect(view.getByText('已取得验证参数，正在等待站点确认…')).toBeTruthy();
    await waitForCleanSubmit(view);
    const attemptId = extractStage2AttemptId();
    await sendSubmitReady('yaohuo', attemptId);
    expect(mockStage2InjectedScripts).toHaveLength(1);
    expect(mockStage2InjectedScripts[0]).toContain('/waplogin.aspx');
  });

  it('keeps Yaohuo inline Cloudflare Turnstile at 0 POSTs until explicit submit and supports EngageLab popup Stage 1 -> Stage 2', async () => {
    const fetcher = jest.fn<Fetcher>(async () => new Response(yaohuoAccountHtml('7', 'yh_alice')));
    const { view, runtime } = await renderUnifiedRuntime('yaohuo', fetcher);
    await sendCenterCommand(runtime, { type: 'open-login-with-fill', site: 'yaohuo' });
    await waitFor(() => expect(view.getByTestId('inline-turnstile-webview')).toBeTruthy());
    await enterCredentials(view, 'yh_alice', 'yh-secret');

    // Cloudflare Turnstile ready NEVER auto-submits.
    const cfNonce = extractStage1Nonce('inline-turnstile-webview');
    await sendCaptchaToken('yaohuo', cfNonce, 'yh-cf-tok');
    expect(mockStage2MountCount).toBe(0);
    expect(mockStage2InjectedScripts).toHaveLength(0);

    // Switch to EngageLab -> popup Stage 1 -> Stage 2.
    await fireEvent.press(view.getByText('EngageLab'));
    await waitFor(() => expect(view.getByTestId('yaohuo-captcha-status-engagelab')).toBeTruthy());
    await fireEvent.press(view.getByTestId('custom-login-submit-button'));
    await waitFor(() => expect(view.getByTestId('popup-stage1-webview-engagelab')).toBeTruthy());

    const elHtml = getWebViewHtml('popup-stage1-webview-engagelab');
    expect(elHtml).toContain('initGeetest');
    expect(elHtml).not.toContain('yh-secret');

    const elNonce = extractStage1Nonce('popup-stage1-webview-engagelab');
    await sendCaptchaEvent('yaohuo', 'engagelab', elNonce, {
      type: 'stage1-token',
      lotNumber: 'lot-1',
      captchaOutput: 'out-1',
      passToken: 'pass-1',
      genTime: '1700000000'
    });
    await waitFor(() => expect(view.queryByTestId('popup-stage1-webview-engagelab')).toBeNull());
    await waitForCleanSubmit(view);
    const attemptId = extractStage2AttemptId();
    await sendSubmitReady('yaohuo', attemptId);
    expect(mockStage2InjectedScripts).toHaveLength(1);
    expect(mockStage2InjectedScripts[0]).toContain('elLotNumber');
  });
});

async function reportHiddenAccountChallenge(site: LoginSite) {
  const hidden = mockMountedWebViews.get('unnamed-webview');
  if (!hidden) return;
  const url = (hidden.props.source as { uri: string }).uri;
  await act(async () =>
    emitWebViewMessage('unnamed-webview', url, { type: site + '-browser-fetch', url, challenge: true, id: 1 })
  );
}

async function submitFixtureLogin(site: LoginSite, ui: LoginFixture, account = 'alice') {
  await openFixtureLogin(ui.runtime, site);
  return submitFixtureCredentials(site, ui.view, account);
}

describe('Account confirmation requests', () => {
  it.each(ALL_LOGIN_SITES)(
    'confirms %s after a post-submit challenge with one identity read and no second login',
    async (site) => {
      secureStoreGetSpy.mockImplementation(async (key) =>
        key === 'linuxdo-user-agent' ? 'Saved browser agent' : null
      );
      await seedAnonymousAccount(site);
      const fetcher = jest.fn<Fetcher>(async () => siteAccountResponse(site));
      const ui = await renderUnifiedRuntime(site, fetcher);
      fetcher.mockClear();
      const finish = await submitFixtureLogin(site, ui);
      await finish({
        outcome: site === 'linuxdo' ? 'uncertain' : 'redirect-site-login',
        reason: 'cf-challenge',
        writeSent: true,
        status: 403
      });
      expect(fetcher).not.toHaveBeenCalled();
      if (site === 'linuxdo') {
        expect(mockMountedWebViews.get('linuxdo-session-init-webview')?.props.userAgent).toBe('Saved browser agent');
        await reportLinuxDoLoginPage(ui.view, '/latest', 'logged-in', true, 'linuxdo-session-init-webview');
      } else await fireEvent.press(ui.view.getByTestId('account-verification-continue'));
      await waitFor(() => expect(ui.runtime().read.accountSessionViewModels[site].hasConfirmedAccount).toBe(true));
      expect(ui.view.queryByTestId('unified-login-header')).toBeNull();
      expect(mockStage2MountCount).toBe(1);
      expect(fetcher).toHaveBeenCalledTimes(1);
    }
  );

  it.each(['nodeseek', 'yaohuo'] as const)(
    'offers verification for a challenged %s identity read after a successful login receipt',
    async (site) => {
      await seedAnonymousAccount(site);
      const fetcher = jest.fn<Fetcher>(async () => cfChallengeResponse());
      const ui = await renderUnifiedRuntime(site, fetcher);
      const submit = await submitFixtureLogin(site, ui, site === 'nodeseek' ? 'alice' : '7');
      await submit({ outcome: 'credential-submit' });
      await reportHiddenAccountChallenge(site);
      const verify = ui.view.getByTestId('account-verification-continue');
      expect(ui.runtime().read.accountSessionViewModels[site].hasConfirmedAccount).toBe(false);
      expect(fetcher).toHaveBeenCalledTimes(1);
      fetcher.mockImplementation(async () => siteAccountResponse(site));
      await fireEvent.press(verify);
      await waitFor(() => expect(ui.runtime().read.accountSessionViewModels[site].hasConfirmedAccount).toBe(true));
      expect(mockStage2MountCount).toBe(1);
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(ui.view.queryByTestId('account-verification-webview')).toBeNull();
    }
  );

  it.each([false, true])(
    'only continues an unused hCaptcha on explicit confirmation while still valid (expired: %s)',
    async (expired) => {
      const ui = await renderUnifiedRuntime('linuxdo');
      const now = Date.now();
      const finish = await submitFixtureLogin('linuxdo', ui);
      const firstAttempt = extractStage2AttemptId();
      await finish({ outcome: 'redirect-site-login', reason: 'cf-challenge', writeSent: false, captchaUnused: true });
      expect(mockMountedWebViews.has('stage2-clean-submit-webview')).toBe(false);
      const clock = jest.spyOn(Date, 'now').mockReturnValue(now + (expired ? 130000 : 10000));
      try {
        await fireEvent.press(ui.view.getByTestId('account-verification-continue'));
      } finally {
        clock.mockRestore();
      }
      expect(mockMountedWebViews.has('popup-stage1-webview-hcaptcha')).toBe(false);
      if (expired) {
        expect(mockMountedWebViews.has('stage2-clean-submit-webview')).toBe(false);
        expect(ui.view.getByTestId('custom-login-account-input').props.value).toBe('alice');
      } else expect(extractStage2AttemptId()).not.toBe(firstAttempt);
    }
  );

  it('returns to second factor when only its preflight was blocked and the prior verification is still valid', async () => {
    const ui = await renderUnifiedRuntime('linuxdo');
    const finish = await submitFixtureLogin('linuxdo', ui);
    await finish({
      outcome: 'require-2fa',
      reason: 'invalid_second_factor',
      totpEnabled: true,
      hCaptchaTempExpiresAt: Date.now() + 90000,
      securityKeyEnabled: false
    });
    await fireEvent.changeText(ui.view.getByTestId('two-factor-code-input'), '123456');
    await fireEvent.press(ui.view.getByTestId('two-factor-submit-button'));
    await sendSubmitResult('linuxdo', extractStage2AttemptId(), {
      outcome: 'redirect-site-login',
      reason: 'cf-challenge',
      writeSent: false,
      captchaUnused: true
    });
    await fireEvent.press(ui.view.getByTestId('account-verification-continue'));
    expect(ui.view.getByTestId('two-factor-code-input')).toBeTruthy();
    expect(mockMountedWebViews.has('stage2-clean-submit-webview')).toBe(false);
    expect(mockMountedWebViews.has('popup-stage1-webview-hcaptcha')).toBe(false);
  });

  it.each(['linuxdo', 'yaohuo'] as const)(
    'returns to the native %s form after a pre-submit challenge without resending credentials',
    async (site) => {
      const ui = await renderUnifiedRuntime(site);
      const finish = await submitFixtureLogin(site, ui);
      await finish({ outcome: 'redirect-site-login', writeSent: false, status: 403, reason: 'cf-challenge' });
      expect(mockMountedWebViews.has('account-verification-webview')).toBe(true);
      expect(ui.view.queryByTestId('login-webview')).toBeNull();
      await fireEvent.press(ui.view.getByTestId('account-verification-continue'));
      expect(ui.view.getByTestId('custom-login-account-input').props.value).toBe('alice');
      expect(mockMountedWebViews.has('stage2-clean-submit-webview')).toBe(false);
      expect(mockMountedWebViews.has('popup-stage1-webview-hcaptcha')).toBe(false);
    }
  );

  it.each([false, true])(
    'confirms a Yaohuo credential receipt only for the reported account (match: %s)',
    async (matches) => {
      const site = 'yaohuo';
      await seedAnonymousAccount(site);
      const ui = await renderUnifiedRuntime(site, async () => new Response(yaohuoAccountHtml('42')));
      const submit = await submitFixtureLogin(site, ui);
      await submit({ outcome: 'credential-submit', userId: matches ? '42' : '7' });
      if (matches) {
        await waitFor(() => expect(ui.view.queryByTestId('unified-login-header')).toBeNull());
        expect(ui.runtime().read.accountSessionViewModels.yaohuo.currentUser?.id).toBe('42');
      } else {
        expect(await ui.view.findByText(/站点返回身份与当前读取到的/)).toBeTruthy();
        expect(ui.view.getByTestId('unified-login-header')).toBeTruthy();
        expect((await loadSnapshot(site))?.handoffPending).toBe(true);
      }
    }
  );

  it.each(['system', 'doh', 'proxy'] as const)(
    'reports the active network mode on the login form (%s)',
    async (mode) => {
      const { view, runtime } = await renderUnifiedRuntime('linuxdo', emptyJsonFetcher, {
        proxyEnabled: mode === 'proxy',
        readCurrentNetworkProxyStatus: () => ({
          mode,
          applyKind: mode === 'system' ? 'disabled' : 'applied',
          blockMessage: ''
        })
      });
      await openFixtureLogin(runtime, 'linuxdo');
      const browser = await view.findByTestId('login-method-browser-otp');
      expect(Boolean(view.queryByText(/已启用代理/))).toBe(mode === 'proxy');
      expect(Boolean(browser.props.accessibilityState.disabled)).toBe(mode !== 'system');
      if (mode === 'doh') expect(view.getByText(/系统浏览器无法沿用应用内加密 DNS/)).toBeTruthy();
    }
  );

  it.each(['initial', 'during-key-generation'] as const)(
    'requires a healthy system route before external browser handoff (%s)',
    async (when) => {
      const blocked = failedProxyStatus('代理读取失败');
      let live: CurrentNetworkProxyStatus = when === 'initial' ? blocked : SYSTEM_PROXY_IDLE;
      const key = Promise.withResolvers<string>();
      mockGenerateKeyPair.mockImplementation(() => key.promise);
      const open = jest.fn(async () => ({ type: 'opened' }));
      const ui = await renderUnifiedRuntime('linuxdo', emptyJsonFetcher, {
        readCurrentNetworkProxyStatus: () => live,
        openBrowserUrl: open
      });
      try {
        await openFixtureLogin(ui.runtime, 'linuxdo');
        const button = await ui.view.findByTestId('login-method-browser-otp');
        await fireEvent.press(button);
        if (when === 'initial') expect(button.props.accessibilityState.disabled).toBe(true);
        else await waitFor(() => expect(mockGenerateKeyPair).toHaveBeenCalledTimes(1));
        live = blocked;
        await act(async () => key.resolve(VALID_PEM));
        expect(open).not.toHaveBeenCalled();
      } finally {
        key.resolve(VALID_PEM);
      }
    }
  );

  it('keeps the browser attempt while reopening is blocked and explains the network failure', async () => {
    let live: CurrentNetworkProxyStatus = SYSTEM_PROXY_IDLE;
    const open = jest.fn(async () => ({ type: 'opened' }));
    const ui = await renderUnifiedRuntime('linuxdo', emptyJsonFetcher, {
      openBrowserUrl: open,
      readCurrentNetworkProxyStatus: () => live
    });
    await openFixtureLogin(ui.runtime, 'linuxdo');
    await fireEvent.press(await ui.view.findByTestId('login-method-browser-otp'));
    await waitFor(() => expect(open).toHaveBeenCalledTimes(1));
    live = failedProxyStatus('代理读取失败');
    await ui.rerender({ webViewBlockMessage: live.blockMessage });
    expect(ui.view.getByText('代理读取失败')).toBeTruthy();
    await fireEvent.press(ui.view.getByTestId('browser-otp-reopen'));
    expectCalledOnce({ mockGenerateKeyPair, open });
  });

  async function renderLoginChallenge(site: LoginSite) {
    const ui = await renderUnifiedRuntime(site);
    const finish = await submitFixtureLogin(site, ui);
    await finish({ outcome: 'redirect-site-login', reason: 'cf-challenge', writeSent: false });
    return { view: ui.view, page: ui.view.getByTestId('account-verification-webview') };
  }

  it('keeps verification blocked after an HTTP failure until a fresh document loads', async () => {
    const { view, page } = await renderLoginChallenge('linuxdo');
    const proceed = () => view.getByTestId('account-verification-continue');
    const old = page.props;
    const url = old.source.uri;
    const response = { nativeEvent: { url, statusCode: 502 } };
    await act(() => {
      old.onHttpError?.(response);
      old.onLoadEnd(response);
    });
    expect(proceed()).toBeDisabled();
    expect(view.getByText(/验证页面.*刷新/)).toBeTruthy();

    await fireEvent.press(view.getByLabelText('刷新页面'));
    await act(() => old.onLoadEnd(response));
    expect(proceed()).toBeDisabled();
    const fresh = view.getByTestId('account-verification-webview').props;
    await act(() => fresh.onLoadEnd({ nativeEvent: { url } }));
    await act(() => old.onHttpError?.(response));
    expect(proceed()).toBeEnabled();
    expect(view.queryByText(/验证页面.*刷新/)).toBeNull();
  });

  it.each([
    ['https://linux.do/', 403, false],
    ['https://linux.do/', 503, true],
    ['https://linux.do/assets/application.js', 502, false]
  ] as const)('keeps a challenge usable after HTTP %s %i', async (url, statusCode, hasCfMitigatedChallenge) => {
    const { view, page } = await renderLoginChallenge('linuxdo');
    await act(() => {
      page.props.onHttpError?.({ nativeEvent: { url, statusCode, hasCfMitigatedChallenge } });
      page.props.onLoadEnd({ nativeEvent: { url: page.props.source.uri } });
    });
    expect(view.getByTestId('account-verification-continue')).toBeEnabled();
    expect(view.queryByText(/验证页面.*刷新/)).toBeNull();
  });

  it.each([
    ['linuxdo', ['https://linux.do/challenge', 'https://linux.do/latest', 'https://cdk.linux.do/login']],
    ['yaohuo', ['https://www.yaohuo.me/wapindex.aspx?sid=-2', 'https://yaohuo.me/']],
    ['nodeseek', ['https://www.nodeseek.com/', 'https://nodeseek.com/']]
  ] as const)('allows only %s verification destinations and trusted subframes', async (site, urls) => {
    const { view, page } = await renderLoginChallenge(site);
    expect(page.props.androidUseAppRequestHandler).toBe(site === 'linuxdo');
    const allow = page.props.onShouldStartLoadWithRequest;
    for (const url of urls) expect(allow({ url })).toBe(true);
    for (const url of [
      'about:blank',
      'about:srcdoc',
      'https://linux.do/login',
      'https://evil.example/',
      'https://linux.do.evil.example/',
      'https://alice@linux.do/'
    ])
      expect(allow({ url })).toBe(false);
    for (const url of ['about:blank', 'about:srcdoc', 'https://challenges.cloudflare.com']) {
      expect(page.props.androidNavigationAllowedSubframeOrigins).toContain(url);
      expect(allow({ url, isTopFrame: false })).toBe(true);
    }
    await fireEvent(page, 'renderProcessGone', { nativeEvent: {} });
    expect(view.getByText(/验证页面.*刷新/)).toBeTruthy();
    await fireEvent.press(view.getByLabelText('刷新页面'));
    expect(view.getByTestId('account-verification-webview')).toBeTruthy();
  });

  it.each(['nodeseek', 'linuxdo'] as const)('uses the restored %s browser identity for verification', async (site) => {
    jest.mocked(readManagedCookieHeader).mockResolvedValue({
      status: 'ok',
      header: site === 'nodeseek' ? 'session=fixture' : '_t=fixture; _rt=fixture'
    });
    secureStoreGetSpy.mockImplementation(async (key) => (key === site + '-user-agent' ? 'Saved browser agent' : null));
    const ui = await renderUnifiedRuntime(site);
    const finish = await submitFixtureLogin(site, ui);
    expect(mockMountedWebViews.get('stage2-clean-submit-webview')?.props.userAgent).toBe('Saved browser agent');
    await finish({ outcome: 'redirect-site-login', reason: 'cf-challenge', writeSent: false });
    const page = ui.view.getByTestId('account-verification-webview');
    expect(page.props.userAgent).toBe('Saved browser agent');
    expect(page.props.injectedJavaScript).toBeUndefined();
  });

  it('clears a verification document error after the network becomes available', async () => {
    const page = (blockMessage = '') => (
      <AccountVerificationPage
        target="yaohuo"
        actionLabel="继续"
        subtitle="验证"
        blockMessage={blockMessage}
        onClose={jest.fn()}
        onContinue={jest.fn()}
      />
    );
    const view = await render(page());
    await fireEvent(view.getByTestId('account-verification-webview'), 'renderProcessGone');
    expect(view.getByTestId('account-verification-continue')).toBeDisabled();
    await view.rerender(page('网络不可用'));
    expect(view.queryByTestId('account-verification-webview')).toBeNull();
    await view.rerender(page());
    expect(view.getByTestId('account-verification-continue')).toBeEnabled();
  });

  it.each(['linuxdo', 'nodeseek'] as const)(
    'refreshes a saved %s agent for a new anonymous login only without clearance',
    async (site) => {
      await seedAnonymousAccount(site);
      const { store } = spyUserAgentRefresh(site);
      const ui = await renderUnifiedRuntime(site);
      jest.mocked(readManagedCookieHeader).mockResolvedValue({ status: 'ok', header: 'cf_clearance=fixture' });
      const current = () =>
        site === 'linuxdo' ? ui.runtime().read.getLinuxDoUserAgent() : ui.runtime().read.getNodeSeekUserAgent();
      await openFixtureLogin(ui.runtime, site);
      await ui.view.findByTestId('custom-login-account-input');
      expect(current()).toBe('Previous browser');
      await fireEvent.press(ui.view.getByTestId('unified-login-close'));
      await waitFor(() => expect(ui.runtime().read.accountSessionViewModels[site].isVerifying).toBe(false));
      jest.mocked(readManagedCookieHeader).mockResolvedValue({ status: 'ok', header: '' });
      await openFixtureLogin(ui.runtime, site);
      await ui.view.findByTestId('custom-login-account-input');
      expect(current()).toBe('Current browser');
      expect(store).toHaveBeenCalledWith(site + '-user-agent', 'Current browser');
    }
  );

  it.each(['cancel', 'continue', 'unavailable', 'session'] as const)(
    'refreshes the browser only for a current unsigned verification (%s)',
    async (scenario) => {
      const pending = Promise.withResolvers<string>();
      const { provider, store } = spyUserAgentRefresh('nodeseek');
      provider.mockImplementation(() => pending.promise);
      const ui = await renderUnifiedRuntime('nodeseek', unusedFetcher);
      try {
        jest
          .mocked(readManagedCookieHeader)
          .mockResolvedValue({ status: 'ok', header: scenario === 'session' ? 'connect.sid=fixture' : '' });
        await sendCenterCommand(ui.runtime, { type: 'verify-site', site: 'nodeseek' });
        await waitFor(() => expect(provider).toHaveBeenCalled());
        if (scenario === 'cancel')
          await act(async () => {
            ui.runtime().hosts.closePanels();
          });
        await act(async () => {
          if (scenario === 'unavailable') pending.reject(new Error('provider unavailable'));
          else pending.resolve('Current browser');
        });
        const expected = scenario === 'continue' ? 'Current browser' : 'Previous browser';
        expect(ui.runtime().read.getNodeSeekUserAgent()).toBe(expected);
        if (scenario === 'cancel') expect(ui.view.queryByTestId('account-verification-webview')).toBeNull();
        else expect(ui.view.getByTestId('account-verification-webview').props.userAgent).toBe(expected);
        if (scenario !== 'continue') expect(store).not.toHaveBeenCalledWith('nodeseek-user-agent', 'Current browser');
      } finally {
        pending.resolve('Current browser');
      }
    }
  );

  it.each([
    [200, false],
    [401, false],
    [403, false],
    [401, true]
  ] as const)('preserves the Yaohuo account on a challenge page (HTTP %i, header %s)', async (status, header) => {
    trackSpy(jest.spyOn(webViewAgent, 'getDefaultAndroidWebViewUserAgent')).mockResolvedValue('Current browser');
    await seedSiteAccount('yaohuo');
    const fetcher = jest.fn<Fetcher>(
      async () =>
        new Response('<title>Just a moment...</title><form id="challenge-form" action="/cdn-cgi/challenge"></form>', {
          status,
          headers: { 'content-type': 'text/html', ...(header ? { 'cf-mitigated': 'challenge' } : {}) }
        })
    );
    const { runtime } = await renderUnifiedRuntime('yaohuo', fetcher);
    expect(runtime().read.accountSessionViewModels.yaohuo.hasConfirmedAccount).toBe(true);
    await act(async () => {
      await expect(runtime().read.readGateway.getFeed({ source: 'yaohuo', limit: 1 })).rejects.toMatchObject({
        kind: 'verification-required',
        reason: 'cloudflare'
      });
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(runtime().read.accountSessionViewModels.yaohuo.status).toBe('logged-in');
    expect((await loadSnapshot('yaohuo'))?.identityTrust).toBe('confirmed');
  });

  it.each([
    [200, 'login', '?siteid=1000'],
    [200, 'login', ''],
    [401, 'login', '?siteid=1000'],
    [401, 'login', ''],
    [401, 'challenge', '?siteid=1000'],
    [401, 'challenge', ''],
    [401, 'header', '?siteid=1000'],
    [401, 'header', ''],
    [401, 'untrusted', '?siteid=42'],
    [401, 'untrusted', '?siteid=1000&SiteID=1000'],
    [401, 'untrusted', '?back=%2Fbbs%2F']
  ] as const)(
    'classifies a Yaohuo login form with embedded Turnstile (HTTP %i, %s, waplogin.aspx%s)',
    async (status, page, query) => {
      trackSpy(jest.spyOn(webViewAgent, 'getDefaultAndroidWebViewUserAgent')).mockResolvedValue('Current browser');
      await seedSiteAccount('yaohuo');
      const fetcher = jest.fn<Fetcher>(async () =>
        withResponseUrl(
          htmlResponse(
            yaohuoLoginWithTurnstile +
              (page === 'challenge' ? '<form id="challenge-form" action="/cdn-cgi/challenge"></form>' : ''),
            {
              status,
              headers: page === 'header' ? { 'cf-mitigated': 'challenge' } : {}
            }
          ),
          'https://www.yaohuo.me/waplogin.aspx' + query
        )
      );
      const { runtime } = await renderUnifiedRuntime('yaohuo', fetcher);
      expect(runtime().read.accountSessionViewModels.yaohuo.hasConfirmedAccount).toBe(true);
      await act(async () => {
        const feed = runtime().read.readGateway.getFeed({ source: 'yaohuo', limit: 1 });
        if (page === 'login' && status === 200)
          await expect(feed).rejects.toMatchObject({ kind: 'login-expired', reason: 'expired' });
        // A plain 401 retires the identity and cancels the read bound to its former session.
        else if (page === 'login') await expect(feed).rejects.toThrow(REQUEST_CANCELED_MESSAGE);
        else await expect(feed).rejects.toMatchObject({ kind: 'verification-required', reason: 'cloudflare' });
      });
      expect(fetcher).toHaveBeenCalledTimes(1);
      const expiresSession = page === 'login' && status === 401;
      expect(runtime().read.accountSessionViewModels.yaohuo.status).toBe(expiresSession ? 'expired' : 'logged-in');
      expect((await loadSnapshot('yaohuo'))?.identityTrust).toBe(expiresSession ? 'none' : 'confirmed');
    }
  );

  it.each(['account', 'website'] as const)(
    'coalesces repeated %s verification taps during preparation without stealing the original action',
    async (purpose) => {
      const fetcher = jest.fn<Fetcher>(async () => new Response('请先登录网站 <a href="/waplogin.aspx">登录</a>'));
      const { runtime, view, notify } = await renderUnifiedRuntime('yaohuo', fetcher, {
        visibleContentSources: ['yaohuo', 'nodeseek']
      });
      const open = (action: 'account' | 'website', site: 'yaohuo' | 'nodeseek' = 'yaohuo') =>
        runtime().center.handleAccountCenterCommand({
          type: 'verify-site',
          site,
          ...(action === 'website' ? { websiteOnly: { isCurrent: () => true } } : {})
        });
      notify.mockClear();
      await actAndWait(() => Promise.all([open(purpose), open(purpose)]));
      const done = await view.findByTestId('account-verification-continue');
      expect(view.getAllByTestId('account-verification-webview')).toHaveLength(1);
      expect(notify).not.toHaveBeenCalled();
      await act(async () => open(purpose));
      expect(notify).not.toHaveBeenCalled();
      await act(async () => {
        await open(purpose === 'account' ? 'website' : 'account');
        await open(purpose, 'nodeseek');
      });
      expect(notify).toHaveBeenCalledTimes(2);
      await fireEvent.press(done);
      expect(fetcher).toHaveBeenCalledTimes(purpose === 'account' ? 1 : 0);
      expect(view.queryByTestId('account-verification-webview')).toBeNull();
    }
  );

  it('initializes an absent NodeSeek agent only from the current verification page', async () => {
    const ui = await renderUnifiedRuntime('nodeseek');
    await sendCenterCommand(ui.runtime, { type: 'verify-site', site: 'nodeseek' });
    const page = ui.view.getByTestId('account-verification-webview');
    expect(page.props.injectedJavaScript).toContain('navigator.userAgent');
    const message = (url: string) =>
      fireEvent(page, 'message', webViewMessage({ type: 'verification-agent', value: 'Current agent' }, url));
    await message('https://example.com/');
    expect(ui.runtime().read.getNodeSeekUserAgent()).toBe('');
    await message('https://www.nodeseek.com/');
    expect(ui.runtime().read.getNodeSeekUserAgent()).toBe('Current agent');
  });

  it('retires a standalone verification when only the live network becomes blocked', async () => {
    let live: CurrentNetworkProxyStatus = SYSTEM_PROXY_IDLE;
    const ui = await renderUnifiedRuntime('nodeseek', async () => new Response(''), {
      readCurrentNetworkProxyStatus: () => live
    });
    const open = () => sendCenterCommand(ui.runtime, { type: 'verify-site', site: 'nodeseek' });
    await open();
    expect(ui.view.getByTestId('account-verification-webview')).toBeTruthy();
    live = failedProxyStatus('网络不可用');
    await ui.rerender({});
    expect(ui.runtime().hosts.surfaces.nodeseek).toBe(false);
    live = SYSTEM_PROXY_IDLE;
    await ui.rerender({});
    expect(ui.view.queryByTestId('account-verification-webview')).toBeNull();
    await open();
    expect(ui.view.getByTestId('account-verification-webview')).toBeTruthy();
  });

  it('retires a login blocked before stage2-ready even when the proxy recovers', async () => {
    let live: CurrentNetworkProxyStatus = SYSTEM_PROXY_IDLE;
    const ui = await renderUnifiedRuntime('linuxdo', emptyJsonFetcher, {
      readCurrentNetworkProxyStatus: () => live
    });
    await submitFixtureLogin('linuxdo', ui);
    expect(mockStage2MountCount).toBe(1);
    live = failedProxyStatus('网络切换中');
    await ui.rerender({ webViewBlockMessage: live.blockMessage });
    live = SYSTEM_PROXY_IDLE;
    await ui.rerender({ webViewBlockMessage: '' });
    expect(mockStage2MountCount).toBe(1);
    expect(mockStage2InjectedScripts).toHaveLength(0);
    expect(ui.view.getByTestId('custom-login-account-input').props.value).toBe('alice');
    expect(ui.view.getByText(/登录请求尚未发送/)).toBeTruthy();
  });

  it.each(['nodeseek', 'yaohuo'] as const)(
    'closes %s after a post-submit challenge without offering another submit',
    async (site) => {
      await seedAnonymousAccount(site);
      const fetcher = jest.fn<Fetcher>(async () => siteAccountResponse(site));
      const ui = await renderUnifiedRuntime(site, fetcher);
      const finish = await submitFixtureLogin(site, ui);
      fetcher.mockClear();
      await finish({ outcome: 'redirect-site-login', reason: 'cf-challenge', writeSent: true, status: 403 });
      await fireEvent.press(ui.view.getByTestId('account-verification-close'));
      expect(ui.view.queryByTestId('custom-login-account-input')).toBeNull();
      await waitFor(() => expect(ui.runtime().read.accountSessionViewModels[site].hasConfirmedAccount).toBe(true));
      expect(fetcher.mock.calls.filter(([url]) => !String(url).includes('userinfo.aspx'))).toHaveLength(1);
      expect(mockStage2MountCount).toBe(1);
    }
  );

  it.each(['nodeseek', 'linuxdo', 'yaohuo'] as const)(
    'does not resubmit %s login across a proxy interruption',
    async (site) => {
      let live: CurrentNetworkProxyStatus = SYSTEM_PROXY_IDLE;
      const ui = await renderUnifiedRuntime(site, emptyJsonFetcher, {
        readCurrentNetworkProxyStatus: () => live
      });
      await submitFixtureLogin(site, ui);
      const attemptId = extractStage2AttemptId();
      await sendSubmitReady(site, attemptId);
      expect(mockStage2InjectedScripts).toHaveLength(1);
      live = failedProxyStatus('网络切换中');
      await ui.rerender({ webViewBlockMessage: live.blockMessage });
      expect(mockMountedWebViews.has('stage2-clean-submit-webview')).toBe(false);
      live = SYSTEM_PROXY_IDLE;
      await ui.rerender({ webViewBlockMessage: '' });
      if (mockMountedWebViews.has('stage2-clean-submit-webview')) await sendSubmitReady(site, attemptId);
      expect(mockStage2InjectedScripts).toHaveLength(1);
    }
  );

  it('does not report a superseded manual refresh as successful', async () => {
    await seedLinuxDo();
    const reply = Promise.withResolvers<Response>();
    const read = jest.fn(() => reply.promise);
    const ui = await renderUnifiedRuntime('linuxdo', async (url) =>
      String(url).endsWith('/session/current.json') ? read() : Response.json({})
    );
    try {
      const { pending: refresh } = await actStart(() =>
        ui.runtime().center.handleAccountCenterCommand({ type: 'refresh' })
      );
      await waitFor(() => expect(read).toHaveBeenCalled());
      await openFixtureLogin(ui.runtime, 'linuxdo');
      await actResolveAndWait(reply, () => refresh, linuxDoUserJson({ id: 9, username: 'newidentity' }));
      expect(ui.runtime().read.accountSessionViewModels.linuxdo.currentUser?.username).not.toBe('newidentity');
      expect(ui.notify).not.toHaveBeenCalledWith('账号状态已刷新');
    } finally {
      reply.resolve(Response.json({}));
    }
  });

  it.each(['security-key-only', 'unreported'] as const)(
    'honors linux.do second-factor method availability (%s)',
    async (availability) => {
      const ui = await renderUnifiedRuntime('linuxdo');
      const finish = await submitFixtureLogin('linuxdo', ui);
      await finish({
        outcome: 'require-2fa',
        reason: 'invalid_second_factor',
        ...(availability === 'security-key-only' ? { totpEnabled: false, backupEnabled: false } : {}),
        securityKeyEnabled: true
      });
      expect(ui.view.getByTestId('two-factor-site-login')).toBeTruthy();
      if (availability === 'unreported') {
        expect(ui.view.getByTestId('two-factor-method-1')).toBeTruthy();
        expect(ui.view.getByTestId('two-factor-method-2')).toBeTruthy();
        return;
      }
      expect(ui.view.queryByTestId('two-factor-code-input')).toBeNull();
      expect(ui.view.queryByTestId('two-factor-submit-button')).toBeNull();
      await fireEvent.press(ui.view.getByTestId('two-factor-site-login'));
      expect(await ui.view.findByTestId('login-webview')).toBeTruthy();
    }
  );

  it('shows the remaining authenticator time slot on NodeSeek two-factor login', async () => {
    const ui = await renderUnifiedRuntime('nodeseek');
    trackSpy(jest.spyOn(Date, 'now')).mockReturnValue(1_800_000_029_000);
    const finish = await submitFixtureLogin('nodeseek', ui);
    await finish({ outcome: 'require-2fa', otpSession: 'fixture-session' });
    expect(ui.view.getByTestId('nodeseek-2fa-countdown').props.children).toBe('验证码将在 1 秒后刷新');
  });

  it('requires a fresh LinuxDo initialization page after leaving a signed-in site document', async () => {
    const site = 'linuxdo';
    await seedLinuxDo();
    const checkIdentity = jest.fn(async () => linuxDoUserJson({ id: '9', username: 'bob' }));
    const ui = await renderUnifiedRuntime(site, async (url) =>
      String(url).endsWith('/session/current.json') ? checkIdentity() : Response.json({})
    );
    await openLoginMethod(ui, site);
    await reportLinuxDoLoginPage(ui.view, '/latest', 'logged-in', true);
    await fireEvent.press(ui.view.getByTestId('unified-login-back'));
    const submit = await submitFixtureCredentials(site, ui.view, 'bob');
    const readCookies = jest.mocked(readManagedCookieHeader).mockClear();
    jest.mocked(waitForLinuxDoLoginInitialization).mockImplementationOnce(waitForActualLinuxDoInitialization);

    await submit({ outcome: 'discourse-session', userId: '9', username: 'bob' });
    expectNoCalls({ readCookies, checkIdentity });
    await reportLinuxDoLoginPage(ui.view, '/latest', 'logged-in', true, 'linuxdo-session-init-webview');
    await waitFor(() => expect(ui.runtime().read.accountSessionViewModels.linuxdo.currentUser?.username).toBe('bob'));
  });

  it.each(ALL_LOGIN_SITES)(
    'checks only %s when all three sites are enabled, including a read-only retry',
    async (site) => {
      for (const source of ALL_LOGIN_SITES) {
        await (source === site
          ? seedAnonymousAccount(source)
          : seedSiteAccount(source, '23', 'other-user', LOGIN_FORM_ADAPTERS[source].loginUrl));
      }
      const fetcher = jest.fn<Fetcher>(async () => new Response('unexpected format'));
      const ui = await renderUnifiedRuntime(site, fetcher, { visibleContentSources: ALL_LOGIN_SITES });
      fetcher.mockClear();
      const submit = await submitFixtureLogin(site, ui);
      await submit(
        site === 'linuxdo'
          ? { outcome: 'discourse-session', userId: '7', username: 'alice' }
          : { outcome: 'credential-submit' }
      );
      expect(await ui.view.findByTestId('login-confirmation-pending')).toBeTruthy();
      const posted = mockStage2MountCount;
      fetcher.mockImplementation(async () => siteAccountResponse(site));
      await fireEvent.press(ui.view.getByRole('button', { name: '重新核对当前账号' }));
      await waitFor(() => expect(ui.runtime().read.accountSessionViewModels[site].isLoggedIn).toBe(true));
      const origins = fetcher.mock.calls.map(([url]) => new URL(String(url)).hostname);
      expect([...new Set(origins)]).toEqual([new URL(LOGIN_FORM_ADAPTERS[site].loginUrl).hostname]);
      for (const other of ALL_LOGIN_SITES.filter((source) => source !== site)) {
        expect(ui.runtime().read.accountSessionViewModels[other]).toMatchObject({
          isLoggedIn: true,
          identityTrust: 'confirmed',
          currentUser: { id: '23', username: 'other-user' }
        });
      }
      expect(ui.view.queryByTestId('unified-login-header')).toBeNull();
      expect(mockStage2MountCount).toBe(posted);
    }
  );

  it('retains the NodeSeek two-factor session on a wrong code and returns to credentials when the server declares it expired', async () => {
    const ui = await renderUnifiedRuntime('nodeseek', jest.fn<Fetcher>());
    const submit = await submitFixtureLogin('nodeseek', ui);
    await submit({ outcome: 'require-2fa', otpSession: 'local-session' });
    for (const message of ['验证码错误', '会话已过期']) {
      await fireEvent.changeText(ui.view.getByTestId('two-factor-code-input'), '123456');
      await fireEvent.press(ui.view.getByTestId('two-factor-submit-button'));
      await sendSubmitResult('nodeseek', extractStage2AttemptId(), { writeSent: true, outcome: 'rejected', message });
      if (message === '验证码错误') expect(ui.view.getByTestId('two-factor-code-input').props.value).toBe('');
    }
    expect(ui.view.getByTestId('custom-login-account-input')).toBeTruthy();
  });

  it('keeps the original linux.do form until the current initialization page explicitly reports a challenge', async () => {
    await seedAnonymousAccount('linuxdo');
    const initialization = Promise.withResolvers<boolean>();
    jest
      .mocked(waitForLinuxDoLoginInitialization)
      .mockImplementationOnce(() => initialization.promise)
      .mockImplementationOnce(waitForActualLinuxDoInitialization);
    const ui = await renderUnifiedRuntime(
      'linuxdo',
      jest.fn<Fetcher>(async () => linuxDoUserJson({ id: 7, username: 'alice' }))
    );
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
  });
});

describe('Account center logout', () => {
  it.each(ALL_LOGIN_SITES)(
    'opens the correct site on an explicit %s account check challenge without replaying a write',
    async (site) => {
      const fetcher = jest.fn(async () => cfChallengeResponse());
      const { view, runtime } = await renderUnifiedRuntime(site, fetcher);
      const { pending: task } = await actStart(() =>
        runtime().center.handleAccountCenterCommand({ type: 'check-site', site })
      );
      await reportHiddenAccountChallenge(site);
      await act(async () => task);
      const page = await view.findByTestId('account-verification-webview');
      expect(page.props.source.uri).toBe(new URL(LOGIN_FORM_ADAPTERS[site].loginUrl).origin + '/');
      expect(view.queryByTestId('login-webview')).toBeNull();
      const checks = fetcher.mock.calls.length;
      await fireEvent.press(view.getByTestId('account-verification-close'));
      expect(fetcher).toHaveBeenCalledTimes(checks);
      expect(mockMountedWebViews.has(logoutWebView)).toBe(false);
    }
  );

  it.each(['continue', 'leave-before-response', 'leave-before-continue'] as const)(
    'keeps the account check challenge on the originating composer route (%s)',
    async (action) => {
      let key = 'composer-1';
      const getRoute = () => ({ key, tab: false, reading: false });
      const response = Promise.withResolvers<Response>();
      const fetcher = jest
        .fn<Fetcher>()
        .mockReturnValueOnce(response.promise)
        .mockImplementation(async () => new Response(yaohuoAccountHtml()));
      const { view, runtime } = await renderUnifiedRuntime('yaohuo', fetcher, {
        isAccountCenterFocused: () => key === 'more',
        recoveryNavigation: { getRoute, getPublishedRoute: getRoute, hasRoute: () => true, subscribe: () => () => {} }
      });
      const { pending: check } = await actStart(() =>
        runtime().center.handleAccountCenterCommand({ type: 'check-site', site: 'yaohuo' })
      );
      if (action === 'leave-before-response') key = 'more';
      await actResolveAndWait(response, () => check, cfChallengeResponse());
      if (action !== 'leave-before-response') {
        const button = view.getByTestId('account-verification-continue');
        if (action === 'leave-before-continue') key = 'composer-2';
        await fireEvent.press(button);
      }
      expect(view.queryByTestId('account-verification-webview')).toBeNull();
      expect(fetcher).toHaveBeenCalledTimes(action === 'continue' ? 2 : 1);
      if (action === 'continue') expect(runtime().read.accountSessionViewModels.yaohuo.hasConfirmedAccount).toBe(true);
    }
  );

  it('offers verification on a challenged preflight and cancels without signing out or repeating the write', async () => {
    await seedLinuxDo();
    const { view, runtime } = await renderUnifiedRuntime('linuxdo', unusedFetcher);
    const finishLogout = await startLogout(runtime, 'linuxdo');
    await sendLogoutResult('linuxdo', {
      outcome: 'rejected',
      writeSent: false,
      reason: 'cf-challenge',
      status: 403,
      message: '需要网站验证'
    });
    await finishLogout();
    expect(mockMountedWebViews.has('account-verification-webview')).toBe(true);
    await fireEvent.press(view.getByTestId('account-verification-close'));
    expect(mockMountedWebViews.has(logoutWebView)).toBe(false);
    expect(runtime().read.accountSessionViewModels.linuxdo).toMatchObject({ hasConfirmedAccount: true });
    expect((await loadSnapshot('linuxdo'))?.logoutPending).toBeUndefined();
  });

  it.each(['cancel', 'same', 'anonymous'] as const)(
    'settles a challenged linux.do logout after dispatch through a read only (%s)',
    async (result) => {
      await seedLinuxDo();
      const fetcher = jest.fn<Fetcher>(async () => new Response('unconfirmed', { status: 503 }));
      const clear = jest.mocked(clearManagedLoginCookies).mockClear();
      const { view, runtime } = await renderUnifiedRuntime('linuxdo', fetcher);
      const finishLogout = await startLogout(runtime, 'linuxdo');
      const attemptId = extractStage2AttemptId(logoutWebView);
      const shell = mockMountedWebViews.get(logoutWebView);
      await sendSubmitReady('linuxdo', attemptId, logoutWebView);
      await sendLogoutResult(
        'linuxdo',
        { outcome: 'rejected', writeSent: true, reason: 'cf-challenge', status: 403, message: '需要网站验证' },
        attemptId
      );
      await finishLogout();
      expect(runtime().read.accountSessionViewModels.linuxdo).toMatchObject({
        logoutPending: true,
        hasConfirmedAccount: false
      });
      fetcher
        .mockClear()
        .mockImplementation(async () =>
          linuxDoUserJson(result === 'anonymous' ? null : { id: 'alice', username: 'alice' })
        );
      await fireEvent.press(
        view.getByTestId(result === 'cancel' ? 'account-verification-close' : 'account-verification-continue')
      );
      expect(fetcher).toHaveBeenCalledTimes(result === 'cancel' ? 0 : 1);
      expect(shell?.injectJavaScript).toHaveBeenCalledTimes(1);
      expect(mockMountedWebViews.has(logoutWebView)).toBe(false);
      expect(clear).toHaveBeenCalledTimes(result === 'anonymous' ? 1 : 0);
      expect(runtime().read.accountSessionViewModels.linuxdo).toMatchObject({
        isLoggedIn: result !== 'anonymous',
        hasConfirmedAccount: result === 'same',
        isVerifying: false
      });
      expect((await loadSnapshot('linuxdo'))?.logoutPending).toBe(result === 'cancel' ? true : undefined);
    }
  );

  it.each(['preparing', 'submitting'] as const)('isolates the logging-out site while logout is %s', async (phase) => {
    await seedLinuxDo();
    const proxyReady = Promise.withResolvers<void>();
    const { view, runtime, notify } = await renderUnifiedRuntime('linuxdo', unusedFetcher, {
      visibleContentSources: ALL_LOGIN_SITES,
      ...(phase === 'preparing' ? { beforeRequest: () => proxyReady.promise } : {})
    });
    try {
      await act(async () => void runtime().center.handleAccountCenterCommand({ type: 'logout-site', site: 'linuxdo' }));
      if (phase === 'submitting') {
        await waitFor(() => expect(mockMountedWebViews.has(logoutWebView)).toBe(true));
      }
      await openFixtureLogin(runtime, 'linuxdo');
      expect(notify).toHaveBeenCalledWith(expect.stringContaining('正在退出 linux.do'));
      const openSurfaces = [
        () => runtime().center.linuxDoCredit.open(),
        () => runtime().hosts.showLinuxDoVerification('验证请求')
      ];
      for (const open of openSurfaces) {
        await act(async () => void open());
        expect(runtime().hosts.surfaces).toMatchObject({
          linuxdo: false,
          linuxdoCredit: false,
          nodeseek: false,
          yaohuo: false
        });
        expect(view.queryByTestId('custom-login-form-view')).toBeNull();
        expect(view.queryByTestId('unified-login-preparing')).toBeNull();
      }
      await act(async () => runtime().hosts.requestNodeSeekVerification());
      expect(runtime().hosts.surfaces.nodeseek).toBe(true);
      await openFixtureLogin(runtime, 'yaohuo');
      expect(await view.findByTestId('custom-login-form-view')).toBeTruthy();
      expect(runtime().hosts.surfaces.linuxdo).toBe(false);
    } finally {
      await act(() => proxyReady.resolve());
    }
  });

  it('does not inject the logout script after the live proxy became blocked', async () => {
    secureStoreGetSpy.mockImplementation(async (key) => (key === 'linuxdo-user-agent' ? 'Saved browser agent' : null));
    await seedLinuxDo();
    let liveProxy: CurrentNetworkProxyStatus = SYSTEM_PROXY_APPLIED;
    const { runtime } = await renderUnifiedRuntime('linuxdo', unusedFetcher, {
      readCurrentNetworkProxyStatus: () => liveProxy
    });
    const finishLogout = await startLogout(runtime, 'linuxdo');
    const logout = mockMountedWebViews.get(logoutWebView);
    expect(logout?.props.userAgent).toBe('Saved browser agent');
    const attemptId = extractStage2AttemptId(logoutWebView);
    liveProxy = { mode: 'system', applyKind: 'loading', blockMessage: '代理正在切换' };
    await sendSubmitReady('linuxdo', attemptId, logoutWebView);
    expect(logout?.injectJavaScript).not.toHaveBeenCalled();
    await finishLogout();
    expect(runtime().read.accountSessionViewModels.linuxdo.logoutPending).toBeUndefined();
  });

  it.each(ALL_LOGIN_SITES)('rolls back a %s logout interrupted by a proxy change before dispatch', async (site) => {
    await seedSiteAccount(site);
    const fetcher = jest.fn<Fetcher>(unusedFetcher);
    const { runtime, rerender } = await renderUnifiedRuntime(site, fetcher);
    const finishLogout = await startLogout(runtime, site);
    const shell = mockMountedWebViews.get(logoutWebView);
    expect(shell).toBeDefined();
    await rerender({ webViewBlockMessage: '代理正在切换' });
    await finishLogout();
    await rerender({ webViewBlockMessage: '' });
    expect(shell?.injectJavaScript).not.toHaveBeenCalled();
    expect(mockMountedWebViews.has(logoutWebView)).toBe(false);
    expect(runtime().read.accountSessionViewModels[site].hasConfirmedAccount).toBe(true);
    expect((await loadSnapshot(site))?.logoutPending).toBeUndefined();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('refuses to mount the logout WebView if the proxy blocks during preparation', async () => {
    await seedLinuxDo();
    let liveProxy: CurrentNetworkProxyStatus = SYSTEM_PROXY_APPLIED;
    const readiness = Promise.withResolvers<void>();
    const { runtime } = await renderUnifiedRuntime('linuxdo', unusedFetcher, {
      beforeRequest: () => readiness.promise,
      readCurrentNetworkProxyStatus: () => liveProxy
    });
    try {
      const finishLogout = await startLogout(runtime, 'linuxdo');
      liveProxy = { mode: 'system', applyKind: 'loading', blockMessage: '代理正在切换' };
      await act(() => readiness.resolve());
      expect(mockMountedWebViews.has(logoutWebView)).toBe(false);
      await finishLogout();
      expect((await loadSnapshot('linuxdo'))?.logoutPending).toBeUndefined();
    } finally {
      await act(() => readiness.resolve());
    }
  });

  it('retires the in-flight hidden LinuxDo read before the logout document can mount', async () => {
    await seedLinuxDo();
    const fetcher = jest.fn<Fetcher>(async () => cfChallengeResponse('challenge'));
    const { runtime } = await renderUnifiedRuntime('linuxdo', fetcher);
    const readSettled = jest.fn();
    await act(
      async () =>
        void runtime()
          .read.readGateway.getLinuxDoTopicCreationContext({ source: 'linuxdo' })
          .then(
            () => readSettled('read'),
            () => readSettled('interrupted')
          )
    );
    await waitFor(() => expect(mockMountedWebViews.has('unnamed-webview')).toBe(true));
    await act(async () => void runtime().center.handleAccountCenterCommand({ type: 'logout-site', site: 'linuxdo' }));
    await waitFor(() => expect(mockMountedWebViews.has(logoutWebView)).toBe(true));
    expect(mockMountedWebViews.has('unnamed-webview')).toBe(false);
    expect(readSettled).toHaveBeenCalledWith('interrupted');
  });

  it('keeps logout pending in memory if removing the durable marker fails', async () => {
    await seedLinuxDo();
    const { runtime } = await renderUnifiedRuntime('linuxdo', unusedFetcher);
    let failClear = false;
    const restoreStorage = interceptStorageWrite(async (key, value, write) => {
      if (failClear && key === 'account-session.v1.linuxdo' && !JSON.parse(value).logoutPending) {
        throw new Error('disk full');
      }
      await write(key, value);
    });
    try {
      const finishLogout = await startLogout(runtime, 'linuxdo');
      const attemptId = extractStage2AttemptId(logoutWebView);
      failClear = true;
      await sendLogoutResult('linuxdo', { outcome: 'uncertain', writeSent: false, reason: 'stale' }, attemptId);
      await finishLogout();
      expect(runtime().read.accountSessionViewModels.linuxdo).toMatchObject({
        logoutPending: true,
        hasConfirmedAccount: false
      });
      expect((await loadSnapshot('linuxdo'))?.logoutPending).toBe(true);
    } finally {
      restoreStorage();
    }
  });

  it.each(['ready', 'missing _rt'] as const)(
    'requires current initialization proof when confirming the same account after an unconfirmed logout (%s)',
    async (cookieState) => {
      await saveAccountSessionSnapshot({ ...seedLinuxDoAccount(), logoutPending: true });
      const fetcher = jest.fn<Fetcher>(async () => new Response('', { status: 503 }));
      const ui = await renderUnifiedRuntime('linuxdo', fetcher);
      const { view, runtime } = ui;
      expect(runtime().read.accountSessionViewModels.linuxdo.logoutPending).toBe(true);
      await openLoginMethod(ui, 'linuxdo');
      fetcher.mockImplementation(async () => linuxDoUserJson({ id: 'alice', username: 'alice' }));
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
        expect(canReadPrivate(runtime, 'linuxdo', 'linuxdo:alice')).toBe(false);
        expect((await loadSnapshot('linuxdo'))?.handoffPending).toBe(true);
        await act(async () => initialization.resolve(true));
      }
      await waitFor(() => expect(runtime().read.accountSessionViewModels.linuxdo.hasConfirmedAccount).toBe(true));
      expect((await loadSnapshot('linuxdo'))?.logoutPending).toBeUndefined();
    }
  );

  it('releases the native Cookie barrier when clearing a pending linux.do logout fails', async () => {
    await seedLinuxDo();
    const fetcher = jest.fn<Fetcher>(async () => new Response('unrecognized response'));
    const { runtime } = await renderUnifiedRuntime('linuxdo', fetcher);
    const barrier = jest.mocked(setLinuxDoCookieResponseBarrier);
    const clear = jest.mocked(clearManagedLoginCookies).mockClear();
    const finishLogout = await startLogout(runtime, 'linuxdo');
    await waitFor(() => expect(mockMountedWebViews.has(logoutWebView)).toBe(true));
    await sendLogoutResult('linuxdo', { writeSent: true, outcome: 'uncertain', reason: 'timeout' });
    await finishLogout();
    expect(runtime().read.accountSessionViewModels.linuxdo.logoutPending).toBe(true);
    expect(barrier.mock.lastCall?.slice(0, 2)).toEqual([false, 'surface-close']);

    barrier.mockClear();
    clear.mockRejectedValueOnce(new Error('native clear failed'));
    fetcher.mockImplementation(async () => linuxDoUserJson(null));
    await actAndWait(() => runtime().read.reconcileAccountStatus('linuxdo'));
    expect(clear).toHaveBeenCalledTimes(1);
    expect(barrier.mock.lastCall?.slice(0, 2)).toEqual([false, 'surface-close']);
    expect((await loadSnapshot('linuxdo'))?.logoutPending).toBe(true);
  });

  it.each([
    ['nodeseek', 'preparing'],
    ['nodeseek', 'before-dispatch'],
    ['nodeseek', 'submitting'],
    ['linuxdo', 'submitting']
  ] as const)('settles a %s logout while %s when the site is disabled', async (site, phase) => {
    await saveAccountSessionSnapshot(site === 'linuxdo' ? seedLinuxDoAccount() : seedNodeSeekAccount());
    const { view, runtime, rerender } = await renderUnifiedRuntime(site, unusedFetcher, {
      visibleContentSources: [site, 'yaohuo']
    });
    const pending = Promise.withResolvers<void>();
    const disabledBarrier = Promise.withResolvers<void>();
    const saveStarted = jest.fn();
    const restoreStorage =
      phase === 'preparing'
        ? interceptStorageWrite(async (key, value, write) => {
            if (key === 'account-session.v1.nodeseek' && JSON.parse(value).logoutPending) {
              saveStarted();
              await pending.promise;
            }
            await write(key, value);
          })
        : undefined;
    try {
      const finishLogout = await startLogout(runtime, site);
      if (phase === 'preparing') await waitFor(() => expect(saveStarted).toHaveBeenCalledTimes(1));
      else await waitFor(() => expect(mockMountedWebViews.has(logoutWebView)).toBe(true));
      if (phase === 'submitting') {
        await sendSubmitReady(site, extractStage2AttemptId(logoutWebView), logoutWebView);
        expect(mockMountedWebViews.get(logoutWebView)?.injectJavaScript).toHaveBeenCalledTimes(1);
      }
      if (site === 'linuxdo') {
        jest.mocked(setLinuxDoCookieResponseBarrier).mockImplementation(async () => disabledBarrier.promise);
      }
      await rerender({ visibleContentSources: ['yaohuo'] });
      await act(async () => pending.resolve());
      await waitFor(() => expect(mockMountedWebViews.has(logoutWebView)).toBe(false));
      await finishLogout();
      expect((await loadSnapshot(site))?.logoutPending).toBe(phase === 'submitting' ? true : undefined);
      await openFixtureLogin(runtime, 'yaohuo');
      expect(await view.findByTestId('custom-login-account-input')).toBeTruthy();
    } finally {
      await act(async () => {
        pending.resolve();
        disabledBarrier.resolve();
      });
      restoreStorage?.();
    }
  });

  it.each(ALL_LOGIN_SITES)(
    'retains all confirmed sessions after closing an untouched %s form offline',
    async (site) => {
      for (const source of ALL_LOGIN_SITES) await seedSiteAccount(source);
      const fetcher = jest.fn<Fetcher>(async () => {
        throw new Error('offline');
      });
      const { view, runtime } = await renderUnifiedRuntime(site, fetcher, { visibleContentSources: ALL_LOGIN_SITES });
      await openFixtureLogin(runtime, site);
      await view.findByTestId('custom-login-form-view');
      fetcher.mockClear();
      await fireEvent.press(view.getByTestId('unified-login-close'));
      await waitFor(async () => {
        const stored = await loadSnapshot(site);
        expect(stored).toMatchObject({ identityTrust: 'confirmed' });
        expect(stored?.handoffPending).toBeUndefined();
        for (const source of ALL_LOGIN_SITES) {
          expect(runtime().read.accountSessionViewModels[source].hasConfirmedAccount).toBe(true);
          expect(runtime().read.readGateway.getReadPlan(source, 'account-data')).toMatchObject({
            state: 'ready',
            lane: 'authenticated'
          });
          expect(canReadPrivate(runtime, source, source + ':23')).toBe(true);
        }
      });
      expect(fetcher).not.toHaveBeenCalled();
    }
  );

  it.each([true, false])(
    'finishes without a remote identity read for a definitive result (write sent %s)',
    async (sent) => {
      const { store } = spyUserAgentRefresh('linuxdo');
      jest.mocked(readManagedCookieHeader).mockResolvedValue({ status: 'ok', header: '' });
      await seedLinuxDo();
      const fetcher = jest.fn<Fetcher>(async () => {
        throw new Error('unexpected identity request');
      });
      const clear = jest.mocked(clearManagedLoginCookies).mockClear();
      const { runtime } = await renderUnifiedRuntime('linuxdo', fetcher);
      const finishLogout = await startLogout(runtime, 'linuxdo');
      const attemptId = extractStage2AttemptId(logoutWebView);
      fetcher.mockClear();
      await sendLogoutResult(
        'linuxdo',
        {
          writeSent: sent,
          ...(sent
            ? { outcome: 'logout-submit', status: 200, receipt: 'discourse-logout' }
            : { outcome: 'rejected', message: '准备失败' })
        },
        attemptId
      );
      await finishLogout();
      expect(fetcher).not.toHaveBeenCalled();
      expect(clear).toHaveBeenCalledTimes(sent ? 1 : 0);
      expect(runtime().read.accountSessionViewModels.linuxdo.isLoggedIn).toBe(!sent);
      expect(runtime().read.accountSessionViewModels.linuxdo.logoutPending).toBeUndefined();
      expect(runtime().read.getLinuxDoUserAgent()).toBe(sent ? 'Current browser' : 'Previous browser');
      if (sent) expect(store).toHaveBeenCalledWith('linuxdo-user-agent', 'Current browser');
    }
  );

  it.each([false, true])(
    'settles a pending logout from a later anonymous read (after closing login: %s)',
    async (openLogin) => {
      await saveAccountSessionSnapshot(seedNodeSeekAccount());
      const fetcher = jest.fn<Fetcher>(async () => new Response('<html>unrecognized page</html>'));
      const clear = jest.mocked(clearManagedLoginCookies).mockClear();
      const { view, runtime } = await renderUnifiedRuntime('nodeseek', fetcher);
      const finishLogout = await startLogout(runtime, 'nodeseek');
      await sendLogoutResult('nodeseek', { writeSent: true, outcome: 'uncertain', reason: 'timeout' });
      await finishLogout();
      expect(runtime().read.accountSessionViewModels.nodeseek).toMatchObject({
        logoutPending: true,
        hasConfirmedAccount: false
      });
      expect((await loadSnapshot('nodeseek'))?.logoutPending).toBe(true);
      expect(clear).not.toHaveBeenCalled();
      const submissions = mockStage2MountCount;
      if (openLogin) {
        await openFixtureLogin(runtime, 'nodeseek');
        await waitFor(() => expect(view.getByTestId('custom-login-form-view')).toBeTruthy());
      }
      fetcher.mockImplementation(
        async () => new Response('<header><a href="/signIn.html">登录</a><a href="/register.html">注册</a></header>')
      );
      if (openLogin) await fireEvent.press(view.getByTestId('unified-login-close'));
      await actAndWait(() => runtime().read.reconcileAccountStatus('nodeseek'));
      expect(mockStage2MountCount).toBe(submissions);
      expect(clear).toHaveBeenCalledTimes(1);
      expect(runtime().read.accountSessionViewModels.nodeseek.isLoggedIn).toBe(false);
      expect((await loadSnapshot('nodeseek'))?.logoutPending).toBeUndefined();
    }
  );

  it.each([true, false])(
    'clears just the selected site after verifying an anonymous session (%s)',
    async (anonymous) => {
      await saveAccountSessionSnapshot(seedNodeSeekAccount());
      const clear = jest.mocked(clearManagedLoginCookies).mockClear();
      const loggedIn = `<html>${nodeSeekAccountHtml('42', 'alice')}</html>`;
      const loggedOut = '<header><a href="/signIn.html">登录</a><a href="/register.html">注册</a></header>';
      const probe = Promise.withResolvers<Response>();
      const fetcher = jest.fn<Fetcher>(async () => new Response(loggedIn));
      const { runtime, notify } = await renderUnifiedRuntime('nodeseek', fetcher);
      try {
        const finishLogout = await startLogout(runtime, 'nodeseek');
        const attemptId = extractStage2AttemptId(logoutWebView);
        expect(clear).not.toHaveBeenCalled();
        const webView = mockMountedWebViews.get(logoutWebView);
        await sendSubmitReady('nodeseek', attemptId, logoutWebView);
        expect(webView?.injectJavaScript).toHaveBeenCalledWith(expect.stringContaining('/api/account/signOut'));
        fetcher.mockClear().mockReturnValueOnce(probe.promise);
        await sendLogoutResult('nodeseek', { outcome: 'logout-submit', writeSent: true }, attemptId);
        await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
        expect(mockMountedWebViews.has(logoutWebView)).toBe(false);
        expect(clear).not.toHaveBeenCalled();
        await act(async () => probe.resolve(new Response(anonymous ? loggedOut : loggedIn)));
        await finishLogout();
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
    const ui = await renderUnifiedRuntime(site, fetcher);
    const { view, runtime } = ui;
    const url = LOGIN_FORM_ADAPTERS[site].loginUrl;
    const body = site === 'nodeseek' ? nodeSeekAccountHtml('42', 'bob') : yaohuoAccountHtml('42', 'bob');
    try {
      await openLoginMethod(ui, site);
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
        await fireEvent.press(view.getByTestId('site-login-webview-refresh-button'));
      }
      expect(view.queryByText(/^确认使用 @/)).toBeNull();
      expect(view.getByText('检测登录')).toBeTruthy();
    } finally {
      identity.resolve(new Response(body));
    }
  });

  it('keeps the logged-out warning when a reopened LinuxDo page starts and reports a guest document', async () => {
    const ui = await renderUnifiedRuntime('linuxdo', async () => linuxDoUserJson(null));
    await openLoginMethod(ui, 'linuxdo');
    await fireEvent.press(await ui.view.findByText('检测登录'));
    await ui.view.findByText(/站点尚未确认登录状态/);
    await reportLinuxDoLoginPage(ui.view, '/login', 'logged-out');
    expect(ui.view.getByText(/站点尚未确认登录状态/)).toBeTruthy();
  });

  it.each([true, false])('checks Yaohuo after a submitted verification response (logged in: %s)', async (loggedIn) => {
    await seedAnonymousAccount('yaohuo');
    const homepage = '请先登录网站 <a href="/waplogin.aspx">登录</a>';
    const probe = Promise.withResolvers<Response>();
    const fetcher = jest.fn<Fetcher>(async () => new Response(homepage));
    const { view, runtime } = await renderUnifiedRuntime('yaohuo', fetcher);
    try {
      await openFixtureLogin(runtime, 'yaohuo');
      const attemptId = await submitInlineTurnstile('yaohuo', view, '42', 'password-fixture', 'captcha-fixture');
      fetcher.mockClear().mockReturnValue(probe.promise);
      await sendSubmitResult('yaohuo', attemptId, {
        outcome: 'redirect-site-login',
        reason: 'yaohuo-risk',
        writeSent: true,
        status: 200
      });

      await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
      expect(view.queryByTestId('unified-login-site-webview')).toBeNull();
      await act(async () => probe.resolve(new Response(loggedIn ? yaohuoAccountHtml('42') : homepage)));
      if (loggedIn) {
        await waitFor(() => expect(view.queryByTestId('unified-login-header')).toBeNull());
        expect(runtime().read.accountSessionViewModels.yaohuo.currentUser?.id).toBe('42');
        expect(fetcher).toHaveBeenCalledTimes(1);
      } else {
        expect(await view.findByTestId('unified-login-site-webview')).toBeTruthy();
      }
    } finally {
      await act(async () => probe.resolve(new Response(homepage)));
    }
  });

  it('confirms account switch A -> B even when cache already wrote B and reconcile returns same', async () => {
    await saveAccountSessionSnapshot(seedNodeSeekAccount('42', 'alice'));
    const fetcher = jest.fn<Fetcher>(async () => new Response(`<html>${nodeSeekAccountHtml('99', 'bob')}</html>`));

    const { view, runtime, notify } = await renderUnifiedRuntime('nodeseek', fetcher);
    expect(runtime().read.accountSessionViewModels.nodeseek.currentUser?.username).toBe('alice');

    await openFixtureLogin(runtime, 'nodeseek');
    await waitFor(() => expect(view.getByTestId('inline-turnstile-webview')).toBeTruthy());

    // Simulate an intermediate reconcile or snapshot refresh writing B into query cache before Stage 2 finishes,
    // so the final reconcileAccountStatus returns status: 'same' for B.
    await actAndWait(() => runtime().read.reconcileAccountStatus('nodeseek'));
    expect(runtime().read.accountSessionViewModels.nodeseek.currentUser?.username).toBe('bob');

    const attemptId = await submitInlineTurnstile('nodeseek', view, 'bob', 'bob-secret', 'tok-switch');
    await sendSubmitResult('nodeseek', attemptId, { outcome: 'credential-submit', writeSent: true });

    // Modal closes cleanly and confirms switch to bob despite reconcile returning 'same'.
    await waitFor(() => expect(view.queryByTestId('unified-login-header')).toBeNull());
    expect(notify).toHaveBeenCalledWith('已切换为 bob，正在刷新该站数据');
    expect(runtime().read.accountSessionViewModels.nodeseek.currentUser?.username).toBe('bob');
  });

  it('never closes modal or reports B on uncertain switch A -> B when authoritative read still returns A (still-previous-account)', async () => {
    await saveAccountSessionSnapshot(seedNodeSeekAccount('42', 'alice'));
    const fetcher = jest.fn<Fetcher>(async () => new Response(`<html>${nodeSeekAccountHtml('42', 'alice')}</html>`));

    const { view, runtime, notify } = await renderUnifiedRuntime('nodeseek', fetcher);
    await openFixtureLogin(runtime, 'nodeseek');
    await waitFor(() => expect(view.getByTestId('inline-turnstile-webview')).toBeTruthy());

    const attemptId = await submitInlineTurnstile('nodeseek', view, 'bob', 'bob-secret', 'tok-uncertain');
    await sendSubmitResult('nodeseek', attemptId, { outcome: 'uncertain', writeSent: true, reason: 'timeout' });

    // Must NOT retry write, must NOT close modal, must show actual read @alice.
    await waitFor(() => expect(view.getByTestId('custom-login-notice')).toBeTruthy());
    expect(view.getByTestId('unified-login-header')).toBeTruthy();
    expect(view.getByText(/当前登录账号仍为 @alice/)).toBeTruthy();
    expect(mockStage2MountCount).toBe(1);
    expect(notify).not.toHaveBeenCalledWith(expect.stringContaining('bob'));
  });

  it.each(['available', 'unavailable', 'retry login'] as const)(
    'keeps a cold OTP handoff pending until the explicitly chosen account can be saved (%s)',
    async (storageState) => {
      await seedPendingOtpCallback({
        attemptId: 'attempt_unknown_base_001',
        nonce: 'nonce-unknown-01',
        key: 'user-api-key-ambig'
      });

      const revokeRequests: string[] = [];
      const fetcher = jest.fn<Fetcher>(async (input) => {
        if (String(input).endsWith('/session/current.json')) {
          return linuxDoUserJson({ id: 88, username: 'carol' });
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

      let blockCompletion = storageState === 'unavailable';
      const restoreStorage = interceptStorageWrite(async (key, value, write) => {
        if (blockCompletion && key === 'account-session.v1.linuxdo' && !JSON.parse(value).handoffPending) {
          throw new Error('snapshot save unavailable');
        }
        return write(key, value);
      });
      try {
        expect(settled).toHaveBeenCalledTimes(1);
        await waitForCleanSubmit(view);
        await sendSubmitResult('linuxdo', extractStage2AttemptId(), { outcome: 'otp-redirected', writeSent: true });

        // Unknown baseline + otp-redirected -> ambiguous-baseline-account (stays open showing actual @carol).
        await waitFor(() => expect(view.getByTestId('ambiguous-baseline-banner')).toBeTruthy());
        expect(view.getByText(/当前读取到的账号为 @carol/)).toBeTruthy();
        expect(revokeRequests).toHaveLength(0);
        expect(await loadSnapshot('linuxdo')).toMatchObject({ handoffPending: true, identityTrust: 'unknown' });

        if (storageState === 'retry login') {
          await fireEvent.press(view.getByTestId('retry-ambiguous-account-button'));
          expect(view.queryByTestId('ambiguous-baseline-banner')).toBeNull();
          expect(view.getByTestId('custom-login-account-input')).toBeTruthy();
          expect(canReadPrivate(runtime, 'linuxdo', 'linuxdo:carol')).toBe(false);
          return;
        }

        // Explicit user confirmation closes modal and triggers independent best-effort revoke.
        await fireEvent.press(view.getByTestId('confirm-ambiguous-account-button'));
        if (blockCompletion) {
          await view.findByTestId('login-confirmation-pending');
          expect(revokeRequests).toHaveLength(0);
          expect(canReadPrivate(runtime, 'linuxdo', 'linuxdo:carol')).toBe(false);
          expect((await loadSnapshot('linuxdo'))?.handoffPending).toBe(true);
          blockCompletion = false;
          await fireEvent.press(view.getByRole('button', { name: '重新核对当前账号' }));
        }
        await waitFor(() => expect(view.queryByTestId('unified-login-header')).toBeNull());
        await waitFor(() => expect(revokeRequests).toHaveLength(1));
        expect(runtime().read.accountSessionViewModels.linuxdo.currentUser?.username).toBe('carol');
        const confirmed = await loadSnapshot('linuxdo');
        expect(confirmed).toMatchObject({ identityTrust: 'confirmed', currentUser: { username: 'carol' } });
        expect(confirmed?.handoffPending).toBeUndefined();
      } finally {
        restoreStorage();
      }
    }
  );

  it('recovers confirmed A baseline from PendingLinuxDoOtpAuth on cold start and reports still-previous-account when otp-redirected still reads A', async () => {
    const aliceBaseline = createInitialAuthBaseline(seedLinuxDoAccount());
    await seedLinuxDo();
    await accountSessionStore.markAccountSessionHandoffPending('linuxdo');
    await seedPendingOtpCallback({
      attemptId: 'attempt_cold_same_a_001',
      nonce: 'nonce-cold-same-a',
      key: 'user-api-key-same-a',
      initialBaseline: aliceBaseline
    });

    const fetcher = jest.fn<Fetcher>(async (input) =>
      String(input).endsWith('/session/current.json')
        ? linuxDoUserJson({ id: 7, username: 'alice' })
        : Response.json({})
    );

    const { view } = await renderUnifiedRuntime('linuxdo', fetcher, { discourseAuthRedirect: COLD_OTP_REDIRECT });
    await waitForCleanSubmit(view);
    await sendSubmitResult('linuxdo', extractStage2AttemptId(), { outcome: 'otp-redirected', writeSent: true });

    // Baseline recovered as confirmed A (alice); otp-redirected has no target identity -> still-previous-account!
    await waitFor(() => expect(view.getByTestId('custom-login-notice')).toBeTruthy());
    expect(view.getByTestId('unified-login-header')).toBeTruthy();
    expect(view.getByText(/当前登录账号仍为 @alice/)).toBeTruthy();
  });
});

describe('UnifiedLoginModal Section 8.2 #6: slow-start OTP preparation gate, coexistence fallback & independent revoke', () => {
  it.each([
    ['reopen', 'claim-first'],
    ['reopen', 'cancel-first'],
    ['cancel', 'claim-first'],
    ['close', 'claim-first'],
    ['switch', 'claim-first'],
    ['cancel', 'during-reopen'],
    ['switch', 'during-reopen']
  ] as const)(
    'retires a claimed browser callback before asynchronous key cleanup on %s (%s, LIVE-ACCOUNT-01)',
    async (action, order) => {
      const claimed = Promise.withResolvers<void>();
      const canceled = Promise.withResolvers<void>();
      mockDeleteKeyAlias.mockReturnValueOnce(claimed.promise).mockReturnValueOnce(canceled.promise);
      const openBrowserUrl = jest.fn(async (_url: string) => ({ type: 'opened' }));
      const fetcher = jest.fn<Fetcher>(emptyJsonFetcher);
      const { view, runtime, rerender } = await renderUnifiedRuntime('linuxdo', fetcher, { openBrowserUrl });
      const deliverCallback = async (id: number) => {
        const nonce = new URL(openBrowserUrl.mock.calls[id - 1]![0]).searchParams.get('nonce');
        mockDecryptCallback.mockResolvedValueOnce({
          payloadJson: JSON.stringify({ key: 'test-key', nonce }),
          otp: VALID_HEX_OTP
        });
        await rerender({ discourseAuthRedirect: { ...COLD_OTP_REDIRECT, origin: 'warm', id } });
      };
      try {
        await openFixtureLogin(runtime, 'linuxdo');
        await fireEvent.press(await view.findByTestId('login-method-browser-otp'));
        await view.findByTestId('browser-otp-wait-view');
        await deliverCallback(1);
        await waitFor(() => expect(mockDeleteKeyAlias).toHaveBeenCalledTimes(1));
        if (order === 'during-reopen') {
          await fireEvent.press(view.getByTestId('browser-otp-reopen'));
          await waitFor(() => expect(mockDeleteKeyAlias).toHaveBeenCalledTimes(2));
          expect(view.getByTestId('browser-otp-reopen')).toBeDisabled();
        }
        const target =
          action === 'close'
            ? 'unified-login-close'
            : action === 'switch'
              ? 'browser-otp-switch-github'
              : 'browser-otp-' + action;
        await fireEvent.press(view.getByTestId(target));
        await waitFor(() => expect(mockDeleteKeyAlias).toHaveBeenCalledTimes(2));
        if (order === 'cancel-first') {
          await act(async () => canceled.resolve());
          expect(openBrowserUrl).toHaveBeenCalledTimes(2);
        }
        await act(async () => claimed.resolve());
        if (order !== 'cancel-first') await act(async () => canceled.resolve());
        if (mockMountedWebViews.has('stage2-clean-submit-webview')) {
          await sendSubmitReady('linuxdo', extractStage2AttemptId());
        }
        expect(mockStage2InjectedScripts.length).toBe(0);
        expect(mockStage2MountCount).toBe(0);
        expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith('/user-api-key/revoke'))).toHaveLength(1);
        expect(openBrowserUrl).toHaveBeenCalledTimes(action === 'reopen' ? 2 : 1);
        if (action === 'reopen') {
          expect(view.getByTestId('browser-otp-wait-view')).toBeTruthy();
          await deliverCallback(2);
          await waitForCleanSubmit(view);
          await sendSubmitReady('linuxdo', extractStage2AttemptId());
          expect(mockStage2InjectedScripts).toHaveLength(1);
        } else if (action === 'cancel') expect(view.getByTestId('custom-login-form-view')).toBeTruthy();
        else if (action === 'switch') expect(view.getByTestId('unified-login-github-oauth')).toBeTruthy();
        else expect(view.queryByTestId('unified-login-header')).toBeNull();
      } finally {
        claimed.resolve();
        canceled.resolve();
      }
    }
  );

  it('warns when neither authorization record nor key could be deleted and refuses the late browser callback', async () => {
    const openBrowserUrl = jest.fn(async (_url: string) => ({ type: 'opened' }));
    const { view, runtime, notify, rerender } = await renderUnifiedRuntime('linuxdo', emptyJsonFetcher, {
      openBrowserUrl
    });
    await openFixtureLogin(runtime, 'linuxdo');
    await fireEvent.press(await view.findByTestId('login-method-browser-otp'));
    await view.findByTestId('browser-otp-wait-view');
    const nonce = new URL(openBrowserUrl.mock.calls[0]![0]).searchParams.get('nonce');
    mockDecryptCallback.mockResolvedValue({
      payloadJson: JSON.stringify({ key: 'test-key', nonce }),
      otp: VALID_HEX_OTP
    });
    trackSpy(jest.spyOn(AsyncStorage, 'removeItem')).mockRejectedValueOnce(new Error('storage unavailable'));
    mockDeleteKeyAlias.mockRejectedValueOnce(new Error('key store unavailable'));
    await fireEvent.press(view.getByTestId('browser-otp-cancel'));
    await waitFor(() => expect(notify).toHaveBeenCalledWith(expect.stringContaining('浏览器授权记录和密钥均未能清除')));
    await fireEvent.press(view.getByTestId('unified-login-close'));
    const readPending = trackSpy(jest.spyOn(accountSessionStore, 'loadPendingLinuxDoOtpAuth'));
    await rerender({ discourseAuthRedirect: { ...COLD_OTP_REDIRECT, origin: 'warm' } });
    await waitFor(() => expect(readPending).toHaveBeenCalledTimes(1));
    await expect(readPending.mock.results[0]!.value).resolves.toBeNull();
    expect(mockDecryptCallback).not.toHaveBeenCalled();
    expect(mockStage2MountCount).toBe(0);
    expect(view.queryByTestId('unified-login-header')).toBeNull();
  });

  it('opens one browser when the user taps authorization twice during key generation', async () => {
    const keyReady = Promise.withResolvers<string>();
    mockGenerateKeyPair.mockImplementation(() => keyReady.promise);
    const openBrowserUrl = jest.fn(async (_url: string) => ({ type: 'opened' }));
    const { view, runtime } = await renderUnifiedRuntime('linuxdo', emptyJsonFetcher, { openBrowserUrl });
    try {
      await openFixtureLogin(runtime, 'linuxdo');
      await waitFor(() => expect(view.getByTestId('login-method-browser-otp')).toBeTruthy());
      await fireEvent.press(view.getByTestId('login-method-browser-otp'));
      await fireEvent.press(view.getByTestId('login-method-browser-otp'));
      await act(async () => keyReady.resolve(VALID_PEM));
      await waitFor(() => expect(openBrowserUrl).toHaveBeenCalled());
      expect(openBrowserUrl).toHaveBeenCalledTimes(1);
    } finally {
      keyReady.resolve(VALID_PEM);
    }
  });

  it('retires browser OTP redemption before dispatch when an in-app proxy starts', async () => {
    let live: CurrentNetworkProxyStatus = SYSTEM_PROXY_IDLE;
    await seedPendingOtpCallback({ attemptId: 'callback_proxy_001', nonce: 'fixture-nonce', key: 'fixture-key' });
    const ui = await renderUnifiedRuntime('linuxdo', emptyJsonFetcher, {
      discourseAuthRedirect: COLD_OTP_REDIRECT,
      readCurrentNetworkProxyStatus: () => live
    });
    await waitFor(() => expect(mockMountedWebViews.has('stage2-clean-submit-webview')).toBe(true));
    live = APP_PROXY_APPLIED;
    await ui.rerender({ proxyEnabled: true });
    expect(ui.view.getByTestId('custom-login-notice')).toBeTruthy();
    live = SYSTEM_PROXY_IDLE;
    await ui.rerender({ proxyEnabled: false });
    expect(mockMountedWebViews.has('stage2-clean-submit-webview')).toBe(false);
    expect(mockStage2InjectedScripts).toHaveLength(0);
  });

  it.each(['continue', 'close'] as const)(
    'handles %s after an OTP preflight challenge and duplicate callback',
    async (action) => {
      await seedPendingOtpCallback({
        attemptId: 'repeated_callback_01',
        nonce: 'repeat-nonce',
        key: 'fixture-key',
        createdAt: Date.now() - 11 * 60_000
      });
      const checkIdentity = jest.fn(async () => linuxDoUserJson({ id: '9', username: 'bob' }));
      const fetcher: Fetcher = async (url) =>
        String(url).endsWith('/session/current.json') ? checkIdentity() : Response.json({});
      const { view, rerender, runtime } = await renderUnifiedRuntime('linuxdo', fetcher, {
        discourseAuthRedirect: COLD_OTP_REDIRECT,
        initialAuthDeepLinkSettled: false
      });
      await waitFor(() => expect(mockMountedWebViews.has('stage2-clean-submit-webview')).toBe(true));
      const attemptId = extractStage2AttemptId();
      await rerender({
        initialAuthDeepLinkSettled: true,
        discourseAuthRedirect: { ...COLD_OTP_REDIRECT, id: 2, origin: 'warm' }
      });
      expect(extractStage2AttemptId()).toBe(attemptId);
      expect(mockDecryptCallback).toHaveBeenCalledTimes(1);

      await sendSubmitResult('linuxdo', attemptId, {
        outcome: 'redirect-site-login',
        reason: 'cf-challenge',
        writeSent: false
      });
      const initializationWebView = 'linuxdo-session-init-webview';
      expect(view.getByTestId(initializationWebView)).toBeTruthy();
      expect(view.getByRole('button', { name: '继续浏览器授权' }).props.accessibilityState.disabled).toBe(true);
      if (action === 'close') {
        const submitMounts = mockStage2MountCount;
        await fireEvent.press(view.getByTestId('unified-login-close'));
        await waitFor(() => expect(checkIdentity).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(canReadPrivate(runtime, 'linuxdo', 'linuxdo:bob')).toBe(true));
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
      await sendSubmitResult('linuxdo', attemptId, { outcome: 'otp-redirected', writeSent: true });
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
    }
  );

  it('positive slow-start: mounts 0 WebViews while proxy=loading & handoffPending is slow, reads live system status on settle, fires 1 redemption, and keeps confirmed login even when revoke fails', async () => {
    const aliceBaseline = createInitialAuthBaseline(seedLinuxDoAccount());
    // Persist handoffPending snapshot on disk simulating process kill during browser auth.
    await seedLinuxDo();
    await accountSessionStore.markAccountSessionHandoffPending('linuxdo');
    await seedPendingOtpCallback({
      attemptId: 'attempt_slow_start_001',
      nonce: 'nonce-slow-01',
      key: 'user-api-key-slow',
      initialBaseline: aliceBaseline
    });

    const proxyReadyDeferred = Promise.withResolvers<void>();
    const handoffMarkerDeferred = Promise.withResolvers<void>();
    trackSpy(jest.spyOn(accountSessionStore, 'markAccountSessionHandoffPending')).mockReturnValueOnce(
      handoffMarkerDeferred.promise
    );

    // Simulate stale render-closure webViewBlockMessage === '代理状态读取中。' while live ref updates to system.
    let liveProxyStatus: CurrentNetworkProxyStatus = {
      mode: 'system',
      applyKind: 'loading',
      blockMessage: '代理状态读取中。'
    };

    const revokeHeaders: string[] = [];
    const fetcher = jest.fn<Fetcher>(async (input, init) => {
      if (String(input).endsWith('/session/current.json')) {
        return linuxDoUserJson({ id: 99, username: 'bob' });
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
      discourseAuthRedirect: COLD_OTP_REDIRECT,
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
      liveProxyStatus = SYSTEM_PROXY_APPLIED;
      await act(async () => {
        handoffMarkerDeferred.resolve();
        proxyReadyDeferred.resolve();
      });

      // Stage 2 mounts ONCE and injects EXACTLY 1 OTP redemption script.
      await waitForCleanSubmit(view);
      expect(mockStage2MountCount).toBe(1);
      const attemptId = extractStage2AttemptId();
      await sendSubmitReady('linuxdo', attemptId);
      expect(mockStage2InjectedScripts).toHaveLength(1);
      expect(mockStage2InjectedScripts[0]).toContain(`/session/otp/`);

      // Stage 2 receives opaqueredirect -> session_init (_rt) -> unmount -> handoff -> reconcile -> confirmed switch!
      await sendSubmitResult('linuxdo', attemptId, { outcome: 'otp-redirected', writeSent: true });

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
    }
  });

  it('explains why encrypted DNS stops a pending browser authorization without claiming a proxy is active', async () => {
    await seedPendingOtpCallback({ attemptId: 'callback_doh_001', nonce: 'fixture-nonce', key: 'fixture-key' });
    const ui = await renderUnifiedRuntime('linuxdo', emptyJsonFetcher, {
      discourseAuthRedirect: COLD_OTP_REDIRECT,
      readCurrentNetworkProxyStatus: () => ({ mode: 'doh', applyKind: 'applied', blockMessage: '' })
    });
    const notice = await ui.view.findByTestId('custom-login-notice');
    expect(notice).toHaveTextContent(/加密 DNS/);
    expect(mockStage2MountCount).toBe(0);
    expect(mockStage2InjectedScripts).toHaveLength(0);
  });

  it('sends no requests while the proxy blocks redemption and revokes once after the login is closed and the route is healthy', async () => {
    await seedPendingOtpCallback({
      attemptId: 'attempt_proxy_enabled_001',
      nonce: 'nonce-proxy-01',
      key: 'user-api-key-blocked',
      initialBaseline: createInitialAuthBaseline(createAccountSessionSnapshot('linuxdo'))
    });

    let liveProxyStatus: CurrentNetworkProxyStatus = APP_PROXY_APPLIED;
    const fetcher = jest.fn<Fetcher>(emptyJsonFetcher);
    const { view, rerender } = await renderUnifiedRuntime('linuxdo', fetcher, {
      discourseAuthRedirect: COLD_OTP_REDIRECT,
      proxyEnabled: true,
      readCurrentNetworkProxyStatus: () => liveProxyStatus
    });

    await waitFor(() => expect(view.getByTestId('custom-login-notice')).toBeTruthy());
    expect(view.getByText(/已启用应用内代理，浏览器授权兑换已取消/)).toBeTruthy();
    expect(mockStage2MountCount).toBe(0);
    expect(mockStage2InjectedScripts).toHaveLength(0);
    expect(fetcher).not.toHaveBeenCalled();
    await fireEvent.press(view.getByTestId('unified-login-close'));
    expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith('/user-api-key/revoke'))).toHaveLength(0);
    liveProxyStatus = SYSTEM_PROXY_IDLE;
    await rerender({ proxyEnabled: false });
    await waitFor(() =>
      expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith('/user-api-key/revoke'))).toHaveLength(1)
    );
  });

  it.each(['barrier rejection', 'proxy rejection before the barrier'] as const)(
    'keeps browser OTP login blocked without a native barrier after %s',
    async (failure) => {
      await seedPendingOtpCallback({
        attemptId: 'attempt_barrier_reject_001',
        nonce: 'nonce-barrier-01',
        key: 'user-api-key-reject',
        initialBaseline: createInitialAuthBaseline(createAccountSessionSnapshot('linuxdo'))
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

      const fetcher = jest.fn<Fetcher>(emptyJsonFetcher);
      const { view } = await renderUnifiedRuntime('linuxdo', fetcher, {
        beforeRequest,
        discourseAuthRedirect: COLD_OTP_REDIRECT
      });

      try {
        if (beforeRequest) {
          await waitFor(() => expect(arming).toHaveBeenCalledTimes(1));
          expect(beforeRequest).toHaveBeenCalled();
          expect(view.queryByTestId('custom-login-form-view')).toBeNull();
          await act(() => proxy.reject(new Error('proxy unavailable')));
        }
        expect(await view.findByText(beforeRequest ? 'proxy unavailable' : 'native barrier unavailable')).toBeTruthy();
        expect(view.queryByTestId('login-method-site-webview')).toBeNull();
        expect(view.queryByTestId('custom-login-account-input')).toBeNull();
        expect(mockStage2MountCount).toBe(0);
        expect(mockStage2InjectedScripts).toHaveLength(0);
        expect(fetcher).not.toHaveBeenCalled();
      } finally {
        barrier.resolve();
        proxy.resolve();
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

      const { view, runtime, rerender } = await renderUnifiedRuntime('linuxdo', emptyJsonFetcher, {
        appActive: true,
        openBrowserUrl,
        proxyEnabled: false,
        readCurrentNetworkProxyStatus: () => SYSTEM_PROXY_APPLIED
      });

      try {
        await openFixtureLogin(runtime, 'linuxdo');
        await waitFor(() => expect(view.getByTestId('login-method-browser-otp')).toBeTruthy());

        jest.useFakeTimers();
        await fireEvent.press(view.getByTestId('login-method-browser-otp'));
        await waitFor(() => expect(view.getByTestId('browser-otp-wait-view')).toBeTruthy());
        expect(openBrowserUrl).toHaveBeenCalledWith(expect.stringContaining('https://linux.do/user-api-key/new?'));
        expect(view.queryByTestId('browser-otp-fallback-notice')).toBeNull();

        // App goes background while browser is open, then returns foreground without callback.
        await rerender({ appActive: false });
        await rerender({ appActive: true });

        await act(async () => jest.advanceTimersByTime(1400));
        expect(view.queryByTestId('browser-otp-fallback-notice')).toBeNull();

        if (outcome === 'callback') {
          mockDecryptCallback.mockReturnValue(decrypt.promise);
          await rerender({ discourseAuthRedirect: { ...COLD_OTP_REDIRECT, origin: 'warm' } });
          await waitFor(() => expect(mockDecryptCallback).toHaveBeenCalledTimes(1));
        } else if (outcome === 'reopen') {
          mockGenerateKeyPair.mockReturnValueOnce(reopenedKey.promise);
          await fireEvent.press(view.getByTestId('browser-otp-reopen'));
          await waitFor(() => expect(mockGenerateKeyPair).toHaveBeenCalledTimes(2));
        }
        await act(async () => jest.advanceTimersByTime(150));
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
        await view.unmount();
        browserOpen.resolve(undefined);
        reopenedKey.resolve(VALID_PEM);
      }
    }
  );
});

describe('UnifiedLoginModal routing, NodeSeek emailSignIn & deep-link interception', () => {
  it.each(ALL_LOGIN_SITES)('keeps the active %s form and its original login notice on a late prompt', async (site) => {
    const { view, runtime } = await renderUnifiedRuntime(site, unusedFetcher);
    await openFixtureLogin(runtime, site, '登录后继续查看消息');
    expect(await view.findByText('登录后继续查看消息')).toBeTruthy();
    await enterCredentials(view, 'alice', 'fixture');
    await act(async () => {
      if (site === 'yaohuo') runtime().hosts.showYaohuoLogin('另一条登录提示');
      else await runtime().center.handleAccountCenterCommand({ type: 'open-login', site, message: '另一条登录提示' });
    });
    expect(view.getByTestId('custom-login-account-input').props.value).toBe('alice');
    expect(view.getByTestId('custom-login-secret-input').props.value).toBe('fixture');
    expect(view.getByText('登录后继续查看消息')).toBeTruthy();
    expect(view.queryByText('另一条登录提示')).toBeNull();
  });

  it.each(ALL_LOGIN_SITES)('keeps the active %s form when a late read requests verification', async (site) => {
    const { view, runtime } = await renderUnifiedRuntime(site, unusedFetcher);
    const read = {
      queryKey: [site, 'late'],
      isCurrent: () => true,
      cancel: jest.fn(),
      resume: jest.fn(async () => 'completed' as const)
    };
    await openFixtureLogin(runtime, site);
    await fireEvent.changeText(await view.findByTestId('custom-login-account-input'), 'alice');
    await act(async () => {
      const { hosts } = runtime();
      if (site === 'linuxdo') await hosts.showLinuxDoVerification('迟到的验证', read);
      else if (site === 'nodeseek') hosts.requestNodeSeekVerification('迟到的验证', read);
      else hosts.requestYaohuoVerification('迟到的验证', read);
    });
    expect(view.getByTestId('custom-login-account-input').props.value).toBe('alice');
    expect(read.resume).not.toHaveBeenCalled();
    expect(read.cancel).toHaveBeenCalledTimes(1);
  });

  it('preserves an active LinuxDo form when another site reports a late login requirement', async () => {
    const { view, runtime } = await renderUnifiedRuntime('linuxdo', emptyJsonFetcher, {
      visibleContentSources: ['linuxdo', 'yaohuo']
    });
    await openFixtureLogin(runtime, 'linuxdo');
    await fireEvent.changeText(await view.findByTestId('custom-login-account-input'), 'alice');
    await act(async () => runtime().hosts.showYaohuoLogin('请登录妖火'));
    expect(view.getByTestId('custom-login-account-input').props.value).toBe('alice');
    expect(runtime().hosts.surfaces.linuxdo).toBe(true);
    expect(runtime().hosts.surfaces.yaohuo).toBe(false);
  });

  it('preserves a dispatched LinuxDo login and the second factor across duplicate login prompts', async () => {
    const ui = await renderUnifiedRuntime('linuxdo');
    const { view, runtime } = ui;
    const duplicate = () => openFixtureLogin(runtime, 'linuxdo', '登录后才能回复');
    const finish = await submitFixtureLogin('linuxdo', ui);
    const id = extractStage2AttemptId();
    await sendSubmitReady('linuxdo', id);
    await duplicate();
    expect(extractStage2AttemptId()).toBe(id);
    expect(mockStage2InjectedScripts).toHaveLength(1);
    await finish({
      outcome: 'require-2fa',
      reason: 'invalid_second_factor',
      totpEnabled: true,
      hCaptchaTempExpiresAt: Date.now() + 90000,
      securityKeyEnabled: false
    });
    await fireEvent.changeText(view.getByTestId('two-factor-code-input'), '123');
    await duplicate();
    expect(view.getByTestId('two-factor-code-input').props.value).toBe('123');
    expect(mockStage2InjectedScripts).toHaveLength(1);
  });

  it('releases the pending credential fill when a plain Yaohuo login replaces it', async () => {
    const { view, runtime } = await renderUnifiedRuntime('yaohuo', unusedFetcher);
    const prepared = Promise.withResolvers<void>();
    const restoreStorage = interceptStorageWrite(async (key, value, write) => {
      if (key === 'account-session.v1.yaohuo' && JSON.parse(value).handoffPending) await prepared.promise;
      await write(key, value);
    });
    try {
      await sendCenterCommand(runtime, { type: 'open-login-with-fill', site: 'yaohuo' });
      expect(runtime().center.credentials.pendingCredentialFillSite).toBe('yaohuo');
      await view.findByTestId('unified-login-preparing');
      await act(async () => runtime().hosts.showYaohuoLogin());
      await act(async () => prepared.resolve());
      await view.findByTestId('custom-login-account-input');
      expect(runtime().center.credentials.pendingCredentialFillSite).toBeNull();
    } finally {
      await act(async () => prepared.resolve());
      restoreStorage();
    }
  });

  it('accepts a NodeSeek login user agent only from the site', async () => {
    const ui = await renderUnifiedRuntime('nodeseek', unusedFetcher);
    await openLoginMethod(ui, 'nodeseek');
    await act(async () =>
      emitWebViewMessage('login-webview', 'https://www.nodeseek.com/signIn.html', {
        type: 'nodeseek-login',
        userAgent: 'NodeSeek test browser'
      })
    );
    expect(ui.runtime().read.getNodeSeekUserAgent()).toBe('NodeSeek test browser');
    await act(async () =>
      emitWebViewMessage('login-webview', 'https://example.test', {
        type: 'nodeseek-login',
        userAgent: 'Other test browser'
      })
    );
    expect(ui.runtime().read.getNodeSeekUserAgent()).toBe('NodeSeek test browser');
  });

  it('waits for the GitHub document to land even when Android supplies only the message origin', async () => {
    await seedLinuxDo();
    const fetcher = jest.fn<Fetcher>(async () => linuxDoUserJson({ id: 7, username: 'alice' }));
    const ui = await renderUnifiedRuntime('linuxdo', fetcher);
    await openLoginMethod(ui, 'linuxdo', 'github-oauth');
    await waitFor(() => expect(ui.view.getByTestId('unified-login-github-oauth')).toBeTruthy());
    const url = 'https://linux.do/auth/github';
    await fireEvent(ui.view.getByTestId('login-webview'), 'loadEnd', { nativeEvent: { url } });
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
    expect(ui.view.getByTestId('unified-login-github-oauth')).toBeTruthy();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('fills saved NodeSeek credentials only in the current trusted login WebView (LIVE-ACCOUNT-02)', async () => {
    const { credential, readForFill } = spySavedNodeSeekCredential('form-fixture');
    const authentication = Promise.withResolvers<typeof credential>();
    readForFill.mockReturnValueOnce(authentication.promise);
    const fetcher = jest.fn<Fetcher>(emptyJsonFetcher);
    const ui = await renderUnifiedRuntime('nodeseek', fetcher);
    const { view } = ui;
    const adapter = LOGIN_FORM_ADAPTERS.nodeseek;
    const fillButton = () => view.getByLabelText('填入已保存登录信息');
    const webView = await openLoginMethod(ui, 'nodeseek');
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
  });

  it('transitions NodeSeek /emailSignIn.html same-origin redirect to site login WebView under the same auth ticket', async () => {
    const { view, runtime } = await renderUnifiedRuntime('nodeseek');
    await openFixtureLogin(runtime, 'nodeseek');
    await waitFor(() => expect(view.getByTestId('inline-turnstile-webview')).toBeTruthy());

    const attemptId = await submitInlineTurnstile('nodeseek', view, 'ns_alice', 'ns-secret', 'tok-email');
    await sendSubmitResult('nodeseek', attemptId, {
      outcome: 'redirect-site-login',
      writeSent: true,
      reason: 'nodeseek-email-signin',
      targetUrl: '/emailSignIn.html?token=abc123',
      message: '请完成邮箱验证以继续登录。'
    });

    await waitFor(() => expect(view.getByTestId('unified-login-site-webview')).toBeTruthy());
    expect(getWebViewUri('login-webview')).toBe('https://www.nodeseek.com/emailSignIn.html?token=abc123');
    expect(runtime().hosts.surfaces.nodeseek).toBe(true);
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
        onInitialUrlRead: onInitialAuthDeepLinkSettled
      });
      return null;
    }

    await render(<DeepLinkProbe />);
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
  });

  it('bypasses custom login form straight to LinuxDoVerifyModal for route-level CF emergency recovery', async () => {
    await seedLinuxDo();
    const { view, runtime } = await renderUnifiedRuntime('linuxdo', async () =>
      linuxDoUserJson({ id: 7, username: 'alice' })
    );
    await sendCenterCommand(runtime, { type: 'open-linuxdo-verification' });
    await waitFor(() => expect(view.getByText('linux.do 安全验证')).toBeTruthy());
    expect(view.queryByTestId('unified-login-header')).toBeNull();
  });

  it('disables linux.do Path B when proxy is enabled, runs 2FA + _rt initialization on discourse-session, and skips _rt on uncertain', async () => {
    let currentUserPayload: { id: number; username: string } | null = null;
    const fetcher = jest.fn<Fetcher>(async (input) =>
      String(input).endsWith('/session/current.json') ? linuxDoUserJson(currentUserPayload) : Response.json({})
    );

    const { view, runtime } = await renderUnifiedRuntime('linuxdo', fetcher, {
      proxyEnabled: true,
      readCurrentNetworkProxyStatus: () => APP_PROXY_APPLIED
    });
    await openFixtureLogin(runtime, 'linuxdo');
    await waitFor(() => expect(view.getByTestId('login-method-browser-otp')).toBeTruthy());
    expect(view.getByTestId('login-method-browser-otp').props.accessibilityState?.disabled).toBe(true);

    // Submit credentials -> popup hCaptcha -> Stage 2 -> require-2fa -> submit backup code (method=2) -> _rt init.
    await enterCredentials(view, 'alice', 'ld-secret');
    await fireEvent.press(view.getByTestId('custom-login-submit-button'));
    await waitFor(() => expect(view.getByTestId('popup-stage1-webview-hcaptcha')).toBeTruthy());

    const hNonce = extractStage1Nonce('popup-stage1-webview-hcaptcha');
    const captchaWebView = mockMountedWebViews.get('popup-stage1-webview-hcaptcha');
    const showChallenge = (open: boolean) =>
      sendCaptchaEvent('linuxdo', 'hcaptcha', hNonce, { type: 'stage1-challenge', open });
    await showChallenge(true);
    expect(view.getByRole('button', { name: '收起验证码' })).toBeTruthy();
    await showChallenge(false);
    expect(view.getByRole('button', { name: '全屏显示验证码' })).toBeTruthy();
    expect(mockMountedWebViews.get('popup-stage1-webview-hcaptcha')?.injectJavaScript).toBe(
      captchaWebView?.injectJavaScript
    );
    expect(mockMountedWebViews.get('popup-stage1-webview-hcaptcha')?.props.source).toBe(captchaWebView?.props.source);
    expect(mockStage2MountCount).toBe(0);
    await sendCaptchaToken('linuxdo', hNonce, 'hcap-tok-1');
    await waitForCleanSubmit(view);
    await sendSubmitResult('linuxdo', extractStage2AttemptId(), {
      outcome: 'require-2fa',
      writeSent: true,
      reason: 'invalid_second_factor',
      totpEnabled: true,
      backupEnabled: true,
      securityKeyEnabled: false
    });
    await waitFor(() => expect(view.getByText('备用恢复码')).toBeTruthy());
    await fireEvent.press(view.getByText('备用恢复码'));
    await fireEvent.changeText(view.getByTestId('two-factor-code-input'), 'BACKUP-1234');
    await fireEvent.press(view.getByTestId('two-factor-submit-button'));

    await waitForCleanSubmit(view);
    const attempt2 = extractStage2AttemptId();
    await sendSubmitReady('linuxdo', attempt2);
    expect(mockStage2InjectedScripts.at(-1)).toContain('second_factor_method');

    // Uncertain result skips _rt init and goes directly to read-only reconcileAccountStatus!
    await sendSubmitResult('linuxdo', attempt2, { outcome: 'uncertain', writeSent: true, reason: 'timeout' });
    await waitFor(() => expect(view.getByTestId('custom-login-notice')).toBeTruthy());
    expect(waitForLinuxDoLoginInitialization).not.toHaveBeenCalled();

    // Now complete with explicit discourse-session -> runs _rt initialization and confirms!
    currentUserPayload = { id: 7, username: 'alice' };
    await fireEvent.press(view.getByTestId('custom-login-submit-button'));
    await waitFor(() => expect(view.getByTestId('popup-stage1-webview-hcaptcha')).toBeTruthy());
    await sendCaptchaToken('linuxdo', extractStage1Nonce('popup-stage1-webview-hcaptcha'), 'hcap-tok-2');
    await waitForCleanSubmit(view);
    expect(jest.mocked(setLinuxDoCookieResponseBarrier).mock.lastCall?.[0]).toBe(true);
    await sendSubmitResult('linuxdo', extractStage2AttemptId(), {
      outcome: 'discourse-session',
      writeSent: true,
      userId: '7',
      username: 'alice'
    });
    await waitFor(() => expect(view.queryByTestId('unified-login-header')).toBeNull());
    expect(waitForLinuxDoLoginInitialization).toHaveBeenCalledTimes(1);
  });

  it('rejects cross-origin NodeSeek /emailSignIn.html redirect and guides opaque 403 to site login WebView', async () => {
    const { view, runtime } = await renderUnifiedRuntime('nodeseek');
    await openFixtureLogin(runtime, 'nodeseek');
    await waitFor(() => expect(view.getByTestId('inline-turnstile-webview')).toBeTruthy());
    const attemptId = await submitInlineTurnstile('nodeseek', view, 'ns_alice', 'ns-secret', 'tok-cross');
    // Cross-origin redirect MUST be rejected at the bridge boundary (never opens evil.example!).
    await sendSubmitResult('nodeseek', attemptId, {
      outcome: 'redirect-site-login',
      writeSent: true,
      reason: 'nodeseek-email-signin',
      targetUrl: 'https://evil.example/emailSignIn.html?token=steal',
      message: '请完成邮箱验证。'
    });
    expect(view.queryByTestId('unified-login-site-webview')).toBeNull();
    expect(mockMountedWebViews.has('login-webview')).toBe(false);

    // Opaque 403 / high risk action guides cleanly to same-origin NodeSeek signIn.html site login WebView.
    await sendSubmitResult('nodeseek', attemptId, {
      outcome: 'redirect-site-login',
      writeSent: true,
      reason: 'nodeseek-risk-403',
      message: '遇到站方高风险校验，请改用原站网页登录。'
    });
    await waitFor(() => expect(view.getByTestId('unified-login-site-webview')).toBeTruthy());
    expect(getWebViewUri('login-webview')).toBe('https://www.nodeseek.com/signIn.html');
  });

  it('does not remount inline Turnstile on sdk-error/load-timeout and recovers cleanly when user taps retry', async () => {
    const { view, runtime } = await renderUnifiedRuntime('nodeseek');
    await openFixtureLogin(runtime, 'nodeseek');
    await waitFor(() => expect(view.getByTestId('inline-turnstile-webview')).toBeTruthy());
    expect(mockInlineStage1MountCount).toBe(1);
    const nonceBefore = extractStage1Nonce('inline-turnstile-webview');

    await sendCaptchaEvent('nodeseek', 'turnstile', nonceBefore, {
      type: 'stage1-error',
      reason: 'load-timeout',
      message: '人机验证加载超时，请重试。'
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

    await enterCredentials(view, 'ns_alice', 'ns-secret');
    await sendCaptchaToken('nodeseek', nonceAfter, 'tok-recovered');
    await waitFor(() =>
      expect(view.getByTestId('custom-login-submit-button').props.accessibilityState?.disabled).toBe(false)
    );
    expect(mockStage2MountCount).toBe(0);
  });

  it('settles initialAuthDeepLinkSettled even when a warm redirect overwrites a cold redirect before hasCommittedSourceSettings', async () => {
    const onSettled = jest.fn();
    const { rerender } = await renderUnifiedRuntime('linuxdo', async () => linuxDoUserJson(null), {
      hasCommittedSourceSettings: false,
      discourseAuthRedirect: { id: 1, url: 'discourse://auth_redirect?payload=cold', origin: 'cold' },
      initialAuthDeepLinkSettled: false,
      onInitialAuthDeepLinkSettled: onSettled
    });
    expect(onSettled).not.toHaveBeenCalled();

    // Warm redirect overwrites the pending cold redirect before hasCommittedSourceSettings flips true.
    const warmProps = {
      discourseAuthRedirect: { id: 2, url: 'discourse://auth_redirect?payload=warm', origin: 'warm' as const },
      initialAuthDeepLinkSettled: false,
      onInitialAuthDeepLinkSettled: onSettled
    };
    await rerender({ ...warmProps, hasCommittedSourceSettings: false });
    expect(onSettled).not.toHaveBeenCalled();

    await rerender({ ...warmProps, hasCommittedSourceSettings: true });
    await waitFor(() => expect(onSettled).toHaveBeenCalledTimes(1));
  });

  it('never calls injectJavaScript when unmounting Stage 1 CaptchaOnlyWebView on Stage 2 transition or modal close, while preserving mounted Turnstile resetTrigger', async () => {
    const { view, runtime } = await renderUnifiedRuntime('nodeseek');
    await openFixtureLogin(runtime, 'nodeseek');
    await waitFor(() => expect(view.getByTestId('inline-turnstile-webview')).toBeTruthy());

    const stage1Record = mockMountedWebViews.get('inline-turnstile-webview');
    expect(stage1Record).toBeDefined();
    const stage1Inject = stage1Record!.injectJavaScript;
    expect(stage1Inject).not.toHaveBeenCalled();

    // Explicit in-place Turnstile reset while mounted still injects the Turnstile reset script.
    const nonce = extractStage1Nonce('inline-turnstile-webview');
    await sendCaptchaEvent('nodeseek', 'turnstile', nonce, { type: 'stage1-status', status: 'slow' });
    await fireEvent.press(view.getByTestId('inline-turnstile-retry-button'));
    await waitFor(() => expect(stage1Inject).toHaveBeenCalledTimes(1));
    expect(stage1Inject).toHaveBeenCalledWith(buildStage1TurnstileResetScript());
    expect(mockInlineStage1MountCount).toBe(1);

    // Clear prior mounted reset call, then transition Stage 1 -> Stage 2: unmount must call injectJavaScript 0 times.
    stage1Inject.mockClear();
    await enterCredentials(view, 'ns_alice', 'ns-secret');
    await sendCaptchaToken('nodeseek', nonce, 'tok-stage1-unmount');
    await fireEvent.press(view.getByTestId('custom-login-submit-button'));
    await waitFor(() => expect(view.queryByTestId('inline-turnstile-webview')).toBeNull());
    await waitForCleanSubmit(view);
    expect(stage1Inject).not.toHaveBeenCalled();

    // Close modal, re-open NodeSeek login, and close modal while Stage 1 Turnstile is mounted: 0 unmount injections.
    await fireEvent.press(view.getByTestId('unified-login-close'));
    await waitFor(() => expect(view.queryByTestId('unified-login-header')).toBeNull());

    await openFixtureLogin(runtime, 'nodeseek');
    await waitFor(() => expect(view.getByTestId('inline-turnstile-webview')).toBeTruthy());
    const closeStage1Inject = mockMountedWebViews.get('inline-turnstile-webview')!.injectJavaScript;
    expect(closeStage1Inject).not.toHaveBeenCalled();

    await fireEvent.press(view.getByTestId('unified-login-close'));
    await waitFor(() => expect(view.queryByTestId('unified-login-header')).toBeNull());
    expect(view.queryByTestId('inline-turnstile-webview')).toBeNull();
    expect(closeStage1Inject).not.toHaveBeenCalled();
  });

  it('ignores renderer failures from a replaced clean submit document', async () => {
    const onResult = jest.fn();
    const request = { site: 'yaohuo' as const, attemptId: 'attempt_first', submitScript: 'true;' };
    const view = await render(
      <CleanAuthSubmitWebView canSubmit={() => true} testID="owned-submit" request={request} onResult={onResult} />
    );
    const previous = mockMountedWebViews.get('owned-submit')!;
    await view.rerender(
      <CleanAuthSubmitWebView
        canSubmit={() => true}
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
  });

  it('guards CaptchaOnlyWebView resetTrigger while mounted and never injects on key swap or unmount', async () => {
    const firstUnmount = jest.fn();
    const secondUnmount = jest.fn();
    const onMount = jest.fn(() => firstUnmount);
    const onSecondMount = jest.fn(() => secondUnmount);
    const onError = jest.fn();
    const renderCaptcha = (overrides: {
      nonce?: string;
      resetTrigger?: number;
      onError?: typeof onError;
      onWebViewMount?: typeof onMount;
    }) => (
      <CaptchaOnlyWebView
        site="nodeseek"
        provider="turnstile"
        nonce={overrides.nonce ?? 'nonce_a10000'}
        theme="light"
        resetTrigger={overrides.resetTrigger ?? 0}
        testID="direct-stage1-webview"
        onToken={jest.fn()}
        onError={overrides.onError}
        onWebViewMount={overrides.onWebViewMount ?? onMount}
      />
    );
    const view = await render(renderCaptcha({ onError }));
    const firstDocument = mockMountedWebViews.get('direct-stage1-webview')!;
    const firstInject = firstDocument.injectJavaScript;
    expect(firstInject).not.toHaveBeenCalled();
    expect(onMount).toHaveBeenCalledTimes(1);

    await view.rerender(renderCaptcha({ resetTrigger: 1 }));
    expect(firstInject).toHaveBeenCalledTimes(1);
    expect(firstInject).toHaveBeenCalledWith(buildStage1TurnstileResetScript());

    // Swapping nonce remounts <WebView key=...>: previous WebView instance receives 0 unmount injectJavaScript calls.
    firstInject.mockClear();
    await view.rerender(
      renderCaptcha({ nonce: 'nonce_b20000', resetTrigger: 1, onError, onWebViewMount: onSecondMount })
    );
    expect(firstInject).not.toHaveBeenCalled();

    const secondInject = mockMountedWebViews.get('direct-stage1-webview')!.injectJavaScript;
    expect(secondInject).not.toBe(firstInject);
    await act(() => (firstDocument.props.onRenderProcessGone as () => void)());
    expect(onError).not.toHaveBeenCalled();
    expect(firstUnmount).toHaveBeenCalledTimes(1);
    expectNoCalls({ secondUnmount, secondInject });

    await view.unmount();
    expect(secondInject).not.toHaveBeenCalled();
    expectCalledOnce({ onMount, onSecondMount, secondUnmount });
  });
});
