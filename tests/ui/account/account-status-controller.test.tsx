import { inactiveReadingDependencies } from '../../helpers/reading';
import { captureDiagnosticEvents, eventPayload } from '../../helpers/diagnosticEvents';
import { sessionSources, sourceValues } from '@/domain/forum/sourceCatalog';
import { queryPlan, aggregateQueryPlan } from '../../helpers/readPlans';
import { aggregateForumReadPlan } from '@/domain/forum/readPlan';
import {
  testAccountSnapshot,
  projectTestAccountSessions,
  createSiteSessionStates
} from '../../helpers/accountSessions';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, render, renderHook as renderNativeHook, waitFor } from '@testing-library/react-native';
import { actRejectAndWait, actResolveAndWait, actAndWait } from '../../helpers/actAndWait';
import { createRef, memo, useEffect, useLayoutEffect, useMemo } from 'react';
import { createRoot } from 'test-renderer';

jest.mock('@/sources/linuxdo/account', () => ({
  ...jest.requireActual<typeof import('@/sources/linuxdo/account')>('@/sources/linuxdo/account'),
  getLinuxDoCurrentUserIdentity: jest.fn()
}));
jest.mock('@/sources/nodeseek/reader', () => ({
  ...jest.requireActual<typeof import('@/sources/nodeseek/reader')>('@/sources/nodeseek/reader'),
  getNodeSeekCurrentUserIdentity: jest.fn()
}));
jest.mock('@/sources/yaohuo/reader', () => ({
  ...jest.requireActual<typeof import('@/sources/yaohuo/reader')>('@/sources/yaohuo/reader'),
  checkYaohuoLoginDirect: jest.fn()
}));

import { getLinuxDoCurrentUserIdentity } from '@/sources/linuxdo/account';
import { getNodeSeekCurrentUserIdentity } from '@/sources/nodeseek/reader';
import { checkYaohuoLoginDirect } from '@/sources/yaohuo/reader';
import { useAccountOwner, useAccountStatusController } from '@/features/account/useAccountStatusController';
import * as accountRead from '@/sources/accountRead';
import { appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import * as accountSessionStore from '@/platform/storage/accountSessionStore';
import { resetForumSourceQueries } from '@/features/account/sessionQueryOwnership';
import { type AccountSessionSnapshot, type SiteSessionViewModels } from '@/domain/session/siteSessionState';
import type { UserIdentity } from '@/domain/forum/models';
import { QueryTestWrapper } from '../QueryTestWrapper';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
import type { DiagnosticEvent } from '@/platform/diagnostics/diagnosticPolicy';
import {
  SearchRouteRuntimeProvider,
  useSearchRouteRuntime,
  type SearchRouteRuntimeValue
} from '@/features/search/SearchRouteRuntime';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import { createTopicListItemStateIndex } from '@/domain/forum/topicListItemState';
import { expectCalledOnce, expectNoCalls } from '../checks';
import { testForumUser } from '../../helpers/topicFixtures';

const mockCheckYaohuoLogin = jest.mocked(checkYaohuoLoginDirect);
type IdentityRequest =
  | ({ source: 'linuxdo' } & NonNullable<Parameters<typeof getLinuxDoCurrentUserIdentity>[0]>)
  | ({ source: 'nodeseek' } & NonNullable<Parameters<typeof getNodeSeekCurrentUserIdentity>[0]>);
const mockGetCurrentUser = jest.fn<(options: IdentityRequest) => Promise<UserIdentity>>();
const mockReadLinuxDoCookieHeader = jest.fn<() => Promise<string | undefined>>();
const mockReadYaohuoCookieHeader = jest.fn<() => Promise<string | undefined>>();
let diagnosticEvents: DiagnosticEvent[] = [];

const linuxUser: UserIdentity = testForumUser('linuxdo', '7', 'alice');

const nodeSeekUser: UserIdentity = testForumUser('nodeseek', '17', 'bob');

const nextNodeSeekUser: UserIdentity = testForumUser('nodeseek', '18', 'charlie');

const yaohuoUser: UserIdentity = testForumUser('yaohuo', '31', 'dave');

type ReadManagedCookieHeader = NonNullable<StatusControllerOptions['readManagedCookieHeader']>;

const settledSession = {
  accountActivity: () => undefined,
  isSessionTransitionPending: () => false,
  isSourceIdentityReady: () => true,
  onNodeSeekHomepage: () => undefined
} satisfies Pick<
  StatusControllerOptions,
  'accountActivity' | 'isSessionTransitionPending' | 'isSourceIdentityReady' | 'onNodeSeekHomepage'
>;

type StatusTestOptions = {
  readNodeSeekCookieHeader?: () => Promise<string | undefined>;
  initialSession?: AccountSessionSnapshot;
};

async function renderStatusController({
  accountActivity = settledSession.accountActivity,
  isSessionTransitionPending = settledSession.isSessionTransitionPending,
  isSourceIdentityReady = settledSession.isSourceIdentityReady,
  onNodeSeekHomepage = settledSession.onNodeSeekHomepage,
  enabledSources = sessionSources,
  enabledSourcesReady = false,
  fetcher = jest.fn(async () => new Response('{}')),
  getLinuxDoUserAgent = () => 'safe-agent',
  getNodeSeekUserAgent = () => 'safe-agent',
  readNodeSeekCookieHeader = jest.fn(async () => undefined),
  notify = jest.fn(),
  onAccountStatusChanged = jest.fn(),
  readManagedCookieHeader = async (exactUrl: string) => {
    const read = exactUrl.includes('nodeseek.com')
      ? readNodeSeekCookieHeader
      : exactUrl.includes('linux.do')
        ? mockReadLinuxDoCookieHeader
        : mockReadYaohuoCookieHeader;
    return { status: 'ok' as const, header: (await read()) || '' };
  },
  initialSession
}: Partial<StatusControllerOptions> & StatusTestOptions = {}) {
  const controller: StatusControllerOptions = {
    accountActivity,
    isSessionTransitionPending,
    isSourceIdentityReady,
    onNodeSeekHomepage,
    fetcher,
    enabledSources,
    getLinuxDoUserAgent,
    getNodeSeekUserAgent,
    notify,
    readManagedCookieHeader,
    enabledSourcesReady,
    onAccountStatusChanged: (source) => {
      onAccountStatusChanged(source);
      resetForumSourceQueries(source, appQueryClient);
    }
  };
  type StatusChanges = Partial<Pick<StatusControllerOptions, 'enabledSources' | 'enabledSourcesReady' | 'fetcher'>>;
  const hook = await renderNativeHook(
    (changes: StatusChanges) =>
      useAccountStatusController({ ...controller, ...changes }, useAccountOwner(appQueryClient)),
    { initialProps: { enabledSources }, wrapper: QueryTestWrapper }
  );
  if (initialSession) {
    const read = jest.spyOn(accountRead, 'readAccountStatus').mockResolvedValueOnce({ session: initialSession });
    try {
      await act(async () => {
        await expect(hook.result.current.probeAccountStatus(initialSession.site)).resolves.toMatchObject({
          status: 'same'
        });
      });
    } finally {
      read.mockRestore();
    }
  }
  const refreshStatus = () =>
    actAndWait(() => hook.result.current.refreshAccountStatus({ reconcile: hook.result.current.probeAccountStatus }));
  return { hook, notify, onAccountStatusChanged, refreshStatus };
}

function renderReadySources(
  enabledSources: SessionSite[],
  readNodeSeekCookieHeader: StatusTestOptions['readNodeSeekCookieHeader']
) {
  return renderStatusController({ enabledSources, enabledSourcesReady: true, readNodeSeekCookieHeader });
}

const anonymousSession = { status: 'anonymous', isLoggedIn: false, identityTrust: 'none', isVerifying: false } as const;
const confirmedNodeSeek = { currentUser: nodeSeekUser, identityTrust: 'confirmed' } as const;

type StatusControllerHook = Awaited<ReturnType<typeof renderStatusController>>['hook'];
type StatusControllerOptions = Parameters<typeof useAccountStatusController>[0];
type SessionSite = (typeof sessionSources)[number];

function waitForSession(
  hook: StatusControllerHook,
  site: SessionSite,
  expected: Partial<Omit<SiteSessionViewModels[SessionSite], 'currentUser'>> & { currentUser?: Partial<UserIdentity> }
) {
  return waitFor(() => expect(hook.result.current.accountSessionViewModels[site]).toMatchObject(expected));
}

const safeNodeSeekCookie = () => jest.fn(async () => 'session=safe');

function diagnosticFinishes(operation: string, source?: SessionSite) {
  return diagnosticEvents.filter(
    (event) =>
      event.operation === operation && event.phase === 'finish' && (source === undefined || event.source === source)
  );
}

function expectRestoreFinish(expected: Partial<ReturnType<typeof diagnosticFinishes>[number]>) {
  expect(diagnosticFinishes('account-restore')).toEqual([expect.objectContaining(expected)]);
}

function loggedInNodeSeek(cookieSummary: string[] = ['session']) {
  return testAccountSnapshot('nodeseek', 'confirmed', {
    status: 'logged-in',
    cookieSummary,
    currentUser: nodeSeekUser
  });
}

function loggedOutYaohuo(message: string) {
  return {
    source: 'yaohuo',
    ok: false,
    loginRequired: true,
    loginUrl: 'https://www.yaohuo.me/login.aspx',
    message,
    reason: 'expired'
  } as const;
}

function yaohuoLoginOk(currentUser: UserIdentity = yaohuoUser) {
  return {
    source: 'yaohuo' as const,
    ok: true,
    loginRequired: false,
    loginUrl: '',
    message: undefined,
    reason: undefined,
    currentUser
  };
}

function nodeSeekExpiredError(message: string, includeKind = false) {
  return Object.assign(new Error(message), {
    source: 'nodeseek' as const,
    ...(includeKind ? { kind: 'login-expired' as const } : {}),
    loginRequired: true,
    reason: 'expired' as const
  });
}

function seedStoredNodeSeekSession(identity: UserIdentity = nodeSeekUser) {
  const payload = JSON.stringify({ version: 1, state: 'authenticated', identity });
  return AsyncStorage.setMany({
    'account-session.migration.v1': '1',
    'account-session.v1.nodeseek': payload
  }).then(() => payload);
}

async function startReconcile(
  hook: StatusControllerHook,
  source: SessionSite,
  options?: Parameters<ReturnType<typeof useAccountStatusController>['probeAccountStatus']>[1]
) {
  let probe!: ReturnType<typeof hook.result.current.probeAccountStatus>;
  await act(async () => {
    probe = hook.result.current.probeAccountStatus(source, options);
    await Promise.resolve();
  });
  return { probe };
}

const publicNodeSeekFeed = queryPlan('nodeseek', 'feed', 'public:omit');
const publicAggregateFeed = aggregateForumReadPlan('feed', [
  publicNodeSeekFeed,
  queryPlan('v2ex', 'feed', 'public:omit')
]);

async function startPendingForumQuery(queryKey: readonly unknown[]) {
  const deferred = Promise.withResolvers<string>();
  let transport: AbortSignal | undefined;
  const outcome = appQueryClient
    .query({
      queryKey,
      queryFn: ({ signal }) => {
        transport = signal;
        return deferred.promise;
      }
    })
    .then(
      (value) => ({ value }),
      (error: unknown) => ({ error })
    );
  await waitFor(() => expect(transport?.aborted).toBe(false));
  return async (value: string) => {
    deferred.resolve(value);
    await expect(outcome).resolves.toEqual({ value });
    expect(transport?.aborted).toBe(false);
  };
}

function createStrictRestoreHarness(
  overrides: Partial<StatusControllerOptions> = {},
  onEffect?: (status: ReturnType<typeof useAccountStatusController>) => void
) {
  const latest = createRef<ReturnType<typeof useAccountStatusController>>();
  const options: StatusControllerOptions = {
    ...settledSession,
    enabledSources: ['nodeseek'],
    enabledSourcesReady: true,
    fetcher: jest.fn(async () => new Response('{}')),
    getLinuxDoUserAgent: () => 'safe-agent',
    getNodeSeekUserAgent: () => 'safe-agent',
    notify: jest.fn(),
    onAccountStatusChanged: jest.fn(),
    ...overrides
  };
  let effectRuns = 0;
  function Harness() {
    const status = useAccountStatusController(options, useAccountOwner(appQueryClient));
    useLayoutEffect(() => {
      latest.current = status;
    });
    useEffect(() => {
      effectRuns += 1;
      onEffect?.(status);
    }, [status.probeAccountStatus]);
    return null;
  }
  const root = createRoot({ isStrictMode: true });
  const mount = async () => {
    await act(async () =>
      root.render(
        <QueryTestWrapper>
          <Harness />
        </QueryTestWrapper>
      )
    );
    expect(effectRuns).toBe(2);
  };
  return { latest, mount, notify: options.notify, root };
}

describe('account status queries', () => {
  beforeEach(async () => {
    appQueryClient.clear();
    await AsyncStorage.clear();
    jest.clearAllMocks();
    diagnosticEvents = captureDiagnosticEvents();
    mockReadLinuxDoCookieHeader.mockResolvedValue(undefined);
    mockReadYaohuoCookieHeader.mockResolvedValue(undefined);
    mockCheckYaohuoLogin.mockResolvedValue(loggedOutYaohuo('未登录'));
    jest
      .mocked(getLinuxDoCurrentUserIdentity)
      .mockImplementation((options) => mockGetCurrentUser({ ...options, source: 'linuxdo' }));
    jest
      .mocked(getNodeSeekCurrentUserIdentity)
      .mockImplementation((options) => mockGetCurrentUser({ ...options, source: 'nodeseek' }));
    mockGetCurrentUser.mockImplementation(async ({ source }) => {
      if (source === 'nodeseek')
        throw Object.assign(nodeSeekExpiredError('NodeSeek 登录已失效', true), { confirmedGuestPage: true });
      return linuxUser;
    });
  });

  it('keeps account consumers idle on unrelated root updates and publishes real identity changes', async () => {
    const fetcher = jest.fn(async () => new Response('{}'));
    const { createReadGateway } = jest.requireActual<typeof import('@/sources/readGateway')>('@/sources/readGateway');
    const readerData = createEmptyReaderData();
    const baseRuntime: SearchRouteRuntimeValue = {
      enabledSources: [...sessionSources],
      account: {
        linuxDoVerificationVisible: false,
        readGateway: createReadGateway({
          ...inactiveReadingDependencies(),
          getVisibleContentSources: () => sourceValues,
          beforeRequest: async () => undefined,
          anonymousFetcher: fetcher,
          fetcher,
          nodeSeekUserAgent: () => 'safe-agent',
          readSessionRuntimeSnapshot: (source) => ({
            source,
            authenticated: false,
            sourceEnabled: true,
            sessionTransitionPending: false,
            identityKey: `${source}:anonymous`,
            identityTrust: 'none',
            sessionEpoch: 0
          })
        }),
        reconcileAccountStatus: async () => ({ status: 'stale' }),
        requestReadVerification: async () => false,
        sessionViewModels: projectTestAccountSessions(createSiteSessionStates()),
        showYaohuoLogin: () => undefined
      },
      catalogCategories: [],
      notify: () => undefined,
      topicStateIndex: createTopicListItemStateIndex(readerData)
    };
    const options: StatusControllerOptions = {
      ...settledSession,
      enabledSources: sessionSources,
      enabledSourcesReady: false,
      fetcher,
      getLinuxDoUserAgent: () => 'safe-agent',
      getNodeSeekUserAgent: () => 'safe-agent',
      readManagedCookieHeader: async () => ({ status: 'ok', header: '' }),
      notify: baseRuntime.notify,
      onAccountStatusChanged: () => undefined
    };
    let probe!: ReturnType<typeof useAccountStatusController>['probeAccountStatus'];
    const consumerCommits: SiteSessionViewModels[] = [];
    const Consumer = memo(function Consumer() {
      const models = useSearchRouteRuntime().account.sessionViewModels;
      useLayoutEffect(() => {
        consumerCommits.push(models);
      });
      return null;
    });
    function Harness({ revision }: { revision: number }) {
      void revision;
      const status = useAccountStatusController(options, useAccountOwner(appQueryClient));
      const models = status.accountSessionViewModels;
      probe = status.probeAccountStatus;
      const runtime = useMemo(
        () => ({ ...baseRuntime, account: { ...baseRuntime.account, sessionViewModels: models } }),
        [models]
      );
      return (
        <SearchRouteRuntimeProvider value={runtime}>
          <Consumer />
        </SearchRouteRuntimeProvider>
      );
    }
    const view = await render(<Harness revision={0} />, { wrapper: QueryTestWrapper });
    const models = consumerCommits.at(-1)!;
    expect(models.nodeseek.currentUser).toBeUndefined();
    const commits = consumerCommits.length;
    await view.rerender(<Harness revision={1} />);
    expect(consumerCommits).toHaveLength(commits);

    mockGetCurrentUser.mockResolvedValueOnce(nodeSeekUser);
    await act(async () => {
      await probe('nodeseek');
    });
    expect(consumerCommits.at(-1)).toEqual({
      ...models,
      nodeseek: expect.objectContaining({ identityTrust: 'confirmed', currentUser: nodeSeekUser })
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('reads account records before settings settle but publishes identity only after settings are ready', async () => {
    await seedStoredNodeSeekSession();
    const read = jest.spyOn(AsyncStorage, 'getItem');
    try {
      const { hook } = await renderStatusController({ enabledSourcesReady: false });
      await waitFor(() => expect(read).toHaveBeenCalledWith('account-session.v1.nodeseek'));
      expect(hook.result.current.hydrated).toBe(false);
      expect(hook.result.current.readAccountSessionSnapshot('nodeseek').currentUser).toBeUndefined();
      expect(mockGetCurrentUser).not.toHaveBeenCalled();
      const reads = read.mock.calls.length;
      await act(async () => hook.rerender({ enabledSourcesReady: true }));
      await waitFor(() => expect(hook.result.current.hydrated).toBe(true));
      expect(hook.result.current.readAccountSessionSnapshot('nodeseek').currentUser?.id).toBe('17');
      expect(read).toHaveBeenCalledTimes(reads);
      expect(mockGetCurrentUser).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
    }
  });

  it('restores the last account for display without probing or granting private access', async () => {
    await seedStoredNodeSeekSession();

    const { hook } = await renderStatusController({ enabledSourcesReady: true });

    await waitFor(() => expect(hook.result.current.hydrated).toBe(true));
    expect(hook.result.current.accountSessionViewModels.nodeseek).toMatchObject({
      identityTrust: 'unknown',
      hasConfirmedAccount: false,
      restoredAccountPending: true,
      currentUser: { id: '17', username: 'bob' }
    });
    expectNoCalls({ mockGetCurrentUser, mockCheckYaohuoLogin });
    expectRestoreFinish({ outcome: 'success', state: 'restored', itemCount: 1 });

    await act(async () => {
      mockGetCurrentUser.mockResolvedValueOnce(nextNodeSeekUser);
      await hook.result.current.probeAccountStatus('nodeseek');
    });
    await hook.rerender({ enabledSourcesReady: false });
    await hook.rerender({ enabledSourcesReady: true });
    expect(hook.result.current.hydrated).toBe(true);
    expect(hook.result.current.accountSessionViewModels.nodeseek.currentUser).toEqual(nextNodeSeekUser);
    expect(diagnosticFinishes('account-restore')).toHaveLength(1);
  });

  it('does not let a delayed Cookie read probe the account opened by a newer login', async () => {
    const cookie = Promise.withResolvers<string>();
    const readNodeSeekCookieHeader = jest.fn(() => cookie.promise);
    const { hook } = await renderReadySources(['linuxdo'], readNodeSeekCookieHeader);
    try {
      await waitFor(() => expect(hook.result.current.hydrated).toBe(true));
      await hook.rerender({ enabledSources: ['linuxdo', 'nodeseek'] });
      await waitFor(() => expect(readNodeSeekCookieHeader).toHaveBeenCalledTimes(1));
      await act(async () => hook.result.current.beginAccountIdentityCheck('nodeseek', 9));
      await act(async () => cookie.resolve('session=candidate'));
      await waitFor(async () =>
        expect(await accountSessionStore.loadPendingAccountMigrations()).not.toContain('nodeseek')
      );
      expect(mockGetCurrentUser).not.toHaveBeenCalled();
      expect(hook.result.current.accountSessionViewModels.nodeseek.isVerifying).toBe(true);
    } finally {
      cookie.resolve('');
      await hook.unmount();
    }
  });

  it('migrates a disabled site only on its first enable, including after restart', async () => {
    const readNodeSeekCookieHeader = jest.fn(async () => undefined);
    const options = { enabledSourcesReady: true, readNodeSeekCookieHeader };
    const first = await renderStatusController({ ...options, enabledSources: ['linuxdo'] });
    await waitFor(() => expect(first.hook.result.current.hydrated).toBe(true));
    expect(readNodeSeekCookieHeader).not.toHaveBeenCalled();
    await first.hook.unmount();
    const { hook } = await renderStatusController({ ...options, enabledSources: ['linuxdo'] });
    try {
      await waitFor(() => expect(hook.result.current.hydrated).toBe(true));
      expect(mockReadLinuxDoCookieHeader).toHaveBeenCalledTimes(1);
      expect(readNodeSeekCookieHeader).not.toHaveBeenCalled();
      await hook.rerender({ enabledSources: ['linuxdo', 'nodeseek'] });
      await waitFor(() => expect(readNodeSeekCookieHeader).toHaveBeenCalledTimes(1));
      await hook.rerender({ enabledSources: ['linuxdo'] });
      await hook.rerender({ enabledSources: ['linuxdo', 'nodeseek'] });
      expectCalledOnce({ readNodeSeekCookieHeader, mockReadLinuxDoCookieHeader });
    } finally {
      await hook.unmount();
    }
  });

  it('finishes cold migration within the same deadline when the marker write stalls', async () => {
    jest.useFakeTimers();
    const gate = Promise.withResolvers<void>();
    const marker = jest
      .spyOn(accountSessionStore, 'savePendingAccountMigrations')
      .mockImplementationOnce(() => gate.promise);
    try {
      const { hook } = await renderReadySources(['nodeseek'], async () => '');
      expect(marker).toHaveBeenCalled();
      await act(async () => jest.advanceTimersByTimeAsync(5000));
      expect(hook.result.current.hydrated).toBe(true);
      expect(diagnosticFinishes('account-migration')).toEqual([
        expect.objectContaining({ outcome: 'partial', reason: 'timeout' })
      ]);
    } finally {
      await act(async () => gate.resolve());
      jest.useRealTimers();
    }
  });

  it('bounds only one-time migration and releases its probe before sessions are ready', async () => {
    jest.useFakeTimers();
    const readNodeSeekCookieHeader = jest.fn(async () => 'session=candidate');
    mockGetCurrentUser.mockImplementationOnce(
      async ({ signal }) =>
        new Promise<never>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('migration canceled')), { once: true });
        })
    );

    try {
      const { hook } = await renderReadySources(['nodeseek'], readNodeSeekCookieHeader);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(mockGetCurrentUser).toHaveBeenCalledTimes(1);
      expect(hook.result.current.hydrated).toBe(false);

      await act(async () => {
        await jest.advanceTimersByTimeAsync(5_000);
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(hook.result.current.hydrated).toBe(true);
      expect(hook.result.current.statusBusy).toBe(false);
      expect(await accountSessionStore.loadPendingAccountMigrations()).not.toContain('nodeseek');
      expect(diagnosticFinishes('account-migration')).toEqual([
        expect.objectContaining({ outcome: 'partial', reason: 'timeout' })
      ]);

      mockGetCurrentUser.mockResolvedValue(nodeSeekUser);
      await act(async () => {
        await hook.result.current.probeAccountStatus('nodeseek');
        await jest.runOnlyPendingTimersAsync();
      });
      expect(mockGetCurrentUser).toHaveBeenCalledTimes(2);
      expect(hook.result.current.accountSessionViewModels.nodeseek).toMatchObject({
        identityTrust: 'confirmed',
        currentUser: nodeSeekUser,
        isVerifying: false
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([1, 2])('finishes cold migration on time when native Cookie read %i stalls', async (stalledRead) => {
    jest.useFakeTimers();
    const pending = Promise.withResolvers<string>();
    let reads = 0;
    const readNodeSeekCookieHeader = jest.fn(async () =>
      ++reads === stalledRead ? pending.promise : 'session=candidate'
    );
    try {
      const { hook } = await renderReadySources(['nodeseek'], readNodeSeekCookieHeader);
      await act(async () => Promise.resolve());
      expect(readNodeSeekCookieHeader).toHaveBeenCalledTimes(stalledRead);
      expect(hook.result.current.hydrated).toBe(false);
      await act(async () => jest.advanceTimersByTimeAsync(5_000));

      expect(hook.result.current.hydrated).toBe(true);
      expect(hook.result.current.statusBusy).toBe(false);
      expect(await accountSessionStore.loadPendingAccountMigrations()).not.toContain('nodeseek');
      await act(async () => pending.resolve('session=late'));
      expect(mockGetCurrentUser).not.toHaveBeenCalled();
    } finally {
      await act(async () => pending.resolve('session=late'));
      jest.useRealTimers();
    }
  });

  afterEach(async () => {
    await actAndWait(() => new Promise((resolve) => setTimeout(resolve, 0)));
    setDiagnosticWriter(null);
    jest.restoreAllMocks();
  });

  it('keeps the current confirmation and reports the failed local save on refresh', async () => {
    mockGetCurrentUser.mockResolvedValue(nodeSeekUser);
    const { hook, notify, onAccountStatusChanged, refreshStatus } = await renderStatusController({
      enabledSources: ['nodeseek'],
      readNodeSeekCookieHeader: async () => 'session=PRIVATE_ACCOUNT_COOKIE'
    });
    const save = jest.spyOn(AsyncStorage, 'setItem').mockRejectedValueOnce(new Error('PRIVATE_ACCOUNT_STORAGE'));
    const productResult = await act(async () => hook.result.current.probeAccountStatus('nodeseek'));
    expect(productResult).toMatchObject({
      status: 'same',
      session: { identityTrust: 'confirmed', currentUser: nodeSeekUser }
    });
    expect('partial' in productResult && productResult.partial).not.toBe(true);
    await waitFor(() =>
      expect(hook.result.current.accountSessionViewModels.nodeseek.currentUser).toEqual(nodeSeekUser)
    );
    expect(onAccountStatusChanged).not.toHaveBeenCalled();
    save.mockRejectedValueOnce(new Error('PRIVATE_ACCOUNT_STORAGE'));
    await refreshStatus();
    expect(notify).toHaveBeenCalledWith('账号状态已刷新，但本机保存失败');
    expect(diagnosticFinishes('account-reconcile')).toEqual([
      expect.objectContaining({ outcome: 'partial', reason: 'storage_error', didPersist: false }),
      expect.objectContaining({ outcome: 'partial', reason: 'storage_error', didPersist: false })
    ]);
    expect(diagnosticFinishes('account-refresh')[0]).toMatchObject({
      outcome: 'partial',
      reason: 'storage_error',
      errorCount: 1
    });
    expect(JSON.stringify(diagnosticEvents.map(eventPayload))).not.toMatch(/PRIVATE_ACCOUNT|session=|bob|space\/17/);
  });

  it('reports incomplete sites in catalog order even when the first check finishes last', async () => {
    const { hook, notify } = await renderStatusController({ enabledSources: ['yaohuo', 'linuxdo', 'nodeseek'] });
    const sessions = createSiteSessionStates();
    const delayed = Promise.withResolvers<void>();
    await act(async () => {
      const refresh = hook.result.current.refreshAccountStatus({
        reconcile: async (source) => {
          if (source === 'nodeseek') {
            await delayed.promise;
            return { status: 'stale' };
          }
          return { status: 'same', session: sessions[source], partial: source === 'yaohuo' };
        }
      });
      await Promise.resolve();
      delayed.resolve();
      await refresh;
    });
    expect(notify).toHaveBeenCalledWith('账号状态部分刷新失败：NodeSeek、妖火');
    expect(diagnosticFinishes('account-refresh')[0]).toMatchObject({ outcome: 'partial', itemCount: 3, errorCount: 2 });
  });

  it.each(['account-session.v1.nodeseek', 'account-session.migration.v1'])(
    'retries an unsuccessful local read of %s before resuming ordinary startup',
    async (failingKey) => {
      const key = 'account-session.v1.nodeseek';
      const signedIn = await seedStoredNodeSeekSession();
      const read = AsyncStorage.getItem.bind(AsyncStorage);
      let failurePending = true;
      const reader = jest.spyOn(AsyncStorage, 'getItem').mockImplementation((candidate) => {
        if (candidate !== failingKey || !failurePending) return read(candidate);
        failurePending = false;
        return Promise.reject(new Error('temporary local read failure'));
      });
      const readNodeSeekCookieHeader = jest.fn(async () => 'session=known');
      const { hook } = await renderReadySources(['nodeseek'], readNodeSeekCookieHeader);
      try {
        await waitFor(() => expect(hook.result.current.hydrated).toBe(true));
        expect(reader.mock.calls.filter(([candidate]) => candidate === failingKey)).toHaveLength(2);
        expect(hook.result.current.accountSessionViewModels.nodeseek).toMatchObject({
          currentUser: nodeSeekUser,
          identityTrust: 'unknown'
        });
        expectNoCalls({ readNodeSeekCookieHeader, mockGetCurrentUser });
        expect(await read(key)).toBe(signedIn);
      } finally {
        await hook.unmount();
        reader.mockRestore();
      }
    }
  );

  it('ignores a retired restore loader rejection after the fresh StrictMode owner hydrates', async () => {
    await AsyncStorage.setItem('account-session.migration.v1', '1');
    const loading =
      Promise.withResolvers<Awaited<ReturnType<typeof accountSessionStore.loadPendingAccountMigrations>>>();
    jest.spyOn(accountSessionStore, 'loadPendingAccountMigrations').mockImplementationOnce(() => loading.promise);
    const { latest, mount, notify, root } = createStrictRestoreHarness();
    try {
      await mount();
      await waitFor(() => expect(latest.current?.hydrated).toBe(true));

      await act(async () => loading.reject(new Error('RETIRED_STRICT_RESTORE_REJECTION')));
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(latest.current?.hydrated).toBe(true);
      expect(diagnosticFinishes('account-restore').map((event) => event.outcome)).toEqual(['canceled', 'success']);
      expectNoCalls({ notify, mockGetCurrentUser });
    } finally {
      loading.resolve([]);
      await act(async () => root.unmount());
    }
  });

  it('does not retire a newer manual probe when migration times out', async () => {
    jest.useFakeTimers();
    const migrationIdentity = Promise.withResolvers<UserIdentity>();
    const manualIdentity = Promise.withResolvers<UserIdentity>();
    let manualSignal: AbortSignal | undefined;
    mockGetCurrentUser
      .mockImplementationOnce(async () => migrationIdentity.promise)
      .mockImplementationOnce(async (options) => {
        manualSignal = options.signal;
        return manualIdentity.promise;
      });
    const { hook } = await renderReadySources(['nodeseek'], async () => 'session=safe');
    let manual: ReturnType<typeof hook.result.current.probeAccountStatus> = Promise.resolve({ status: 'stale' });
    try {
      expect(mockGetCurrentUser).toHaveBeenCalledTimes(1);
      await act(async () => {
        manual = hook.result.current.probeAccountStatus('nodeseek', { surfaceGeneration: 2 });
      });
      expect(mockGetCurrentUser).toHaveBeenCalledTimes(2);
      await actAndWait(() => jest.advanceTimersByTimeAsync(5_000));

      expect(manualSignal?.aborted).toBe(false);
      expect(hook.result.current.statusBusy).toBe(true);
      await act(async () => migrationIdentity.resolve(nodeSeekUser));
      await waitFor(() => expect(hook.result.current.hydrated).toBe(true));
      expect(manualSignal?.aborted).toBe(false);
      expect(hook.result.current.statusBusy).toBe(true);
    } finally {
      await act(async () => {
        migrationIdentity.resolve(nodeSeekUser);
        manualIdentity.resolve(nextNodeSeekUser);
        await manual;
        await jest.runAllTimersAsync();
      });
      await hook.unmount();
      jest.useRealTimers();
    }
  });

  it.each(['succeeds', 'fails'])(
    'does not publish an old persist result after a terminal identity when saving %s',
    async (outcome) => {
      mockGetCurrentUser.mockResolvedValue(nodeSeekUser);
      const { hook } = await renderStatusController({ enabledSources: ['nodeseek'] });
      const write = AsyncStorage.setItem.bind(AsyncStorage);
      const started = Promise.withResolvers<void>();
      const saving = Promise.withResolvers<void>();
      jest.spyOn(AsyncStorage, 'setItem').mockImplementationOnce(async (key, value) => {
        started.resolve();
        await saving.promise;
        return write(key, value);
      });
      const { probe } = await startReconcile(hook, 'nodeseek');
      await started.promise;
      await act(async () => {
        mockGetCurrentUser.mockResolvedValueOnce(nextNodeSeekUser);
        const next = hook.result.current.probeAccountStatus('nodeseek', { surfaceGeneration: 2 });
        if (outcome === 'succeeds') saving.resolve();
        else saving.reject(new Error('older save failed'));
        await Promise.all([probe, next]);
      });

      const snapshot = hook.result.current.readAccountSessionSnapshot('nodeseek');
      expect(snapshot?.currentUser).toEqual(nextNodeSeekUser);
      expect(snapshot?.lastError).toBeUndefined();
      await expect(probe).resolves.toEqual({ status: 'stale' });
    }
  );

  it('runs a foreground NodeSeek check at its requested priority when a background check is pending', async () => {
    const { hook } = await renderStatusController({ enabledSources: ['nodeseek'] });
    const held = Promise.withResolvers<UserIdentity>();
    mockGetCurrentUser.mockImplementationOnce(() => held.promise).mockResolvedValueOnce(nextNodeSeekUser);
    const { probe: background } = await startReconcile(hook, 'nodeseek');
    try {
      const { probe: foreground } = await startReconcile(hook, 'nodeseek', { foreground: true });
      expect(mockGetCurrentUser.mock.calls.map(([req]) => req.browserFetchIntent?.priority)).toEqual([
        'background',
        'foreground'
      ]);
      await expect(background).resolves.toEqual({ status: 'stale' });
      await actAndWait(() => foreground);
      expect(hook.result.current.accountSessionViewModels.nodeseek.currentUser).toEqual(nextNodeSeekUser);
    } finally {
      await act(async () => held.resolve(nodeSeekUser));
    }
  });

  it('does not attach an old terminal save failure to the next identity', async () => {
    const { hook } = await renderStatusController({ enabledSources: ['nodeseek'] });
    const started = Promise.withResolvers<void>();
    const saving = Promise.withResolvers<void>();
    jest.spyOn(AsyncStorage, 'setItem').mockImplementationOnce(async () => {
      started.resolve();
      await saving.promise;
    });
    await act(async () => {
      hook.result.current.applyAccountSessionEvent({ site: 'nodeseek', type: 'login-expired' });
    });
    await started.promise;
    await act(async () => {
      mockGetCurrentUser.mockResolvedValueOnce(nextNodeSeekUser);
      const next = hook.result.current.probeAccountStatus('nodeseek');
      saving.reject(new Error('older terminal save failed'));
      await next;
    });
    await waitFor(async () => expect(await AsyncStorage.getItem('account-session.v1.nodeseek')).toContain('"id":"18"'));

    const snapshot = hook.result.current.readAccountSessionSnapshot('nodeseek');
    expect(snapshot?.currentUser).toEqual(nextNodeSeekUser);
    expect(snapshot?.lastError).toBeUndefined();
  });

  it('keeps the fresh StrictMode probe busy when its retired predecessor settles', async () => {
    const identity = Promise.withResolvers<UserIdentity>();
    mockGetCurrentUser.mockImplementationOnce(async () => identity.promise);
    const requests: ReturnType<ReturnType<typeof useAccountStatusController>['probeAccountStatus']>[] = [];
    const { latest, mount, root } = createStrictRestoreHarness(
      {
        enabledSourcesReady: false,
        readManagedCookieHeader: async () => ({ status: 'ok', header: 'session=safe' })
      },
      (status) => {
        requests.push(status.probeAccountStatus('nodeseek'));
      }
    );
    try {
      await mount();
      await expect(requests[0]).resolves.toEqual({ status: 'stale' });
      expect(latest.current?.statusBusy).toBe(true);
      expect(mockGetCurrentUser).toHaveBeenCalledTimes(1);
      await actResolveAndWait(identity, () => Promise.all(requests), nextNodeSeekUser);

      await waitFor(() => {
        expect(latest.current?.accountSessionViewModels.nodeseek.currentUser).toEqual(nextNodeSeekUser);
        expect(latest.current?.statusBusy).toBe(false);
      });
    } finally {
      identity.resolve(nextNodeSeekUser);
      await act(async () => root.unmount());
      await Promise.allSettled(requests);
    }
  });

  it('probes only enabled sources and treats disabled reconciliation as stale', async () => {
    const { hook, refreshStatus } = await renderStatusController({
      enabledSources: ['nodeseek']
    });

    await refreshStatus();

    expect(mockGetCurrentUser).toHaveBeenCalledWith(expect.objectContaining({ source: 'nodeseek' }));
    expect(mockGetCurrentUser).not.toHaveBeenCalledWith(expect.objectContaining({ source: 'linuxdo' }));
    expect(mockCheckYaohuoLogin).not.toHaveBeenCalled();
    await expect(hook.result.current.probeAccountStatus('linuxdo')).resolves.toEqual({ status: 'stale' });
    expect(diagnosticFinishes('account-reconcile', 'linuxdo')).toEqual([
      expect.objectContaining({ outcome: 'stale', reason: 'source_disabled' })
    ]);
  });

  it('leaves initial hydration probes to the foreground-ready batch', async () => {
    const { hook, refreshStatus } = await renderStatusController({
      enabledSources: []
    });

    await hook.rerender({
      enabledSources: ['nodeseek']
    });

    expect(mockGetCurrentUser).not.toHaveBeenCalled();

    await refreshStatus();

    expect(mockGetCurrentUser).toHaveBeenCalledTimes(1);
    expect(mockGetCurrentUser).toHaveBeenCalledWith(expect.objectContaining({ source: 'nodeseek' }));
  });

  it('aborts a disabled probe without reconciling automatically after re-enable', async () => {
    const identity = Promise.withResolvers<UserIdentity>();
    const readNodeSeekCookieHeader = safeNodeSeekCookie();
    mockGetCurrentUser.mockReturnValueOnce(identity.promise);
    const { hook, onAccountStatusChanged } = await renderStatusController({
      enabledSources: ['nodeseek'],
      readNodeSeekCookieHeader
    });
    const { probe } = await startReconcile(hook, 'nodeseek');
    await waitFor(() => expect(mockGetCurrentUser).toHaveBeenCalledTimes(1));
    const signal = mockGetCurrentUser.mock.calls[0]![0].signal;
    expect(signal?.aborted).toBe(false);
    await hook.rerender({ enabledSources: [] });
    expect(signal?.aborted).toBe(true);
    await expect(probe).resolves.toEqual({ status: 'stale' });

    await act(() => identity.resolve(nodeSeekUser));
    expect(onAccountStatusChanged).not.toHaveBeenCalled();
    expect(hook.result.current.readAccountSessionSnapshot('nodeseek').currentUser).toBeUndefined();
    await hook.rerender({ enabledSources: ['nodeseek'] });
    expectCalledOnce({ readNodeSeekCookieHeader, mockGetCurrentUser });
  });

  it('prevents a delayed startup projection from replacing a newer confirmed account', async () => {
    await seedStoredNodeSeekSession();
    const next = testForumUser('nodeseek', '42', 'next');
    mockGetCurrentUser.mockResolvedValue(next);
    const { hook } = await renderStatusController({
      enabledSourcesReady: false,
      readNodeSeekCookieHeader: safeNodeSeekCookie()
    });
    await actAndWait(() => hook.result.current.probeAccountStatus('nodeseek'));
    const expected = { currentUser: next, identityTrust: 'confirmed' } as const;
    await waitForSession(hook, 'nodeseek', expected);

    await hook.rerender({ enabledSourcesReady: true });
    await waitFor(() => expect(hook.result.current.hydrated).toBe(true));
    expect(hook.result.current.readAccountSessionSnapshot('nodeseek')).toMatchObject(expected);
    expect(hook.result.current.accountSessionViewModels.nodeseek).toMatchObject(expected);
  });

  it('retains a failed save for the next host only while the in-memory session survives', async () => {
    await AsyncStorage.setItem('account-session.migration.v1', '1');
    mockGetCurrentUser.mockResolvedValue(nodeSeekUser);
    const mount = async () => {
      const { hook } = await renderReadySources(['nodeseek'], safeNodeSeekCookie());
      await waitFor(() => expect(hook.result.current.hydrated).toBe(true));
      return hook;
    };
    const first = await mount();
    const write = jest.spyOn(AsyncStorage, 'setItem').mockRejectedValueOnce(new Error('storage full'));
    try {
      await act(async () => {
        await expect(first.result.current.probeAccountStatus('nodeseek')).resolves.toMatchObject({ persisted: false });
      });
      await waitForSession(first, 'nodeseek', confirmedNodeSeek);
      expect(await AsyncStorage.getItem('account-session.v1.nodeseek')).toBeNull();
      resetForumSourceQueries('nodeseek', appQueryClient);
      await first.unmount();
      const same = await mount();
      await waitForSession(same, 'nodeseek', confirmedNodeSeek);
      await act(async () => appQueryClient.clear());
      await waitForSession(same, 'nodeseek', confirmedNodeSeek);
      await same.unmount();
      const cleared = await mount();
      await waitForSession(cleared, 'nodeseek', { identityTrust: 'unknown' });
      expect(mockGetCurrentUser).toHaveBeenCalledTimes(1);
    } finally {
      write.mockRestore();
    }
  });

  it('keeps the confirmed account available to readers after query eviction', async () => {
    mockGetCurrentUser.mockResolvedValue(nodeSeekUser);
    const { hook } = await renderStatusController({
      enabledSources: ['nodeseek'],
      readNodeSeekCookieHeader: safeNodeSeekCookie()
    });
    await actAndWait(() => hook.result.current.probeAccountStatus('nodeseek'));
    await waitForSession(hook, 'nodeseek', confirmedNodeSeek);

    await act(async () => appQueryClient.clear());
    expect(hook.result.current.readAccountSessionSnapshot('nodeseek')).toMatchObject(confirmedNodeSeek);
    await waitForSession(hook, 'nodeseek', confirmedNodeSeek);
    expect(mockGetCurrentUser).toHaveBeenCalledTimes(1);
  });

  it('preserves the trusted identity without reconciling automatically after re-enable', async () => {
    const readNodeSeekCookieHeader = jest
      .fn<() => Promise<string | undefined>>()
      .mockResolvedValueOnce('session=trusted');
    mockGetCurrentUser.mockImplementation(async ({ source }) => (source === 'nodeseek' ? nodeSeekUser : linuxUser));
    const { hook } = await renderStatusController({
      enabledSources: ['nodeseek'],
      readNodeSeekCookieHeader
    });

    await actAndWait(() => hook.result.current.probeAccountStatus('nodeseek'));
    await waitForSession(hook, 'nodeseek', confirmedNodeSeek);

    await hook.rerender({ enabledSources: [] });
    await waitForSession(hook, 'nodeseek', confirmedNodeSeek);

    await hook.rerender({ enabledSources: ['nodeseek'] });
    expect(readNodeSeekCookieHeader).toHaveBeenCalledTimes(1);
    expect(hook.result.current.accountSessionViewModels.nodeseek.identityTrust).toBe('confirmed');
  });

  it('does not cancel a safe aggregate read when the startup identity probes begin', async () => {
    const aggregate = await startPendingForumQuery(forumQueryKeys.feed(publicAggregateFeed));
    const cookieResult = Promise.withResolvers<string | undefined>();
    const readNodeSeekCookieHeader = jest.fn(() => cookieResult.promise);
    const { hook } = await renderStatusController({ readNodeSeekCookieHeader });
    expect(
      Object.values(hook.result.current.accountSessionViewModels).every(
        (session) => session.identityTrust === 'unknown'
      )
    ).toBe(true);
    let reconciliation!: ReturnType<typeof hook.result.current.refreshAccountStatus>;

    await act(async () => {
      reconciliation = hook.result.current.refreshAccountStatus({
        reconcile: hook.result.current.probeAccountStatus
      });
      await Promise.resolve();
    });

    await waitFor(() => expect(readNodeSeekCookieHeader).toHaveBeenCalledTimes(1));
    await actAndWait(() => aggregate('safe aggregate'));
    await actResolveAndWait(cookieResult, () => reconciliation, undefined);
  });

  it('lets three-site refresh publish fast sites while one protocol runs past five seconds', async () => {
    jest.useFakeTimers();
    const nodeSeekCookie = Promise.withResolvers<string | undefined>();
    mockReadLinuxDoCookieHeader.mockResolvedValue('_t=safe');
    mockReadYaohuoCookieHeader.mockResolvedValue('sidyaohuo=safe');
    mockGetCurrentUser.mockImplementation(async ({ source }) => (source === 'nodeseek' ? nodeSeekUser : linuxUser));
    mockCheckYaohuoLogin.mockResolvedValue(yaohuoLoginOk());
    const { hook, notify } = await renderStatusController({
      readNodeSeekCookieHeader: jest.fn(async () => nodeSeekCookie.promise)
    });
    let refresh!: ReturnType<typeof hook.result.current.refreshAccountStatus>;
    let settled = false;

    try {
      await act(async () => {
        refresh = hook.result.current.refreshAccountStatus({ reconcile: hook.result.current.probeAccountStatus });
        void refresh.then(() => {
          settled = true;
        });
        await Promise.resolve();
      });
      await actAndWait(() => jest.advanceTimersByTimeAsync(5_000));

      expect(settled).toBe(false);
      expect(hook.result.current.accountSessionViewModels.nodeseek.isVerifying).toBe(true);
      for (const source of ['linuxdo', 'yaohuo'] as const) {
        expect(hook.result.current.accountSessionViewModels[source].identityTrust).toBe('confirmed');
      }
      expect(notify).not.toHaveBeenCalled();

      nodeSeekCookie.resolve('session=safe');
      await act(async () => {
        await refresh;
        await jest.runOnlyPendingTimersAsync();
      });

      expect(hook.result.current.accountSessionViewModels.nodeseek).toMatchObject({
        identityTrust: 'confirmed',
        currentUser: nodeSeekUser,
        isVerifying: false
      });
      expect(notify).toHaveBeenCalledWith('账号状态已刷新');
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps private reads active while a confirmed identity is checked', async () => {
    mockGetCurrentUser.mockResolvedValue(nodeSeekUser);
    const { hook } = await renderStatusController({ readNodeSeekCookieHeader: safeNodeSeekCookie() });
    await actAndWait(() => hook.result.current.probeAccountStatus('nodeseek'));
    await waitFor(() => expect(hook.result.current.accountSessionViewModels.nodeseek.identityTrust).toBe('confirmed'));

    const finish = await startPendingForumQuery(forumQueryKeys.feed(queryPlan('nodeseek', 'feed', 'authenticated:0')));

    await act(async () => {
      hook.result.current.beginAccountIdentityCheck('nodeseek');
      await Promise.resolve();
    });
    await finish('current private read');
  });

  it('keeps a cold-start Cookie candidate non-authenticated when identity is unknown', async () => {
    mockReadLinuxDoCookieHeader.mockResolvedValue('cf_clearance=verification; _t=stale-session');
    mockGetCurrentUser.mockRejectedValueOnce(new Error('linux.do 状态暂时无法确认'));
    const { hook, refreshStatus } = await renderStatusController({ enabledSources: ['linuxdo'] });
    await act(async () => {
      hook.result.current.applyAccountSessionEvent({
        site: 'linuxdo',
        type: 'cookie-loaded',
        cookieSummary: ['cf_clearance', '_t'],
        hasVerification: true
      });
    });

    await refreshStatus();

    await waitForSession(hook, 'linuxdo', {
      identityTrust: 'unknown',
      status: 'verified',
      isLoggedIn: false,
      summaryLabel: '暂时无法确认',
      lastError: 'linux.do 状态暂时无法确认'
    });
  });

  it.each(['unknown', 'confirmed'] as const)(
    'preserves identity during a typed Account challenge (%s)',
    async (identityTrust) => {
      mockGetCurrentUser.mockRejectedValueOnce(
        Object.assign(new Error('linux.do 需要完成 Cloudflare 验证'), {
          source: 'linuxdo',
          kind: 'verification-required',
          reason: 'cloudflare',
          verificationRequired: true
        })
      );
      const initialSession = testAccountSnapshot(
        'linuxdo',
        identityTrust,
        identityTrust === 'confirmed' ? { status: 'logged-in', currentUser: linuxUser } : {}
      );
      const { hook } = await renderStatusController({
        enabledSources: ['linuxdo'],
        initialSession: identityTrust === 'confirmed' ? initialSession : undefined
      });
      const result = await act(async () => await hook.result.current.probeAccountStatus('linuxdo'));

      expect(result).toMatchObject({
        status: 'unknown',
        errorInfo: {
          kind: 'verification-required',
          verificationRequired: true
        }
      });
      const expected = {
        identityTrust,
        isVerifying: false,
        status: initialSession.status,
        lastError: 'linux.do 需要完成 Cloudflare 验证'
      };
      await waitForSession(hook, 'linuxdo', expected);
      expect(hook.result.current.accountSessionViewModels.linuxdo.currentUser).toEqual(initialSession.currentUser);
    }
  );

  it('commits the changed snapshot before advancing the source scope', async () => {
    mockGetCurrentUser.mockImplementation(async ({ source }) => (source === 'nodeseek' ? nodeSeekUser : linuxUser));
    const committedSnapshots: AccountSessionSnapshot[] = [];
    const onAccountStatusChanged = jest.fn<StatusControllerOptions['onAccountStatusChanged']>((site) => {
      committedSnapshots.push(hook.result.current.readAccountSessionSnapshot(site));
    });
    const { hook, refreshStatus } = await renderStatusController({
      readNodeSeekCookieHeader: safeNodeSeekCookie(),
      onAccountStatusChanged
    });

    await refreshStatus();
    await waitFor(() =>
      expect(hook.result.current.accountSessionViewModels.nodeseek.currentUser).toEqual(nodeSeekUser)
    );

    mockGetCurrentUser.mockImplementation(async ({ source }) => (source === 'nodeseek' ? nextNodeSeekUser : linuxUser));
    await actAndWait(() => hook.result.current.probeAccountStatus('nodeseek'));

    expect(onAccountStatusChanged).toHaveBeenCalledWith('nodeseek');
    expect(committedSnapshots.at(-1)).toMatchObject({ currentUser: nextNodeSeekUser, identityTrust: 'confirmed' });
    await waitFor(() =>
      expect(hook.result.current.accountSessionViewModels.nodeseek.currentUser).toEqual(nextNodeSeekUser)
    );
  });

  it('commits the canonical snapshot before reconciliation resolves', async () => {
    mockGetCurrentUser.mockResolvedValue(nodeSeekUser);
    const sourceFeedKey = forumQueryKeys.feed(queryPlan('nodeseek', 'feed'), { feedFilter: 'postTime' });
    const sourceCategoriesKey = forumQueryKeys.categories(queryPlan('nodeseek', 'categories'));
    const aggregateFeedKey = forumQueryKeys.feed(aggregateQueryPlan('feed'));
    appQueryClient.setQueryData(sourceFeedKey, { private: true });
    appQueryClient.setQueryData(sourceCategoriesKey, { private: true });
    appQueryClient.setQueryData(aggregateFeedKey, { safe: true });
    const { hook, onAccountStatusChanged } = await renderStatusController({
      readNodeSeekCookieHeader: safeNodeSeekCookie()
    });

    const settled = await act(async () =>
      hook.result.current.probeAccountStatus('nodeseek').then((result) => ({
        result,
        snapshotAtResolution: hook.result.current.readAccountSessionSnapshot('nodeseek')
      }))
    );

    expect(settled.result.status).toBe('same');
    expect(onAccountStatusChanged).not.toHaveBeenCalled();
    expect(appQueryClient.getQueryData(sourceFeedKey)).toBeUndefined();
    expect(appQueryClient.getQueryData(sourceCategoriesKey)).toBeUndefined();
    expect(appQueryClient.getQueryData(aggregateFeedKey)).toEqual({ safe: true });
    expect(settled.snapshotAtResolution).toMatchObject({
      status: 'logged-in',
      currentUser: nodeSeekUser,
      identityTrust: 'confirmed'
    });
  });

  it('makes an authoritative terminal identity win over a late probe', async () => {
    const identity = Promise.withResolvers<UserIdentity>();
    mockGetCurrentUser.mockImplementationOnce(async () => identity.promise);
    const { hook } = await renderStatusController({ readNodeSeekCookieHeader: safeNodeSeekCookie() });
    const { probe } = await startReconcile(hook, 'nodeseek');
    await waitFor(() => expect(mockGetCurrentUser).toHaveBeenCalledTimes(1));
    await act(async () => {
      expect(hook.result.current.applyAccountSessionEvent({ site: 'nodeseek', type: 'cleared' })).toBe(true);
      identity.resolve(nodeSeekUser);
      await probe;
    });

    await waitForSession(hook, 'nodeseek', {
      status: 'anonymous',
      identityTrust: 'none'
    });
  });

  it('clears the prior probe error when authoritative identity settles', async () => {
    mockGetCurrentUser.mockRejectedValueOnce(new Error('offline before clear'));
    const { hook } = await renderStatusController({ readNodeSeekCookieHeader: safeNodeSeekCookie() });

    await actAndWait(() => hook.result.current.probeAccountStatus('nodeseek'));
    await waitFor(() =>
      expect(hook.result.current.accountSessionViewModels.nodeseek.lastError).toBe('offline before clear')
    );

    await act(async () => {
      hook.result.current.applyAccountSessionEvent({ site: 'nodeseek', type: 'cleared' });
    });

    await waitFor(() => expect(hook.result.current.accountSessionViewModels.nodeseek.lastError).toBeUndefined());
  });

  it('keeps the confirmed identity while a closing-surface check runs or fails', async () => {
    mockGetCurrentUser.mockResolvedValueOnce(nodeSeekUser);
    const { hook } = await renderStatusController({ readNodeSeekCookieHeader: safeNodeSeekCookie() });
    await actAndWait(() => hook.result.current.probeAccountStatus('nodeseek'));
    await waitFor(() => expect(hook.result.current.accountSessionViewModels.nodeseek.identityTrust).toBe('confirmed'));

    await act(async () => {
      hook.result.current.beginAccountIdentityCheck('nodeseek', 7);
    });
    await waitForSession(hook, 'nodeseek', {
      identityTrust: 'confirmed',
      isVerifying: true
    });

    const closingIdentity = Promise.withResolvers<UserIdentity>();
    mockGetCurrentUser.mockImplementationOnce(async () => closingIdentity.promise);
    const { probe: closingProbe } = await startReconcile(hook, 'nodeseek', { surfaceGeneration: 7 });
    await waitForSession(hook, 'nodeseek', {
      identityTrust: 'confirmed',
      isVerifying: true
    });

    await actRejectAndWait(closingIdentity, () => closingProbe, new Error('offline after surface close'));
    await waitForSession(hook, 'nodeseek', { ...confirmedNodeSeek, isVerifying: false });
  });

  it('releases stale verification workflow state after canonical identity settles', async () => {
    await seedStoredNodeSeekSession();
    const { hook } = await renderReadySources(['nodeseek'], safeNodeSeekCookie());
    await waitFor(() => expect(hook.result.current.hydrated).toBe(true));
    mockGetCurrentUser.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(nodeSeekUser);
    await actAndWait(() => hook.result.current.probeAccountStatus('nodeseek'));
    await waitForSession(hook, 'nodeseek', { identityTrust: 'unknown', lastError: 'offline' });

    await actAndWait(() => hook.result.current.probeAccountStatus('nodeseek'));

    await waitForSession(hook, 'nodeseek', {
      status: 'logged-in',
      ...confirmedNodeSeek,
      isVerifying: false
    });
    expect(hook.result.current.accountSessionViewModels.nodeseek.lastError).toBeUndefined();
  });

  it('does not publish an anonymous result detected inside an open login surface', async () => {
    mockGetCurrentUser.mockRejectedValue(nodeSeekExpiredError('未登录'));
    const { hook, onAccountStatusChanged } = await renderStatusController({
      readManagedCookieHeader: jest.fn(async () => ({ status: 'ok' as const, header: '' })),
      initialSession: loggedInNodeSeek()
    });

    const before = await AsyncStorage.getItem('account-session.v1.nodeseek');
    await expect(
      hook.result.current.probeAccountStatus('nodeseek', { publishAnonymous: false })
    ).resolves.toMatchObject({ status: 'anonymous' });

    expect(hook.result.current.accountSessionViewModels.nodeseek).toMatchObject(confirmedNodeSeek);
    expect(onAccountStatusChanged).not.toHaveBeenCalled();
    expect(await AsyncStorage.getItem('account-session.v1.nodeseek')).toBe(before);
  });

  it('lets the linux.do current-session response decide identity when a candidate cookie has no _t', async () => {
    const readManagedCookieHeader = jest.fn<ReadManagedCookieHeader>(async () => ({
      status: 'ok' as const,
      header: '_forum_session=current-session'
    }));
    const { hook, refreshStatus } = await renderStatusController({
      enabledSources: ['linuxdo'],
      readManagedCookieHeader
    });

    await refreshStatus();

    await waitForSession(hook, 'linuxdo', {
      status: 'logged-in',
      currentUser: linuxUser
    });
    expect(readManagedCookieHeader).toHaveBeenCalledWith('https://linux.do/session/current.json');
    expect(mockGetCurrentUser).not.toHaveBeenCalledWith(expect.objectContaining({ cookieHeader: expect.anything() }));
  });

  it('isolates an exact CookieManager read failure from the other sites', async () => {
    const { hook, notify, refreshStatus } = await renderStatusController({
      readManagedCookieHeader: jest.fn(async (exactUrl: string) =>
        exactUrl.includes('yaohuo.me')
          ? { status: 'error' as const, message: 'CookieManager unavailable' }
          : { status: 'ok' as const, header: '' }
      )
    });

    await refreshStatus();
    await waitFor(() => {
      expect(hook.result.current.accountSessionViewModels.yaohuo.lastError).toBe('CookieManager unavailable');
      expect(hook.result.current.accountSessionViewModels.nodeseek.status).toBe('anonymous');
    });
    expect(notify).toHaveBeenCalledWith('账号状态部分刷新失败：妖火');
  });

  it.each([
    { candidate: 'session', header: 'session=safe' },
    { candidate: 'verification only', header: 'cf_clearance=current-verification' }
  ])('uses NodeSeek account status without forwarding the candidate header ($candidate)', async ({ header }) => {
    mockGetCurrentUser.mockImplementation(async ({ source }) => (source === 'nodeseek' ? nodeSeekUser : linuxUser));
    const { hook, notify, refreshStatus } = await renderStatusController({
      readNodeSeekCookieHeader: async () => header
    });
    await refreshStatus();
    await waitForSession(hook, 'nodeseek', { status: 'logged-in', currentUser: nodeSeekUser });
    expect(mockGetCurrentUser).toHaveBeenCalledWith(expect.objectContaining({ source: 'nodeseek' }));
    expect(mockGetCurrentUser).not.toHaveBeenCalledWith(expect.objectContaining({ nodeSeekCookie: expect.anything() }));
    expect(notify).toHaveBeenCalledWith('账号状态已刷新');
  });

  it('does not sign in to NodeSeek with a different site’s current user', async () => {
    mockGetCurrentUser.mockResolvedValue(linuxUser);
    const { hook } = await renderStatusController({
      enabledSources: ['nodeseek'],
      readNodeSeekCookieHeader: safeNodeSeekCookie()
    });

    const result = await act(async () => hook.result.current.probeAccountStatus('nodeseek'));

    expect(result).toMatchObject({ status: 'unknown', errorInfo: { reason: 'invalid_account_observation' } });
    const account = hook.result.current.accountSessionViewModels.nodeseek;
    expect(account.hasConfirmedAccount).toBe(false);
    expect(account.currentUser).toBeUndefined();
  });

  it('keeps NodeSeek verification when the homepage confirms a guest with a candidate cookie', async () => {
    const { hook, refreshStatus } = await renderReadySources(['nodeseek'], safeNodeSeekCookie());
    await refreshStatus();
    await waitForSession(hook, 'nodeseek', { ...anonymousSession, status: 'verified' });
    expect(hook.result.current.accountSessionViewModels.nodeseek.lastError).toBeUndefined();
  });

  it.each(['unknown', 'signed-in'])(
    'projects an expired NodeSeek session as anonymous after refreshing an %s account',
    async (initial) => {
      mockGetCurrentUser.mockRejectedValueOnce(nodeSeekExpiredError('NodeSeek 登录已失效', true));
      const { hook, notify, refreshStatus } = await renderStatusController({
        readNodeSeekCookieHeader: async () => 'session=expired',
        initialSession: initial === 'signed-in' ? loggedInNodeSeek() : undefined
      });
      await refreshStatus();
      await waitForSession(hook, 'nodeseek', anonymousSession);
      expect(notify).toHaveBeenLastCalledWith('账号状态已刷新');
    }
  );

  it('runs a protected read recheck after an ordinary probe and shares it with other protected rechecks', async () => {
    const ordinary = Promise.withResolvers<{ status: 'ok'; header: string }>();
    const protectedRead = Promise.withResolvers<void>();
    const readManagedCookieHeader = jest
      .fn<ReadManagedCookieHeader>()
      .mockImplementationOnce(() => ordinary.promise)
      .mockResolvedValue({ status: 'ok', header: '' });
    const release = jest.fn(async () => {});
    const prepareReadRecheck = jest.fn(() => ({ ready: protectedRead.promise, release }));
    const { hook } = await renderStatusController({ enabledSources: ['linuxdo'], readManagedCookieHeader });
    const reconcile = hook.result.current.probeAccountStatus;
    let old!: ReturnType<typeof reconcile>,
      checked!: ReturnType<typeof reconcile>,
      joined!: ReturnType<typeof reconcile>;
    try {
      await act(async () => {
        old = reconcile('linuxdo');
      });
      await waitFor(() => expect(readManagedCookieHeader).toHaveBeenCalledTimes(1));
      await act(async () => {
        checked = reconcile('linuxdo', { prepareReadRecheck });
        joined = reconcile('linuxdo', { prepareReadRecheck });
      });
      expect(prepareReadRecheck).toHaveBeenCalledTimes(1);
      expect(readManagedCookieHeader).toHaveBeenCalledTimes(1);
      await act(async () => {
        protectedRead.resolve();
        ordinary.resolve({ status: 'ok', header: '' });
        await expect(Promise.all([old, checked, joined])).resolves.toMatchObject([
          { status: 'stale' },
          { status: 'same' },
          { status: 'same' }
        ]);
      });
      expect(readManagedCookieHeader).toHaveBeenCalledTimes(2);
      expect(release).toHaveBeenCalledTimes(1);
    } finally {
      ordinary.resolve({ status: 'ok', header: '' });
      protectedRead.resolve();
      await hook.unmount();
    }
  });

  it('releases the account busy state when clearing interrupts its probe before a clear event', async () => {
    const waiting = Promise.withResolvers<UserIdentity>();
    mockGetCurrentUser.mockImplementationOnce(() => waiting.promise);
    const { hook } = await renderStatusController({ enabledSources: ['nodeseek'] });
    try {
      const { probe } = await startReconcile(hook, 'nodeseek');
      await waitFor(() => expect(hook.result.current.statusBusy).toBe(true));
      await act(async () => {
        hook.result.current.beginAccountSessionClear('nodeseek');
      });
      await actResolveAndWait(waiting, () => probe, nodeSeekUser);
      await waitFor(() => expect(hook.result.current.statusBusy).toBe(false));
      expect(hook.result.current.accountSessionViewModels.nodeseek.isVerifying).toBe(false);
    } finally {
      waiting.resolve(nodeSeekUser);
      await hook.unmount();
    }
  });

  it('drops a superseded surface probe before it can send or commit stale identity', async () => {
    const firstCookieRead = Promise.withResolvers<{ status: 'ok'; header: string }>();
    const currentCookieRead = Promise.withResolvers<{ status: 'ok'; header: string }>();
    const readManagedCookieHeader = jest
      .fn<ReadManagedCookieHeader>()
      .mockImplementationOnce(async () => firstCookieRead.promise)
      .mockImplementationOnce(async () => currentCookieRead.promise);
    mockGetCurrentUser.mockResolvedValue(nextNodeSeekUser);
    const { hook, onAccountStatusChanged } = await renderStatusController({ readManagedCookieHeader });
    const { probe: staleProbe } = await startReconcile(hook, 'nodeseek', { surfaceGeneration: 1 });
    await waitFor(() => expect(readManagedCookieHeader).toHaveBeenCalledTimes(1));

    let currentProbe!: ReturnType<typeof hook.result.current.probeAccountStatus>;
    let verifyingAtAdmission: boolean | undefined;
    await act(async () => {
      currentProbe = hook.result.current.probeAccountStatus('nodeseek', { surfaceGeneration: 2 });
      verifyingAtAdmission = hook.result.current.readAccountSessionSnapshot('nodeseek').isVerifying;
    });
    await waitFor(() => expect(readManagedCookieHeader).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(hook.result.current.statusBusy).toBe(true));
    const verifyingBeforeOldFinally = hook.result.current.readAccountSessionSnapshot('nodeseek').isVerifying;
    await actResolveAndWait(firstCookieRead, () => staleProbe, { status: 'ok', header: 'session=stale' });
    const currentProbePending = hook.result.current.readAccountSessionSnapshot('nodeseek').isVerifying;
    const busyAfterOldFinally = hook.result.current.statusBusy;
    const requestsBeforeCurrentCookie = mockGetCurrentUser.mock.calls.length;
    await actResolveAndWait(currentCookieRead, () => currentProbe, { status: 'ok', header: 'session=current' });

    expect([verifyingAtAdmission, verifyingBeforeOldFinally, currentProbePending, busyAfterOldFinally]).toEqual([
      true,
      true,
      true,
      true
    ]);
    expect(requestsBeforeCurrentCookie).toBe(0);
    expect(mockGetCurrentUser).toHaveBeenCalledTimes(1);
    expect(onAccountStatusChanged).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(hook.result.current.accountSessionViewModels.nodeseek.currentUser).toEqual(nextNodeSeekUser)
    );
    expect(hook.result.current.statusBusy).toBe(false);
    const terminals = diagnosticFinishes('account-reconcile');
    expect(terminals).toEqual([
      expect.objectContaining({ outcome: 'stale', reason: 'superseded' }),
      expect.objectContaining({ outcome: 'success' })
    ]);
    expect(new Set(terminals.map((event) => event.traceId)).size).toBe(2);
  });

  it('invalidates a closing probe when a newer login surface opens', async () => {
    const firstCookieRead = Promise.withResolvers<{ status: 'ok'; header: string }>();
    const readManagedCookieHeader = jest
      .fn<ReadManagedCookieHeader>()
      .mockImplementationOnce(async () => firstCookieRead.promise);
    mockGetCurrentUser.mockResolvedValue(nextNodeSeekUser);
    const { hook, onAccountStatusChanged } = await renderStatusController({ readManagedCookieHeader });
    const { probe: closingProbe } = await startReconcile(hook, 'nodeseek', { surfaceGeneration: 1 });
    await waitFor(() => expect(readManagedCookieHeader).toHaveBeenCalledTimes(1));

    await act(async () => {
      hook.result.current.beginAccountIdentityCheck('nodeseek', 2);
      firstCookieRead.resolve({ status: 'ok', header: 'session=stale' });
      await closingProbe;
    });

    expectNoCalls({ mockGetCurrentUser, onAccountStatusChanged });
    await waitForSession(hook, 'nodeseek', {
      identityTrust: 'unknown',
      isVerifying: true
    });
  });

  it('retains a newer account check when a superseded surface asks for a handoff', async () => {
    const read = Promise.withResolvers<{ status: 'ok'; header: string }>();
    const readManagedCookieHeader = jest.fn<ReadManagedCookieHeader>(() => read.promise);
    const { hook } = await renderStatusController({ readManagedCookieHeader });
    const beforeProbe = jest.fn(async () => undefined);
    await act(async () => {
      const current = hook.result.current.probeAccountStatus('nodeseek', { surfaceGeneration: 4 });
      const old = hook.result.current.probeAccountStatus('nodeseek', { surfaceGeneration: 3, beforeProbe });
      read.resolve({ status: 'ok', header: '' });
      await expect(current).resolves.toMatchObject({ status: 'anonymous' });
      await expect(old).resolves.toMatchObject({ status: 'stale' });
    });
    expect(beforeProbe).not.toHaveBeenCalled();
  });

  it('confirms the closed page independently of a check that cannot publish anonymous', async () => {
    const identity = Promise.withResolvers<UserIdentity>();
    mockGetCurrentUser
      .mockImplementationOnce(() => identity.promise)
      .mockRejectedValueOnce(nodeSeekExpiredError('未登录'));
    const { hook } = await renderStatusController({ initialSession: loggedInNodeSeek([]) });
    const { probe } = await startReconcile(hook, 'nodeseek', { surfaceGeneration: 3, publishAnonymous: false });
    await waitFor(() => expect(mockGetCurrentUser).toHaveBeenCalledTimes(1));
    const { probe: closed } = await startReconcile(hook, 'nodeseek', { surfaceGeneration: 3 });
    await act(async () => {
      identity.resolve(nextNodeSeekUser);
      await expect(closed).resolves.toMatchObject({ status: 'anonymous' });
      await expect(probe).resolves.toMatchObject({ status: 'stale' });
    });
    await waitFor(() => expect(hook.result.current.accountSessionViewModels.nodeseek.identityTrust).toBe('none'));
    expect(JSON.parse((await AsyncStorage.getItem('account-session.v1.nodeseek'))!)).toMatchObject({
      state: 'anonymous'
    });
  });

  it('hydrates a verified Yaohuo self id before projecting the account', async () => {
    const readManagedCookieHeader = jest.fn<ReadManagedCookieHeader>(async () => ({
      status: 'ok' as const,
      header: 'sidyaohuo=safe'
    }));
    mockCheckYaohuoLogin.mockResolvedValue(yaohuoLoginOk({ ...yaohuoUser, username: '31' }));
    const fetcher = jest.fn<StatusControllerOptions['fetcher']>(async (input) => {
      if (input === 'https://www.yaohuo.me/bbs/userinfo.aspx?touserid=31&siteid=1000') {
        return new Response('<div class="content">昵称:dave</div>');
      }
      throw new Error(`unexpected ${input}`);
    });
    const { hook, refreshStatus } = await renderStatusController({ fetcher, readManagedCookieHeader });

    await refreshStatus();

    await waitFor(() =>
      expect(hook.result.current.accountSessionViewModels.yaohuo.currentUser).toMatchObject(yaohuoUser)
    );
    expect(readManagedCookieHeader).toHaveBeenCalledWith('https://www.yaohuo.me/wapindex.aspx?sid=-2');
    expect(mockCheckYaohuoLogin).not.toHaveBeenCalledWith(expect.objectContaining({ yaohuoCookie: expect.anything() }));
    expect(fetcher).toHaveBeenCalledWith(
      'https://www.yaohuo.me/bbs/userinfo.aspx?touserid=31&siteid=1000',
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
  });

  it('keeps a verified Yaohuo identity when optional profile enrichment fails', async () => {
    mockReadYaohuoCookieHeader.mockResolvedValue('sidyaohuo=safe');
    mockCheckYaohuoLogin.mockResolvedValue(yaohuoLoginOk({ ...yaohuoUser, username: '31' }));
    const fetcher = jest.fn(async (input: string) => {
      if (input === 'https://www.yaohuo.me/bbs/userinfo.aspx?touserid=31&siteid=1000') {
        return new Response('profile unavailable', { status: 503 });
      }
      throw new Error(`unexpected ${input}`);
    });
    const { hook, notify, refreshStatus } = await renderStatusController({ fetcher });

    await refreshStatus();

    await waitForSession(hook, 'yaohuo', {
      status: 'logged-in',
      currentUser: { source: 'yaohuo', id: '31', username: '31' },
      lastError: 'HTTP 503'
    });
    expect(notify).toHaveBeenCalledWith('账号状态部分刷新失败：妖火');
  });

  it('preserves each site last confirmed identity on ordinary refresh failures', async () => {
    let failing = false;
    mockReadYaohuoCookieHeader.mockResolvedValue('sid=safe');
    mockReadLinuxDoCookieHeader.mockResolvedValue('_t=safe');
    mockGetCurrentUser.mockImplementation(async ({ source }) => {
      if (failing && source === 'nodeseek') throw new Error('NodeSeek offline');
      if (failing && source === 'linuxdo') throw new Error('linux.do offline');
      return source === 'nodeseek' ? nodeSeekUser : linuxUser;
    });
    mockCheckYaohuoLogin.mockImplementation(async () =>
      failing
        ? {
            source: 'yaohuo',
            ok: false,
            loginRequired: false,
            loginUrl: '',
            message: '妖火状态暂时无法确认。',
            reason: 'unknown'
          }
        : yaohuoLoginOk()
    );
    const { hook, notify, refreshStatus } = await renderStatusController({
      readNodeSeekCookieHeader: safeNodeSeekCookie()
    });

    const identities = [
      ['nodeseek', nodeSeekUser, 'NodeSeek offline'],
      ['linuxdo', linuxUser, 'linux.do offline'],
      ['yaohuo', yaohuoUser, '妖火状态暂时无法确认。']
    ] as const;
    await refreshStatus();
    await waitFor(() => {
      for (const [site, user] of identities)
        expect(hook.result.current.accountSessionViewModels[site].currentUser).toEqual(user);
    });

    failing = true;
    await refreshStatus();

    await waitFor(() => {
      for (const [site, currentUser, lastError] of identities) {
        expect(hook.result.current.accountSessionViewModels[site]).toMatchObject({
          currentUser,
          status: 'logged-in',
          lastError
        });
      }
    });
    expect(notify).toHaveBeenLastCalledWith('账号状态部分刷新失败：NodeSeek、linux.do、妖火');
  });

  it.each(['nodeseek', 'linuxdo', 'yaohuo'] as const)(
    'supersedes a %s clear when a new identity flow, terminal event, or clear replaces it',
    async (source) => {
      const user = source === 'nodeseek' ? nodeSeekUser : source === 'linuxdo' ? linuxUser : yaohuoUser;
      const onAccountStatusChanged = jest.fn();
      const { hook } = await renderStatusController({
        onAccountStatusChanged,
        initialSession: testAccountSnapshot(source, 'confirmed', { status: 'logged-in', currentUser: user })
      });
      await act(async () => {
        hook.result.current.beginAccountIdentityCheck(source, 10);
      });
      const beforeNewLogin = hook.result.current.beginAccountSessionClear(source);
      expect(beforeNewLogin()).toBe(true);
      await act(async () => {
        hook.result.current.beginAccountIdentityCheck(source, 1);
      });
      expect(beforeNewLogin()).toBe(false);
      await waitForSession(hook, source, { currentUser: user, isVerifying: true });
      const beforeTerminal = hook.result.current.beginAccountSessionClear(source);
      onAccountStatusChanged.mockClear();
      await act(async () => {
        if (source === 'yaohuo') mockCheckYaohuoLogin.mockResolvedValueOnce(yaohuoLoginOk(user));
        else mockGetCurrentUser.mockResolvedValueOnce(user);
        await hook.result.current.probeAccountStatus(source, { surfaceGeneration: 11 });
      });
      expect(beforeTerminal()).toBe(false);
      expect(onAccountStatusChanged).not.toHaveBeenCalled();
      const beforeReplacement = hook.result.current.beginAccountSessionClear(source);
      const replacement = hook.result.current.beginAccountSessionClear(source);
      expect(beforeReplacement()).toBe(false);
      expect(replacement()).toBe(true);
      await hook.rerender({ enabledSources: [] });
      expect(replacement()).toBe(false);
    }
  );

  it('keeps the confirmed NodeSeek account visible for an ordinary HTTP 404', async () => {
    mockGetCurrentUser.mockRejectedValueOnce(Object.assign(new Error('HTTP 404'), { status: 404 }));
    const { hook, refreshStatus } = await renderStatusController({
      readNodeSeekCookieHeader: jest.fn(async () => 'session=current'),
      initialSession: loggedInNodeSeek()
    });

    await refreshStatus();

    await waitForSession(hook, 'nodeseek', {
      status: 'logged-in',
      currentUser: nodeSeekUser,
      lastError: 'HTTP 404'
    });
  });
});
