import { runLinuxDoLoginProbe } from '../reportLinuxDoWebLogin';
import { checkedAccountSnapshot } from '../../helpers/accountSessions';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, fireEvent, render, waitFor } from '../render';
import { actStart, actAndWait, actResolveAndWait } from '../../helpers/actAndWait';
import { Linking } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as webViewAgent from '@/platform/android/androidWebViewUserAgent';
import * as SecureStore from 'expo-secure-store';
import { linuxDoSnapshot, confirmFixtureAccounts, emptyJsonFetcher, renderUnifiedRuntime } from './loginRuntimeFixture';
import { accountRoute } from './testAccountNavigation';
import {
  createInitialAuthBaseline,
  createUnknownAuthBaseline,
  type InitialAuthBaseline
} from '@/domain/session/customLoginMachine';
import { LOGIN_FORM_ADAPTERS } from '../../../src/features/account/loginFormAdapters';
import { createAccountSessionSnapshot } from '@/domain/session/siteSessionState';
import { CleanAuthSubmitWebView } from '@/features/account/components/CleanAuthSubmitWebView';

import type { useAccountRuntime } from '@/features/account/useAccountRuntime';
import { createSiteAccountViews } from '@/features/more/accountCenter';
import { useAppDeepLinkNavigation, type DiscourseAuthRedirectEvent } from '@/app/useAppDeepLinkNavigation';
import { nativeSecureRandomHex } from '@/platform/android/secureRandom';
import {
  buildNodeSeekCredentialSubmitScript,
  buildNodeSeekTwoFactorSubmitScript,
  buildLinuxDoTwoFactorSubmitScript,
  buildLinuxDoOtpRedeemScript,
  buildYaohuoCredentialSubmitScript,
  buildStage1TurnstileResetScript
} from '../../../src/features/account/customLoginScripts';
import { waitForLinuxDoLoginInitialization } from '../../../src/features/account/linuxDoLoginInitialization';
import {
  clearManagedLoginCookies,
  readManagedCookieHeader,
  setLinuxDoCookieResponseBarrier
} from '@/platform/network/managedCookies';
import { REQUEST_CANCELED_MESSAGE, RequestCanceledError, type Fetcher } from '@/platform/network/request';
import type { CurrentNetworkProxyStatus } from '@/platform/network/useNetworkProxyRuntime';
import { appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import * as accountSessionStore from '@/platform/storage/accountSessionStore';
import { saveAccountSessionSnapshot, savePendingLinuxDoOtpAuth } from '@/platform/storage/accountSessionStore';
import { credentialVault } from '@/platform/storage/credentialVault';

import { hideAndroidKeyboard, showAndroidKeyboard } from '../androidKeyboard';

import { createLoginWebViewFixture } from './loginWebViewFixture';
import { capturePress, layoutEvent } from '../../helpers/nativeEvents';
import { htmlResponse, withResponseUrl } from '../../helpers/jsonResponse';
import { yaohuoLoginWithTurnstile } from '../../helpers/yaohuoLogin';
import { expectExcludes, expectNoCalls } from '../checks';

const {
  views: mockMountedWebViews,
  mount: mockMountWebView,
  emitWebViewMessage,
  extractStage1Nonce,
  extractStage2AttemptId,
  submitFixtureCredentials
} = createLoginWebViewFixture();
const submitWebView = 'stage2-clean-submit-webview';
const logoutWebView = 'site-logout-webview';
const mockWebViewHistory: [event: 'mount' | 'unmount', testID: string][] = [];
let mockLogoutInjectionCount = 0;
let mockStage2InjectedScripts: string[] = [];

function mountCount(testID: string) {
  return mockWebViewHistory.filter(([event, id]) => event === 'mount' && id === testID).length;
}

function expectWebViewHandoff(from: string, to = submitWebView) {
  const events = mockWebViewHistory.filter(([, id]) => id === from || id === to);
  expect(mountCount(to)).toBe(1);
  expect(events.slice(-3)).toEqual([
    ['mount', from],
    ['unmount', from],
    ['mount', to]
  ]);
}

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
      if (testID === submitWebView) mockStage2InjectedScripts.push(script);
      if (testID === logoutWebView) mockLogoutInjectionCount += 1;
    },
    onMountLayout: (testID) => {
      mockWebViewHistory.push(['mount', testID]);
      return () => {
        mockWebViewHistory.push(['unmount', testID]);
      };
    },
    onLayoutSync: (testID, record) => mockMountWebView(testID, record)
  })
);

jest.mock('@/platform/network/managedCookies', () => ({
  ...jest.requireActual<typeof import('@/platform/network/managedCookies')>('@/platform/network/managedCookies'),
  setLinuxDoCookieResponseBarrier: jest.fn(async () => undefined),
  setLinuxDoMediaRecheck: jest.fn(async () => undefined),
  clearManagedLoginCookies: jest.fn(async () => true),
  readManagedCookieHeader: jest.fn(async () => ({ status: 'ok', header: '_t=tok; _rt=ref' }))
}));

jest.mock('../../../src/features/account/linuxDoLoginInitialization', () => ({
  ...jest.requireActual<typeof import('../../../src/features/account/linuxDoLoginInitialization')>(
    '../../../src/features/account/linuxDoLoginInitialization'
  ),
  waitForLinuxDoLoginInitialization: jest.fn(async () => true)
}));

jest.mock('@/platform/android/secureRandom', () => ({
  nativeSecureRandomHex: jest.fn()
}));

const VALID_HEX_OTP = '0123456789abcdef0123456789abcdef';
const VALID_PEM = '-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A\n-----END PUBLIC KEY-----';
const { waitForLinuxDoLoginInitialization: waitForActualLinuxDoInitialization } = jest.requireActual<
  typeof import('../../../src/features/account/linuxDoLoginInitialization')
>('../../../src/features/account/linuxDoLoginInitialization');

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

async function renderSignedInRuntime(...args: Parameters<typeof renderUnifiedRuntime>) {
  const ui = await renderUnifiedRuntime(...args);
  await confirmFixtureAccounts(ui.runtime, args[0]);
  return ui;
}

const seedLinuxDo = () => saveAccountSessionSnapshot(linuxDoSnapshot());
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

function openNodeSeekFromCenter(runtime: LoginFixture['runtime']) {
  const entry = createSiteAccountViews(
    runtime().read.accountSessionViewModels,
    runtime().center.credentials.credentialSummaries
  ).find((item) => item.site === 'nodeseek')?.primaryCommand;
  if (!entry) throw new Error('Missing NodeSeek account action');
  return sendCenterCommand(runtime, entry);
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
  return waitFor(() => expect(view.getByTestId(submitWebView, { includeHiddenElements: true })).toBeTruthy());
}

function sendSubmitReady(site: LoginSite, attemptId: string, testID = submitWebView) {
  return act(async () => {
    emitWebViewMessage(testID, loginOrigins[site], { type: 'stage2-ready', site, attemptId });
  });
}

function sendSubmitResult(site: LoginSite, attemptId: string, result: Record<string, unknown>, testID = submitWebView) {
  return act(async () => {
    emitWebViewMessage(testID, loginOrigins[site], { type: 'stage2-result', site, attemptId, ...result });
  });
}

function sendLogoutResult(
  site: LoginSite,
  result: Record<string, unknown>,
  attemptId = extractStage2AttemptId(logoutWebView)
) {
  return sendSubmitResult(site, attemptId, result, logoutWebView);
}

function linuxDoSecondFactorChallenge() {
  return {
    outcome: 'require-2fa',
    reason: 'invalid_second_factor',
    totpEnabled: true,
    hCaptchaTempExpiresAt: Date.now() + 90000
  };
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
  testID = 'login-webview',
  readyBeforeLoadEnd = false
) {
  const webView = view.getByTestId(testID, { includeHiddenElements: true });
  const url = 'https://linux.do' + path;
  const scripts = mockMountedWebViews.get(testID)!.injectJavaScript.mock.calls;
  const first = scripts.length;
  await fireEvent(webView, 'mainFrameLoadStart', { nativeEvent: { url } });
  if (readyBeforeLoadEnd) {
    await fireEvent(webView, 'message', { nativeEvent: { url, data: 'linuxdo-session-document-ready' } });
  } else await fireEvent(webView, 'loadEnd', { nativeEvent: { url } });
  expect(scripts).toHaveLength(first + 1);
  const page = runLinuxDoLoginProbe(scripts[first]![0], url, status, hasSessionInitialization);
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
  mockWebViewHistory.length = 0;
  mockLogoutInjectionCount = 0;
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

  it('retries a rejected login handoff in the modal without reporting a failed account probe', async () => {
    await seedAnonymousAccount('linuxdo');
    const probe = jest.fn<Fetcher>(async () => linuxDoUserJson({ id: 9, username: 'bob' }));
    const ui = await renderUnifiedRuntime('linuxdo', probe);
    const finish = await submitFixtureLogin('linuxdo', ui, 'bob');
    jest.mocked(setLinuxDoCookieResponseBarrier).mockRejectedValueOnce(new Error('交接失败测试'));
    await finish({ outcome: 'discourse-session', userId: '9', username: 'bob' });

    await ui.view.findByText('暂时无法确认登录状态：交接失败测试');
    expect(ui.runtime().read.accountSessionViewModels.linuxdo.lastError).toBeUndefined();
    expect(probe).not.toHaveBeenCalled();
    expect(canReadPrivate(ui.runtime, 'linuxdo', 'linuxdo:bob')).toBe(false);
    await fireEvent.press(ui.view.getByRole('button', { name: '重新核对当前账号' }));
    await waitFor(() => expect(canReadPrivate(ui.runtime, 'linuxdo', 'linuxdo:bob')).toBe(true));
    expect(probe).toHaveBeenCalledTimes(1);
    expect(mountCount(submitWebView)).toBe(1);
  });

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
        expect((await loadSnapshot('linuxdo'))?.handoffPending).toBe('choice');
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
      expect(waitForLinuxDoLoginInitialization).not.toHaveBeenCalled();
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
    expect((await loadSnapshot('linuxdo'))?.handoffPending).toBe('choice');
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
      // Consumers may display the account, but cannot start private reads until the login finishes.
      expect(runtime().read.accountSessionViewModels[site]).toMatchObject({
        currentUser: { username: 'alice' },
        hasConfirmedAccount: false
      });
      expect(canReadPrivate(runtime, site, 'linuxdo:alice')).toBe(false);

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
    'observed logout then backed out',
    'observed logout then reopened',
    'restarted login',
    'existing session'
  ] as const)('closes the site login WebView with an unfinished page probe after %s', async (entry) => {
    const site = 'linuxdo';
    const existingSession = entry === 'existing session';
    await (entry === 'anonymous' ? seedAnonymousAccount(site) : seedLinuxDo());
    const probe = jest.fn(async () =>
      linuxDoUserJson(existingSession ? { id: 'alice', username: 'alice' } : { id: '9', username: 'bob' })
    );
    const ui = await renderUnifiedRuntime(site, probe);
    if (entry !== 'anonymous') await confirmFixtureAccounts(ui.runtime, site);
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
    const observedLogout = entry.startsWith('observed logout');
    if (observedLogout) await reportLinuxDoLoginPage(view, '/login', 'logged-out');
    await reportLinuxDoLoginPage(view, '/latest', 'logged-in');
    if (observedLogout) {
      await fireEvent.press(view.getByTestId('unified-login-back'));
      if (entry === 'observed logout then reopened') {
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
      const ui = await renderSignedInRuntime('linuxdo', probe);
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

  it.each(['github-oauth', 'session-init'] as const)(
    'requires fresh page evidence after the network remounts the same %s attempt',
    async (entry) => {
      await seedAnonymousAccount('linuxdo');
      const probe = jest.fn<Fetcher>(async () => linuxDoUserJson({ id: 9, username: 'bob' }));
      const ui = await renderUnifiedRuntime('linuxdo', probe);
      const proof = await readManagedCookieHeader('https://linux.do/');
      const pending = Promise.withResolvers<typeof proof>();
      const readProof = jest.fn(() => pending.promise);
      const id = entry === 'github-oauth' ? 'login-webview' : 'linuxdo-session-init-webview';
      jest.mocked(waitForLinuxDoLoginInitialization).mockImplementation(waitForActualLinuxDoInitialization);
      try {
        if (entry === 'github-oauth') await openLoginMethod(ui, 'linuxdo', entry);
        else {
          const finish = await submitFixtureLogin('linuxdo', ui, 'bob');
          await finish({ outcome: 'discourse-session', userId: '9', username: 'bob' });
        }
        jest.mocked(readManagedCookieHeader).mockImplementationOnce(readProof);
        await reportLinuxDoLoginPage(ui.view, '/latest', 'logged-in', true, id);
        await waitFor(() => expect(readProof).toHaveBeenCalledTimes(1));
        await ui.rerender({ webViewBlockMessage: '网络切换中' });
        expect(ui.view.queryByTestId(id, { includeHiddenElements: true })).toBeNull();
        await ui.rerender({ webViewBlockMessage: '' });
        await ui.view.findByTestId(id, { includeHiddenElements: true });
        expect(mountCount(id)).toBe(2);
        await actResolveAndWait(pending, () => pending.promise, proof);
        expect(probe).not.toHaveBeenCalled();
        await reportLinuxDoLoginPage(ui.view, '/latest', 'logged-in', true, id);
        await waitFor(() => expect(probe).toHaveBeenCalledTimes(1));
      } finally {
        pending.resolve(proof);
      }
    }
  );

  it('holds the handoff when GitHub OAuth is closed while the native Cookie proof is pending', async () => {
    await seedLinuxDo();
    const cookies = Promise.withResolvers<{ status: 'ok'; header: string }>();
    const proof = { status: 'ok' as const, header: '_t=tok; _rt=ref' };
    const readProof = jest.fn(() => cookies.promise);
    const probe = jest.fn<Fetcher>(async () => linuxDoUserJson({ id: 9, username: 'bob' }));
    const ui = await renderUnifiedRuntime('linuxdo', probe);
    try {
      await openLoginMethod(ui, 'linuxdo', 'github-oauth');
      jest.mocked(readManagedCookieHeader).mockImplementationOnce(readProof);
      await reportLinuxDoLoginPage(ui.view, '/latest', 'logged-in', true);
      expect(readProof).toHaveBeenCalledTimes(1);
      await fireEvent.press(ui.view.getByTestId('unified-login-close'));
      await actResolveAndWait(cookies, () => cookies.promise, proof);

      expect(probe).not.toHaveBeenCalled();
      expect(ui.runtime().read.accountSessionViewModels.linuxdo.hasConfirmedAccount).toBe(false);
      expect((await loadSnapshot('linuxdo'))?.handoffPending).toBe('choice');
    } finally {
      cookies.resolve(proof);
    }
  });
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
      await view.findByTestId('inline-turnstile-webview');
      const viewport = view.getByTestId('unified-login-header').parent!;
      await fireEvent(viewport, 'layout', layoutEvent(400, 752, 24));
      await enterCredentials(view, 'alice', 'fixture');
      await fireEvent.press(view.getByTestId('custom-login-secret-toggle'));
      for (const top of [500, 460]) {
        await showAndroidKeyboard(top);
        expect(viewport).toHaveStyle({ paddingBottom: 776 - top });
        await hideAndroidKeyboard();
        expect(mountCount('inline-turnstile-webview')).toBe(1);
        expect(view.getByTestId('inline-turnstile-webview')).toBeTruthy();
        const secret = view.getByTestId('custom-login-secret-input');
        expect(view.getByTestId('custom-login-account-input').props.value).toBe('alice');
        expect(secret.props.value).toBe('fixture');
        expect(secret.props.secureTextEntry).toBe(false);
        expect(viewport).toHaveStyle({ paddingBottom: 0 });
      }
    }
  );

  it('keeps the second factor input and one-time code hint after keyboard dismissal', async () => {
    const ui = await renderUnifiedRuntime('linuxdo');
    const finish = await submitFixtureLogin('linuxdo', ui);
    await finish(linuxDoSecondFactorChallenge());
    const code = await ui.view.findByTestId('two-factor-code-input');
    await showAndroidKeyboard(500);
    await fireEvent.changeText(code, '123');
    await hideAndroidKeyboard();
    expect(ui.view.getByTestId('two-factor-code-input').props).toMatchObject({
      value: '123',
      autoComplete: 'one-time-code'
    });
  });
});

describe('Explicit login submission', () => {
  async function beginSavedCredentialFill() {
    const { readForFill, credential } = spySavedNodeSeekCredential('saved-secret');
    const vault = Promise.withResolvers<typeof credential>();
    readForFill.mockReturnValueOnce(vault.promise);
    const { view, runtime, notify } = await renderUnifiedRuntime('nodeseek', unusedFetcher);
    await openFixtureLogin(runtime, 'nodeseek');
    await view.findByTestId('inline-turnstile-webview');
    await enterCredentials(view, 'manual-user', 'manual-secret');
    await sendCaptchaToken('nodeseek', extractStage1Nonce('inline-turnstile-webview'), 'turnstile-tok-123');
    const submit = () => view.getByTestId('custom-login-submit-button');
    await fireEvent.press(view.getByTestId('fill-saved-credential-button'));
    expect(readForFill).toHaveBeenCalledTimes(1);
    return { view, notify, submit, vault, credential };
  }

  it.each(['account', 'secret'] as const)(
    'keeps the displayed pair when editing %s after a fill resolves before the form updates (LIVE-ACCOUNT-02)',
    async (field) => {
      const { view, notify, submit, vault, credential } = await beginSavedCredentialFill();
      const account = () => view.getByTestId('custom-login-account-input');
      const secret = () => view.getByTestId('custom-login-secret-input');
      await act(async () => {
        vault.resolve(credential);
        await vault.promise;
        expect(account().props.value).toBe('manual-user');
        expect(secret().props.value).toBe('manual-secret');
        expect(submit()).toBeDisabled();
        if (field !== 'secret') await fireEvent.changeText(account(), 'edited-user');
        if (field !== 'account') await fireEvent.changeText(secret(), 'edited-secret');
      });
      expect(mountCount(submitWebView)).toBe(0);
      await fireEvent.press(submit());
      await waitForCleanSubmit(view);
      const attemptId = extractStage2AttemptId();
      await sendSubmitReady('nodeseek', attemptId);
      expect(mockStage2InjectedScripts).toEqual([
        buildNodeSeekCredentialSubmitScript(
          attemptId,
          field === 'secret' ? 'manual-user' : 'edited-user',
          field === 'account' ? 'manual-secret' : 'edited-secret',
          'turnstile-tok-123'
        )
      ]);
      expect(notify).not.toHaveBeenCalledWith(expect.stringContaining('已填入保存的登录信息'));
    }
  );

  it.each(['finish', 'edit', 'switch'] as const)(
    'keeps credentials paired when a saved fill is pending and the user chooses to %s (LIVE-ACCOUNT-02)',
    async (action) => {
      const { view, submit, vault, credential } = await beginSavedCredentialFill();
      await fireEvent.press(submit());
      expect(mountCount(submitWebView)).toBe(0);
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
        expect(mountCount(submitWebView)).toBe(0);
        await fireEvent.press(submit());
        await waitForCleanSubmit(view);
      }
      const attemptId = extractStage2AttemptId();
      await sendSubmitReady('nodeseek', attemptId);
      const saved = action === 'finish';
      expect(mockStage2InjectedScripts).toEqual([
        buildNodeSeekCredentialSubmitScript(
          attemptId,
          saved ? 'ns_alice' : 'manual-user',
          saved ? 'saved-secret' : 'edited-secret',
          'turnstile-tok-123'
        )
      ]);
    }
  );

  function expectNoLoginPosts(requests: Parameters<Fetcher>[]) {
    expect(requests.filter(([, init]) => init?.method?.toUpperCase() === 'POST').map(([url]) => url)).toEqual([]);
  }

  it('fills native NodeSeek credentials without submitting and emits 0 login POSTs when inline Turnstile completes (LIVE-ACCOUNT-02)', async () => {
    const { readForFill } = spySavedNodeSeekCredential('top-secret-fixture');
    const fetcher = jest.fn<Fetcher>(async () => new Response(`<html>${nodeSeekAccountHtml('42', 'ns_alice')}</html>`));

    const { view, runtime, notify } = await renderUnifiedRuntime('nodeseek', fetcher);
    await waitFor(() => expect(runtime().center.credentials.credentialSummaries.nodeseek.hasCredential).toBe(true));
    await openNodeSeekFromCenter(runtime);
    await waitFor(() => expect(view.getByTestId('inline-turnstile-webview')).toBeTruthy());
    expect(readForFill).not.toHaveBeenCalled();
    expect(view.getByTestId('custom-login-account-input').props.value).toBe('');
    expect(view.getByTestId('custom-login-secret-input').props.value).toBe('');

    await fireEvent.press(view.getByTestId('fill-saved-credential-button'));
    await waitFor(() => {
      expect(view.getByTestId('custom-login-account-input').props.value).toBe('ns_alice');
      expect(view.getByTestId('custom-login-secret-input').props.value).toBe('top-secret-fixture');
    });
    expect(readForFill).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('已填入保存的登录信息'));

    expectNoLoginPosts(fetcher.mock.calls);
    const stage1Html = getWebViewHtml('inline-turnstile-webview');
    expectExcludes(stage1Html, 'top-secret-fixture', 'ns_alice');

    const nonce = extractStage1Nonce('inline-turnstile-webview');
    await sendCaptchaToken('nodeseek', nonce, 'turnstile-tok-123');

    expectNoLoginPosts(fetcher.mock.calls);
    expect(mountCount(submitWebView)).toBe(0);
    expect(mockStage2InjectedScripts).toHaveLength(0);
    expect(view.queryByTestId(submitWebView, { includeHiddenElements: true })).toBeNull();
    expect(view.getByTestId('inline-turnstile-webview')).toBeTruthy();

    await fireEvent.press(view.getByTestId('custom-login-submit-button'));
    await waitFor(() => expect(view.queryByTestId('inline-turnstile-webview')).toBeNull());
    await waitForCleanSubmit(view);
    expectWebViewHandoff('inline-turnstile-webview');

    const attemptId = extractStage2AttemptId();
    await sendSubmitReady('nodeseek', attemptId);
    expect(mockStage2InjectedScripts).toEqual([
      buildNodeSeekCredentialSubmitScript(attemptId, 'ns_alice', 'top-secret-fixture', 'turnstile-tok-123')
    ]);
  });

  it('handles Yaohuo Aliyun V3 userDismiss cleanly, then unmounts Stage 1 on success(param) + hide() and displays waiting-for-site status while Stage 2 runs', async () => {
    const fetcher = jest.fn<Fetcher>(async () => new Response(yaohuoAccountHtml('7', 'yh_alice')));
    const { view, runtime } = await renderUnifiedRuntime('yaohuo', fetcher);
    await sendCenterCommand(runtime, { type: 'open-login-with-fill', site: 'yaohuo' });
    await waitFor(() => expect(view.getByTestId('custom-login-form-view')).toBeTruthy());

    await fireEvent.press(view.getByText('阿里云'));
    await waitFor(() => expect(view.getByTestId('yaohuo-captcha-status-aliyun')).toBeTruthy());
    await enterCredentials(view, 'yh_alice', 'yh-secret');

    await fireEvent.press(view.getByTestId('custom-login-submit-button'));
    await waitFor(() => expect(view.getByTestId('popup-stage1-webview-aliyun')).toBeTruthy());
    expect(mountCount(submitWebView)).toBe(0);
    expect(view.getByTestId('custom-login-form-view', { includeHiddenElements: true })).toBeTruthy();
    expect(view.queryByTestId('custom-login-form-view')).toBeNull();

    const firstNonce = extractStage1Nonce('popup-stage1-webview-aliyun');
    await fireEvent.press(view.getByRole('button', { name: '全屏显示验证码' }));
    expect(view.getByRole('button', { name: '收起验证码' })).toBeTruthy();
    await fireEvent.press(view.getByRole('button', { name: '收起验证码' }));
    expect(view.getByRole('button', { name: '全屏显示验证码' })).toBeTruthy();

    expect(getWebViewHtml('popup-stage1-webview-aliyun')).not.toContain('yh-secret');
    expect(mountCount('popup-stage1-webview-aliyun')).toBe(1);
    await sendCaptchaEvent('yaohuo', 'aliyun', firstNonce, { type: 'stage1-close', reason: 'userDismiss' });
    await waitFor(() => expect(view.getByTestId('custom-login-form-view')).toBeTruthy());
    expect(view.queryByTestId('custom-login-notice')).toBeNull();
    expect(mountCount(submitWebView)).toBe(0);

    await fireEvent.press(view.getByTestId('custom-login-submit-button'));
    await waitFor(() => expect(view.getByTestId('popup-stage1-webview-aliyun')).toBeTruthy());
    const secondNonce = extractStage1Nonce('popup-stage1-webview-aliyun');
    const captchaVerifyParam = '{"scene":"1nbwpa1e","token":"v3-ok"}';
    await sendCaptchaEvent('yaohuo', 'aliyun', secondNonce, { type: 'stage1-token', captchaVerifyParam });

    await waitFor(() => expect(view.queryByTestId('popup-stage1-webview-aliyun')).toBeNull());
    expect(view.getByText('已取得验证参数，正在等待站点确认…')).toBeTruthy();
    await waitForCleanSubmit(view);
    expectWebViewHandoff('popup-stage1-webview-aliyun');
    const attemptId = extractStage2AttemptId();
    await sendSubmitReady('yaohuo', attemptId);
    expect(mockStage2InjectedScripts).toEqual([
      buildYaohuoCredentialSubmitScript(attemptId, 'yh_alice', 'yh-secret', 'aliyun', {
        provider: 'aliyun',
        captchaVerifyParam,
        obtainedAt: 0
      })
    ]);
  });

  it('keeps Yaohuo inline Cloudflare Turnstile at 0 POSTs until explicit submit and supports EngageLab popup Stage 1 -> Stage 2', async () => {
    const fetcher = jest.fn<Fetcher>(async () => new Response(yaohuoAccountHtml('7', 'yh_alice')));
    const { view, runtime } = await renderUnifiedRuntime('yaohuo', fetcher);
    await sendCenterCommand(runtime, { type: 'open-login-with-fill', site: 'yaohuo' });
    await waitFor(() => expect(view.getByTestId('inline-turnstile-webview')).toBeTruthy());
    await enterCredentials(view, 'yh_alice', 'yh-secret');
    expectNoLoginPosts(fetcher.mock.calls);

    const cfNonce = extractStage1Nonce('inline-turnstile-webview');
    await sendCaptchaToken('yaohuo', cfNonce, 'yh-cf-tok');
    expectNoLoginPosts(fetcher.mock.calls);
    expect(mountCount(submitWebView)).toBe(0);
    expect(mockStage2InjectedScripts).toHaveLength(0);

    await fireEvent.press(view.getByText('EngageLab'));
    await waitFor(() => expect(view.getByTestId('yaohuo-captcha-status-engagelab')).toBeTruthy());
    await fireEvent.press(view.getByTestId('custom-login-submit-button'));
    await waitFor(() => expect(view.getByTestId('popup-stage1-webview-engagelab')).toBeTruthy());

    expect(getWebViewHtml('popup-stage1-webview-engagelab')).not.toContain('yh-secret');

    const elNonce = extractStage1Nonce('popup-stage1-webview-engagelab');
    const payload = {
      lotNumber: 'lot-1',
      captchaOutput: 'out-1',
      passToken: 'pass-1',
      genTime: '1700000000'
    };
    await sendCaptchaEvent('yaohuo', 'engagelab', elNonce, { type: 'stage1-token', ...payload });
    await waitFor(() => expect(view.queryByTestId('popup-stage1-webview-engagelab')).toBeNull());
    await waitForCleanSubmit(view);
    expectWebViewHandoff('popup-stage1-webview-engagelab');
    const attemptId = extractStage2AttemptId();
    await sendSubmitReady('yaohuo', attemptId);
    expect(mockStage2InjectedScripts).toEqual([
      buildYaohuoCredentialSubmitScript(attemptId, 'yh_alice', 'yh-secret', 'engagelab', {
        provider: 'engagelab',
        ...payload,
        obtainedAt: 0
      })
    ]);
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
    'retires the old %s read and write tickets only on confirmed reauthentication (ACCOUNT-01)',
    async (site) => {
      await seedSiteAccount(site, site === 'linuxdo' ? 'alice' : '7', 'alice');
      const fetcher = jest.fn<Fetcher>(async () => siteAccountResponse(site));
      const ui = await renderSignedInRuntime(site, fetcher);
      const { view, runtime } = ui;
      const ticket = await runtime().write.ensureWritableSession(site);
      const plan = runtime().read.readGateway.getReadPlan(site, 'feed');
      const key = forumQueryKeys.feed(plan);
      const firstPage = { pages: [{ items: [], errors: {} }], pageParams: [{ page: 1 }] };
      appQueryClient.setQueryData(key, firstPage);
      await sendCenterCommand(runtime, { type: 'check-site', site });
      expect(runtime().write.isWritableSessionTicketCurrent(ticket)).toBe(true);

      await openFixtureLogin(runtime, site);
      await view.findByTestId('custom-login-account-input');
      await fireEvent.press(view.getByTestId('unified-login-close'));
      await waitFor(() => expect(runtime().write.isWritableSessionTicketCurrent(ticket)).toBe(true));
      expect(appQueryClient.getQueryData(key)).toEqual(firstPage);

      const submit = await submitFixtureLogin(site, ui, site === 'yaohuo' ? '7' : 'alice');
      await submit(
        site === 'linuxdo'
          ? { outcome: 'discourse-session', userId: '7', username: 'alice' }
          : { outcome: 'credential-submit' }
      );
      await waitFor(() => expect(view.queryByTestId('unified-login-header')).toBeNull());
      expect(runtime().write.isWritableSessionTicketCurrent(ticket)).toBe(false);
      expect(appQueryClient.getQueryData(key)).toBeUndefined();
      fetcher.mockClear();
      await act(async () => runtime().write.onSessionExpired(site, ticket.sessionEpoch));
      await expect(runtime().write.ensureWritableSession(site)).resolves.toEqual({
        ...ticket,
        sessionEpoch: ticket.sessionEpoch + 1
      });
      await expect(runtime().read.readGateway.getFeed({ source: site }, { plan })).rejects.toBeInstanceOf(
        RequestCanceledError
      );
      expect(fetcher).not.toHaveBeenCalled();
    }
  );

  it('discards delayed form actions after reopening the same site (ACCOUNT-02)', async () => {
    const { view, runtime } = await renderUnifiedRuntime('nodeseek');
    await openFixtureLogin(runtime, 'nodeseek');
    await view.findByTestId('inline-turnstile-webview');
    await enterCredentials(view, 'previous');
    const previous = runtime().hosts.element.props.customLogin!;
    await fireEvent.press(view.getByTestId('unified-login-close'));
    await openFixtureLogin(runtime, 'nodeseek');
    await view.findByTestId('inline-turnstile-webview');
    await enterCredentials(view, 'current');
    await act(async () => {
      previous.onStage1Token({ provider: 'turnstile', token: 'expired-visit', obtainedAt: Date.now() });
      previous.onSubmitForm();
    });
    expect(view.getByTestId('custom-login-submit-button')).toBeDisabled();
    expect(mountCount(submitWebView)).toBe(0);
    await sendCaptchaToken('nodeseek', extractStage1Nonce('inline-turnstile-webview'), 'current-visit');
    await fireEvent.press(view.getByTestId('custom-login-submit-button'));
    await waitForCleanSubmit(view);
    const attemptId = extractStage2AttemptId();
    await sendSubmitReady('nodeseek', attemptId);
    await sendSubmitReady('nodeseek', attemptId);
    expect(mockStage2InjectedScripts).toHaveLength(1);
  });

  it.each([
    ['clear', 'reopen'],
    ['check', 'reopen'],
    ['refresh', 'reopen'],
    ['clear', 'switch'],
    ['clear', 'reload'],
    ['clear', 'network'],
    ['check', 'network']
  ] as const)(
    'discards a delayed %s button from the previous site login document after %s',
    async (action, replacement) => {
      const fetcher = jest.fn<Fetcher>(async () => siteAccountResponse('nodeseek'));
      const ui = await renderUnifiedRuntime('nodeseek', fetcher, { visibleContentSources: ['nodeseek', 'yaohuo'] });
      const { view } = ui;
      await openLoginMethod(ui, 'nodeseek');
      const tap = capturePress(view.getByTestId(`site-login-webview-${action}-button`));
      const refresh = () => fireEvent.press(view.getByTestId('site-login-webview-refresh-button'));
      if (replacement === 'reload') await refresh();
      else if (replacement === 'network') {
        await ui.rerender({ webViewBlockMessage: '网络切换中' });
        expect(view.queryByTestId('login-webview')).toBeNull();
        await ui.rerender({ webViewBlockMessage: '' });
        await view.findByTestId('login-webview');
      } else {
        await fireEvent.press(view.getByTestId('unified-login-close'));
        await openLoginMethod(ui, replacement === 'switch' ? 'yaohuo' : 'nodeseek');
      }
      const mounts = mountCount('login-webview');
      fetcher.mockClear();
      const clear = jest.mocked(clearManagedLoginCookies).mockClear();
      await act(async () => tap());
      expectNoCalls({ clear, fetcher });
      expect(mountCount('login-webview')).toBe(mounts);
      await refresh();
      expect(mountCount('login-webview')).toBe(mounts + 1);
    }
  );

  it.each(['github-oauth', 'browser-otp'])('ignores a delayed %s launch from a closed login form', async (method) => {
    const openBrowserUrl = jest.fn(async () => ({ type: 'opened' }));
    const { view, runtime } = await renderUnifiedRuntime('linuxdo', emptyJsonFetcher, { openBrowserUrl });
    await openFixtureLogin(runtime, 'linuxdo');
    const launch = capturePress(await view.findByTestId(`login-method-${method}`));
    await fireEvent.press(view.getByTestId('unified-login-close'));
    await openFixtureLogin(runtime, 'linuxdo');
    await view.findByTestId('custom-login-form-view');
    await act(async () => launch());
    expect(openBrowserUrl).not.toHaveBeenCalled();
    expect(view.getByTestId('custom-login-form-view')).toBeTruthy();
  });

  it('honors the login close button when its opening changes steps before the event arrives', async () => {
    const ui = await renderUnifiedRuntime('nodeseek');
    const { view, runtime } = ui;
    await openFixtureLogin(runtime, 'nodeseek');
    const close = capturePress(await view.findByTestId('unified-login-close'));
    await fireEvent.press(await view.findByTestId('login-method-site-webview'));
    await act(async () => close());
    expect(view.queryByTestId('unified-login-header')).toBeNull();
    await openLoginMethod(ui, 'nodeseek');
    await act(async () => close());
    expect(view.getByTestId('unified-login-site-webview')).toBeTruthy();
    const back = capturePress(view.getByTestId('unified-login-back'));
    await fireEvent.press(view.getByTestId('site-login-webview-refresh-button'));
    await act(async () => back());
    expect(view.getByTestId('custom-login-form-view')).toBeTruthy();
  });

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
      expect(mountCount(submitWebView)).toBe(1);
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
      expect(mountCount(submitWebView)).toBe(1);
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
      expect(mockMountedWebViews.has(submitWebView)).toBe(false);
      const clock = jest.spyOn(Date, 'now').mockReturnValue(now + (expired ? 130000 : 10000));
      try {
        await fireEvent.press(ui.view.getByTestId('account-verification-continue'));
      } finally {
        clock.mockRestore();
      }
      expect(mockMountedWebViews.has('popup-stage1-webview-hcaptcha')).toBe(false);
      if (expired) {
        expect(mockMountedWebViews.has(submitWebView)).toBe(false);
        expect(ui.view.getByTestId('custom-login-account-input').props.value).toBe('alice');
      } else expect(extractStage2AttemptId()).not.toBe(firstAttempt);
    }
  );

  it('rechecks an inline captcha when the submission page becomes ready', async () => {
    const ui = await renderUnifiedRuntime('nodeseek');
    await openFixtureLogin(ui.runtime, 'nodeseek');
    await enterCredentials(ui.view, 'alice');
    const now = Date.now();
    await sendCaptchaToken('nodeseek', extractStage1Nonce('inline-turnstile-webview'), 'valid-at-click');
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now + 269000);
    try {
      await fireEvent.press(ui.view.getByTestId('custom-login-submit-button'));
      await waitForCleanSubmit(ui.view);
      const attempt = extractStage2AttemptId();
      clock.mockReturnValue(now + 271000);
      await sendSubmitReady('nodeseek', attempt);
      expect(mockStage2InjectedScripts).toHaveLength(0);
      expect(ui.view.getByTestId('custom-login-account-input').props.value).toBe('alice');
      expect(ui.view.getByText(/上次人机验证已过期/)).toBeTruthy();
    } finally {
      clock.mockRestore();
    }
  });

  it.each([false, true])(
    'keeps the second factor input after a blocked preflight only while valid (expired: %s)',
    async (expired) => {
      const ui = await renderUnifiedRuntime('linuxdo');
      const finish = await submitFixtureLogin('linuxdo', ui);
      await finish(linuxDoSecondFactorChallenge());
      await fireEvent.changeText(ui.view.getByTestId('two-factor-code-input'), '123456');
      await fireEvent.press(ui.view.getByTestId('two-factor-submit-button'));
      await sendSubmitResult('linuxdo', extractStage2AttemptId(), {
        outcome: 'redirect-site-login',
        reason: 'cf-challenge',
        writeSent: false,
        captchaUnused: true
      });
      const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + (expired ? 100000 : 1000));
      try {
        await fireEvent.press(ui.view.getByTestId('account-verification-continue'));
      } finally {
        clock.mockRestore();
      }
      if (expired) {
        expect(ui.view.getByTestId('custom-login-account-input').props.value).toBe('alice');
        const finishAgain = await submitFixtureCredentials('linuxdo', ui.view, 'alice');
        await finishAgain(linuxDoSecondFactorChallenge());
      }
      expect(ui.view.getByTestId('two-factor-code-input').props.value).toBe(expired ? '' : '123456');
      expect(mockMountedWebViews.has(submitWebView)).toBe(false);
      expect(mockMountedWebViews.has('popup-stage1-webview-hcaptcha')).toBe(false);
    }
  );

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
      expect(mockMountedWebViews.has(submitWebView)).toBe(false);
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

  it.each([
    ['linuxdo', 'site-webview'],
    ['linuxdo', 'github-oauth'],
    ['nodeseek', 'site-webview'],
    ['yaohuo', 'site-webview']
  ] as const)('routes only the first-party origin of %s %s through DoH', async (site, method) => {
    await seedAnonymousAccount(site);
    const ui = await renderUnifiedRuntime(site, emptyJsonFetcher, {
      encryptedDns: true,
      readCurrentNetworkProxyStatus: () => ({ mode: 'doh', applyKind: 'applied', blockMessage: '' })
    });
    const page = (await openLoginMethod(ui, site, method)).props;
    expect(page.androidAppRequestMode).toBe('document');
    expect(page.androidAppRequestOrigin).toBe(loginOrigins[site]);
    expect(page.androidNavigationAllowedOrigins).toBeUndefined();
    expect(new URL(page.source.uri).origin).toBe(loginOrigins[site]);
    if (method === 'github-oauth') {
      expect(page.source.uri).toBe('https://linux.do/auth/github');
      expect(page.onShouldStartLoadWithRequest({ url: 'https://github.com/login' })).toBe(true);
      expect(page.onShouldStartLoadWithRequest({ url: 'https://github.com.example.org/login' })).toBe(false);
    }
  });

  it.each([true, false])(
    'routes in-app password submission and the new session page together (DoH=%s)',
    async (encryptedDns) => {
      await seedAnonymousAccount('linuxdo');
      const getIdentity = jest.fn<Fetcher>(async () => linuxDoUserJson({ id: '9', username: 'alice' }));
      const ui = await renderUnifiedRuntime('linuxdo', getIdentity, {
        encryptedDns,
        readCurrentNetworkProxyStatus: () => ({
          mode: encryptedDns ? 'doh' : 'system',
          applyKind: 'applied',
          blockMessage: ''
        })
      });
      getIdentity.mockClear();
      const finish = await submitFixtureLogin('linuxdo', ui);
      const submit = mockMountedWebViews.get(submitWebView)!.props;
      expect(submit.androidBlockAllMainFrameNavigations).toBe(true);
      expect(submit.androidNavigationAllowedOrigins).toEqual(['https://linux.do']);
      expect(submit.androidAppRequestMode).toBe(encryptedDns ? 'submit' : undefined);
      await sendSubmitReady('linuxdo', extractStage2AttemptId());
      await sendSubmitReady('linuxdo', extractStage2AttemptId());
      jest.mocked(waitForLinuxDoLoginInitialization).mockImplementationOnce(waitForActualLinuxDoInitialization);
      jest.mocked(readManagedCookieHeader).mockResolvedValue({ status: 'ok', header: '_t=fixture; _rt=fixture' });
      await finish({ outcome: 'discourse-session', userId: '9', username: 'alice' });
      expect(mockStage2InjectedScripts).toHaveLength(1);
      const page = mockMountedWebViews.get('linuxdo-session-init-webview')!.props;
      expect(page.androidAppRequestMode).toBe(encryptedDns ? 'document' : undefined);
      if (encryptedDns) expect(page.androidNavigationAllowedOrigins).toEqual(['https://linux.do']);
      expect(getIdentity).not.toHaveBeenCalled();
      await reportLinuxDoLoginPage(ui.view, '/latest', 'logged-in', true, 'linuxdo-session-init-webview', encryptedDns);
      await waitFor(() => expect(ui.runtime().read.accountSessionViewModels.linuxdo.hasConfirmedAccount).toBe(true));
      expect(mockStage2InjectedScripts).toHaveLength(1);
      expect(getIdentity).toHaveBeenCalledTimes(1);
    }
  );

  async function renderLoginChallenge(site: LoginSite) {
    const ui = await renderUnifiedRuntime(site);
    const finish = await submitFixtureLogin(site, ui);
    await finish({ outcome: 'redirect-site-login', reason: 'cf-challenge', writeSent: false });
    return { view: ui.view, page: ui.view.getByTestId('account-verification-webview') };
  }

  it.each(['onHttpError', 'onError', 'onRenderProcessGone'] as const)(
    'rejects late CDK reports after %s until a fresh document loads',
    async (failure) => {
      const { view, page } = await renderLoginChallenge('linuxdo');
      const proceed = () => view.getByTestId('account-verification-continue');
      const old = page.props;
      const url = 'https://cdk.linux.do/login';
      const start = { nativeEvent: { url, loading: true } };
      const end = { nativeEvent: { url } };
      const report = {
        nativeEvent: {
          url: 'https://cdk.linux.do',
          data: JSON.stringify({ type: 'linuxdo-webview', documentKey: url + ':123', hasChallengeMarker: false })
        }
      };
      const error =
        failure === 'onHttpError'
          ? { url, statusCode: 502 }
          : failure === 'onError'
            ? { url, code: -2 }
            : { didCrash: true };
      await act(() => {
        old.onLoadStart(start);
        old[failure]({ nativeEvent: error });
        if (failure !== 'onRenderProcessGone') old.onLoadEnd({ nativeEvent: error });
        old.onMessage(report);
      });
      expect(proceed()).toBeDisabled();
      expect(page.props.source.uri).toBe('https://cdk.linux.do/');
      expect(view.getByText(/验证页面.*刷新/)).toBeTruthy();

      await fireEvent.press(view.getByLabelText('刷新页面'));
      const fresh = view.getByTestId('account-verification-webview');
      await act(() => {
        fresh.props.onLoadStart(start);
        old.onLoadEnd(end);
        old.onMessage(report);
      });
      expect(fresh.props.source.uri).toBe('https://cdk.linux.do/');
      expect(proceed()).toBeDisabled();
      await act(() => fresh.props.onLoadEnd(end));
      await act(() => old[failure]({ nativeEvent: error }));
      expect(proceed()).toBeEnabled();
      expect(view.queryByText(/验证页面.*刷新/)).toBeNull();
      await fireEvent(fresh, 'message', report);
      await fireEvent(fresh, 'message', {
        nativeEvent: { url, data: JSON.stringify({ ...JSON.parse(report.nativeEvent.data), verificationId: 1 }) }
      });
      expect(fresh.props.source.uri).toBe('https://linux.do/latest');
    }
  );

  it.each([
    ['linuxdo', ['https://linux.do/challenge', 'https://linux.do/latest', 'https://cdk.linux.do/login']],
    ['yaohuo', ['https://www.yaohuo.me/wapindex.aspx?sid=-2', 'https://yaohuo.me/']],
    ['nodeseek', ['https://www.nodeseek.com/', 'https://nodeseek.com/']]
  ] as const)('allows only %s verification destinations and trusted subframes', async (site, urls) => {
    const { view, page } = await renderLoginChallenge(site);
    expect(page.props.androidAppRequestMode).toBeUndefined();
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

  it.each(['cancel', 'roundtrip', 'continue', 'unavailable', 'session'] as const)(
    'refreshes the browser only for a current unsigned verification (%s)',
    async (scenario) => {
      const pending = Promise.withResolvers<string>();
      const { provider, store } = spyUserAgentRefresh('nodeseek');
      provider.mockImplementation(() => pending.promise);
      const { visit, recoveryNavigation, isAccountCenterFocused } = accountRoute(
        scenario === 'roundtrip' ? 'composer' : 'more'
      );
      const ui = await renderUnifiedRuntime('nodeseek', async () => cfChallengeResponse(), {
        recoveryNavigation,
        isAccountCenterFocused
      });
      try {
        jest
          .mocked(readManagedCookieHeader)
          .mockResolvedValue({ status: 'ok', header: scenario === 'session' ? 'connect.sid=fixture' : '' });
        if (scenario === 'roundtrip') {
          const { pending: check } = await actStart(() =>
            ui.runtime().center.handleAccountCenterCommand({ type: 'check-site', site: 'nodeseek' })
          );
          await reportHiddenAccountChallenge('nodeseek');
          await act(async () => check);
        } else await sendCenterCommand(ui.runtime, { type: 'verify-site', site: 'nodeseek' });
        await waitFor(() => expect(provider).toHaveBeenCalled());
        if (scenario === 'roundtrip') {
          visit('other');
          visit('composer');
        }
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
        if (scenario === 'cancel' || scenario === 'roundtrip')
          expect(ui.view.queryByTestId('account-verification-webview')).toBeNull();
        else expect(ui.view.getByTestId('account-verification-webview').props.userAgent).toBe(expected);
        if (scenario !== 'continue') expect(store).not.toHaveBeenCalledWith('nodeseek-user-agent', 'Current browser');
      } finally {
        pending.resolve('Current browser');
      }
    }
  );

  async function expectYaohuoAccountPreserved(runtime: LoginFixture['runtime']) {
    const currentUser = { id: '23', username: 'sample' };
    expect(runtime().read.accountSessionViewModels.yaohuo).toMatchObject({
      status: 'logged-in',
      hasConfirmedAccount: true,
      currentUser
    });
    const stored = await loadSnapshot('yaohuo');
    expect(stored).toMatchObject({ identityTrust: 'unknown', currentUser });
    expect(stored?.handoffPending).toBeUndefined();
  }

  it.each([
    [200, false],
    [401, false],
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
    const { runtime } = await renderSignedInRuntime('yaohuo', fetcher);
    expect(runtime().read.accountSessionViewModels.yaohuo.hasConfirmedAccount).toBe(true);
    await act(async () => {
      await expect(runtime().read.readGateway.getFeed({ source: 'yaohuo', limit: 1 })).rejects.toMatchObject({
        kind: 'verification-required',
        reason: 'cloudflare'
      });
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    await expectYaohuoAccountPreserved(runtime);
  });

  it.each([
    [200, 'login', '?siteid=1000'],
    [401, 'login', '?siteid=1000'],
    [401, 'login', ''],
    [401, 'challenge', '?siteid=1000'],
    [401, 'header', ''],
    [401, 'untrusted', '?siteid=42'],
    [401, 'untrusted', '?siteid=1000&SiteID=1000']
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
      const { runtime } = await renderSignedInRuntime('yaohuo', fetcher);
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
      if (page === 'login' && status === 401) {
        expect(runtime().read.accountSessionViewModels.yaohuo).toMatchObject({
          status: 'expired',
          hasConfirmedAccount: false
        });
        expect((await loadSnapshot('yaohuo'))?.identityTrust).toBe('none');
      } else await expectYaohuoAccountPreserved(runtime);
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

  it('retires a login blocked before stage2-ready even when the proxy recovers', async () => {
    let live: CurrentNetworkProxyStatus = SYSTEM_PROXY_IDLE;
    const ui = await renderUnifiedRuntime('linuxdo', emptyJsonFetcher, {
      readCurrentNetworkProxyStatus: () => live
    });
    await submitFixtureLogin('linuxdo', ui);
    expect(mountCount(submitWebView)).toBe(1);
    live = failedProxyStatus('网络切换中');
    await ui.rerender({ webViewBlockMessage: live.blockMessage });
    live = SYSTEM_PROXY_IDLE;
    await ui.rerender({ webViewBlockMessage: '' });
    expect(mountCount(submitWebView)).toBe(1);
    expect(mockStage2InjectedScripts).toHaveLength(0);
    expect(ui.view.getByTestId('custom-login-account-input').props.value).toBe('alice');
    expect(ui.view.getByText(/登录请求尚未发送/)).toBeTruthy();
  });

  it.each(['nodeseek', 'linuxdo', 'yaohuo'] as const)(
    'does not resubmit %s login across a proxy interruption',
    async (site) => {
      let live: CurrentNetworkProxyStatus = SYSTEM_PROXY_IDLE;
      const ui = await renderUnifiedRuntime(site, emptyJsonFetcher, {
        readCurrentNetworkProxyStatus: () => live
      });
      await submitFixtureLogin(site, ui);
      const attemptId = extractStage2AttemptId();
      const oldDocument = mockMountedWebViews.get(submitWebView)!;
      await sendSubmitReady(site, attemptId);
      expect(mockStage2InjectedScripts).toHaveLength(1);
      live = failedProxyStatus('网络切换中');
      await ui.rerender({ webViewBlockMessage: live.blockMessage });
      expect(mockMountedWebViews.has(submitWebView)).toBe(false);
      live = SYSTEM_PROXY_IDLE;
      await ui.rerender({ webViewBlockMessage: '' });
      await act(async () =>
        emitWebViewMessage(submitWebView, loginOrigins[site], { type: 'stage2-ready', site, attemptId }, oldDocument)
      );
      expect(mountCount(submitWebView)).toBe(1);
      expect(mockStage2InjectedScripts).toHaveLength(1);
    }
  );

  it.each(['no-supported-method', 'unreported'] as const)(
    'honors linux.do second-factor method availability (%s)',
    async (availability) => {
      const ui = await renderUnifiedRuntime('linuxdo');
      const finish = await submitFixtureLogin('linuxdo', ui);
      await finish({
        outcome: 'require-2fa',
        reason: 'invalid_second_factor',
        ...(availability === 'no-supported-method' ? { totpEnabled: false, backupEnabled: false } : {})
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
      await confirmFixtureAccounts(ui.runtime, ...ALL_LOGIN_SITES.filter((source) => source !== site));
      fetcher.mockClear();
      const submit = await submitFixtureLogin(site, ui);
      await submit(
        site === 'linuxdo'
          ? { outcome: 'discourse-session', userId: '7', username: 'alice' }
          : { outcome: 'credential-submit' }
      );
      expect(await ui.view.findByTestId('login-confirmation-pending')).toBeTruthy();
      const posted = mountCount(submitWebView);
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
      expect(mountCount(submitWebView)).toBe(posted);
    }
  );

  it('retains the NodeSeek two-factor session on a wrong code and returns to credentials when the server declares it expired', async () => {
    const ui = await renderUnifiedRuntime('nodeseek', jest.fn<Fetcher>());
    const submit = await submitFixtureLogin('nodeseek', ui);
    await submit({ outcome: 'require-2fa', otpSession: 'local-session' });
    for (const [code, message] of [
      ['123456', '验证码错误'],
      ['654321', '会话已过期']
    ] as const) {
      await fireEvent.changeText(ui.view.getByTestId('two-factor-code-input'), code);
      await fireEvent.press(ui.view.getByTestId('two-factor-submit-button'));
      const id = extractStage2AttemptId();
      await sendSubmitReady('nodeseek', id);
      expect(mockStage2InjectedScripts.at(-1)).toBe(buildNodeSeekTwoFactorSubmitScript(id, 'local-session', code));
      await sendSubmitResult('nodeseek', id, { writeSent: true, outcome: 'rejected', message });
      if (message === '验证码错误') expect(ui.view.getByTestId('two-factor-code-input').props.value).toBe('');
    }
    expect(ui.view.getByTestId('custom-login-account-input')).toBeTruthy();
  });

  it('keeps the linux.do form on retry until the current initialization page reports a challenge', async () => {
    await seedAnonymousAccount('linuxdo');
    const initialization = Promise.withResolvers<boolean>();
    jest
      .mocked(waitForLinuxDoLoginInitialization)
      .mockReturnValueOnce(initialization.promise)
      .mockReturnValueOnce(initialization.promise)
      .mockImplementationOnce(waitForActualLinuxDoInitialization);
    const ui = await renderUnifiedRuntime(
      'linuxdo',
      jest.fn<Fetcher>(async () => linuxDoUserJson({ id: 7, username: 'alice' }))
    );
    const submit = await submitFixtureLogin('linuxdo', ui);
    await submit({ outcome: 'discourse-session', userId: '7', username: 'alice' });
    expect(ui.view.getByTestId('custom-login-form-view')).toBeTruthy();
    const id = 'linuxdo-session-init-webview';
    const url = 'https://linux.do/latest';
    const previous = ui.view.getByTestId(id, { includeHiddenElements: true }).props;
    await act(() => previous.onError({ nativeEvent: { url, code: -2 } }));
    await fireEvent.press(ui.view.getByRole('button', { name: '重新核对当前账号' }));

    const challenge = { nativeEvent: { url, statusCode: 403, hasCfMitigatedChallenge: true } };
    await act(() => {
      previous.onRenderProcessGone({ nativeEvent: { didCrash: true } });
      previous.onHttpError(challenge);
    });
    expect(ui.view.queryByTestId('login-confirmation-pending')).toBeNull();
    expect(ui.view.queryByText('linux.do 安全验证')).toBeNull();
    const page = ui.view.getByTestId(id, { includeHiddenElements: true });
    await fireEvent(page, 'httpError', { nativeEvent: { url, statusCode: 403 } });
    expect(ui.view.queryByText('linux.do 安全验证')).toBeNull();
    await fireEvent(page, 'httpError', challenge);
    expect(await ui.view.findByText('linux.do 安全验证')).toBeTruthy();
    await act(async () => initialization.resolve(true));
    expect(ui.view.getByTestId(id)).toBeTruthy();
    expect(mountCount(id)).toBe(2);
    expect(mountCount(submitWebView)).toBe(1);
    await reportLinuxDoLoginPage(ui.view, '/latest', 'logged-in', true, id);
    await waitFor(() => expect(ui.view.queryByTestId('unified-login-header')).toBeNull());
  });
});

describe('Account center logout', () => {
  it.each(['continue', 'roundtrip-before-response', 'roundtrip-before-continue'] as const)(
    'keeps the account check challenge on the originating composer route (%s)',
    async (action) => {
      const { visit, recoveryNavigation, isAccountCenterFocused } = accountRoute('composer-1');
      const response = Promise.withResolvers<Response>();
      const fetcher = jest
        .fn<Fetcher>()
        .mockReturnValueOnce(response.promise)
        .mockImplementation(async () => new Response(yaohuoAccountHtml()));
      const { view, runtime } = await renderUnifiedRuntime('yaohuo', fetcher, {
        isAccountCenterFocused,
        recoveryNavigation
      });
      const { pending: check } = await actStart(() =>
        runtime().center.handleAccountCenterCommand({ type: 'check-site', site: 'yaohuo' })
      );
      if (action === 'roundtrip-before-response') {
        visit('more');
        visit('composer-1');
      }
      await actResolveAndWait(response, () => check, cfChallengeResponse());
      if (action !== 'roundtrip-before-response') {
        const button = view.getByTestId('account-verification-continue');
        if (action === 'roundtrip-before-continue') {
          visit('composer-2');
          visit('composer-1');
        }
        await fireEvent.press(button);
      }
      expect(view.queryByTestId('account-verification-webview')).toBeNull();
      expect(fetcher).toHaveBeenCalledTimes(action === 'continue' ? 2 : 1);
      if (action === 'continue') expect(runtime().read.accountSessionViewModels.yaohuo.hasConfirmedAccount).toBe(true);
    }
  );

  function challengeLogoutPreflight() {
    return sendLogoutResult('linuxdo', {
      outcome: 'rejected',
      writeSent: false,
      reason: 'cf-challenge',
      status: 403,
      message: '需要网站验证'
    });
  }

  it('does not offer a late logout challenge on a new account visit', async () => {
    await seedLinuxDo();
    const { visit, recoveryNavigation, isAccountCenterFocused } = accountRoute('more');
    const { view, runtime } = await renderSignedInRuntime('linuxdo', unusedFetcher, {
      isAccountCenterFocused,
      recoveryNavigation
    });
    const finishLogout = await startLogout(runtime, 'linuxdo');
    visit('settings');
    visit('more');
    await challengeLogoutPreflight();
    await finishLogout();
    expect((await loadSnapshot('linuxdo'))?.logoutPending).toBeUndefined();
    expect(view.queryByTestId('account-verification-webview')).toBeNull();
  });

  it('offers verification on a challenged preflight and cancels without signing out or repeating the write', async () => {
    await seedLinuxDo();
    const { view, runtime } = await renderSignedInRuntime('linuxdo', unusedFetcher);
    const finishLogout = await startLogout(runtime, 'linuxdo');
    expect(mockMountedWebViews.get(logoutWebView)?.props.androidAppRequestMode).toBeUndefined();
    await challengeLogoutPreflight();
    await finishLogout();
    expect(mockMountedWebViews.has('account-verification-webview')).toBe(true);
    const page = view.getByTestId('account-verification-webview');
    expect(page.props.source.uri).toBe('https://cdk.linux.do/');
    const url = 'https://cdk.linux.do/login';
    await fireEvent(page, 'loadStart', { nativeEvent: { url, loading: true } });
    await fireEvent(page, 'loadEnd', { nativeEvent: { url } });
    const report = (hasChallengeMarker: boolean, verificationId?: number) =>
      fireEvent(page, 'message', {
        nativeEvent: {
          url: 'https://cdk.linux.do',
          data: JSON.stringify({
            type: 'linuxdo-webview',
            documentKey: url + ':123',
            hasChallengeMarker,
            verificationId
          })
        }
      });
    await report(true);
    expect(page.props.source.uri).toBe('https://cdk.linux.do/');
    await report(false);
    await report(false, 1);
    expect(page.props.source.uri).toBe('https://linux.do/latest');
    expect(mockMountedWebViews.has(logoutWebView)).toBe(false);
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
      const { view, runtime } = await renderSignedInRuntime('linuxdo', fetcher);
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
    const { view, runtime, notify } = await renderSignedInRuntime('linuxdo', unusedFetcher, {
      visibleContentSources: ALL_LOGIN_SITES,
      ...(phase === 'preparing' ? { beforeRequest: () => proxyReady.promise } : {})
    });
    try {
      await act(async () => void runtime().center.handleAccountCenterCommand({ type: 'logout-site', site: 'linuxdo' }));
      if (phase === 'submitting') {
        await waitFor(() => expect(mockMountedWebViews.has(logoutWebView)).toBe(true));
      }
      expect(runtime().read.accountSessionViewModels.linuxdo).toMatchObject({
        loggingOut: true,
        summaryLabel: '正在退出',
        hasConfirmedAccount: false,
        identityTrust: 'unknown'
      });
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
          nodeseek: false,
          yaohuo: false
        });
        expect(view.queryByTestId('custom-login-form-view')).toBeNull();
        expect(view.queryByTestId('unified-login-preparing')).toBeNull();
      }
      await act(async () =>
        runtime().hosts.requestReadVerification('nodeseek', undefined, {
          queryKey: ['nodeseek', 'topic'],
          isCurrent: () => true,
          resume: async () => 'completed'
        })
      );
      expect(runtime().hosts.surfaces.nodeseek).toBe(true);
      await openFixtureLogin(runtime, 'yaohuo');
      expect(await view.findByTestId('custom-login-form-view')).toBeTruthy();
      expect(runtime().hosts.surfaces.linuxdo).toBe(false);
    } finally {
      await act(() => proxyReady.resolve());
    }
  });

  it.each(ALL_LOGIN_SITES)('uses a locked single-origin DoH window for %s logout', async (site) => {
    await seedSiteAccount(site);
    const { runtime } = await renderSignedInRuntime(site, unusedFetcher, {
      encryptedDns: true,
      readCurrentNetworkProxyStatus: () => ({ mode: 'doh', applyKind: 'applied', blockMessage: '' })
    });
    const finishLogout = await startLogout(runtime, site);
    expect(mockMountedWebViews.get(logoutWebView)?.props).toMatchObject({
      androidAppRequestMode: 'logout',
      androidBlockAllMainFrameNavigations: true,
      androidNavigationAllowedOrigins: [loginOrigins[site]]
    });
    await sendLogoutResult(site, { outcome: 'rejected', message: 'WebView 不支持', writeSent: false });
    await finishLogout();
    expect(runtime().read.accountSessionViewModels[site].hasConfirmedAccount).toBe(true);
  });

  it.each(['preparing', 'before-dispatch', 'submitting'] as const)(
    'retires a %s logout when the network switch has already completed',
    async (phase) => {
      const site = 'yaohuo';
      await seedSiteAccount(site);
      const original = new AbortController();
      let route = original;
      const fetcher = jest.fn<Fetcher>(unusedFetcher);
      const { runtime, rerender } = await renderSignedInRuntime(site, fetcher, {
        encryptedDns: true,
        networkReads: { signal: async () => route.signal, allowWebViewFallback: () => false },
        readCurrentNetworkProxyStatus: () => ({
          mode: route === original ? 'doh' : 'system',
          applyKind: 'applied',
          blockMessage: ''
        })
      });
      const saved = Promise.withResolvers<void>();
      const saveStarted = jest.fn();
      const restoreStorage = interceptStorageWrite(async (key, value, write) => {
        if (key === 'account-session.v1.yaohuo' && JSON.parse(value).logoutPending) {
          saveStarted();
          if (phase === 'preparing') await saved.promise;
        }
        await write(key, value);
      });
      try {
        const finishLogout = await startLogout(runtime, site);
        await waitFor(() => expect(saveStarted).toHaveBeenCalledTimes(1));
        const shell = mockMountedWebViews.get(logoutWebView);
        expect(Boolean(shell)).toBe(phase !== 'preparing');
        if (phase === 'submitting') await sendSubmitReady(site, extractStage2AttemptId(logoutWebView), logoutWebView);
        await act(async () => {
          route = new AbortController();
          original.abort();
        });
        await rerender({ encryptedDns: false });
        await act(async () => saved.resolve());
        expect(mockMountedWebViews.has(logoutWebView)).toBe(false);
        await finishLogout();
        expect(shell?.injectJavaScript.mock.calls.length ?? 0).toBe(phase === 'submitting' ? 1 : 0);
        expect((await loadSnapshot(site))?.logoutPending).toBe(phase === 'submitting' ? true : undefined);
        expect(fetcher).not.toHaveBeenCalled();
      } finally {
        saved.resolve();
        restoreStorage();
      }
    }
  );

  it('retires the in-flight hidden LinuxDo read before the logout document can mount', async () => {
    await seedLinuxDo();
    const fetcher = jest.fn<Fetcher>(async () => cfChallengeResponse('challenge'));
    const { runtime } = await renderSignedInRuntime('linuxdo', fetcher);
    const { pending: read } = await actStart(() =>
      runtime()
        .read.readGateway.getLinuxDoTopicCreationContext({ source: 'linuxdo' })
        .catch((error: unknown) => error)
    );
    await waitFor(() => expect(mockMountedWebViews.has('unnamed-webview')).toBe(true));
    await act(async () => void runtime().center.handleAccountCenterCommand({ type: 'logout-site', site: 'linuxdo' }));
    await waitFor(() => expect(mockMountedWebViews.has(logoutWebView)).toBe(true));
    expect(mockMountedWebViews.has('unnamed-webview')).toBe(false);
    expectWebViewHandoff('unnamed-webview', logoutWebView);
    await expect(read).resolves.toBeInstanceOf(RequestCanceledError);
  });

  it.each(['read', 'write'] as const)(
    'ends a stalled logout marker %s without dispatching a logout after the storage deadline',
    async (phase) => {
      const site = 'nodeseek';
      await saveAccountSessionSnapshot(seedNodeSeekAccount());
      const fetcher = jest.fn<Fetcher>(async () => new Response(nodeSeekAccountHtml('42', 'alice')));
      const { runtime, notify } = await renderSignedInRuntime(site, fetcher);
      jest.useFakeTimers();
      const release = Promise.withResolvers<void>();
      const read = jest.spyOn(AsyncStorage, 'getItem');
      const original = read.getMockImplementation()!;
      if (phase === 'read')
        read.mockImplementationOnce(async (key) => {
          await release.promise;
          return original(key);
        });
      const writes = jest.fn();
      const restore = interceptStorageWrite(async (key, value, write) => {
        if (key === 'account-session.v1.nodeseek') {
          writes();
          await release.promise;
        }
        return write(key, value);
      });
      try {
        const finish = await startLogout(runtime, site);
        await act(async () => jest.advanceTimersByTimeAsync(5_001));
        const session = runtime().read.accountSessionViewModels.nodeseek;
        expect(session.loggingOut).toBeFalsy();
        expect(session.hasConfirmedAccount).toBe(phase === 'read');
        expect(!!session.logoutPending).toBe(phase === 'write');
        expect(notify).toHaveBeenCalledWith(expect.stringContaining('未向原站发送退出请求'));
        expect(mockMountedWebViews.has(logoutWebView)).toBe(false);
        await finish();
        if (phase === 'write') {
          const check = await startLogout(runtime, site);
          await act(async () => jest.advanceTimersByTimeAsync(1));
          expect(fetcher).toHaveBeenCalledTimes(1);
          expect(canReadPrivate(runtime, site, 'nodeseek:42')).toBe(false);
          await act(async () => jest.advanceTimersByTimeAsync(5_000));
          await check();
          expect(canReadPrivate(runtime, site, 'nodeseek:42')).toBe(false);
          expect(notify).not.toHaveBeenCalledWith('原站仍然登录，可以重新退出。');
        }
        await act(async () => release.resolve());
        expect((await loadSnapshot(site))?.logoutPending).toBe(phase === 'write' ? true : undefined);
        expect(writes).toHaveBeenCalledTimes(phase === 'write' ? 1 : 0);
        if (phase === 'write') {
          await sendCenterCommand(runtime, { type: 'logout-site', site });
          expect(canReadPrivate(runtime, site, 'nodeseek:42')).toBe(true);
          expect((await loadSnapshot(site))?.logoutPending).toBeUndefined();
        }
        expect(mockMountedWebViews.has(logoutWebView)).toBe(false);
        expect(mockLogoutInjectionCount).toBe(0);
      } finally {
        await act(async () => release.resolve());
        read.mockImplementation(original);
        restore();
      }
    }
  );

  it('keeps logout pending in memory if removing the durable marker fails', async () => {
    await seedLinuxDo();
    const { runtime } = await renderSignedInRuntime('linuxdo', unusedFetcher);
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
      await saveAccountSessionSnapshot({ ...linuxDoSnapshot(), logoutPending: true });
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
        expect((await loadSnapshot('linuxdo'))?.handoffPending).toBe('choice');
        await act(async () => initialization.resolve(true));
      }
      await waitFor(() => expect(runtime().read.accountSessionViewModels.linuxdo.hasConfirmedAccount).toBe(true));
      expect((await loadSnapshot('linuxdo'))?.logoutPending).toBeUndefined();
    }
  );

  it('releases the native Cookie barrier when clearing a pending linux.do logout fails', async () => {
    await seedLinuxDo();
    const fetcher = jest.fn<Fetcher>(async () => new Response('unrecognized response'));
    const { runtime } = await renderSignedInRuntime('linuxdo', fetcher);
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
    await saveAccountSessionSnapshot(site === 'linuxdo' ? linuxDoSnapshot() : seedNodeSeekAccount());
    const { view, runtime, rerender } = await renderSignedInRuntime(site, unusedFetcher, {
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
      const { runtime } = await renderSignedInRuntime('linuxdo', fetcher);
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
    'settles a timed-out logout on the first account check (after closing login: %s)',
    async (openLogin) => {
      await saveAccountSessionSnapshot(seedNodeSeekAccount());
      const fetcher = jest.fn<Fetcher>(async () => new Response('<html>unrecognized page</html>'));
      const clear = jest.mocked(clearManagedLoginCookies).mockClear();
      const { view, runtime, notify } = await renderSignedInRuntime('nodeseek', fetcher);
      const finishLogout = await startLogout(runtime, 'nodeseek');
      await sendSubmitReady('nodeseek', extractStage2AttemptId(logoutWebView), logoutWebView);
      await sendLogoutResult('nodeseek', { writeSent: true, outcome: 'uncertain', reason: 'timeout' });
      await finishLogout();
      expect(runtime().read.accountSessionViewModels.nodeseek).toMatchObject({
        logoutPending: true,
        hasConfirmedAccount: false
      });
      expect((await loadSnapshot('nodeseek'))?.logoutPending).toBe(true);
      expect(clear).not.toHaveBeenCalled();
      if (openLogin) {
        await openFixtureLogin(runtime, 'nodeseek');
        await waitFor(() => expect(view.getByTestId('custom-login-form-view')).toBeTruthy());
      }
      fetcher
        .mockClear()
        .mockImplementation(
          async () => new Response('<header><a href="/signIn.html">登录</a><a href="/register.html">注册</a></header>')
        );
      notify.mockClear();
      if (openLogin) await fireEvent.press(view.getByTestId('unified-login-close'));
      else await sendCenterCommand(runtime, { type: 'check-site', site: 'nodeseek' });
      await waitFor(() =>
        expect(notify).toHaveBeenCalledWith(openLogin ? '已退出登录，已切换为匿名模式' : '已确认当前站点未登录。')
      );
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(mountCount(logoutWebView)).toBe(1);
      expect(mockLogoutInjectionCount).toBe(1);
      expect(mountCount(submitWebView)).toBe(0);
      expect(clear).toHaveBeenCalledTimes(1);
      expect(runtime().read.accountSessionViewModels.nodeseek).toMatchObject({
        status: 'anonymous',
        identityTrust: 'none'
      });
      expect(await loadSnapshot('nodeseek')).toMatchObject({ status: 'anonymous', identityTrust: 'none' });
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
      const { runtime, notify } = await renderSignedInRuntime('nodeseek', fetcher);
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

describe('Account switching and recovery', () => {
  it.each(['nodeseek', 'yaohuo'] as const)(
    'keeps %s pending when closed during the first account check',
    async (site) => {
      const first = Promise.withResolvers<Response>();
      const fetcher = jest.fn<Fetcher>(async () => siteAccountResponse(site));
      const ui = await renderUnifiedRuntime(site, fetcher);
      const { view, runtime } = ui;
      await openLoginMethod(ui, site);
      fetcher.mockClear().mockReturnValueOnce(first.promise);
      try {
        await fireEvent.press(view.getByText('检测登录'));
        await waitFor(() => expect(fetcher).toHaveBeenCalled());
        await fireEvent.press(view.getByTestId('unified-login-close'));
        await waitFor(() => expect(runtime().read.accountSessionViewModels[site].currentUser?.id).toBe('7'));
        expect(canReadPrivate(runtime, site, site + ':7')).toBe(false);
      } finally {
        await act(async () => first.resolve(siteAccountResponse(site)));
      }
      await expect(runtime().write.ensureWritableSession(site)).rejects.toMatchObject({ reason: 'identity_pending' });
      expect((await loadSnapshot(site))?.handoffPending).toBe('choice');
    }
  );

  it('offers manual login for an idle Yaohuo account choice after close and restart', async () => {
    const site = 'yaohuo';
    const fetcher: Fetcher = async () => siteAccountResponse(site);
    let ui = await renderUnifiedRuntime(site, fetcher);
    await openLoginMethod(ui, site);
    await fireEvent.press(ui.view.getByText('检测登录'));
    await ui.view.findByText(/^确认使用 @/);
    await fireEvent.press(ui.view.getByTestId('unified-login-close'));
    const needsChoice = () =>
      expect(ui.runtime().read.readGateway.getReadPlan(site, 'feed')).toMatchObject({
        state: 'blocked',
        reason: 'login-required'
      });
    await waitFor(needsChoice);
    await ui.view.unmount();
    appQueryClient.clear();
    ui = await renderUnifiedRuntime(site, fetcher);
    await waitFor(needsChoice);
    await openLoginMethod(ui, site);
    await fireEvent.press(ui.view.getByText('检测登录'));
    await fireEvent.press(await ui.view.findByText(/^确认使用 @/));
    await waitFor(() => expect(ui.runtime().read.readGateway.getReadPlan(site, 'feed').state).toBe('ready'));
  });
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
      const clear = jest.mocked(clearManagedLoginCookies).mockClear();
      const retiredClear = capturePress(view.getByTestId('site-login-webview-clear-button'));
      await fireEvent.press(view.getByText('检测登录'));
      expect(view.queryByTestId('login-webview')).toBeNull();
      await act(() => identity.resolve(new Response(body)));
      await view.findByText(/^确认使用 @/);

      const remounted = view.getByTestId('login-webview');
      await fireEvent(remounted, 'mainFrameLoadStart', { nativeEvent: { url } });
      await act(async () => retiredClear());
      expect(clear).not.toHaveBeenCalled();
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
      await fireEvent.press(view.getByTestId('unified-login-close'));
      await sendCenterCommand(runtime, { type: 'check-site', site });
      expect(canReadPrivate(runtime, site, `${site}:42`)).toBe(false);
      await expect(runtime().write.ensureWritableSession(site)).rejects.toMatchObject({ reason: 'identity_pending' });
    } finally {
      identity.resolve(new Response(body));
    }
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

    const { view, runtime, notify } = await renderSignedInRuntime('nodeseek', fetcher);
    expect(runtime().read.accountSessionViewModels.nodeseek.currentUser?.username).toBe('alice');

    await openFixtureLogin(runtime, 'nodeseek');
    await waitFor(() => expect(view.getByTestId('inline-turnstile-webview')).toBeTruthy());

    // Simulate an intermediate reconcile or snapshot refresh writing B into query cache before Stage 2 finishes,
    // so the final reconcileAccountStatus returns status: 'same' for B.
    await actAndWait(() => runtime().read.reconcileAccountStatus('nodeseek'));
    expect(runtime().read.accountSessionViewModels.nodeseek.currentUser?.username).toBe('bob');

    const attemptId = await submitInlineTurnstile('nodeseek', view, 'bob', 'bob-secret', 'tok-switch');
    await sendSubmitResult('nodeseek', attemptId, { outcome: 'credential-submit', writeSent: true });

    await waitFor(() => expect(view.queryByTestId('unified-login-header')).toBeNull());
    expect(notify).toHaveBeenCalledWith('已切换为 bob，正在刷新该站数据');
    expect(runtime().read.accountSessionViewModels.nodeseek.currentUser?.username).toBe('bob');
  });

  it('never closes modal or reports B on uncertain switch A -> B when authoritative read still returns A (still-previous-account)', async () => {
    await saveAccountSessionSnapshot(seedNodeSeekAccount('42', 'alice'));
    const fetcher = jest.fn<Fetcher>(async () => new Response(`<html>${nodeSeekAccountHtml('42', 'alice')}</html>`));

    const { view, runtime, notify } = await renderSignedInRuntime('nodeseek', fetcher);
    await openFixtureLogin(runtime, 'nodeseek');
    await waitFor(() => expect(view.getByTestId('inline-turnstile-webview')).toBeTruthy());

    const attemptId = await submitInlineTurnstile('nodeseek', view, 'bob', 'bob-secret', 'tok-uncertain');
    await sendSubmitResult('nodeseek', attemptId, { outcome: 'uncertain', writeSent: true, reason: 'timeout' });

    await waitFor(() => expect(view.getByTestId('custom-login-notice')).toBeTruthy());
    expect(view.getByTestId('unified-login-header')).toBeTruthy();
    expect(view.getByText(/当前登录账号仍为 @alice/)).toBeTruthy();
    expect(mountCount(submitWebView)).toBe(1);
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

        await waitFor(() => expect(view.getByTestId('ambiguous-baseline-banner')).toBeTruthy());
        expect(view.getByText(/当前读取到的账号为 @carol/)).toBeTruthy();
        expect(revokeRequests).toHaveLength(0);
        expect(await loadSnapshot('linuxdo')).toMatchObject({ handoffPending: 'choice', identityTrust: 'unknown' });

        if (storageState === 'retry login') {
          await fireEvent.press(view.getByTestId('retry-ambiguous-account-button'));
          expect(view.queryByTestId('ambiguous-baseline-banner')).toBeNull();
          expect(view.getByTestId('custom-login-account-input')).toBeTruthy();
          expect(canReadPrivate(runtime, 'linuxdo', 'linuxdo:carol')).toBe(false);
          await fireEvent.press(view.getByTestId('unified-login-close'));
          expect(canReadPrivate(runtime, 'linuxdo', 'linuxdo:carol')).toBe(false);
          expect((await loadSnapshot('linuxdo'))?.handoffPending).toBe('choice');
          return;
        }

        await fireEvent.press(view.getByTestId('confirm-ambiguous-account-button'));
        if (blockCompletion) {
          await view.findByTestId('login-confirmation-pending');
          expect(revokeRequests).toHaveLength(0);
          expect(canReadPrivate(runtime, 'linuxdo', 'linuxdo:carol')).toBe(false);
          expect((await loadSnapshot('linuxdo'))?.handoffPending).toBe('choice');
          blockCompletion = false;
          await fireEvent.press(view.getByRole('button', { name: '重新核对当前账号' }));
        }
        await waitFor(() => expect(view.queryByTestId('unified-login-header')).toBeNull());
        await waitFor(() => expect(revokeRequests).toHaveLength(1));
        expect(runtime().read.accountSessionViewModels.linuxdo.currentUser?.username).toBe('carol');
        expect(runtime().read.accountSessionViewModels.linuxdo.hasConfirmedAccount).toBe(true);
        const restored = await loadSnapshot('linuxdo');
        expect(restored).toMatchObject({ identityTrust: 'unknown', currentUser: { username: 'carol' } });
        expect(restored?.handoffPending).toBeUndefined();
      } finally {
        restoreStorage();
      }
    }
  );

  it('recovers confirmed A baseline from PendingLinuxDoOtpAuth on cold start and reports still-previous-account when otp-redirected still reads A', async () => {
    const aliceBaseline = createInitialAuthBaseline(linuxDoSnapshot());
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

describe('OTP preparation, browser authorization and revocation', () => {
  it.each([
    ['reopen', 'claim-first'],
    ['reopen', 'cancel-first'],
    ['cancel', 'claim-first'],
    ['close', 'claim-first'],
    ['switch', 'claim-first'],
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
        if (mockMountedWebViews.has(submitWebView)) {
          await sendSubmitReady('linuxdo', extractStage2AttemptId());
        }
        expect(mockStage2InjectedScripts.length).toBe(0);
        expect(mountCount(submitWebView)).toBe(0);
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

  async function interruptBrowserReopen(failKeyCleanup?: () => Promise<void>) {
    const openBrowserUrl = jest.fn(async () => ({ type: 'opened' }));
    const ui = await renderUnifiedRuntime('linuxdo', emptyJsonFetcher, { openBrowserUrl });
    await openFixtureLogin(ui.runtime, 'linuxdo');
    await fireEvent.press(await ui.view.findByTestId('login-method-browser-otp'));
    const reopen = await ui.view.findByTestId('browser-otp-reopen');
    const key = Promise.withResolvers<string>();
    mockGenerateKeyPair.mockReturnValueOnce(key.promise);
    try {
      await fireEvent.press(reopen);
      await waitFor(() => expect(mockGenerateKeyPair).toHaveBeenCalledTimes(2));
      // The old attempt has been retired. Interrupt only the new one.
      await ui.rerender({ webViewBlockMessage: '网络切换中' });
      if (failKeyCleanup) {
        trackSpy(jest.spyOn(AsyncStorage, 'removeItem')).mockRejectedValueOnce(new Error('storage unavailable'));
        mockDeleteKeyAlias.mockImplementationOnce(failKeyCleanup);
      }
      await act(async () => key.resolve(VALID_PEM));
      await waitFor(() => expect(mockDeleteKeyAlias).toHaveBeenCalledTimes(2));
      return { ...ui, openBrowserUrl };
    } finally {
      key.resolve(VALID_PEM);
    }
  }

  it.each([
    ['cleared', undefined, '网络切换中'],
    ['failed', () => Promise.reject(new Error('key store unavailable')), '浏览器授权记录和密钥均未能清除']
  ] as const)(
    'ends a blocked browser reopen once and waits for a manual retry when cleanup %s',
    async (_, failKeyCleanup, warning) => {
      const { view, notify, rerender, openBrowserUrl } = await interruptBrowserReopen(failKeyCleanup);
      expect(view.queryByTestId('browser-otp-wait-view')).toBeNull();
      expect(view.getByTestId('login-method-browser-otp')).toBeDisabled();
      expect(notify).toHaveBeenCalledTimes(1);
      expect(notify).toHaveBeenCalledWith(expect.stringContaining(warning));
      await rerender({ webViewBlockMessage: '' });
      expect(openBrowserUrl).toHaveBeenCalledTimes(1);
      await fireEvent.press(view.getByTestId('login-method-browser-otp'));
      expect(await view.findByTestId('browser-otp-reopen')).toBeEnabled();
      expect(openBrowserUrl).toHaveBeenCalledTimes(2);
    }
  );

  it.each(['close', 'switch'] as const)('ignores late blocked browser reopen cleanup after %s', async (action) => {
    const deletion = Promise.withResolvers<void>();
    try {
      const { view, notify, rerender, openBrowserUrl } = await interruptBrowserReopen(() => deletion.promise);
      await rerender({ webViewBlockMessage: '' });
      await fireEvent.press(view.getByTestId(action === 'close' ? 'unified-login-close' : 'browser-otp-switch-github'));
      const noticesBeforeCleanup = notify.mock.calls.length;
      await act(async () => deletion.reject(new Error('key store unavailable')));
      if (action === 'close') expect(view.queryByTestId('unified-login-header')).toBeNull();
      else expect(view.getByTestId('unified-login-github-oauth')).toBeTruthy();
      expect(notify).toHaveBeenCalledTimes(noticesBeforeCleanup);
      expect(openBrowserUrl).toHaveBeenCalledTimes(1);
    } finally {
      deletion.resolve();
    }
  });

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
    expect(mountCount(submitWebView)).toBe(0);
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
    await waitFor(() => expect(mockMountedWebViews.has(submitWebView)).toBe(true));
    live = APP_PROXY_APPLIED;
    await ui.rerender({ proxyEnabled: true });
    expect(ui.view.getByTestId('custom-login-notice')).toBeTruthy();
    live = SYSTEM_PROXY_IDLE;
    await ui.rerender({ proxyEnabled: false });
    expect(mockMountedWebViews.has(submitWebView)).toBe(false);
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
      await waitFor(() => expect(mockMountedWebViews.has(submitWebView)).toBe(true));
      const attemptId = extractStage2AttemptId();
      await rerender({
        initialAuthDeepLinkSettled: true,
        discourseAuthRedirect: { ...COLD_OTP_REDIRECT, id: 2, origin: 'warm' }
      });
      expect(extractStage2AttemptId()).toBe(attemptId);
      expect(mockDecryptCallback).toHaveBeenCalledTimes(1);
      const script = buildLinuxDoOtpRedeemScript(attemptId, VALID_HEX_OTP);
      await sendSubmitReady('linuxdo', attemptId);
      await sendSubmitReady('linuxdo', attemptId);
      expect(mockStage2InjectedScripts).toEqual([script]);

      await sendSubmitResult('linuxdo', attemptId, {
        outcome: 'redirect-site-login',
        reason: 'cf-challenge',
        writeSent: false
      });
      const initializationWebView = 'linuxdo-session-init-webview';
      expect(view.getByTestId(initializationWebView)).toBeTruthy();
      expect(view.getByRole('button', { name: '继续浏览器授权' }).props.accessibilityState.disabled).toBe(true);
      if (action === 'close') {
        await fireEvent.press(view.getByTestId('unified-login-close'));
        await waitFor(() => expect(checkIdentity).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(canReadPrivate(runtime, 'linuxdo', 'linuxdo:bob')).toBe(true));
        expect(mountCount(submitWebView)).toBe(1);
        expect(mockStage2InjectedScripts).toEqual([script]);
        return;
      }
      const preflightPage = await reportLinuxDoLoginPage(view, '/latest', 'logged-out', false, initializationWebView);
      const preflight = mockMountedWebViews.get(initializationWebView)!;
      expect(mockMountedWebViews.has(submitWebView)).toBe(false);
      expect(waitForLinuxDoLoginInitialization).not.toHaveBeenCalled();
      expect(mountCount(submitWebView)).toBe(1);
      expect(mockStage2InjectedScripts).toEqual([script]);
      await fireEvent.press(view.getByRole('button', { name: '继续浏览器授权' }));
      await waitFor(() => expect(mockMountedWebViews.has(submitWebView)).toBe(true));
      expect(extractStage2AttemptId()).toBe(attemptId);
      await sendSubmitReady('linuxdo', attemptId);
      await sendSubmitReady('linuxdo', attemptId);
      expect(mockStage2InjectedScripts).toEqual([script, script]);
      expect(mockDecryptCallback).toHaveBeenCalledTimes(1);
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

  it.each(['proxy', 'handoff'] as const)(
    'waits for both cold-start gates with %s ready first, redeems once and keeps the confirmed login on revoke failure',
    async (first) => {
      const aliceBaseline = createInitialAuthBaseline(linuxDoSnapshot());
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
      const beforeRequest = jest.fn(() => proxyReadyDeferred.promise);
      const markHandoff = trackSpy(
        jest.spyOn(accountSessionStore, 'markAccountSessionHandoffPending')
      ).mockReturnValueOnce(handoffMarkerDeferred.promise);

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
          return new Response('server error', { status: 500 });
        }
        return Response.json({});
      });

      const onInitialSettled = jest.fn();
      const { view, runtime, notify, rerender } = await renderUnifiedRuntime('linuxdo', fetcher, {
        beforeRequest,
        discourseAuthRedirect: COLD_OTP_REDIRECT,
        initialAuthDeepLinkSettled: false,
        onInitialAuthDeepLinkSettled: onInitialSettled,
        readCurrentNetworkProxyStatus: () => liveProxyStatus,
        webViewBlockMessage: '代理状态读取中。'
      });

      try {
        expect(onInitialSettled).toHaveBeenCalledTimes(1);
        await rerender({ initialAuthDeepLinkSettled: true, webViewBlockMessage: '代理状态读取中。' });

        await waitFor(() => expect(view.getByTestId('browser-otp-progress-view')).toBeTruthy());
        await waitFor(() => expect(beforeRequest).toHaveBeenCalled());
        expect(markHandoff).toHaveBeenCalledWith('linuxdo');
        expect(mockWebViewHistory).toEqual([]);
        expect(mockStage2InjectedScripts).toHaveLength(0);
        expect(fetcher).not.toHaveBeenCalled();

        liveProxyStatus = SYSTEM_PROXY_APPLIED;
        const [early, late] =
          first === 'proxy' ? [proxyReadyDeferred, handoffMarkerDeferred] : [handoffMarkerDeferred, proxyReadyDeferred];
        await act(async () => early.resolve());
        expect(view.getByTestId('browser-otp-progress-view')).toBeTruthy();
        expect(mockWebViewHistory).toEqual([]);
        expect(fetcher).not.toHaveBeenCalled();
        await act(async () => late.resolve());

        await waitForCleanSubmit(view);
        expect(mountCount(submitWebView)).toBe(1);
        const attemptId = extractStage2AttemptId();
        await sendSubmitReady('linuxdo', attemptId);
        expect(mockStage2InjectedScripts).toEqual([buildLinuxDoOtpRedeemScript(attemptId, VALID_HEX_OTP)]);

        await sendSubmitResult('linuxdo', attemptId, { outcome: 'otp-redirected', writeSent: true });

        await waitFor(() => expect(view.queryByTestId('unified-login-header')).toBeNull());
        expect(waitForLinuxDoLoginInitialization).toHaveBeenCalledTimes(1);
        expect(notify).toHaveBeenCalledWith('已切换为 bob，正在刷新该站数据');
        expect(runtime().read.accountSessionViewModels.linuxdo.currentUser?.username).toBe('bob');

        await waitFor(() => expect(revokeHeaders).toEqual(['user-api-key-slow']));
        expect(runtime().read.accountSessionViewModels.linuxdo.isLoggedIn).toBe(true);
        expect(runtime().read.accountSessionViewModels.linuxdo.currentUser?.username).toBe('bob');
      } finally {
        handoffMarkerDeferred.resolve();
        proxyReadyDeferred.resolve();
      }
    }
  );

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
    expect(mountCount(submitWebView)).toBe(0);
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
        expect(mountCount(submitWebView)).toBe(0);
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
          await waitFor(() => expect(mockMountedWebViews.has(submitWebView)).toBe(true));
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
  it.each(ALL_LOGIN_SITES)(
    'keeps the active %s form and original notice through a late prompt and verification request',
    async (site) => {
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

      const read = {
        queryKey: [site, 'late'],
        isCurrent: () => true,
        cancel: jest.fn(),
        resume: jest.fn(async () => 'completed' as const)
      };
      await act(async () => {
        expect(await runtime().hosts.requestReadVerification(site, '迟到的验证', read)).toBe(false);
      });
      expect(view.getByTestId('custom-login-account-input').props.value).toBe('alice');
      expect(read.resume).not.toHaveBeenCalled();
      expect(read.cancel).toHaveBeenCalledTimes(1);
    }
  );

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
    await finish(linuxDoSecondFactorChallenge());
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

    fetcher.mockImplementation(async () => linuxDoUserJson({ id: 9, username: 'bob' }));
    await reportLinuxDoLoginPage(ui.view, '/latest', 'logged-in', true);
    await waitFor(() => expect(ui.runtime().read.accountSessionViewModels.linuxdo.currentUser?.username).toBe('bob'));
    expect(ui.view.queryByTestId('unified-login-github-oauth')).toBeNull();
  });

  it('fills saved NodeSeek credentials only in the current trusted login WebView (LIVE-ACCOUNT-02)', async () => {
    const { credential, readForFill } = spySavedNodeSeekCredential('form-fixture');
    const authentication = Promise.withResolvers<typeof credential>();
    readForFill.mockReturnValueOnce(authentication.promise);
    const fetcher = jest.fn<Fetcher>(emptyJsonFetcher);
    const ui = await renderUnifiedRuntime('nodeseek', fetcher);
    const { view } = ui;
    const adapter = LOGIN_FORM_ADAPTERS.nodeseek;
    const probes = trackSpy(jest.spyOn(adapter, 'probeScript'));
    const fillButton = () => view.getByLabelText('填入已保存登录信息');
    const webView = await openLoginMethod(ui, 'nodeseek');
    expect(fillButton()).toBeDisabled();
    await fireEvent(webView, 'loadEnd', { nativeEvent: { url: 'https://www.nodeseek.com/' } });
    expect(fillButton()).toBeDisabled();

    const inject = mockMountedWebViews.get('login-webview')?.injectJavaScript;
    const requestFill = async () => {
      await fireEvent(webView, 'loadEnd', { nativeEvent: { url: adapter.loginUrl } });
      await fireEvent.press(fillButton());
      const attempt = probes.mock.lastCall![0];
      expect(inject).toHaveBeenLastCalledWith(probes.mock.results.at(-1)!.value);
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
    expect(mountCount(submitWebView)).toBe(0);
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
  });

  it.each(['same', 'other', 'new-account', 'close', 'restart-close', 'storage-failure'] as const)(
    'rechecks the selected NodeSeek account after an email receipt without an identity (%s)',
    async (probe) => {
      await seedSiteAccount('nodeseek', '7', 'alice');
      const fetcher = jest.fn<Fetcher>(async () => siteAccountResponse('nodeseek'));
      const { view, runtime, notify } = await renderSignedInRuntime('nodeseek', fetcher);
      const ticket = await runtime().write.ensureWritableSession('nodeseek');
      await openFixtureLogin(runtime, 'nodeseek');
      await fireEvent.press(await view.findByTestId('login-method-email'));
      if (probe === 'storage-failure') {
        const unblock = interceptStorageWrite(async (key, value, write) => {
          if (key === 'account-session.v1.nodeseek') throw new Error('storage unavailable');
          return write(key, value);
        });
        try {
          await fireEvent.changeText(view.getByLabelText('邮箱地址'), 'address@example.org');
          await fireEvent.changeText(view.getByLabelText('邮箱验证码'), '123456');
          await fireEvent.press(view.getByRole('button', { name: '验证并登录' }));
          expect(mountCount(submitWebView)).toBe(0);
          await view.findByText('登录会话保存失败，请关闭后重试');
        } finally {
          unblock();
        }
        await fireEvent.press(view.getByTestId('unified-login-close'));
        await openFixtureLogin(runtime, 'nodeseek');
        await fireEvent.press(await view.findByTestId('login-method-email'));
      }
      let restoreStorage: (() => void) | undefined;
      const submitEmail = async (email: string) => {
        await fireEvent.changeText(view.getByLabelText('邮箱地址'), email);
        await fireEvent.changeText(view.getByLabelText('邮箱验证码'), '123456');
        await fireEvent.press(view.getByRole('button', { name: '验证并登录' }));
        await waitForCleanSubmit(view);
        if (probe === 'storage-failure') {
          expect((await loadSnapshot('nodeseek'))?.handoffPending).toBe('choice');
          restoreStorage = interceptStorageWrite(async (key, value, write) => {
            if (key === 'account-session.v1.nodeseek') throw new Error('storage unavailable after submission');
            return write(key, value);
          });
        }
        await sendSubmitResult('nodeseek', extractStage2AttemptId(), { outcome: 'credential-submit', writeSent: true });
      };
      await submitEmail('address@example.org');
      expect(view.queryByText(/尚未确认切换/)).toBeNull();
      expect(canReadPrivate(runtime, 'nodeseek', 'nodeseek:7')).toBe(false);
      expect(notify).not.toHaveBeenCalledWith(expect.stringMatching(/已登录|已切换|已确认/));
      const confirm = await view.findByRole('button', { name: '确认使用 @alice' });
      const dismiss = capturePress(view.getByTestId('unified-login-close'));
      const previous = runtime().hosts.element.props.customLogin!;
      fetcher.mockClear();
      if (probe !== 'same') fetcher.mockImplementation(async () => siteAccountResponse('nodeseek', '8', 'bob'));
      await fireEvent.press(confirm);
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(mountCount(submitWebView)).toBe(1);
      if (probe !== 'same') {
        expect(await view.findByRole('button', { name: '确认使用 @bob' })).toBeTruthy();
        await act(async () => previous.onPendingConfirmation('retry-confirmation'));
        expect(fetcher).toHaveBeenCalledTimes(1);
        expect(canReadPrivate(runtime, 'nodeseek', 'nodeseek:8')).toBe(false);
        expect(notify).not.toHaveBeenCalledWith(expect.stringMatching(/已登录|已切换|已确认/));
        if (probe !== 'close') await fireEvent.press(view.getByRole('button', { name: '重新登录' }));
        if (probe === 'close' || probe === 'restart-close' || probe === 'storage-failure') {
          if (probe === 'close') await fireEvent.press(view.getByTestId('unified-login-close'));
          else await act(async () => dismiss());
          restoreStorage?.();
          expect(view.queryByTestId('unified-login-header')).toBeNull();
          expect(canReadPrivate(runtime, 'nodeseek', 'nodeseek:8')).toBe(false);
          await expect(runtime().write.ensureWritableSession('nodeseek')).rejects.toMatchObject({
            reason: 'identity_pending'
          });
          expect((await loadSnapshot('nodeseek'))?.handoffPending).toBe('choice');
          await view.unmount();
          appQueryClient.clear();
          const restored = await renderUnifiedRuntime('nodeseek', fetcher);
          expect(canReadPrivate(restored.runtime, 'nodeseek', 'nodeseek:8')).toBe(false);
          await openNodeSeekFromCenter(restored.runtime);
          await fireEvent.press(await restored.view.findByTestId('login-method-site-webview'));
          await fireEvent.press(restored.view.getByText('检测登录'));
          await fireEvent.press(await restored.view.findByText('确认使用 @bob'));
          expect(canReadPrivate(restored.runtime, 'nodeseek', 'nodeseek:8')).toBe(true);
          return;
        }
        if (probe === 'new-account')
          fetcher.mockImplementation(async () => siteAccountResponse('nodeseek', '9', 'carol'));
        await submitEmail('retry@example.org');
        if (probe === 'other') {
          expect(canReadPrivate(runtime, 'nodeseek', 'nodeseek:8')).toBe(false);
          await expect(runtime().write.ensureWritableSession('nodeseek')).rejects.toMatchObject({
            reason: 'identity_pending'
          });
          expect(notify).not.toHaveBeenCalledWith(expect.stringMatching(/已登录|已切换|已确认/));
          await fireEvent.press(await view.findByRole('button', { name: '确认使用 @bob' }));
        }
        const expected = probe === 'other' ? 'nodeseek:8' : 'nodeseek:9';
        expect(canReadPrivate(runtime, 'nodeseek', expected)).toBe(true);
        await expect(runtime().write.ensureWritableSession('nodeseek')).resolves.toMatchObject({
          identityKey: expected
        });
        expect(mountCount(submitWebView)).toBe(2);
        return;
      }
      expect(view.queryByTestId('unified-login-header')).toBeNull();
      expect(notify).toHaveBeenCalledWith('已确认当前账号 alice');
      expect(runtime().write.isWritableSessionTicketCurrent(ticket)).toBe(false);
      await expect(runtime().write.ensureWritableSession('nodeseek')).resolves.toEqual({
        ...ticket,
        sessionEpoch: ticket.sessionEpoch + 1
      });
    }
  );

  it('starts a blank email form when NodeSeek redirects without an address', async () => {
    const ui = await renderUnifiedRuntime('nodeseek');
    const submit = await submitFixtureLogin('nodeseek', ui, 'prior@example.org');
    await submit({ outcome: 'require-email', targetUrl: '/emailSignIn.html' });
    expect(ui.view.getByLabelText('邮箱地址').props.value).toBe('');
  });

  it('continues a trusted NodeSeek email redirect in the native form, without sending or opening a website', async () => {
    const markHandoff = trackSpy(jest.spyOn(accountSessionStore, 'markAccountSessionHandoffPending'));
    const fetcher = jest.fn<Fetcher>(emptyJsonFetcher);
    const { view, runtime } = await renderUnifiedRuntime('nodeseek', fetcher);
    await openFixtureLogin(runtime, 'nodeseek');
    await waitFor(() => expect(view.getByTestId('inline-turnstile-webview')).toBeTruthy());

    expect(markHandoff.mock.calls).toEqual([['nodeseek']]);
    const attemptId = await submitInlineTurnstile('nodeseek', view, 'ns_alice', 'ns-secret', 'tok-email');
    expect((await loadSnapshot('nodeseek'))?.handoffPending).toBe('choice');
    const writes = markHandoff.mock.calls.length;
    await sendSubmitResult('nodeseek', attemptId, {
      outcome: 'require-email',
      writeSent: true,
      targetUrl: '/emailSignIn.html?email=alice%2Bns%40example.org'
    });

    expect(view.queryByTestId('unified-login-site-webview')).toBeNull();
    expect(view.getByLabelText('邮箱地址').props.value).toBe('alice+ns@example.org');
    expect(view.getByLabelText('邮箱验证码').props.value).toBe('');
    expect(view.queryByTestId('custom-login-secret-input')).toBeNull();
    expect(view.getByRole('button', { name: '发送验证码' })).toBeDisabled();
    expect(mockMountedWebViews.has(submitWebView)).toBe(false);
    expect(runtime().hosts.surfaces.nodeseek).toBe(true);
    expect(markHandoff).toHaveBeenCalledTimes(writes);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('keeps one pending NodeSeek widget through layout and manual login method changes', async () => {
    const { view, runtime } = await renderUnifiedRuntime('nodeseek');
    await openFixtureLogin(runtime, 'nodeseek');
    const id = 'inline-turnstile-webview';
    await view.findByTestId(id);
    const original = getWebViewHtml(id);
    const nonce = extractStage1Nonce(id);
    await fireEvent.press(view.getByTestId('login-method-email'));
    expect(mountCount(id)).toBe(1);
    expect(getWebViewHtml(id)).toBe(original);
    await fireEvent.press(view.getByTestId('unified-login-back'));
    expect(mountCount(id)).toBe(1);
    await sendCaptchaToken('nodeseek', nonce, 'active');
    expect(view.getByText('验证已通过')).toBeTruthy();
    expect(mountCount(submitWebView)).toBe(0);
  });

  it('accepts an existing email code independently of Turnstile and discards it on edit and back', async () => {
    const { view, runtime } = await renderUnifiedRuntime('nodeseek');
    await openFixtureLogin(runtime, 'nodeseek');
    await fireEvent.changeText(await view.findByTestId('custom-login-account-input'), 'username');
    await fireEvent.press(view.getByTestId('login-method-email'));
    expect(view.getByLabelText('邮箱地址').props.value).toBe('');
    await fireEvent.changeText(view.getByLabelText('邮箱地址'), 'first@example.org');
    await fireEvent.changeText(view.getByLabelText('邮箱验证码'), '123');
    expect(view.getByRole('button', { name: '验证并登录' })).toBeEnabled();
    expect(view.getByRole('button', { name: '发送验证码' })).toBeDisabled();
    await fireEvent.changeText(view.getByLabelText('邮箱地址'), 'next@example.org');
    expect(view.getByLabelText('邮箱验证码').props.value).toBe('');
    await fireEvent.changeText(view.getByLabelText('邮箱验证码'), '456');
    await fireEvent.press(view.getByTestId('unified-login-back'));
    expect(view.getByTestId('custom-login-account-input').props.value).toBe('username');
    await fireEvent.press(view.getByTestId('login-method-email'));
    expect(view.getByLabelText('邮箱验证码').props.value).toBe('');
    expect(mockStage2InjectedScripts).toHaveLength(0);
  });

  async function startNodeSeekEmailDelivery() {
    const fetcher = jest.fn<Fetcher>(emptyJsonFetcher);
    const { view, runtime } = await renderUnifiedRuntime('nodeseek', fetcher);
    const email = 'ns@example.org';
    await openFixtureLogin(runtime, 'nodeseek');
    await fireEvent.press(await view.findByTestId('login-method-email'));
    await fireEvent.changeText(view.getByLabelText('邮箱地址'), email);
    const nonce = extractStage1Nonce('inline-turnstile-webview');
    await sendCaptchaToken('nodeseek', nonce, 'first');
    await fireEvent.press(view.getByRole('button', { name: '发送验证码' }));
    await waitForCleanSubmit(view);
    const attempt = extractStage2AttemptId();
    await sendSubmitReady('nodeseek', attempt);
    return { view, email, nonce, attempt, fetcher };
  }

  it('keeps the pending NodeSeek widget across login methods after the resend deadline', async () => {
    const { view, attempt } = await startNodeSeekEmailDelivery();
    const id = 'inline-turnstile-webview';
    jest.useFakeTimers();
    try {
      await sendSubmitResult('nodeseek', attempt, { outcome: 'email-code-sent', writeSent: true });
      await act(async () => jest.advanceTimersByTimeAsync(59_125));
      await fireEvent.press(view.getByTestId('unified-login-back'));
      const retired = extractStage1Nonce(id);
      await fireEvent.press(view.getByTestId('login-method-email'));
      expect(view.queryByTestId(id)).toBeNull();
      await fireEvent.press(view.getByTestId('unified-login-back'));
      await sendCaptchaToken('nodeseek', retired, 'retired');
      expect(view.queryByText('验证已通过')).toBeNull();
      const pending = extractStage1Nonce(id);
      const mounts = mountCount(id);
      jest.setSystemTime(Date.now() + 1_250);
      await fireEvent.press(view.getByTestId('login-method-email'));
      expect(view.getByRole('button', { name: '重新发送' })).toBeDisabled();
      expect(mountCount(id)).toBe(mounts);
      await fireEvent.press(view.getByTestId('unified-login-back'));
      expect(mountCount(id)).toBe(mounts);
      await sendCaptchaToken('nodeseek', pending, 'active');
      expect(view.getByText('验证已通过')).toBeTruthy();
      expect(mockMountedWebViews.has(submitWebView)).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  it.each(['stay', 'switch'])('keeps the resend deadline after uncertain email delivery (%s)', async (route) => {
    const { view, email, nonce, attempt, fetcher } = await startNodeSeekEmailDelivery();
    jest.useFakeTimers();
    try {
      await sendSubmitResult('nodeseek', attempt, { outcome: 'uncertain', writeSent: true, reason: 'timeout' });
      const deadline = Date.now() + 60_000;
      expect(view.getByText(/暂时无法确认是否发送成功/)).toBeTruthy();
      expect(view.getByRole('button', { name: /重新发送.*60 秒/ })).toBeDisabled();
      if (route === 'switch') {
        await act(async () => jest.advanceTimersByTimeAsync(5_125));
        await fireEvent.press(view.getByTestId('unified-login-back'));
        expect(view.getByTestId('custom-login-account-input')).toBeTruthy();
        await act(async () => jest.advanceTimersByTimeAsync(7_250));
        await fireEvent.press(view.getByTestId('login-method-email'));
        await fireEvent.changeText(view.getByLabelText('邮箱地址'), email);
        expect(view.getByRole('button', { name: /重新发送.*48 秒/ })).toBeDisabled();
        expect(view.queryByTestId('inline-turnstile-webview')).toBeNull();
      }
      await act(async () => jest.advanceTimersByTimeAsync(deadline - 1 - Date.now()));
      expect(view.getByRole('button', { name: /重新发送.*1 秒/ })).toBeDisabled();
      expect(view.queryByTestId('inline-turnstile-webview')).toBeNull();
      await act(async () => jest.advanceTimersByTimeAsync(1));
      expect(view.getByTestId('inline-turnstile-webview')).toBeTruthy();
      const next = extractStage1Nonce('inline-turnstile-webview');
      expect(next).not.toBe(nonce);
      expect(view.getByRole('button', { name: '重新发送' })).toBeDisabled();
      await sendCaptchaToken('nodeseek', next, 'second');
      expect(view.getByRole('button', { name: '重新发送' })).toBeEnabled();
      expect(mockMountedWebViews.has(submitWebView)).toBe(false);
      expect(fetcher).not.toHaveBeenCalled();
      await fireEvent.press(view.getByRole('button', { name: '重新发送' }));
      await waitForCleanSubmit(view);
      await sendSubmitResult('nodeseek', extractStage2AttemptId(), {
        outcome: 'redirect-site-login',
        writeSent: true,
        reason: 'cf-challenge'
      });
      await fireEvent.press(await view.findByText('返回邮箱登录'));
      expect(view.getByLabelText('邮箱地址').props.value).toBe(email);
      expect(mockMountedWebViews.has(submitWebView)).toBe(false);
      expect(fetcher).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('sends NodeSeek mail only on request and checks identity only after the code is submitted', async () => {
    await seedAnonymousAccount('nodeseek');
    const fetcher = jest.fn<Fetcher>(async () => new Response(nodeSeekAccountHtml()));
    const { view, runtime } = await renderUnifiedRuntime('nodeseek', fetcher);
    await openFixtureLogin(runtime, 'nodeseek');
    await view.findByTestId('inline-turnstile-webview');
    const original = extractStage1Nonce('inline-turnstile-webview');
    await enterCredentials(view, 'alice@example.org', 'password-only');
    await sendCaptchaToken('nodeseek', original, 'already-completed');
    await fireEvent.press(view.getByText('邮箱验证码登录'));
    expect(view.getByLabelText('邮箱地址').props.value).toBe('alice@example.org');
    await sendCaptchaToken('nodeseek', original, 'stale-widget');
    expect(view.getByRole('button', { name: '发送验证码' })).toBeDisabled();
    await sendCaptchaToken('nodeseek', extractStage1Nonce('inline-turnstile-webview'), 'mail-widget');
    expect(mockMountedWebViews.has(submitWebView)).toBe(false);
    await fireEvent.press(view.getByRole('button', { name: '发送验证码' }));
    await waitForCleanSubmit(view);
    const sent = extractStage2AttemptId();
    await sendSubmitReady('nodeseek', sent);
    await sendSubmitReady('nodeseek', sent);
    expect(mockStage2InjectedScripts).toHaveLength(1);
    await sendSubmitResult('nodeseek', sent, { outcome: 'email-code-sent', writeSent: true });
    expect(view.getByRole('button', { name: /重新发送.*秒/ })).toBeDisabled();
    expect(view.queryByTestId('inline-turnstile-webview')).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
    await fireEvent.changeText(view.getByLabelText('邮箱验证码'), '00aBcD');
    await fireEvent.press(view.getByRole('button', { name: '验证并登录' }));
    await waitForCleanSubmit(view);
    const login = extractStage2AttemptId();
    expect(login).not.toBe(sent);
    await sendSubmitReady('nodeseek', login);
    await sendSubmitResult('nodeseek', login, { outcome: 'rejected', writeSent: true, message: '验证码错误' });
    expect(view.getByText('验证码错误')).toBeTruthy();
    expect(view.getByLabelText('邮箱验证码').props.value).toBe('');
    expect(view.getByRole('button', { name: /重新发送.*秒/ })).toBeDisabled();
    expect(fetcher).not.toHaveBeenCalled();
    await fireEvent.changeText(view.getByLabelText('邮箱验证码'), '009876');
    await fireEvent.press(view.getByRole('button', { name: '验证并登录' }));
    await waitForCleanSubmit(view);
    await sendSubmitResult('nodeseek', extractStage2AttemptId(), { outcome: 'credential-submit', writeSent: true });
    await waitFor(() => expect(view.queryByTestId('unified-login-header')).toBeNull());
    expect(runtime().read.accountSessionViewModels.nodeseek.currentUser?.username).toBe('alice');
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

    await enterCredentials(view, 'alice', 'ld-secret');
    await fireEvent.press(view.getByTestId('custom-login-submit-button'));
    await waitFor(() => expect(view.getByTestId('popup-stage1-webview-hcaptcha')).toBeTruthy());

    const hNonce = extractStage1Nonce('popup-stage1-webview-hcaptcha');
    const showChallenge = (open: boolean) =>
      sendCaptchaEvent('linuxdo', 'hcaptcha', hNonce, { type: 'stage1-challenge', open });
    await showChallenge(true);
    expect(view.getByRole('button', { name: '收起验证码' })).toBeTruthy();
    await showChallenge(false);
    expect(view.getByRole('button', { name: '全屏显示验证码' })).toBeTruthy();
    expect(mountCount('popup-stage1-webview-hcaptcha')).toBe(1);
    expect(mountCount(submitWebView)).toBe(0);
    await sendCaptchaToken('linuxdo', hNonce, 'hcap-tok-1');
    await waitForCleanSubmit(view);
    await sendSubmitResult('linuxdo', extractStage2AttemptId(), {
      outcome: 'require-2fa',
      writeSent: true,
      reason: 'invalid_second_factor',
      totpEnabled: true,
      backupEnabled: true
    });
    await waitFor(() => expect(view.getByText('备用恢复码')).toBeTruthy());
    await fireEvent.press(view.getByText('备用恢复码'));
    await fireEvent.changeText(view.getByTestId('two-factor-code-input'), 'BACKUP-1234');
    await fireEvent.press(view.getByTestId('two-factor-submit-button'));

    await waitForCleanSubmit(view);
    const attempt2 = extractStage2AttemptId();
    await sendSubmitReady('linuxdo', attempt2);
    expect(mockStage2InjectedScripts.at(-1)).toBe(
      buildLinuxDoTwoFactorSubmitScript(attempt2, 'alice', 'ld-secret', 'BACKUP-1234', 2)
    );

    await sendSubmitResult('linuxdo', attempt2, { outcome: 'uncertain', writeSent: true, reason: 'timeout' });
    await waitFor(() => expect(view.getByTestId('custom-login-notice')).toBeTruthy());
    expect(waitForLinuxDoLoginInitialization).not.toHaveBeenCalled();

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
    await sendSubmitResult('nodeseek', attemptId, {
      outcome: 'require-email',
      writeSent: true,
      targetUrl: 'https://evil.example/emailSignIn.html?email=foreign%40example.org'
    });
    expect(view.queryByTestId('unified-login-site-webview')).toBeNull();
    expect(view.queryByLabelText('邮箱验证码')).toBeNull();
    expect(mockMountedWebViews.has('login-webview')).toBe(false);

    await sendSubmitResult('nodeseek', attemptId, {
      outcome: 'redirect-site-login',
      writeSent: true,
      reason: 'nodeseek-risk-403',
      message: '遇到站方高风险校验，请改用原站网页登录。'
    });
    await waitFor(() => expect(view.getByTestId('unified-login-site-webview')).toBeTruthy());
    expect(getWebViewUri('login-webview')).toBe('https://www.nodeseek.com/signIn.html');
  });

  it('keeps a slow check across login methods and offers a fresh load only if reset stalls too', async () => {
    let networkType = 'vpn';
    const { view, runtime, rerender } = await renderUnifiedRuntime('nodeseek', emptyJsonFetcher, {
      readCurrentNetworkProxyStatus: () => ({ ...SYSTEM_PROXY_IDLE, networkType })
    });
    await openFixtureLogin(runtime, 'nodeseek');
    const id = 'inline-turnstile-webview';
    await view.findByTestId(id);
    const nonce = extractStage1Nonce(id);
    const inject = mockMountedWebViews.get(id)!.injectJavaScript;
    await sendCaptchaEvent('nodeseek', 'turnstile', nonce, { type: 'stage1-status', status: 'checking-slow' });
    await fireEvent.press(view.getByTestId('login-method-email'));
    expect(view.getByText('验证用时较长，可稍候或检查 VPN 线路。')).toBeTruthy();
    await fireEvent.changeText(view.getByLabelText('邮箱地址'), 'alice@example.org');
    networkType = 'cellular';
    await rerender({});
    expect(view.getByText('验证用时较长，可稍候或重试。')).toBeTruthy();
    expect(inject).not.toHaveBeenCalled();
    await fireEvent.press(view.getByTestId('inline-turnstile-retry-button'));
    expect(inject).toHaveBeenCalledTimes(1);
    expect(inject).toHaveBeenCalledWith(buildStage1TurnstileResetScript());
    expect(mountCount(id)).toBe(1);
    expect(extractStage1Nonce(id)).toBe(nonce);
    expect(view.queryByTestId('inline-turnstile-retry-button')).toBeNull();
    await sendCaptchaEvent('nodeseek', 'turnstile', nonce, { type: 'stage1-status', status: 'slow' });
    expect(mountCount(id)).toBe(1);
    await fireEvent.press(view.getByRole('button', { name: '重新加载' }));
    expect(mountCount(id)).toBe(2);
    expect(view.getByLabelText('邮箱地址').props.value).toBe('alice@example.org');
    expect(mountCount(submitWebView)).toBe(0);
  });

  it('starts a fresh load on manual retry while the Turnstile SDK is still pending', async () => {
    const { view, runtime } = await renderUnifiedRuntime('nodeseek');
    await openFixtureLogin(runtime, 'nodeseek');
    const id = 'inline-turnstile-webview';
    await view.findByTestId(id);
    const nonce = extractStage1Nonce(id);
    await sendCaptchaEvent('nodeseek', 'turnstile', nonce, { type: 'stage1-status', status: 'slow' });
    expect(mountCount(id)).toBe(1);
    await fireEvent.press(view.getByTestId('inline-turnstile-retry-button'));
    expect(extractStage1Nonce(id)).not.toBe(nonce);
    expect(mountCount(id)).toBe(2);
    await sendCaptchaToken('nodeseek', nonce, 'old');
    expect(view.queryByText('验证已通过')).toBeNull();
    expect(mountCount(submitWebView)).toBe(0);
  });

  it.each(['sdk-error', 'load-timeout'] as const)(
    'only remounts inline Turnstile after an explicit retry following %s',
    async (reason) => {
      const { view, runtime } = await renderUnifiedRuntime('nodeseek');
      await openFixtureLogin(runtime, 'nodeseek');
      await waitFor(() => expect(view.getByTestId('inline-turnstile-webview')).toBeTruthy());
      expect(mountCount('inline-turnstile-webview')).toBe(1);
      const nonceBefore = extractStage1Nonce('inline-turnstile-webview');

      await sendCaptchaEvent('nodeseek', 'turnstile', nonceBefore, {
        type: 'stage1-error',
        reason,
        message: reason === 'sdk-error' ? '人机验证初始化失败，请重试。' : '人机验证加载超时，请重试。'
      });

      expect(mountCount('inline-turnstile-webview')).toBe(1);
      expect(extractStage1Nonce('inline-turnstile-webview')).toBe(nonceBefore);
      expect(view.getByTestId('inline-turnstile-retry-button')).toBeTruthy();

      await fireEvent.press(view.getByTestId('inline-turnstile-retry-button'));
      await waitFor(() => expect(mountCount('inline-turnstile-webview')).toBe(2));
      const nonceAfter = extractStage1Nonce('inline-turnstile-webview');
      expect(nonceAfter).not.toBe(nonceBefore);

      await enterCredentials(view, 'ns_alice', 'ns-secret');
      await sendCaptchaToken('nodeseek', nonceAfter, 'tok-recovered');
      await waitFor(() =>
        expect(view.getByTestId('custom-login-submit-button').props.accessibilityState?.disabled).toBe(false)
      );
      expect(mountCount(submitWebView)).toBe(0);
    }
  );

  it('settles initialAuthDeepLinkSettled even when a warm redirect overwrites a cold redirect before hasCommittedSourceSettings', async () => {
    const onSettled = jest.fn();
    const { rerender } = await renderUnifiedRuntime('linuxdo', async () => linuxDoUserJson(null), {
      hasCommittedSourceSettings: false,
      discourseAuthRedirect: { id: 1, url: 'discourse://auth_redirect?payload=cold', origin: 'cold' },
      initialAuthDeepLinkSettled: false,
      onInitialAuthDeepLinkSettled: onSettled
    });
    expect(onSettled).not.toHaveBeenCalled();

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

    const nonce = extractStage1Nonce('inline-turnstile-webview');
    await sendCaptchaEvent('nodeseek', 'turnstile', nonce, {
      type: 'stage1-error',
      reason: 'widget-error',
      message: '人机验证加载失败，请重试。'
    });
    expect(view.getAllByText('人机验证加载失败，请重试。')).toHaveLength(1);
    await fireEvent.press(view.getByTestId('inline-turnstile-retry-button'));
    expect(view.queryByText('人机验证加载失败，请重试。')).toBeNull();
    await waitFor(() => expect(stage1Inject).toHaveBeenCalledTimes(1));
    expect(stage1Inject).toHaveBeenCalledWith(buildStage1TurnstileResetScript());
    expect(mountCount('inline-turnstile-webview')).toBe(1);

    stage1Inject.mockClear();
    await enterCredentials(view, 'ns_alice', 'ns-secret');
    await sendCaptchaToken('nodeseek', nonce, 'tok-stage1-unmount');
    await fireEvent.press(view.getByTestId('custom-login-submit-button'));
    await waitFor(() => expect(view.queryByTestId('inline-turnstile-webview')).toBeNull());
    await waitForCleanSubmit(view);
    expect(stage1Inject).not.toHaveBeenCalled();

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
      <CleanAuthSubmitWebView
        action="credentials"
        canSubmit={() => true}
        testID="owned-submit"
        request={request}
        onResult={onResult}
      />
    );
    const previous = mockMountedWebViews.get('owned-submit')!;
    await view.rerender(
      <CleanAuthSubmitWebView
        action="credentials"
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
});
