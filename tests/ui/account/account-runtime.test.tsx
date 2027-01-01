import { runInNewContext } from 'node:vm';
import { checkedAccountSnapshot, testAccountSnapshot } from '../../helpers/accountSessions';
import { captureDiagnosticEvents } from '../../helpers/diagnosticEvents';
import { createListenerSet } from '@/domain/shared/listenerSet';
import { isolateNetworkProxyModule } from './isolateNetworkProxyModule';
import { aggregateForumReadPlan } from '@/domain/forum/readPlan';
import { cdkReadyMessages, linuxDoWebViewMessage } from '../../helpers/linuxDoWebViewMessage';
import { reportLinuxDoWebLogin } from '../reportLinuxDoWebLogin';
import { createFeedPageReads } from '@/sources/feedPageReads';
import { settleLocalIdentityRestore } from '../settleLocalIdentityRestore';
import { act, renderHook, waitFor } from '@testing-library/react-native';
import { waitForState, actRejectAndWait, actStart, actAndWait, actResolveAndWait } from '../../helpers/actAndWait';
import { QueryObserver } from '@tanstack/react-query';
import { createRoot } from 'test-renderer';
import { cloneElement, useLayoutEffect, useRef } from 'react';
import { WebView } from 'react-native-webview';
import { PortalProvider } from '@gorhom/portal';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import { ReaderStyleProvider } from '@/ui/theme/ReaderStyleProvider';
import { resolveReaderStyleSettings, createTheme } from '@/ui/theme/tokens';
import { BackHandler, NativeModules, Text } from 'react-native';
import { useAppBackHandler } from '@/app/useAppBackHandler';
import { ComposerBottomSheet } from '@/ui/sheets/ComposerBottomSheet';
import * as SecureStore from 'expo-secure-store';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as legacyCookieMigration from '@/platform/storage/legacyCookieSnapshotMigration';
import { markAccountSessionHandoffPending, saveAccountSessionSnapshot } from '@/platform/storage/accountSessionStore';
import * as accountSessionStore from '@/platform/storage/accountSessionStore';
import { credentialVault, emptyCredentialSummaries } from '@/platform/storage/credentialVault';
import { useLocalIdentityRestore } from '@/features/account/useLocalIdentityRestore';
import { useAccountRuntime } from '@/features/account/useAccountRuntime';
import {
  linuxDoSnapshot,
  confirmFixtureAccounts,
  loginRuntimeDefaults,
  switchLinuxDoAccount
} from './loginRuntimeFixture';
import { accountRoute, backgroundRoundTrip } from './testAccountNavigation';
import { createAccountSurfaceOpener } from '@/features/account/openAccountSurface';
import { useAccountCredentialController } from '@/features/account/useAccountCredentialController';
import { useLinuxDoCredit } from '@/features/more/useLinuxDoCredit';
import { NodeSeekServicesPanel } from '@/features/more/components/NodeSeekServicesPanel';
import { MoreAccountPanel } from '@/features/more/components/MoreAccountPanel';

import { nativeSecureRandomHex } from '@/platform/android/secureRandom';
import { appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import { forumWrites } from '@/forum/forumWrites';
import { prepareForumReplySubmission } from '@/forum/forumReplySubmission';
import type { ReadRecovery } from '../../../src/forum/readRecovery';
import { resumeInfiniteQueryPage } from '@/platform/query/useFirstPageInfiniteQuery';
import { DEFAULT_SEARCH_FILTERS } from '@/domain/forum/searchFilters';
import { discourseReadingQueryKey } from '@/platform/query/discourseReading';
import { createAccountSessionSnapshot, type SessionSite } from '@/domain/session/siteSessionState';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
import { readManagedCookieHeader, setLinuxDoCookieResponseBarrier } from '@/platform/network/managedCookies';
import { LINUXDO_WEBVIEW_PROBE_SCRIPT } from '../../../src/sources/loginWebViewScripts';
import * as accountRead from '@/sources/accountRead';
import { waitForLinuxDoLoginInitialization } from '../../../src/features/account/linuxDoLoginInitialization';
import { browserFetchIntentFromInit } from '@/platform/network/browserFetchIntent';
import { createNotificationGateway, readForegroundNotificationAccess } from '@/sources/notificationGateway';
import type { DiagnosticEvent } from '@/platform/diagnostics/diagnosticPolicy';
import {
  REQUEST_CANCELED_MESSAGE,
  RequestCanceledError,
  RequestTimeoutError,
  prepareRequestToSend,
  type Fetcher
} from '@/platform/network/request';

import type { SearchResponse, Source } from '@/domain/forum/models';
import { LOGIN_FORM_ADAPTERS } from '../../../src/features/account/loginFormAdapters';
import { QueryTestWrapper } from '../QueryTestWrapper';
import { fireEvent, render, pressLabels, pressTexts } from '../render';
import { linuxDoConnectHtml } from '../../fixtures/linuxDoConnectEvidence';
import { linuxDoListResponse, jsonResponse, jsonTextResponse } from '../../helpers/jsonResponse';
import { capturePress, webViewMessage } from '../../helpers/nativeEvents';
import { expectNoCalls } from '../checks';
import { testForumUser } from '../../helpers/topicFixtures';

jest.mock('react-native-webview', () =>
  require('../webViewMock').createWebViewMock({
    handle: () => ({
      injectJavaScript: mockWebViewInjectJavaScript,
      postMessage: mockWebViewPostMessage,
      reload: () => undefined,
      stopLoading: mockWebViewStopLoading
    }),
    onMount: (props: { source?: { uri?: string } }) => {
      mockWebViewLoads.push(props.source?.uri || '');
    },
    onRender: () => {
      mockWebViewRenders++;
    },
    testID: 'login-webview'
  })
);
let mockWebViewLoads: string[] = [];
let mockWebViewRenders = 0;
const mockWebViewInjectJavaScript = jest.fn<void, [string]>();
const mockWebViewPostMessage = jest.fn<void, [string]>();
const mockWebViewStopLoading = jest.fn<void, []>();

async function enterUnifiedSiteLoginWebView(view: Pick<AccountView, 'getByTestId' | 'queryByTestId'>) {
  const entry = await waitFor(() => {
    const button = view.queryByTestId('login-method-site-webview');
    if (!button) expect(view.queryByTestId('unified-login-site-webview')).toBeTruthy();
    return button;
  });
  if (entry) await fireEvent.press(entry);
  await waitFor(() => expect(view.getByTestId('unified-login-site-webview')).toBeTruthy());
}
jest.mock('@/platform/network/managedCookies', () => ({
  ...jest.requireActual('@/platform/network/managedCookies'),
  setLinuxDoCookieResponseBarrier: jest.fn(async () => undefined),
  setLinuxDoMediaRecheck: jest.fn(async () => undefined),
  readManagedCookieHeader: jest.fn(async (url: string) => ({
    status: 'ok',
    header: new URL(url).hostname === 'credit.linux.do' ? 'linux_do_credit_session_id=fixture' : 'test-session=fixture'
  }))
}));
jest.mock('../../../src/features/account/linuxDoLoginInitialization', () => ({
  ...jest.requireActual<typeof import('../../../src/features/account/linuxDoLoginInitialization')>(
    '../../../src/features/account/linuxDoLoginInitialization'
  ),
  waitForLinuxDoLoginInitialization: jest.fn(async () => true)
}));
jest.mock('@/platform/android/secureRandom', () => ({ nativeSecureRandomHex: jest.fn() }));
type AccountRuntime = ReturnType<typeof useAccountRuntime>;
type AccountView = Awaited<ReturnType<typeof render>>;
const cookieBarrier = jest.mocked(setLinuxDoCookieResponseBarrier);
const loginPage = (view: Pick<AccountView, 'getByTestId'>) => view.getByTestId('login-webview');

async function authScriptMessage(page: ReturnType<typeof loginPage>, fetch?: Fetcher) {
  const { injectedJavaScript, source } = page.props;
  const post = Promise.withResolvers<string>();
  const browser = {
    top: undefined as unknown,
    ReactNativeWebView: { postMessage: post.resolve },
    addEventListener: jest.fn()
  };
  browser.top = browser;
  runInNewContext(injectedJavaScript, {
    window: browser,
    document: { querySelector: () => null, addEventListener: jest.fn() },
    location: { href: source.uri },
    URL,
    performance,
    setTimeout,
    clearTimeout,
    setInterval: jest.fn(),
    fetch
  });
  return { nativeEvent: { data: await post.promise, url: new URL(source.uri).origin } };
}
function openLogin(runtime: AccountRuntime, site: SessionSite, fill = false) {
  return actAndWait(() =>
    runtime.center.handleAccountCenterCommand({ type: fill ? 'open-login-with-fill' : 'open-login', site })
  );
}
async function openSiteLogin(runtime: AccountRuntime, view: AccountView, site: SessionSite) {
  await openLogin(runtime, site);
  await enterUnifiedSiteLoginWebView(view);
}

function expectAccountBlocked(
  runtime: AccountRuntime,
  site: SessionSite,
  reason: 'identity-unavailable' | 'identity-pending' | 'source-disabled'
) {
  expect(runtime.read.readGateway.getReadPlan(site, 'account-data')).toMatchObject({ state: 'blocked', reason });
}

function pendingHandoff() {
  const marker = Promise.withResolvers<void>();
  const mark = jest
    .spyOn(accountSessionStore, 'markAccountSessionHandoffPending')
    .mockImplementationOnce(() => marker.promise);
  return { marker, mark };
}

function saveNodeSeekAccount() {
  return saveAccountSessionSnapshot(checkedAccountSnapshot('nodeseek', testForumUser('nodeseek', '42', 'alice')));
}

function advanceAccountTime(ms: number) {
  return actAndWait(() => jest.advanceTimersByTimeAsync(ms));
}
function challengeResponse(status: 403 | 429) {
  return new Response('<title>Just a moment...</title>', {
    status,
    headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' }
  });
}

async function loadWebPage(page: Parameters<typeof fireEvent>[0], url: string) {
  await fireEvent(page, 'loadStart', { nativeEvent: { url, loading: true } });
  await fireEvent(page, 'loadEnd', { nativeEvent: { url } });
}

async function reportChallengeCleared(page: Parameters<typeof fireEvent>[0], url: string) {
  for (const message of cdkReadyMessages(url + ':1')) await fireEvent(page, 'message', message);
}
function signedInPage(
  hasSessionInitialization: boolean,
  documentKey = 'https://linux.do/latest:1234',
  userAgent = 'WebView fixture agent'
) {
  return linuxDoWebViewMessage('https://linux.do', {
    documentKey,
    userAgent,
    status: 'logged-in',
    hasChallengeMarker: false,
    hasSessionInitialization
  });
}
function signedOutPage(id: string) {
  const url = 'https://linux.do/latest';
  return linuxDoWebViewMessage(url, {
    documentKey: url + ':' + id,
    status: 'logged-out',
    hasChallengeMarker: false,
    userAgent: 'fixture'
  });
}
function mockNativeClear(clear: () => Promise<boolean> = async () => true) {
  const clearManagedLoginCookies = jest.fn(clear);
  NativeModules.NetworkProxyModule = { ...NativeModules.NetworkProxyModule, clearManagedLoginCookies };
  return clearManagedLoginCookies;
}

let events: DiagnosticEvent[] = [];
let restoreNetworkProxy: () => void;
let defaultStorageRead: jest.SpyInstance;

const hiddenPages = { includeHiddenElements: true };
function openCredit(runtime: () => AccountRuntime) {
  return actAndWait(() => runtime().center.linuxDoCredit.open());
}
function canReadNotifications(runtime: AccountRuntime, site: SessionSite, id: string | number) {
  return runtime.read.notificationSessionMatches(site, site + ':' + id, 'foreground-read');
}
const accountDefaults = loginRuntimeDefaults();

function currentReadRecovery(
  queryKey: ReadRecovery['queryKey'],
  resume: ReadRecovery['resume'] = async () => 'completed' as const
): ReadRecovery {
  return { queryKey, isCurrent: () => true, resume };
}

function mockFetcher(implementation?: Fetcher) {
  return jest.fn<ReturnType<Fetcher>, Parameters<Fetcher>>(implementation);
}
function json(value: unknown, status = 200) {
  return jsonResponse(value, { status });
}

function linuxDoCurrentUserResponse(id: number | string, username: string) {
  return Response.json({ current_user: { id, username } });
}

async function renderRuntime(fetcher: Fetcher, visibleContentSources: readonly Source[] = ['linuxdo']) {
  await saveAccountSessionSnapshot(linuxDoSnapshot());
  const notify = jest.fn();
  const mount = () =>
    renderHook(
      ({ visibleContentSources }: { visibleContentSources: readonly Source[] }) =>
        useAccountRuntime({
          ...accountDefaults,
          visibleContentSources,
          fetcher,
          notify,
          isMoreSectionActive: () => false
        }),
      { initialProps: { visibleContentSources }, wrapper: QueryTestWrapper }
    );
  const site = visibleContentSources.find(
    (source) => source === 'linuxdo' || source === 'nodeseek' || source === 'yaohuo'
  );
  const hook = site ? await settleLocalIdentityRestore(site, mount) : await mount();
  await waitFor(() => expect(hook.result.current.read.sessionsReady).toBe(true));
  if (visibleContentSources.includes('linuxdo')) await confirmFixtureAccounts(() => hook.result.current, 'linuxdo');
  return { ...hook, notify };
}

beforeEach(async () => {
  await AsyncStorage.clear();
  await AsyncStorage.setItem('account-session.migration.v1', '1');
  defaultStorageRead = jest.spyOn(SecureStore, 'getItemAsync').mockResolvedValue(null);
  restoreNetworkProxy = isolateNetworkProxyModule();
  cookieBarrier.mockClear();
  jest.spyOn(SecureStore, 'deleteItemAsync').mockResolvedValue(undefined);
  mockWebViewLoads = [];
  mockWebViewRenders = 0;
  mockWebViewInjectJavaScript.mockReset();
  mockWebViewPostMessage.mockReset();
  mockWebViewStopLoading.mockReset();
  jest.mocked(nativeSecureRandomHex).mockResolvedValue('a'.repeat(32));
  events = captureDiagnosticEvents();
});
afterEach(() => {
  jest.useRealTimers();
  defaultStorageRead.mockRestore();
  setDiagnosticWriter(null);
  jest.mocked(SecureStore.deleteItemAsync).mockRestore();
  jest.restoreAllMocks();
  restoreNetworkProxy();
});

it.each(['linuxdo', 'nodeseek'] as const)(
  'keeps both accounts on reorder but retires only %s access on disable (MORE-05)',
  async (source) => {
    await saveNodeSeekAccount();
    const fetcher = mockFetcher(async () => {
      throw new Error('Unexpected site request');
    });
    const hook = await renderRuntime(fetcher, ['linuxdo', 'nodeseek']);
    const runtime = () => hook.result.current;
    await confirmFixtureAccounts(runtime, 'nodeseek');
    const { write, read } = runtime();
    const kept = source === 'linuxdo' ? 'nodeseek' : 'linuxdo';
    const ticket = await write.ensureWritableSession(source);
    const other = await write.ensureWritableSession(kept);
    const plan = read.readGateway.getReadPlan(source, 'feed');
    const reply = (session: typeof ticket) =>
      prepareForumReplySubmission(forumWrites(appQueryClient, session), 'topic-11', '回复');
    reply(ticket).begin()!.settle('uncertain');

    await hook.rerender({ visibleContentSources: ['nodeseek', 'linuxdo'] });
    expect(write.isWritableSessionTicketCurrent(ticket)).toBe(true);
    expect(read.readGateway.getReadPlan(source, 'feed')).toEqual(plan);

    await hook.rerender({ visibleContentSources: [kept] });
    expect(write.isWritableSessionTicketCurrent(ticket)).toBe(false);
    expect(write.isWritableSessionTicketCurrent(other)).toBe(true);

    await hook.rerender({ visibleContentSources: ['nodeseek', 'linuxdo'] });
    const current = await write.ensureWritableSession(source);
    expect(current.identityKey).toBe(ticket.identityKey);
    expect(reply(current).phase).toBe('uncertain');
    expect(write.isWritableSessionTicketCurrent(other)).toBe(true);
    expect(write.isWritableSessionTicketCurrent(ticket)).toBe(false);
    await expect(read.readGateway.getFeed({ source }, { plan })).rejects.toBeInstanceOf(RequestCanceledError);
    expect(fetcher).not.toHaveBeenCalled();
  }
);

describe('LDC website authorization', () => {
  async function renderCreditHosts(
    fetcher: Fetcher = async () => linuxDoCurrentUserResponse(7, 'alice'),
    wireCredit = false,
    options: {
      recoveryNavigation?: Parameters<typeof useAccountRuntime>[0]['recoveryNavigation'];
      transactions?: boolean;
    } = {}
  ) {
    await saveAccountSessionSnapshot(linuxDoSnapshot());
    const notify = jest.fn();
    let runtime!: AccountRuntime;
    let credit!: ReturnType<typeof useLinuxDoCredit>;
    type HostProps = { enabled?: boolean; screen?: 'more' | 'feed'; blockedMessage?: string; appActive?: boolean };
    function Harness({ enabled = true, screen = 'more', blockedMessage = '', appActive = true }: HostProps) {
      runtime = useAccountRuntime({
        ...accountDefaults,
        appActive,
        visibleContentSources: enabled ? ['linuxdo'] : [],
        fetcher,
        notify,
        recoveryNavigation: options.recoveryNavigation ?? accountDefaults.recoveryNavigation,
        isMoreSectionActive: () => screen === 'more',
        webViewBlockMessage: blockedMessage
      });
      const user = runtime.read.accountSessionViewModels.linuxdo.currentUser;
      credit = useLinuxDoCredit({
        active: wireCredit && runtime.read.sessionsReady && screen === 'more',
        gateway: runtime.read.readGateway,
        plan: runtime.read.readGateway.getReadPlan('linuxdo', 'account-data'),
        user,
        center: { linuxDoCredit: runtime.center.linuxDoCredit, command: runtime.center.handleAccountCenterCommand },
        transactions: options.transactions
      });
      return runtime.hosts.element;
    }
    const view = await settleLocalIdentityRestore('linuxdo', () => render(<Harness />, { wrapper: QueryTestWrapper }));
    await waitFor(() => expect(runtime.read.sessionsReady).toBe(true));
    await confirmFixtureAccounts(() => runtime, 'linuxdo');
    return {
      view,
      runtime: () => runtime,
      credit: () => credit,
      rerender: (props: HostProps) => view.rerender(<Harness {...props} />),
      notify
    };
  }

  async function renderSignedInCredit() {
    const fetcher = jest.fn(async () => linuxDoCurrentUserResponse(7, 'alice'));
    return { ...(await renderCreditHosts(fetcher)), fetcher };
  }

  function authMessage(status: 'complete' | 'interaction-required', nonce = 'a'.repeat(32)) {
    return webViewMessage({ type: 'linuxdo-credit-auth', nonce, status }, 'https://credit.linux.do/home');
  }

  async function creditReport(page: ReturnType<typeof loginPage>, username = 'alice') {
    const lookup = jest.fn(async () =>
      Response.json({ error_msg: '', data: { id: username === 'alice' ? '7' : '8', username } })
    );
    const report = await authScriptMessage(page, lookup);
    expect(lookup).toHaveBeenCalledWith('/api/v1/oauth/user-info', expect.objectContaining({ credentials: 'include' }));
    expect(JSON.parse(report.nativeEvent.data)).toMatchObject({ type: 'linuxdo-credit-auth', status: 'complete' });
    return report;
  }

  function connectReply(visitCount: number) {
    const response = new Response(linuxDoConnectHtml.replace('>88</span>', `>${visitCount}</span>`), {
      headers: { 'content-type': 'text/html' }
    });
    Object.defineProperty(response, 'url', { value: 'https://connect.linux.do/' });
    return response;
  }

  function currentLevel(username: string) {
    return Response.json({ user_summary: { user: { username, trust_level: 3 }, days_visited: 119 } });
  }

  async function loadInitialLevel(runtime: () => AccountRuntime) {
    const startRefresh = () => actStart(() => runtime().center.linuxDoLevel.refreshLinuxDoLevel());
    const first = await startRefresh();
    await waitForState(() =>
      expect(runtime().center.linuxDoLevel.linuxDoLevelProfile?.requirements[0]?.current).toBe(88)
    );
    await expect(first.pending).resolves.toBe(true);
    return startRefresh;
  }

  it('hides cached Connect progress as soon as linux.do is disabled and discards a late refresh', async () => {
    const delayed = Promise.withResolvers<Response>();
    const fetchConnect = mockFetcher()
      .mockResolvedValueOnce(connectReply(88))
      .mockReturnValueOnce(delayed.promise)
      .mockResolvedValueOnce(connectReply(90));
    const { runtime, rerender } = await renderCreditHosts(async (url, init) => {
      if (url === 'https://connect.linux.do/') return fetchConnect(url, init);
      if (url === 'https://linux.do/my/summary.json') return currentLevel('alice');
      throw new Error(`Unexpected request ${url}`);
    });
    const startRefresh = await loadInitialLevel(runtime);
    const delayedRefresh = await startRefresh();
    await waitFor(() => expect(fetchConnect).toHaveBeenCalledTimes(2));
    const signal = fetchConnect.mock.calls[1]?.[1]?.signal;

    await rerender({ enabled: false });
    expect(runtime().center.linuxDoLevel.linuxDoLevelProfile).toBeNull();
    await expect(delayedRefresh.pending).resolves.toBe(false);
    expect(signal?.aborted).toBe(true);
    await act(async () => delayed.resolve(connectReply(89)));

    await rerender({ enabled: true });
    expect(runtime().center.linuxDoLevel.linuxDoLevelProfile).toBeNull();
    const restored = await startRefresh();
    await waitForState(() =>
      expect(runtime().center.linuxDoLevel.linuxDoLevelProfile?.requirements[0]?.current).toBe(90)
    );
    await expect(restored.pending).resolves.toBe(true);
  });

  it('hands a level read from the forum challenge to Connect only after the forum releases it', async () => {
    const summary = 'https://linux.do/my/summary.json';
    const connect = 'https://connect.linux.do/';
    let summaries = 0;
    let progress = 0;
    const { view, runtime } = await renderCreditHosts(async (url) => {
      if (url === summary) return ++summaries === 1 ? challengeResponse(403) : currentLevel('alice');
      if (url === connect) return ++progress === 1 ? challengeResponse(403) : connectReply(91);
      throw new Error('unexpected site');
    });
    const challenge = async (url: string, id: number) => {
      const hidden = await view.findByTestId('login-webview', hiddenPages);
      await fireEvent(
        hidden,
        'message',
        webViewMessage({ type: 'linuxdo-browser-fetch', url, challenge: true, id }, url)
      );
    };
    await act(async () => void runtime().center.linuxDoLevel.refreshLinuxDoLevel());
    await challenge(summary, 1);
    await fireEvent.press(await view.findByText('检测并继续'));
    await challenge(connect, 2);
    await waitFor(() => expect(loginPage(view).props.source.uri).toBe(connect));
    expect(view.queryByText('重新验证')).toBeNull();
    expect([summaries, progress]).toEqual([2, 1]);
    await fireEvent.press(view.getByTestId('account-verification-continue'));
    await waitForState(() =>
      expect(runtime().center.linuxDoLevel.linuxDoLevelProfile?.requirements[0]?.current).toBe(91)
    );
    expect([summaries, progress]).toEqual([3, 2]);
    expect(view.queryByTestId('login-webview')).toBeNull();
  });

  it.each(['cancel', 'continue', 'failed', 'close-failed', 'continue-failed', 'close-away', 'retry-switch'] as const)(
    'keeps Connect verification scoped to the current level request on %s',
    async (action) => {
      let verified = false;
      let summaries = 0;
      const retryReads: string[] = [];
      const { view, runtime, notify, rerender } = await renderCreditHosts(async (url) => {
        if (verified) retryReads.push(new URL(url).pathname);
        if (url === 'https://linux.do/session/current.json')
          return action === 'retry-switch'
            ? linuxDoCurrentUserResponse(8, 'bob')
            : linuxDoCurrentUserResponse(7, 'alice');
        if (url === 'https://linux.do/my/summary.json') {
          summaries++;
          if (action === 'failed' && summaries > 1) return new Response('', { status: 500 });
          return currentLevel('alice');
        }
        if (url === 'https://connect.linux.do/') {
          const response = verified
            ? new Response(linuxDoConnectHtml, { headers: { 'content-type': 'text/html' } })
            : new Response('', { status: 403, headers: { 'cf-mitigated': 'challenge' } });
          Object.defineProperty(response, 'url', { value: url });
          return response;
        }
        throw new Error('unexpected site');
      });
      await act(async () => void runtime().center.linuxDoLevel.refreshLinuxDoLevel());
      const hidden = await view.findByTestId('login-webview', { includeHiddenElements: true });
      const url = 'https://connect.linux.do/';
      expect(hidden.props.source.uri).toBe(url);
      await fireEvent(
        hidden,
        'message',
        webViewMessage({ type: 'linuxdo-browser-fetch', url, challenge: true, id: 1 }, url)
      );
      const page = await view.findByTestId('login-webview');
      expect(page.props.source.uri).toBe('https://connect.linux.do/');
      expect(runtime().hosts.surfaces.linuxdo).toBe(true);
      expect(runtime().read.readGateway.getReadPlan('linuxdo', 'level').state).toBe('blocked');
      expect(cookieBarrier.mock.calls.at(-1)?.slice(0, 2)).toEqual([true, 'surface-open']);
      const closed = Promise.withResolvers<void>();
      cookieBarrier.mockImplementationOnce(() => closed.promise);
      expect(page.props.onShouldStartLoadWithRequest({ url: 'https://linux.do/login' })).toBe(false);
      expect(runtime().read.accountSessionViewModels.linuxdo.hasConfirmedAccount).toBe(true);
      expect(runtime().center.linuxDoLevel.linuxDoLevelProfile?.activity.daysVisited).toBe(119);
      verified = true;
      notify.mockClear();
      const manualClose =
        action === 'cancel' || action === 'close-failed' || action === 'close-away' || action === 'retry-switch';
      await fireEvent.press(
        view.getByTestId(manualClose ? 'account-verification-close' : 'account-verification-continue')
      );
      expect(view.queryByTestId('login-webview')).toBeNull();
      expect(summaries).toBe(1);
      expect(cookieBarrier.mock.calls.at(-1)?.slice(0, 2)).toEqual([false, 'surface-close']);
      const handoffFailure = action !== 'cancel' && action !== 'continue' && action !== 'failed';
      if (action === 'close-away') await rerender({ screen: 'feed' });
      await act(async () => {
        if (handoffFailure) closed.reject(new Error('close interrupted'));
        else closed.resolve();
      });
      await waitFor(() => expect(runtime().hosts.surfaces.linuxdo).toBe(false));
      if (manualClose || handoffFailure) {
        expect(notify).not.toHaveBeenCalled();
        expect(retryReads).toEqual([]);
      }
      if (action === 'close-away' || action === 'cancel') {
        expect(runtime().center.linuxDoLevel.linuxDoLevelError).not.toMatch(/交接/);
        if (action === 'cancel')
          expect(runtime().center.linuxDoLevel.linuxDoLevelProfile?.activity.daysVisited).toBe(119);
      } else if (handoffFailure) {
        const level = () => runtime().center.linuxDoLevel;
        expect(level().linuxDoLevelError).toMatch(/交接/);
        expect(level().linuxDoLevelProfile?.activity.daysVisited).toBe(119);
        const release = Promise.withResolvers<void>();
        cookieBarrier.mockImplementationOnce(() => release.promise);
        const { pending } = await actStart(() => level().refreshLinuxDoLevel());
        expect(level().linuxDoLevelBusy).toBe(true);
        await expect(level().refreshLinuxDoLevel()).resolves.toBe(false);
        expect(retryReads).toEqual([]);
        await act(async () => release.resolve());
        await waitForState(() => expect(level().linuxDoLevelBusy).toBe(false));
        await expect(pending).resolves.toBe(action !== 'retry-switch');
        if (action === 'retry-switch') {
          expect(retryReads).toEqual(['/session/current.json']);
          expect(level().linuxDoLevelProfile).toBeNull();
        } else {
          expect(retryReads).toEqual(['/session/current.json', '/my/summary.json', '/']);
          expect(level().linuxDoLevelError).toBe('');
          expect(level().linuxDoLevelProfile?.requirements[0]?.current).toBe(88);
        }
        return;
      }
      if (action === 'continue')
        await waitForState(() =>
          expect(runtime().center.linuxDoLevel.linuxDoLevelProfile?.requirements[0]?.current).toBe(88)
        );
      expect(view.queryByTestId('login-webview')).toBeNull();
      if (action === 'failed')
        await waitFor(() => expect(notify).toHaveBeenCalledWith(expect.stringContaining('等级读取失败')));
      expect(summaries).toBe(manualClose ? 1 : 2);
      expect(runtime().read.accountSessionViewModels.linuxdo.hasConfirmedAccount).toBe(true);
    }
  );

  it.each(['alice', 'bob'])('clears level progress during login handoff before confirming %s', async (nextUser) => {
    let username = 'alice';
    let visitCount = 88;
    const fetcher = mockFetcher(async (url) => {
      if (url === 'https://connect.linux.do/') return connectReply(visitCount);
      if (url === 'https://linux.do/my/summary.json') return currentLevel(username);
      if (url === 'https://linux.do/session/current.json') {
        return Response.json({ current_user: { id: username === 'alice' ? 7 : 8, username } });
      }
      throw new Error(`Unexpected request ${url}`);
    });
    const { view, runtime } = await renderCreditHosts(fetcher);
    const startRefresh = await loadInitialLevel(runtime);
    expect(view.queryByTestId('login-webview')).toBeNull();
    const epoch = runtime().read.forumSessionEpochs.linuxdo;

    await openSiteLogin(runtime(), view, 'linuxdo');
    await waitFor(() => expect(loginPage(view).props.source.uri).toBe('https://linux.do/login'));
    expect(runtime().read.readGateway.getReadPlan('linuxdo', 'level').state).toBe('blocked');
    expect(runtime().center.linuxDoLevel.linuxDoLevelProfile).toBeNull();
    await expect(runtime().center.linuxDoLevel.refreshLinuxDoLevel()).resolves.toBe(false);

    username = nextUser;
    visitCount = 95;
    await pressTexts(view, '检测登录');
    if (nextUser === 'alice') {
      await waitFor(() =>
        expect(fetcher.mock.calls.some(([url]) => url === 'https://linux.do/session/current.json')).toBe(true)
      );
      await view.findByTestId('login-webview');
      await pressLabels(view, '关闭');
    }
    await waitFor(() => {
      expect(runtime().read.accountSessionViewModels.linuxdo.currentUser?.username).toBe(nextUser);
      expect(runtime().read.readGateway.getReadPlan('linuxdo', 'level').state).toBe('ready');
    });
    expect(runtime().read.forumSessionEpochs.linuxdo).toBe(nextUser === 'alice' ? epoch : epoch + 1);
    expect(runtime().center.linuxDoLevel.linuxDoLevelProfile).toBeNull();
    const refresh = await startRefresh();
    await waitFor(() => {
      expect(runtime().center.linuxDoLevel.linuxDoLevelProfile).toMatchObject({
        username: nextUser,
        source: 'connect'
      });
      expect(runtime().center.linuxDoLevel.linuxDoLevelProfile?.requirements[0]?.current).toBe(95);
    });
    await expect(refresh.pending).resolves.toBe(true);
  });

  async function confirmCreditAccount(view: AccountView, runtime: () => AccountRuntime, forum: jest.Mock) {
    forum.mockClear();
    await pressTexts(view, '检测登录');
    await waitFor(() => expect(forum).toHaveBeenCalled());
    await pressLabels(view, '关闭');
    await waitForState(() =>
      expect(runtime().read.readGateway.getReadPlan('linuxdo', 'account-data').state).toBe('ready')
    );
  }

  it('reads a fresh balance and first ledger page after the same forum account signs in again', async () => {
    let balance = '1.00';
    const ledger = jest.fn(() =>
      Response.json({ error_msg: '', data: { orders: [], page: 1, page_size: 20, total: 0 } })
    );
    const forum = jest.fn(() => linuxDoCurrentUserResponse(7, 'alice'));
    const { view, runtime, credit } = await renderCreditHosts(
      async (url) => {
        if (url === 'https://linux.do/session/current.json') return forum();
        if (url === 'https://credit.linux.do/api/v1/oauth/user-info')
          return Response.json({
            error_msg: '',
            data: { id: '7', username: 'alice', available_balance: balance, pending_balance: '0.00' }
          });
        if (url === 'https://credit.linux.do/api/v1/order/transactions') return ledger();
        throw new Error('Unexpected request');
      },
      true,
      { transactions: true }
    );
    await waitFor(() => expect(credit().loaded).toBe(true));
    expect(credit().account?.availableBalance).toBe('1.00');
    expect(ledger).toHaveBeenCalledTimes(1);
    const epoch = runtime().read.forumSessionEpochs.linuxdo;
    await openSiteLogin(runtime(), view, 'linuxdo');
    expect(credit().account).toBeUndefined();
    balance = '12.34';
    await confirmCreditAccount(view, runtime, forum);
    expect(runtime().read.forumSessionEpochs.linuxdo).toBe(epoch);
    await waitFor(() => expect(credit().account?.availableBalance).toBe('12.34'));
    await waitFor(() => expect(credit().loaded).toBe(true));
    expect(ledger).toHaveBeenCalledTimes(2);
  });

  it.each([401, 403])(
    'recovers Credit HTTP %s through its corresponding authorization or verification flow',
    async (status) => {
      let connected = false;
      const fetcher = mockFetcher(async (url) => {
        if (url === 'https://linux.do/session/current.json') return linuxDoCurrentUserResponse(7, 'alice');
        if (url === 'https://credit.linux.do/api/v1/oauth/user-info')
          return connected
            ? Response.json({
                error_msg: '',
                data: { id: '7', username: 'alice', available_balance: '12.34', pending_balance: '0.10' }
              })
            : new Response(status === 403 ? '<title>Just a moment...</title>' : '', {
                status,
                headers: { 'Content-Type': 'text/html', ...(status === 403 ? { 'cf-mitigated': 'challenge' } : {}) }
              });
        throw new Error(`Unexpected request ${url}`);
      });
      const { view, runtime, credit } = await renderCreditHosts(fetcher, true);
      if (status === 403) {
        await waitFor(() => expect(credit().error).toMatchObject({ kind: 'verification-required' }));
        expect(credit().busy).toBe(false);
        expect(mockWebViewLoads).toEqual([]);
        expect(runtime().read.readGateway.getReadPlan('linuxdo', 'account-data').state).toBe('ready');
        await openCredit(runtime);
      }
      await waitFor(() =>
        expect(view.getByTestId('login-webview', hiddenPages).props.source.uri).toBe('https://credit.linux.do/home')
      );
      expect(runtime().center.linuxDoCredit.busy).toBe(status === 401);
      expect(runtime().hosts.surfaces.linuxdo).toBe(status === 403);
      expect(runtime().read.readGateway.getReadPlan('linuxdo', 'account-data').state).toBe('blocked');
      expect(runtime().read.accountSessionViewModels.linuxdo.currentUser?.username).toBe('alice');
      connected = true;
      if (status === 403) await pressLabels(view, '完成并刷新');
      else {
        expect(view.queryByText('连接 LDC')).toBeNull();
        expect(credit().error).toBeNull();
        await fireEvent(view.getByTestId('login-webview', hiddenPages), 'message', {
          nativeEvent: { ...authMessage('complete').nativeEvent, url: 'https://credit.linux.do' }
        });
      }
      await waitFor(() => expect(credit().account?.availableBalance).toBe('12.34'));
      expect(runtime().center.linuxDoCredit.busy).toBe(false);
      expect(runtime().read.readGateway.getReadPlan('linuxdo', 'account-data').state).toBe('ready');
      await act(async () => runtime().center.linuxDoCredit.connectSilently());
      expect(mockWebViewLoads).toEqual(['https://credit.linux.do/home']);
      expect(view.queryByTestId('login-webview', hiddenPages)).toBeNull();
    }
  );

  it('deduplicates silent connection and stays busy until the unmounted browser hands off cookies and reconciles', async () => {
    const probe = Promise.withResolvers<Response>();
    const fetcher = jest.fn(() => probe.promise);
    const { view, runtime } = await renderCreditHosts(fetcher);
    const balance = ['forum', 'linuxdo', 'account-data', 'ldc-account'];
    appQueryClient.setQueryData(balance, { availableBalance: '1.00' });
    const settled = jest.fn();
    const connect = () => runtime().center.linuxDoCredit.connectSilently().then(settled);
    const { pending } = await actStart(() => Promise.all([connect(), connect()]));
    const browser = view.getByTestId('login-webview', hiddenPages);
    expect(mockWebViewLoads).toEqual(['https://credit.linux.do/home']);
    expect(settled).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
    const handoff = Promise.withResolvers<void>();
    cookieBarrier.mockImplementationOnce(() => {
      expect(view.queryByTestId('login-webview', hiddenPages)).toBeNull();
      return handoff.promise;
    });
    await fireEvent(browser, 'message', await creditReport(browser));
    expect(view.queryByTestId('login-webview', hiddenPages)).toBeNull();
    expect(runtime().center.linuxDoCredit.busy).toBe(true);
    expect(settled).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
    await act(async () => handoff.resolve());
    await waitForState(() => expect(fetcher).toHaveBeenCalledTimes(1));
    expect(runtime().center.linuxDoCredit.busy).toBe(true);
    expect(settled).not.toHaveBeenCalled();
    await actResolveAndWait(probe, () => pending, linuxDoCurrentUserResponse(7, 'alice'));
    expect(settled).toHaveBeenCalledTimes(2);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(runtime().center.linuxDoCredit.busy).toBe(false);
    expect(appQueryClient.getQueryState(balance)?.isInvalidated).toBe(true);
  });

  it.each(['manual', 'silent'] as const)(
    'finishes Credit %s close when the physical stop command throws',
    async (mode) => {
      const { view, runtime } = await renderCreditHosts();
      let settled = mode === 'manual';
      await act(async () => {
        if (mode === 'manual') await runtime().center.linuxDoCredit.open();
        else
          void runtime()
            .center.linuxDoCredit.connectSilently()
            .then(() => (settled = true));
      });
      const browser = view.getByTestId('login-webview', hiddenPages);
      const failure = new Error('controlled physical stop failure');
      mockWebViewStopLoading.mockImplementationOnce(() => {
        throw failure;
      });
      await act(async () => {
        let thrown: unknown;
        try {
          if (mode === 'manual') runtime().hosts.closeTopmostSurface();
          else browser.props.onMessage(authMessage('complete'));
        } catch (error) {
          thrown = error;
        }
        expect(thrown).toBe(failure);
      });
      expect(view.queryByTestId('login-webview', hiddenPages)).toBeNull();
      await waitFor(() => expect(settled).toBe(true));
      expect(runtime().center.linuxDoCredit.busy).toBe(false);
      expect(runtime().read.accountSessionViewModels.linuxdo.currentUser?.username).toBe('alice');
    }
  );

  it('ends an interaction-required silent attempt without a popup or retry storm and retains manual authorization', async () => {
    const { view, runtime, notify } = await renderSignedInCredit();
    const balance = ['forum', 'linuxdo', 'account-data', 'ldc-account'];
    appQueryClient.setQueryData(balance, { availableBalance: '1.00' });
    const { pending } = await actStart(() => runtime().center.linuxDoCredit.connectSilently());
    await fireEvent(view.getByTestId('login-webview', hiddenPages), 'message', authMessage('interaction-required'));
    await act(async () => {
      await pending;
      await runtime().center.linuxDoCredit.connectSilently();
    });
    expect(view.queryByTestId('login-webview', hiddenPages)).toBeNull();
    expect(runtime().center.linuxDoCredit.busy).toBe(false);
    expect(appQueryClient.getQueryState(balance)?.isInvalidated).toBe(false);
    expect(runtime().read.readGateway.getReadPlan('linuxdo', 'account-data').state).toBe('ready');
    expect(notify).not.toHaveBeenCalled();
    expect(mockWebViewLoads).toHaveLength(1);
    await openCredit(runtime);
    expect(view.getByTestId('login-webview', hiddenPages).props.source.uri).toBe('https://credit.linux.do/home');
    expect(view.getByTestId('login-webview', hiddenPages).props.injectedJavaScript).toBeUndefined();
  });

  it.each(['leave', 'disable', 'background', 'batched background', 'switch', 'identity'] as const)(
    'cancels silent authorization on %s and ignores late completion',
    async (exit) => {
      const { view, runtime, rerender, fetcher } = await renderSignedInCredit();
      const { pending } = await actStart(() => runtime().center.linuxDoCredit.connectSilently());
      const oldPage = view.getByTestId('login-webview', hiddenPages);
      if (exit === 'leave') await rerender({ screen: 'feed' });
      if (exit === 'disable') await rerender({ enabled: false });
      if (exit === 'background') await rerender({ appActive: false });
      if (exit === 'batched background') await backgroundRoundTrip();
      if (exit === 'switch') await openLogin(runtime(), 'linuxdo');
      if (exit === 'identity') {
        jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
        try {
          await act(async () => {
            await switchLinuxDoAccount(runtime(), 'bob');
            await jest.advanceTimersByTimeAsync(0);
          });
        } finally {
          jest.useRealTimers();
        }
      }
      if (exit === 'batched background') expect(view.queryByTestId('login-webview', hiddenPages)).toBeNull();
      await act(async () => {
        oldPage.props.onMessage(authMessage('complete'));
        await pending;
      });
      expect(runtime().center.linuxDoCredit.busy).toBe(false);
      expect(
        view
          .queryAllByTestId('login-webview', { includeHiddenElements: true })
          .some((page) => page.props.source.uri.includes('credit.linux.do'))
      ).toBe(false);
      if (exit === 'disable') {
        expect(fetcher).not.toHaveBeenCalled();
        await rerender({ enabled: true });
        expectAccountBlocked(runtime(), 'linuxdo', 'identity-pending');
        await act(async () => runtime().center.handleAccountCenterCommand({ type: 'refresh' }));
        expect(runtime().read.readGateway.getReadPlan('linuxdo', 'account-data').state).toBe('ready');
      }
    }
  );

  it('does not let stale messages or native failures close a new owner silent document', async () => {
    let username = 'alice';
    const fetcher = jest.fn(async () =>
      Response.json({ current_user: { id: username === 'alice' ? 7 : 8, username } })
    );
    const { view, runtime } = await renderCreditHosts(fetcher);
    const { pending: previous } = await actStart(() => runtime().center.linuxDoCredit.connectSilently());
    const oldPage = view.getByTestId('login-webview', hiddenPages);
    const previousReport = await creditReport(oldPage);
    username = 'bob';
    await act(async () => {
      await switchLinuxDoAccount(runtime(), 'bob');
    });
    await actAndWait(() => previous);
    jest.mocked(nativeSecureRandomHex).mockResolvedValueOnce('b'.repeat(32));
    const { pending: current } = await actStart(() => runtime().center.linuxDoCredit.connectSilently());
    const newPage = view.getByTestId('login-webview', hiddenPages);
    await act(async () => {
      oldPage.props.onMessage(previousReport);
      newPage.props.onMessage(previousReport);
      oldPage.props.onError({ nativeEvent: { description: 'late failure' } });
      oldPage.props.onRenderProcessGone();
    });
    expect(view.getByTestId('login-webview', hiddenPages)).toBe(newPage);
    expect(runtime().center.linuxDoCredit.busy).toBe(true);
    await fireEvent(newPage, 'message', await creditReport(newPage, username));
    await actAndWait(() => current);
    expect(runtime().center.linuxDoCredit.busy).toBe(false);
  });

  it('keeps a silent Credit 403 page mounted for passive verification and stops other HTTP failures', async () => {
    const { view, runtime } = await renderCreditHosts();
    const { pending } = await actStart(() => runtime().center.linuxDoCredit.connectSilently());
    const browser = view.getByTestId('login-webview', hiddenPages);
    expect(browser.props.source.uri).toBe('https://credit.linux.do/home');
    await fireEvent(browser, 'httpError', { nativeEvent: { url: 'https://credit.linux.do/home', statusCode: 403 } });
    expect(view.getByTestId('login-webview', hiddenPages)).toBe(browser);
    expect(runtime().center.linuxDoCredit.busy).toBe(true);
    await fireEvent(browser, 'httpError', { nativeEvent: { url: 'https://credit.linux.do/home', statusCode: 500 } });
    await actAndWait(() => pending);
    expect(view.queryByTestId('login-webview', hiddenPages)).toBeNull();
    expect(runtime().center.linuxDoCredit.busy).toBe(false);
    expect(runtime().read.readGateway.getReadPlan('linuxdo', 'account-data').state).toBe('ready');
  });

  it.each([
    ['login', 'check'],
    ['login', 'close'],
    ['credit', 'close'],
    ['packet', 'check']
  ] as const)('keeps the cookie barrier until the replacement %s completes by %s', async (companion, finish) => {
    jest.useFakeTimers();
    const { view, runtime, fetcher } = await renderSignedInCredit();
    const handoff = Promise.withResolvers<void>();
    const login = companion === 'login';
    const resumed = jest.fn();
    const resume = async () => {
      resumed(canReadNotifications(runtime(), 'linuxdo', 'alice'), fetcher.mock.calls.length);
      return 'completed' as const;
    };
    try {
      const { pending: silent } = await actStart(() =>
        companion === 'packet'
          ? runtime().hosts.beginLinuxDoPacketAuthorization()!.ready
          : runtime().center.linuxDoCredit.connectSilently()
      );
      cookieBarrier.mockClear();
      if (login) await openLogin(runtime(), 'linuxdo');
      else
        await actAndWait(() =>
          runtime().hosts.showLinuxDoVerification('读取需要验证', currentReadRecovery(['ldc-replacement'], resume))
        );
      expect(cookieBarrier.mock.calls.map(([blocked]) => blocked)).toEqual([true]);
      expect(fetcher).not.toHaveBeenCalled();
      await act(async () => {
        await jest.advanceTimersByTimeAsync(100);
        await silent;
      });
      if (login) {
        await enterUnifiedSiteLoginWebView(view);
        expect(loginPage(view).props.source.uri).toBe('https://linux.do/login');
        expect(cookieBarrier.mock.calls.every(([blocked]) => blocked)).toBe(true);
        expect(canReadNotifications(runtime(), 'linuxdo', 'alice')).toBe(false);
      } else expect(loginPage(view).props.source.uri).toBe('https://cdk.linux.do/');
      if (finish === 'close') cookieBarrier.mockImplementationOnce(() => handoff.promise);
      await pressTexts(view, login ? '检测登录' : '检测并继续');
      if (finish === 'close')
        await act(async () => {
          runtime().hosts.closePanels();
          handoff.resolve();
        });
      else if (login) {
        await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
        await pressLabels(view, '关闭');
      }
      if (!login || finish === 'close') await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(canReadNotifications(runtime(), 'linuxdo', 'alice')).toBe(true));
      if (login) expect(view.queryByTestId('login-webview')).toBeNull();
      else if (finish === 'check') await waitFor(() => expect(resumed.mock.calls).toEqual([[true, 1]]));
      else expect(resumed).not.toHaveBeenCalled();
      expect(cookieBarrier.mock.calls.at(-1)?.[0]).toBe(false);
    } finally {
      handoff.resolve();
    }
  });

  it('bounds a silent page with an independent 30-second deadline and does not retry it automatically', async () => {
    jest.useFakeTimers();
    const { view, runtime } = await renderCreditHosts();
    const { pending } = await actStart(() => runtime().center.linuxDoCredit.connectSilently());
    await advanceAccountTime(29_999);
    expect(view.getByTestId('login-webview', hiddenPages)).toBeTruthy();
    await advanceAccountTime(2);
    await act(async () => {
      await pending;
      await runtime().center.linuxDoCredit.connectSilently();
    });
    expect(view.queryByTestId('login-webview', hiddenPages)).toBeNull();
    expect(runtime().center.linuxDoCredit.busy).toBe(false);
    expect(mockWebViewLoads).toHaveLength(1);
    expect(runtime().read.readGateway.getReadPlan('linuxdo', 'account-data').state).toBe('ready');
  });

  it.each(['failed', 'replaced'] as const)(
    'does not resume reading when its deferred Credit reconciliation is %s',
    async (outcome) => {
      jest.useFakeTimers();
      const fetcher = jest.fn(async () => {
        if (outcome === 'failed') throw new Error('offline');
        return linuxDoCurrentUserResponse(7, 'alice');
      });
      const { view, runtime } = await renderCreditHosts(fetcher);
      const resume = jest.fn(async () => 'completed' as const);
      const handoff = Promise.withResolvers<void>();
      try {
        await act(async () => void runtime().center.linuxDoCredit.connectSilently());
        await act(async () => {
          await runtime().hosts.showLinuxDoVerification(
            '读取需要验证',
            currentReadRecovery(['ldc-replacement-failure'], resume)
          );
          await jest.advanceTimersByTimeAsync(100);
        });
        cookieBarrier.mockImplementationOnce(() => handoff.promise);
        await pressTexts(view, '检测并继续');
        expect(fetcher).not.toHaveBeenCalled();
        if (outcome === 'replaced') {
          await act(async () => {
            await runtime().center.handleAccountCenterCommand({ type: 'open-login', site: 'linuxdo' });
            await jest.advanceTimersByTimeAsync(100);
          });
          cookieBarrier.mockClear();
        }
        await act(async () => handoff.resolve());
        expect(resume).not.toHaveBeenCalled();
        expect(canReadNotifications(runtime(), 'linuxdo', 'alice')).toBe(false);
        if (outcome === 'replaced') {
          expect(fetcher).not.toHaveBeenCalled();
          expect(cookieBarrier).not.toHaveBeenCalled();
          await pressLabels(view, '关闭');
          await waitFor(() => expect(canReadNotifications(runtime(), 'linuxdo', 'alice')).toBe(true));
          expect(fetcher).toHaveBeenCalledTimes(1);
          expect(resume).not.toHaveBeenCalled();
        } else {
          await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
          expect(runtime().read.accountSessionViewModels.linuxdo.currentUser?.username).toBe('alice');
        }
      } finally {
        handoff.resolve();
      }
    }
  );

  it('opens the official page without probing or authorizing and refreshes only LDC after close reconciliation', async () => {
    let currentView: Awaited<ReturnType<typeof renderCreditHosts>>['view'];
    const fetcher = mockFetcher(async (url) => {
      expect(currentView.queryByTestId('login-webview')).toBeNull();
      expect(url).toBe('https://linux.do/session/current.json');
      return linuxDoCurrentUserResponse(7, 'alice');
    });
    const { view, runtime } = await renderCreditHosts(fetcher);
    currentView = view;
    const user = runtime().read.accountSessionViewModels.linuxdo.currentUser;
    const balance = ['forum', 'linuxdo', 'account-data', 'ldc-account', { userId: 'alice' }];
    const transactions = ['forum', 'linuxdo', 'account-data', 'ldc-transactions', { userId: 'alice' }];
    const unrelated = ['forum', 'linuxdo', 'account-data', 'overview', { userId: 'alice' }];
    for (const key of [balance, transactions, unrelated]) appQueryClient.setQueryData(key, { fixture: true });

    await openCredit(runtime);
    expect(runtime().hosts.surfaces.linuxdo).toBe(true);
    expect(canReadNotifications(runtime(), 'linuxdo', 'alice')).toBe(false);
    expect(runtime().read.accountSessionViewModels.linuxdo.currentUser).toEqual(user);
    expect(fetcher).not.toHaveBeenCalled();
    const browser = loginPage(view);
    expect(browser.props.source).toEqual({ uri: 'https://credit.linux.do/home' });
    expect(browser.props.userAgent).toBeTruthy();
    expect(browser.props.injectedJavaScript).toBeUndefined();
    expect(browser.props.onMessage).toBeUndefined();
    for (const host of ['credit.linux.do', 'connect.linux.do', 'linux.do', 'challenges.cloudflare.com']) {
      expect(browser.props.onShouldStartLoadWithRequest({ url: `https://${host}/test` })).toBe(true);
    }
    for (const url of [
      'https://credit.linux.do.evil.test/',
      'http://credit.linux.do/',
      'https://user@credit.linux.do/',
      'https://credit.linux.do:8443/',
      'javascript:alert(1)',
      'https://evil.linux.do/'
    ]) {
      expect(browser.props.onShouldStartLoadWithRequest({ url })).toBe(false);
    }
    await fireEvent(browser, 'loadEnd', { nativeEvent: { url: 'https://credit.linux.do/home' } });
    expectNoCalls({ fetcher, mockWebViewInjectJavaScript });
    await pressLabels(view, '完成并刷新');
    await waitForState(() => expect(fetcher).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(canReadNotifications(runtime(), 'linuxdo', 'alice')).toBe(true));
    expect(view.queryByTestId('login-webview', hiddenPages)).toBeNull();
    expect(appQueryClient.getQueryState(balance)?.isInvalidated).toBe(true);
    expect(appQueryClient.getQueryState(transactions)?.isInvalidated).toBe(true);
    expect(appQueryClient.getQueryState(unrelated)?.isInvalidated).toBe(false);
  });

  it.each([false, true])(
    'verifies the forum and refreshes LDC after completion (transactions: %s)',
    async (transactions) => {
      jest.useFakeTimers();
      const forumUrl = 'https://linux.do/session/current.json';
      const creditUrl = 'https://credit.linux.do/api/v1/oauth/user-info';
      const transactionsUrl = 'https://credit.linux.do/api/v1/order/transactions';
      const challengeUrl = 'https://cdk.linux.do/login';
      const forumPageUrl = 'https://linux.do/latest';
      let challenged = false;
      let balance = '1.00';
      const requests: string[] = [];
      const fetcher: Fetcher = async (url) => {
        if (url === 'https://linux.do/cdn-cgi/trace') return new Response('', { status: 503 });
        requests.push(String(url));
        if (url === forumUrl) {
          return challenged ? challengeResponse(429) : linuxDoCurrentUserResponse(7, 'alice');
        }
        if (url === creditUrl) {
          return Response.json({
            error_msg: '',
            data: { id: '7', username: 'alice', available_balance: balance, pending_balance: '0.10' }
          });
        }
        if (url === transactionsUrl) {
          return Response.json({ error_msg: '', data: { orders: [], page: 1, page_size: 20, total: 0 } });
        }
        throw new Error('Unexpected request');
      };
      const { view, runtime, credit, notify } = await renderCreditHosts(fetcher, true, { transactions });
      await waitFor(() => expect(credit().account?.availableBalance).toBe('1.00'));
      if (transactions) await waitFor(() => expect(credit().loaded).toBe(true));
      await openCredit(runtime);
      const epoch = runtime().read.forumSessionEpochs.linuxdo;
      challenged = true;
      balance = '12.34';
      requests.length = 0;

      await pressLabels(view, '完成并刷新');
      await waitFor(() => expect(runtime().hosts.linuxDoVerificationVisible).toBe(true));
      await waitFor(() => expect(loginPage(view).props.source.uri).toBe('https://cdk.linux.do/'));
      expect(requests).toEqual([forumUrl]);
      expect(runtime().read.readGateway.getReadPlan('linuxdo', 'account-data').state).toBe('blocked');
      expect(credit().account).toBeUndefined();
      expect(notify).not.toHaveBeenCalledWith(expect.stringContaining('可稍后重试账号核对'));

      const verification = loginPage(view);
      await loadWebPage(verification, challengeUrl);
      await reportChallengeCleared(verification, challengeUrl);
      const forum = loginPage(view);
      expect(forum.props.source.uri).toBe(forumPageUrl);
      await loadWebPage(forum, forumPageUrl);
      challenged = false;
      await fireEvent(forum, 'message', signedInPage(true, forumPageUrl + ':2', 'fixture-agent'));
      await advanceAccountTime(5_000);
      await waitFor(() => expect(credit().account?.availableBalance).toBe('12.34'));
      if (transactions) await waitFor(() => expect(credit()).toMatchObject({ loaded: true, busy: false, error: null }));
      expect(runtime().hosts.linuxDoVerificationVisible).toBe(false);
      expect(runtime().read.forumSessionEpochs.linuxdo).toBe(epoch);
      expect(requests).toEqual([forumUrl, forumUrl, forumUrl, creditUrl, ...(transactions ? [transactionsUrl] : [])]);
      expect(events.filter((event) => event.verificationAction === 'auto-check')).toHaveLength(1);
    }
  );

  it.each(['close', 'silent', 'rate-limit', 'navigation', 'roundtrip', 'background', 'origin lost'] as const)(
    'does not open forum verification after LDC %s',
    async (scenario) => {
      const response = Promise.withResolvers<Response>();
      const fetcher = jest.fn(() => response.promise);
      const route = accountRoute('credit');
      const { view, runtime, rerender, notify } = await renderCreditHosts(fetcher, false, {
        recoveryNavigation: route.recoveryNavigation
      });
      let originFocused = true;
      if (scenario === 'silent') {
        await act(async () => void runtime().center.linuxDoCredit.connectSilently());
        const browser = await view.findByTestId('login-webview', { includeHiddenElements: true });
        await fireEvent(browser, 'message', authMessage('complete'));
      } else {
        await actAndWait(() => runtime().center.linuxDoCredit.open(() => originFocused));
        await fireEvent.press(view.getByLabelText(scenario === 'close' ? '关闭' : '完成并刷新'));
      }
      await waitForState(() => expect(fetcher).toHaveBeenCalledTimes(1));
      if (scenario === 'navigation' || scenario === 'roundtrip') route.visit('more');
      if (scenario === 'roundtrip') route.visit('credit');
      if (scenario === 'background') await rerender({ appActive: false });
      if (scenario === 'origin lost') originFocused = false;
      await act(async () =>
        response.resolve(
          scenario === 'rate-limit'
            ? Response.json({ error: 'rate limited' }, { status: 429 })
            : new Response('', { status: 429, headers: { 'cf-mitigated': 'challenge' } })
        )
      );
      await waitFor(() => expect(notify).toHaveBeenCalledWith(expect.stringContaining('可稍后重试账号核对')));
      await waitFor(() =>
        expect(runtime().read.accountSessionViewModels.linuxdo).toMatchObject({
          isVerifying: false,
          lastError: expect.any(String)
        })
      );
      expect(runtime().hosts.linuxDoVerificationVisible).toBe(false);
      expect(view.queryByTestId('login-webview', hiddenPages)).toBeNull();
      expect(fetcher).toHaveBeenCalledTimes(1);
    }
  );

  it('waits for a pending cookie preparation after cancel and never mounts its late document', async () => {
    const { view, runtime, fetcher } = await renderSignedInCredit();
    const preparation = Promise.withResolvers<void>();
    cookieBarrier.mockImplementationOnce(() => preparation.promise);
    const { pending: opening } = await actStart(() => runtime().center.linuxDoCredit.open());
    expect(view.queryByTestId('login-webview')).toBeNull();
    await pressLabels(view, '关闭');
    expect(view.queryByLabelText('完成并刷新')).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
    await actResolveAndWait(preparation, () => opening);
    await waitForState(() => expect(fetcher).toHaveBeenCalledTimes(1));
    expect(view.queryByTestId('login-webview')).toBeNull();
    expect(mockWebViewLoads).not.toContain('https://credit.linux.do/home');
  });

  it('does not dispatch a retired cookie preparation after a replacement runtime starts', async () => {
    const { marker, mark } = pendingHandoff();
    const fetcher = jest.fn(async () => linuxDoCurrentUserResponse(7, 'alice'));
    const first = await renderCreditHosts(fetcher);
    const { pending: opening } = await actStart(() => first.runtime().center.linuxDoCredit.open());
    expect(first.view.queryByTestId('login-webview')).toBeNull();
    await first.view.unmount();
    const second = await renderCreditHosts(fetcher);
    const barrierCount = cookieBarrier.mock.calls.length;
    try {
      await actResolveAndWait(marker, () => opening);

      expect(
        cookieBarrier.mock.calls.slice(barrierCount).map(([blocked, reason]) => [blocked, reason])
      ).not.toContainEqual([true, 'surface-open']);
      expect(second.view.queryByTestId('login-webview')).toBeNull();
      expect(fetcher).not.toHaveBeenCalled();
      expect(cookieBarrier.mock.calls.at(-1)?.slice(0, 2)).toEqual([false, 'startup']);
    } finally {
      marker.resolve();
      mark.mockRestore();
      await second.view.unmount();
    }
  });

  it.each(['close', 'back', 'leave', 'disable', 'switch', 'identity'] as const)(
    'removes the LDC website on %s and does not accept stale page events',
    async (exit) => {
      const { view, runtime, rerender, fetcher } = await renderSignedInCredit();
      await openCredit(runtime);
      const oldPage = loginPage(view);
      if (exit === 'close') await pressLabels(view, '关闭');
      if (exit === 'back')
        await act(async () => {
          runtime().hosts.closeTopmostSurface();
        });
      if (exit === 'leave') await rerender({ screen: 'feed' });
      if (exit === 'disable') await rerender({ enabled: false });
      if (exit === 'switch') await openLogin(runtime(), 'linuxdo');
      if (exit === 'identity')
        await act(async () => {
          await switchLinuxDoAccount(runtime(), 'bob');
        });
      const creditOpen = () =>
        view
          .queryAllByTestId('login-webview', hiddenPages)
          .some((page) => page.props.source.uri === 'https://credit.linux.do/home');
      await waitFor(() => expect(creditOpen()).toBe(false));
      await act(async () => {
        oldPage.props.onMainFrameLoadStart({ nativeEvent: { url: 'https://credit.linux.do/home', loading: true } });
        oldPage.props.onLoadStart({ nativeEvent: { url: 'https://credit.linux.do/home', loading: true } });
        oldPage.props.onLoadEnd({ nativeEvent: { url: 'https://credit.linux.do/home' } });
      });
      expect(creditOpen()).toBe(false);
      if (exit === 'disable') expect(fetcher).not.toHaveBeenCalled();
      else if (exit !== 'switch') await waitForState(() => expect(fetcher).toHaveBeenCalledTimes(1));
    }
  );

  it('preserves the forum identity and cached LDC data when close reconciliation fails', async () => {
    const fetcher = jest.fn(async () => {
      throw new Error('offline');
    });
    const { view, runtime } = await renderCreditHosts(fetcher);
    const balance = ['forum', 'linuxdo', 'account-data', 'ldc-account', { userId: 'alice' }];
    appQueryClient.setQueryData(balance, { availableBalance: '12.34' });
    await openCredit(runtime);
    await pressLabels(view, '完成并刷新');
    await waitForState(() => expect(fetcher).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(runtime().read.accountSessionViewModels.linuxdo.lastError).toBeTruthy());
    expect(runtime().read.statusBusy).toBe(false);
    expect(runtime().read.accountSessionViewModels.linuxdo.currentUser?.username).toBe('alice');
    expect(appQueryClient.getQueryState(balance)?.isInvalidated).toBe(false);
    expect(appQueryClient.getQueryData(balance)).toEqual({ availableBalance: '12.34' });
    expect(view.queryByTestId('login-webview')).toBeNull();
  });

  it('discards delayed LDC completion during approval but still accepts a close from this opening', async () => {
    const { view, runtime, fetcher } = await renderSignedInCredit();
    cookieBarrier.mockRejectedValueOnce(new Error('controlled Credit preparation failure'));
    await openCredit(runtime);
    await view.findByText('LDC 页面准备失败，请刷新重试。');
    const previous = capturePress(view.getByLabelText('完成并刷新'));
    const close = capturePress(view.getByLabelText('关闭'));
    await pressLabels(view, '刷新页面');
    const complete = capturePress(view.getByLabelText('完成并刷新'));
    await fireEvent(loginPage(view), 'mainFrameLoadStart', {
      nativeEvent: { url: 'https://connect.linux.do/oauth2/approve/example' }
    });
    expect(view.getByLabelText('完成并刷新')).toBeDisabled();
    for (const tap of [previous, complete]) {
      await act(async () => tap());
      expect(view.getByText('连接 LDC')).toBeTruthy();
      expect(fetcher).not.toHaveBeenCalled();
    }
    await act(async () => close());
    expect(view.queryByText('连接 LDC')).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('respects the proxy barrier and keeps website failures local to the LDC page', async () => {
    const { view, runtime, rerender, fetcher } = await renderSignedInCredit();
    const barrier = cookieBarrier;
    const defaultBarrier = barrier.getMockImplementation();
    try {
      await rerender({ blockedMessage: '代理尚未就绪' });
      barrier.mockRejectedValueOnce(new Error('controlled Credit preparation failure'));
      await openCredit(runtime);
      expect(view.getByText('代理尚未就绪')).toBeTruthy();
      expect(view.queryByTestId('login-webview')).toBeNull();
      await rerender({});
      expect(view.getByText('LDC 页面准备失败，请刷新重试。')).toBeTruthy();
      expect(view.queryByTestId('login-webview')).toBeNull();
      expect(view.getByLabelText('刷新页面').props.accessibilityState.disabled).toBe(false);
      const dismiss = capturePress(view.getByLabelText('关闭'));
      await pressLabels(view, '刷新页面');
      const browser = loginPage(view);
      await fireEvent(browser, 'error', { nativeEvent: { description: '网络不可用' } });
      expect(view.getByText('LDC 页面加载失败：网络不可用')).toBeTruthy();
      expect(fetcher).not.toHaveBeenCalled();
      expect(runtime().read.accountSessionViewModels.linuxdo.currentUser?.username).toBe('alice');
      await act(async () => dismiss());
      expect(view.queryByText('连接 LDC')).toBeNull();
    } finally {
      barrier.mockReset();
      if (defaultBarrier) barrier.mockImplementation(defaultBarrier);
    }
  });

  it('stops a timed-out website and remounts only after an explicit refresh', async () => {
    jest.useFakeTimers();
    const { view, runtime, fetcher } = await renderSignedInCredit();
    await openCredit(runtime);
    expect(loginPage(view)).toBeTruthy();
    await advanceAccountTime(12_001);
    expect(view.getByText('LDC 页面打开超时：请检查网络后重新打开。')).toBeTruthy();
    expect(view.queryByTestId('login-webview')).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
    await pressLabels(view, '刷新页面');
    expect(loginPage(view).props.source.uri).toBe('https://credit.linux.do/home');
    expect(mockWebViewLoads.filter((url) => url === 'https://credit.linux.do/home')).toHaveLength(2);
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe('local login identity restoration', () => {
  const native = jest.mocked(readManagedCookieHeader);
  const readCookie = native.getMockImplementation()!;
  beforeEach(() => {
    native.mockClear();
  });
  afterEach(() => {
    native.mockImplementation(readCookie);
  });

  function mockLegacyUserAgent(storageKey: 'linuxdo-clearance' | 'nodeseek-access', userAgent: string) {
    defaultStorageRead.mockImplementation((key: string) =>
      Promise.resolve(key === storageKey ? JSON.stringify({ userAgent }) : null)
    );
  }

  function failStorageRead(storageKey: string, unavailable: () => boolean, reason: string) {
    const read = AsyncStorage.getItem.bind(AsyncStorage);
    const reader = jest
      .spyOn(AsyncStorage, 'getItem')
      .mockImplementation((key) =>
        key === storageKey && unavailable() ? Promise.reject(new Error(reason)) : read(key)
      );
    return { read, reader };
  }
  function failUserAgentRead(unavailable: (key: string) => boolean, message = 'unavailable') {
    defaultStorageRead.mockImplementation((key: string) =>
      unavailable(key) ? Promise.reject(new Error(message)) : Promise.resolve(null)
    );
  }

  async function startIdentityRuntime(
    ready = true,
    visibleContentSources: readonly Source[] = ['nodeseek', 'linuxdo']
  ) {
    const notify = jest.fn();
    const fetcher = mockFetcher(async () => new Response('{}'));
    const hook = await renderHook(
      ({
        settingsReady = ready,
        sources = visibleContentSources,
        hasCommittedSourceSettings = settingsReady
      }: {
        settingsReady?: boolean;
        sources?: readonly Source[];
        hasCommittedSourceSettings?: boolean;
      }) =>
        useAccountRuntime({
          ...accountDefaults,
          hasCommittedSourceSettings,
          visibleContentSources: sources,
          fetcher,
          notify,
          readerDataLoaded: settingsReady,
          isMoreSectionActive: () => false
        }),
      { initialProps: { settingsReady: ready }, wrapper: QueryTestWrapper }
    );
    return { ...hook, notify, fetcher };
  }

  function checkSite(runtime: AccountRuntime, site: SessionSite) {
    return act(async () => runtime.center.handleAccountCenterCommand({ type: 'check-site', site }));
  }

  type IdentityHook = Pick<Awaited<ReturnType<typeof startIdentityRuntime>>, 'result'>;
  function expectLinuxDoRestored(
    hook: IdentityHook,
    plan: ReturnType<AccountRuntime['read']['readGateway']['getReadPlan']>
  ) {
    expect(hook.result.current.read.sessionsReady).toBe(true);
    expect(hook.result.current.read.readGateway.getReadPlan('linuxdo', 'level')).toEqual(plan);
  }
  async function waitForAuthenticatedNodeSeek(hook: IdentityHook) {
    await waitForState(() =>
      expect(hook.result.current.read.accountSessionViewModels.nodeseek.restoredAccountPending).toBe(true)
    );
    await confirmFixtureAccounts(() => hook.result.current, 'nodeseek');
    return waitForState(() =>
      expect(hook.result.current.read.readGateway.getReadPlan('nodeseek', 'account-data')).toMatchObject({
        state: 'ready',
        lane: 'authenticated'
      })
    );
  }

  async function retryIdentityRecovery(runtime: AccountRuntime) {
    const recovery = await render(runtime.hosts.startupRecovery!, { wrapper: QueryTestWrapper });
    expect(recovery.getByText('本地登录身份读取失败，请重试')).toBeTruthy();
    await fireEvent.press(recovery.getByText('重试启动'));
    await recovery.unmount();
  }

  it('starts both local identity reads before trusted settings and skips legacy Native reads', async () => {
    const node = Promise.withResolvers<string | null>();
    const linux = Promise.withResolvers<string | null>();
    defaultStorageRead.mockImplementation((key: string) =>
      key === 'nodeseek-user-agent'
        ? node.promise
        : key === 'linuxdo-user-agent'
          ? linux.promise
          : Promise.resolve(null)
    );
    const { result, unmount } = await startIdentityRuntime(false);
    expect(defaultStorageRead).toHaveBeenCalledWith('nodeseek-user-agent');
    expect(defaultStorageRead).toHaveBeenCalledWith('linuxdo-user-agent');
    expectNoCalls({ readManagedCookieHeader, deleteItemAsync: SecureStore.deleteItemAsync });
    expect(result.current.read.sessionsReady).toBe(false);
    await unmount();
    await act(async () => {
      node.resolve(null);
      linux.resolve(null);
    });
  });

  it('blocks login, verification and checks until the initial snapshot has been applied', async () => {
    const delayed = Promise.withResolvers<Awaited<ReturnType<typeof accountSessionStore.loadAccountSessionSnapshot>>>();
    const read = accountSessionStore.loadAccountSessionSnapshot;
    const loader = jest
      .spyOn(accountSessionStore, 'loadAccountSessionSnapshot')
      .mockImplementation((site) => (site === 'nodeseek' ? delayed.promise : read(site)));
    const { result, fetcher } = await startIdentityRuntime(true, ['nodeseek']);
    try {
      await openLogin(result.current, 'nodeseek');
      expect(result.current.hosts.surfaces.nodeseek).toBe(false);
      await act(async () =>
        expect(
          await result.current.hosts.requestReadVerification('nodeseek', undefined, currentReadRecovery(['initial']))
        ).toBe(false)
      );
      await checkSite(result.current, 'nodeseek');
      expect(fetcher).not.toHaveBeenCalled();
      await act(async () => delayed.resolve(testAccountSnapshot('nodeseek', 'none')));
      await waitForState(() => expect(result.current.read.sessionsReady).toBe(true));
      await openLogin(result.current, 'nodeseek');
      expect(result.current.hosts.surfaces.nodeseek).toBe(true);
    } finally {
      delayed.resolve(null);
      loader.mockRestore();
    }
  });

  it.each(['identity', 'migration'] as const)(
    'admits one restored site while the other site is waiting for its %s',
    async (stage) => {
      await saveAccountSessionSnapshot(checkedAccountSnapshot('nodeseek', testForumUser('nodeseek', '17', 'bob')));
      const held = Promise.withResolvers<void>();
      if (stage === 'identity') {
        defaultStorageRead.mockImplementation(async (key: string) => {
          if (key === 'linuxdo-user-agent') await held.promise;
          return null;
        });
      } else {
        await AsyncStorage.removeItem('account-session.migration.v1');
        native.mockImplementation(async (url) => {
          if (new URL(url).hostname === 'linux.do') await held.promise;
          return { status: 'ok', header: '' };
        });
      }
      const { result, fetcher } = await startIdentityRuntime();
      try {
        await waitForState(() =>
          expect(result.current.read.accountSessionViewModels.nodeseek.restoredAccountPending).toBe(true)
        );
        expect(result.current.read.sessionsReady).toBe(false);
        expect(result.current.read.accountSessionViewModels.nodeseek.currentUser?.id).toBe('17');
        expect(fetcher).not.toHaveBeenCalled();
        await openLogin(result.current, 'linuxdo');
        expect(result.current.hosts.surfaces.linuxdo).toBe(false);
        await checkSite(result.current, 'linuxdo');
        expect(fetcher).not.toHaveBeenCalled();
        fetcher.mockImplementation(async () => accountIdentityFixture('nodeseek').response());
        await checkSite(result.current, 'nodeseek');
        expect(fetcher).toHaveBeenCalledTimes(1);
        expect(result.current.read.accountSessionViewModels.nodeseek.currentUser?.id).toBe('42');
        await openLogin(result.current, 'nodeseek');
        expect(result.current.hosts.surfaces.nodeseek).toBe(true);
        await act(async () => held.resolve());
        await waitForState(() => expect(result.current.read.sessionsReady).toBe(true));
        expect(result.current.read.accountSessionViewModels.nodeseek.currentUser?.id).toBe('42');
        expect(fetcher).toHaveBeenCalledTimes(1);
      } finally {
        held.resolve();
      }
    }
  );

  it('only dispatches the current pair of identity reads during StrictMode effect restart', async () => {
    const current = Promise.withResolvers<string | null>();
    let localReads = 0;
    defaultStorageRead.mockImplementation((key: string) => {
      if (!key.endsWith('-user-agent')) return Promise.resolve(null);
      localReads += 1;
      return current.promise;
    });
    const fetcher = async () => new Response('{}');
    const notify = jest.fn();
    let runtime!: AccountRuntime;
    function Harness() {
      runtime = useAccountRuntime({
        ...accountDefaults,
        visibleContentSources: ['linuxdo'],
        fetcher,
        notify,
        isMoreSectionActive: () => false
      });
      return null;
    }
    const renderer = createRoot({ isStrictMode: true });
    try {
      await act(() =>
        renderer.render(
          <QueryTestWrapper>
            <Harness />
          </QueryTestWrapper>
        )
      );
      expect(localReads).toBe(2);
      expect(runtime.read.sessionsReady).toBe(false);
      await act(async () => current.resolve('Current saved UA'));
      await waitFor(() => expect(runtime.read.sessionsReady).toBe(true));
      expect(localReads).toBe(2);
      expect(runtime.read.getLinuxDoUserAgent()).toBe('Current saved UA');
      expect(runtime.read.getNodeSeekUserAgent()).toBe('Current saved UA');
    } finally {
      await act(() => renderer.unmount());
    }
  });

  it('retries a failed migration marker and a failed site identity with one refresh', async () => {
    let failing = true;
    failStorageRead('account-session.migration.v1', () => failing, 'unavailable');
    failUserAgentRead((key) => failing && key === 'nodeseek-user-agent');
    const hook = await startIdentityRuntime();
    await waitFor(() => expect(hook.result.current.hosts.startupRecovery).not.toBeNull());
    await waitFor(() => expect(hook.result.current.read.accountSessionViewModels.nodeseek.restoreFailed).toBe(true));
    failing = false;
    await act(async () => hook.result.current.center.handleAccountCenterCommand({ type: 'refresh' }));
    await waitForState(() => expect(hook.result.current.read.sessionsReady).toBe(true));
    expect(hook.result.current.read.accountSessionViewModels.nodeseek.restoreFailed).toBeUndefined();
    expect(hook.fetcher).not.toHaveBeenCalled();
  });

  it.each(['agent', 'snapshot', 'both'])(
    'defers only the unavailable site on first migration (%s)',
    async (failure) => {
      await AsyncStorage.removeItem('account-session.migration.v1');
      let unavailable = true;
      failStorageRead('account-session.v1.nodeseek', () => unavailable && failure !== 'agent', 'storage');
      failUserAgentRead((key) => unavailable && failure !== 'snapshot' && key === 'nodeseek-user-agent', 'storage');
      native.mockResolvedValue({ status: 'ok', header: '' });
      const hook = await startIdentityRuntime();
      await waitForState(() => expect(hook.result.current.read.sessionsReady).toBe(true));
      expect(await accountSessionStore.loadPendingAccountMigrations()).toContain('nodeseek');
      expect(native.mock.calls.map(([url]) => new URL(url).hostname)).toEqual(['linux.do']);
      unavailable = false;
      await checkSite(hook.result.current, 'nodeseek');
      await waitFor(async () => expect(await accountSessionStore.loadPendingAccountMigrations()).toEqual(['yaohuo']));
      expect(native.mock.calls.map(([url]) => new URL(url).hostname)).toEqual(['linux.do', 'www.nodeseek.com']);
      expect(hook.fetcher).not.toHaveBeenCalled();
    }
  );
  it.each(['handoffPending', 'logoutPending'])('reconciles %s recovered on a snapshot retry', async (flag) => {
    const key = 'account-session.v1.linuxdo';
    await AsyncStorage.setItem(
      key,
      JSON.stringify({ version: 1, state: 'authenticated', identity: linuxDoSnapshot().currentUser, [flag]: true })
    );
    let unavailable = true;
    failStorageRead(key, () => unavailable, 'storage');
    const hook = await startIdentityRuntime();
    await waitForState(() => expect(hook.result.current.read.sessionsReady).toBe(true));
    expect(hook.fetcher).not.toHaveBeenCalled();
    unavailable = false;
    hook.fetcher.mockImplementation(async () => linuxDoCurrentUserResponse(7, 'alice'));
    await checkSite(hook.result.current, 'linuxdo');
    await waitFor(() => expect(hook.fetcher).toHaveBeenCalledTimes(1));
    await waitForState(() =>
      expect(hook.result.current.read.accountSessionViewModels.linuxdo.hasConfirmedAccount).toBe(true)
    );
  });

  it('blocks failed local identity restoration and retries without a remote refresh', async () => {
    let failing = true;
    failUserAgentRead((key) => failing && key === 'linuxdo-user-agent', 'private storage failure');
    const { result, notify, fetcher } = await startIdentityRuntime(true, ['linuxdo']);
    await waitFor(() => expect(result.current.hosts.startupRecovery).not.toBeNull());
    expect(result.current.read.sessionsReady).toBe(false);
    expect(result.current.read.getLinuxDoUserAgent()).toBe('');
    expect(notify).toHaveBeenCalledWith('本地登录身份读取失败，请重试');
    failing = false;
    await retryIdentityRecovery(result.current);
    await waitFor(() => expect(result.current.read.sessionsReady).toBe(true));
    expect(result.current.hosts.startupRecovery).toBeNull();
    expectNoCalls({ fetcher, readManagedCookieHeader });
  });

  it('retries a failed local Yaohuo restore from a cold link and distinguishes an absent login', async () => {
    let failed = true;
    failStorageRead('account-session.v1.yaohuo', () => failed, 'offline');
    const hook = await startIdentityRuntime(true, ['yaohuo']);
    const read = () => hook.result.current.read;
    const plan = () => read().readGateway.getReadPlan('yaohuo', 'topic');
    await waitForState(() => expect(read().accountSessionViewModels.yaohuo.restoreFailed).toBe(true));
    expect(plan()).toMatchObject({ state: 'blocked', reason: 'identity-unavailable' });
    failed = false;
    await act(async () => {
      await read().reconcileAccountStatus('yaohuo');
    });
    await waitForState(() => expect(plan()).toMatchObject({ state: 'blocked', reason: 'login-required' }));
    expect(hook.fetcher).not.toHaveBeenCalled();
  });

  it('isolates a stalled account read and accepts a retry before the obsolete read settles', async () => {
    jest.useFakeTimers();
    const key = 'account-session.v1.nodeseek';
    const old = Promise.withResolvers<string | null>();
    const read = AsyncStorage.getItem.bind(AsyncStorage);
    let stalled = true;
    jest
      .spyOn(AsyncStorage, 'getItem')
      .mockImplementation((name) => (name === key && stalled ? old.promise : read(name)));
    const hook = await startIdentityRuntime(true, ['linuxdo']);
    try {
      await waitFor(() => expect(hook.result.current.read.sessionsReady).toBe(true));
      await hook.rerender({ settingsReady: true, sources: ['linuxdo', 'nodeseek'] });
      await act(async () => jest.advanceTimersByTimeAsync(5_001));
      await waitFor(() => expect(hook.result.current.read.accountSessionViewModels.nodeseek.restoreFailed).toBe(true));
      stalled = false;
      await checkSite(hook.result.current, 'nodeseek');
      await waitFor(() =>
        expect(hook.result.current.read.accountSessionViewModels.nodeseek.restoreFailed).toBeUndefined()
      );
      await act(async () =>
        old.resolve(
          JSON.stringify({
            version: 1,
            state: 'authenticated',
            identity: testForumUser('nodeseek', '7', 'stale')
          })
        )
      );
      expect(hook.result.current.read.accountSessionViewModels.nodeseek.currentUser).toBeUndefined();
      expect(hook.fetcher).not.toHaveBeenCalled();
    } finally {
      old.resolve(null);
      await hook.unmount();
      jest.useRealTimers();
    }
  });

  it('keeps disabled agent reads off the startup path and retries only when that site is enabled', async () => {
    jest.useFakeTimers();
    const old = Promise.withResolvers<string | null>();
    let first = true;
    defaultStorageRead.mockImplementation((key: string) => {
      if (key !== 'nodeseek-user-agent') return Promise.resolve(null);
      if (!first) return Promise.resolve('Current user agent');
      first = false;
      return old.promise;
    });
    const hook = await startIdentityRuntime(true, []);
    try {
      await waitFor(() => expect(hook.result.current.read.sessionsReady).toBe(true));
      await act(async () => jest.advanceTimersByTime(5_000));
      expect(hook.result.current.hosts.startupRecovery).toBeNull();
      await hook.rerender({ settingsReady: true, sources: ['nodeseek'] });
      expect(hook.result.current.read.accountSessionViewModels.nodeseek.restoreFailed).toBe(true);
      await checkSite(hook.result.current, 'nodeseek');
      await waitFor(() => expect(hook.result.current.read.getNodeSeekUserAgent()).toBe('Current user agent'));
      await act(async () => old.resolve('Stale user agent'));
      expect(hook.result.current.read.getNodeSeekUserAgent()).toBe('Current user agent');
      expect(hook.fetcher).not.toHaveBeenCalled();
    } finally {
      old.resolve(null);
    }
  });

  it('preserves a Native submitted identity when local storage resolves late', async () => {
    const old = Promise.withResolvers<string | null>();
    defaultStorageRead.mockImplementation((key: string) =>
      key === 'linuxdo-user-agent' ? old.promise : Promise.resolve(null)
    );
    const write = jest.spyOn(SecureStore, 'setItemAsync').mockResolvedValue(undefined);
    const { result } = await renderIdentity();
    await act(async () => result.current.commitUserAgent('linuxdo', 'New Native UA'));
    expect(result.current.getUserAgent('linuxdo')).toBe('New Native UA');
    await act(async () => old.resolve('Old saved UA'));
    expect(result.current.getUserAgent('linuxdo')).toBe('New Native UA');
    expect(write).toHaveBeenCalledWith('linuxdo-user-agent', 'New Native UA');
  });

  it('preserves saved identity while migrating only enabled legacy snapshots after trusted settings', async () => {
    defaultStorageRead.mockImplementation((key: string) =>
      Promise.resolve(
        key === 'linuxdo-user-agent'
          ? 'Saved Linux UA'
          : key === 'linuxdo-clearance'
            ? JSON.stringify({ userAgent: 'Legacy Linux UA' })
            : null
      )
    );
    const write = jest.spyOn(SecureStore, 'setItemAsync').mockResolvedValue(undefined);
    const { result, rerender } = await startIdentityRuntime(false, ['linuxdo']);
    expectNoCalls({ readManagedCookieHeader, deleteItemAsync: SecureStore.deleteItemAsync });
    await rerender({ settingsReady: true });
    await waitFor(() => expect(result.current.read.sessionsReady).toBe(true));
    expect(result.current.read.getLinuxDoUserAgent()).toBe('Saved Linux UA');
    expect(write).not.toHaveBeenCalled();
    expect(readManagedCookieHeader).toHaveBeenCalledTimes(1);
    expect(readManagedCookieHeader).toHaveBeenCalledWith('https://linux.do/session/current.json');
    expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith('linuxdo-clearance');
    expect(defaultStorageRead).not.toHaveBeenCalledWith('nodeseek-access');
  });

  it('retains an unconfirmed legacy identity and retries exact Native confirmation', async () => {
    mockLegacyUserAgent('linuxdo-clearance', 'Legacy Linux UA');
    const write = jest.spyOn(SecureStore, 'setItemAsync').mockResolvedValue(undefined);
    native.mockResolvedValue({ status: 'unsupported' });
    const { result } = await startIdentityRuntime(true, ['linuxdo']);
    await waitFor(() => expect(result.current.hosts.startupRecovery).not.toBeNull());
    expect(result.current.read.sessionsReady).toBe(false);
    expect(result.current.read.getLinuxDoUserAgent()).toBe('');
    expectNoCalls({ write, deleteItemAsync: SecureStore.deleteItemAsync });
    native.mockResolvedValue({ status: 'ok', header: '' });
    await retryIdentityRecovery(result.current);
    await waitFor(() => expect(result.current.read.sessionsReady).toBe(true));
    expect(result.current.read.getLinuxDoUserAgent()).toBe('Legacy Linux UA');
    expect(write).toHaveBeenCalledWith('linuxdo-user-agent', 'Legacy Linux UA');
    expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith('linuxdo-clearance');
  });

  it.each([true, false])(
    'isolates a failed NodeSeek snapshot at startup (enabled %s) and retries it locally',
    async (enabled) => {
      let fail = true;
      failStorageRead('account-session.v1.nodeseek', () => fail, 'read failed');
      const hook = await startIdentityRuntime(
        true,
        enabled ? ['linuxdo', 'nodeseek', 'yaohuo'] : ['linuxdo', 'yaohuo']
      );
      await waitForState(() => expect(hook.result.current.read.sessionsReady).toBe(true));
      expect(hook.result.current.hosts.startupRecovery).toBeNull();
      if (enabled) {
        expect(hook.result.current.read.accountSessionViewModels.nodeseek.summaryLabel).toContain('读取失败');
        fail = false;
        await checkSite(hook.result.current, 'nodeseek');
        await waitFor(() =>
          expect(hook.result.current.read.accountSessionViewModels.nodeseek.summaryLabel).not.toContain('读取失败')
        );
        expect(hook.fetcher).not.toHaveBeenCalled();
      }
    }
  );

  it('offers startup retry when legacy identity confirmation stalls and ignores its late completion', async () => {
    jest.useFakeTimers();
    mockLegacyUserAgent('linuxdo-clearance', 'Legacy UA');
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof readManagedCookieHeader>>>();
    jest.mocked(readManagedCookieHeader).mockReturnValueOnce(pending.promise);
    const hook = await startIdentityRuntime(true, ['linuxdo']);
    try {
      expect(readManagedCookieHeader).toHaveBeenCalledTimes(1);
      await act(async () => jest.advanceTimersByTime(5_000));
      expect(hook.result.current.read.sessionsReady).toBe(false);
      expect(hook.result.current.hosts.startupRecovery).not.toBeNull();
      expect(SecureStore.deleteItemAsync).not.toHaveBeenCalled();
      await retryIdentityRecovery(hook.result.current);
      await waitFor(() => expect(hook.result.current.read.sessionsReady).toBe(true));
      await act(async () => pending.resolve({ status: 'ok', header: '' }));
      expect(hook.result.current.hosts.startupRecovery).toBeNull();
      expect(readManagedCookieHeader).toHaveBeenCalledTimes(2);
      expect(SecureStore.deleteItemAsync).toHaveBeenCalledTimes(1);
      expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith('linuxdo-clearance');
      expect(hook.fetcher).not.toHaveBeenCalled();
    } finally {
      pending.resolve({ status: 'unsupported' });
    }
  });

  it('does not delete legacy keys after a failed identity write and allows an explicit retry', async () => {
    mockLegacyUserAgent('linuxdo-clearance', 'Legacy Linux UA');
    const write = jest.spyOn(SecureStore, 'setItemAsync').mockRejectedValue(new Error('private storage failure'));
    const { result } = await startIdentityRuntime(true, ['linuxdo']);
    await waitFor(() => expect(result.current.hosts.startupRecovery).not.toBeNull());
    expect(result.current.read.sessionsReady).toBe(false);
    expect(SecureStore.deleteItemAsync).not.toHaveBeenCalled();
    write.mockResolvedValue(undefined);
    await retryIdentityRecovery(result.current);
    await waitFor(() => expect(result.current.read.sessionsReady).toBe(true));
    expect(result.current.read.getLinuxDoUserAgent()).toBe('Legacy Linux UA');
    expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith('linuxdo-clearance');
  });

  it('keeps one pending legacy retry when a retained recovery action is pressed again', async () => {
    mockLegacyUserAgent('linuxdo-clearance', 'Legacy Linux UA');
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof readManagedCookieHeader>>>();
    native.mockResolvedValueOnce({ status: 'unsupported' }).mockImplementation(() => pending.promise);
    const { result } = await startIdentityRuntime(true, ['linuxdo']);
    await waitFor(() => expect(result.current.hosts.startupRecovery).not.toBeNull());
    const retained = await render(result.current.hosts.startupRecovery!, { wrapper: QueryTestWrapper });
    try {
      await fireEvent.press(retained.getByText('重试启动'));
      await waitFor(() => expect(native).toHaveBeenCalledTimes(2));
      expect(result.current.hosts.startupRecovery).not.toBeNull();
      await fireEvent.press(retained.getByText('重试启动'));
      expect(native).toHaveBeenCalledTimes(2);
      await act(async () => pending.resolve({ status: 'ok', header: '' }));
      await waitFor(() => expect(result.current.read.sessionsReady).toBe(true));
      expect(result.current.read.getLinuxDoUserAgent()).toBe('Legacy Linux UA');
    } finally {
      await act(async () => pending.resolve({ status: 'ok', header: '' }));
      await retained.unmount();
    }
  });

  function renderIdentity(ready = true) {
    return renderHook(
      ({ ready }: { ready: boolean }) =>
        useLocalIdentityRestore({ ready, enabledSources: ['linuxdo'], notify: jest.fn() }),
      { initialProps: { ready } }
    );
  }
  it('persists the latest Native identity after a pending legacy write before deleting old keys', async () => {
    mockLegacyUserAgent('linuxdo-clearance', 'Legacy Linux UA');
    const legacyWrite = Promise.withResolvers<void>();
    const nativeWrite = Promise.withResolvers<void>();
    const write = jest
      .spyOn(SecureStore, 'setItemAsync')
      .mockImplementation((_key, value) => (value === 'Legacy Linux UA' ? legacyWrite.promise : nativeWrite.promise));
    const { result } = await renderIdentity();
    await waitFor(() => expect(write).toHaveBeenCalledWith('linuxdo-user-agent', 'Legacy Linux UA'));
    await act(async () => result.current.commitUserAgent('linuxdo', 'New Native UA'));
    expect(result.current.getUserAgent('linuxdo')).toBe('New Native UA');
    await act(async () => legacyWrite.resolve());
    await waitFor(() => expect(write).toHaveBeenCalledWith('linuxdo-user-agent', 'New Native UA'));
    expect(SecureStore.deleteItemAsync).not.toHaveBeenCalled();
    await act(async () => nativeWrite.resolve());
    await waitForState(() => expect(result.current.ready).toBe(true));
    expect(result.current.getUserAgent('linuxdo')).toBe('New Native UA');
    expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith('linuxdo-clearance');
  });

  it('retries persistence of the latest Native identity before completing a failed legacy restoration', async () => {
    mockLegacyUserAgent('linuxdo-clearance', 'Legacy Linux UA');
    const write = jest.spyOn(SecureStore, 'setItemAsync').mockRejectedValue(new Error('storage unavailable'));
    const { result, rerender } = await renderIdentity(false);
    await act(async () => result.current.commitUserAgent('linuxdo', 'New Native UA'));
    await waitFor(() => expect(write).toHaveBeenCalledWith('linuxdo-user-agent', 'New Native UA'));
    await rerender({ ready: true });
    await waitFor(() => expect(result.current.error).toBeTruthy());
    expect(result.current.ready).toBe(false);
    expect(SecureStore.deleteItemAsync).not.toHaveBeenCalled();
    write.mockClear().mockResolvedValue(undefined);
    await act(async () => result.current.retry());
    await waitForState(() => expect(result.current.ready).toBe(true));
    expect(result.current.getUserAgent('linuxdo')).toBe('New Native UA');
    expect(write.mock.calls).toEqual([['linuxdo-user-agent', 'New Native UA']]);
    expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith('linuxdo-clearance');
  });

  it('keeps warm navigation and restored sources ready while a newly enabled identity restores', async () => {
    const legacyRead = Promise.withResolvers<string | null>();
    defaultStorageRead.mockImplementation((key: string) =>
      key === 'nodeseek-access' ? legacyRead.promise : Promise.resolve(null)
    );
    jest.spyOn(SecureStore, 'setItemAsync').mockResolvedValue(undefined);
    const { hook, linuxPlan } = await enableWarmNodeSeek();
    const { fetcher } = hook;
    try {
      expectLinuxDoRestored(hook, linuxPlan);
      expectAccountBlocked(hook.result.current, 'nodeseek', 'identity-unavailable');
      await expect(hook.result.current.read.reconcileAccountStatus('nodeseek')).resolves.toMatchObject({
        status: 'unknown'
      });
      await expect(hook.result.current.write.ensureWritableSession('nodeseek')).rejects.toMatchObject({
        reason: 'identity_unavailable'
      });
      expectNoCalls({ fetcher, deleteItemAsync: SecureStore.deleteItemAsync });
      await act(async () => legacyRead.resolve(JSON.stringify({ userAgent: 'Legacy Node UA' })));
      await waitForAuthenticatedNodeSeek(hook);
      expectLinuxDoRestored(hook, linuxPlan);
      await expect(hook.result.current.write.ensureWritableSession('nodeseek')).resolves.toMatchObject({
        source: 'nodeseek',
        identityKey: 'nodeseek:42'
      });
      expect(hook.result.current.read.getNodeSeekUserAgent()).toBe('Legacy Node UA');
      expect(fetcher).not.toHaveBeenCalled();
    } finally {
      legacyRead.resolve(null);
    }
  });

  async function enableWarmNodeSeek() {
    await saveAccountSessionSnapshot(linuxDoSnapshot());
    await saveNodeSeekAccount();
    const hook = await startIdentityRuntime(true, ['linuxdo']);
    await waitForState(() => expect(hook.result.current.read.sessionsReady).toBe(true));
    await confirmFixtureAccounts(() => hook.result.current, 'linuxdo');
    const linuxPlan = hook.result.current.read.readGateway.getReadPlan('linuxdo', 'level');
    expect(linuxPlan).toMatchObject({ state: 'ready', lane: 'authenticated' });
    await hook.rerender({ settingsReady: true, sources: ['linuxdo', 'nodeseek'] });
    return { hook, linuxPlan };
  }
  it('retries only a failed warm source without dropping already restored source access', async () => {
    mockLegacyUserAgent('nodeseek-access', 'Legacy Node UA');
    jest.spyOn(SecureStore, 'setItemAsync').mockResolvedValue(undefined);
    native.mockResolvedValue({ status: 'unsupported' });
    const { hook, linuxPlan } = await enableWarmNodeSeek();
    await waitFor(() => expect(hook.result.current.read.accountSessionViewModels.nodeseek.restoreFailed).toBe(true));
    expect(hook.result.current.read.accountSessionViewModels.nodeseek).toMatchObject({
      hasConfirmedAccount: false,
      identityTrust: 'unknown'
    });
    expect(hook.result.current.hosts.startupRecovery).toBeNull();
    expectLinuxDoRestored(hook, linuxPlan);
    expectAccountBlocked(hook.result.current, 'nodeseek', 'identity-unavailable');
    await expect(hook.result.current.write.ensureWritableSession('linuxdo')).resolves.toMatchObject({
      source: 'linuxdo'
    });
    defaultStorageRead.mockClear();
    native.mockResolvedValue({ status: 'ok', header: '' });
    await act(async () => hook.result.current.center.handleAccountCenterCommand({ type: 'refresh' }));
    expectLinuxDoRestored(hook, linuxPlan);
    await waitForAuthenticatedNodeSeek(hook);
    expect(defaultStorageRead).not.toHaveBeenCalledWith('linuxdo-user-agent');
    expect(defaultStorageRead).not.toHaveBeenCalledWith('nodeseek-user-agent');
    expect(defaultStorageRead).not.toHaveBeenCalledWith('linuxdo-clearance');
    expect(hook.fetcher).not.toHaveBeenCalled();
    await hook.unmount();
  });

  it('cancels a disabled warm source before writing its identity or deleting legacy keys', async () => {
    mockLegacyUserAgent('nodeseek-access', 'Legacy Node UA');
    const cookieRead = Promise.withResolvers<Awaited<ReturnType<typeof readManagedCookieHeader>>>();
    const write = jest.spyOn(SecureStore, 'setItemAsync').mockResolvedValue(undefined);
    native.mockImplementation(() => cookieRead.promise);
    try {
      const { hook, linuxPlan } = await enableWarmNodeSeek();
      await waitFor(() => expect(native).toHaveBeenCalledTimes(1));
      await hook.rerender({ settingsReady: true, sources: ['linuxdo'] });
      await act(async () => cookieRead.resolve({ status: 'ok', header: '' }));
      expectLinuxDoRestored(hook, linuxPlan);
      expectAccountBlocked(hook.result.current, 'nodeseek', 'source-disabled');
      expect(hook.result.current.read.getNodeSeekUserAgent()).toBe('');
      expectNoCalls({ write, deleteItemAsync: SecureStore.deleteItemAsync, fetcher: hook.fetcher });
      await hook.unmount();
    } finally {
      cookieRead.resolve({ status: 'unsupported' });
    }
  });
  it('cancels a disabled source at committed layout before passive migration cleanup', async () => {
    mockLegacyUserAgent('nodeseek-access', 'Legacy Node UA');
    const cookieRead = Promise.withResolvers<Awaited<ReturnType<typeof readManagedCookieHeader>>>();
    native.mockImplementation(() => cookieRead.promise);
    const originalMigration = legacyCookieMigration.migrateLegacyCookieSnapshots;
    let legacyRequest: Parameters<typeof originalMigration>[0] | undefined;
    jest.spyOn(legacyCookieMigration, 'migrateLegacyCookieSnapshots').mockImplementation((options) => {
      legacyRequest = options;
      return originalMigration(options);
    });
    let currentInDisabledLayout: boolean | undefined;
    let runtime!: AccountRuntime;
    const notify = jest.fn();
    const fetcher = async () => new Response('{}');
    function Harness({ sources }: { sources: readonly Source[] }) {
      runtime = useAccountRuntime({
        ...accountDefaults,
        visibleContentSources: sources,
        fetcher,
        notify,
        isMoreSectionActive: () => false
      });
      useLayoutEffect(() => {
        if (!sources.includes('nodeseek') && legacyRequest?.enabledSources.includes('nodeseek')) {
          currentInDisabledLayout = legacyRequest.isCurrent();
        }
      }, [sources]);
      return null;
    }
    try {
      const view = await render(<Harness sources={['linuxdo']} />, { wrapper: QueryTestWrapper });
      await waitFor(() => expect(runtime.read.sessionsReady).toBe(true));
      await view.rerender(<Harness sources={['linuxdo', 'nodeseek']} />);
      await waitFor(() => expect(native).toHaveBeenCalledTimes(1));
      await view.rerender(<Harness sources={['linuxdo']} />);
      expect(legacyRequest!.isCurrent()).toBe(false);
      expect(currentInDisabledLayout).toBe(false);
      await view.unmount();
    } finally {
      cookieRead.resolve({ status: 'unsupported' });
    }
  });
});

type SiteHostProps = {
  restoreNetwork?: string | null;
  networkReads?: Parameters<typeof useAccountRuntime>[0]['networkReads'];
  encryptedDns?: boolean;
  webViewBlockMessage?: string;
  active?: boolean;
  enabled?: boolean;
  ready?: boolean;
  notifyCallback?: (message: string) => void;
};

function createSiteHost(
  source: SessionSite | readonly Source[],
  fetcher: Fetcher,
  screen: 'topic' | 'more' | 'search',
  navigation?: Parameters<typeof useAccountRuntime>[0]['recoveryNavigation']
) {
  let current!: AccountRuntime;
  const notify = jest.fn();
  const route = { key: screen, tab: false, reading: screen !== 'more' };
  function Harness({
    active = true,
    enabled = true,
    ready = true,
    notifyCallback = notify,
    restoreNetwork,
    networkReads,
    encryptedDns,
    webViewBlockMessage
  }: SiteHostProps) {
    current = useAccountRuntime({
      ...accountDefaults,
      appActive: active,
      restoreNetwork,
      networkReads,
      encryptedDns,
      webViewBlockMessage: webViewBlockMessage ?? '',
      isAccountCenterFocused: () => screen === 'more',
      recoveryNavigation: navigation ?? {
        getPublishedRoute: () => route,
        getRoute: () => route,
        hasRoute: (key) => key === route.key,
        subscribe: () => () => undefined
      },
      visibleContentSources: enabled ? (typeof source === 'string' ? [source] : source) : [],
      fetcher,
      notify: notifyCallback,
      readerDataLoaded: ready,
      hasCommittedSourceSettings: ready,
      isMoreSectionActive: () => screen === 'more'
    });
    return current.hosts.element;
  }
  const mount = (props: SiteHostProps = {}) => render(<Harness {...props} />, { wrapper: QueryTestWrapper });
  return { Harness, mount, notify, runtime: () => current };
}

async function renderManualLogin(fetcher: Fetcher) {
  const { Harness, runtime, mount } = createSiteHost('linuxdo', fetcher, 'search');
  await saveAccountSessionSnapshot(linuxDoSnapshot());
  const view = await settleLocalIdentityRestore('linuxdo', () => mount());
  await waitFor(() => expect(runtime().read.sessionsReady).toBe(true));
  await confirmFixtureAccounts(runtime, 'linuxdo');
  await actAndWait(() => runtime().hosts.showLinuxDoVerification('登录'));
  await view.findByTestId('login-webview');
  return { view, runtime, change: (props: SiteHostProps) => view.rerender(<Harness {...props} />) };
}

const realBarrier = jest.requireActual<typeof import('@/platform/network/managedCookies')>(
  '@/platform/network/managedCookies'
).setLinuxDoCookieResponseBarrier;
function recordCookieBarriers() {
  const barrier = cookieBarrier;
  const previous = barrier.getMockImplementation()!;
  barrier.mockImplementation((blocked, reason, generation, _module, parentTraceId) =>
    realBarrier(blocked, reason, generation, { setLinuxDoCookieResponseBarrier: async () => undefined }, parentTraceId)
  );
  return () => barrier.mockImplementation(previous);
}

function yaohuoSnapshot() {
  return checkedAccountSnapshot('yaohuo', testForumUser('yaohuo', '7', '火友'));
}

it.each(['continue', 'cancel', 'stale'] as const)('keeps a Yaohuo challenge read-only on %s', async (action) => {
  await saveAccountSessionSnapshot(yaohuoSnapshot());
  const fetcher = mockFetcher(async () => new Response(''));
  const { runtime, view } = await renderSiteRuntime('yaohuo', fetcher);
  await confirmFixtureAccounts(runtime, 'yaohuo');
  let current = true;
  const resume = jest.fn(async () => 'completed' as const);
  const cancel = jest.fn();
  const read = { queryKey: ['yaohuo', 'test'], isCurrent: () => current, cancel, resume };
  await act(async () => {
    const open = createAccountSurfaceOpener(runtime());
    await open('yaohuo', '网站验证', read);
    await open('yaohuo', '重复通知', read);
  });
  expect(cancel).not.toHaveBeenCalled();
  const button = await view.findByTestId('account-verification-continue');
  expect(runtime().read.readGateway.getReadPlan('yaohuo', 'topic').state).toBe('ready');
  expect(runtime().read.accountSessionViewModels.yaohuo.identityTrust).toBe('confirmed');
  expect(JSON.parse((await AsyncStorage.getItem('account-session.v1.yaohuo'))!).handoffPending).toBeUndefined();
  current = action !== 'stale';
  await fireEvent.press(action === 'cancel' ? view.getByTestId('account-verification-close') : button);
  await waitFor(() => expect(runtime().hosts.surfaces.yaohuo).toBe(false));
  expect(resume).toHaveBeenCalledTimes(action === 'continue' ? 1 : 0);
  expect(cancel).toHaveBeenCalledTimes(action === 'continue' ? 0 : 1);
  expect(fetcher).not.toHaveBeenCalled();
});

async function renderSiteRuntime(
  source: SessionSite,
  fetcher: Fetcher,
  screen: 'topic' | 'more' = 'topic',
  initiallyEnabled = true
) {
  const { Harness, mount, notify, runtime } = createSiteHost(source, fetcher, screen);
  const view = initiallyEnabled
    ? await settleLocalIdentityRestore(source, () => mount())
    : await mount({ enabled: false });
  await waitFor(() => expect(runtime().read.sessionsReady).toBe(true));
  return {
    view,
    runtime,
    notify,
    changeNotify: (notifyCallback: (message: string) => void) =>
      view.rerender(<Harness notifyCallback={notifyCallback} />),
    active: (active: boolean) => view.rerender(<Harness active={active} />),
    enabled: (enabled: boolean) => view.rerender(<Harness enabled={enabled} />)
  };
}

it('defers the first identity check while offline and drops the lost network before accepting a replacement', async () => {
  await saveAccountSessionSnapshot(linuxDoSnapshot());
  const lost = Promise.withResolvers<Response>();
  const fetcher = mockFetcher(async () => linuxDoCurrentUserResponse(7, 'alice')).mockImplementationOnce(
    () => lost.promise
  );
  const { Harness, mount, runtime } = createSiteHost('linuxdo', fetcher, 'topic');
  const view = await settleLocalIdentityRestore('linuxdo', () => mount({ restoreNetwork: null }));
  await waitFor(() => expect(runtime().read.sessionsReady).toBe(true));
  const session = () => runtime().read.accountSessionViewModels.linuxdo;
  const probe = () => runtime().read.checkRestoredAccount('linuxdo');
  expect(session().restoredAccountPending).toBeUndefined();
  expect(probe()).toBeUndefined();
  expect(fetcher).not.toHaveBeenCalled();
  expect(canReadNotifications(runtime(), 'linuxdo', 'alice')).toBe(false);

  await view.rerender(<Harness restoreNetwork="wifi-1" />);
  expect(session().restoredAccountPending).toBe(true);
  const { pending } = await actStart(probe);
  await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
  await view.rerender(<Harness restoreNetwork={null} />);
  await expect(pending).resolves.toMatchObject({ status: 'stale' });
  expect(session().lastError).toBeFalsy();
  expect(session().restoredAccountPending).toBeUndefined();
  await view.rerender(<Harness restoreNetwork="wifi-2" />);
  expect(session().restoredAccountPending).toBe(true);
  await actAndWait(() => expect(probe()).resolves.toMatchObject({ status: 'same' }));
  await act(async () => lost.resolve(linuxDoCurrentUserResponse(9, 'wrong')));
  expect(session()).toMatchObject({ identityTrust: 'confirmed', currentUser: { username: 'alice' } });
  expect(fetcher).toHaveBeenCalledTimes(2);
});

async function mountInterruptedAccount(
  flag: 'handoffPending' | 'logoutPending',
  fetcher: Fetcher,
  network: string | null
) {
  await saveAccountSessionSnapshot({
    ...linuxDoSnapshot(),
    logoutPending: flag === 'logoutPending' ? true : undefined
  });
  if (flag === 'handoffPending') await markAccountSessionHandoffPending('linuxdo');
  const { Harness, mount, runtime } = createSiteHost('linuxdo', fetcher, 'topic');
  const props = {
    encryptedDns: true,
    networkReads: { signal: async () => new AbortController().signal, allowWebViewFallback: () => false }
  };
  const view = await settleLocalIdentityRestore('linuxdo', () => mount({ ...props, restoreNetwork: network }));
  await waitFor(() => expect(runtime().read.sessionsReady).toBe(true));
  const change = (restoreNetwork: string | null, active = true, enabled = true) =>
    view.rerender(<Harness {...props} restoreNetwork={restoreNetwork} active={active} enabled={enabled} />);
  return { change, runtime, session: () => runtime().read.accountSessionViewModels.linuxdo };
}

it.each(['handoffPending', 'logoutPending'] as const)(
  'waits for foreground connectivity to recheck an interrupted %s without replaying a write',
  async (flag) => {
    const fetcher = mockFetcher(async () => linuxDoCurrentUserResponse(7, 'alice'));
    const { change, runtime } = await mountInterruptedAccount(flag, fetcher, null);
    expect(canReadNotifications(runtime(), 'linuxdo', 'alice')).toBe(false);
    await change('wifi-1', false);
    expect(fetcher).not.toHaveBeenCalled();
    await change('wifi-1');
    await waitFor(() => expect(canReadNotifications(runtime(), 'linuxdo', 'alice')).toBe(true));
    await change('wifi-2');
    expect(fetcher.mock.calls.map(([url, init]) => [new URL(String(url)).pathname, init?.method ?? 'GET'])).toEqual([
      ['/session/current.json', 'GET']
    ]);
  }
);

it('retries an interrupted handoff once on a new network after an early transport failure', async () => {
  const fetcher = mockFetcher().mockRejectedValue(new TypeError('Network request failed'));
  const { change, session, runtime } = await mountInterruptedAccount('handoffPending', fetcher, 'wifi-1');
  await waitFor(() => expect(session().lastError).toBe('Network request failed'));
  await change(null);
  await change('wifi-1');
  await change('wifi-2', false);
  expect(fetcher).toHaveBeenCalledTimes(1);
  await change('wifi-2');
  await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(session().lastError).toBe('Network request failed'));
  await change('wifi-3');
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(canReadNotifications(runtime(), 'linuxdo', 'alice')).toBe(false);
});

it('discards a lost-network logout check before accepting the replacement network', async () => {
  const lost = Promise.withResolvers<Response>();
  const fetcher = mockFetcher(async () => linuxDoCurrentUserResponse(7, 'alice')).mockImplementationOnce(
    () => lost.promise
  );
  const { change, session, runtime } = await mountInterruptedAccount('logoutPending', fetcher, 'wifi-1');
  await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
  await change('wifi-2');
  await waitFor(() => expect(canReadNotifications(runtime(), 'linuxdo', 'alice')).toBe(true));
  await act(async () => lost.resolve(linuxDoCurrentUserResponse(9, 'wrong')));
  expect(session()).toMatchObject({ identityTrust: 'confirmed', currentUser: { username: 'alice' } });
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('finishes saving an interrupted handoff when the network changes after the account response', async () => {
  const response = Promise.withResolvers<Response>();
  const fetcher = mockFetcher(() => response.promise);
  const { change, runtime } = await mountInterruptedAccount('handoffPending', fetcher, 'wifi-1');
  const save = Promise.withResolvers<void>();
  const saving = jest.fn();
  const write = jest.spyOn(AsyncStorage, 'setItem');
  const originalWrite = write.getMockImplementation()!;
  write.mockImplementation(async (key, value) => {
    if (key === 'account-session.v1.linuxdo' && JSON.parse(value).handoffPending) {
      saving();
      await save.promise;
    }
    return originalWrite(key, value);
  });
  try {
    await act(async () => response.resolve(linuxDoCurrentUserResponse(7, 'alice')));
    await waitFor(() => expect(saving).toHaveBeenCalledTimes(1));
    await change('wifi-2');
    await act(async () => save.resolve());
    await waitFor(() => expect(canReadNotifications(runtime(), 'linuxdo', 'alice')).toBe(true));
    expect(fetcher).toHaveBeenCalledTimes(1);
  } finally {
    save.resolve();
    write.mockRestore();
  }
});

it('requires explicit confirmation if the pending source was disabled while offline', async () => {
  const fetcher = mockFetcher(async () => linuxDoCurrentUserResponse(7, 'alice'));
  const { change, runtime } = await mountInterruptedAccount('handoffPending', fetcher, null);
  await change(null, true, false);
  await change('wifi-1');
  expect(fetcher).not.toHaveBeenCalled();
  expect(canReadNotifications(runtime(), 'linuxdo', 'alice')).toBe(false);
  await actAndWait(() => runtime().read.reconcileAccountStatus('linuxdo'));
  expect(canReadNotifications(runtime(), 'linuxdo', 'alice')).toBe(true);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

async function failInitialAccountCheck(error: Error = new TypeError('Network request failed')) {
  await saveAccountSessionSnapshot(linuxDoSnapshot());
  const fetcher = mockFetcher(async () => linuxDoCurrentUserResponse(7, 'alice')).mockRejectedValueOnce(error);
  const { Harness, mount, runtime } = createSiteHost('linuxdo', fetcher, 'topic');
  // DoH keeps transport failures on the direct route, without a second browser request.
  const networkReads = { signal: async () => new AbortController().signal, allowWebViewFallback: () => false };
  const props = { encryptedDns: true, networkReads, restoreNetwork: 'wifi-1' };
  const view = await settleLocalIdentityRestore('linuxdo', () => mount(props));
  await waitFor(() => expect(runtime().read.sessionsReady).toBe(true));
  const session = () => runtime().read.accountSessionViewModels.linuxdo;
  const probe = () => runtime().read.checkRestoredAccount('linuxdo');
  const change = (restoreNetwork: string | null, active = true) =>
    view.rerender(<Harness {...props} restoreNetwork={restoreNetwork} active={active} />);
  await actAndWait(() => expect(probe()).resolves.toMatchObject({ status: 'unknown' }));
  expect(session().lastError).toBe(error.message);
  expect(session().restoredAccountPending).toBeUndefined();
  return { change, session, fetcher, probe, runtime };
}

it('reoffers an interrupted initial identity check when the network changes after the failure', async () => {
  const { change, session, fetcher, probe, runtime } = await failInitialAccountCheck();
  await change('wifi-1');
  expect(probe()).toBeUndefined();
  await change(null);
  expect(probe()).toBeUndefined();
  await change('wifi-1');
  expect(probe()).toBeUndefined();
  await change('wifi-2', false);
  expect(probe()).toBeUndefined();
  await change('wifi-2');
  expect(session().restoredAccountPending).toBe(true);
  expect(canReadNotifications(runtime(), 'linuxdo', 'alice')).toBe(false);
  expect(fetcher).toHaveBeenCalledTimes(1);
  await actAndWait(() => expect(probe()).resolves.toMatchObject({ status: 'same' }));
  expect(canReadNotifications(runtime(), 'linuxdo', 'alice')).toBe(true);
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('does not keep retrying a restored account when successive networks fail', async () => {
  const { change, session, fetcher, probe } = await failInitialAccountCheck(new RequestTimeoutError());
  await change('wifi-2');
  fetcher.mockRejectedValueOnce(new TypeError('Network request failed'));
  await actAndWait(() => expect(probe()).resolves.toMatchObject({ status: 'unknown' }));
  await change('wifi-3');
  expect(session().lastError).toBe('Network request failed');
  expect(probe()).toBeUndefined();
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('retires an interrupted account retry without rearming it on a third network', async () => {
  const { change, session, fetcher, probe } = await failInitialAccountCheck();
  const late = Promise.withResolvers<Response>();
  fetcher.mockReturnValueOnce(late.promise);
  await change('wifi-2');
  const { pending } = await actStart(probe);
  await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
  await change('wifi-3');
  await expect(pending).resolves.toMatchObject({ status: 'stale' });
  await act(async () => late.resolve(linuxDoCurrentUserResponse(9, 'wrong')));
  expect(session().currentUser?.username).toBe('alice');
  expect(session().lastError).toBeTruthy();
  expect(probe()).toBeUndefined();
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it.each([
  new Error('invalid account response'),
  Object.assign(new TypeError('Network request failed'), { verificationRequired: true })
])('keeps a non-transport identity failure manual after a network change (%s)', async (error) => {
  const { change, session, fetcher, probe } = await failInitialAccountCheck(error);
  await change('wifi-2');
  expect(session().lastError).toBe(error.message);
  expect(probe()).toBeUndefined();
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('leaves a failed manual identity check in control when the delayed network change arrives', async () => {
  const { change, session, fetcher, probe, runtime } = await failInitialAccountCheck();
  fetcher.mockRejectedValueOnce(new TypeError('Network request failed'));
  await actAndWait(() =>
    expect(runtime().read.reconcileAccountStatus('linuxdo')).resolves.toMatchObject({ status: 'unknown' })
  );
  await change('wifi-2');
  expect(session().lastError).toBe('Network request failed');
  expect(probe()).toBeUndefined();
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('does not restore a signed-out account on a delayed network change', async () => {
  const { change, session, fetcher, probe, runtime } = await failInitialAccountCheck();
  await actAndWait(() => runtime().hosts.element.props.session.updateLinuxDoSession({ type: 'cleared' }));
  await change('wifi-2');
  expect(session().currentUser).toBeUndefined();
  expect(probe()).toBeUndefined();
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it.each(['stable', 'renewed', 'missing'] as const)(
  'admits a restored L feed only after the same managed session is confirmed (%s)',
  async (state) => {
    await saveAccountSessionSnapshot(linuxDoSnapshot());
    const identity = Promise.withResolvers<Response>();
    const native = jest.mocked(readManagedCookieHeader);
    const original = native.getMockImplementation()!;
    let page = 0;
    const fetcher = mockFetcher(async (url) => {
      if (new URL(url).pathname === '/session/current.json') return identity.promise;
      if (new URL(url).pathname === '/latest.json')
        return linuxDoListResponse([
          { id: ++page, title: 'First page', category_id: 5, created_at: '2026-10-12T00:00:00Z', posts_count: 1 }
        ]);
      return linuxDoListResponse([]);
    });
    const { runtime } = await renderSiteRuntime('linuxdo', fetcher);
    const reads = createFeedPageReads();
    try {
      let current = state === 'missing' ? '' : '_t=first';
      native.mockImplementation(async () => ({ status: 'ok', header: current }));
      const { pending } = await actStart(() => {
        const { read } = runtime();
        const check = read.checkRestoredAccount('linuxdo');
        read.readGateway.prepareRestoredFeed('linuxdo', reads, { source: 'linuxdo', categories: [] });
        return check!;
      });
      await waitForState(() => expect(fetcher).toHaveBeenCalled());
      if (state === 'missing') expect(page).toBe(0);
      else await waitForState(() => expect(page).toBe(1));
      expect(canReadNotifications(runtime(), 'linuxdo', 'alice')).toBe(false);
      if (state === 'renewed') current = '_t=second';
      await actResolveAndWait(
        identity,
        () => expect(pending).resolves.toMatchObject({ status: 'same' }),
        linuxDoCurrentUserResponse(7, 'alice')
      );
      const { readGateway } = runtime().read;
      const feed = await readGateway.getFeed(
        { source: 'linuxdo', categories: [], page: 1, limit: 30 },
        { pageReads: reads, plan: readGateway.getReadPlan('linuxdo', 'feed') }
      );
      expect(feed.items.map((row) => row.id)).toEqual([state === 'renewed' ? '2' : '1']);
      expect(page).toBe(state === 'renewed' ? 2 : 1);
    } finally {
      native.mockImplementation(original);
      identity.resolve(linuxDoCurrentUserResponse(7, 'alice'));
      reads.reset();
    }
  }
);

it('silently keeps public reading available on an explicit guest result for a restored account', async () => {
  await saveAccountSessionSnapshot(linuxDoSnapshot());
  const { runtime, notify } = await renderSiteRuntime('linuxdo', async () => Response.json({ current_user: null }));
  await actAndWait(() =>
    expect(runtime().read.checkRestoredAccount('linuxdo')).resolves.toMatchObject({ status: 'anonymous' })
  );
  expect(runtime().read.accountSessionViewModels.linuxdo).toMatchObject({
    identityTrust: 'none',
    hasConfirmedAccount: false,
    summaryLabel: '登录已失效'
  });
  expect(runtime().read.readGateway.getReadPlan('linuxdo', 'feed')).toMatchObject({ state: 'ready', lane: 'public' });
  expect(notify).not.toHaveBeenCalled();
});

it('shares a restored account check with a write and only admits the matching candidate for notification checks', async () => {
  await saveAccountSessionSnapshot(linuxDoSnapshot());
  const gate = Promise.withResolvers<Response>();
  const fetcher = mockFetcher(() => gate.promise);
  const { runtime } = await renderSiteRuntime('linuxdo', fetcher);
  const { read } = runtime();
  expect(read.accountSessionViewModels.linuxdo.restoredAccountPending).toBe(true);
  expect(read.notificationSessionMatches('linuxdo', 'linuxdo:alice', 'background-registration')).toBe(true);
  expect(read.notificationSessionMatches('linuxdo', 'linuxdo:bob', 'background-registration')).toBe(false);
  expect(read.notificationSessionMatches('linuxdo', 'linuxdo:alice', 'settled-session')).toBe(false);
  expect(canReadNotifications(runtime(), 'linuxdo', 'alice')).toBe(false);
  expect(fetcher).not.toHaveBeenCalled();
  const { pending } = await actStart(() =>
    // Two visible consumers can request the same saved account before either one rerenders.
    Promise.all([
      read.checkRestoredAccount('linuxdo'),
      runtime().write.ensureWritableSession('linuxdo'),
      read.checkRestoredAccount('linuxdo')
    ])
  );
  await waitFor(() => expect(runtime().read.accountSessionViewModels.linuxdo.isVerifying).toBe(true));
  expect(runtime().read.accountSessionViewModels.linuxdo.restoredAccountPending).toBeUndefined();
  expect(read.checkRestoredAccount('linuxdo')).toBeUndefined();
  await actResolveAndWait(
    gate,
    () => expect(pending).resolves.toMatchObject([{ status: 'same' }, { identityKey: 'linuxdo:alice' }, undefined]),
    linuxDoCurrentUserResponse(7, 'alice')
  );
  expect(canReadNotifications(runtime(), 'linuxdo', 'alice')).toBe(true);
  expect(read.checkRestoredAccount('linuxdo')).toBeUndefined();
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('keeps a failed restored account check idle until an explicit retry settles', async () => {
  await saveAccountSessionSnapshot(linuxDoSnapshot());
  const retry = Promise.withResolvers<Response>();
  const fetcher = mockFetcher(() => retry.promise).mockRejectedValueOnce(new Error('offline'));
  const { runtime, active } = await renderSiteRuntime('linuxdo', fetcher);
  const session = () => runtime().read.accountSessionViewModels.linuxdo;
  await actAndWait(() =>
    expect(runtime().read.checkRestoredAccount('linuxdo')).resolves.toMatchObject({ status: 'unknown' })
  );
  await waitFor(() => expect(session().lastError).toBeTruthy());
  expect(session()).toMatchObject({
    currentUser: { username: 'alice' },
    identityTrust: 'unknown',
    hasConfirmedAccount: false
  });
  await active(false);
  await active(true);
  expect(session().restoredAccountPending).toBeUndefined();
  expect(runtime().read.checkRestoredAccount('linuxdo')).toBeUndefined();
  expect(fetcher).toHaveBeenCalledTimes(1);
  const { pending } = await actStart(() => runtime().read.reconcileAccountStatus('linuxdo'));
  await waitFor(() => expect(session().isVerifying).toBe(true));
  expect(session().restoredAccountPending).toBeUndefined();
  expect(runtime().read.checkRestoredAccount('linuxdo')).toBeUndefined();
  await actResolveAndWait(
    retry,
    () => expect(pending).resolves.toMatchObject({ status: 'same' }),
    linuxDoCurrentUserResponse(7, 'alice')
  );
  await waitFor(() => expect(session().hasConfirmedAccount).toBe(true));
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it.each(['changed', 'anonymous', 'same'] as const)(
  'requires fresh identity evidence after an account refresh cannot persist %s',
  async (outcome) => {
    await saveAccountSessionSnapshot(linuxDoSnapshot());
    const fetcher = mockFetcher(async () =>
      outcome === 'anonymous'
        ? Response.json({ current_user: null })
        : outcome === 'changed'
          ? linuxDoCurrentUserResponse(9, 'bob')
          : linuxDoCurrentUserResponse(7, 'alice')
    );
    const first = await renderSiteRuntime('linuxdo', fetcher, 'more');
    const save = jest.spyOn(AsyncStorage, 'setItem').mockClear().mockRejectedValueOnce(new Error('offline'));
    await actAndWait(() => first.runtime().center.handleAccountCenterCommand({ type: 'refresh' }));
    await waitForState(() =>
      expect(first.runtime().read.accountSessionViewModels.linuxdo.lastError).toContain('保存失败')
    );
    expect(save).toHaveBeenCalledTimes(1);
    expect(first.runtime().read.accountSessionViewModels.linuxdo.currentUser?.username).toBe(
      outcome === 'anonymous' ? undefined : outcome === 'changed' ? 'bob' : 'alice'
    );
    await first.view.unmount();
    appQueryClient.clear();
    fetcher.mockClear();

    const { runtime } = await renderSiteRuntime('linuxdo', fetcher, 'more');
    expect(runtime().read.accountSessionViewModels.linuxdo).toMatchObject({
      currentUser: { username: 'alice' },
      identityTrust: 'unknown',
      hasConfirmedAccount: false
    });
    expectAccountBlocked(runtime(), 'linuxdo', 'identity-unavailable');
    expect(canReadNotifications(runtime(), 'linuxdo', 'alice')).toBe(false);
    expect(fetcher).not.toHaveBeenCalled();
    await act(async () => {
      const ticket = runtime().write.ensureWritableSession('linuxdo');
      if (outcome === 'same') await expect(ticket).resolves.toMatchObject({ identityKey: 'linuxdo:alice' });
      else
        await expect(ticket).rejects.toMatchObject({
          reason: outcome === 'changed' ? 'identity_changed' : 'login_required'
        });
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  }
);

function credentialMessage(site: 'linuxdo' | 'nodeseek', attempt: number, type: 'probe' | 'fill' = 'probe') {
  const url = LOGIN_FORM_ADAPTERS[site].loginUrl;
  return webViewMessage({ type: `login-form-${type}`, site, attempt, ok: true, url }, url);
}

function credentialCommand(mode: 'save' | 'delete', value: string) {
  const site = 'linuxdo';
  return mode === 'save'
    ? ({ type: 'save-credential', site, account: value, password: value, allowUnprotected: true } as const)
    : ({ type: 'delete-credential', site } as const);
}

it.each(['credential-read', 'probe-message'] as const)(
  'allows a fresh NodeSeek fill after reload invalidates an old %s',
  async (interruption) => {
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof credentialVault.readForFill>>>();
    const saved = { site: 'nodeseek' as const, account: 'local-fixture', password: 'local-fixture', updatedAt: 1 };
    const read = jest.spyOn(credentialVault, 'readForFill').mockResolvedValue(saved);
    if (interruption === 'credential-read') read.mockReturnValueOnce(pending.promise);
    jest
      .spyOn(credentialVault, 'getSummary')
      .mockImplementation(async (site) =>
        site === 'nodeseek'
          ? { site, state: 'saved', hasCredential: true, protection: 'device' }
          : emptyCredentialSummaries()[site]
      );
    const { view, runtime, notify } = await renderSiteRuntime('nodeseek', async () => {
      throw new Error('Unexpected request while filling the login form');
    });
    const adapter = LOGIN_FORM_ADAPTERS.nodeseek;
    const url = adapter.loginUrl;
    const webView = () => loginPage(view);
    const toolbar = () => view.getByLabelText('填入已保存登录信息');
    const completePage = async () => {
      await act(async () => webView().props.onMainFrameLoadStart({ nativeEvent: { url, loading: true } }));
      await act(async () => webView().props.onLoadEnd({ nativeEvent: { url, loading: false } }));
    };
    const emitMessage = (type: 'probe' | 'fill', attempt: number) =>
      act(async () => webView().props.onMessage(credentialMessage('nodeseek', attempt, type)));
    try {
      await act(async () => runtime().hosts.element.props.openWebLogin('nodeseek', false));
      await waitFor(() => expect(webView()).toBeTruthy());
      await completePage();
      await fireEvent.press(toolbar());
      expect(mockWebViewInjectJavaScript.mock.calls).toEqual([[adapter.probeScript(1)]]);
      if (interruption === 'credential-read') await emitMessage('probe', 1);
      const readsBeforeReload = interruption === 'credential-read' ? 1 : 0;
      expect(read).toHaveBeenCalledTimes(readsBeforeReload);

      mockWebViewInjectJavaScript.mockClear();
      await pressLabels(view, '刷新页面');
      await completePage();
      await act(async () => pending.resolve(saved));
      await emitMessage('probe', 1);
      await emitMessage('fill', 1);
      expect(read).toHaveBeenCalledTimes(readsBeforeReload);
      expect(mockWebViewInjectJavaScript).not.toHaveBeenCalled();
      expect(notify).not.toHaveBeenCalled();

      await fireEvent.press(toolbar());
      expect(mockWebViewInjectJavaScript.mock.calls).toEqual([[adapter.probeScript(2)]]);
      await emitMessage('probe', 2);
      expect(read).toHaveBeenCalledTimes(readsBeforeReload + 1);
      expect(mockWebViewInjectJavaScript.mock.calls).toEqual([
        [adapter.probeScript(2)],
        [adapter.fillScript(saved, 2)]
      ]);
      await emitMessage('fill', 2);
      expect(notify).toHaveBeenCalledWith('已填入保存的登录信息，请完成验证后手动提交。');
    } finally {
      pending.resolve(null);
    }
  }
);

function attendanceResponse(day = 120, signed = false) {
  const entry = { id: 91, member_id: 43, day_id: day, gain: 3, created_at: '2026-10-01T17:14:50.000Z' };
  return Response.json({
    list: [{ ...entry, member_name: 'Bob' }],
    record: signed ? { ...entry, id: 92, member_id: 42 } : null,
    order: signed ? 2 : null,
    total: signed ? 2 : 1
  });
}

async function renderCheckInPanel(boards: () => Promise<Response>, posts: () => Promise<Response>) {
  await saveNodeSeekAccount();
  let current!: AccountRuntime;
  const fetcher: Fetcher = async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path === '/api/attendance/board') return boards();
    if (path === '/api/attendance' && init?.method === 'POST') {
      prepareRequestToSend(init);
      return posts();
    }
    if (path === '/') return accountIdentityFixture('nodeseek').response();
    if (path === '/api/account/getInfo/42')
      return Response.json({ success: true, detail: { member_id: 42, member_name: 'Alice', coin: 5, stardust: 0 } });
    throw new Error('Unexpected fixture request');
  };
  const notify = jest.fn();
  function Screen({ active = true, appActive = true }) {
    current = useAccountRuntime({
      ...accountDefaults,
      visibleContentSources: ['nodeseek'],
      fetcher,
      notify,
      appActive,
      isMoreSectionActive: () => active,
      isAccountCenterFocused: () => active
    });
    const { read, center, hosts } = current;
    if (!read.sessionsReady) return null;
    return (
      <>
        <MoreAccountPanel
          nodeSeekRecoveryThreshold={1}
          onNodeSeekRecoveryThresholdChange={jest.fn()}
          runtime={{
            active,
            enabledSessionSources: ['nodeseek'],
            surfaces: { ...hosts.surfaces, closeAll: jest.fn() },
            read: { ...read, gateway: read.readGateway, sessions: read.accountSessionViewModels },
            center: {
              ...center,
              command: center.handleAccountCenterCommand,
              openCredits: jest.fn(),
              openLinuxDoCredit: jest.fn(),
              openLinuxDoStore: jest.fn(),
              credentials: {
                summaries: center.credentials.credentialSummaries,
                pendingFillSite: center.credentials.pendingCredentialFillSite
              },
              linuxDoLevel: { busy: false, error: '', profile: null, refresh: jest.fn() },
              nodeImageKey: center.nodeImage.key
            }
          }}
        />
        {hosts.element}
      </>
    );
  }
  const view = await settleLocalIdentityRestore('nodeseek', () => render(<Screen />, { wrapper: QueryTestWrapper }));
  const owner = () => [
    current.read.forumSessionEpochs.nodeseek,
    current.read.accountSessionViewModels.nodeseek.currentUser?.id
  ];
  return {
    view,
    owner,
    runtime: () => current,
    visible: (active: boolean) => view.rerender(<Screen active={active} appActive={active} />)
  };
}

it.each([false, true])(
  'keeps the check-in preflight independent of leaving the panel with yesterday cached (signed=%s)',
  async (signed) => {
    const held = Promise.withResolvers<Response>();
    const boards = jest
      .fn(async () => attendanceResponse())
      .mockResolvedValueOnce(attendanceResponse(119))
      .mockReturnValueOnce(held.promise);
    const posts = jest.fn(async () => {
      throw new Error('响应丢失');
    });
    const { view, visible, runtime } = await renderCheckInPanel(boards, posts);
    try {
      await fireEvent.press(await view.findByLabelText('普通签到'));
      await waitFor(() => expect(boards).toHaveBeenCalledTimes(2));
      await visible(false);
      const premature = posts.mock.calls.length;
      await act(async () => held.resolve(attendanceResponse(120, signed)));
      await waitFor(() => expect(runtime().center.nodeSeek.busy).toBe(false));
      expect(premature).toBe(0);
      if (signed) {
        await visible(true);
        expect(await view.findByText('今日已签到 · 获得 3 鸡腿')).toBeTruthy();
        expect(posts).not.toHaveBeenCalled();
        return;
      }
      expect(posts).toHaveBeenCalledTimes(1);
      expect(runtime().center.nodeSeek.state.kind).toBe('result-unknown');
      boards.mockClear();
      await visible(true);
      await waitFor(() => expect(boards).toHaveBeenCalledTimes(1));
      expect(await view.findByText('签到结果暂未确认，请稍后查看')).toBeTruthy();
      expect(view.queryByLabelText('随机签到')).toBeNull();
      await actAndWait(() => runtime().center.nodeSeek.checkIn(true));
      expect(posts).toHaveBeenCalledTimes(1);
      boards.mockResolvedValueOnce(attendanceResponse(121));
      await fireEvent.press(view.getByLabelText('刷新账号'));
      expect(await view.findByLabelText('随机签到')).toBeEnabled();
      expect(posts).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => held.resolve(attendanceResponse()));
      await view.unmount();
    }
  }
);

it('refuses an older preflight day without unlocking a second submission on a same-day read', async () => {
  const boards = jest
    .fn(async () => attendanceResponse())
    .mockResolvedValueOnce(attendanceResponse(120))
    .mockResolvedValueOnce(attendanceResponse(119));
  const posts = jest.fn(async () => {
    throw new Error('响应丢失');
  });
  const { view, runtime } = await renderCheckInPanel(boards, posts);
  try {
    await view.findByText('今日未签到');
    await fireEvent.press(view.getByLabelText('普通签到'));
    await waitFor(() => expect(runtime().center.nodeSeek.busy).toBe(false));
    const onStaleDay = posts.mock.calls.length;
    await fireEvent.press(await view.findByLabelText('随机签到'));
    await view.findByText('签到结果暂未确认，请稍后查看');
    expect({ onStaleDay, total: posts.mock.calls.length }).toEqual({ onStaleDay: 0, total: 1 });
  } finally {
    await view.unmount();
  }
});

it.each(['preflight', 'dispatched'] as const)(
  'keeps account center check-in scoped to the request after canceling login during %s',
  async (stage) => {
    const held = Promise.withResolvers<Response>();
    const posts = jest.fn(() => held.promise);
    const boards = jest.fn(async () => attendanceResponse());
    const { view, owner, runtime } = await renderCheckInPanel(boards, posts);
    try {
      await view.findByText('今日未签到');
      const before = owner();
      const sent = stage === 'dispatched';
      if (!sent) boards.mockReturnValueOnce(held.promise);
      boards.mockClear();
      await fireEvent.press(view.getByLabelText('普通签到'));
      await waitFor(() => expect(sent ? posts : boards).toHaveBeenCalledTimes(1));
      expect(view.getByLabelText('随机签到')).toBeDisabled();
      await fireEvent.press(view.getByLabelText('站点设置'));
      await fireEvent.press(await view.findByLabelText('重新登录'));
      await fireEvent.press(await view.findByTestId('unified-login-close'));
      await waitFor(() => expect(runtime().hosts.surfaces.nodeseek).toBe(false));
      if (sent) await waitFor(() => expect(boards).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(view.queryByText(/正在读取签到状态|正在确认签到结果/)).toBeNull());
      expect(owner()).toEqual(before);
      if (sent) {
        const alternate = view.queryByLabelText('随机签到');
        if (alternate) await fireEvent.press(alternate);
        expect(posts).toHaveBeenCalledTimes(1);
        expect(view.getByText('签到结果暂未确认，请稍后查看')).toBeTruthy();
        expect(view.queryByLabelText('普通签到')).toBeNull();
        expect(view.queryByLabelText('随机签到')).toBeNull();
      } else {
        expect(posts).not.toHaveBeenCalled();
        expect(await view.findByLabelText('随机签到')).toBeEnabled();
      }
    } finally {
      await act(async () => held.resolve(Response.json({ success: true })));
      await view.unmount();
    }
  }
);

async function renderStrictSiteRuntime(source: 'nodeseek' | 'linuxdo') {
  const notify = jest.fn();
  let runtime!: AccountRuntime;
  let effectRuns = 0;
  function Harness({ notifyCallback }: { notifyCallback: (message: string) => void }) {
    runtime = useAccountRuntime({
      ...accountDefaults,
      visibleContentSources: [source],
      fetcher: async () => Response.json({}),
      notify: notifyCallback,
      isMoreSectionActive: () => false
    });
    useLayoutEffect(() => {
      effectRuns += 1;
    }, []);
    return runtime.hosts.element;
  }
  const settings = createEmptyReaderData().settings;
  const styleValue = { settings: resolveReaderStyleSettings(settings), theme: createTheme(settings) };
  const element = (notifyCallback: (message: string) => void) => (
    <ReaderStyleProvider value={styleValue}>
      <PortalProvider>
        <QueryTestWrapper>
          <Harness notifyCallback={notifyCallback} />
        </QueryTestWrapper>
      </PortalProvider>
    </ReaderStyleProvider>
  );
  const root = createRoot({ isStrictMode: true });
  await act(async () => root.render(element(notify)));
  expect(effectRuns).toBe(2);
  await waitFor(() => expect(runtime.read.sessionsReady).toBe(true));
  await act(async () => {
    if (source === 'nodeseek')
      await runtime.hosts.requestReadVerification(source, undefined, currentReadRecovery(['strict-mode']));
    else void runtime.hosts.showLinuxDoVerification('登录');
  });
  return {
    runtime: () => runtime,
    notify,
    changeNotify: (callback: (message: string) => void) => act(async () => root.render(element(callback))),
    unmount: () => act(async () => root.unmount())
  };
}

it('removes the saved credential affordance after a partially completed deletion', async () => {
  const site = 'linuxdo';
  const authorize = jest.fn(async () => undefined);
  Object.defineProperty(globalThis.expo.modules, 'CredentialDeletion', { configurable: true, value: { authorize } });
  const storage = new Map<string, string>();
  const read = jest.mocked(SecureStore.getItemAsync);
  const remove = jest.mocked(SecureStore.deleteItemAsync);
  const savedRead = read.getMockImplementation()!;
  const savedRemove = remove.getMockImplementation()!;
  const save = jest.spyOn(SecureStore, 'setItemAsync').mockImplementation(async (key, value) => {
    storage.set(key, value);
  });
  read.mockImplementation(async (key) => storage.get(key) ?? null);
  remove.mockImplementation(async (key) => {
    if (key === 'site-login-credential.linuxdo.summary') throw new Error('metadata removal failed');
    storage.delete(key);
  });
  let view: Awaited<ReturnType<typeof renderSiteRuntime>>['view'] | undefined;
  try {
    await credentialVault.save(site, { account: 'fixture-user', password: 'fixture-value', allowUnprotected: true });
    const rendered = await renderSiteRuntime(site, async () => {
      throw new Error('Unexpected network access for a local credential deletion');
    });
    view = rendered.view;
    const readSummary = () => rendered.runtime().center.credentials.credentialSummaries.linuxdo;
    await waitFor(() => expect(readSummary().hasCredential).toBe(true));
    await actAndWait(() =>
      expect(rendered.runtime().center.handleAccountCenterCommand({ type: 'delete-credential', site })).rejects.toThrow(
        'metadata removal failed'
      )
    );
    expect(readSummary()).toMatchObject({ hasCredential: false, state: 'invalidated' });
    expect(authorize).toHaveBeenCalledTimes(1);
  } finally {
    Reflect.deleteProperty(globalThis.expo.modules, 'CredentialDeletion');
    if (view) await view.unmount();
    save.mockRestore();
    read.mockImplementation(savedRead);
    remove.mockImplementation(savedRemove);
  }
});

describe('credential observer lifetime', () => {
  it('keeps biometric cancellation private and never offers the unsaved account', async () => {
    mockEmptyCredentials();
    const save = jest
      .spyOn(credentialVault, 'save')
      .mockRejectedValueOnce(new Error('User canceled the authentication'));
    const { view, runtime, notify } = await renderSiteRuntime('linuxdo', async () => Response.json({}));
    try {
      await actAndWait(() =>
        expect(
          runtime().center.handleAccountCenterCommand({
            type: 'save-credential',
            site: 'linuxdo',
            account: 'PRIVATE_ACCOUNT_VALUE',
            password: 'PRIVATE_PASSWORD_VALUE'
          })
        ).rejects.toThrow('User canceled')
      );
      expect(save).toHaveBeenCalledTimes(1);
      expect(runtime().center.credentials.credentialSummaries.linuxdo.hasCredential).toBe(false);
      expect(events).toContainEqual(
        expect.objectContaining({ operation: 'save', phase: 'intent', isAuthenticationRequired: true })
      );
      expect(events).toContainEqual(
        expect.objectContaining({ operation: 'save', phase: 'finish', outcome: 'canceled' })
      );
      expect(JSON.stringify([events, notify.mock.calls])).not.toMatch(
        /PRIVATE_ACCOUNT_VALUE|PRIVATE_PASSWORD_VALUE|User canceled/
      );
    } finally {
      await view.unmount();
      save.mockRestore();
    }
  });

  function mockEmptyCredentials() {
    return jest
      .spyOn(credentialVault, 'getSummary')
      .mockImplementation(async (site) => emptyCredentialSummaries()[site]);
  }

  function pendingCredentialChange(mode: 'save' | 'delete') {
    const pending = Promise.withResolvers<void>();
    const summary = mockEmptyCredentials();
    const save = jest.spyOn(credentialVault, 'save').mockImplementation(async () => {
      await pending.promise;
      return { site: 'linuxdo', state: 'saved', hasCredential: true, protection: 'device' };
    });
    const remove = jest.spyOn(credentialVault, 'delete').mockReturnValue(pending.promise);
    const input = credentialCommand(mode, 'local-fixture');
    return { pending, summary, save, remove, input };
  }

  async function renderStrictCredentials(
    start: (
      value: ReturnType<typeof useAccountCredentialController>,
      probe: (attempt: number, type?: 'probe' | 'fill') => void
    ) => void
  ) {
    let controller!: ReturnType<typeof useAccountCredentialController>;
    let effectRuns = 0;
    const notify = jest.fn();
    const root = createRoot({ isStrictMode: true });
    const probe = (attempt: number, type: 'probe' | 'fill' = 'probe') => {
      const page = root.container.queryAll((node) => node.props.testID === 'login-webview')[0];
      if (!page || typeof page.props.onMessage !== 'function') throw new Error('Expected credential WebView');
      page.props.onMessage(credentialMessage('linuxdo', attempt, type));
    };
    function Harness({ notifyCallback }: { notifyCallback: (message: string) => void }) {
      const webViewRef = useRef<WebView>(null);
      controller = useAccountCredentialController({
        canPrepareCredentialFill: () => true,
        notify: notifyCallback,
        webViewBlockMessage: ''
      });
      useLayoutEffect(() => {
        effectRuns += 1;
        if (effectRuns === 1) start(controller, probe);
      }, []);
      return (
        <WebView
          ref={webViewRef}
          source={{ uri: LOGIN_FORM_ADAPTERS.linuxdo.loginUrl }}
          onMessage={(event) => {
            const document = webViewRef.current;
            controller.handleCredentialLoginFormMessage(event, () => document);
          }}
        />
      );
    }
    await act(async () => root.render(<Harness notifyCallback={notify} />));
    expect(effectRuns).toBe(2);
    return {
      controller: () => controller,
      notify,
      probe,
      changeNotify: (callback: (message: string) => void) =>
        act(async () => root.render(<Harness notifyCallback={callback} />)),
      unmount: () => act(async () => root.unmount())
    };
  }

  it.each(['success', 'failure', 'replaced'] as const)(
    'continues only the same credential read after StrictMode adopts its %s observation',
    async (outcome) => {
      const pending = Promise.withResolvers<Awaited<ReturnType<typeof credentialVault.readForFill>>>();
      const read = jest.spyOn(credentialVault, 'readForFill').mockReturnValueOnce(pending.promise);
      mockEmptyCredentials();
      const harness = await renderStrictCredentials((controller, probe) => {
        controller.requestWebViewCredentialFill('linuxdo');
        probe(1);
      });
      const latestNotify = jest.fn();
      try {
        expect(read).toHaveBeenCalledTimes(1);
        await harness.changeNotify(latestNotify);
        if (outcome === 'replaced') await act(async () => harness.controller().requestWebViewCredentialFill('linuxdo'));
        mockWebViewInjectJavaScript.mockClear();
        await act(async () => {
          if (outcome === 'failure') pending.reject(new Error('current credential unavailable'));
          else pending.resolve({ site: 'linuxdo', account: 'local-fixture', password: 'local-fixture', updatedAt: 1 });
        });
        if (outcome === 'success') {
          expect(mockWebViewInjectJavaScript).toHaveBeenCalledTimes(1);
          await act(async () => harness.probe(1, 'fill'));
          expect(latestNotify).toHaveBeenCalledWith('已填入保存的登录信息，请完成验证后手动提交。');
        } else if (outcome === 'failure') {
          expect(mockWebViewInjectJavaScript).not.toHaveBeenCalled();
          expect(latestNotify).toHaveBeenCalledWith('未填入登录信息：current credential unavailable');
        } else {
          expectNoCalls({ mockWebViewInjectJavaScript, latestNotify });
          expect(harness.controller().pendingCredentialFillSite).toBe('linuxdo');
        }
        expect(harness.notify).not.toHaveBeenCalled();
      } finally {
        pending.resolve(null);
        await harness.unmount();
      }
    }
  );

  it.each(['save', 'delete'] as const)(
    'settles a credential %s without notifying after its actual runtime unmounts',
    async (mode) => {
      const { pending, save, remove, input } = pendingCredentialChange(mode);
      const { view, runtime, notify } = await renderSiteRuntime('linuxdo', async () => Response.json({}));
      let command!: Promise<void>;
      let settled = false;
      try {
        await act(async () => {
          command = runtime()
            .center.handleAccountCenterCommand(input)
            .then(() => {
              settled = true;
            });
        });
        expect(save).toHaveBeenCalledTimes(mode === 'save' ? 1 : 0);
        expect(remove).toHaveBeenCalledTimes(mode === 'delete' ? 1 : 0);
        expect((mode === 'save' ? save : remove).mock.calls[0]?.[0]).toBe('linuxdo');
        expect(settled).toBe(false);
        await view.unmount();
        notify.mockClear();
        await actResolveAndWait(pending, () => command);
        expect(settled).toBe(true);
        expect(notify).not.toHaveBeenCalled();
      } finally {
        pending.resolve();
      }
    }
  );

  it.each(['save', 'delete'] as const)('preserves the other site summaries during an initial %s', async (mode) => {
    const delayed = Promise.withResolvers<void>();
    let linuxDoSaved = mode === 'delete';
    jest.spyOn(credentialVault, 'getSummary').mockImplementation(async (site) => {
      const saved = site === 'linuxdo' ? linuxDoSaved : site === 'nodeseek';
      if (site === 'nodeseek') await delayed.promise;
      return saved
        ? { site, state: 'saved', hasCredential: true, protection: 'device' }
        : emptyCredentialSummaries()[site];
    });
    jest.spyOn(credentialVault, 'save').mockImplementation(async (site) => {
      linuxDoSaved = true;
      return { site, state: 'saved', hasCredential: true, protection: 'device' };
    });
    jest.spyOn(credentialVault, 'delete').mockImplementation(async () => {
      linuxDoSaved = false;
    });
    const { view, runtime } = await renderSiteRuntime('linuxdo', async () => Response.json({}));
    try {
      await act(async () => runtime().center.handleAccountCenterCommand(credentialCommand(mode, 'fixture')));
      await act(async () => delayed.resolve());
      const current = runtime().center.credentials.credentialSummaries;
      expect(current.nodeseek.hasCredential).toBe(true);
      expect(current.linuxdo.hasCredential).toBe(mode === 'save');
    } finally {
      delayed.resolve();
      await view.unmount();
    }
  });

  it.each(['success', 'failure'] as const)(
    'ignores a late credential read %s after the actual login runtime unmounts',
    async (outcome) => {
      await saveAccountSessionSnapshot(linuxDoSnapshot());
      const pending = Promise.withResolvers<Awaited<ReturnType<typeof credentialVault.readForFill>>>();
      const read = jest.spyOn(credentialVault, 'readForFill').mockReturnValue(pending.promise);
      const summary = mockEmptyCredentials();
      const { view, runtime, notify } = await renderSiteRuntime('linuxdo', async () => Response.json({}), 'more');
      await confirmFixtureAccounts(runtime, 'linuxdo');
      try {
        await act(async () => {
          runtime().hosts.element.props.openWebLogin('linuxdo', true);
        });
        await view.findByTestId('login-webview');
        const browser = loginPage(view);
        await fireEvent(browser, 'loadEnd', { nativeEvent: { url: LOGIN_FORM_ADAPTERS.linuxdo.loginUrl } });
        await fireEvent(browser, 'message', credentialMessage('linuxdo', 1));
        expect(read).toHaveBeenCalledTimes(1);
        await view.unmount();
        notify.mockClear();
        mockWebViewInjectJavaScript.mockClear();
        const summaryReads = summary.mock.calls.length;
        await act(async () => {
          if (outcome === 'failure') pending.reject(new Error('late credential unavailable'));
          else pending.resolve({ site: 'linuxdo', account: 'local-fixture', password: 'local-fixture', updatedAt: 1 });
        });
        expectNoCalls({ notify, mockWebViewInjectJavaScript });
        expect(summary).toHaveBeenCalledTimes(summaryReads);
      } finally {
        pending.resolve(null);
      }
    }
  );
});

describe('native cookie barrier notification ownership', () => {
  function holdNextNativeBarrier() {
    const native = Promise.withResolvers<void>();
    const dispatch = jest.fn(() => native.promise);
    let reason: string | undefined;
    cookieBarrier.mockImplementationOnce((blocked, nextReason, generation, _module, parentTraceId) => {
      reason = nextReason;
      return realBarrier(blocked, nextReason, generation, { setLinuxDoCookieResponseBarrier: dispatch }, parentTraceId);
    });
    return { native, dispatch, reason: () => reason };
  }

  it('ignores a source-change barrier failure after a newer source effect replaces it', async () => {
    const current = await renderSiteRuntime('linuxdo', async () => Response.json({}));
    const held = holdNextNativeBarrier();
    try {
      await current.enabled(false);
      expect(held.dispatch).toHaveBeenCalledTimes(1);
      expect(held.reason()).toBe('source-change');
      await current.enabled(true);
      current.notify.mockClear();
      await act(async () => held.native.reject(new Error('superseded source barrier failure')));
      expect(current.notify).not.toHaveBeenCalled();
    } finally {
      held.native.resolve();
      await current.view.unmount();
    }
  });

  it.each(['closed', 'reopened'] as const)(
    'retries a failed startup release before probing when the LinuxDo surface stays %s',
    async (surface) => {
      await saveAccountSessionSnapshot(linuxDoSnapshot());
      const barrier = cookieBarrier;
      const previous = barrier.getMockImplementation()!;
      const retry = Promise.withResolvers<void>();
      const startupRelease = jest.fn();
      const probe = jest.fn(async () => linuxDoCurrentUserResponse(7, 'alice'));
      barrier.mockImplementation(async (blocked, reason, generation) => {
        if (blocked || reason !== 'startup') return;
        startupRelease(generation);
        if (startupRelease.mock.calls.length === 1) throw new Error('Native persistence unavailable');
        await retry.promise;
      });
      const current = await renderSiteRuntime('linuxdo', probe);
      try {
        expect(startupRelease).toHaveBeenCalledTimes(1);
        const { pending: refresh } = await actStart(() =>
          current.runtime().center.handleAccountCenterCommand({ type: 'refresh' })
        );
        expect(startupRelease).toHaveBeenCalledTimes(2);
        expect(startupRelease.mock.calls[1]).toEqual(startupRelease.mock.calls[0]);
        expect(probe).not.toHaveBeenCalled();
        if (surface === 'reopened') {
          await act(async () => current.runtime().hosts.showLinuxDoVerification('登录'));
          expect(await current.view.findByTestId('login-webview')).toBeTruthy();
          await actRejectAndWait(retry, () => refresh, new Error('Superseded release failed'));
          expect(probe).not.toHaveBeenCalled();
          expect(barrier.mock.calls.at(-1)?.slice(0, 2)).toEqual([true, 'surface-open']);
          expect(startupRelease).toHaveBeenCalledTimes(2);
        } else {
          await actResolveAndWait(retry, () => refresh);
          expect(probe).toHaveBeenCalledTimes(1);
          await act(async () => current.runtime().center.handleAccountCenterCommand({ type: 'refresh' }));
          expect(probe).toHaveBeenCalledTimes(2);
          expect(startupRelease).toHaveBeenCalledTimes(2);
        }
      } finally {
        retry.resolve();
        barrier.mockImplementation(previous);
        await current.view.unmount();
      }
    }
  );

  it('records a failed startup barrier and notifies only the latest callback without repeating the barrier', async () => {
    const barrier = holdNextNativeBarrier();
    const current = await renderSiteRuntime('linuxdo', async () => Response.json({}));
    const calls = cookieBarrier.mock.calls.length;
    const nextNotify = jest.fn();
    try {
      await current.changeNotify(nextNotify);
      expect(cookieBarrier).toHaveBeenCalledTimes(calls);
      current.notify.mockClear();
      await act(async () => barrier.native.reject(new Error('current callback barrier failure')));
      expect(nextNotify).toHaveBeenCalledTimes(1);
      expect(nextNotify).toHaveBeenCalledWith('登录会话交接未完成，请刷新账号页面重试。');
      expect(current.notify).not.toHaveBeenCalled();
      expect(events.filter((event) => event.operation === 'cookie-barrier' && event.phase === 'finish')).toEqual([
        expect.objectContaining({ outcome: 'failure', cookieBarrierReason: 'startup' })
      ]);
    } finally {
      barrier.native.resolve();
      await current.view.unmount();
    }
  });
});

function nodeImageControls(key: AccountRuntime['center']['nodeImage']['key']) {
  const settings = createEmptyReaderData().settings;
  const theme = createTheme(settings);
  return (
    <ReaderStyleProvider value={{ settings: resolveReaderStyleSettings(settings), theme }}>
      <NodeSeekServicesPanel
        theme={theme}
        apiKeyAuthorized={key.authorized}
        apiKeyBusy={key.busy}
        apiKeySaved={key.saved}
        recoveryThreshold={1}
        onAuthorizeApiKey={key.authorize}
        onClearApiKey={key.clear}
        onRecoveryThresholdChange={() => undefined}
        onSaveApiKey={key.save}
      />
    </ReaderStyleProvider>
  );
}

function mockNodeImageKey(kind: 'verified' | 'legacy') {
  defaultStorageRead.mockImplementation(async (key: string) => {
    if (key !== 'nodeimage-api-key') return null;
    return kind === 'legacy'
      ? 'synthetic-retained-key'
      : JSON.stringify({
          version: 1,
          apiKey: 'synthetic-retained-key',
          ownership: { kind: 'verified', identityKey: 'nodeseek:42' }
        });
  });
}

it.each(['verified', 'legacy'] as const)(
  'keeps the NodeImage authorization indicator scoped to the current account for a %s local key',
  async (kind) => {
    await saveNodeSeekAccount();
    mockNodeImageKey(kind);
    let member: { id: number; name: string } | null = { id: 42, name: 'alice' };
    const hook = await renderRuntime(
      async () =>
        new Response(
          member
            ? `<html><a class="Username" href="/space/${member.id}">${member.name}</a></html>`
            : '<html><head><meta name="nodeseekAccountState" content="anonymous"></head></html>'
        ),
      ['nodeseek']
    );
    await confirmFixtureAccounts(() => hook.result.current, 'nodeseek');
    await waitForState(() => expect(hook.result.current.center.nodeImage.key.saved).toBe(true));
    const panel = () => nodeImageControls(hook.result.current.center.nodeImage.key);
    const view = await render(panel());
    const label = (authorized: boolean) => `NodeImage 授权，${authorized ? '已授权' : '未授权'}`;
    const initialAuthorization = kind === 'verified';
    expect(view.getByLabelText(label(initialAuthorization))).toBeTruthy();
    await fireEvent.press(view.getByLabelText(label(initialAuthorization)));

    for (const next of [{ id: 57, name: 'bob' }, { id: 42, name: 'alice' }, null]) {
      member = next;
      await actAndWait(() =>
        expect(hook.result.current.read.reconcileAccountStatus('nodeseek')).resolves.toMatchObject({
          status: next ? 'changed' : 'anonymous'
        })
      );
      expect(hook.result.current.read.accountSessionViewModels.nodeseek.currentUser?.id).toBe(
        next ? String(next.id) : undefined
      );
      await view.rerender(panel());
      const authorized = kind === 'verified' && next?.id === 42;
      expect(view.getByLabelText(label(authorized))).toBeTruthy();
      expect(view.queryByLabelText(label(!authorized))).toBeNull();
      expect(view.getByLabelText('清除 Key')).toBeTruthy();
      if (!authorized) await expect(hook.result.current.write.ensureNodeImageApiKey()).resolves.toBeNull();
    }
    expect(SecureStore.deleteItemAsync).not.toHaveBeenCalled();
  }
);

function accountIdentityFixture(site: SessionSite) {
  const id = site === 'nodeseek' ? '42' : site === 'linuxdo' ? 'alice' : '7';
  const username = site === 'yaohuo' ? '火友' : 'alice';
  const response = () =>
    new Response(
      site === 'linuxdo'
        ? JSON.stringify({ current_user: { id, username } })
        : site === 'nodeseek'
          ? `<html><a class="Username" href="/space/${id}">${username}</a></html>`
          : `<div class="top2"><a href="/myfile.aspx">我的地盘</a><a href="/bbs/userinfo.aspx?touserid=${id}">${username}</a><a href="/bbs/book_list_search.aspx">帖子</a><a href="/bbs/messagelist.aspx">信箱</a></div>`
    );
  return { id, username, response, snapshot: checkedAccountSnapshot(site, testForumUser(site, id, username)) };
}

async function seedAnonymousAccount(site: SessionSite) {
  const snapshot = testAccountSnapshot(site, 'none');
  await saveAccountSessionSnapshot(snapshot);
}

async function startAuthorization(
  { runtime, view }: Pick<Awaited<ReturnType<typeof renderSiteRuntime>>, 'runtime' | 'view'>,
  entry: SessionSite | 'nodeimage' | 'linuxdo-credit'
) {
  await act(async () => {
    if (entry === 'nodeimage') runtime().center.nodeImage.key.authorize();
    else if (entry === 'linuxdo-credit') runtime().center.linuxDoCredit.open();
    else await runtime().center.handleAccountCenterCommand({ type: 'open-login', site: entry });
  });
  await waitFor(() =>
    expect(view.getByTestId(entry === 'linuxdo' ? 'unified-login-header' : 'login-webview')).toBeTruthy()
  );
}

it.each([
  ['nodeseek', 'opening'],
  ['linuxdo', 'opening'],
  ['yaohuo', 'opening'],
  ['nodeimage', 'opening'],
  ['linuxdo-credit', 'opening'],
  ['linuxdo', 'an unconfirmed check']
] as const)(
  'recovers an interrupted %s handoff after %s before allowing private access on restart',
  async (entry, pointOfInterruption) => {
    const site = entry === 'nodeimage' ? 'nodeseek' : entry === 'linuxdo-credit' ? 'linuxdo' : entry;
    const { id, response, snapshot } = accountIdentityFixture(site);
    await saveAccountSessionSnapshot(snapshot);
    const first = await renderSiteRuntime(site, async () => response(), entry === 'linuxdo-credit' ? 'more' : 'topic');
    await confirmFixtureAccounts(first.runtime, site);
    await startAuthorization(first, entry);
    if (pointOfInterruption === 'an unconfirmed check') {
      await enterUnifiedSiteLoginWebView(first.view);
      await fireEvent.press(first.view.getByTestId('site-login-webview-check-button'));
      await first.view.findByText(/当前登录账号仍为/);
    }
    expect(JSON.parse((await AsyncStorage.getItem(`account-session.v1.${site}`))!)).toMatchObject({
      handoffPending: true,
      identity: { id }
    });
    await first.view.unmount();
    appQueryClient.clear();

    const check = Promise.withResolvers<Response>();
    const fetcher = jest.fn(() => check.promise);
    const second = await renderSiteRuntime(site, fetcher);
    try {
      await waitForState(() => expect(fetcher).toHaveBeenCalledTimes(1));
      expect(second.runtime().read.accountSessionViewModels[site].currentUser?.id).toBe(id);
      expect(canReadNotifications(second.runtime(), site, id)).toBe(false);
      expect(second.runtime().read.readGateway.getReadPlan(site, 'account-data').state).toBe('blocked');
      await act(async () => check.resolve(response()));
      await waitFor(() => expect(canReadNotifications(second.runtime(), site, id)).toBe(true));
      expect(second.runtime().read.forumSessionEpochs[site]).toBe(0);
      expect(JSON.parse((await AsyncStorage.getItem(`account-session.v1.${site}`))!).handoffPending).toBeUndefined();
      await second.enabled(false);
      await second.enabled(true);
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(canReadNotifications(second.runtime(), site, id)).toBe(true);
      await second.view.unmount();
      appQueryClient.clear();
      const third = await renderSiteRuntime(site, fetcher);
      expect(canReadNotifications(third.runtime(), site, id)).toBe(false);
      expect(third.runtime().read.accountSessionViewModels[site].restoredAccountPending).toBe(true);
      expect(fetcher).toHaveBeenCalledTimes(1);
      await third.view.unmount();
    } finally {
      await second.view.unmount();
    }
  }
);

it.each(['nodeseek', 'linuxdo', 'yaohuo', 'nodeimage'] as const)(
  'keeps an interrupted %s authorization pending after source re-enable until its account is reconciled',
  async (entry) => {
    const site = entry === 'nodeimage' ? 'nodeseek' : entry;
    const { id, response, snapshot } = accountIdentityFixture(site);
    await saveAccountSessionSnapshot(snapshot);
    const fetcher = jest.fn(async () => response());
    const { view, runtime, enabled } = await renderSiteRuntime(site, fetcher);
    await confirmFixtureAccounts(runtime, site);
    const ticket = await runtime().write.ensureWritableSession(site);
    await startAuthorization({ view, runtime }, entry);
    const previousProbes = fetcher.mock.calls.length;
    expect(canReadNotifications(runtime(), site, id)).toBe(false);
    await enabled(false);
    await enabled(true);
    expect(fetcher).toHaveBeenCalledTimes(previousProbes);
    expect(canReadNotifications(runtime(), site, id)).toBe(false);
    expectAccountBlocked(runtime(), site, 'identity-pending');

    await act(async () => runtime().center.handleAccountCenterCommand({ type: 'refresh' }));
    await waitFor(() => expect(canReadNotifications(runtime(), site, id)).toBe(true));
    expect(runtime().write.isWritableSessionTicketCurrent(ticket)).toBe(false);
    await expect(runtime().write.ensureWritableSession(site)).resolves.toMatchObject({
      identityKey: ticket.identityKey
    });
    expect(runtime().read.accountSessionViewModels[site].currentUser?.id).toBe(id);
    expect(fetcher).toHaveBeenCalledTimes(previousProbes + 1);
  }
);

it.each(['same', 'changed', 'anonymous', 'storage-failed'] as const)(
  'retains an interrupted identity on an unknown recovery and explicitly settles %s without replaying authorization',
  async (outcome) => {
    await saveAccountSessionSnapshot(linuxDoSnapshot());
    await markAccountSessionHandoffPending('linuxdo');
    let recover = false;
    const fetcher = jest.fn(async () => {
      if (!recover) throw new Error('account unavailable');
      return Response.json({
        current_user:
          outcome === 'anonymous'
            ? null
            : { id: outcome === 'changed' ? 'bob' : 'alice', username: outcome === 'changed' ? 'bob' : 'alice' }
      });
    });
    const { runtime } = await renderSiteRuntime('linuxdo', fetcher);
    await waitFor(() => expect(runtime().read.accountSessionViewModels.linuxdo.lastError).toBeTruthy());
    expect(runtime().read.accountSessionViewModels.linuxdo.currentUser?.id).toBe('alice');
    expect(canReadNotifications(runtime(), 'linuxdo', 'alice')).toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(mockWebViewLoads).toEqual([]);
    recover = true;
    const write = jest.spyOn(AsyncStorage, 'setItem');
    const originalWrite = write.getMockImplementation()!;
    if (outcome === 'storage-failed')
      write.mockImplementation(async (key, value) => {
        if (key === 'account-session.v1.linuxdo' && !JSON.parse(value).handoffPending)
          throw new Error('disk unavailable');
        return originalWrite(key, value);
      });
    await act(async () => runtime().center.handleAccountCenterCommand({ type: 'refresh' }));
    expect(fetcher).toHaveBeenCalledTimes(2);
    if (outcome === 'storage-failed') {
      expect(runtime().read.accountSessionViewModels.linuxdo).toMatchObject({
        identityTrust: 'unknown',
        hasConfirmedAccount: false
      });
      expect(canReadNotifications(runtime(), 'linuxdo', 'alice')).toBe(false);
      expect(JSON.parse((await AsyncStorage.getItem('account-session.v1.linuxdo'))!).handoffPending).toBe(true);
    } else {
      expect(runtime().read.forumSessionEpochs.linuxdo).toBe(outcome === 'same' ? 0 : 1);
      expect(canReadNotifications(runtime(), 'linuxdo', outcome === 'changed' ? 'bob' : 'alice')).toBe(
        outcome !== 'anonymous'
      );
      expect(JSON.parse((await AsyncStorage.getItem('account-session.v1.linuxdo'))!).handoffPending).toBeUndefined();
    }
  }
);

it.each(['nodeseek', 'linuxdo', 'yaohuo'] as const)(
  'blocks %s native clear while its handoff marker is pending or failed',
  async (site) => {
    const { id, snapshot } = accountIdentityFixture(site);
    await saveAccountSessionSnapshot(snapshot);
    const nativeClear = mockNativeClear();
    const fetcher = jest.fn(async () => new Response('', { status: 401 }));
    const first = await renderSiteRuntime(site, fetcher);
    const marker = Promise.withResolvers<void>();
    const write = jest.spyOn(AsyncStorage, 'setItem').mockReturnValueOnce(marker.promise);
    try {
      await openLogin(first.runtime(), site);
      await waitFor(() => expect(write).toHaveBeenCalled());
      expect(first.view.queryByLabelText('清除登录')).toBeNull();
      const triggerClear = () => {
        const { loginClear, customLogin } = first.runtime().hosts.element.props;
        if (site === 'linuxdo') return loginClear.clearLinuxDoCookie();
        if (site === 'nodeseek') return loginClear.clearLogin();
        customLogin?.onSiteLoginWebViewClearLogin();
        return Promise.resolve();
      };
      const { pending: pendingClear } = await actStart(triggerClear);
      expect(nativeClear).not.toHaveBeenCalled();
      await actRejectAndWait(marker, () => pendingClear.catch(() => undefined), new Error('disk unavailable'));
      expect(first.notify).toHaveBeenCalledWith('登录会话保存失败，请关闭后重试');
      expect(first.view.queryByLabelText('清除登录')).toBeNull();
      await actAndWait(() => triggerClear().catch(() => undefined));
      expect(nativeClear).not.toHaveBeenCalled();

      await first.view.unmount();
      appQueryClient.clear();
      expect(canReadNotifications(first.runtime(), site, id)).toBe(false);
      const restarted = await renderSiteRuntime(site, fetcher);
      try {
        expect(canReadNotifications(restarted.runtime(), site, id)).toBe(false);
        expect(restarted.runtime().read.accountSessionViewModels[site].restoredAccountPending).toBe(true);
        expect(fetcher).not.toHaveBeenCalled();
      } finally {
        await restarted.view.unmount();
      }
    } finally {
      marker.resolve();
      write.mockRestore();
      await first.view.unmount();
    }
  }
);

it('releases a saved-login fill when its handoff marker fails and allows a fresh attempt after reopening', async () => {
  const site = 'nodeseek';
  const first = await renderSiteRuntime(site, async () => new Response('', { status: 401 }));
  const { marker, mark } = pendingHandoff();
  const readPending = Promise.withResolvers<Awaited<ReturnType<typeof credentialVault.readForFill>>>();
  const read = jest.spyOn(credentialVault, 'readForFill').mockReturnValueOnce(readPending.promise);
  const fill = () => first.runtime().center.handleAccountCenterCommand({ type: 'open-login-with-fill', site });
  try {
    await act(fill);
    expect(first.runtime().center.credentials.pendingCredentialFillSite).toBe(site);
    await act(async () => marker.reject(new Error('storage unavailable')));
    expect(first.notify).toHaveBeenCalledWith('登录会话保存失败，请关闭后重试');
    expect(first.runtime().center.credentials.pendingCredentialFillSite).toBeNull();
    await act(fill);
    expect(first.runtime().center.credentials.pendingCredentialFillSite).toBeNull();
    await act(async () => first.runtime().hosts.closePanels());
    await act(fill);
    expect(first.runtime().center.credentials.pendingCredentialFillSite).toBe(site);
    await waitFor(() => expect(first.view.getByTestId('custom-login-form-view')).toBeTruthy());
    await act(async () => readPending.resolve(null));
  } finally {
    marker.resolve();
    readPending.resolve(null);
    mark.mockRestore();
    read.mockRestore();
    await first.view.unmount();
  }
});

it('recovers a new login after clearing the account in the still-open login page', async () => {
  const site = 'nodeseek';
  await saveNodeSeekAccount();
  const nativeClear = mockNativeClear();
  const first = await renderSiteRuntime(site, async () => new Response('', { status: 401 }));
  try {
    await openLogin(first.runtime(), site);
    await enterUnifiedSiteLoginWebView(first.view);
    await waitFor(() => expect(loginPage(first.view)).toBeTruthy());
    await fireEvent.press(first.view.getByLabelText('清除登录'));
    await waitFor(async () => {
      expect(JSON.parse((await AsyncStorage.getItem(`account-session.v1.${site}`))!)).toMatchObject({
        state: 'anonymous',
        handoffPending: true
      });
    });
    expect(nativeClear).toHaveBeenCalledTimes(1);
    expect(loginPage(first.view)).toBeTruthy();
  } finally {
    await first.view.unmount();
  }

  appQueryClient.clear();
  const fetcher = jest.fn(async () => new Response('<html><a class="Username" href="/space/84">bob</a></html>'));
  const restarted = await renderSiteRuntime(site, fetcher);
  try {
    await waitFor(() => expect(canReadNotifications(restarted.runtime(), site, '84')).toBe(true));
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(JSON.parse((await AsyncStorage.getItem(`account-session.v1.${site}`))!)).toMatchObject({
      state: 'authenticated',
      identity: { id: '84' }
    });
    expect(JSON.parse((await AsyncStorage.getItem(`account-session.v1.${site}`))!)).not.toHaveProperty(
      'handoffPending'
    );
  } finally {
    await restarted.view.unmount();
  }
});

it('does not reuse a closed login marker failure for the next dedicated reading surface', async () => {
  jest.useFakeTimers();
  await saveAccountSessionSnapshot(linuxDoSnapshot());
  const { view, runtime } = await renderSiteRuntime('linuxdo', async () => Response.json({ current_user: null }));
  await confirmFixtureAccounts(runtime, 'linuxdo');
  jest.spyOn(AsyncStorage, 'setItem').mockRejectedValueOnce(new Error('disk unavailable'));
  await openLogin(runtime(), 'linuxdo');
  expect(view.getByText('登录会话保存失败，请关闭后重试')).toBeTruthy();
  await pressLabels(view, '关闭');
  await advanceAccountTime(450);
  await actAndWait(() =>
    runtime().hosts.showLinuxDoVerification('读取需要验证', currentReadRecovery(['next-reading']))
  );
  await advanceAccountTime(100);
  expect(loginPage(view)).toBeTruthy();
});

function pendingAccountSave() {
  const marker = Promise.withResolvers<void>();
  const write = jest.spyOn(AsyncStorage, 'setItem').mockClear();
  const persist = write.getMockImplementation()!;
  write.mockImplementationOnce(async (key, value) => {
    await marker.promise;
    await persist(key, value);
  });
  return { marker, write };
}

async function openNodeSeekAwaitingMarker() {
  await saveNodeSeekAccount();
  const { response } = accountIdentityFixture('nodeseek');
  const { view, runtime, notify } = await renderSiteRuntime('nodeseek', async () => response());
  await confirmFixtureAccounts(runtime, 'nodeseek');
  const { marker, write } = pendingAccountSave();
  await openLogin(runtime(), 'nodeseek');
  await waitFor(() => expect(write).toHaveBeenCalled());
  return { view, runtime, notify, marker, write };
}

it('ends a stalled login marker read, allowing the same site to proceed without a late write', async () => {
  const { response } = accountIdentityFixture('nodeseek');
  const { view, runtime } = await renderSiteRuntime('nodeseek', async () => response());
  const write = jest.spyOn(AsyncStorage, 'setItem').mockRejectedValueOnce(new Error('storage full'));
  await actAndWait(() => runtime().read.reconcileAccountStatus('nodeseek'));
  expect(canReadNotifications(runtime(), 'nodeseek', '42')).toBe(true);
  write.mockClear();
  jest.useFakeTimers();
  const held = Promise.withResolvers<string | null>();
  const read = jest.spyOn(AsyncStorage, 'getItem').mockReturnValueOnce(held.promise);
  try {
    await openLogin(runtime(), 'nodeseek');
    expect(read).toHaveBeenLastCalledWith('account-session.v1.nodeseek');
    await advanceAccountTime(5_001);
    expect(view.getByText('登录会话保存失败，请关闭后重试')).toBeTruthy();
    expect(canReadNotifications(runtime(), 'nodeseek', '42')).toBe(false);
    await expect(accountSessionStore.loadAccountSessionSnapshot('nodeseek')).resolves.toBeNull();
    await act(async () => held.resolve(null));
    expect(write).not.toHaveBeenCalled();
    await pressLabels(view, '关闭');
    await openLogin(runtime(), 'nodeseek');
    expect(await view.findByTestId('custom-login-account-input')).toBeTruthy();
  } finally {
    await act(async () => held.resolve(null));
    await view.unmount();
  }
});

it('ends the login wait but keeps later writes behind a stalled marker until its actual settlement', async () => {
  jest.useFakeTimers();
  const { view, runtime, marker, write } = await openNodeSeekAwaitingMarker();
  try {
    const expired = expect(saveAccountSessionSnapshot(testAccountSnapshot('nodeseek', 'none'))).rejects.toThrow();
    await advanceAccountTime(5_001);
    await expired;
    expect(view.getByText(/登录交接记录仍在保存/)).toBeTruthy();
    expect(view.queryByTestId('custom-login-account-input')).toBeNull();
    expect(canReadNotifications(runtime(), 'nodeseek', '42')).toBe(false);
    const same = saveAccountSessionSnapshot(testAccountSnapshot('nodeseek', 'none'), {
      isCurrent: () => true,
      completeHandoff: true
    });
    await saveAccountSessionSnapshot(testAccountSnapshot('yaohuo', 'none'));
    expect(write.mock.calls.map(([key]) => key)).toEqual(['account-session.v1.nodeseek', 'account-session.v1.yaohuo']);
    await actResolveAndWait(marker, () => same);
    expect(write).toHaveBeenCalledTimes(3);
    const saved = await accountSessionStore.loadAccountSessionSnapshot('nodeseek');
    expect(saved?.status).toBe('anonymous');
    expect(saved?.handoffPending).toBeUndefined();
    expect(view.queryByTestId('custom-login-account-input')).toBeNull();
    expect(canReadNotifications(runtime(), 'nodeseek', '42')).toBe(false);
  } finally {
    await act(async () => marker.resolve());
    await view.unmount();
  }
});

it('does not mount a login document until its durable marker is saved and preserves the account if saving fails', async () => {
  const { view, runtime, notify, marker } = await openNodeSeekAwaitingMarker();
  expect(view.queryByTestId('login-webview')).toBeNull();
  expect(canReadNotifications(runtime(), 'nodeseek', '42')).toBe(false);
  await act(async () => marker.reject(new Error('disk unavailable')));
  expect(view.queryByTestId('login-webview')).toBeNull();
  expect(view.getByText('登录会话保存失败，请关闭后重试')).toBeTruthy();
  expect(notify).toHaveBeenCalledWith('登录会话保存失败，请关闭后重试');
  expect(runtime().read.accountSessionViewModels.nodeseek.currentUser?.id).toBe('42');
});

it('continues the same visible surface with a pending durable marker in StrictMode', async () => {
  const { marker, mark } = pendingHandoff();
  const current = await renderStrictSiteRuntime('nodeseek');
  try {
    expect(mark).toHaveBeenCalledTimes(1);
    expect(current.runtime().hosts.surfaces.nodeseek).toBe(true);
    expect(current.runtime().hosts.element.props.authSurfaceBlockMessages?.nodeseek).toBe('正在保存登录交接状态…');
    expect(mockWebViewLoads).toEqual([]);

    await act(async () => marker.resolve());

    expect(current.runtime().hosts.surfaces.nodeseek).toBe(true);
    expect(current.runtime().hosts.element.props.authSurfaceBlockMessages?.nodeseek).toBe('');
    expect(mockWebViewLoads).toContain('https://www.nodeseek.com');
    expect(mark).toHaveBeenCalledTimes(1);
  } finally {
    marker.resolve();
    await current.unmount();
  }
});

it('ignores a failed older marker while the next login waits for its own durable marker', async () => {
  const oldMarker = Promise.withResolvers<void>();
  const newMarker = Promise.withResolvers<void>();
  const mark = jest
    .spyOn(AsyncStorage, 'setItem')
    .mockClear()
    .mockReturnValueOnce(oldMarker.promise)
    .mockReturnValueOnce(newMarker.promise);
  const current = await renderStrictSiteRuntime('nodeseek');
  try {
    await act(async () => {
      current.runtime().hosts.closePanels();
      await current
        .runtime()
        .hosts.requestReadVerification('nodeseek', undefined, currentReadRecovery(['replacement']));
    });
    current.notify.mockClear();
    expect(mark).toHaveBeenCalledTimes(1);
    await act(async () => oldMarker.reject(new Error('replaced marker write failed')));
    expect(current.notify).not.toHaveBeenCalled();
    expect(current.runtime().hosts.element.props.authSurfaceBlockMessages?.nodeseek).toBe('正在保存登录交接状态…');

    await act(async () => newMarker.reject(new Error('current marker write failed')));
    expect(current.notify).toHaveBeenCalledTimes(1);
    expect(current.notify).toHaveBeenCalledWith('登录会话保存失败，请关闭后重试');
    expect(mark).toHaveBeenCalledTimes(2);
  } finally {
    oldMarker.resolve();
    newMarker.resolve();
    await current.unmount();
  }
});

it.each(['retained', 'replaced'] as const)(
  'dispatches only the current %s cookie preparation for a restored surface in StrictMode',
  async (mode) => {
    const { marker, mark } = pendingHandoff();
    const barrierCallsBefore = cookieBarrier.mock.calls.length;
    const current = await renderStrictSiteRuntime('linuxdo');
    try {
      if (mode === 'replaced') await openLogin(current.runtime(), 'linuxdo');
      const surfaceOpenings = () =>
        cookieBarrier.mock.calls.slice(barrierCallsBefore).filter(([, reason]) => reason === 'surface-open');
      expect(surfaceOpenings()).toHaveLength(0);
      await act(async () => marker.resolve());
      await waitFor(() => {
        if (mode === 'retained') expect(mockWebViewLoads).toContain('https://linux.do/latest');
        else expect(surfaceOpenings()).toHaveLength(1);
      });

      const openings = surfaceOpenings();
      expect(openings).toHaveLength(1);
      expect(openings[0]?.slice(0, 3)).toEqual([true, 'surface-open', 1]);
      expect(current.runtime().hosts.surfaces.linuxdo).toBe(true);
      expect(mark).toHaveBeenCalledTimes(1);
    } finally {
      marker.resolve();
      await current.unmount();
    }
  }
);

function expectStaleClear(site: SessionSite) {
  expect(events.filter((event) => event.operation === 'clear' && event.phase === 'finish')).toEqual([
    expect.objectContaining({ source: site, outcome: 'stale' })
  ]);
}

it('keeps the linux.do WebView retired during an explicit clear and offers a reopen after failure', async () => {
  jest.useFakeTimers();
  const pending = Promise.withResolvers<boolean>();
  const clear = mockNativeClear(() => pending.promise);
  const { view, runtime } = await renderSiteRuntime('linuxdo', async () =>
    accountIdentityFixture('linuxdo').response()
  );
  await openSiteLogin(runtime(), view, 'linuxdo');
  await pressLabels(view, '清除登录');
  await waitFor(() => expect(clear).toHaveBeenCalledTimes(1));
  await advanceAccountTime(100);
  expect(view.queryByTestId('login-webview', hiddenPages)).toBeNull();
  await act(async () => pending.reject(new Error('本机清除失败')));
  expect(await view.findByLabelText('刷新页面')).toBeTruthy();
  expect(view.queryByTestId('login-webview', hiddenPages)).toBeNull();
});

function mockExplicitClear(clear: () => Promise<void>) {
  const previous = cookieBarrier.getMockImplementation()!;
  cookieBarrier.mockImplementation((blocked, reason, ...args) =>
    reason === 'explicit-clear' ? clear() : previous(blocked, reason, ...args)
  );
  return () => cookieBarrier.mockImplementation(previous);
}

it('ignores an older clear failure while a reopened login page is clearing', async () => {
  const previousClear = Promise.withResolvers<void>();
  const nextClear = Promise.withResolvers<void>();
  const explicitClear = jest
    .fn<Promise<void>, []>()
    .mockReturnValueOnce(previousClear.promise)
    .mockReturnValueOnce(nextClear.promise);
  const restoreBarrier = mockExplicitClear(explicitClear);
  const nativeClear = mockNativeClear();
  const { view, runtime, notify } = await renderSiteRuntime('linuxdo', async () =>
    accountIdentityFixture('linuxdo').response()
  );
  const open = async () => {
    await openSiteLogin(runtime(), view, 'linuxdo');
  };
  try {
    await open();
    await pressLabels(view, '清除登录');
    await waitFor(() => expect(explicitClear).toHaveBeenCalledTimes(1));
    await fireEvent.press(view.getByTestId('unified-login-close'));
    await open();
    await pressLabels(view, '清除登录');
    await waitFor(() => expect(explicitClear).toHaveBeenCalledTimes(2));

    await act(async () => previousClear.reject(new Error('expired clear fixture')));
    expect(notify).not.toHaveBeenCalledWith(expect.stringContaining('expired clear fixture'));
    expect(view.getByText('正在清除登录状态…')).toBeTruthy();
    expect(view.getByLabelText('清除登录')).toBeDisabled();
    expect(view.queryByTestId('login-webview')).toBeNull();

    await act(async () => nextClear.resolve());
    expect(await view.findByTestId('login-webview')).toBeTruthy();
    expect(nativeClear).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => {
      previousClear.resolve();
      nextClear.resolve();
    });
    await view.unmount();
    restoreBarrier();
  }
});

it('retires a pending cookie clear when backing out of the original-site login', async () => {
  const pending = Promise.withResolvers<void>();
  const restoreBarrier = mockExplicitClear(() => pending.promise);
  const nativeClear = mockNativeClear();
  const { view, runtime } = await renderSiteRuntime('linuxdo', async () =>
    accountIdentityFixture('linuxdo').response()
  );
  try {
    await openSiteLogin(runtime(), view, 'linuxdo');
    await pressLabels(view, '清除登录');
    await waitFor(() => expect(cookieBarrier).toHaveBeenCalledWith(true, 'explicit-clear'));
    await fireEvent.press(view.getByTestId('unified-login-back'));
    await enterUnifiedSiteLoginWebView(view);
    const reopenedWebView = loginPage(view);

    await act(async () => pending.resolve());
    expect(nativeClear).not.toHaveBeenCalled();
    expect(loginPage(view) === reopenedWebView).toBe(true);
  } finally {
    await act(async () => pending.resolve());
    await view.unmount();
    restoreBarrier();
  }
});

async function confirmAccountBeforeClearSettles(
  runtime: () => AccountRuntime,
  site: 'linuxdo' | 'nodeseek' | 'yaohuo',
  settleClear: () => void
) {
  const previousVerification = runtime().read.accountSessionViewModels[site].lastVerifiedAt;
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
  try {
    await act(async () => {
      await runtime().read.reconcileAccountStatus(site);
      await jest.advanceTimersByTimeAsync(0);
    });
    await waitFor(() =>
      expect(runtime().read.accountSessionViewModels[site].lastVerifiedAt).not.toBe(previousVerification)
    );
    await act(async () => {
      settleClear();
      await jest.advanceTimersByTimeAsync(0);
    });
  } finally {
    jest.useRealTimers();
  }
}

it('confirms the same Yaohuo account after clearing it and signing in again in the open browser', async () => {
  const site = 'yaohuo';
  const { id, response, snapshot } = accountIdentityFixture(site);
  await saveAccountSessionSnapshot(snapshot);
  const nativeClear = mockNativeClear();
  const { view, runtime } = await renderSiteRuntime(site, async () => response());
  await openSiteLogin(runtime(), view, site);
  await pressLabels(view, '清除登录');
  await waitFor(() => expect(runtime().read.accountSessionViewModels[site].isLoggedIn).toBe(false));
  expect(nativeClear).toHaveBeenCalledTimes(1);

  await fireEvent.press(await view.findByLabelText('检测登录'));
  await waitFor(() => expect(view.queryByTestId('unified-login-site-webview')).toBeNull());
  expect(runtime().read.accountSessionViewModels[site]).toMatchObject({ currentUser: { id }, isLoggedIn: true });
});

it('supersedes a LinuxDo clear while its native cookie barrier is pending', async () => {
  const { id, response } = accountIdentityFixture('linuxdo');
  await saveAccountSessionSnapshot(linuxDoSnapshot());
  const fetcher = mockFetcher(async () => response());
  const nativeClear = mockNativeClear();
  const { view, runtime } = await renderSiteRuntime('linuxdo', fetcher);
  await confirmFixtureAccounts(runtime, 'linuxdo');
  await openSiteLogin(runtime(), view, 'linuxdo');
  const barrier = Promise.withResolvers<void>();
  const restoreBarrier = mockExplicitClear(() => barrier.promise);
  try {
    await pressLabels(view, '清除登录');
    await waitFor(() => expect(cookieBarrier).toHaveBeenCalledWith(true, 'explicit-clear'));
    await confirmAccountBeforeClearSettles(runtime, 'linuxdo', () => barrier.resolve());
    await waitFor(() => expectStaleClear('linuxdo'));
    expect(nativeClear).not.toHaveBeenCalled();
    expect(runtime().read.accountSessionViewModels.linuxdo).toMatchObject({ currentUser: { id }, isLoggedIn: true });
  } finally {
    barrier.resolve();
    restoreBarrier();
  }
});

it.each(['pending', 'failed', 'unknown', 'reopened'] as const)(
  'reconciles a closed Yaohuo page before issuing write access after a %s account check',
  async (previousCheck) => {
    await saveAccountSessionSnapshot(yaohuoSnapshot());
    const { response } = accountIdentityFixture('yaohuo');
    const pending = Promise.withResolvers<Response>();
    const fetcher = mockFetcher()
      .mockImplementationOnce(() =>
        previousCheck === 'pending' || previousCheck === 'reopened'
          ? pending.promise
          : Promise.reject(new Error('网络暂时不可用'))
      )
      .mockImplementation(async () => {
        if (previousCheck === 'unknown') throw new Error('网络暂时不可用');
        return response();
      });
    const { view, runtime } = await renderSiteRuntime('yaohuo', fetcher);
    await confirmFixtureAccounts(runtime, 'yaohuo');
    await openSiteLogin(runtime(), view, 'yaohuo');
    await pressLabels(view, '关闭');
    await waitForState(() => expect(fetcher).toHaveBeenCalledTimes(1));
    expect(runtime().hosts.surfaces.yaohuo).toBe(false);
    expect(canReadNotifications(runtime(), 'yaohuo', '7')).toBe(false);
    if (previousCheck === 'failed' || previousCheck === 'unknown')
      await waitFor(() =>
        expect(
          events.some(
            (event) =>
              event.operation === 'account-reconcile' && event.phase === 'finish' && event.outcome === 'failure'
          )
        ).toBe(true)
      );
    let access!: ReturnType<AccountRuntime['write']['ensureWritableSession']>;
    await act(async () => {
      access = runtime().write.ensureWritableSession('yaohuo');
      if (previousCheck === 'reopened')
        await runtime().center.handleAccountCenterCommand({ type: 'open-login', site: 'yaohuo' });
      if (previousCheck === 'pending' || previousCheck === 'reopened') pending.resolve(response());
      if (previousCheck === 'unknown' || previousCheck === 'reopened')
        await expect(access).rejects.toMatchObject({
          reason: previousCheck === 'unknown' ? 'identity_unavailable' : 'stale'
        });
      else await expect(access).resolves.toMatchObject({ source: 'yaohuo', identityKey: 'yaohuo:7' });
    });
    expect(fetcher).toHaveBeenCalledTimes(previousCheck === 'pending' || previousCheck === 'reopened' ? 1 : 2);
    expect(canReadNotifications(runtime(), 'yaohuo', '7')).toBe(
      previousCheck !== 'unknown' && previousCheck !== 'reopened'
    );
    expect(runtime().read.accountSessionViewModels.yaohuo.isLoggedIn).toBe(true);
  }
);

it.each(['nodeseek', 'yaohuo'] as const)(
  'keeps ordinary %s browsing open after a logged-in page hint until the user checks',
  async (site) => {
    const { response } = accountIdentityFixture(site);
    const fetcher = jest.fn(async () => response());
    await seedAnonymousAccount(site);
    const { view, runtime } = await renderSiteRuntime(site, fetcher);
    const probe = fetcher.getMockImplementation()!;
    const attachedAtProbe: boolean[] = [];
    const closingProbe = Promise.withResolvers<void>();
    fetcher.mockImplementation(async () => {
      const attached = view.queryByTestId('login-webview') !== null;
      attachedAtProbe.push(attached);
      if (!attached) await closingProbe.promise;
      return probe();
    });
    const storage = jest.spyOn(AsyncStorage, 'setItem');
    const write = storage.getMockImplementation()!;
    const attachedAtHandoffCommit: boolean[] = [];
    storage.mockImplementation(async (key, value) => {
      if (key === 'account-session.v1.' + site && !JSON.parse(value).handoffPending) {
        attachedAtHandoffCommit.push(view.queryByTestId('login-webview') !== null);
      }
      return write(key, value);
    });
    try {
      await openSiteLogin(runtime(), view, site);
      const loadsBeforeHint = mockWebViewLoads.length;
      const webView = loginPage(view);
      const url = site === 'nodeseek' ? 'https://www.nodeseek.com/' : 'https://www.yaohuo.me/wapindex.aspx?sid=-2';
      await loadWebPage(webView, url);
      await fireEvent(webView, 'message', {
        nativeEvent: {
          url: new URL(url).origin,
          data: JSON.stringify({
            type: `${site}-login`,
            documentKey: `${url}:1234`,
            status: 'logged-in',
            hasChallengeMarker: false,
            userAgent: 'WebView fixture agent'
          })
        }
      });
      expect(fetcher).not.toHaveBeenCalled();
      expect(runtime().hosts.surfaces[site]).toBe(true);
      expect(loginPage(view)).toBeTruthy();
      expect(mockWebViewLoads).toHaveLength(loadsBeforeHint);
      await pressTexts(view, '检测登录');
      await waitFor(() => expect(attachedAtProbe).toEqual([false]));
      expect(attachedAtHandoffCommit).toEqual([]);
      await act(async () => closingProbe.resolve());
      await waitFor(() => expect(runtime().hosts.surfaces[site]).toBe(false));
      await waitFor(() => expect(attachedAtHandoffCommit).toEqual([false]));
      expect(runtime().read.accountSessionViewModels[site].currentUser?.id).toBe(site === 'nodeseek' ? '42' : '7');
    } finally {
      await act(async () => closingProbe.resolve());
    }
  }
);

it.each(['nodeseek', 'linuxdo'] as const)(
  'keeps a new %s verification open when the previous page dismisses again',
  async (site) => {
    const { view, runtime } = await renderSiteRuntime(
      site,
      async () => accountIdentityFixture(site).response(),
      'more'
    );
    const open = (key: string) => runtime().hosts.requestReadVerification(site, undefined, currentReadRecovery([key]));
    await act(async () => open('first'));
    await view.findByTestId('login-webview');
    const oldClose = view.container.queryAll(({ props }) => typeof props.onRequestClose === 'function')[0].props
      .onRequestClose;
    const oldClear = runtime().hosts.element.props.loginClear.clearLogin;
    const clear = mockNativeClear();
    const fail = loginPage(view).props.onError;
    await act(async () => {
      runtime().hosts.closeTopmostSurface();
      await open('second');
    });
    const second = await view.findByTestId('login-webview');
    if (site === 'nodeseek') {
      await actAndWait(oldClear);
      expect(clear).not.toHaveBeenCalled();
    }
    await act(async () => {
      fail({ nativeEvent: { description: 'retired document' } });
      oldClose();
    });
    expect(view.queryByText(/retired document/)).toBeNull();
    expect(loginPage(view)).toBe(second);
    expect(mockWebViewLoads).toHaveLength(2);
  }
);

it('cancels only a rejected NodeSeek read and keeps the original recovery on duplicate delivery', async () => {
  const { view, runtime } = await renderSiteRuntime('nodeseek', async () => new Response('unused'));
  const owner = { queryKey: ['active'], isCurrent: () => true, resume: jest.fn(), cancel: jest.fn() };
  const next = { queryKey: ['rejected'], isCurrent: () => true, resume: jest.fn(), cancel: jest.fn() };
  await act(async () => {
    const { requestReadVerification } = runtime().hosts;
    expect(await requestReadVerification('nodeseek', '需要验证', owner)).toBe(true);
    expect(await requestReadVerification('nodeseek', '重复请求', owner)).toBe(true);
    expect(await requestReadVerification('nodeseek', '另一个请求', next)).toBe(false);
  });
  expect(next.cancel).toHaveBeenCalledTimes(1);
  expect(owner.cancel).not.toHaveBeenCalled();
  expect(runtime().hosts.surfaces.nodeseek).toBe(true);
  await fireEvent.press(await view.findByLabelText('关闭'));
  expect(owner.cancel).toHaveBeenCalledTimes(1);
  expect(next.cancel).toHaveBeenCalledTimes(1);
});

it.each(['linuxdo', 'nodeseek'] as const)(
  'keeps an active %s verification when a late read or login prompt arrives from another site',
  async (first) => {
    const hook = await renderRuntime(async () => new Response('unused'), ['linuxdo', 'nodeseek', 'yaohuo']);
    const next = first === 'linuxdo' ? 'nodeseek' : 'linuxdo';
    const original = { ...currentReadRecovery([first]), cancel: jest.fn() };
    const rejected = { ...currentReadRecovery([next]), cancel: jest.fn() };
    const open = createAccountSurfaceOpener(hook.result.current);
    await act(async () => {
      await open(first, '正在验证', original);
      await open(next, '另一站也需要验证', rejected);
    });
    expect(hook.result.current.hosts.surfaces[first]).toBe(true);
    expect(hook.result.current.hosts.surfaces[next]).toBe(false);
    expect(rejected.cancel).toHaveBeenCalledTimes(1);
    await act(async () => hook.result.current.hosts.showYaohuoLogin('登录后继续'));
    expect(hook.result.current.hosts.surfaces[first]).toBe(true);
    expect(hook.result.current.hosts.surfaces.yaohuo).toBe(false);
    expect(original.cancel).not.toHaveBeenCalled();
    await act(async () => {
      hook.result.current.hosts.closeTopmostSurface();
    });
    expect(original.cancel).toHaveBeenCalledTimes(1);
  }
);

it('reports blocked login and explicit verification without replacing the active website check', async () => {
  const { view, runtime, notify } = await renderSiteRuntime('yaohuo', async () => new Response('unused'));
  const canceled = jest.fn();
  const open = createAccountSurfaceOpener(runtime());
  await actAndWait(() => open('yaohuo', '验证', { kind: 'website', isCurrent: () => true }));
  await view.findByTestId('account-verification-continue');
  notify.mockClear();
  await act(async () => {
    await open('yaohuo', '请登录');
    runtime().hosts.showYaohuoLogin('请登录');
    await open('linuxdo', '验证', { kind: 'website', isCurrent: () => true });
    await open('linuxdo', '已离开页面', { kind: 'website', isCurrent: () => false });
    for (const site of ['nodeseek', 'yaohuo', 'linuxdo'] as const) {
      for (const current of [true, false]) {
        await open(site, '按原请求验证', {
          queryKey: [site, 'blocked', current],
          explicit: true,
          isCurrent: () => current,
          resume: jest.fn(),
          cancel: canceled
        });
      }
    }
  });
  expect(notify.mock.calls.map(([message]) => message)).toEqual([
    '网站验证尚未结束，请稍后重试。',
    '网站验证尚未结束，请稍后重试。',
    ...Array(4).fill('暂时无法打开网站验证，请稍后重试。')
  ]);
  expect(canceled).toHaveBeenCalledTimes(6);
  expect(view.getByTestId('account-verification-continue')).toBeTruthy();
});

it('queues a NodeSeek recovery requested during a manual identity check', async () => {
  await saveNodeSeekAccount();
  const first = Promise.withResolvers<void>();
  const { response: identity } = accountIdentityFixture('nodeseek');
  const fetcher = jest
    .fn(async () => identity())
    .mockImplementationOnce(async () => {
      await first.promise;
      return identity();
    });
  const resume = jest.fn(async () => 'completed' as const);
  const { view, runtime, notify } = await renderSiteRuntime('nodeseek', fetcher);
  try {
    await act(async () => runtime().hosts.element.props.openWebLogin('nodeseek', false));
    await pressLabels(view, '检测登录');
    await waitForState(() => expect(fetcher).toHaveBeenCalledTimes(1));
    await act(async () =>
      runtime().hosts.requestReadVerification('nodeseek', '待读取', {
        queryKey: ['pending-read'],
        isCurrent: () => true,
        resume
      })
    );
    await actAndWait(() => runtime().hosts.element.props.view.checkNodeSeekLoginAndRetry());
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(resume).not.toHaveBeenCalled();
    expect(view.getByLabelText('正在检测…')).toBeDisabled();
    await act(async () => first.resolve());
    const retry = await view.findByText('检测并继续');
    expect(notify).not.toHaveBeenCalledWith('已确认 NodeSeek当前账号。');
    expect(resume).not.toHaveBeenCalled();
    await fireEvent.press(retry);
    await waitFor(() => expect(resume).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(runtime().hosts.surfaces.nodeseek).toBe(false));
  } finally {
    first.resolve();
  }
});

it('keeps the same NodeSeek window through a rejected exact recovery and closes only after its explicit retry succeeds', async () => {
  await saveNodeSeekAccount();
  const { response: accountResponse } = accountIdentityFixture('nodeseek');
  const closingProbe = Promise.withResolvers<Response>();
  const fetcher = mockFetcher()
    .mockImplementationOnce(async () => accountResponse())
    .mockImplementationOnce(async () => accountResponse());
  const { view, runtime } = await renderSiteRuntime('nodeseek', fetcher);
  let webViewAttachedAtClosingProbe = true;
  fetcher.mockImplementation(() => {
    webViewAttachedAtClosingProbe = view.queryByTestId('login-webview') !== null;
    return closingProbe.promise;
  });
  const loadDisk = async () => JSON.parse((await AsyncStorage.getItem('account-session.v1.nodeseek'))!);
  const pending = Promise.withResolvers<'verification-required'>();
  const recoveryLanes: string[] = [];
  const transientResume = jest.fn(async () => 'completed' as const);
  const resume = jest
    .fn()
    .mockImplementationOnce(() => {
      const plan = runtime().read.readGateway.getReadPlan('nodeseek', 'topic');
      if (plan.state === 'ready') recoveryLanes.push(plan.lane);
      return pending.promise;
    })
    .mockImplementation(async () => {
      const plan = runtime().read.readGateway.getReadPlan('nodeseek', 'topic');
      if (plan.state === 'ready') recoveryLanes.push(plan.lane);
      return 'completed';
    });
  await act(async () =>
    createAccountSurfaceOpener(runtime())('nodeseek', '需要验证', currentReadRecovery(['blocked-topic'], resume))
  );
  await act(async () =>
    runtime().hosts.requestReadVerification(
      'nodeseek',
      '临时公开读取也需要验证',
      currentReadRecovery(['public:omit', 'blocked-topic'], transientResume)
    )
  );
  expect(canReadNotifications(runtime(), 'nodeseek', '42')).toBe(false);
  await pressTexts(view, '检测并继续');
  expect(resume).toHaveBeenCalledTimes(1);
  expect(transientResume).not.toHaveBeenCalled();
  expect(runtime().hosts.surfaces.nodeseek).toBe(true);
  expect(loginPage(view)).toBeTruthy();
  expect(canReadNotifications(runtime(), 'nodeseek', '42')).toBe(true);
  expect(runtime().read.notificationSessionMatches('nodeseek', 'nodeseek:42', 'settled-session')).toBe(false);
  expect(runtime().read.notificationSessionMatches('nodeseek', 'nodeseek:42', 'background-registration')).toBe(false);
  await expect(runtime().write.ensureWritableSession('nodeseek')).rejects.toMatchObject({ reason: 'identity_pending' });
  expect((await loadDisk()).handoffPending).toBe(true);
  await expect(accountSessionStore.loadAccountSessionSnapshot('nodeseek')).resolves.toMatchObject({
    identityTrust: 'unknown'
  });
  expect(view.getByLabelText('正在检测…').props.accessibilityState.disabled).toBe(true);
  const mark = jest
    .spyOn(accountSessionStore, 'markAccountSessionHandoffPending')
    .mockRejectedValue(new Error('new marker unavailable'));
  try {
    await act(async () => pending.resolve('verification-required'));
    expect(mark).not.toHaveBeenCalled();
    expect(runtime().hosts.element.props.authSurfaceBlockMessages?.nodeseek).toBe('');
    expect(loginPage(view)).toBeTruthy();
    expect((await loadDisk()).handoffPending).toBe(true);
    expect(runtime().hosts.surfaces.nodeseek).toBe(true);
    expect(canReadNotifications(runtime(), 'nodeseek', '42')).toBe(false);
    expect(runtime().read.accountSessionViewModels.nodeseek.isLoggedIn).toBe(true);
    expect(mockWebViewLoads).toEqual(['https://www.nodeseek.com']);
    await pressTexts(view, '检测并继续');
    expect(resume).toHaveBeenCalledTimes(2);
    expect(recoveryLanes).toEqual(['authenticated', 'authenticated']);
    expect(runtime().hosts.surfaces.nodeseek).toBe(false);
    await waitForState(() => expect(fetcher).toHaveBeenCalledTimes(3));
    expect(webViewAttachedAtClosingProbe).toBe(false);
    expect(view.queryByTestId('login-webview')).toBeNull();
    expect((await loadDisk()).handoffPending).toBe(true);
    expect(canReadNotifications(runtime(), 'nodeseek', '42')).toBe(false);
    await act(async () => closingProbe.resolve(accountResponse()));
    await waitForState(() =>
      expect(runtime().read.notificationSessionMatches('nodeseek', 'nodeseek:42', 'settled-session')).toBe(true)
    );
    expect((await loadDisk()).handoffPending).toBeUndefined();
    await expect(runtime().write.ensureWritableSession('nodeseek')).resolves.toMatchObject({
      identityKey: 'nodeseek:42'
    });

    await openLogin(runtime(), 'nodeseek');
    await waitForState(() =>
      expect(runtime().hosts.element.props.authSurfaceBlockMessages?.nodeseek).toBe('登录会话保存失败，请关闭后重试')
    );
    expect(mark).toHaveBeenCalledTimes(1);
    expect(view.queryByTestId('login-webview')).toBeNull();
  } finally {
    closingProbe.resolve(accountResponse());
  }
});

it.each(['reopened', 'background', 'batched background'] as const)(
  'does not let a late NodeSeek recovery close a %s panel',
  async (exit) => {
    await saveNodeSeekAccount();
    const { response } = accountIdentityFixture('nodeseek');
    const { view, runtime, active } = await renderSiteRuntime('nodeseek', async () => response());
    const pending = Promise.withResolvers<'completed'>();
    const resume = jest.fn(() => pending.promise);
    const next = Promise.withResolvers<'completed'>();
    const resumeNext = jest.fn(() => next.promise);
    await act(async () =>
      runtime().hosts.requestReadVerification('nodeseek', '需要验证', currentReadRecovery(['old-topic'], resume))
    );
    await pressTexts(view, '检测并继续');
    expect(resume).toHaveBeenCalledTimes(1);
    expect(canReadNotifications(runtime(), 'nodeseek', '42')).toBe(true);
    if (exit === 'reopened') {
      await pressLabels(view, '关闭');
      await act(async () =>
        runtime().hosts.requestReadVerification(
          'nodeseek',
          '继续新主题',
          currentReadRecovery(['next-topic'], resumeNext)
        )
      );
    } else if (exit === 'batched background') {
      await backgroundRoundTrip();
    } else {
      await active(false);
      expect(canReadNotifications(runtime(), 'nodeseek', '42')).toBe(false);
      await active(true);
    }
    expect(canReadNotifications(runtime(), 'nodeseek', '42')).toBe(false);
    if (exit === 'reopened') {
      await pressTexts(view, '检测并继续');
      await waitFor(() => expect(resumeNext).toHaveBeenCalledTimes(1));
    }
    await act(async () => pending.resolve('completed'));
    expect(runtime().hosts.surfaces.nodeseek).toBe(true);
    expect(loginPage(view)).toBeTruthy();
    if (exit === 'reopened') {
      expect(view.getByLabelText('正在检测…')).toBeDisabled();
      expect(canReadNotifications(runtime(), 'nodeseek', '42')).toBe(true);
      await act(async () => next.resolve('completed'));
      await waitFor(() => expect(runtime().hosts.surfaces.nodeseek).toBe(false));
    } else {
      expect(view.queryByLabelText('正在检测…')).toBeNull();
      expect(canReadNotifications(runtime(), 'nodeseek', '42')).toBe(false);
    }
  }
);

it('discards the NodeSeek identity returned after the verification was interrupted', async () => {
  await seedAnonymousAccount('nodeseek');
  const gate = Promise.withResolvers<Response>();
  const check = jest.fn(() => gate.promise);
  const { view, runtime } = await renderSiteRuntime('nodeseek', check);
  await act(async () =>
    runtime().hosts.requestReadVerification('nodeseek', '需要验证', currentReadRecovery(['topic']))
  );
  await pressTexts(view, '检测并继续');
  await waitFor(() => expect(check).toHaveBeenCalledTimes(1));
  await backgroundRoundTrip();
  await act(async () => gate.resolve(accountIdentityFixture('nodeseek').response()));
  expect(runtime().read.accountSessionViewModels.nodeseek.currentUser).toBeUndefined();
  expect(runtime().read.forumSessionEpochs.nodeseek).toBe(0);
});

it('cancels an exact NodeSeek page when verification closes before its response', async () => {
  await saveNodeSeekAccount();
  const blockedSearch = Promise.withResolvers<Response>();
  const { response } = accountIdentityFixture('nodeseek');
  let transportSignal: AbortSignal | null | undefined;
  const fetcher: Fetcher = async (url, init) => {
    if (new URL(url).pathname === '/search') {
      transportSignal = init?.signal;
      return blockedSearch.promise;
    }
    return response();
  };
  const { view, runtime } = await renderSiteRuntime('nodeseek', fetcher);
  await confirmFixtureAccounts(runtime, 'nodeseek');
  const query = 'needle';
  const gateway = runtime().read.readGateway;
  const plan = gateway.getReadPlan('nodeseek', 'search');
  const queryKey = forumQueryKeys.search(plan, {
    lane: 'pages',
    query,
    sort: 'relevance',
    filter: DEFAULT_SEARCH_FILTERS.nodeseek
  });
  const oldPage: SearchResponse = { items: [], hasMore: true, nextPage: 2 };
  appQueryClient.setQueryData(queryKey, { pages: [oldPage], pageParams: [1] });
  let recoveryRead: ReturnType<typeof resumeInfiniteQueryPage<SearchResponse, number>> | undefined;
  try {
    await act(async () =>
      runtime().hosts.requestReadVerification('nodeseek', '需要验证', {
        queryKey,
        isCurrent: () => true,
        resume: async (signal) => {
          recoveryRead = resumeInfiniteQueryPage<SearchResponse, number>(
            appQueryClient,
            {
              queryKey,
              enabled: true,
              initialPageParam: 1,
              getNextPageParam: (page) => page.nextPage ?? undefined,
              queryFn: ({ pageParam, signal }) =>
                gateway.searchTopics({ source: 'nodeseek', query, page: pageParam, signal }, { plan })
            },
            { kind: 'next', pageParam: 2 },
            () => gateway.getReadPlan('nodeseek', 'search').cacheScope === plan.cacheScope,
            signal
          );
          const outcome = await recoveryRead;
          return outcome.kind === 'success' ? 'completed' : outcome.kind;
        }
      })
    );
    await pressTexts(view, '检测并继续');
    await waitFor(() => expect(transportSignal).toBeTruthy());
    await pressLabels(view, '关闭');
    await waitForState(() =>
      expect(runtime().read.readGateway.getReadPlan('nodeseek', 'search').cacheScope).toBe(plan.cacheScope)
    );

    const wasAborted = transportSignal?.aborted;
    let result;
    await act(async () => {
      blockedSearch.resolve(
        new Response(
          '<ul class="post-list"><li class="post-list-item"><div class="post-title"><a href="/post-202-1">needle result</a></div></li></ul>'
        )
      );
      result = await recoveryRead;
    });
    const cached = appQueryClient.getQueryData<{ pages: SearchResponse[] }>(queryKey);
    expect({ wasAborted, result, pages: cached?.pages }).toEqual({
      wasAborted: true,
      result: { kind: 'stale' },
      pages: [oldPage]
    });
  } finally {
    blockedSearch.resolve(new Response('<ul class="post-list"></ul>'));
  }
});

it.each(['complete', 'reopened', 'background', 'batched background'] as const)(
  'validates only the current Yaohuo login ticket on %s',
  async (exit) => {
    const pending = Promise.withResolvers<void>();
    const next = Promise.withResolvers<void>();
    const { response } = accountIdentityFixture('yaohuo');
    const fetcher = jest
      .fn(async () => {
        await next.promise;
        return response();
      })
      .mockImplementationOnce(async () => {
        await pending.promise;
        return response();
      });
    await seedAnonymousAccount('yaohuo');
    const { view, runtime, active } = await renderSiteRuntime('yaohuo', fetcher);
    const open = async () => {
      await act(async () => runtime().hosts.showYaohuoLogin());
      await fireEvent.press(await view.findByTestId('login-method-site-webview'));
    };
    try {
      await open();
      expect(view.getByTestId('unified-login-site-webview')).toBeTruthy();
      const check = capturePress(view.getByTestId('site-login-webview-check-button'));
      await actAndWait(() => Promise.all([check(), check()]));
      await waitForState(() => expect(fetcher).toHaveBeenCalledTimes(1));
      if (exit === 'reopened') {
        await pressLabels(view, '关闭');
        await open();
      }
      if (exit === 'background') await active(false);
      if (exit === 'batched background') await backgroundRoundTrip();
      await act(async () => pending.resolve());
      if (exit === 'complete') {
        await waitFor(() => expect(runtime().hosts.surfaces.yaohuo).toBe(false));
        expect(runtime().read.accountSessionViewModels.yaohuo.currentUser?.id).toBe('7');
        expect(runtime().read.notificationSessionMatches('yaohuo', 'yaohuo:7', 'settled-session')).toBe(true);
      } else {
        if (exit === 'background') await active(true);
        expect(runtime().hosts.surfaces.yaohuo).toBe(true);
        expect(runtime().read.notificationSessionMatches('yaohuo', 'yaohuo:7', 'settled-session')).toBe(false);
        expect(runtime().read.accountSessionViewModels.yaohuo.currentUser).toBeUndefined();
        expect(runtime().read.forumSessionEpochs.yaohuo).toBe(0);
        if (exit === 'reopened') {
          expect(view.getByTestId('unified-login-site-webview')).toBeTruthy();
          await fireEvent.press(view.getByTestId('site-login-webview-check-button'));
        } else {
          expect(view.getByTestId('login-confirmation-pending')).toBeTruthy();
          await fireEvent.press(view.getByRole('button', { name: '重新核对当前账号' }));
        }
        await act(async () => next.resolve());
        await waitFor(() => expect(runtime().hosts.surfaces.yaohuo).toBe(false));
        expect(runtime().read.accountSessionViewModels.yaohuo.currentUser?.id).toBe('7');
      }
    } finally {
      pending.resolve();
      next.resolve();
    }
  }
);

const traceUrl = 'https://linux.do/cdn-cgi/trace';
function traceResponse() {
  const response = new Response('ip=192.0.2.17\nhttp=h2\n', { headers: { 'content-type': 'text/plain' } });
  Object.defineProperty(response, 'url', { value: traceUrl });
  return response;
}

function runEgressProbe(page: ReturnType<typeof loginPage>, messageUrl: string, script: string) {
  const fetch = jest.fn(async () => traceResponse());
  const browser = {
    top: undefined as unknown,
    ReactNativeWebView: {
      postMessage: (data: string) => page.props.onMessage({ nativeEvent: { url: messageUrl, data } })
    }
  };
  browser.top = browser;
  runInNewContext(script, {
    window: browser,
    location: new URL('https://linux.do/latest'),
    performance: { timeOrigin: 1 },
    AbortController,
    URL,
    setTimeout,
    clearTimeout,
    fetch
  });
  return fetch;
}

it.each([
  ['origin', 'complete'],
  ['origin', 'detect'],
  ['origin', 'close'],
  ['origin', 'navigate'],
  ['full-url', 'complete']
] as const)('records the visible verification egress through the %s bridge and permits %s', async (bridge, action) => {
  const documentUrl = 'https://linux.do/latest';
  // Android WebMessageListener supplies sourceOrigin; the legacy bridge supplies the full document URL.
  const messageUrl = bridge === 'origin' ? 'https://linux.do' : documentUrl;
  const restoreBarrier = recordCookieBarriers();
  const now = jest.spyOn(Date, 'now');
  const pending = Promise.withResolvers<Response>();
  const fetcher = mockFetcher(async (url, init) => {
    if (url === traceUrl) {
      init?.signal?.addEventListener('abort', () => pending.reject(new Error('aborted')), { once: true });
      return pending.promise;
    }
    if (url.endsWith('/session/current.json'))
      return jsonTextResponse({ current_user: { id: 'alice', username: 'alice' } });
    throw new Error(`Unexpected test request: ${url}`);
  });
  let login: Awaited<ReturnType<typeof renderManualLogin>> | undefined;
  try {
    const { view, runtime } = (login = await renderManualLogin(fetcher));
    const webView = loginPage(view);
    await fireEvent(
      webView,
      'message',
      linuxDoWebViewMessage(messageUrl, {
        userAgent: 'WebView fixture agent',
        documentKey: `${documentUrl}:1`,
        status: 'logged-in',
        hasChallengeMarker: false
      })
    );
    await waitForState(() => expect(fetcher).toHaveBeenCalledTimes(1));
    expect(fetcher).toHaveBeenCalledWith(traceUrl, expect.objectContaining({ method: 'GET', credentials: 'omit' }));
    expect(browserFetchIntentFromInit(fetcher.mock.calls[0][1])).toBeUndefined();
    const probe = events.find((event) => event.operation === 'egress-probe' && event.phase === 'intent');
    expect(probe).toMatchObject({ source: 'linuxdo', parentTraceId: expect.stringMatching(/^trace-/) });
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ traceId: probe!.parentTraceId, area: 'credential', operation: 'check' })
      ])
    );
    if (action === 'complete') {
      await fireEvent(webView, 'loadStart', { nativeEvent: { url: documentUrl, loading: false } });
      await fireEvent(webView, 'loadStart', { nativeEvent: { url: documentUrl, loading: true } });
      expect(fetcher.mock.calls[0][1]?.signal?.aborted).toBe(false);
      expect(events.some((event) => event.traceId === probe!.traceId && event.phase === 'finish')).toBe(false);
      const browserFetch = await act(async () => {
        const fetch = runEgressProbe(webView, messageUrl, mockWebViewInjectJavaScript.mock.calls[0]![0]);
        pending.resolve(traceResponse());
        return fetch;
      });
      expect(browserFetch).toHaveBeenCalledWith(
        traceUrl,
        expect.objectContaining({ method: 'GET', credentials: 'omit' })
      );
      expect(runtime().hosts.linuxDoVerificationVisible).toBe(true);
      await waitFor(() =>
        expect(events.some((event) => event.traceId === probe!.traceId && event.phase === 'finish')).toBe(true)
      );
      expect(runtime().hosts.linuxDoVerificationVisible).toBe(true);
      expect(fetcher.mock.calls.filter(([url]) => url.endsWith('/session/current.json'))).toHaveLength(0);
      expect(events.some((event) => event.verificationAction === 'auto-check')).toBe(false);
      now.mockReturnValue(Date.now() + 1500);
      await pressTexts(view, '检测登录');
      await waitFor(() => expect(runtime().hosts.linuxDoVerificationVisible).toBe(false));
    } else {
      if (action === 'navigate') {
        await act(async () =>
          expect(webView.props.onShouldStartLoadWithRequest({ url: 'https://linux.do/categories' })).toBe(true)
        );
        expect(runtime().hosts.linuxDoVerificationVisible).toBe(true);
        expect(fetcher.mock.calls[0][1]?.signal?.aborted).toBe(true);
      }
      await fireEvent.press(action === 'close' ? view.getByLabelText('关闭') : view.getByText('检测登录'));
      await waitFor(() => expect(runtime().hosts.linuxDoVerificationVisible).toBe(false));
      expect(fetcher.mock.calls[0][1]?.signal?.aborted).toBe(true);
      expect(fetcher.mock.calls.filter(([url]) => url.endsWith('/session/current.json'))).toHaveLength(
        action === 'close' ? 0 : 1
      );
    }
    await waitFor(() =>
      expect(events.filter((event) => event.operation === 'egress-probe' && event.phase === 'finish')).toEqual([
        expect.objectContaining({
          traceId: probe!.traceId,
          parentTraceId: probe!.parentTraceId,
          outcome: action === 'complete' ? 'success' : 'canceled',
          ...(action === 'complete'
            ? { isSameEgress: true, probeNativeProtocol: 'h2', probeWebViewProtocol: 'h2' }
            : { probeNativeResult: 'canceled', probeWebViewResult: 'canceled' }),
          ...(action === 'navigate' ? { probeCancelReason: 'navigation' } : {})
        })
      ])
    );
    const checkpoint = events.find(
      (event) =>
        event.traceId === probe!.parentTraceId &&
        event.egressCheckpoint === (action === 'close' ? 'close' : action === 'navigate' ? 'navigation' : 'check')
    );
    expect(checkpoint).toMatchObject({
      egressProbeTraceId: probe!.traceId,
      egressProbeState: action === 'complete' ? 'completed' : 'pending',
      ...(action === 'complete'
        ? { isSameEgress: true, probeNativeResult: 'success', probeWebViewResult: 'success' }
        : {})
    });
    expect(checkpoint!.egressProbeAgeMs).toEqual(expect.any(Number));
    if (action === 'complete') expect(checkpoint!.egressProbeAgeMs).toBeGreaterThanOrEqual(1500);
    const handoff = events.find(
      (event) =>
        event.operation === 'cookie-barrier' &&
        event.cookieBarrierReason === 'surface-close' &&
        event.phase === 'finish'
    );
    expect(handoff).toMatchObject({
      outcome: 'success',
      surfaceGeneration: expect.any(Number),
      ...(action === 'close' ? {} : { parentTraceId: probe!.parentTraceId })
    });
    const checkpointGeneration = checkpoint!.surfaceGeneration;
    if (typeof checkpointGeneration !== 'number') throw new Error('Missing egress checkpoint generation');
    if (action === 'close') expect(handoff!.surfaceGeneration).toBeGreaterThan(checkpointGeneration);
    else expect(checkpoint!.surfaceGeneration).toBe(handoff!.surfaceGeneration);
    expect(JSON.stringify(events)).not.toContain('192.0.2.17');
  } finally {
    pending.resolve(traceResponse());
    await login?.view.unmount();
    restoreBarrier();
    now.mockRestore();
  }
});

it.each(['current', 'stale', 'stale-on-resume', 'identity-changed'] as const)(
  'settles %s NodeSeek verification without requiring public readers to log in',
  async (state) => {
    const anonymous = () =>
      new Response('<html><meta name="nodeseekAccountState" content="anonymous"></html>', {
        headers: { 'content-type': 'text/html' }
      });
    const closingProbe = Promise.withResolvers<Response>();
    const fetcher = mockFetcher()
      .mockImplementationOnce(async () => anonymous())
      .mockReturnValue(closingProbe.promise);
    if (state === 'identity-changed') await saveNodeSeekAccount();
    const { mount, runtime, notify } = createSiteHost('nodeseek', fetcher, 'topic');
    const view = await settleLocalIdentityRestore('nodeseek', () => mount());
    await waitForState(() => expect(runtime().read.sessionsReady).toBe(true));
    if (state === 'identity-changed') await confirmFixtureAccounts(runtime, 'nodeseek');
    let readActive = true;
    const cancel = jest.fn();
    const resume = jest.fn(async () => (state === 'stale-on-resume' ? ('stale' as const) : ('completed' as const)));
    await act(async () =>
      runtime().hosts.requestReadVerification('nodeseek', '需要验证', {
        queryKey: ['nodeseek-public-topic'],
        cancel,
        isCurrent: () => readActive,
        resume
      })
    );
    readActive = state !== 'stale';
    expect(runtime().read.accountSessionViewModels.nodeseek.isLoggedIn).toBe(state === 'identity-changed');
    await pressTexts(view, '检测并继续');
    try {
      await waitForState(() => expect(fetcher).toHaveBeenCalledTimes(2));
      expect(view.queryByTestId('login-webview')).toBeNull();
    } finally {
      await act(async () => closingProbe.resolve(anonymous()));
    }
    expect(runtime().hosts.surfaces.nodeseek).toBe(false);
    expect(resume).toHaveBeenCalledTimes(state === 'current' || state === 'stale-on-resume' ? 1 : 0);
    expect(cancel).toHaveBeenCalledTimes(state === 'current' ? 0 : 1);
    expect(runtime().read.accountSessionViewModels.nodeseek.isLoggedIn).toBe(false);
    expect(notify).not.toHaveBeenCalledWith('NodeSeek当前未登录。');
  }
);

it.each(['close', 'blocked-close', 'switch', 'expired'] as const)(
  'preserves the reading visit and original batch across verification (%s)',
  async (action) => {
    const { advance, monotonic } = setupReadingClock();
    const fetcher = mockFetcher(async (url) => {
      if (url.endsWith('/session/csrf')) return jsonTextResponse({ csrf: 'fixture' });
      if (url.endsWith('/topics/timings')) return challengeResponse(403);
      if (url === traceUrl) return traceResponse();
      throw new Error('Unexpected request');
    });
    await saveAccountSessionSnapshot(linuxDoSnapshot());
    const { runtime, mount } = createSiteHost('linuxdo', fetcher, 'topic');
    const view = await mount();
    try {
      await waitFor(() => expect(runtime().read.sessionsReady).toBe(true));
      await confirmFixtureAccounts(runtime, 'linuxdo');
      const reading = runtime().read.readGateway.reading!;
      const visit = reading.begin('12');
      visit.visible([11], { floor: 11 });
      visit.active(true);
      await advance(1000);
      expect(timingPosts(fetcher.mock.calls)).toEqual([singleFloorTiming('12', 11, 1000)]);
      await advance(2000);
      if (action !== 'close') {
        await pressTexts(view, '检测并继续');
        expect(view.getByText(/阅读记录仍未同步/)).toBeTruthy();
      }
      if (action === 'expired' || action === 'switch') {
        await pressLabels(view, '主站验证');
        await advance(1000);
        expect(loginPage(view).props.source.uri).toBe('https://linux.do/challenge');
        if (action === 'expired') {
          await advance(97000);
          await pressLabels(view, '刷新页面');
          expect(view.getByText(/待同步阅读记录已过期/)).toBeTruthy();
          expect(view.queryByLabelText('重新验证')).toBeNull();
        } else {
          await pressLabels(view, 'CDK 验证');
          await advance(1000);
          await pressTexts(view, '检测并继续');
          expect(view.getByText(/阅读记录仍未同步/)).toBeTruthy();
        }
      }
      const attempts = action === 'close' ? 1 : action === 'switch' ? 3 : 2;
      await pressLabels(view, '关闭');
      await advance(1000);
      visit.visible([22], { floor: 22 });
      visit.interact();
      await advance(5000);
      expect(reading.state()['12'].anchor).toEqual({ floor: 22 });
      expect(reading.state()['12'].readPosts[22]).toBeUndefined();
      expect(runtime().hosts.linuxDoVerificationVisible).toBe(false);
      expect(timingPosts(fetcher.mock.calls)).toEqual(Array(attempts).fill(singleFloorTiming('12', 11, 1000)));
      const ids = events.filter((e) => e.operation === 'reading-timings' && e.phase === 'intent').map((e) => e.batchId);
      expect(ids).toHaveLength(attempts);
      expect(new Set(ids).size).toBe(1);
    } finally {
      await view.unmount();
      monotonic.mockRestore();
      jest.useRealTimers();
    }
  }
);

it.each(['automatic', 'manual'] as const)(
  'returns directly from CDK and retries the original reading body through %s detection and cookie handoff',
  async (detection) => {
    const restoreBarrier = recordCookieBarriers();
    const { advance, monotonic } = setupReadingClock();
    const nativeProbe = Promise.withResolvers<Response>();
    let challenged = true;
    const bodies: string[] = [];
    const fetcher = mockFetcher(async (url, init) => {
      if (url === traceUrl) return nativeProbe.promise;
      if (url.endsWith('/session/csrf')) return jsonTextResponse({ csrf: 'fixture' });
      if (!url.endsWith('/topics/timings')) throw new Error('Unexpected test request');
      bodies.push(String(init?.body));
      return challenged ? challengeResponse(403) : new Response('');
    });
    await saveAccountSessionSnapshot(linuxDoSnapshot());
    const { mount, runtime, notify } = createSiteHost('linuxdo', fetcher, 'search');
    const view = await mount();
    await waitFor(() => expect(runtime().read.sessionsReady).toBe(true));
    await confirmFixtureAccounts(runtime, 'linuxdo');
    const releaseHandoff = Promise.withResolvers<void>();
    try {
      const reading = runtime().read.readGateway.reading!;
      const scope = reading.scope();
      const session = startReading(reading);
      await advance(1000);
      expect(runtime().hosts.linuxDoVerificationVisible).toBe(true);
      expect(reading.scope()).toBe(scope);
      session.visible([2]);
      await advance(10000);
      expect(mockWebViewLoads).toEqual(['https://cdk.linux.do/']);
      expect(bodies).toHaveLength(1);
      expect(reading.state()['12'].readPosts[2]).toBeUndefined();
      const original = events.find((event) => event.operation === 'reading-timings' && event.phase === 'intent')!;
      const accepted = events.find(
        (event) =>
          event.operation === 'check' && event.batchId === original.batchId && event.readingRecoveryState === 'paused'
      )!;
      expect(accepted).toMatchObject({ phase: 'apply', batchId: expect.any(Number) });
      const challenge = loginPage(view);
      await fireEvent(challenge, 'loadStart', {
        nativeEvent: { url: 'https://cdk.linux.do/login', loading: false }
      });
      for (let index = 0; index < 2; index++) {
        await fireEvent(challenge, 'message', {
          nativeEvent: { url: 'https://cdk.linux.do/login?token=secret-fixture', data: 'secret-fixture' }
        });
      }
      await fireEvent(challenge, 'loadEnd', { nativeEvent: { url: 'https://cdk.linux.do/login' } });
      expect(loginPage(view).props.source.uri).toBe('https://cdk.linux.do/');
      await reportChallengeCleared(challenge, 'https://cdk.linux.do/login');
      const forum = loginPage(view);
      expect(forum.props.source.uri).toBe('https://linux.do/latest');
      expect(bodies).toHaveLength(1);
      expect(events.filter((event) => event.verificationAction === 'message-ignored')).toHaveLength(1);
      expect(events).toContainEqual(
        expect.objectContaining({
          traceId: accepted.traceId,
          verificationAction: 'return-to-forum',
          verificationPage: 'alternate-login'
        })
      );
      await fireEvent(forum, 'loadStart', { nativeEvent: { url: 'https://linux.do/latest', loading: true } });
      const pageMessage = (status: string) =>
        fireEvent(
          forum,
          'message',
          linuxDoWebViewMessage('https://linux.do', {
            documentKey: 'https://linux.do/latest:1',
            userAgent: 'fixture-agent',
            status,
            hasSessionInitialization: status === 'logged-in',
            hasChallengeMarker: false
          })
        );
      await pageMessage('unknown');
      const script = mockWebViewInjectJavaScript.mock.lastCall![0];
      expect(bodies).toHaveLength(1);
      await loadWebPage(forum, 'https://linux.do/latest');
      await pageMessage('logged-in');
      await loadWebPage(forum, 'https://linux.do/latest');
      const browserFetch = await act(async () => runEgressProbe(forum, 'https://linux.do', script));
      expect(browserFetch).toHaveBeenCalledWith(traceUrl, expect.objectContaining({ credentials: 'omit' }));
      expect(fetcher).toHaveBeenCalledWith(traceUrl, expect.objectContaining({ credentials: 'omit' }));
      expect(bodies).toHaveLength(1);
      const handoff = cookieBarrier.getMockImplementation()!;
      cookieBarrier.mockImplementationOnce(async (...args) => {
        expect(view.queryByTestId('login-webview')).toBeNull();
        await releaseHandoff.promise;
        await handoff(...args);
      });
      challenged = false;
      if (detection === 'manual') await pressTexts(view, '检测并继续');
      await act(async () => nativeProbe.resolve(traceResponse()));
      expect(view.queryByTestId('login-webview')).toBeNull();
      expect(bodies).toHaveLength(1);
      expect(runtime().hosts.linuxDoVerificationVisible).toBe(true);
      expect(events.filter((event) => event.verificationAction === 'auto-check')).toHaveLength(
        detection === 'automatic' ? 1 : 0
      );
      await act(async () => releaseHandoff.resolve());
      expect(bodies).toHaveLength(2);
      expect(bodies[1]).toBe(bodies[0]);
      expect(reading.scope()).toBe(scope);
      expect(reading.state()['12'].server.lastReadPostNumber).toBe(1);
      expect(runtime().hosts.linuxDoVerificationVisible).toBe(false);
      expect(notify).toHaveBeenCalledWith('linux.do 阅读记录已同步。');
      expect(events.filter((event) => event.operation === 'reading-timings' && event.phase === 'intent')).toEqual([
        expect.objectContaining({ batchId: original.batchId, attempt: 1, isRecovery: false }),
        expect.objectContaining({ batchId: original.batchId, attempt: 2, isRecovery: true })
      ]);
      const completed = events.find(
        (event) =>
          event.operation === 'check' &&
          event.batchId === original.batchId &&
          event.readingRecoveryState === 'completed'
      )!;
      expect(completed).toMatchObject({ phase: 'apply', traceId: accepted.traceId });
      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            traceId: completed.traceId,
            batchId: original.batchId,
            readingRecoveryState: 'resuming'
          }),
          expect.objectContaining({
            operation: 'cookie-barrier',
            phase: 'finish',
            parentTraceId: completed.traceId,
            outcome: 'success'
          }),
          expect.objectContaining({
            operation: 'egress-probe',
            phase: 'finish',
            parentTraceId: completed.traceId,
            outcome: detection === 'automatic' ? 'success' : 'canceled'
          })
        ])
      );
      expect(JSON.stringify(events)).not.toMatch(/secret-fixture|192\.0\.2\.17/);
    } finally {
      nativeProbe.resolve(traceResponse());
      releaseHandoff.resolve();
      await view.unmount();
      monotonic.mockRestore();
      jest.useRealTimers();
      restoreBarrier();
    }
  }
);

it.each([
  ['handoff', 'close'],
  ['handoff', 'unmount'],
  ['csrf', 'back'],
  ['timings', 'background'],
  ['handoff', 'batched background'],
  ['handoff', 'source'],
  ['handoff', 'identity']
] as const)('ends reading recovery during %s on %s without late sends or reopened panels', async (stage, exit) => {
  jest.useFakeTimers({ doNotFake: ['performance'] });
  // Keep restoration pending at mount so reading must wait for its account scope.
  defaultStorageRead.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(null), 50)));
  let clock = 0;
  const jump = async (ms: number) =>
    act(async () => {
      clock += ms;
      await jest.advanceTimersByTimeAsync(ms);
    });
  const monotonic = jest.spyOn(performance, 'now').mockImplementation(() => clock);
  const { promise: pending, resolve: release } = Promise.withResolvers<void>();
  let posts = 0;
  let csrf = 0;
  const fetcher: Fetcher = async (url) => {
    if (url.endsWith('/session/csrf')) {
      if (++csrf === 2 && stage === 'csrf') await pending;
      return jsonTextResponse({ csrf: 'fixture' });
    }
    if (++posts === 1) return challengeResponse(403);
    if (stage === 'timings') await pending;
    return new Response('');
  };
  await saveAccountSessionSnapshot(linuxDoSnapshot());
  const { Harness, runtime, mount } = createSiteHost('linuxdo', fetcher, 'search');
  const view = await mount();
  try {
    expect(runtime().read.sessionsReady).toBe(false);
    await waitFor(() => expect(runtime().read.sessionsReady).toBe(true));
    await confirmFixtureAccounts(runtime, 'linuxdo');
    startReading(runtime().read.readGateway.reading!);
    await jump(1000);
    expect(posts).toBe(1);
    await jump(10000);
    if (stage === 'handoff') cookieBarrier.mockImplementationOnce(() => pending);
    await pressTexts(view, '检测并继续');
    expect(view.getByText('验证结果正在交回原请求，请稍候。')).toBeTruthy();
    if (exit === 'close') await pressLabels(view, '关闭');
    if (exit === 'back')
      await act(async () => expect(runtime().hosts.closeTopmostSurface()).toBe('linuxdo-panel-closed'));
    if (exit === 'unmount') await view.unmount();
    if (exit === 'source') await view.rerender(<Harness enabled={false} />);
    if (exit === 'identity')
      await act(async () => {
        await switchLinuxDoAccount(runtime(), 'bob');
      });
    if (exit === 'background') await view.rerender(<Harness active={false} />);
    if (exit === 'batched background') await backgroundRoundTrip();
    await act(async () => {
      release();
    });
    if (exit === 'background' || exit === 'batched background') {
      await view.rerender(<Harness />);
      expect(view.getByText(/检测因切到后台而中断/)).toBeTruthy();
      await pressTexts(view, '返回原页面');
    }
    if (exit === 'batched background') {
      for (let second = 0; second < 62; second++) await jump(1000);
    } else await jump(30000);
    expect(posts).toBe(stage === 'timings' ? 2 : 1);
    if (exit !== 'unmount') expect(runtime().hosts.linuxDoVerificationVisible).toBe(false);
    expect(mockWebViewLoads).toEqual(['https://cdk.linux.do/']);
  } finally {
    release();
    if (exit !== 'unmount') await view.unmount();
    monotonic.mockRestore();
  }
});

it('suppresses canceled query notifications until a new explicit request produces a new error', async () => {
  jest.useFakeTimers();
  const queryKey = ['cancel-recovery-query'];
  const failure = new Error('blocked');
  let attempts = 0;
  const observer = new QueryObserver(appQueryClient, {
    queryKey,
    retry: false,
    queryFn: async () => {
      ++attempts;
      throw failure;
    }
  });
  const unsubscribe = observer.subscribe(() => undefined);
  const hook = await renderRuntime(async () => new Response('{}'));
  const resume = jest.fn(async () => 'verification-required' as const);
  try {
    await actAndWait(() => observer.refetch());
    await act(async () =>
      expect(
        await hook.result.current.hosts.showLinuxDoVerification('page', {
          queryKey,
          isCurrent: () => observer.hasListeners(),
          resume
        })
      ).toBe(true)
    );
    await act(async () => {
      hook.result.current.hosts.closeTopmostSurface();
    });
    await advanceAccountTime(500);
    await act(async () =>
      expect(
        await hook.result.current.hosts.showLinuxDoVerification('duplicate', {
          queryKey,
          isCurrent: () => observer.hasListeners(),
          resume
        })
      ).toBe(false)
    );
    const previousAttempts = attempts;
    const previous = appQueryClient.getQueryState(queryKey)!;
    jest.setSystemTime(previous.errorUpdatedAt);
    await actAndWait(() => observer.refetch());
    expect(attempts).toBe(previousAttempts + 1);
    expect(appQueryClient.getQueryState(queryKey)).toMatchObject({
      error: failure,
      errorUpdatedAt: previous.errorUpdatedAt,
      errorUpdateCount: previous.errorUpdateCount + 1
    });
    await act(async () =>
      expect(
        await hook.result.current.hosts.showLinuxDoVerification('new request', {
          queryKey,
          isCurrent: () => observer.hasListeners(),
          resume
        })
      ).toBe(true)
    );
    expect(resume).not.toHaveBeenCalled();
  } finally {
    await act(async () => hook.result.current.hosts.closePanels());
    await hook.unmount();
    unsubscribe();
    observer.destroy();
  }
});

function realLoginInitialization() {
  return jest.requireActual<typeof import('../../../src/features/account/linuxDoLoginInitialization')>(
    '../../../src/features/account/linuxDoLoginInitialization'
  ).waitForLinuxDoLoginInitialization;
}

it('keeps a dedicated read verification on its originating tab with the measured bottom bar uncovered', async () => {
  let runtime!: AccountRuntime;
  const fetcher: Fetcher = async () => new Response('{}');
  const getRoute = () => focusedRoute;
  const hasRoute = (key: string) => key === 'feed-origin' || key === 'search-other';
  let focusedRoute = { key: 'feed-origin', tab: true, reading: false };
  let publishedRoute = focusedRoute;
  const { subscribe, notify } = createListenerSet();
  const publishFocus = () => {
    publishedRoute = focusedRoute;
    notify();
  };
  const getPublishedRoute = () => publishedRoute;
  const getScreen = (): 'feed' | 'search' => (focusedRoute.key === 'feed-origin' ? 'feed' : 'search');
  const closeComposer = jest.fn();
  const changePresentation = jest.fn();
  let renderedFeedActive = false;
  const handlers = new Set<Parameters<typeof BackHandler.addEventListener>[1]>();
  const register = jest.spyOn(BackHandler, 'addEventListener').mockImplementation((_event, handler) => {
    handlers.add(handler);
    return { remove: () => handlers.delete(handler) };
  });
  function Harness() {
    const inFeed = focusedRoute.key === 'feed-origin';
    useLayoutEffect(() => {
      renderedFeedActive = inFeed;
      return () => {
        renderedFeedActive = false;
      };
    }, [inFeed]);
    runtime = useAccountRuntime({
      ...accountDefaults,
      visibleContentSources: ['linuxdo'],
      fetcher,
      notify: () => undefined,
      isAccountCenterFocused: () => false,
      recoveryNavigation: { getPublishedRoute, getRoute, hasRoute, subscribe, tabBarHeight: 68 },
      isMoreSectionActive: () => false
    });
    useAppBackHandler({
      routesReady: runtime.read.sessionsReady,
      linuxDoVerificationVisible: runtime.hosts.linuxDoVerificationVisible,
      closeTopmostAccountSurface: runtime.hosts.closeTopmostSurface,
      getCurrentScreen: getScreen,
      subscribeNavigation: subscribe
    });
    return (
      <>
        <ComposerBottomSheet
          dark={false}
          visible
          presentation="fullscreen"
          onOpenChange={closeComposer}
          onPresentationChange={changePresentation}
        >
          {() => <Text>回复编辑器</Text>}
        </ComposerBottomSheet>
        {runtime.hosts.element}
      </>
    );
  }

  try {
    const view = await render(<Harness />, { wrapper: QueryTestWrapper });
    await waitFor(() => expect(runtime.read.sessionsReady).toBe(true));
    const resume = jest.fn(async () => 'completed' as const);
    const recovery = { queryKey: ['inline-read'], dismissalGroup: {}, isCurrent: () => renderedFeedActive, resume };
    await act(async () => expect(await runtime.hosts.showLinuxDoVerification('read', recovery)).toBe(true));
    expect(runtime.hosts.linuxDoVerificationVisible).toBe(true);
    const panel = view.getByTestId('linuxdo-read-recovery');
    expect(panel).toHaveStyle({ bottom: 68 });
    const document = await view.findByTestId('login-webview');

    focusedRoute = { ...focusedRoute, key: 'search-other' };
    let lateAccepted: boolean | undefined;
    await act(async () => {
      const previousFeedRead = { ...recovery, queryKey: ['feed-background-result'] };
      lateAccepted = await runtime.hosts.showLinuxDoVerification('late feed result', previousFeedRead);
    });
    await act(async () => publishFocus());
    expect(view.queryByTestId('linuxdo-read-recovery')).toBeNull();
    expect(lateAccepted).toBe(false);
    expect(view.getByTestId('linuxdo-read-recovery', { includeHiddenElements: true }).props.pointerEvents).toBe('none');
    expect(view.getByTestId('login-webview', hiddenPages) === document).toBe(true);
    expect(runtime.hosts.closeTopmostSurface()).toBeNull();

    focusedRoute = { ...focusedRoute, key: 'feed-origin' };
    await act(async () => publishFocus());
    expect(loginPage(view) === document).toBe(true);
    changePresentation.mockClear();
    await act(async () =>
      expect(
        [...handlers].reverse().some((handle) => handle({ type: 'hardwareBackPress', timeStamp: Date.now() }))
      ).toBe(true)
    );
    await waitFor(() => expect(view.queryByTestId('linuxdo-read-recovery')).toBeNull());
    expectNoCalls({ closeComposer, changePresentation });
    const sameBlock = { ...recovery, queryKey: ['inline-linuxdo-feed'] };
    await act(async () => {
      expect(await runtime.hosts.showLinuxDoVerification('related read', sameBlock)).toBe(false);
      expect(await runtime.hosts.showLinuxDoVerification('explicit read', { ...sameBlock, explicit: true })).toBe(true);
    });
    expect(view.getByTestId('linuxdo-read-recovery')).toBeTruthy();
    expect(resume).not.toHaveBeenCalled();

    focusedRoute = { ...focusedRoute, key: 'search-other' };
    await act(async () => publishFocus());
    const gate = Promise.withResolvers<void>();
    const saveMarker = accountSessionStore.markAccountSessionHandoffPending;
    const mark = jest
      .spyOn(accountSessionStore, 'markAccountSessionHandoffPending')
      .mockImplementationOnce(async (...args) => {
        await gate.promise;
        await saveMarker(...args);
      });
    try {
      await openLogin(runtime, 'linuxdo');
      await waitFor(() => expect(mark).toHaveBeenCalledTimes(1));
      expect(view.queryByTestId('login-webview')).toBeNull();
      expect(runtime.read.readGateway.getReadPlan('linuxdo', 'account-data')).toMatchObject({ state: 'blocked' });
    } finally {
      await act(async () => gate.resolve());
      mark.mockRestore();
    }
    await waitFor(async () => {
      const saved = await AsyncStorage.getItem('account-session.v1.linuxdo');
      expect(saved && JSON.parse(saved)).toMatchObject({ handoffPending: true });
    });
    expect(runtime.read.readGateway.getReadPlan('linuxdo', 'account-data')).toMatchObject({ state: 'blocked' });
    expect(view.queryByTestId('linuxdo-read-recovery')).toBeNull();
    expect(await view.findByTestId('custom-login-form-view')).toBeTruthy();
  } finally {
    register.mockRestore();
  }
});

function readingOptions() {
  return {
    ...accountDefaults,
    visibleContentSources: ['linuxdo'] as Source[],
    notify: jest.fn(),
    isMoreSectionActive: () => false
  };
}
function startReading(reading: NonNullable<AccountRuntime['read']['readGateway']['reading']>) {
  const session = reading.begin('12');
  session.visible([1]);
  session.active(true);
  return session;
}

it('accepts fresh server reading after changing the NodeSeek recovery setting', async () => {
  await saveAccountSessionSnapshot(linuxDoSnapshot());
  const localIdentity = Promise.withResolvers<null>();
  defaultStorageRead.mockReturnValue(localIdentity.promise);
  let lastRead = 20;
  const fetcher = mockFetcher(async () =>
    jsonTextResponse({ id: 12, last_read_post_number: lastRead, highest_post_number: 250 })
  );
  const options = { ...readingOptions(), fetcher };
  const hook = await renderHook(
    ({ threshold }: { threshold: number }) => useAccountRuntime({ ...options, nodeSeekRecoveryThreshold: threshold }),
    { initialProps: { threshold: 1 }, wrapper: QueryTestWrapper }
  );
  try {
    const reading = hook.result.current.read.readGateway.reading!;
    expect(reading.scope()).toBeNull();
    await act(async () => localIdentity.resolve(null));
    await waitFor(() => expect(hook.result.current.read.sessionsReady).toBe(true));
    await confirmFixtureAccounts(() => hook.result.current, 'linuxdo');
    expect(reading.scope()).toBe('linuxdo:alice:0');
    await act(async () => {
      await hook.result.current.read.readGateway.getTopicReading('12', { trackVisit: true });
      await hook.result.current.read.readGateway.getTopicReading('12', { trackVisit: true });
    });
    expect(reading.state()['12'].server.lastReadPostNumber).toBe(20);
    await hook.rerender({ threshold: 2 });
    lastRead = 200;
    await actAndWait(() => hook.result.current.read.readGateway.getTopicReading('12', { trackVisit: true }));
    expect(hook.result.current.read.readGateway.reading!.state()['12'].server.lastReadPostNumber).toBe(200);
    expect(hook.result.current.read.readGateway.reading).toBe(reading);
    expect(fetcher).toHaveBeenCalledTimes(3);
  } finally {
    await act(async () => {
      localIdentity.resolve(null);
      await localIdentity.promise;
      await hook.unmount();
    });
  }
});

function timingPosts(calls: Parameters<Fetcher>[]) {
  return calls
    .filter(([url]) => url.endsWith('/topics/timings'))
    .map(([, init]) => [...new URLSearchParams(init?.body as string)].sort());
}

function singleFloorTiming(topic: string, floor: number, milliseconds: number) {
  const duration = String(milliseconds);
  return [
    [`timings[${floor}]`, duration],
    ['topic_id', topic],
    ['topic_time', duration]
  ];
}

function setupReadingClock() {
  jest.useFakeTimers({ doNotFake: ['performance'] });
  let clock = 0;
  const monotonic = jest.spyOn(performance, 'now').mockImplementation(() => clock);
  const advance = async (milliseconds: number) => {
    await act(async () => {
      for (let elapsed = 0; elapsed < milliseconds; elapsed += 1000) {
        clock += 1000;
        await jest.advanceTimersByTimeAsync(1000);
      }
    });
  };
  return { advance, monotonic };
}

it.each(['pending', 'visible'] as const)(
  'retires a %s reading challenge when another topic covers the retained route',
  async (stage) => {
    const { advance, monotonic } = setupReadingClock();
    const held = Promise.withResolvers<void>();
    const { subscribe, notify } = createListenerSet();
    let route = { key: 'topic-a', tab: false, reading: true };
    let first = true;
    const fetcher = mockFetcher(async (url) => {
      if (url.endsWith('/session/csrf')) return jsonTextResponse({ csrf: 'fixture' });
      if (url.endsWith('/topics/timings') && first) {
        first = false;
        if (stage === 'pending') await held.promise;
        return challengeResponse(403);
      }
      return new Response('');
    });
    await saveAccountSessionSnapshot(linuxDoSnapshot());
    const { mount, runtime } = createSiteHost('linuxdo', fetcher, 'topic', {
      getPublishedRoute: () => route,
      getRoute: () => route,
      hasRoute: () => true,
      subscribe
    });
    const view = await mount();
    try {
      await waitFor(() => expect(runtime().read.sessionsReady).toBe(true));
      await confirmFixtureAccounts(runtime, 'linuxdo');
      const reading = runtime().read.readGateway.reading!;
      const retained = startReading(reading);
      await advance(1000);
      expect(timingPosts(fetcher.mock.calls)).toHaveLength(1);
      expect(runtime().hosts.linuxDoVerificationVisible).toBe(stage === 'visible');
      await act(async () => {
        retained.active(false);
        route = { ...route, key: 'topic-b' };
        notify();
      });
      await act(async () => held.resolve());
      await advance(1000);
      expect(view.queryByTestId('linuxdo-read-recovery', hiddenPages)).toBeNull();
      const next = reading.begin('13');
      next.visible([1]);
      next.active(true);
      await advance(1000);
      expect(timingPosts(fetcher.mock.calls)).toEqual([
        singleFloorTiming('12', 1, 1000),
        singleFloorTiming('13', 1, 1000)
      ]);
    } finally {
      held.resolve();
      await view.unmount();
      monotonic.mockRestore();
      jest.useRealTimers();
    }
  }
);

it('resumes visible floors after a slow same-account recheck save without another navigation or render', async () => {
  const { advance, monotonic } = setupReadingClock();
  const probe = Promise.withResolvers<Response>();
  const fetcher = mockFetcher(async (url) => {
    if (url.endsWith('/session/current.json')) return probe.promise;
    if (url.endsWith('/session/csrf')) return jsonTextResponse({ csrf: 'fixture' });
    if (url.endsWith('/topics/timings')) return new Response('');
    throw new Error('Unexpected reading request');
  });
  const hook = await renderRuntime(fetcher);
  const { marker: saved, write: save } = pendingAccountSave();
  try {
    const reading = hook.result.current.read.readGateway.reading!;
    const epoch = hook.result.current.read.forumSessionEpochs.linuxdo;
    const { pending } = await actStart(() => hook.result.current.write.requestAccountRecheck('linuxdo', epoch));
    const verifying = () => hook.result.current.read.accountSessionViewModels.linuxdo.isVerifying;
    await waitForState(() => expect(verifying()).toBe(true));
    await act(() => probe.resolve(linuxDoCurrentUserResponse('alice', 'alice')));
    await waitForState(() => {
      expect(save).toHaveBeenCalledTimes(1);
      expect(verifying()).toBe(false);
    });
    const session = startReading(reading);
    await advance(2000);
    expect(reading.state()['12']?.readPosts[1]).toBeUndefined();
    expect(timingPosts(fetcher.mock.calls)).toHaveLength(0);

    await actResolveAndWait(saved, () => expect(pending).resolves.toBe(true));
    await advance(1000);
    expect(reading.state()['12']?.readPosts[1]).toBe(true);
    expect(timingPosts(fetcher.mock.calls)).toEqual([singleFloorTiming('12', 1, 1000)]);
    await act(async () => session.end());
  } finally {
    probe.resolve(linuxDoCurrentUserResponse('alice', 'alice'));
    saved.resolve();
    await hook.unmount();
    monotonic.mockRestore();
  }
});

it.each(['csrf', 'timings'] as const)(
  'preserves in-flight %s and paused reading when its transport changes',
  async (stage) => {
    const { advance, monotonic } = setupReadingClock();
    const { promise: pending, resolve: complete } = Promise.withResolvers<Response>();
    const heldRequestPath = stage === 'csrf' ? '/session/csrf' : '/topics/timings';
    const oldFetcher = mockFetcher(async (url) =>
      url.endsWith(heldRequestPath) ? pending : jsonTextResponse({ csrf: 'same-transport-identity' })
    );
    const nextFetcher = mockFetcher(async () => new Response(''));
    const options = readingOptions();
    await saveAccountSessionSnapshot(linuxDoSnapshot());
    const hook = await renderHook(
      (props: { fetcher: Fetcher; appActive: boolean }) => useAccountRuntime({ ...options, ...props }),
      { initialProps: { fetcher: oldFetcher, appActive: true }, wrapper: QueryTestWrapper }
    );
    const postBodies = () => timingPosts([...oldFetcher.mock.calls, ...nextFetcher.mock.calls]);
    try {
      await waitFor(() => expect(hook.result.current.read.sessionsReady).toBe(true));
      await confirmFixtureAccounts(() => hook.result.current, 'linuxdo');
      const reading = hook.result.current.read.readGateway.reading!;
      const session = startReading(reading);
      await advance(1000);
      await waitFor(() =>
        expect(oldFetcher.mock.calls.find(([url]) => url.endsWith(heldRequestPath))?.[1]?.signal?.aborted).toBe(false)
      );
      const heldSignal = oldFetcher.mock.calls.find(([url]) => url.endsWith(heldRequestPath))?.[1]?.signal;
      session.visible([2]);
      await advance(5000);
      const startedOnOldTransport = oldFetcher.mock.calls.length;
      await hook.rerender({ fetcher: nextFetcher, appActive: false });
      expect(heldSignal?.aborted).toBe(false);
      await act(async () => {
        complete(stage === 'csrf' ? jsonTextResponse({ csrf: 'same-transport-identity' }) : new Response(''));
      });
      const sent = [singleFloorTiming('12', 1, 1000), singleFloorTiming('12', 2, 5000)];
      expect(postBodies()).toEqual(sent);
      await advance(10000);
      expect(postBodies()).toHaveLength(2);
      session.visible([3]);
      await hook.rerender({ fetcher: nextFetcher, appActive: true });
      await advance(1000);
      await act(async () => session.end());
      expect(postBodies()).toEqual([...sent, singleFloorTiming('12', 3, 1000)]);
      expect(oldFetcher).toHaveBeenCalledTimes(startedOnOldTransport);
      expect(nextFetcher.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(
        Array(stage === 'csrf' ? 3 : 2).fill('/topics/timings')
      );
      expect(reading.state()['12'].anchor).toEqual({ floor: 3 });
    } finally {
      await act(async () => {
        complete(new Response(stage === 'csrf' ? JSON.stringify({ csrf: 'same-transport-identity' }) : ''));
        await pending;
        await hook.unmount();
      });
      monotonic.mockRestore();
    }
  }
);

it.each([
  { stage: 'csrf', transition: 'changed' },
  { stage: 'timings', transition: 'changed' },
  { stage: 'csrf', transition: 'disabled' },
  { stage: 'timings', transition: 'anonymous' }
] as const)(
  'isolates pending reading at $stage when the account becomes $transition',
  async ({ stage, transition }) => {
    const { advance, monotonic } = setupReadingClock();
    const { promise: pending, resolve: complete } = Promise.withResolvers<Response>();
    let held = false;
    const fetcher = mockFetcher(async (url) => {
      if (!held && url.endsWith(stage === 'csrf' ? '/session/csrf' : '/topics/timings')) {
        held = true;
        return pending;
      }
      return url.endsWith('/session/csrf') ? jsonTextResponse({ csrf: 'current-token' }) : new Response('');
    });
    let hook: Awaited<ReturnType<typeof renderRuntime>> | undefined;
    const postBodies = () => timingPosts(fetcher.mock.calls);
    try {
      hook = await renderRuntime(fetcher);
      const oldReading = hook.result.current.read.readGateway.reading!;
      const oldScope = oldReading.scope();
      const oldSession = startReading(oldReading);
      await advance(1000);
      expect(held).toBe(true);
      oldSession.visible([2]);
      await advance(5000);
      const expectedOldPosts = stage === 'timings' ? 1 : 0;
      expect(postBodies()).toHaveLength(expectedOldPosts);
      const heldSignal = fetcher.mock.calls[stage === 'csrf' ? 0 : 1][1]?.signal;

      const account = hook.result.current;
      if (transition === 'disabled') await hook.rerender({ visibleContentSources: [] });
      else
        await act(async () => {
          if (transition === 'changed') await switchLinuxDoAccount(account, 'bob');
          else account.hosts.element.props.session.updateLinuxDoSession({ type: 'cleared' });
        });
      await waitFor(() => expect(heldSignal?.aborted).toBe(true));
      expect(appQueryClient.getQueryData(discourseReadingQueryKey(oldScope))).toBeUndefined();
      const current = hook.result.current.read.readGateway.reading!;
      expect(current.state()).toEqual({});
      const newSession = current.begin('13');
      newSession.visible([1]);
      newSession.active(true);
      await advance(1000);
      await act(async () => newSession.end());
      expect(postBodies()).toEqual([
        ...(stage === 'timings' ? [singleFloorTiming('12', 1, 1000)] : []),
        ...(transition === 'changed' ? [singleFloorTiming('13', 1, 1000)] : [])
      ]);
      await act(async () => {
        complete(
          stage === 'csrf'
            ? jsonTextResponse({ csrf: 'stale-token' })
            : jsonTextResponse({ errors: ['登录状态已失效'] }, { status: 401 })
        );
      });
      await advance(30000);
      expect(postBodies()).toHaveLength(expectedOldPosts + (transition === 'changed' ? 1 : 0));
      expect(current.state()['12']).toBeUndefined();
      if (transition === 'changed') {
        expect(hook.result.current.read.accountSessionViewModels.linuxdo.currentUser?.username).toBe('bob');
        expect(current.state()['13'].server.lastReadPostNumber).toBe(1);
        expect(fetcher.mock.calls.filter(([url]) => url.endsWith('/session/csrf'))).toHaveLength(2);
      } else {
        expect(current.scope()).toBeNull();
        expect(current.state()).toEqual({});
      }
      if (transition === 'disabled') {
        await hook.rerender({ visibleContentSources: ['linuxdo'] });
        oldSession.visible([3]);
        oldSession.active(true);
        await advance(1000);
        expect(postBodies()).toHaveLength(expectedOldPosts);
        expect(current.state()).toEqual({});
        const resumed = hook.result.current.read.readGateway.reading!.begin('13');
        resumed.visible([1]);
        resumed.active(true);
        await advance(1000);
        await act(async () => resumed.end());
        expect(postBodies().at(-1)).toEqual(singleFloorTiming('13', 1, 1000));
      }
      await act(async () => oldSession.end());
      expect(hook.result.current.hosts.linuxDoVerificationVisible).toBe(false);
    } finally {
      complete(new Response(''));
      await hook?.unmount();
      monotonic.mockRestore();
    }
  }
);

it('pauses reading behind read recovery and resumes without replacing account progress', async () => {
  const { advance, monotonic } = setupReadingClock();
  const queryKey = ['reading-recovery-overlay'];
  const observer = new QueryObserver(appQueryClient, {
    queryKey,
    queryFn: async () => ({}),
    initialData: {},
    staleTime: Infinity
  });
  const unsubscribe = observer.subscribe(() => undefined);
  const fetcher = mockFetcher(async (url) =>
    url.endsWith('/session/csrf') ? jsonTextResponse({ csrf: 'test' }) : new Response('')
  );
  let mounted: Awaited<ReturnType<typeof renderSiteRuntime>> | undefined;
  try {
    await saveAccountSessionSnapshot(linuxDoSnapshot());
    const { view, runtime } = (mounted = await renderSiteRuntime('linuxdo', fetcher));
    await confirmFixtureAccounts(runtime, 'linuxdo');
    const reading = runtime().read.readGateway.reading!;
    const scope = reading.scope();
    const accountBefore = runtime().read.accountSessionViewModels.linuxdo;
    const epochBefore = runtime().read.forumSessionEpochs.linuxdo;
    const plan = runtime().read.readGateway.getReadPlan('linuxdo', 'topic');
    const session = reading.begin('12');
    session.visible([1], { floor: 1 });
    session.active(true);
    await advance(1000);
    expect(reading.state()['12'].readPosts[1]).toBe(true);
    await actAndWait(() =>
      runtime().hosts.showLinuxDoVerification('读取需要验证', {
        queryKey,
        isCurrent: () => true,
        resume: async () => 'completed' as const
      })
    );
    expect(runtime().hosts.linuxDoVerificationVisible).toBe(true);
    expect(runtime().read.readGateway.getReadPlan('linuxdo', 'topic')).toEqual(plan);
    session.visible([2], { floor: 2 });
    await advance(10000);
    expect(reading.state()['12'].readPosts[2]).toBeUndefined();
    expect(reading.state()['12'].anchor).toEqual({ floor: 1 });
    expect(reading.scope()).toBe(scope);
    await pressLabels(view, '关闭');
    await waitFor(() => expect(runtime().hosts.linuxDoVerificationVisible).toBe(false));
    expect(runtime().read.accountSessionViewModels.linuxdo).toEqual(accountBefore);
    expect(runtime().read.forumSessionEpochs.linuxdo).toBe(epochBefore);
    expect(fetcher.mock.calls.filter(([url]) => url.endsWith('/session/current.json'))).toHaveLength(0);
    expect(runtime().read.readGateway.reading).toBe(reading);
    await advance(1000);
    expect(reading.state()['12'].readPosts[2]).toBe(true);
    await act(async () => session.end());
    expect(timingPosts(fetcher.mock.calls)).toEqual([
      singleFloorTiming('12', 1, 1000),
      singleFloorTiming('12', 2, 1000)
    ]);
  } finally {
    await mounted?.view.unmount();
    unsubscribe();
    monotonic.mockRestore();
  }
});

it.each(['anonymous', 'same', 'changed', 'unknown'] as const)(
  'settles a category HTTP 400 through one concurrent account probe: %s',
  async (outcome) => {
    const { promise: pending, resolve: complete } = Promise.withResolvers<Response>();
    const fetcher = mockFetcher(async (input, init) => {
      const withUrl = (response: Response) => {
        Object.defineProperty(response, 'url', { value: input, configurable: true });
        return response;
      };
      if (input.endsWith('/site.json')) return withUrl(jsonTextResponse({ errors: ['分类读取失败'] }, { status: 400 }));
      if (input.endsWith('/session/current.json'))
        return browserFetchIntentFromInit(init)?.owner === 'account'
          ? pending
          : withUrl(jsonTextResponse({ current_user: { username: 'alice' } }));
      if (input.endsWith('/latest')) return withUrl(new Response('<html></html>'));
      throw new Error(`Unexpected test request: ${input}`);
    });
    const probes = () =>
      fetcher.mock.calls.filter(
        ([url, init]) => url.endsWith('/session/current.json') && browserFetchIntentFromInit(init)?.owner === 'account'
      );
    const hook = await renderRuntime(fetcher);
    const epoch = hook.result.current.read.forumSessionEpochs.linuxdo;
    try {
      await actAndWait(() =>
        expect(
          hook.result.current.read.readGateway.getLinuxDoTopicCreationContext({ source: 'linuxdo' })
        ).rejects.toMatchObject({ status: 400 })
      );
      await waitFor(() => expect(probes()).toHaveLength(1));
      await act(async () => {
        hook.result.current.write.requestAccountRecheck('linuxdo', epoch, 'trace-987');
      });
      expect(probes()).toHaveLength(1);
      await waitForState(() =>
        expect(hook.result.current.read.accountSessionViewModels.linuxdo).toMatchObject({
          isLoggedIn: true,
          isVerifying: true
        })
      );
      expect(hook.result.current.read.readGateway.getReadPlan('linuxdo', 'topic-creation-context')).toMatchObject({
        lane: 'authenticated'
      });
      await act(async () => {
        complete(
          outcome === 'unknown'
            ? jsonTextResponse({ errors: ['您需要登录才能执行此操作。'] }, { status: 403 })
            : jsonTextResponse({
                current_user: outcome === 'anonymous' ? null : { username: outcome === 'changed' ? 'bob' : 'alice' }
              })
        );
      });
      await waitFor(() => expect(hook.result.current.read.accountSessionViewModels.linuxdo.isVerifying).toBe(false));
      expect(hook.result.current.read.accountSessionViewModels.linuxdo.isLoggedIn).toBe(outcome !== 'anonymous');
      expect(hook.result.current.read.forumSessionEpochs.linuxdo).toBe(
        epoch + (outcome === 'anonymous' || outcome === 'changed' ? 1 : 0)
      );
      expect(hook.result.current.read.readGateway.getReadPlan('linuxdo', 'topic-creation-context')).toMatchObject(
        outcome === 'anonymous' ? { state: 'blocked', reason: 'login-required' } : { lane: 'authenticated' }
      );
      expect(hook.result.current.read.accountSessionViewModels.linuxdo.currentUser?.username).toBe(
        outcome === 'anonymous' ? undefined : outcome === 'changed' ? 'bob' : 'alice'
      );
      if (outcome === 'unknown')
        expect(hook.result.current.read.accountSessionViewModels.linuxdo.lastError).toBeTruthy();
      expect(probes()).toHaveLength(1);
      expect(fetcher.mock.calls.filter(([url]) => url.endsWith('/site.json'))).toHaveLength(1);
      expect(fetcher.mock.calls.filter(([url]) => url.endsWith('/session/current.json'))).toHaveLength(2);
      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            operation: 'account-reconcile',
            phase: 'intent',
            parentTraceId: expect.stringMatching(/^trace-/)
          }),
          expect.objectContaining({
            operation: 'account-reconcile',
            phase: 'guard',
            reason: 'duplicate',
            parentTraceId: 'trace-987'
          }),
          expect.objectContaining({ operation: 'account-reconcile', phase: 'finish' })
        ])
      );
    } finally {
      await act(async () => complete(jsonTextResponse({ current_user: { username: 'alice' } })));
    }
  }
);

describe('account ownership after a read requires login', () => {
  type Gateway = AccountRuntime['read']['readGateway'];
  const topic = {
    source: 'linuxdo' as const,
    path: '/t/900.json',
    read: (gateway: Gateway) => gateway.getTopic({ source: 'linuxdo', id: '900' }),
    blocked: { accessRequirement: { type: 'login' } },
    recovered: { id: '900', contentHtml: '<p>opening</p>', replies: [{ commentId: 1002, canEdit: true }] }
  };
  const category = {
    source: 'linuxdo' as const,
    path: '/site.json',
    read: (gateway: Gateway) => gateway.getFeed({ source: 'linuxdo', limit: 1 }),
    blocked: { items: [{ title: 'Readable feed' }], errors: {} },
    recovered: { items: [{ category: 'Recovered category' }], errors: {} }
  };
  const search = {
    source: 'linuxdo' as const,
    path: '/session/csrf.json',
    read: (gateway: Gateway) => gateway.searchTopics({ source: 'linuxdo', query: 'AI' }),
    blocked: { items: [] },
    recovered: { items: [{ id: '900', title: 'Recovered AI topic' }] }
  };
  const vote = {
    source: 'nodeseek' as const,
    path: '/api/vote/info/100',
    read: (gateway: Gateway) => gateway.getTopic({ source: 'nodeseek', id: '128' }),
    recovered: { polls: [{ id: '100', title: 'Recovered vote' }] }
  };
  const favorite = {
    source: 'yaohuo' as const,
    path: '/bbs/favlist.aspx',
    read: (gateway: Gateway) =>
      gateway.getTopic({
        source: 'yaohuo',
        id: '123',
        topic: {
          source: 'yaohuo',
          id: '123',
          title: 'Readable topic',
          author: 'alice',
          url: 'https://www.yaohuo.me/bbs-123.html',
          createdAt: '2026-05-20T00:00:00Z',
          replyCount: 0
        }
      }),
    recovered: { bookmarked: false, contentHtml: '<p>opening</p>' }
  };

  async function mountRead(
    entry: typeof topic | typeof category | typeof search | typeof vote | typeof favorite,
    status: number
  ) {
    const { source } = entry;
    const { id, username, response, snapshot } = accountIdentityFixture(source);
    await saveAccountSessionSnapshot(snapshot);
    const accountPath = { linuxdo: '/session/current.json', nodeseek: '/', yaohuo: '/wapindex.aspx' }[source];
    const probe = Promise.withResolvers<Response>();
    let restored = false;
    const routes: Record<string, () => Response> = {
      '/t/900.json': () =>
        json({
          id: 900,
          title: 'Readable topic',
          slug: 'readable',
          created_at: '2026-10-12T00:00:00Z',
          posts_count: 2,
          post_stream: {
            stream: [1001, 1002],
            posts: [
              { id: 1001, post_number: 1, username, cooked: '<p>opening</p>', created_at: '2026-10-12T00:00:00Z' },
              {
                id: 1002,
                post_number: 2,
                username: 'bob',
                cooked: '<p>reply</p>',
                created_at: '2026-10-12T00:01:00Z',
                can_edit: true
              }
            ]
          }
        }),
      '/site.json': () => json({ categories: [{ id: 5, name: 'Recovered category' }] }),
      '/session/csrf.json': () => json({ csrf: 'synthetic' }),
      '/search': () =>
        json({
          topics: restored
            ? [{ id: 900, title: 'Recovered AI topic', created_at: '2026-10-12T00:00:00Z', posts_count: 1 }]
            : [],
          posts: [],
          grouped_search_result: {}
        }),
      '/latest.json': () =>
        linuxDoListResponse([
          { id: 900, title: 'Readable feed', category_id: 5, created_at: '2026-10-12T00:00:00Z', posts_count: 1 }
        ]),
      '/api/vote/info/100': () => json({ id: 100, title: 'Recovered vote', options: [{ id: 1, text: 'yes' }] }),
      '/post-128-1': () =>
        new Response(
          '<html><head><title>Readable topic</title></head><body><a class="post-title" href="/post-128-1">Readable topic</a><div class="content-item" data-comment-id="1"><a href="/space/42">alice</a><article class="post-content"><p>opening <a href="nsapp://vote?id=100">nsapp://vote?id=100</a></p></article></div></body></html>'
        ),
      '/bbs/favlist.aspx': () => new Response('<title>收藏夹</title><div class="empty-state">暂无收藏</div>'),
      '/bbs-123.html': () =>
        new Response(
          '<div class="content">[标题] Readable topic (阅1) [时间] 2026-05-20 10:00</div><div class="subtitle"><a href="/userinfo.aspx">alice</a></div><div class="bbscontent"><!--listS--><p>opening</p><!--listE--></div>更多回帖(0)<a href="/bbs/book_list.aspx?classid=177">妖火茶馆</a>'
        )
    };
    const fetcher = mockFetcher(async (input) => {
      const path = new URL(input).pathname;
      if (path === accountPath) return restored ? response() : probe.promise;
      if (path === entry.path && !restored)
        return source === 'linuxdo'
          ? json({ errors: ['您需要登录才能执行此操作。'], error_type: 'not_logged_in' }, status)
          : new Response('expired', { status });
      if (!routes[path]) throw new Error(`Unexpected account-chain request: ${input}`);
      return routes[path]();
    });
    const { view, runtime } = await renderSiteRuntime(source, fetcher);
    await confirmFixtureAccounts(runtime, source);
    const session = () => runtime().read.accountSessionViewModels[source];
    const epoch = () => runtime().read.forumSessionEpochs[source];
    const probes = () => fetcher.mock.calls.filter(([url]) => new URL(url).pathname === accountPath);
    const read = () => entry.read(runtime().read.readGateway);
    const expectReadOnly = () =>
      expect(fetcher.mock.calls.every(([, init]) => !init?.method || init.method === 'GET')).toBe(true);
    return {
      view,
      runtime,
      fetcher,
      probe,
      session,
      epoch,
      probes,
      read,
      expectReadOnly,
      id,
      username,
      restore: () => {
        restored = true;
      }
    };
  }

  it.each([
    { entry: topic, status: 403 },
    { entry: category, status: 401 },
    { entry: category, status: 403 },
    { entry: search, status: 403 },
    { entry: vote, status: 401 },
    { entry: favorite, status: 401 }
  ] as const)('restores $entry.path after HTTP $status and a confirmed login', async ({ entry, status }) => {
    const { source } = entry;
    const { view, runtime, fetcher, probe, session, epoch, probes, read, expectReadOnly, id, username, restore } =
      await mountRead(entry, status);
    const before = epoch();
    const closing = Promise.withResolvers<void>();
    try {
      if (status === 401) {
        probe.resolve(json({ current_user: null }));
        await actAndWait(() => expect(read()).rejects.toThrow(REQUEST_CANCELED_MESSAGE));
      } else {
        await actAndWait(() => expect(read()).resolves.toMatchObject(entry.blocked));
        await waitForState(() => expect(session()).toMatchObject({ isLoggedIn: true, isVerifying: true }));
        expect(probes()).toHaveLength(1);
        await act(() => probe.resolve(json({ current_user: null })));
      }
      const initialChecks = source === 'linuxdo' ? 1 : 0;
      expect(probes()).toHaveLength(initialChecks);
      await waitForState(() =>
        expect(session()).toMatchObject({
          isVerifying: false,
          isLoggedIn: false,
          identityTrust: 'none',
          status: source === 'linuxdo' ? 'anonymous' : 'expired'
        })
      );
      expect(epoch()).toBe(before + 1);
      await openLogin(runtime(), source);
      await enterUnifiedSiteLoginWebView(view);
      await view.findByTestId('login-webview');
      expect(probes()).toHaveLength(initialChecks);
      restore();
      if (source !== 'linuxdo') {
        const request = fetcher.getMockImplementation()!;
        fetcher.mockImplementationOnce(async (...args) => {
          await closing.promise;
          return request(...args);
        });
      }
      await pressTexts(view, '检测登录');
      await waitFor(() => expect(probes()).toHaveLength(initialChecks + 1));
      expect(view.queryByTestId('login-webview')).toBeNull();
      await act(() => closing.resolve());
      await waitForState(() =>
        expect(session()).toMatchObject({ isLoggedIn: true, identityTrust: 'confirmed', currentUser: { id, username } })
      );
      expect(epoch()).toBe(before + 2);
      const beforeRead = fetcher.mock.calls.length;
      await actAndWait(() => expect(read()).resolves.toMatchObject(entry.recovered));
      if (entry === search) {
        const paths = fetcher.mock.calls.slice(beforeRead).map(([url]) => new URL(url).pathname);
        expect(paths.filter((path) => path === search.path || path === '/search')).toEqual([search.path, '/search']);
      }
      expect(probes()).toHaveLength(initialChecks + 1);
      expect(epoch()).toBe(before + 2);
      expectReadOnly();
    } finally {
      probe.resolve(json({ current_user: null }));
      closing.resolve();
    }
  });

  it.each([
    { status: 404, outcome: 'same', username: 'alice', delta: 0, result: jsonUser('alice') },
    { status: 403, outcome: 'changed', username: 'bob', delta: 1, result: jsonUser('bob') },
    {
      status: 404,
      outcome: 'unknown',
      username: 'alice',
      delta: 0,
      result: () => json({ errors: ['您需要登录才能执行此操作。'] }, 403)
    }
  ])(
    'keeps the correct identity when the topic recheck is $outcome',
    async ({ status, outcome, username, delta, result }) => {
      const { fetcher, probe, session, epoch, probes, read, expectReadOnly, restore } = await mountRead(topic, status);
      const before = epoch();
      try {
        await actAndWait(() => expect(read()).resolves.toMatchObject(topic.blocked));
        await waitForState(() => expect(session()).toMatchObject({ isLoggedIn: true, isVerifying: true }));
        expect(probes()).toHaveLength(1);
        const count = fetcher.mock.calls.length;
        let held: ReturnType<typeof read> | undefined;
        if (outcome === 'same') {
          await act(() => {
            held = read();
          });
          expect(fetcher).toHaveBeenCalledTimes(count);
          restore();
        }
        await act(() => probe.resolve(result()));
        if (held) await actAndWait(() => expect(held).resolves.toMatchObject(topic.recovered));
        await waitForState(() =>
          expect(session()).toMatchObject({ isVerifying: false, isLoggedIn: true, currentUser: { username } })
        );
        expect(probes()).toHaveLength(1);
        expect(epoch()).toBe(before + delta);
        if (outcome === 'unknown') expect(session().lastError).toBeTruthy();
        expectReadOnly();
      } finally {
        probe.resolve(json({ current_user: null }));
      }
    }
  );
  function jsonUser(username: string) {
    return () => json({ current_user: { id: username, username } });
  }
});

it.each(['anonymous', 'unauthorized', 'same', 'unknown'] as const)(
  'reconciles concurrent NodeSeek notification USER NOT FOUND responses without replaying writes: %s',
  async (outcome) => {
    const noUser = outcome === 'anonymous' || outcome === 'unauthorized';
    const { response } = accountIdentityFixture('nodeseek');
    await saveAccountSessionSnapshot(linuxDoSnapshot());
    await saveAccountSessionSnapshot(yaohuoSnapshot());
    await saveNodeSeekAccount();
    const probe = Promise.withResolvers<Response>();
    let restored = false;
    const fetcher = mockFetcher(async (input) => {
      const path = new URL(input).pathname;
      if (path === '/') return restored ? response() : probe.promise;
      if (path === '/api/notification/reply-to-me/list')
        return restored ? json({ replyList: [] }) : json({ error: 'USER NOT FOUND' }, 500);
      if (path === '/api/notification/unread-count')
        return restored ? json({ atMe: 0, reply: 0, message: 0 }) : json({ error: 'USER NOT FOUND' }, 500);
      throw new Error(`Unexpected notification account request: ${input}`);
    });
    const { mount, runtime } = createSiteHost(['nodeseek', 'yaohuo'], fetcher, 'topic');
    const view = await settleLocalIdentityRestore('nodeseek', () => mount());
    await waitFor(() => expect(runtime().read.sessionsReady).toBe(true));
    await confirmFixtureAccounts(runtime, 'nodeseek', 'yaohuo');
    events.length = 0;
    const otherAccounts = {
      linuxdo: { status: 'logged-in', identityTrust: 'unknown', currentUser: { id: 'alice' } },
      yaohuo: { status: 'logged-in', identityTrust: 'confirmed', currentUser: { id: '7' } }
    };
    expect(runtime().read.accountSessionViewModels).toMatchObject(otherAccounts);
    expect(fetcher).not.toHaveBeenCalled();
    const epoch = runtime().read.forumSessionEpochs.nodeseek;
    const otherEpochs = {
      linuxdo: runtime().read.forumSessionEpochs.linuxdo,
      yaohuo: runtime().read.forumSessionEpochs.yaohuo
    };
    const gateway = createNotificationGateway({
      sourceAllowed: (source) => source === 'nodeseek',
      privateWriteAllowed: (source, identity) =>
        runtime().read.notificationSessionMatches(source, identity, 'settled-session'),
      privateAccessAllowed: (source, identity) =>
        runtime().read.notificationSessionMatches(source, identity, 'foreground-read'),
      requestSessionEpoch: (source) => runtime().read.forumSessionEpochs[source],
      onSessionExpired: (source, requestEpoch) => runtime().write.onSessionExpired(source, requestEpoch),
      requestAccountRecheck: (source, requestEpoch, trace) =>
        runtime().write.requestAccountRecheck(source, requestEpoch, trace),
      readAccess: (source) =>
        readForegroundNotificationAccess({
          source,
          session: runtime().read.accountSessionViewModels[source],
          fetcher: runtime().read.notificationFetcher,
          userAgent: runtime().read.getNodeSeekUserAgent()
        })
    });
    const probes = () => fetcher.mock.calls.filter(([url]) => new URL(url).pathname === '/');
    const list = () => gateway.listPage('nodeseek', { categoryId: 'replies', expectedIdentityKey: 'nodeseek:42' });
    try {
      await actAndWait(() =>
        Promise.all([
          expect(list()).rejects.toMatchObject({ reason: 'account-recheck-required' }),
          expect(gateway.readUnreadSnapshot('nodeseek')).rejects.toMatchObject({ reason: 'account-recheck-required' })
        ])
      );
      await waitFor(() => expect(probes()).toHaveLength(1));
      await waitForState(() =>
        expect(runtime().read.accountSessionViewModels.nodeseek).toMatchObject({
          isLoggedIn: true,
          identityTrust: 'confirmed',
          isVerifying: true,
          currentUser: { id: '42' }
        })
      );
      expect(runtime().read.forumSessionEpochs.nodeseek).toBe(epoch);
      expect(mockWebViewLoads).toEqual([]);
      await act(async () =>
        probe.resolve(
          outcome === 'anonymous'
            ? new Response('<html><head><meta name="nodeseekAccountState" content="anonymous"></head></html>')
            : outcome === 'unauthorized'
              ? new Response(null, { status: 401 })
              : outcome === 'unknown'
                ? json({ error: 'TEMPORARY_ERROR' }, 500)
                : response()
        )
      );
      await waitFor(() => expect(runtime().read.accountSessionViewModels.nodeseek.isVerifying).toBe(false));
      expect(runtime().read.accountSessionViewModels.nodeseek).toMatchObject(
        noUser
          ? {
              status: outcome === 'anonymous' ? 'verified' : 'anonymous',
              isLoggedIn: false,
              hasConfirmedAccount: false,
              identityTrust: 'none'
            }
          : { status: 'logged-in', isLoggedIn: true, identityTrust: 'confirmed', currentUser: { id: '42' } }
      );
      if (noUser) expect(runtime().read.accountSessionViewModels.nodeseek.currentUser).toBeUndefined();
      if (outcome === 'unknown') expect(runtime().read.accountSessionViewModels.nodeseek.lastError).toBeTruthy();
      expect(runtime().read.forumSessionEpochs.nodeseek).toBe(epoch + Number(noUser));
      expect(runtime().read.accountSessionViewModels).toMatchObject(otherAccounts);
      expect(runtime().read.forumSessionEpochs).toMatchObject(otherEpochs);
      expect(fetcher.mock.calls.every(([url]) => new URL(url).hostname === 'www.nodeseek.com')).toBe(true);
      expect(events.filter((event) => event.operation === 'account-reconcile' && event.phase === 'intent')).toEqual([
        expect.objectContaining({
          source: 'nodeseek',
          accountCheckTrigger: 'read-failure',
          parentTraceId: expect.any(String)
        })
      ]);
      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            source: 'nodeseek',
            operation: 'account-reconcile',
            phase: 'guard',
            reason: 'duplicate'
          })
        ])
      );
      expect(fetcher.mock.calls.filter(([url]) => new URL(url).pathname !== '/')).toHaveLength(2);
      if (noUser) {
        await expect(list()).rejects.toThrow('账号状态已变化');
        expect(fetcher).toHaveBeenCalledTimes(3);
        await openSiteLogin(runtime(), view, 'nodeseek');
        expect(probes()).toHaveLength(1);
        restored = true;
        const closingProbe = Promise.withResolvers<Response>();
        fetcher.mockReturnValueOnce(closingProbe.promise);
        try {
          await pressTexts(view, '检测登录');
          await waitFor(() => expect(probes()).toHaveLength(2));
          expect(view.queryByTestId('login-webview')).toBeNull();
        } finally {
          await act(async () => closingProbe.resolve(response()));
        }
        await waitForState(() =>
          expect(runtime().read.accountSessionViewModels.nodeseek).toMatchObject({
            isLoggedIn: true,
            identityTrust: 'confirmed',
            currentUser: { id: '42' }
          })
        );
        expect(runtime().read.forumSessionEpochs.nodeseek).toBe(epoch + 2);
        expect(fetcher.mock.calls.filter(([url]) => new URL(url).pathname !== '/')).toHaveLength(2);
        await act(async () => {
          await expect(list()).resolves.toMatchObject({ items: [], hasMore: false });
          await expect(gateway.readUnreadSnapshot('nodeseek')).resolves.toMatchObject({ total: 0 });
        });
        expect(probes()).toHaveLength(2);
      }
      expect(fetcher.mock.calls.every(([, init]) => !init?.method || init.method === 'GET')).toBe(true);
    } finally {
      await act(async () => probe.resolve(response()));
    }
  }
);

async function refreshBehindCookieBarrier(
  runtime: AccountRuntime,
  fetcher: jest.Mock,
  gate: PromiseWithResolvers<void>
) {
  const { pending } = await actStart(() => runtime.center.handleAccountCenterCommand({ type: 'refresh' }));
  expect(fetcher).not.toHaveBeenCalled();
  await actResolveAndWait(gate, () => pending);
}

it('awaits the native cookie handoff before an explicit refresh after login closes', async () => {
  const fetcher = jest.fn(async () => jsonTextResponse({ current_user: { id: 'alice', username: 'alice' } }));
  const hook = await renderRuntime(fetcher);
  await actAndWait(() => hook.result.current.hosts.showLinuxDoVerification('登录'));
  const gate = Promise.withResolvers<void>();
  cookieBarrier.mockImplementationOnce(() => gate.promise);
  await act(async () => hook.result.current.hosts.closePanels());
  expect(cookieBarrier.mock.calls.at(-1)?.slice(0, 3)).toEqual([false, 'surface-close', expect.any(Number)]);
  expect(fetcher).not.toHaveBeenCalled();
  const callsBeforeDuplicateClose = cookieBarrier.mock.calls.length;
  await act(async () => hook.result.current.hosts.closePanels());
  expect(cookieBarrier.mock.calls).toHaveLength(callsBeforeDuplicateClose);
  await refreshBehindCookieBarrier(hook.result.current, fetcher, gate);
  await waitForState(() => expect(fetcher).toHaveBeenCalledTimes(1));
});

it.each(['redirect', 'returning', 'missing-rt', 'changed', 'logged-out', 'missing-t'])(
  'checks prior identity after a 429 on forum navigation (%s)',
  async (scenario) => {
    const cookies = jest.mocked(readManagedCookieHeader);
    const previous = cookies.getMockImplementation()!;
    cookies.mockResolvedValue({
      status: 'ok',
      header:
        scenario === 'missing-rt'
          ? '_t=fixture'
          : ['logged-out', 'missing-t'].includes(scenario)
            ? ''
            : '_t=fixture; _rt=fixture'
    });
    await saveAccountSessionSnapshot(linuxDoSnapshot());
    const username = scenario === 'changed' ? 'bob' : 'alice';
    const loggedOut = scenario === 'logged-out';
    const current = jest.fn(async () =>
      loggedOut ? Response.json({ current_user: null }) : linuxDoCurrentUserResponse(username, username)
    );
    const { view, runtime } = await renderSiteRuntime('linuxdo', async (url) =>
      url === traceUrl ? traceResponse() : current()
    );
    try {
      await actAndWait(() => runtime().center.handleAccountCenterCommand({ type: 'open-linuxdo-verification' }));
      let web = await view.findByTestId('login-webview');
      const url = 'https://linux.do/latest';
      if (scenario !== 'redirect') {
        const cdk = 'https://cdk.linux.do/login';
        await loadWebPage(web, cdk);
        await reportChallengeCleared(web, cdk);
        web = loginPage(view);
        expect(web.props.source.uri).toBe(url);
      }
      await fireEvent(web, 'loadStart', { nativeEvent: { url, loading: true } });
      await fireEvent(web, 'httpError', { nativeEvent: { url, statusCode: 429 } });
      expect(view.getByText(/限制请求频率/)).toBeTruthy();
      await fireEvent(web, 'message', signedInPage(false, url + ':1234'));
      await pressLabels(view, '关闭');
      if (scenario === 'missing-rt') {
        await waitFor(() => expect(runtime().read.accountSessionViewModels.linuxdo.lastError).toContain('初始化'));
        expect(current).not.toHaveBeenCalled();
      } else await waitFor(() => expect(current).toHaveBeenCalledTimes(1));
      const confirmed = scenario === 'returning' || scenario === 'redirect';
      await waitForState(() =>
        expect(runtime().read.accountSessionViewModels.linuxdo.hasConfirmedAccount).toBe(confirmed)
      );
      await waitForState(() =>
        expect(runtime().read.accountSessionViewModels.linuxdo).toMatchObject({
          isVerifying: false,
          identityTrust: loggedOut ? 'none' : confirmed ? 'confirmed' : 'unknown'
        })
      );
      expect(runtime().read.accountSessionViewModels.linuxdo.currentUser?.username).toBe(
        loggedOut ? undefined : 'alice'
      );
      expect(runtime().hosts.linuxDoVerificationVisible).toBe(false);
      expect(runtime().read.forumSessionEpochs.linuxdo).toBe(loggedOut ? 1 : 0);
    } finally {
      cookies.mockImplementation(previous);
    }
  }
);

async function checkStandaloneVerification(runtime: () => AccountRuntime, view: AccountView) {
  await actAndWait(() => runtime().center.handleAccountCenterCommand({ type: 'open-linuxdo-verification' }));
  await view.findByTestId('login-webview');
  await pressTexts(view, '检测并继续');
}

it.each(['before', 'after'])(
  'ignores an obsolete website check completing %s the refreshed page closes',
  async (when) => {
    await saveAccountSessionSnapshot(linuxDoSnapshot());
    const cookies = jest.mocked(readManagedCookieHeader);
    const previous = cookies.getMockImplementation()!;
    cookies.mockResolvedValue({ status: 'ok', header: '_t=fixture; _rt=fixture' });
    const old = Promise.withResolvers<Response>();
    const current = jest
      .fn(async () => linuxDoCurrentUserResponse('alice', 'alice'))
      .mockImplementationOnce(() => old.promise);
    const { view, active, runtime } = await renderSiteRuntime('linuxdo', async (url) =>
      url === traceUrl ? traceResponse() : current()
    );
    try {
      await checkStandaloneVerification(runtime, view);
      await waitFor(() => expect(current).toHaveBeenCalledTimes(1));
      await active(false);
      await active(true);
      await pressLabels(view, '刷新页面');
      const web = await view.findByTestId('login-webview');
      const url = 'https://linux.do/latest';
      await fireEvent(web, 'loadStart', { nativeEvent: { url, loading: true } });
      await fireEvent(web, 'httpError', { nativeEvent: { url, statusCode: 429 } });
      await fireEvent(web, 'message', signedInPage(false, url + ':1234'));
      if (when === 'after') await pressLabels(view, '关闭');
      await actAndWait(() => old.resolve(linuxDoCurrentUserResponse('bob', 'bob')));
      expect(runtime().read.accountSessionViewModels.linuxdo.currentUser?.username).toBe('alice');
      expect(canReadNotifications(runtime(), 'linuxdo', 'bob')).toBe(false);
      if (when === 'before') await pressLabels(view, '关闭');
      await waitFor(() => expect(canReadNotifications(runtime(), 'linuxdo', 'alice')).toBe(true));
      expect(runtime().read.forumSessionEpochs.linuxdo).toBe(0);
      await expect(accountSessionStore.loadAccountSessionSnapshot('linuxdo')).resolves.toMatchObject({
        currentUser: { username: 'alice' }
      });
    } finally {
      cookies.mockImplementation(previous);
      old.resolve(linuxDoCurrentUserResponse('alice', 'alice'));
    }
  }
);

it.each(['server-error', 'partial'] as const)(
  'keeps the prior account on an inconclusive standalone verification result (%s)',
  async (failure) => {
    await saveAccountSessionSnapshot(linuxDoSnapshot());
    const { view, runtime, notify } = await renderSiteRuntime('linuxdo', async () => new Response('', { status: 503 }));
    const observation = jest.spyOn(accountRead, 'readAccountStatus');
    if (failure === 'partial') {
      observation.mockResolvedValueOnce({ session: createAccountSessionSnapshot('linuxdo'), failed: true });
    }
    await checkStandaloneVerification(runtime, view);
    await waitFor(() => expect(notify).toHaveBeenCalledWith(expect.stringContaining('主站访问暂时无法确认')));
    expect(runtime().hosts.linuxDoVerificationVisible).toBe(true);
    expect(runtime().read.accountSessionViewModels.linuxdo.currentUser?.id).toBe('alice');
    expect(runtime().read.forumSessionEpochs.linuxdo).toBe(0);
  }
);

it.each(['open-login', 'open-login-with-fill', 'open-linuxdo-verification'] as const)(
  'opens the real login host for %s during closing and ignores the previous close receipt',
  async (type) => {
    jest.useFakeTimers();
    const fetcher = jest.fn(async () => jsonTextResponse({ current_user: { id: 'alice', username: 'alice' } }));
    const { view, runtime } = await renderManualLogin(fetcher);
    const oldHandoff = Promise.withResolvers<void>();
    const verification = type === 'open-linuxdo-verification';
    const command = verification ? ({ type } as const) : ({ type, site: 'linuxdo' } as const);
    try {
      cookieBarrier.mockImplementationOnce(() => oldHandoff.promise);
      await pressLabels(view, '关闭');
      expect(view.queryByTestId('login-webview')).toBeNull();
      await act(async () => {
        await jest.advanceTimersByTimeAsync(100);
        await runtime().center.handleAccountCenterCommand(command);
        await runtime().center.handleAccountCenterCommand(command);
      });
      if (verification) {
        expect(runtime().hosts.linuxDoVerificationVisible).toBe(false);
        await advanceAccountTime(350);
        expect(runtime().hosts.linuxDoVerificationVisible).toBe(true);
        expect(view.getByText('linux.do 安全验证')).toBeTruthy();
        expect(loginPage(view).props.source.uri).toBe('https://cdk.linux.do/');
      } else {
        expect(runtime().hosts.linuxDoVerificationVisible).toBe(true);
        expect(view.getByText('登录 linux.do')).toBeTruthy();
        await advanceAccountTime(350);
        await enterUnifiedSiteLoginWebView(view);
        expect(loginPage(view).props.source.uri).toBe('https://linux.do/login');
      }
      const newPage = loginPage(view);
      const barriers = cookieBarrier.mock.calls.length;
      await act(async () => oldHandoff.resolve());
      expect(loginPage(view)).toBe(newPage);
      expect(cookieBarrier.mock.calls).toHaveLength(barriers);
      expect(fetcher).not.toHaveBeenCalled();
      expect(canReadNotifications(runtime(), 'linuxdo', 'alice')).toBe(false);
      await pressTexts(view, verification ? '检测并继续' : '检测登录');
      if (!verification) {
        await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
        await view.findByTestId('ambiguous-baseline-banner');
        expect(view.queryByTestId('login-webview')).toBeNull();
        expect(canReadNotifications(runtime(), 'linuxdo', 'alice')).toBe(false);
        await pressLabels(view, '关闭');
        await advanceAccountTime(350);
        expect(runtime().hosts.linuxDoVerificationVisible).toBe(false);
        expect(canReadNotifications(runtime(), 'linuxdo', 'alice')).toBe(false);
        await actAndWait(() => runtime().center.handleAccountCenterCommand(command));
        await enterUnifiedSiteLoginWebView(view);
        await pressTexts(view, '检测登录');
        await fireEvent.press(await view.findByTestId('confirm-ambiguous-account-button'));
      }
      await waitFor(() => expect(canReadNotifications(runtime(), 'linuxdo', 'alice')).toBe(true));
      expect(runtime().hosts.linuxDoVerificationVisible).toBe(false);
    } finally {
      oldHandoff.resolve();
    }
  }
);

function savedLinuxDoLogin() {
  return jest.spyOn(credentialVault, 'readForFill').mockResolvedValue({
    site: 'linuxdo',
    account: 'alice',
    password: 'local-fixture-secret',
    updatedAt: 1
  });
}
async function expectSavedLogin(view: AccountView, read: ReturnType<typeof savedLinuxDoLogin>) {
  await view.findByTestId('custom-login-form-view');
  await waitFor(() => expect(read).toHaveBeenCalledWith('linuxdo'));
  expect(view.getByTestId('custom-login-account-input').props.value).toBe('alice');
}

async function expectVerificationWithoutLoginFill(view: AccountView) {
  const url = 'https://linux.do/latest';
  expect(loginPage(view).props.source.uri).toBe(url);
  mockWebViewInjectJavaScript.mockClear();
  await fireEvent(loginPage(view), 'loadEnd', { nativeEvent: { url } });
  expect(mockWebViewInjectJavaScript.mock.calls).toEqual([[LINUXDO_WEBVIEW_PROBE_SCRIPT]]);
}

it.each(['navigation', 'background', 'disabled', 'verification'] as const)(
  'clears a queued credential fill on %s before a subsequent verification surface',
  async (exit) => {
    jest.useFakeTimers();
    const fetcher = jest.fn(async () => jsonTextResponse({ current_user: { id: 'alice', username: 'alice' } }));
    const { view, runtime, change } = await renderManualLogin(fetcher);
    let verification: Promise<boolean> | undefined;
    await pressLabels(view, '关闭');
    await act(async () => {
      runtime().hosts.element.props.openWebLogin('linuxdo', true);
    });
    if (exit === 'navigation') await act(async () => runtime().hosts.closePanels());
    if (exit === 'background') {
      await change({ active: false });
      await change({ active: true });
    }
    if (exit === 'disabled') {
      await change({ enabled: false });
      await change({ enabled: true });
    }
    if (exit === 'verification') {
      await act(async () => {
        verification = runtime().hosts.showLinuxDoVerification('需要验证');
      });
    }
    await advanceAccountTime(450);
    if (exit !== 'verification') {
      expect(runtime().hosts.linuxDoVerificationVisible).toBe(false);
      await act(async () => runtime().hosts.showLinuxDoVerification('需要验证'));
      await advanceAccountTime(100);
    } else await verification;
    await expectVerificationWithoutLoginFill(view);
  }
);

it('keeps a queued saved-login fill when the closed login marker fails', async () => {
  jest.useFakeTimers();
  await saveAccountSessionSnapshot(linuxDoSnapshot());
  const { view, runtime, notify } = await renderSiteRuntime('linuxdo', async () => Response.json({}));
  const { marker, mark } = pendingHandoff();
  try {
    await act(async () => runtime().hosts.element.props.openWebLogin('linuxdo', false));
    expect(mark).toHaveBeenCalledTimes(1);
    expect(view.queryByTestId('login-webview')).toBeNull();
    await pressLabels(view, '关闭');
    await act(async () => runtime().hosts.element.props.openWebLogin('linuxdo', true));
    expect(runtime().hosts.linuxDoVerificationVisible).toBe(false);
    expect(runtime().center.credentials.pendingCredentialFillSite).toBe('linuxdo');

    await act(async () => marker.reject(new Error('storage unavailable')));

    expect(runtime().center.credentials.pendingCredentialFillSite).toBe('linuxdo');
    expect(notify).not.toHaveBeenCalledWith('登录会话保存失败，请关闭后重试');
    await advanceAccountTime(450);
    const browser = loginPage(view);
    expect(browser.props.source.uri).toBe(LOGIN_FORM_ADAPTERS.linuxdo.loginUrl);
    await fireEvent(browser, 'loadEnd', { nativeEvent: { url: LOGIN_FORM_ADAPTERS.linuxdo.loginUrl } });
    expect(mockWebViewInjectJavaScript).toHaveBeenCalledWith(LOGIN_FORM_ADAPTERS.linuxdo.probeScript(1));
  } finally {
    marker.resolve();
  }
});

it('keeps a new credential fill when manual login replaces a queued verification', async () => {
  jest.useFakeTimers();
  const read = savedLinuxDoLogin();
  const fetcher = jest.fn(async () => jsonTextResponse({ current_user: { id: 'alice', username: 'alice' } }));
  const { view, runtime } = await renderManualLogin(fetcher);
  let verification!: Promise<boolean>;
  await pressLabels(view, '关闭');
  await act(async () => {
    await runtime().center.handleAccountCenterCommand({ type: 'open-login-with-fill', site: 'linuxdo' });
    verification = runtime().hosts.showLinuxDoVerification('需要验证');
    await runtime().center.handleAccountCenterCommand({ type: 'open-login-with-fill', site: 'linuxdo' });
  });
  await expect(verification).resolves.toBe(false);
  await advanceAccountTime(450);
  await expectSavedLogin(view, read);
});

it('retries a failed close handoff before the account-center refresh and releases private access only afterward', async () => {
  const fetcher = jest.fn(async () => jsonTextResponse({ current_user: { id: 'alice', username: 'alice' } }));
  const hook = await renderRuntime(fetcher);
  await actAndWait(() => hook.result.current.hosts.showLinuxDoVerification('登录'));
  cookieBarrier.mockRejectedValueOnce(new Error('disk unavailable'));
  await act(async () => hook.result.current.hosts.closePanels());
  expect(fetcher).not.toHaveBeenCalled();
  await waitFor(() => expect(hook.result.current.read.statusBusy).toBe(false));
  expect(canReadNotifications(hook.result.current, 'linuxdo', 'alice')).toBe(false);
  const gate = Promise.withResolvers<void>();
  cookieBarrier.mockImplementationOnce(() => gate.promise);
  await refreshBehindCookieBarrier(hook.result.current, fetcher, gate);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(canReadNotifications(hook.result.current, 'linuxdo', 'alice')).toBe(true);
});

it('still retries a failed linux.do cookie release after opening and closing NodeSeek login', async () => {
  const fetcher = mockFetcher(async (url) => {
    if (url === 'https://linux.do/session/current.json') return linuxDoCurrentUserResponse('alice', 'alice');
    return new Response('<meta name="nodeseekAccountState" content="anonymous">');
  });
  const hook = await renderRuntime(fetcher, ['linuxdo', 'nodeseek']);
  const barrier = cookieBarrier;
  await act(async () =>
    expect(
      await hook.result.current.hosts.showLinuxDoVerification('继续读取', currentReadRecovery(['fixture-topic']))
    ).toBe(true)
  );
  barrier.mockRejectedValueOnce(new Error('close handoff unavailable'));
  await act(() => hook.result.current.hosts.closePanels());
  expect(hook.notify).toHaveBeenCalledWith('登录会话交接未完成，请刷新账号页面重试。');
  await openLogin(hook.result.current, 'nodeseek');
  expect(hook.result.current.hosts.surfaces.nodeseek).toBe(true);
  await act(() => hook.result.current.hosts.closeTopmostSurface());
  expect(hook.result.current.hosts.surfaces.nodeseek).toBe(false);

  const started = barrier.mock.calls.length;
  const linuxDoProbes = () => fetcher.mock.calls.filter(([url]) => url === 'https://linux.do/session/current.json');
  const gate = Promise.withResolvers<void>();
  barrier.mockImplementationOnce(() => gate.promise);
  let refresh: Promise<unknown> | undefined;
  try {
    await act(() => {
      refresh = hook.result.current.read.reconcileAccountStatus('linuxdo');
    });
    expect(barrier.mock.calls.slice(started).map(([blocked, reason]) => [blocked, reason])).toEqual([
      [false, 'surface-close']
    ]);
    expect(linuxDoProbes()).toHaveLength(0);
    await actResolveAndWait(gate, () => refresh);
    expect(linuxDoProbes()).toHaveLength(1);
  } finally {
    barrier.mockReset().mockResolvedValue(undefined);
    gate.resolve();
    await refresh;
  }
});

it.each(['in-flight', 'unconfirmed'] as const)(
  'retires a %s linux.do cookie release when the source is disabled',
  async (phase) => {
    const fetcher = mockFetcher(async () => linuxDoCurrentUserResponse('alice', 'alice'));
    const hook = await renderRuntime(fetcher);
    const barrier = cookieBarrier;
    const gate = Promise.withResolvers<void>();
    const fail = () => gate.reject(new Error('old release failed'));
    await actAndWait(() =>
      hook.result.current.hosts.showLinuxDoVerification('继续读取', currentReadRecovery(['fixture-topic']))
    );
    barrier.mockImplementationOnce(() => gate.promise);
    await act(() => hook.result.current.hosts.closePanels());
    expect(barrier.mock.calls.at(-1)?.slice(0, 2)).toEqual([false, 'surface-close']);
    if (phase === 'unconfirmed') await act(fail);
    hook.notify.mockClear();
    const started = barrier.mock.calls.length;
    try {
      await hook.rerender({ visibleContentSources: [] });
      if (phase === 'in-flight') await act(fail);
      expect(hook.notify).not.toHaveBeenCalled();
      await expect(hook.result.current.read.reconcileAccountStatus('linuxdo')).resolves.toEqual({ status: 'stale' });
      expect(fetcher).not.toHaveBeenCalled();

      await hook.rerender({ visibleContentSources: ['linuxdo'] });
      await actAndWait(() => hook.result.current.read.reconcileAccountStatus('linuxdo'));
      expect(barrier.mock.calls.slice(started).map(([blocked, reason]) => [blocked, reason])).toEqual([
        [true, 'source-change'],
        [false, 'source-change']
      ]);
      expect(fetcher).toHaveBeenCalledTimes(1);
    } finally {
      gate.resolve();
    }
  }
);

it('does not re-block linux.do cookies when a retired login marker resolves after re-enabling', async () => {
  await saveAccountSessionSnapshot(linuxDoSnapshot());
  const fetcher = jest.fn(async () => linuxDoCurrentUserResponse('alice', 'alice'));
  const { view, runtime, enabled, notify } = await renderSiteRuntime('linuxdo', fetcher);
  const { marker, mark } = pendingHandoff();
  const barrier = cookieBarrier;
  const baseline = barrier.mock.calls.length;
  const calls = () => barrier.mock.calls.slice(baseline).map(([blocked, reason]) => [blocked, reason]);
  try {
    await openLogin(runtime(), 'linuxdo');
    expect(mark).toHaveBeenCalledWith('linuxdo');
    expect(runtime().hosts.linuxDoVerificationVisible).toBe(true);
    expect(view.queryByTestId('login-webview')).toBeNull();

    await enabled(false);
    expect(calls()).toContainEqual([true, 'source-change']);
    await enabled(true);
    const beforeMarker = calls();
    expect(beforeMarker.at(-1)).toEqual([false, 'source-change']);

    await act(async () => marker.resolve());

    expect(calls()).toEqual(beforeMarker);
    expect(runtime().hosts.linuxDoVerificationVisible).toBe(false);
    expect(view.queryByTestId('login-webview')).toBeNull();
    expectNoCalls({ fetcher, notify });
  } finally {
    await act(async () => marker.resolve());
  }
});

async function renderLinuxDoVerification(
  screen: 'topic' | 'more' | 'search',
  encryptedDns: boolean,
  options: Partial<Pick<Parameters<typeof useAccountRuntime>[0], 'fetcher' | 'recoveryNavigation'>> = {}
) {
  const { fetcher = async () => Response.json({}), recoveryNavigation } = options;
  const { Harness, mount, runtime } = createSiteHost('linuxdo', fetcher, screen, recoveryNavigation);
  const view = await settleLocalIdentityRestore('linuxdo', () => mount({ encryptedDns }));
  await waitFor(() => expect(runtime().read.sessionsReady).toBe(true));
  const openWebsite = () => runtime().center.handleAccountCenterCommand({ type: 'open-linuxdo-verification' });
  return { Harness, view, runtime, openWebsite };
}

async function openReadingVerification(
  runtime: () => AccountRuntime,
  queryKey: ReadRecovery['queryKey'],
  resume?: ReadRecovery['resume']
) {
  await actAndWait(() =>
    expect(
      runtime().hosts.showLinuxDoVerification('读取需要验证', currentReadRecovery(queryKey, resume))
    ).resolves.toBe(true)
  );
  await advanceAccountTime(100);
}

function prepareLoginInitialization() {
  const initialization = jest.mocked(waitForLinuxDoLoginInitialization);
  const cookies = jest.mocked(readManagedCookieHeader);
  const previousInitialization = initialization.getMockImplementation()!;
  const previousCookies = cookies.getMockImplementation()!;
  return {
    initialization,
    start(header: string) {
      cookies.mockResolvedValue({ status: 'ok', header });
      initialization.mockImplementation(realLoginInitialization()).mockClear();
    },
    restore() {
      initialization.mockImplementation(previousInitialization);
      cookies.mockImplementation(previousCookies);
    }
  };
}

it('waits for the first DoH forum document when checking website access before the history callback', async () => {
  jest.useFakeTimers();
  const identity = jest.fn(async () => Response.json({ current_user: null }));
  const { view, openWebsite } = await renderLinuxDoVerification('more', true, {
    fetcher: async (url) => (url === traceUrl ? traceResponse() : identity())
  });
  const { initialization, start, restore } = prepareLoginInitialization();
  try {
    await actAndWait(openWebsite);
    await advanceAccountTime(100);
    const first = loginPage(view);
    const url = 'https://linux.do/latest';
    expect(first.props.source.uri).toBe('https://cdk.linux.do/');
    await loadWebPage(first, 'https://cdk.linux.do/login');
    await reportChallengeCleared(first, 'https://cdk.linux.do/login');
    expect(first.props.source.uri).toBe(url);
    await fireEvent(first, 'mainFrameLoadStart', { nativeEvent: { url } });
    start('');
    await pressTexts(view, '检测并继续');
    await advanceAccountTime(21_000);
    expect(view.queryByTestId('login-webview')).toBe(first);
    expect(identity).not.toHaveBeenCalled();
    expect(initialization).not.toHaveBeenCalled();
    expect(view.queryByText(/初始化尚未完成/)).toBeNull();
    await fireEvent(
      first,
      'message',
      linuxDoWebViewMessage('https://linux.do', {
        documentKey: url + ':1234',
        status: 'unknown',
        hasChallengeMarker: false,
        userAgent: 'fixture'
      })
    );
    await pressTexts(view, '检测并继续');
    await advanceAccountTime(16_000);
    expect(identity).not.toHaveBeenCalled();
    expect(initialization).not.toHaveBeenCalled();
    await loadWebPage(first, url);
    await fireEvent(first, 'message', signedOutPage('1234'));
    await advanceAccountTime(600);
    expect(view.queryByTestId('login-webview')).toBeNull();
    expect(identity).toHaveBeenCalledTimes(1);
  } finally {
    restore();
    await view.unmount();
  }
});

it('retires an early check and its document when the user refreshes the verification page', async () => {
  jest.useFakeTimers();
  const { view, runtime } = await renderLinuxDoVerification('topic', true);
  const resume = jest.fn(async () => 'completed' as const);
  await openReadingVerification(runtime, ['topic', 'delayed-website'], resume);
  const page = loginPage(view);
  await loadWebPage(page, 'https://cdk.linux.do/login');
  await reportChallengeCleared(page, 'https://cdk.linux.do/login');
  const stale = page.props.onMessage;
  await pressTexts(view, '检测并继续');
  await pressLabels(view, '刷新页面');
  await advanceAccountTime(100);
  const fresh = loginPage(view);
  expect(fresh).not.toBe(page);
  await act(async () => stale(signedOutPage('1632')));
  await advanceAccountTime(16_000);
  expect(fresh.props.source.uri).toBe('https://cdk.linux.do/');
  expect(resume).not.toHaveBeenCalled();
  await view.unmount();
});

it('waits for the actual account initialization event before spending the cookie deadline after CDK', async () => {
  jest.useFakeTimers();
  const identity = jest.fn(async () => linuxDoCurrentUserResponse('alice', 'alice'));
  const { view, openWebsite } = await renderLinuxDoVerification('more', true, {
    fetcher: async (url) => (url === traceUrl ? traceResponse() : identity())
  });
  const { initialization, start, restore } = prepareLoginInitialization();
  try {
    await actAndWait(openWebsite);
    await advanceAccountTime(100);
    const first = loginPage(view);
    await loadWebPage(first, 'https://cdk.linux.do/login');
    await reportChallengeCleared(first, 'https://cdk.linux.do/login');
    await loadWebPage(first, 'https://linux.do/latest');
    start('_t=example; _rt=example');
    await fireEvent(first, 'message', signedInPage(false));
    await advanceAccountTime(33_000);
    expect(view.queryByTestId('login-webview')).toBe(first);
    expect(initialization).not.toHaveBeenCalled();
    expect(identity).not.toHaveBeenCalled();
    await fireEvent(first, 'message', signedInPage(true));
    await advanceAccountTime(1000);
    expect(initialization).toHaveBeenCalledTimes(1);
    expect(identity).toHaveBeenCalledTimes(1);
    expect(view.queryByTestId('login-webview')).toBeNull();
  } finally {
    restore();
    await view.unmount();
  }
});

it.each(['existing', 'automatic', 'initialized', 'failed-init', 'switched', 'missing-cookie', 'left'] as const)(
  'checks the original DoH reading session without requiring a login ticket (%s)',
  async (scenario) => {
    jest.useFakeTimers();
    await saveAccountSessionSnapshot(linuxDoSnapshot());
    const { view, runtime } = await renderLinuxDoVerification('topic', true);
    await confirmFixtureAccounts(runtime, 'linuxdo');
    const resume = jest.fn(async () => 'completed' as const);
    const { initialization, start, restore } = prepareLoginInitialization();
    let focused = true;
    try {
      await actAndWait(() =>
        runtime().hosts.showLinuxDoVerification('读取需要验证', {
          ...currentReadRecovery(['topic', 'existing-session'], resume),
          isCurrent: () => focused
        })
      );
      await advanceAccountTime(100);
      const page = loginPage(view);
      await loadWebPage(page, 'https://cdk.linux.do/login');
      await reportChallengeCleared(page, 'https://cdk.linux.do/login');
      await loadWebPage(page, 'https://linux.do/latest');
      start(scenario === 'missing-cookie' ? '_t=test' : '_t=test; _rt=test');
      if (scenario !== 'automatic' && scenario !== 'initialized') await pressTexts(view, '检测并继续', '检测并继续');
      if (scenario === 'left') focused = false;
      if (scenario === 'switched')
        await act(async () => {
          await switchLinuxDoAccount(runtime(), 'bob');
        });
      await fireEvent(
        page,
        'message',
        linuxDoWebViewMessage('https://linux.do', {
          documentKey: 'https://linux.do/latest:1234',
          userAgent: 'fixture',
          status: 'logged-in',
          hasChallengeMarker: false,
          hasSessionInitialization: scenario === 'initialized',
          hasRenderedSession: scenario !== 'failed-init' && scenario !== 'initialized'
        })
      );
      await advanceAccountTime(33_000);
      expect(resume).toHaveBeenCalledTimes(['existing', 'automatic', 'initialized'].includes(scenario) ? 1 : 0);
      if (scenario === 'failed-init') expect(initialization).not.toHaveBeenCalled();
      if (scenario === 'missing-cookie') expect(initialization).toHaveBeenCalledTimes(1);
    } finally {
      restore();
      await view.unmount();
    }
  }
);

it.each(['主站验证', '检测并继续', '刷新页面'])(
  'ignores a late %s tap from reading verification after the account page takes over',
  async (label) => {
    jest.useFakeTimers();
    const fetcher = jest.fn(async () => accountIdentityFixture('linuxdo').response());
    const { view, runtime, openWebsite } = await renderLinuxDoVerification('more', false, { fetcher });
    const resume = jest.fn(async () => 'completed' as const);
    await openReadingVerification(runtime, ['topic', 'previous'], resume);
    const tap = capturePress(view.getByLabelText(label));
    await act(async () => {
      await openWebsite();
      tap();
    });
    await advanceAccountTime(450);
    expect(resume).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
    expect(loginPage(view).props.source.uri).toBe('https://cdk.linux.do/');
    expect(mockWebViewLoads).toHaveLength(2);
    await pressTexts(view, '检测并继续');
    await waitFor(() => expect(runtime().hosts.linuxDoVerificationVisible).toBe(false));
    expect(fetcher).toHaveBeenCalledTimes(1);
  }
);

it.each([true, false])(
  'switches verification entry without reopening completed reads (DoH=%s)',
  async (encryptedDns) => {
    jest.useFakeTimers();
    const { view, runtime } = await renderLinuxDoVerification('topic', encryptedDns);
    const done = jest.fn(async () => 'completed' as const);
    const blocked = jest.fn(async () => 'verification-required' as const);
    await openReadingVerification(runtime, ['topic', 'first'], done);
    await openReadingVerification(runtime, ['topic', 'second'], blocked);
    const cdk = 'https://cdk.linux.do/';
    const main = 'https://linux.do/challenge';
    const change = async (label: string, uri: string) => {
      await pressLabels(view, label);
      await advanceAccountTime(100);
      expect(loginPage(view).props.source.uri).toBe(uri);
    };
    const old = loginPage(view).props.onError;
    await change('主站验证', main);
    await act(() => old({ nativeEvent: { url: cdk } }));
    await change('刷新页面', main);
    await change('CDK 验证', cdk);
    expect(done).not.toHaveBeenCalled();
    expect(blocked).not.toHaveBeenCalled();
    await pressTexts(view, '检测并继续');
    await view.findByText('重新验证');
    expect(view.getByText('已恢复')).toBeTruthy();
    await change('主站验证', main);
    expect(blocked).toHaveBeenCalledTimes(1);
    const page = loginPage(view);
    await fireEvent(page, 'loadStart', { nativeEvent: { url: main, loading: true } });
    await fireEvent(page, 'httpError', { nativeEvent: { url: main, statusCode: 404 } });
    await fireEvent(page, 'loadEnd', { nativeEvent: { url: main } });
    for (const verificationId of [undefined, 1]) {
      await fireEvent(
        page,
        'message',
        linuxDoWebViewMessage('https://linux.do', {
          documentKey: main + ':1234',
          hasChallengeMarker: false,
          verificationId
        })
      );
    }
    expect(view.getByText(/主站当前没有可完成的验证/)).toBeTruthy();
    expect(blocked).toHaveBeenCalledTimes(1);
    await pressTexts(view, '检测并继续');
    const forum = loginPage(view);
    expect(forum.props.source.uri).toBe('https://linux.do/latest');
    expect(blocked).toHaveBeenCalledTimes(1);
    await loadWebPage(forum, 'https://linux.do/latest');
    await fireEvent(forum, 'message', signedInPage(true));
    await pressTexts(view, '检测并继续');
    await view.findByText('重新验证');
    await change('重新验证', main);
    expect(done).toHaveBeenCalledTimes(1);
    expect(blocked).toHaveBeenCalledTimes(2);
    await pressLabels(view, '关闭');
    await openReadingVerification(runtime, ['topic', 'third']);
    expect(loginPage(view).props.source.uri).toBe(cdk);
  }
);

it.each([true, false])('awaits a fresh verification document after a network block (active=%s)', async (active) => {
  jest.useFakeTimers();
  const { Harness, view, runtime } = await renderLinuxDoVerification('topic', true);
  const resume = jest.fn(async () => 'completed' as const);
  const url = 'https://linux.do/latest';
  const cookies = jest.mocked(readManagedCookieHeader);
  const previous = cookies.getMockImplementation()!;
  try {
    await openReadingVerification(runtime, ['feed', 'remount'], resume);
    cookies.mockResolvedValue({ status: 'ok', header: '' });
    const first = loginPage(view);
    await loadWebPage(first, 'https://cdk.linux.do/login');
    await reportChallengeCleared(first, 'https://cdk.linux.do/login');
    const { onShouldStartLoadWithRequest, onMessage } = first.props;
    await fireEvent(first, 'message', signedOutPage('1111'));
    if (!active) await view.rerender(<Harness encryptedDns active={false} />);
    await view.rerender(<Harness encryptedDns active={active} webViewBlockMessage="网络切换中" />);
    expect(view.queryByTestId('login-webview')).toBeNull();
    await view.rerender(<Harness encryptedDns />);
    const fresh = loginPage(view);
    expect(fresh).not.toBe(first);
    await act(async () => {
      fresh.props.onMainFrameLoadStart({ nativeEvent: { url } });
      fresh.props.onLoadStart({ nativeEvent: { url, loading: true } });
      fresh.props.onHttpError({ nativeEvent: { url, statusCode: 403, hasCfMitigatedChallenge: true } });
    });
    jest.mocked(waitForLinuxDoLoginInitialization).mockImplementationOnce(realLoginInitialization());
    await pressTexts(view, '检测并继续');
    await advanceAccountTime(600);
    expect(resume).not.toHaveBeenCalled();
    await fireEvent(fresh, 'message', signedOutPage('2222'));
    await act(async () => {
      expect(onShouldStartLoadWithRequest({ url, isTopFrame: true })).toBe(false);
      onMessage(signedInPage(false, url + ':3333'));
    });
    await advanceAccountTime(600);
    await waitFor(() => expect(resume).toHaveBeenCalledTimes(1));
  } finally {
    cookies.mockImplementation(previous);
    await view.unmount();
  }
});

async function reenableForReading(enabled: (value: boolean) => Promise<unknown>) {
  await enabled(false);
  await enabled(true);
  await advanceAccountTime(450);
  // Start the next read after a render has observed the committed source setting.
  await enabled(true);
}

it('opens dedicated linux.do verification without waiting for a retired login marker', async () => {
  jest.useFakeTimers();
  await saveAccountSessionSnapshot(linuxDoSnapshot());
  const { view, runtime, enabled } = await renderSiteRuntime('linuxdo', async () => Response.json({}));
  const { marker, mark } = pendingHandoff();
  const barrier = cookieBarrier;
  try {
    await openLogin(runtime(), 'linuxdo');
    expect(mark).toHaveBeenCalledWith('linuxdo');
    expect(view.queryByTestId('login-webview')).toBeNull();

    await enabled(false);
    expect(runtime().hosts.linuxDoVerificationVisible).toBe(false);
    await enabled(true);
    await advanceAccountTime(450);
    // Start the next read after a render has observed the committed source setting.
    await enabled(true);
    const beforeVerification = barrier.mock.calls.length;
    await openReadingVerification(runtime, ['independent-reading']);

    expect({
      barriers: barrier.mock.calls.slice(beforeVerification).map(([blocked, reason]) => [blocked, reason]),
      webViewMounted: Boolean(view.queryByTestId('login-webview'))
    }).toEqual({ barriers: [[true, 'surface-open']], webViewMounted: true });
    expect(mark).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => marker.resolve());
  }
});

it('keeps the last identity but blocks private access when a reading sheet closes after a disabled login', async () => {
  jest.useFakeTimers();
  await saveAccountSessionSnapshot(linuxDoSnapshot());
  const fetcher = jest.fn(async () => linuxDoCurrentUserResponse(7, 'alice'));
  const { view, runtime, enabled } = await renderSiteRuntime('linuxdo', fetcher);
  await confirmFixtureAccounts(runtime, 'linuxdo');
  await openLogin(runtime(), 'linuxdo');
  await view.findByTestId('unified-login-header');
  await reenableForReading(enabled);
  const before = runtime().read.accountSessionViewModels.linuxdo.identityTrust;
  expect(before).toBe('unknown');
  expect(runtime().read.accountSessionViewModels.linuxdo).toMatchObject({
    currentUser: { username: 'alice' },
    hasConfirmedAccount: false
  });
  expect(canReadNotifications(runtime(), 'linuxdo', 'alice')).toBe(false);
  await openReadingVerification(runtime, ['reading-after-disabled-login']);
  expect(loginPage(view)).toBeTruthy();
  await pressLabels(view, '关闭');

  expect(runtime().read.accountSessionViewModels.linuxdo.identityTrust).toBe(before);
  expect(fetcher).not.toHaveBeenCalled();
  expectAccountBlocked(runtime(), 'linuxdo', 'identity-pending');
});

async function renderCompanionAuthorization() {
  jest.useFakeTimers();
  await saveAccountSessionSnapshot(linuxDoSnapshot());
  const fetcher = jest.fn(async () => linuxDoCurrentUserResponse(7, 'alice'));
  const { view, runtime, enabled } = await renderSiteRuntime(
    'linuxdo',
    async (url) => (url === traceUrl ? traceResponse() : fetcher()),
    'more'
  );
  await confirmFixtureAccounts(runtime, 'linuxdo');
  const resume = jest.fn(async () => 'completed' as const);
  const canRead = () => canReadNotifications(runtime(), 'linuxdo', 'alice');
  return { view, runtime, enabled, fetcher, resume, canRead };
}

it.each([
  ['credit', 'disabled'],
  ['packet', 'upgraded']
] as const)(
  'settles a %s handoff only for the visible reading sheet that owns it (%s)',
  async (companion, transition) => {
    const { view, runtime, enabled, fetcher, resume, canRead } = await renderCompanionAuthorization();
    await act(async () => {
      if (companion === 'credit') runtime().center.linuxDoCredit.open();
      else await runtime().hosts.beginLinuxDoPacketAuthorization()!.ready;
    });
    expect(canRead()).toBe(false);
    if (transition === 'disabled') {
      await reenableForReading(enabled);
    }
    await openReadingVerification(runtime, ['reading-after-companion', companion], resume);
    if (transition === 'disabled') {
      await pressTexts(view, '检测并继续');
      await waitFor(() => expect(resume).toHaveBeenCalledTimes(1));
      expect(fetcher).not.toHaveBeenCalled();
      expect(canRead()).toBe(false);
    } else {
      await openLogin(runtime(), 'linuxdo', true);
      await advanceAccountTime(100);
      await enterUnifiedSiteLoginWebView(view);
      const page = loginPage(view);
      expect(page.props.source.uri).toBe('https://linux.do/login');
      await reportLinuxDoWebLogin(page, mockWebViewInjectJavaScript.mock.calls, 'WebView fixture agent');
      await pressLabels(view, '关闭');
      await waitFor(() => expect(canRead()).toBe(true));
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(resume).not.toHaveBeenCalled();
    }
  }
);

it('settles the LDC companion without clearing a packet handoff left pending by source disable', async () => {
  const { view, runtime, enabled, fetcher: identityFetch, resume, canRead } = await renderCompanionAuthorization();
  const savedAccount = async () => accountSessionStore.loadAccountSessionSnapshot('linuxdo');
  await actAndWait(() => runtime().hosts.beginLinuxDoPacketAuthorization()!.ready);
  await reenableForReading(enabled);
  expect(await savedAccount()).toMatchObject({ handoffPending: true });

  await openCredit(runtime);
  expect(loginPage(view).props.source.uri).toBe('https://credit.linux.do/home');
  await openReadingVerification(runtime, ['reading-after-credit-and-disabled-packet'], resume);
  await pressTexts(view, '检测并继续');
  await waitFor(() => expect(resume).toHaveBeenCalledTimes(1));

  expect(identityFetch).toHaveBeenCalledTimes(1);
  expect(await savedAccount()).toMatchObject({ handoffPending: true });
  expect(canRead()).toBe(false);

  await actAndWait(() =>
    expect(runtime().write.ensureWritableSession('linuxdo')).resolves.toMatchObject({
      identityKey: 'linuxdo:alice'
    })
  );
  expect((await savedAccount())?.handoffPending).toBeUndefined();
  expect(canRead()).toBe(true);
});

it('keeps standalone verification out of a closing login until its identity is settled', async () => {
  await saveNodeSeekAccount();
  const current = Promise.withResolvers<Response>();
  const identity = jest.fn(() => current.promise);
  const { view, runtime } = await renderSiteRuntime('nodeseek', identity, 'more');
  await confirmFixtureAccounts(runtime, 'nodeseek');
  const open = () => runtime().center.handleAccountCenterCommand({ type: 'verify-site', site: 'nodeseek' });
  try {
    await openSiteLogin(runtime(), view, 'nodeseek');
    await pressLabels(view, '关闭');
    await waitFor(() => expect(identity).toHaveBeenCalledTimes(1));
    await actAndWait(open);
    expect(view.queryByTestId('account-verification-close')).toBeNull();
    await act(async () => current.resolve(new Response('<a class="Username" href="/space/42">alice</a>')));
    await waitForState(() => expect(runtime().read.accountSessionViewModels.nodeseek.hasConfirmedAccount).toBe(true));
    await actAndWait(open);
    await fireEvent.press(await view.findByTestId('account-verification-close'));
    await waitForState(() => expect(runtime().read.accountSessionViewModels.nodeseek.hasConfirmedAccount).toBe(true));
    expect(identity).toHaveBeenCalledTimes(1);
    expect(JSON.parse((await AsyncStorage.getItem('account-session.v1.nodeseek'))!).handoffPending).toBeUndefined();
  } finally {
    current.resolve(new Response(''));
  }
});

function holdHandoffAfterDismiss(view: AccountView, handoff: Promise<void>) {
  cookieBarrier.mockImplementationOnce(() => {
    expect(view.queryByTestId('login-webview')).toBeNull();
    return handoff;
  });
}

it.each([true, false])(
  'closes the login page and only restores private access after initialization and cookie handoff (initialized=%s)',
  async (initialized) => {
    jest.useFakeTimers();
    const identityFetch = jest.fn(async () => linuxDoCurrentUserResponse('alice', 'alice'));
    const fetcher: Fetcher = async (url) => (url === traceUrl ? traceResponse() : identityFetch());
    const { view, runtime } = await renderManualLogin(fetcher);
    const handoff = Promise.withResolvers<void>();
    const previousEpoch = runtime().read.forumSessionEpochs.linuxdo;
    try {
      if (initialized) holdHandoffAfterDismiss(view, handoff.promise);
      await fireEvent(loginPage(view), 'message', signedInPage(initialized));
      await pressLabels(view, '关闭');
      expect(view.queryByTestId('login-webview')).toBeNull();
      expect(runtime().hosts.linuxDoVerificationVisible).toBe(false);
      if (!initialized) {
        await advanceAccountTime(450);
        expect(identityFetch).not.toHaveBeenCalled();
        expect(runtime().read.accountSessionViewModels.linuxdo).toMatchObject({
          identityTrust: 'unknown',
          currentUser: { username: 'alice' }
        });
        expect(canReadNotifications(runtime(), 'linuxdo', 'alice')).toBe(false);
        expectAccountBlocked(runtime(), 'linuxdo', 'identity-pending');
        expect(runtime().read.readGateway.getReadPlan('linuxdo', 'topic')).toMatchObject({
          state: 'ready',
          lane: 'public',
          transport: 'native-clearance-only'
        });
        return;
      }
      expect(identityFetch).not.toHaveBeenCalled();
      expect(canReadNotifications(runtime(), 'linuxdo', 'alice')).toBe(false);

      await act(async () => handoff.resolve());
      await waitFor(() => expect(canReadNotifications(runtime(), 'linuxdo', 'alice')).toBe(true));
      expect(identityFetch).toHaveBeenCalledTimes(1);
      expect(runtime().read.accountSessionViewModels.linuxdo).toMatchObject({
        identityTrust: 'confirmed',
        currentUser: { username: 'alice' }
      });
      expect(runtime().read.forumSessionEpochs.linuxdo).toBe(previousEpoch);
    } finally {
      handoff.resolve();
    }
  }
);

it.each(['cookie', 'marker'] as const)(
  'reconciles a failed packet preparation (%s) so the user can start a fresh attempt',
  async (stage) => {
    await saveAccountSessionSnapshot(linuxDoSnapshot());
    const fetcher = jest.fn(async () => linuxDoCurrentUserResponse('alice', 'alice'));
    const { runtime } = await renderSiteRuntime('linuxdo', fetcher);
    await confirmFixtureAccounts(runtime, 'linuxdo');
    const marker = stage === 'marker' ? jest.spyOn(accountSessionStore, 'markAccountSessionHandoffPending') : undefined;
    const failure = new Error('preparation unavailable');
    if (stage === 'cookie') cookieBarrier.mockRejectedValueOnce(failure);
    else marker?.mockRejectedValueOnce(failure);
    let opened!: NonNullable<ReturnType<ReturnType<typeof runtime>['hosts']['beginLinuxDoPacketAuthorization']>>;
    await act(async () => {
      opened = runtime().hosts.beginLinuxDoPacketAuthorization()!;
      await expect(opened.ready).rejects.toBe(failure);
      await opened.close('initialization-incomplete');
    });
    expect(runtime().read.readGateway.getReadPlan('linuxdo', 'account-data').state).toBe('ready');
    await act(async () => {
      const next = runtime().hosts.beginLinuxDoPacketAuthorization();
      expect(next).not.toBeNull();
      await next?.ready;
      await next?.close('cancel');
    });
  }
);

it('keeps a canceled account recheck out of the packet authorization result', async () => {
  await saveAccountSessionSnapshot(linuxDoSnapshot());
  const { runtime } = await renderSiteRuntime('linuxdo', async () => linuxDoCurrentUserResponse('alice', 'alice'));
  await confirmFixtureAccounts(runtime, 'linuxdo');
  await act(async () => {
    const check = runtime().write.requestAccountRecheck('linuxdo', runtime().read.forumSessionEpochs.linuxdo);
    const authorization = runtime().hosts.beginLinuxDoPacketAuthorization()!;
    await Promise.all([check, authorization.ready]);
  });
  expect(runtime().read.accountSessionViewModels.linuxdo.lastError).toBeUndefined();
});

it.each(['alice', 'bob'])(
  'uses the forum handoff before accepting a packet authorization result for %s',
  async (username) => {
    await saveAccountSessionSnapshot(linuxDoSnapshot());
    const fetcher = jest.fn(async () => Response.json({ current_user: { id: username, username } }));
    const { runtime } = await renderSiteRuntime('linuxdo', fetcher);
    await confirmFixtureAccounts(runtime, 'linuxdo');
    const waiting = Promise.withResolvers<void>();
    const writeMarker = accountSessionStore.markAccountSessionHandoffPending;
    const marker = jest
      .spyOn(accountSessionStore, 'markAccountSessionHandoffPending')
      .mockImplementationOnce(async (source) => {
        await waiting.promise;
        await writeMarker(source);
      });
    try {
      let receipt: ReturnType<ReturnType<typeof runtime>['hosts']['beginLinuxDoPacketAuthorization']> = null;
      const baseline = fetcher.mock.calls.length;
      await act(async () => {
        receipt = runtime().hosts.beginLinuxDoPacketAuthorization();
      });
      expect(receipt).not.toBeNull();
      const authorization = receipt!;
      expect(runtime().read.notificationSessionMatches('linuxdo', 'linuxdo:alice', 'settled-session')).toBe(false);
      expect(marker).toHaveBeenCalledWith('linuxdo');
      await actResolveAndWait(waiting, () => authorization.ready);
      expect(JSON.parse((await AsyncStorage.getItem('account-session.v1.linuxdo'))!).handoffPending).toBe(true);
      authorization.observeMount(true);
      const { pending: closing } = await actStart(() => authorization.close('success'));
      expect(fetcher).toHaveBeenCalledTimes(baseline);
      await act(async () => {
        authorization.observeMount(false);
        await closing;
      });
      expect(await closing).toBe(username === 'alice');
      expect(await authorization.close('cancel')).toBe(username === 'alice');
      expect(fetcher).toHaveBeenCalledTimes(baseline + 1);
      expect(runtime().read.notificationSessionMatches('linuxdo', 'linuxdo:' + username, 'settled-session')).toBe(true);
    } finally {
      waiting.resolve();
    }
  }
);

async function loginWithFailedProbe() {
  const fetcher = jest
    .fn(async () => linuxDoCurrentUserResponse('alice', 'alice'))
    .mockRejectedValueOnce(new Error('offline'));
  const { view, runtime } = await renderManualLogin(fetcher);
  await pressTexts(view, '检测登录');
  await waitFor(() => expect(view.getByText(/登录状态暂时无法确认/)).toBeTruthy());
  return { view, runtime, fetcher };
}
it('releases the LinuxDo response barrier on close after an unsuccessful check and failed explicit clear', async () => {
  jest.useFakeTimers();
  const clear = mockNativeClear(async () => {
    throw new Error('本机清除失败');
  });
  const { view, runtime } = await loginWithFailedProbe();
  const barrier = cookieBarrier;
  await pressLabels(view, '清除登录');
  await waitFor(() => expect(clear).toHaveBeenCalledTimes(1));
  expect(barrier.mock.calls.at(-1)?.slice(0, 2)).toEqual([true, 'explicit-clear']);
  await pressLabels(view, '关闭');
  await waitFor(() => expect(barrier.mock.calls.at(-1)?.[0]).toBe(false));
  await actAndWait(() => runtime().read.reconcileAccountStatus('linuxdo'));
  await waitFor(() => expect(canReadNotifications(runtime(), 'linuxdo', 'alice')).toBe(true));
});

it('keeps the login page mounted until website initialization and its session cookies can hand off before identity verification', async () => {
  jest.useFakeTimers();
  const identityFetch = jest.fn(async () => linuxDoCurrentUserResponse('alice', 'alice'));
  const fetcher: Fetcher = async (url) => {
    if (url === 'https://linux.do/session/current.json') return identityFetch();
    if (url === traceUrl) return traceResponse();
    throw new Error(`Unexpected request ${url}`);
  };
  const { view, runtime } = await renderManualLogin(fetcher);
  const nativeCookies = jest.mocked(readManagedCookieHeader);
  const previousCookieRead = nativeCookies.getMockImplementation()!;
  const handoff = Promise.withResolvers<void>();
  try {
    jest.mocked(waitForLinuxDoLoginInitialization).mockImplementationOnce(realLoginInitialization());
    nativeCookies.mockResolvedValue({ status: 'ok', header: '_t=fixture-auth' });
    holdHandoffAfterDismiss(view, handoff.promise);
    const webView = loginPage(view);
    await fireEvent(webView, 'message', signedInPage(false));
    await pressTexts(view, '检测登录');
    await advanceAccountTime(100);
    expect(view.getByText('正在检测…')).toBeTruthy();
    expect(loginPage(view)).toBe(webView);
    expect(identityFetch).not.toHaveBeenCalled();

    await fireEvent(webView, 'message', signedInPage(true));
    await advanceAccountTime(100);
    expect(loginPage(view)).toBe(webView);
    expect(identityFetch).not.toHaveBeenCalled();

    nativeCookies.mockResolvedValue({ status: 'ok', header: '_t=fixture-auth; _rt=fixture-runtime' });
    await advanceAccountTime(100);
    await waitFor(() => expect(view.queryByTestId('login-webview')).toBeNull());
    expect(view.getByText('正在检测…')).toBeTruthy();
    expect(identityFetch).not.toHaveBeenCalled();
    await act(async () => handoff.resolve());
    await waitFor(() => expect(runtime().hosts.linuxDoVerificationVisible).toBe(false));
    expect(identityFetch).toHaveBeenCalledTimes(1);
  } finally {
    handoff.resolve();
    await view.unmount();
    nativeCookies.mockImplementation(previousCookieRead);
  }
});

it.each(['alice', 'bob'])(
  'starts manual verification of %s only after the native cookie handoff completes',
  async (username) => {
    jest.useFakeTimers();
    const { resolve: release, promise: released } = Promise.withResolvers<void>();
    const identityHandoff = Promise.withResolvers<void>();
    const order: string[] = [];
    const fetcher = jest.fn(async () => {
      order.push('verify');
      return jsonTextResponse({ current_user: { id: username, username } });
    });
    const { view, runtime } = await renderManualLogin(fetcher);
    try {
      cookieBarrier.mockImplementationOnce(async () => {
        expect(view.queryByTestId('login-webview')).toBeNull();
        await released;
        order.push('released');
      });
      if (username === 'bob') {
        // Native barrier calls share one worker; the final handoff joins identity-change.
        cookieBarrier
          .mockImplementationOnce(() => identityHandoff.promise)
          .mockImplementationOnce(() => identityHandoff.promise);
      }
      await pressTexts(view, '检测登录');
      await waitFor(() => expect(view.queryByTestId('login-webview')).toBeNull());
      expect(view.getByText('正在检测…')).toBeTruthy();
      expect(view.getByLabelText('刷新页面').props.accessibilityState.disabled).toBe(true);
      expect(fetcher).not.toHaveBeenCalled();
      await act(async () => {
        release();
      });
      if (username === 'bob') {
        expect(view.getByText('正在检测…')).toBeTruthy();
        await act(async () => identityHandoff.resolve());
      }
      await waitFor(() => expect(runtime().hosts.linuxDoVerificationVisible).toBe(false));
      expect(order).toEqual(['released', 'verify']);
      expect(cookieBarrier.mock.calls.at(-1)?.[0]).toBe(false);
    } finally {
      release?.();
      identityHandoff.resolve();
    }
  }
);

it.each(['background', 'disabled', 'close', 'failure'] as const)(
  'settles a pending manual cookie handoff on %s without an obsolete identity request',
  async (exit) => {
    jest.useFakeTimers();
    const fetcher = jest.fn(async () => jsonTextResponse({ current_user: { id: 'alice', username: 'alice' } }));
    const { view, runtime, change } = await renderManualLogin(fetcher);
    const gate = Promise.withResolvers<void>();
    cookieBarrier.mockImplementationOnce(async () => {
      await gate.promise;
      if (exit === 'failure') throw new Error('disk unavailable');
    });
    try {
      await pressTexts(view, '检测登录');
      await pressTexts(view, '正在检测…');
      expect(fetcher).not.toHaveBeenCalled();
      if (exit === 'background') await change({ active: false });
      if (exit === 'disabled') await change({ enabled: false });
      if (exit === 'close') await pressLabels(view, '关闭');
      await act(async () => gate.resolve());
      expect(fetcher).toHaveBeenCalledTimes(exit === 'close' ? 1 : 0);
      if (exit === 'background' || exit === 'failure') {
        if (exit === 'background') await change({ active: true });
        if (exit === 'failure') {
          expect(view.getByText(/disk unavailable/)).toBeTruthy();
          await pressTexts(view, '重新打开登录页');
          await view.findByTestId('login-webview');
        }
        await pressTexts(view, '检测登录');
        await waitFor(() => expect(runtime().hosts.linuxDoVerificationVisible).toBe(false));
        expect(fetcher).toHaveBeenCalledTimes(1);
      } else expect(runtime().hosts.linuxDoVerificationVisible).toBe(false);
    } finally {
      gate.resolve();
    }
  }
);

describe('manual linux.do login with attached read recovery', () => {
  async function renderLinuxDoAccountHosts(fetcher: Fetcher, initial: 'anonymous' | 'logged-in') {
    if (initial === 'logged-in') await saveAccountSessionSnapshot(linuxDoSnapshot('alice'));
    else await seedAnonymousAccount('linuxdo');
    const { runtime, mount } = createSiteHost(['v2ex', 'linuxdo'], fetcher, 'search');
    const view = await mount();
    await waitFor(() => expect(runtime().read.sessionsReady).toBe(true));
    if (initial === 'logged-in') await confirmFixtureAccounts(runtime, 'linuxdo');
    const { readGateway } = runtime().read;
    const topic = readGateway.getReadPlan('linuxdo', 'topic');
    const feed = [readGateway.getReadPlan('v2ex', 'feed'), readGateway.getReadPlan('linuxdo', 'feed')];
    await act(async () => {
      runtime().hosts.element.props.openWebLogin('linuxdo', false);
    });
    await view.findByTestId('login-webview');
    return { view, runtime, topic, feed };
  }

  function accountProbe(identity: () => Response | Promise<Response>) {
    const postCalls: string[] = [];
    const fetcher = mockFetcher(async (url, init) => {
      if ((init?.method || 'GET').toUpperCase() !== 'GET') postCalls.push(url);
      if (url !== 'https://linux.do/session/current.json') throw new Error(`Unexpected request ${url}`);
      return identity();
    });
    return { fetcher, postCalls };
  }

  it.each(['persistence', 'delayed persistence', 'reopen'] as const)(
    'keeps the handoff barrier during %s',
    async (scenario) => {
      jest.useFakeTimers();
      const fetcher = mockFetcher(async (url) => {
        if (url === 'https://linux.do/session/current.json') return linuxDoCurrentUserResponse(42, 'alice');
        throw new Error(`Unexpected request ${url}`);
      });
      const { view, runtime } = await renderLinuxDoAccountHosts(fetcher, 'logged-in');
      const originalSave = AsyncStorage.setItem;
      const storageWrite = Promise.withResolvers<void>();
      const saveStarted = jest.fn();
      jest.spyOn(AsyncStorage, 'setItem').mockImplementation(async (key, value) => {
        if (key === 'account-session.v1.linuxdo' && !JSON.parse(value).handoffPending) {
          if (scenario === 'persistence') throw new Error('read-only store');
          if (scenario === 'delayed persistence') {
            saveStarted();
            await storageWrite.promise;
          }
        }
        return originalSave(key, value);
      });
      const resume = jest.fn(async () => 'verification-required' as const);
      try {
        await actAndWait(() =>
          runtime().hosts.showLinuxDoVerification('继续读取', {
            kind: 'reading',
            batchId: 9,
            isCurrent: () => true,
            cancel: jest.fn(),
            resume
          })
        );
        await pressTexts(view, '检测并继续');
        if (scenario === 'delayed persistence') await waitFor(() => expect(saveStarted).toHaveBeenCalledTimes(1));
        else await waitFor(() => expect(view.getByText('重新验证')).toBeTruthy());
        if (scenario === 'reopen') {
          expect(resume).toHaveBeenCalledTimes(1);
          await pressTexts(view, '重新验证');
          await view.findByTestId('login-webview');
        } else {
          expect(resume).not.toHaveBeenCalled();
        }
        expect(canReadNotifications(runtime(), 'linuxdo', 'alice')).toBe(false);
        await expect(runtime().write.ensureWritableSession('linuxdo')).rejects.toMatchObject({
          reason: 'identity_pending'
        });
        expect(JSON.parse((await AsyncStorage.getItem('account-session.v1.linuxdo'))!).handoffPending).toBe(true);
        if (scenario === 'delayed persistence') {
          await act(async () => storageWrite.resolve());
          await waitFor(() => expect(resume).toHaveBeenCalledTimes(1));
          expect(canReadNotifications(runtime(), 'linuxdo', 'alice')).toBe(true);
        }
      } finally {
        storageWrite.resolve();
      }
    }
  );

  it('resumes an aggregate feed once after confirming the user is still anonymous', async () => {
    jest.useFakeTimers();
    const order: string[] = [];
    const { fetcher, postCalls } = accountProbe(() => {
      order.push('verify-account');
      return new Response('', { status: 404 });
    });
    const { view, runtime, feed } = await renderLinuxDoAccountHosts(fetcher, 'anonymous');
    const epochs = runtime().read.forumSessionEpochs;
    expect(feed[1]).toMatchObject({ state: 'ready', lane: 'public' });
    const queryKey = forumQueryKeys.feed(aggregateForumReadPlan('feed', feed));
    const cancel = jest.fn();
    const resume = jest.fn(async () => {
      order.push('resume-read');
      return 'completed' as const;
    });
    await act(async () =>
      expect(
        await runtime().hosts.showLinuxDoVerification('公开读取需要验证', {
          queryKey,
          plans: feed,
          isCurrent: () => true,
          cancel,
          resume
        })
      ).toBe(true)
    );
    cookieBarrier.mockImplementationOnce(async (blocked, reason) => {
      expect(blocked).toBe(false);
      expect(reason).toBe('surface-close');
      order.push('handoff-cookies');
    });
    await pressTexts(view, '检测并继续');
    await waitFor(() => expect(runtime().hosts.linuxDoVerificationVisible).toBe(false));

    expect(order).toEqual(['handoff-cookies', 'verify-account', 'resume-read']);
    expect(runtime().read.forumSessionEpochs.linuxdo).toBe(epochs.linuxdo);
    expect(resume).toHaveBeenCalledTimes(1);
    expect(cancel).not.toHaveBeenCalled();
    expect(postCalls).toEqual([]);
    expect(JSON.parse((await AsyncStorage.getItem('account-session.v1.linuxdo'))!).handoffPending).toBeUndefined();
  });

  it.each(['account-switch', 'leaving-original-page', 'stale-webview-callback'] as const)(
    'does not resume attached reads or replay writes on %s from manual linux.do login',
    async (scenario) => {
      jest.useFakeTimers();
      const deferredVerify = Promise.withResolvers<Response>();
      const { fetcher, postCalls } = accountProbe(() => {
        if (scenario === 'stale-webview-callback') return deferredVerify.promise;
        if (scenario === 'account-switch') return linuxDoCurrentUserResponse(88, 'bob');
        return new Response('', { status: 404 });
      });
      const initial = scenario === 'account-switch' ? 'logged-in' : 'anonymous';
      const { view, runtime, topic: plan } = await renderLinuxDoAccountHosts(fetcher, initial);
      try {
        expect(plan).toMatchObject({ state: 'ready', lane: initial === 'logged-in' ? 'authenticated' : 'public' });
        let pageCurrent = true;
        const cancel = jest.fn();
        const resume = jest.fn(async () => 'completed' as const);
        await actAndWait(() =>
          runtime().hosts.showLinuxDoVerification('读取需要验证', {
            queryKey: forumQueryKeys.topic(plan, '888'),
            plans: [plan],
            isCurrent: () => pageCurrent,
            cancel,
            resume
          })
        );
        if (scenario === 'leaving-original-page') pageCurrent = false;
        const oldWebView = loginPage(view);
        await pressTexts(view, '检测并继续');
        if (scenario === 'stale-webview-callback') {
          await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
          await pressLabels(view, '关闭');
          expect(cancel).toHaveBeenCalledTimes(1);
          await act(async () => {
            oldWebView.props.onMessage(
              linuxDoWebViewMessage('https://linux.do/latest', {
                documentKey: 'https://linux.do/latest:9999',
                status: 'logged-out',
                hasChallengeMarker: false,
                userAgent: 'late-agent'
              })
            );
            deferredVerify.resolve(new Response('', { status: 404 }));
          });
        }
        if (scenario === 'leaving-original-page')
          expect(await view.findByText('原页面已离开或账号已变化。')).toBeTruthy();
        await waitFor(() => expect(cancel).toHaveBeenCalledTimes(1));
        expect(resume).not.toHaveBeenCalled();
        expect(postCalls).toEqual([]);
      } finally {
        deferredVerify.resolve(new Response('', { status: 404 }));
      }
    }
  );
});

describe('NodeImage mount-gated authorization timers and interruptions', () => {
  async function renderNodeImageHost(initialBlockMessage = '') {
    const { response } = accountIdentityFixture('nodeseek');
    const fetcher = jest.fn(async () => response());
    await saveNodeSeekAccount();
    let runtime!: AccountRuntime;
    const notify = jest.fn();
    function Harness({
      blockedMessage = initialBlockMessage,
      blockLinuxDo
    }: {
      blockedMessage?: string;
      blockLinuxDo?: boolean;
    }) {
      runtime = useAccountRuntime({
        ...accountDefaults,
        visibleContentSources: ['nodeseek'],
        fetcher,
        notify,
        isMoreSectionActive: () => true,
        webViewBlockMessage: blockedMessage
      });
      return blockLinuxDo
        ? cloneElement(runtime.hosts.element, { authSurfaceBlockMessages: { linuxdo: 'linux.do 登录会话保存失败' } })
        : runtime.hosts.element;
    }
    const view = await render(<Harness blockedMessage={initialBlockMessage} />, { wrapper: QueryTestWrapper });
    await waitFor(() => expect(runtime.read.sessionsReady).toBe(true));
    return {
      view,
      runtime: () => runtime,
      fetcher,
      blockLinuxDo: () => view.rerender(<Harness blockLinuxDo />),
      setBlockedMessage: (blockedMessage: string) => view.rerender(<Harness blockedMessage={blockedMessage} />)
    };
  }

  const nodeImageHome = 'https://www.nodeimage.com/';
  const nodeImageConnect = 'https://www.nodeseek.com/connect?target=NodeImage';
  function expiredNodeImageSession(page: ReturnType<typeof loginPage>) {
    return authScriptMessage(page, async () =>
      Response.json({ error: '未认证，请先通过NodeSeek授权登录' }, { status: 401 })
    );
  }
  async function startNodeImage(runtime: () => AccountRuntime) {
    await actAndWait(() => runtime().center.nodeImage.key.authorize());
  }

  async function expectDeadlineAfterMount(
    { fetcher, runtime, view }: Awaited<ReturnType<typeof renderNodeImageHost>>,
    blockMessage: string,
    unblock: () => Promise<void>
  ) {
    await startNodeImage(runtime);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(view.getByText(blockMessage)).toBeTruthy();
    expect(view.queryByTestId('login-webview')).toBeNull();

    await advanceAccountTime(30_001);
    expect(view.getByText(blockMessage)).toBeTruthy();
    expect(view.queryByText(/NodeImage 登录态检查超时/)).toBeNull();

    await act(unblock);
    expect(loginPage(view).props.source).toEqual({ uri: nodeImageHome });
    expect(view.queryByText(/NodeImage 登录态检查超时/)).toBeNull();

    await advanceAccountTime(29_999);
    expect(loginPage(view)).toBeTruthy();

    await advanceAccountTime(1);
    expect(view.queryByTestId('login-webview')).toBeNull();
    expect(view.getByText(/本次未发起 NodeSeek Connect/)).toBeTruthy();
  }

  it.each(['button', 'back'])('accepts a pending NodeImage %s dismissal only for that opening', async (source) => {
    const { view, runtime, fetcher } = await renderNodeImageHost();
    const identity = Promise.withResolvers<Response>();
    fetcher.mockReturnValueOnce(identity.promise);
    await startNodeImage(runtime);
    const dismiss =
      source === 'button'
        ? capturePress(view.getByLabelText('关闭'))
        : view.container.queryAll(({ props }) => typeof props.onRequestClose === 'function')[0].props.onRequestClose;
    await act(async () => identity.resolve(accountIdentityFixture('nodeseek').response()));
    await view.findByTestId('login-webview');
    await act(() => dismiss());
    expect(view.queryByText('NodeImage 授权')).toBeNull();
    await startNodeImage(runtime);
    const replacement = await view.findByTestId('login-webview');
    await act(() => dismiss());
    expect(loginPage(view)).toBe(replacement);
  });

  it('uses the saved NodeSeek agent for NodeImage authorization', async () => {
    defaultStorageRead.mockImplementation(async (key: string) =>
      key === 'nodeseek-user-agent' ? 'NodeSeek browser' : null
    );
    const host = await renderNodeImageHost();
    try {
      await startNodeImage(host.runtime);
      expect((await host.view.findByTestId('login-webview')).props.userAgent).toBe('NodeSeek browser');
    } finally {
      await host.view.unmount();
    }
  });

  it('does not time out stage 1 during pending NodeSeek handoff marker block and mounts after save completes', async () => {
    const host = await renderNodeImageHost();
    const handoffDeferred = Promise.withResolvers<void>();
    const handoffSpy = jest
      .spyOn(accountSessionStore, 'markAccountSessionHandoffPending')
      .mockImplementation(() => handoffDeferred.promise);
    try {
      jest.useFakeTimers();
      await expectDeadlineAfterMount(host, '正在保存登录交接状态…', async () => {
        handoffDeferred.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
    } finally {
      handoffDeferred.resolve();
      handoffSpy.mockRestore();
      await host.view.unmount();
    }
  });

  it.each(['connect-started', 'verify-mounted'] as const)(
    'retains unknown-result state without remounting after mid-flow proxy block during %s',
    async (stage) => {
      const { view, runtime, setBlockedMessage } = await renderNodeImageHost();
      const setItemSpy = jest.spyOn(SecureStore, 'setItemAsync').mockResolvedValue(undefined);
      jest.useFakeTimers();
      await startNodeImage(runtime);
      const stage1WebView = loginPage(view);
      await fireEvent(stage1WebView, 'message', await expiredNodeImageSession(stage1WebView));
      const stage2WebView = loginPage(view);
      expect(stage2WebView.props.source).toEqual({ uri: nodeImageConnect });
      const ready = await authScriptMessage(stage2WebView);
      await fireEvent(stage2WebView, 'message', ready);
      expect(mockWebViewPostMessage).toHaveBeenCalledTimes(1);

      let interruptedWebView = stage2WebView;
      let lateReport = ready;
      if (stage === 'verify-mounted') {
        const connect = JSON.parse(ready.nativeEvent.data);
        await fireEvent(
          stage2WebView,
          'message',
          webViewMessage(
            {
              ...connect,
              type: 'nodeimage-auth-data',
              data: 'auth-data',
              sign: 'auth-sign',
              wtf: 'auth-wtf'
            },
            ready.nativeEvent.url
          )
        );
        interruptedWebView = loginPage(view);
        expect(interruptedWebView.props.source).toEqual({ uri: nodeImageHome });
        lateReport = await authScriptMessage(interruptedWebView, async (url) =>
          Response.json(url.endsWith('/api/auth/verify') ? { success: true } : { api_key: 'late-key', nodeseek_id: 42 })
        );
        expect(JSON.parse(lateReport.nativeEvent.data)).toMatchObject({
          type: 'nodeimage-api-key',
          nonce: connect.nonce,
          nodeSeekUserId: '42',
          apiKey: 'late-key'
        });
      }

      await act(async () => {
        await setBlockedMessage('代理状态切换中');
        jest.advanceTimersByTime(1_000);
        await Promise.resolve();
      });
      expect(view.queryByTestId('login-webview')).toBeNull();
      expect(view.getByText('代理状态切换中')).toBeTruthy();

      await act(async () => {
        await setBlockedMessage('');
        await Promise.resolve();
      });
      expect(view.queryByTestId('login-webview')).toBeNull();
      expect(view.getByText(stage === 'connect-started' ? /可能已占用一次连接额度/ : /API Key 结果未知/)).toBeTruthy();
      expect(view.queryByText(/超时/)).toBeNull();

      await advanceAccountTime(60_001);
      expect(view.queryByText(/超时/)).toBeNull();

      await act(() => interruptedWebView.props.onMessage(lateReport));
      expect(mockWebViewPostMessage).toHaveBeenCalledTimes(1);
      expect(setItemSpy).not.toHaveBeenCalled();
    }
  );

  async function startMainFrame(view: AccountView, page: ReturnType<typeof loginPage>, url: string) {
    await act(async () => {
      page.props.onMainFrameLoadStart({ nativeEvent: { url, loading: true } });
      await Promise.resolve();
    });
    expect(loginPage(view).props.source).toEqual({ uri: url });
  }

  it('keeps NodeImage mounted during a linux.do block and a main frame load, and fails on real errors', async () => {
    const { view, runtime, blockLinuxDo } = await renderNodeImageHost();
    await startNodeImage(runtime);
    const stage1WebView = loginPage(view);
    const renders = mockWebViewRenders;
    await blockLinuxDo();
    expect(mockWebViewRenders).toBe(renders);
    expect(loginPage(view)).toBe(stage1WebView);
    expect(stage1WebView.props.source).toEqual({ uri: nodeImageHome });

    await startMainFrame(view, stage1WebView, nodeImageHome);

    await act(async () => {
      loginPage(view).props.onLoadEnd({
        nativeEvent: { url: nodeImageHome, loading: false }
      });
      loginPage(view).props.onMessage(await expiredNodeImageSession(loginPage(view)));
      await Promise.resolve();
    });

    const stage2WebView = loginPage(view);
    expect(stage2WebView.props.source).toEqual({ uri: nodeImageConnect });
    await startMainFrame(view, stage2WebView, nodeImageConnect);

    await act(async () => {
      loginPage(view).props.onError({
        nativeEvent: {
          url: nodeImageConnect,
          description: 'net::ERR_CONNECTION_CLOSED'
        }
      });
      await Promise.resolve();
    });
    expect(view.queryByTestId('login-webview')).toBeNull();
    expect(view.getByText('NodeImage 页面加载失败：net::ERR_CONNECTION_CLOSED')).toBeTruthy();
  });
});
