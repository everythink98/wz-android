import { projectTestAccountSessions } from '../../helpers/accountSessions';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, render, renderHook as renderNativeHook, waitFor } from '@testing-library/react-native';
import { actAndWait } from '../../helpers/actAndWait';
import { createRef, memo, useEffect, useLayoutEffect, useMemo } from 'react';
import { createRoot } from 'test-renderer';

jest.mock('@/sources/sourceRead', () => ({
  ...jest.requireActual<typeof import('@/sources/sourceRead')>('@/sources/sourceRead'),
  getCurrentUserIdentity: jest.fn()
}));
jest.mock('@/sources/yaohuo/reader', () => ({
  ...jest.requireActual<typeof import('@/sources/yaohuo/reader')>('@/sources/yaohuo/reader'),
  checkYaohuoLoginDirect: jest.fn()
}));

import { getCurrentUserIdentity } from '@/sources/sourceRead';
import { checkYaohuoLoginDirect } from '@/sources/yaohuo/reader';
import { useAccountStatusController } from '@/features/account/useAccountStatusController';
import { accountQueryKeys, appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import * as accountSessionStore from '@/platform/storage/accountSessionStore';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { resetForumSourceQueries } from '@/features/account/sessionQueryOwnership';
import {
  createSiteSessionStates,
  type AccountSessionSnapshot,
  type SiteSessionViewModels
} from '@/domain/session/siteSessionState';
import { sessionSources } from '@/domain/forum/sourceCatalog';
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

const mockCheckYaohuoLogin = jest.mocked(checkYaohuoLoginDirect);
const mockGetCurrentUser = jest.mocked(getCurrentUserIdentity);
const mockReadLinuxDoCookieHeader = jest.fn<() => Promise<string | undefined>>();
const mockReadYaohuoCookieHeader = jest.fn<() => Promise<string | undefined>>();
let diagnosticEvents: DiagnosticEvent[] = [];

const linuxUser: UserIdentity = {
  source: 'linuxdo',
  id: '7',
  username: 'alice',
  url: 'https://linux.do/u/alice'
};

const nodeSeekUser: UserIdentity = {
  source: 'nodeseek',
  id: '17',
  username: 'bob',
  url: 'https://www.nodeseek.com/space/17'
};

const nextNodeSeekUser: UserIdentity = {
  source: 'nodeseek',
  id: '18',
  username: 'charlie',
  url: 'https://www.nodeseek.com/space/18'
};

const yaohuoUser: UserIdentity = {
  source: 'yaohuo',
  id: '31',
  username: 'dave',
  url: 'https://www.yaohuo.me/bbs/userinfo.aspx?touserid=31'
};

type ReadManagedCookieHeader = NonNullable<Parameters<typeof useAccountStatusController>[0]['readManagedCookieHeader']>;

type StatusTestOptions = {
  readNodeSeekCookieHeader?: () => Promise<string | undefined>;
  sessionViewModels?: SiteSessionViewModels;
};

async function renderStatusController({
  enabledSources = sessionSources,
  enabledSourcesReady = false,
  fetcher = jest.fn(async () => new Response('{}')),
  getLinuxDoUserAgent = () => 'safe-agent',
  getNodeSeekUserAgent = () => 'safe-agent',
  readNodeSeekCookieHeader = jest.fn(async () => undefined),
  notify = jest.fn(),
  onAccountStatusChanged = jest.fn(),
  readManagedCookieHeader = async (exactUrl: string) => {
    if (exactUrl.includes('nodeseek.com')) {
      return {
        status: 'ok' as const,
        header: (await readNodeSeekCookieHeader()) || ''
      };
    }
    if (exactUrl.includes('linux.do')) {
      return {
        status: 'ok' as const,
        header: (await mockReadLinuxDoCookieHeader()) || ''
      };
    }
    return {
      status: 'ok' as const,
      header: (await mockReadYaohuoCookieHeader()) || ''
    };
  },
  sessionViewModels
}: Partial<Parameters<typeof useAccountStatusController>[0]> & StatusTestOptions = {}) {
  if (sessionViewModels) {
    for (const source of sessionSources) {
      const view = sessionViewModels[source];
      appQueryClient.setQueryData<AccountSessionSnapshot>(accountQueryKeys.snapshot(source), {
        site: view.site,
        status: view.status,
        cookieSummary: view.cookieSummary,
        isVerifying: view.isVerifying,
        identityTrust: view.identityTrust,
        ...(view.currentUser ? { currentUser: view.currentUser } : {}),
        ...(view.lastVerifiedAt ? { lastVerifiedAt: view.lastVerifiedAt } : {}),
        ...(view.lastError ? { lastError: view.lastError } : {})
      });
    }
  }
  const commitAccountStatusChange: Parameters<typeof useAccountStatusController>[0]['onAccountStatusChanged'] = (
    source
  ) => {
    onAccountStatusChanged(source);
    resetForumSourceQueries(source, appQueryClient);
  };
  const hook = await renderNativeHook(
    ({
      renderedEnabledSources,
      renderedFetcher,
      renderedEnabledSourcesReady = enabledSourcesReady
    }: {
      renderedEnabledSources?: readonly (typeof sessionSources)[number][];
      renderedFetcher?: Parameters<typeof useAccountStatusController>[0]['fetcher'];
      renderedEnabledSourcesReady?: boolean;
    }) =>
      useAccountStatusController({
        fetcher: renderedFetcher || fetcher,
        enabledSources: renderedEnabledSources || enabledSources,
        getLinuxDoUserAgent,
        getNodeSeekUserAgent,
        notify,
        onAccountStatusChanged: commitAccountStatusChange,
        readManagedCookieHeader,
        enabledSourcesReady: renderedEnabledSourcesReady
      }),
    {
      initialProps: { renderedEnabledSources: enabledSources },
      wrapper: QueryTestWrapper
    }
  );
  const refreshStatus = (...args: Parameters<typeof hook.result.current.refreshAccountStatus>) =>
    act(async () => {
      await hook.result.current.refreshAccountStatus(...args);
    });
  return { hook, notify, onAccountStatusChanged, refreshStatus };
}

function mockExpiredNodeSeekSession() {
  mockGetCurrentUser.mockRejectedValueOnce(
    Object.assign(new Error('NodeSeek 登录已失效'), {
      source: 'nodeseek',
      kind: 'login-expired',
      loginRequired: true,
      reason: 'expired'
    })
  );
}

function createStrictRestoreHarness() {
  const latest = createRef<ReturnType<typeof useAccountStatusController>>();
  const options: Parameters<typeof useAccountStatusController>[0] = {
    enabledSources: ['nodeseek'],
    enabledSourcesReady: true,
    fetcher: jest.fn(async () => new Response('{}')),
    getLinuxDoUserAgent: () => 'safe-agent',
    getNodeSeekUserAgent: () => 'safe-agent',
    notify: jest.fn(),
    onAccountStatusChanged: jest.fn()
  };
  let effectRuns = 0;
  function Harness() {
    const status = useAccountStatusController(options);
    useLayoutEffect(() => {
      latest.current = status;
    });
    useEffect(() => {
      effectRuns += 1;
    }, []);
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
    diagnosticEvents = [];
    setDiagnosticWriter((event) => {
      diagnosticEvents.push(event);
    });
    mockReadLinuxDoCookieHeader.mockResolvedValue(undefined);
    mockReadYaohuoCookieHeader.mockResolvedValue(undefined);
    mockCheckYaohuoLogin.mockResolvedValue({
      source: 'yaohuo',
      ok: false,
      loginRequired: true,
      loginUrl: 'https://www.yaohuo.me/login.aspx',
      message: '未登录',
      reason: 'expired'
    });
    mockGetCurrentUser.mockImplementation(async ({ source }) => (source === 'nodeseek' ? (null as never) : linuxUser));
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
          anonymousFetcher: fetcher,
          fetcher,
          nodeSeekUserAgent: () => 'safe-agent',
          readSessionRuntimeSnapshot: (source) => ({
            source,
            authenticated: false,
            authSurfaceOpen: false,
            identityKey: `${source}:anonymous`,
            identityTrust: 'none',
            sessionEpoch: 0
          })
        }),
        reconcileAccountStatus: async () => ({ status: 'stale' }),
        requestNodeSeekVerification: () => undefined,
        sessionEpochs: initialForumSessionEpochs,
        sessionViewModels: projectTestAccountSessions(createSiteSessionStates()),
        showLinuxDoVerification: () => undefined,
        showYaohuoLogin: () => undefined
      },
      catalogCategories: [],
      notify: () => undefined,
      topicStateIndex: createTopicListItemStateIndex(readerData)
    };
    const options: Parameters<typeof useAccountStatusController>[0] = {
      enabledSourcesReady: false,
      fetcher,
      getLinuxDoUserAgent: () => 'safe-agent',
      getNodeSeekUserAgent: () => 'safe-agent',
      notify: baseRuntime.notify,
      onAccountStatusChanged: () => undefined
    };
    let controller!: ReturnType<typeof useAccountStatusController>;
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
      controller = useAccountStatusController(options);
      const models = controller.accountSessionViewModels;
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
    const models = controller.accountSessionViewModels;
    const snapshots = sessionSources.map((source) => appQueryClient.getQueryData(accountQueryKeys.snapshot(source)));
    const commits = consumerCommits.length;

    await view.rerender(<Harness revision={1} />);

    sessionSources.forEach((source, index) => {
      expect(appQueryClient.getQueryData(accountQueryKeys.snapshot(source))).toBe(snapshots[index]);
    });
    expect({
      sameModels: controller.accountSessionViewModels === models,
      addedConsumerCommits: consumerCommits.length - commits
    }).toEqual({ sameModels: true, addedConsumerCommits: 0 });

    await act(async () => {
      controller.applyAccountSessionEvent({
        site: 'nodeseek',
        type: 'session-updated',
        loggedIn: true,
        currentUser: nodeSeekUser
      });
    });

    await waitFor(() => expect(controller.accountSessionViewModels).not.toBe(models));
    expect(consumerCommits).toHaveLength(commits + 1);
    expect(consumerCommits.at(-1)?.nodeseek).toMatchObject({
      identityTrust: 'confirmed',
      currentUser: nodeSeekUser
    });
    expect(consumerCommits.at(-1)?.linuxdo).toBe(models.linuxdo);
    expect(consumerCommits.at(-1)?.yaohuo).toBe(models.yaohuo);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('reads account records before settings settle but publishes identity only after settings are ready', async () => {
    await AsyncStorage.setMany({
      'account-session.migration.v1': '1',
      'account-session.v1.nodeseek': JSON.stringify({ version: 1, state: 'authenticated', identity: nodeSeekUser })
    });
    const read = jest.spyOn(AsyncStorage, 'getItem');
    try {
      const { hook } = await renderStatusController({ enabledSourcesReady: false });
      await waitFor(() => expect(read).toHaveBeenCalledWith('account-session.v1.nodeseek'));
      expect(hook.result.current.hydrated).toBe(false);
      expect(
        appQueryClient.getQueryData<AccountSessionSnapshot>(accountQueryKeys.snapshot('nodeseek'))?.currentUser
      ).toBeUndefined();
      expect(mockGetCurrentUser).not.toHaveBeenCalled();
      const reads = read.mock.calls.length;
      await act(async () => hook.rerender({ renderedEnabledSourcesReady: true }));
      await waitFor(() => expect(hook.result.current.hydrated).toBe(true));
      expect(
        appQueryClient.getQueryData<AccountSessionSnapshot>(accountQueryKeys.snapshot('nodeseek'))?.currentUser?.id
      ).toBe('17');
      expect(read).toHaveBeenCalledTimes(reads);
      expect(mockGetCurrentUser).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
    }
  });

  it('restores the last confirmed identity without probing the account endpoint', async () => {
    await AsyncStorage.setMany({
      'account-session.migration.v1': '1',
      'account-session.v1.nodeseek': JSON.stringify({
        version: 1,
        state: 'authenticated',
        identity: {
          source: 'nodeseek',
          id: '17',
          username: 'bob',
          url: 'https://www.nodeseek.com/space/17'
        }
      })
    });

    const { hook } = await renderStatusController({ enabledSourcesReady: true });

    await waitFor(() => expect(hook.result.current.hydrated).toBe(true));
    expect(hook.result.current.accountSessionViewModels.nodeseek).toMatchObject({
      identityTrust: 'confirmed',
      currentUser: { id: '17', username: 'bob' }
    });
    expect(mockGetCurrentUser).not.toHaveBeenCalled();
    expect(mockCheckYaohuoLogin).not.toHaveBeenCalled();
    expect(
      diagnosticEvents.filter((event) => event.operation === 'account-restore' && event.phase === 'finish')
    ).toEqual([expect.objectContaining({ outcome: 'success', state: 'restored', itemCount: 1 })]);

    await act(async () => {
      hook.result.current.applyAccountSessionEvent({
        site: 'nodeseek',
        type: 'session-updated',
        loggedIn: true,
        currentUser: nextNodeSeekUser
      });
    });
    const current = appQueryClient.getQueryData(accountQueryKeys.snapshot('nodeseek'));
    await hook.rerender({ renderedEnabledSourcesReady: false });
    await hook.rerender({ renderedEnabledSourcesReady: true });
    expect(hook.result.current.hydrated).toBe(true);
    expect(appQueryClient.getQueryData(accountQueryKeys.snapshot('nodeseek'))).toBe(current);
    expect(
      diagnosticEvents.filter((event) => event.operation === 'account-restore' && event.phase === 'finish')
    ).toHaveLength(1);
  });

  it('does not let a delayed Cookie read probe the account opened by a newer login', async () => {
    const cookie = Promise.withResolvers<string>();
    const readNodeSeekCookieHeader = jest.fn(() => cookie.promise);
    const { hook } = await renderStatusController({
      enabledSources: ['linuxdo'],
      enabledSourcesReady: true,
      readNodeSeekCookieHeader
    });
    try {
      await waitFor(() => expect(hook.result.current.hydrated).toBe(true));
      await hook.rerender({ renderedEnabledSources: ['linuxdo', 'nodeseek'] });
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
      await hook.rerender({ renderedEnabledSources: ['linuxdo', 'nodeseek'] });
      await waitFor(() => expect(readNodeSeekCookieHeader).toHaveBeenCalledTimes(1));
      await hook.rerender({ renderedEnabledSources: ['linuxdo'] });
      await hook.rerender({ renderedEnabledSources: ['linuxdo', 'nodeseek'] });
      expect(readNodeSeekCookieHeader).toHaveBeenCalledTimes(1);
      expect(mockReadLinuxDoCookieHeader).toHaveBeenCalledTimes(1);
    } finally {
      await hook.unmount();
    }
  });

  it('keeps a recovered site eligible while another site is still migrating', async () => {
    const read = AsyncStorage.getItem.bind(AsyncStorage);
    let failing = true;
    const reader = jest
      .spyOn(AsyncStorage, 'getItem')
      .mockImplementation((key) =>
        key === 'account-session.v1.nodeseek' && failing ? Promise.reject(new Error('unavailable')) : read(key)
      );
    const pending = Promise.withResolvers<string | undefined>();
    mockReadLinuxDoCookieHeader.mockReturnValueOnce(pending.promise);
    const readNodeSeekCookieHeader = jest.fn(async () => undefined);
    const { hook } = await renderStatusController({
      enabledSources: ['linuxdo', 'nodeseek'],
      enabledSourcesReady: true,
      readNodeSeekCookieHeader
    });
    try {
      await waitFor(() => expect(mockReadLinuxDoCookieHeader).toHaveBeenCalled());
      expect(hook.result.current.hydrated).toBe(false);
      await waitFor(() => expect(hook.result.current.accountSessionViewModels.nodeseek.restoreFailed).toBe(true));
      failing = false;
      await act(async () => hook.result.current.retryStoredSite('nodeseek'));
      await act(async () => pending.resolve(undefined));
      await waitFor(() => expect(hook.result.current.hydrated).toBe(true));
      await waitFor(() => expect(readNodeSeekCookieHeader).toHaveBeenCalledTimes(1));
    } finally {
      pending.resolve(undefined);
      await hook.unmount();
      reader.mockRestore();
    }
  });

  it('probes only migration candidates and marks the one-time migration complete', async () => {
    mockGetCurrentUser.mockResolvedValue(nodeSeekUser);
    const readNodeSeekCookieHeader = jest.fn(async () => 'session=candidate');
    const first = await renderStatusController({
      enabledSources: ['nodeseek'],
      enabledSourcesReady: true,
      readNodeSeekCookieHeader
    });

    await waitFor(() => expect(first.hook.result.current.hydrated).toBe(true));
    expect(mockGetCurrentUser).toHaveBeenCalledTimes(1);
    expect(await accountSessionStore.loadPendingAccountMigrations()).not.toContain('nodeseek');
    expect(await AsyncStorage.getItem('account-session.v1.nodeseek')).toContain('"state":"authenticated"');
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
      const { hook } = await renderStatusController({
        enabledSources: ['nodeseek'],
        enabledSourcesReady: true,
        readNodeSeekCookieHeader
      });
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
      expect(
        diagnosticEvents.filter((event) => event.operation === 'account-migration' && event.phase === 'finish')
      ).toEqual([expect.objectContaining({ outcome: 'partial', reason: 'timeout' })]);

      mockGetCurrentUser.mockResolvedValue(nodeSeekUser);
      await act(async () => {
        await hook.result.current.reconcileAccountStatus('nodeseek');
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
      const { hook } = await renderStatusController({
        enabledSources: ['nodeseek'],
        enabledSourcesReady: true,
        readNodeSeekCookieHeader
      });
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
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    setDiagnosticWriter(null);
    jest.restoreAllMocks();
  });

  it('keeps confirmed results and refresh notifications unchanged while diagnosing snapshot save failure as partial', async () => {
    mockGetCurrentUser.mockResolvedValue(nodeSeekUser);
    const { hook, notify, onAccountStatusChanged, refreshStatus } = await renderStatusController({
      enabledSources: ['nodeseek'],
      readNodeSeekCookieHeader: async () => 'session=PRIVATE_ACCOUNT_COOKIE'
    });
    const save = jest.spyOn(AsyncStorage, 'setItem').mockRejectedValueOnce(new Error('PRIVATE_ACCOUNT_STORAGE'));
    const productResult = await act(async () => hook.result.current.reconcileAccountStatus('nodeseek'));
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
    expect(notify).toHaveBeenCalledWith('账号状态已刷新');
    expect(
      diagnosticEvents.filter((event) => event.operation === 'account-reconcile' && event.phase === 'finish')
    ).toEqual([
      expect.objectContaining({ outcome: 'partial', reason: 'storage_error', didPersist: false }),
      expect.objectContaining({ outcome: 'partial', reason: 'storage_error', didPersist: false })
    ]);
    expect(
      diagnosticEvents.find((event) => event.operation === 'account-refresh' && event.phase === 'finish')
    ).toMatchObject({ outcome: 'partial', reason: 'storage_error', errorCount: 1 });
    expect(JSON.stringify(diagnosticEvents)).not.toMatch(/PRIVATE_ACCOUNT|session=|bob|space\/17/);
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
    expect(
      diagnosticEvents.find((event) => event.operation === 'account-refresh' && event.phase === 'finish')
    ).toMatchObject({ outcome: 'partial', itemCount: 3, errorCount: 2 });
  });

  it('finishes hydration with diagnostic partial when the migration marker cannot be saved', async () => {
    jest.spyOn(AsyncStorage, 'setItem').mockRejectedValueOnce(new Error('PRIVATE_MIGRATION_STORAGE'));
    const { hook } = await renderStatusController({ enabledSources: ['nodeseek'], enabledSourcesReady: true });
    await waitFor(() => expect(hook.result.current.hydrated).toBe(true));
    expect(mockGetCurrentUser).not.toHaveBeenCalled();
    expect(
      diagnosticEvents.filter((event) => event.operation === 'account-migration' && event.phase === 'finish')
    ).toEqual([expect.objectContaining({ outcome: 'partial', reason: 'storage_error' })]);
    expect(
      diagnosticEvents.filter((event) => event.operation === 'account-restore' && event.phase === 'finish')
    ).toEqual([expect.objectContaining({ outcome: 'partial', reason: 'storage_error' })]);
    expect(JSON.stringify(diagnosticEvents)).not.toContain('PRIVATE_MIGRATION_STORAGE');
  });

  it.each(['account-session.v1.nodeseek', 'account-session.migration.v1'])(
    'retries an unsuccessful local read of %s before resuming ordinary startup',
    async (failingKey) => {
      const key = 'account-session.v1.nodeseek';
      const signedIn = JSON.stringify({ version: 1, state: 'authenticated', identity: nodeSeekUser });
      await AsyncStorage.setMany({ [key]: signedIn, 'account-session.migration.v1': '1' });
      const read = AsyncStorage.getItem.bind(AsyncStorage);
      let failurePending = true;
      const reader = jest.spyOn(AsyncStorage, 'getItem').mockImplementation((candidate) => {
        if (candidate !== failingKey || !failurePending) return read(candidate);
        failurePending = false;
        return Promise.reject(new Error('temporary local read failure'));
      });
      const readNodeSeekCookieHeader = jest.fn(async () => 'session=known');
      const { hook } = await renderStatusController({
        enabledSources: ['nodeseek'],
        enabledSourcesReady: true,
        readNodeSeekCookieHeader
      });
      try {
        await waitFor(() => expect(hook.result.current.hydrated).toBe(true));
        expect(reader.mock.calls.filter(([candidate]) => candidate === failingKey)).toHaveLength(2);
        expect(hook.result.current.accountSessionViewModels.nodeseek).toMatchObject({
          currentUser: nodeSeekUser,
          identityTrust: 'confirmed'
        });
        expect(readNodeSeekCookieHeader).not.toHaveBeenCalled();
        expect(mockGetCurrentUser).not.toHaveBeenCalled();
        expect(await read(key)).toBe(signedIn);
      } finally {
        await hook.unmount();
        reader.mockRestore();
      }
    }
  );

  it('emits one canceled restore terminal when unmounted before storage resolves', async () => {
    const marker = Promise.withResolvers<string | null>();
    jest.spyOn(AsyncStorage, 'getItem').mockImplementationOnce(() => marker.promise);
    const { hook } = await renderStatusController({ enabledSourcesReady: true });
    expect(hook.result.current.hydrated).toBe(false);
    await hook.unmount();
    await act(async () => {
      marker.resolve('1');
      await Promise.resolve();
    });
    expect(
      diagnosticEvents.filter((event) => event.operation === 'account-restore' && event.phase === 'finish')
    ).toEqual([expect.objectContaining({ outcome: 'canceled', reason: 'canceled' })]);
    expect(mockGetCurrentUser).not.toHaveBeenCalled();
  });

  it('ignores a restore loader rejection after its owner unmounts', async () => {
    const loading =
      Promise.withResolvers<Awaited<ReturnType<typeof accountSessionStore.loadPendingAccountMigrations>>>();
    jest.spyOn(accountSessionStore, 'loadPendingAccountMigrations').mockImplementationOnce(() => loading.promise);
    const { hook, notify } = await renderStatusController({ enabledSources: ['nodeseek'] });
    await hook.unmount();

    await act(async () => {
      loading.reject(new Error('RETIRED_UNMOUNT_RESTORE_REJECTION'));
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(
      diagnosticEvents.filter((event) => event.operation === 'account-restore' && event.phase === 'finish')
    ).toEqual([expect.objectContaining({ outcome: 'canceled', reason: 'canceled' })]);
    expect(notify).not.toHaveBeenCalled();
    expect(mockGetCurrentUser).not.toHaveBeenCalled();
    expect(
      appQueryClient.getQueryData<AccountSessionSnapshot>(accountQueryKeys.snapshot('nodeseek'))?.currentUser
    ).toBeUndefined();
  });

  it('ignores a retired restore loader rejection after the fresh StrictMode owner hydrates', async () => {
    await AsyncStorage.setItem('account-session.migration.v1', '1');
    const loading =
      Promise.withResolvers<Awaited<ReturnType<typeof accountSessionStore.loadPendingAccountMigrations>>>();
    jest.spyOn(accountSessionStore, 'loadPendingAccountMigrations').mockImplementationOnce(() => loading.promise);
    const { latest, mount, notify, root } = createStrictRestoreHarness();
    try {
      await mount();
      await waitFor(() => expect(latest.current?.hydrated).toBe(true));

      await act(async () => {
        loading.reject(new Error('RETIRED_STRICT_RESTORE_REJECTION'));
      });
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(latest.current?.hydrated).toBe(true);
      expect(
        diagnosticEvents
          .filter((event) => event.operation === 'account-restore' && event.phase === 'finish')
          .map((event) => event.outcome)
      ).toEqual(['canceled', 'success']);
      expect(notify).not.toHaveBeenCalled();
      expect(mockGetCurrentUser).not.toHaveBeenCalled();
    } finally {
      loading.resolve([]);
      await act(async () => root.unmount());
    }
  });

  it('finishes hydration after a dependency changes during migration', async () => {
    const cookie = Promise.withResolvers<string | undefined>();
    const readCookie = jest.fn(() => cookie.promise);
    const { hook } = await renderStatusController({
      enabledSources: ['nodeseek'],
      enabledSourcesReady: true,
      readNodeSeekCookieHeader: readCookie
    });
    await waitFor(() => expect(readCookie).toHaveBeenCalledTimes(1));
    await hook.rerender({
      renderedFetcher: jest.fn(async () => new Response('{}'))
    });
    await act(async () => {
      cookie.resolve(undefined);
    });
    await waitFor(async () =>
      expect(await accountSessionStore.loadPendingAccountMigrations()).not.toContain('nodeseek')
    );

    expect(hook.result.current.hydrated).toBe(true);
    expect(readCookie).toHaveBeenCalledTimes(1);
  });

  it('does not start migration probes after the restore owner retires', async () => {
    const cookie = Promise.withResolvers<string | undefined>();
    const readCookie = jest.fn(() => cookie.promise);
    const { hook } = await renderStatusController({
      enabledSources: ['nodeseek'],
      enabledSourcesReady: true,
      readNodeSeekCookieHeader: readCookie
    });
    await waitFor(() => expect(readCookie).toHaveBeenCalledTimes(1));
    await hook.unmount();
    await act(async () => {
      cookie.resolve('session=safe');
    });

    expect(mockGetCurrentUser).not.toHaveBeenCalled();
    expect(await AsyncStorage.getItem('account-session.migration.v1')).toBeNull();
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
    const { hook } = await renderStatusController({
      enabledSources: ['nodeseek'],
      enabledSourcesReady: true,
      readNodeSeekCookieHeader: async () => 'session=safe'
    });
    let manual: ReturnType<typeof hook.result.current.reconcileAccountStatus> = Promise.resolve({ status: 'stale' });
    try {
      expect(mockGetCurrentUser).toHaveBeenCalledTimes(1);
      await act(async () => {
        manual = hook.result.current.reconcileAccountStatus('nodeseek', { surfaceGeneration: 2 });
      });
      expect(mockGetCurrentUser).toHaveBeenCalledTimes(2);
      await actAndWait(() => jest.advanceTimersByTimeAsync(5_000));

      expect(manualSignal?.aborted).toBe(false);
      expect(hook.result.current.statusBusy).toBe(true);
      await act(async () => {
        migrationIdentity.resolve(nodeSeekUser);
      });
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

  it('does not publish a late identity after the probe owner retires', async () => {
    const identity = Promise.withResolvers<UserIdentity>();
    let signal: AbortSignal | undefined;
    mockGetCurrentUser.mockImplementationOnce(async (options) => {
      signal = options.signal;
      return identity.promise;
    });
    const { hook, onAccountStatusChanged } = await renderStatusController({ enabledSources: ['nodeseek'] });
    const reconcile = hook.result.current.reconcileAccountStatus;
    let probe!: ReturnType<typeof reconcile>;
    await act(async () => {
      probe = reconcile('nodeseek');
    });
    await waitFor(() => expect(mockGetCurrentUser).toHaveBeenCalledTimes(1));
    await hook.unmount();
    const snapshot = appQueryClient.getQueryData(accountQueryKeys.snapshot('nodeseek'));
    await act(async () => {
      identity.resolve(nodeSeekUser);
      await probe;
    });

    expect(signal?.aborted).toBe(true);
    await expect(probe).resolves.toEqual({ status: 'stale' });
    expect(appQueryClient.getQueryData(accountQueryKeys.snapshot('nodeseek'))).toBe(snapshot);
    expect(onAccountStatusChanged).not.toHaveBeenCalled();
    await expect(reconcile('nodeseek')).resolves.toEqual({ status: 'stale' });
    expect(mockGetCurrentUser).toHaveBeenCalledTimes(1);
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
      let probe!: ReturnType<typeof hook.result.current.reconcileAccountStatus>;
      await act(async () => {
        probe = hook.result.current.reconcileAccountStatus('nodeseek');
      });
      await started.promise;
      await act(async () => {
        hook.result.current.applyAccountSessionEvent({
          site: 'nodeseek',
          type: 'session-updated',
          loggedIn: true,
          currentUser: nextNodeSeekUser
        });
        if (outcome === 'succeeds') saving.resolve();
        else saving.reject(new Error('older save failed'));
        await probe;
      });

      const snapshot = appQueryClient.getQueryData<AccountSessionSnapshot>(accountQueryKeys.snapshot('nodeseek'));
      expect(snapshot?.currentUser).toEqual(nextNodeSeekUser);
      expect(snapshot?.lastError).toBeUndefined();
      await expect(probe).resolves.toEqual({ status: 'stale' });
    }
  );

  it('does not attach an old terminal save failure to the next identity', async () => {
    const { hook } = await renderStatusController({ enabledSources: ['nodeseek'] });
    const started = Promise.withResolvers<void>();
    const saving = Promise.withResolvers<void>();
    jest.spyOn(AsyncStorage, 'setItem').mockImplementationOnce(async () => {
      started.resolve();
      await saving.promise;
    });
    await act(async () => {
      hook.result.current.applyAccountSessionEvent({
        site: 'nodeseek',
        type: 'session-updated',
        loggedIn: true,
        currentUser: nodeSeekUser
      });
    });
    await started.promise;
    await act(async () => {
      hook.result.current.applyAccountSessionEvent({
        site: 'nodeseek',
        type: 'session-updated',
        loggedIn: true,
        currentUser: nextNodeSeekUser
      });
      saving.reject(new Error('older terminal save failed'));
    });
    await waitFor(async () => expect(await AsyncStorage.getItem('account-session.v1.nodeseek')).toContain('"id":"18"'));

    const snapshot = appQueryClient.getQueryData<AccountSessionSnapshot>(accountQueryKeys.snapshot('nodeseek'));
    expect(snapshot?.currentUser).toEqual(nextNodeSeekUser);
    expect(snapshot?.lastError).toBeUndefined();
  });

  it('restores once for the live StrictMode owner after the first storage read retires', async () => {
    await AsyncStorage.setItem('account-session.migration.v1', '1');
    const firstRead = Promise.withResolvers<string | null>();
    jest.spyOn(AsyncStorage, 'getItem').mockImplementationOnce(() => firstRead.promise);
    const { latest, mount, root } = createStrictRestoreHarness();
    try {
      await mount();
      expect(latest.current?.hydrated).toBe(false);
      await act(async () => {
        firstRead.resolve('1');
      });
      await waitFor(() => expect(latest.current?.hydrated).toBe(true));

      expect(mockGetCurrentUser).not.toHaveBeenCalled();
      const restoreTerminals = diagnosticEvents.filter(
        (event) => event.operation === 'account-restore' && event.phase === 'finish'
      );
      expect(restoreTerminals.map((event) => event.outcome)).toEqual(['canceled', 'success']);
    } finally {
      firstRead.resolve('1');
      await act(async () => root.unmount());
    }
  });

  it('keeps the fresh StrictMode probe busy when its retired predecessor settles', async () => {
    const identity = Promise.withResolvers<UserIdentity>();
    mockGetCurrentUser.mockImplementationOnce(async () => identity.promise);
    const latest = createRef<ReturnType<typeof useAccountStatusController>>();
    const requests: ReturnType<ReturnType<typeof useAccountStatusController>['reconcileAccountStatus']>[] = [];
    const options: Parameters<typeof useAccountStatusController>[0] = {
      enabledSources: ['nodeseek'],
      enabledSourcesReady: false,
      fetcher: jest.fn(async () => new Response('{}')),
      getLinuxDoUserAgent: () => 'safe-agent',
      getNodeSeekUserAgent: () => 'safe-agent',
      readManagedCookieHeader: async () => ({ status: 'ok', header: 'session=safe' }),
      notify: jest.fn(),
      onAccountStatusChanged: jest.fn()
    };
    let effectRuns = 0;
    function Harness() {
      const status = useAccountStatusController(options);
      useLayoutEffect(() => {
        latest.current = status;
      });
      useEffect(() => {
        effectRuns += 1;
        requests.push(status.reconcileAccountStatus('nodeseek'));
      }, [status.reconcileAccountStatus]);
      return null;
    }
    const root = createRoot({ isStrictMode: true });
    try {
      await act(async () =>
        root.render(
          <QueryTestWrapper>
            <Harness />
          </QueryTestWrapper>
        )
      );
      expect(effectRuns).toBe(2);
      await expect(requests[0]).resolves.toEqual({ status: 'stale' });
      expect(latest.current?.statusBusy).toBe(true);
      expect(mockGetCurrentUser).toHaveBeenCalledTimes(1);
      await act(async () => {
        identity.resolve(nextNodeSeekUser);
        await Promise.all(requests);
      });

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

    await refreshStatus({ silent: true });

    expect(mockGetCurrentUser).toHaveBeenCalledWith(expect.objectContaining({ source: 'nodeseek' }));
    expect(mockGetCurrentUser).not.toHaveBeenCalledWith(expect.objectContaining({ source: 'linuxdo' }));
    expect(mockCheckYaohuoLogin).not.toHaveBeenCalled();
    await expect(hook.result.current.reconcileAccountStatus('linuxdo')).resolves.toEqual({ status: 'stale' });
    expect(
      diagnosticEvents.filter(
        (event) => event.operation === 'account-reconcile' && event.source === 'linuxdo' && event.phase === 'finish'
      )
    ).toEqual([expect.objectContaining({ outcome: 'stale', reason: 'source_disabled' })]);
  });

  it('starts all-disabled without probes or an identity barrier', async () => {
    const { refreshStatus } = await renderStatusController({ enabledSources: [] });

    await refreshStatus({ silent: true });

    expect(mockGetCurrentUser).not.toHaveBeenCalled();
    expect(mockCheckYaohuoLogin).not.toHaveBeenCalled();
  });

  it('leaves initial hydration probes to the foreground-ready batch', async () => {
    const { hook, refreshStatus } = await renderStatusController({
      enabledSources: []
    });

    await hook.rerender({
      renderedEnabledSources: ['nodeseek']
    });

    expect(mockGetCurrentUser).not.toHaveBeenCalled();

    await refreshStatus({ silent: true });

    expect(mockGetCurrentUser).toHaveBeenCalledTimes(1);
    expect(mockGetCurrentUser).toHaveBeenCalledWith(expect.objectContaining({ source: 'nodeseek' }));
  });

  it('ignores an enabled-source reorder with unchanged membership', async () => {
    const { hook, refreshStatus } = await renderStatusController({ enabledSources: ['linuxdo', 'nodeseek'] });
    await refreshStatus({ silent: true });
    jest.clearAllMocks();

    await hook.rerender({
      renderedEnabledSources: ['nodeseek', 'linuxdo']
    });

    expect(mockGetCurrentUser).not.toHaveBeenCalled();
    expect(mockCheckYaohuoLogin).not.toHaveBeenCalled();
  });

  it('aborts a disabled probe without reconciling automatically after re-enable', async () => {
    const firstCookie = Promise.withResolvers<string | undefined>();
    const readNodeSeekCookieHeader = jest
      .fn<() => Promise<string | undefined>>()
      .mockImplementationOnce(async () => firstCookie.promise);
    const { hook, onAccountStatusChanged } = await renderStatusController({
      enabledSources: ['nodeseek'],
      readNodeSeekCookieHeader
    });
    let probe!: ReturnType<typeof hook.result.current.reconcileAccountStatus>;

    await act(async () => {
      probe = hook.result.current.reconcileAccountStatus('nodeseek');
      await Promise.resolve();
    });
    await waitFor(() => expect(readNodeSeekCookieHeader).toHaveBeenCalledTimes(1));

    await act(async () => {
      const disabling = hook.rerender({ renderedEnabledSources: [] });
      firstCookie.resolve(undefined);
      await Promise.all([disabling, probe]);
    });
    expect(onAccountStatusChanged).not.toHaveBeenCalled();

    await hook.rerender({ renderedEnabledSources: ['nodeseek'] });
    expect(readNodeSeekCookieHeader).toHaveBeenCalledTimes(1);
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

    await actAndWait(() => hook.result.current.reconcileAccountStatus('nodeseek'));
    await waitFor(() =>
      expect(hook.result.current.accountSessionViewModels.nodeseek).toMatchObject({
        currentUser: nodeSeekUser,
        identityTrust: 'confirmed'
      })
    );

    await hook.rerender({ renderedEnabledSources: [] });
    await waitFor(() =>
      expect(hook.result.current.accountSessionViewModels.nodeseek).toMatchObject({
        currentUser: nodeSeekUser,
        identityTrust: 'confirmed'
      })
    );

    await hook.rerender({ renderedEnabledSources: ['nodeseek'] });
    expect(readNodeSeekCookieHeader).toHaveBeenCalledTimes(1);
    expect(hook.result.current.accountSessionViewModels.nodeseek.identityTrust).toBe('confirmed');
  });

  it('re-enable does not reconcile or cancel active reads', async () => {
    const directResult = Promise.withResolvers<string>();
    const aggregateResult = Promise.withResolvers<string>();
    const directAbort = jest.fn();
    const aggregateAbort = jest.fn();
    const { hook } = await renderStatusController({
      enabledSources: [],
      readNodeSeekCookieHeader: jest.fn(async () => undefined)
    });
    const directRequest = appQueryClient
      .query({
        queryKey: ['forum', 'nodeseek', 'feed', { reenabled: true }],
        queryFn: async ({ signal }) => {
          signal.addEventListener('abort', directAbort, { once: true });
          return directResult.promise;
        }
      })
      .catch(() => undefined);
    const aggregateRequest = appQueryClient
      .query({
        queryKey: ['forum', 'all', 'feed', { reenabled: true }],
        queryFn: async ({ signal }) => {
          signal.addEventListener('abort', aggregateAbort, { once: true });
          return aggregateResult.promise;
        }
      })
      .catch(() => undefined);
    await Promise.resolve();

    await hook.rerender({
      renderedEnabledSources: ['nodeseek']
    });

    expect(directAbort).not.toHaveBeenCalled();
    expect(aggregateAbort).not.toHaveBeenCalled();

    directResult.resolve('stale source result');
    aggregateResult.resolve('current aggregate result');
    await actAndWait(() => Promise.all([directRequest, aggregateRequest]));
  });

  it('does not cancel a safe aggregate read when the startup identity probes begin', async () => {
    const aggregateResult = Promise.withResolvers<string>();
    const aggregateAbort = jest.fn();
    const aggregateRequest = appQueryClient
      .query({
        queryKey: ['forum', 'all', 'feed', { bootstrap: true }],
        queryFn: async ({ signal }) => {
          signal.addEventListener('abort', aggregateAbort, { once: true });
          return aggregateResult.promise;
        }
      })
      .catch(() => undefined);
    const cookieResult = Promise.withResolvers<string | undefined>();
    const { hook } = await renderStatusController({
      readNodeSeekCookieHeader: jest.fn(async () => cookieResult.promise)
    });
    expect(
      Object.values(hook.result.current.accountSessionViewModels).every(
        (session) => session.identityTrust === 'unknown'
      )
    ).toBe(true);
    let reconciliation!: ReturnType<typeof hook.result.current.refreshAccountStatus>;

    await act(async () => {
      reconciliation = hook.result.current.refreshAccountStatus({ silent: true });
      await Promise.resolve();
    });

    aggregateResult.resolve('safe aggregate');
    cookieResult.resolve(undefined);
    await actAndWait(() => Promise.all([aggregateRequest, reconciliation]));

    expect(aggregateAbort).not.toHaveBeenCalled();
  });

  it('keeps explicit account reconciliation active past the Feed aggregate budget', async () => {
    jest.useFakeTimers();
    const nodeSeekCookie = Promise.withResolvers<string | undefined>();
    mockGetCurrentUser.mockResolvedValue(nodeSeekUser);
    const { hook } = await renderStatusController({
      readNodeSeekCookieHeader: jest.fn(async () => nodeSeekCookie.promise)
    });
    let reconciliation!: ReturnType<typeof hook.result.current.reconcileAccountStatus>;
    let settled = false;

    try {
      await act(async () => {
        reconciliation = hook.result.current.reconcileAccountStatus('nodeseek');
        void reconciliation.then(() => {
          settled = true;
        });
        await Promise.resolve();
      });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(5_000);
        await Promise.resolve();
      });
      expect(settled).toBe(false);
      expect(appQueryClient.getQueryData<AccountSessionSnapshot>(accountQueryKeys.snapshot('nodeseek'))).toMatchObject({
        identityTrust: 'unknown',
        isVerifying: true,
        lastError: undefined
      });

      nodeSeekCookie.resolve('session=safe');
      let result!: Awaited<typeof reconciliation>;
      await act(async () => {
        result = await reconciliation;
        await Promise.resolve();
        await jest.advanceTimersByTimeAsync(1);
      });

      expect(result.status).toBe('same');
      expect(hook.result.current.accountSessionViewModels.nodeseek).toMatchObject({
        identityTrust: 'confirmed',
        isVerifying: false,
        currentUser: nodeSeekUser
      });
      expect(hook.result.current.accountSessionViewModels.nodeseek.lastError).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });

  it('lets three-site refresh publish fast sites while one protocol runs past five seconds', async () => {
    jest.useFakeTimers();
    const nodeSeekCookie = Promise.withResolvers<string | undefined>();
    mockReadLinuxDoCookieHeader.mockResolvedValue('_t=safe');
    mockReadYaohuoCookieHeader.mockResolvedValue('sidyaohuo=safe');
    mockGetCurrentUser.mockImplementation(async ({ source }) => (source === 'nodeseek' ? nodeSeekUser : linuxUser));
    mockCheckYaohuoLogin.mockResolvedValue({
      source: 'yaohuo',
      ok: true,
      loginRequired: false,
      loginUrl: '',
      message: undefined,
      reason: undefined,
      currentUser: yaohuoUser
    });
    const { hook, notify } = await renderStatusController({
      readNodeSeekCookieHeader: jest.fn(async () => nodeSeekCookie.promise)
    });
    let refresh!: ReturnType<typeof hook.result.current.refreshAccountStatus>;
    let settled = false;

    try {
      await act(async () => {
        refresh = hook.result.current.refreshAccountStatus();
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
    const { hook } = await renderStatusController({
      readNodeSeekCookieHeader: jest.fn(async () => 'session=safe')
    });
    await actAndWait(() => hook.result.current.reconcileAccountStatus('nodeseek'));
    await waitFor(() => expect(hook.result.current.accountSessionViewModels.nodeseek.identityTrust).toBe('confirmed'));

    const privateResult = Promise.withResolvers<string>();
    const privateAbort = jest.fn();
    const privateRequest = appQueryClient
      .query({
        queryKey: ['forum', 'nodeseek', 'feed', { settled: true }],
        queryFn: async ({ signal }) => {
          signal.addEventListener('abort', privateAbort, { once: true });
          return privateResult.promise;
        }
      })
      .catch(() => undefined);

    await act(async () => {
      hook.result.current.beginAccountIdentityCheck('nodeseek');
      await Promise.resolve();
    });
    expect(privateAbort).not.toHaveBeenCalled();
    privateResult.resolve('current private read');
    await privateRequest;
  });

  it('keeps successful sites when one identity query fails', async () => {
    mockReadLinuxDoCookieHeader.mockResolvedValue('_t=safe');
    mockGetCurrentUser.mockImplementation(async ({ source }) => {
      if (source === 'nodeseek') throw new Error('NodeSeek offline');
      return linuxUser;
    });
    const readNodeSeekCookieHeader = jest.fn(async () => 'session=safe');
    const { hook, notify, refreshStatus } = await renderStatusController({ readNodeSeekCookieHeader });

    await refreshStatus();
    await waitFor(() => {
      expect(hook.result.current.accountSessionViewModels.linuxdo).toMatchObject({
        status: 'logged-in',
        currentUser: linuxUser
      });
      expect(hook.result.current.accountSessionViewModels.nodeseek).toMatchObject({
        identityTrust: 'unknown',
        status: 'anonymous',
        lastError: 'NodeSeek offline'
      });
      expect(hook.result.current.accountSessionViewModels.yaohuo.status).toBe('anonymous');
    });
    expect(notify).toHaveBeenCalledWith('账号状态部分刷新失败：NodeSeek');
  });

  it('keeps a cold-start Cookie candidate non-authenticated when identity is unknown', async () => {
    mockReadLinuxDoCookieHeader.mockResolvedValue('cf_clearance=verification; _t=stale-session');
    mockGetCurrentUser.mockImplementation(async ({ source }) => {
      if (source === 'linuxdo') throw new Error('linux.do 状态暂时无法确认');
      return null as never;
    });
    const states = createSiteSessionStates({
      linuxdo: {
        site: 'linuxdo',
        status: 'verified',
        cookieSummary: ['cf_clearance', '_t'],
        isVerifying: false
      }
    });
    const sessionViewModels = projectTestAccountSessions(states);
    const { hook, refreshStatus } = await renderStatusController({
      sessionViewModels: {
        ...sessionViewModels,
        linuxdo: {
          ...sessionViewModels.linuxdo,
          identityTrust: 'unknown',
          summaryLabel: '账号状态尚未核对'
        }
      }
    });

    await refreshStatus();

    await waitFor(() =>
      expect(hook.result.current.accountSessionViewModels.linuxdo).toMatchObject({
        identityTrust: 'unknown',
        status: 'verified',
        isLoggedIn: false,
        summaryLabel: '本次核对失败，可重试',
        lastError: 'linux.do 状态暂时无法确认'
      })
    );
  });

  it('exposes a typed Account challenge without settling the identity barrier', async () => {
    mockGetCurrentUser.mockImplementation(async ({ source }) => {
      if (source === 'linuxdo') {
        throw Object.assign(new Error('linux.do 需要完成 Cloudflare 验证'), {
          source: 'linuxdo',
          kind: 'verification-required',
          reason: 'cloudflare',
          verificationRequired: true
        });
      }
      return null as never;
    });
    const { hook } = await renderStatusController();
    let result: Awaited<ReturnType<typeof hook.result.current.reconcileAccountStatus>> | undefined;

    await act(async () => {
      result = await hook.result.current.reconcileAccountStatus('linuxdo');
    });

    expect(result).toMatchObject({
      status: 'unknown',
      errorInfo: {
        kind: 'verification-required',
        verificationRequired: true
      }
    });
  });

  it('commits the linux.do current user to the stable snapshot in one response', async () => {
    mockReadLinuxDoCookieHeader.mockResolvedValue('cf_clearance=verification; _t=active-session');
    mockGetCurrentUser.mockImplementation(async ({ source, fetcher }) => {
      await fetcher?.('https://linux.do/session/current.json');
      return source === 'linuxdo' ? linuxUser : (null as never);
    });
    const { hook, refreshStatus } = await renderStatusController({ enabledSources: ['linuxdo'] });

    await refreshStatus();

    await waitFor(() =>
      expect(hook.result.current.accountSessionViewModels.linuxdo).toMatchObject({
        status: 'logged-in',
        currentUser: linuxUser,
        identityTrust: 'confirmed',
        canWrite: true
      })
    );
    expect(appQueryClient.getQueryData(accountQueryKeys.snapshot('linuxdo'))).toMatchObject({
      currentUser: linuxUser,
      identityTrust: 'confirmed'
    });
    expect(mockGetCurrentUser).toHaveBeenCalledTimes(1);
    expect(mockGetCurrentUser).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'linuxdo',
        discourseAuth: { userAgent: 'safe-agent' }
      })
    );
    const request = diagnosticEvents.find(
      (event) => event.operation === 'account-reconcile' && event.phase === 'transport' && event.state === 'finish'
    );
    expect(request).toMatchObject({ status: 200, requestId: expect.any(String), parentRequestId: expect.any(String) });
    expect(
      diagnosticEvents.some((event) => event.requestId === request?.parentRequestId && event.operation === 'refresh')
    ).toBe(true);
  });

  it('commits the changed snapshot before advancing the source scope', async () => {
    mockGetCurrentUser.mockImplementation(async ({ source }) => (source === 'nodeseek' ? nodeSeekUser : linuxUser));
    const committedSnapshots: AccountSessionSnapshot[] = [];
    const onAccountStatusChanged = jest.fn<Parameters<typeof useAccountStatusController>[0]['onAccountStatusChanged']>(
      () => {
        const snapshot = appQueryClient.getQueryData<AccountSessionSnapshot>(accountQueryKeys.snapshot('nodeseek'));
        if (snapshot) committedSnapshots.push(snapshot);
      }
    );
    const { hook, refreshStatus } = await renderStatusController({
      readNodeSeekCookieHeader: jest.fn(async () => 'session=safe'),
      onAccountStatusChanged
    });

    await refreshStatus();
    await waitFor(() =>
      expect(hook.result.current.accountSessionViewModels.nodeseek.currentUser).toEqual(nodeSeekUser)
    );

    mockGetCurrentUser.mockImplementation(async ({ source }) => (source === 'nodeseek' ? nextNodeSeekUser : linuxUser));
    await actAndWait(() => hook.result.current.reconcileAccountStatus('nodeseek'));

    expect(onAccountStatusChanged).toHaveBeenCalledWith('nodeseek');
    expect(committedSnapshots.at(-1)).toMatchObject({ currentUser: nextNodeSeekUser, identityTrust: 'confirmed' });
    await waitFor(() =>
      expect(hook.result.current.accountSessionViewModels.nodeseek.currentUser).toEqual(nextNodeSeekUser)
    );
  });

  it('commits the canonical snapshot before reconciliation resolves', async () => {
    mockGetCurrentUser.mockResolvedValue(nodeSeekUser);
    const sourceFeedKey = forumQueryKeys.feed({
      feedFilter: 'postTime',
      scope: initialForumSessionEpochs,
      source: 'nodeseek'
    });
    const sourceCategoriesKey = forumQueryKeys.categories('nodeseek', initialForumSessionEpochs);
    const aggregateFeedKey = forumQueryKeys.feed({
      scope: initialForumSessionEpochs,
      source: 'all'
    });
    appQueryClient.setQueryData(sourceFeedKey, { private: true });
    appQueryClient.setQueryData(sourceCategoriesKey, { private: true });
    appQueryClient.setQueryData(aggregateFeedKey, { safe: true });
    const { hook, onAccountStatusChanged } = await renderStatusController({
      readNodeSeekCookieHeader: jest.fn(async () => 'session=safe')
    });

    const settled = await act(async () =>
      hook.result.current.reconcileAccountStatus('nodeseek').then((result) => ({
        result,
        snapshotAtResolution: appQueryClient.getQueryData<AccountSessionSnapshot>(accountQueryKeys.snapshot('nodeseek'))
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

  it('rejects confirmed trust without a logged-in current user', async () => {
    appQueryClient.setQueryData<AccountSessionSnapshot>(accountQueryKeys.snapshot('nodeseek'), {
      site: 'nodeseek',
      status: 'anonymous',
      cookieSummary: [],
      isVerifying: false,
      identityTrust: 'confirmed'
    });
    const { hook } = await renderStatusController();

    expect(hook.result.current.accountSessionViewModels.nodeseek).toMatchObject({
      status: 'anonymous',
      identityTrust: 'unknown',
      canWrite: false
    });
    expect(hook.result.current.accountSessionViewModels.nodeseek.currentUser).toBeUndefined();
  });

  it('rejects none trust paired with a logged-in current user', async () => {
    appQueryClient.setQueryData<AccountSessionSnapshot>(accountQueryKeys.snapshot('nodeseek'), {
      site: 'nodeseek',
      status: 'logged-in',
      cookieSummary: ['session'],
      isVerifying: false,
      currentUser: nodeSeekUser,
      identityTrust: 'none'
    });
    const { hook } = await renderStatusController();

    expect(hook.result.current.accountSessionViewModels.nodeseek).toMatchObject({
      status: 'logged-in',
      currentUser: nodeSeekUser,
      identityTrust: 'unknown',
      canWrite: false
    });
  });

  it('makes an authoritative terminal identity win over a late probe', async () => {
    const identity = Promise.withResolvers<UserIdentity>();
    mockGetCurrentUser.mockImplementationOnce(async () => identity.promise);
    const { hook } = await renderStatusController({
      readNodeSeekCookieHeader: jest.fn(async () => 'session=safe')
    });
    let probe!: ReturnType<typeof hook.result.current.reconcileAccountStatus>;

    await act(async () => {
      probe = hook.result.current.reconcileAccountStatus('nodeseek');
      await Promise.resolve();
    });
    await waitFor(() => expect(mockGetCurrentUser).toHaveBeenCalledTimes(1));
    await act(async () => {
      expect(hook.result.current.applyAccountSessionEvent({ site: 'nodeseek', type: 'cleared' })).toBe(true);
      identity.resolve(nodeSeekUser);
      await probe;
    });

    await waitFor(() =>
      expect(hook.result.current.accountSessionViewModels.nodeseek).toMatchObject({
        status: 'anonymous',
        identityTrust: 'none'
      })
    );
  });

  it('ignores authoritative terminal commits after a source is disabled', async () => {
    const { hook } = await renderStatusController({ enabledSources: [] });

    expect(hook.result.current.applyAccountSessionEvent({ site: 'nodeseek', type: 'cleared' })).toBe(false);
    expect(hook.result.current.accountSessionViewModels.nodeseek.identityTrust).toBe('unknown');
  });

  it('clears the prior probe error when authoritative identity settles', async () => {
    mockGetCurrentUser.mockRejectedValueOnce(new Error('offline before clear'));
    const { hook } = await renderStatusController({
      readNodeSeekCookieHeader: jest.fn(async () => 'session=safe')
    });

    await actAndWait(() => hook.result.current.reconcileAccountStatus('nodeseek'));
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
    const { hook } = await renderStatusController({
      readNodeSeekCookieHeader: jest.fn(async () => 'session=safe')
    });
    await actAndWait(() => hook.result.current.reconcileAccountStatus('nodeseek'));
    await waitFor(() => expect(hook.result.current.accountSessionViewModels.nodeseek.identityTrust).toBe('confirmed'));

    await act(async () => {
      hook.result.current.beginAccountIdentityCheck('nodeseek', 7);
    });
    await waitFor(() =>
      expect(hook.result.current.accountSessionViewModels.nodeseek).toMatchObject({
        identityTrust: 'confirmed',
        isVerifying: true
      })
    );

    const closingIdentity = Promise.withResolvers<UserIdentity>();
    mockGetCurrentUser.mockImplementationOnce(async () => closingIdentity.promise);
    let closingProbe!: ReturnType<typeof hook.result.current.reconcileAccountStatus>;
    await act(async () => {
      closingProbe = hook.result.current.reconcileAccountStatus('nodeseek', { surfaceGeneration: 7 });
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(hook.result.current.accountSessionViewModels.nodeseek).toMatchObject({
        identityTrust: 'confirmed',
        isVerifying: true
      })
    );

    await act(async () => {
      closingIdentity.reject(new Error('offline after surface close'));
      await closingProbe;
    });
    await waitFor(() =>
      expect(hook.result.current.accountSessionViewModels.nodeseek).toMatchObject({
        currentUser: nodeSeekUser,
        identityTrust: 'confirmed',
        isVerifying: false
      })
    );
  });

  it('releases stale verification workflow state after canonical identity settles', async () => {
    appQueryClient.setQueryData<AccountSessionSnapshot>(accountQueryKeys.snapshot('nodeseek'), {
      site: 'nodeseek',
      status: 'logged-in',
      cookieSummary: [],
      isVerifying: false,
      currentUser: nodeSeekUser,
      identityTrust: 'unknown',
      lastError: '旧验证流程'
    });

    mockGetCurrentUser.mockResolvedValueOnce(nodeSeekUser);
    const { hook } = await renderStatusController({
      readNodeSeekCookieHeader: jest.fn(async () => 'session=safe')
    });
    expect(hook.result.current.accountSessionViewModels.nodeseek.identityTrust).toBe('unknown');

    await actAndWait(() => hook.result.current.reconcileAccountStatus('nodeseek'));

    await waitFor(() =>
      expect(hook.result.current.accountSessionViewModels.nodeseek).toMatchObject({
        status: 'logged-in',
        identityTrust: 'confirmed',
        currentUser: nodeSeekUser
      })
    );
  });

  it('keeps the last confirmed identity trusted while a manual check is running or fails', async () => {
    mockGetCurrentUser.mockResolvedValueOnce(nodeSeekUser);
    const onAccountStatusChanged = jest.fn();
    const { hook, refreshStatus } = await renderStatusController({
      readNodeSeekCookieHeader: jest.fn(async () => 'session=safe'),
      onAccountStatusChanged
    });
    await refreshStatus();
    await waitFor(() => expect(hook.result.current.accountSessionViewModels.nodeseek.identityTrust).toBe('confirmed'));
    onAccountStatusChanged.mockClear();

    const failedIdentity = Promise.withResolvers<UserIdentity>();
    mockGetCurrentUser.mockImplementationOnce(async () => failedIdentity.promise);
    let failedProbe!: ReturnType<typeof hook.result.current.reconcileAccountStatus>;
    await act(async () => {
      failedProbe = hook.result.current.reconcileAccountStatus('nodeseek');
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(hook.result.current.accountSessionViewModels.nodeseek).toMatchObject({
        currentUser: nodeSeekUser,
        identityTrust: 'confirmed',
        canWrite: true,
        isVerifying: true
      })
    );

    await act(async () => {
      failedIdentity.reject(new Error('offline'));
      await failedProbe;
    });

    await waitFor(() =>
      expect(hook.result.current.accountSessionViewModels.nodeseek).toMatchObject({
        currentUser: nodeSeekUser,
        identityTrust: 'confirmed',
        canWrite: true,
        lastError: 'offline'
      })
    );
    expect(onAccountStatusChanged).not.toHaveBeenCalled();

    const retryIdentity = Promise.withResolvers<UserIdentity>();
    mockGetCurrentUser.mockImplementationOnce(async () => retryIdentity.promise);
    let retry!: ReturnType<typeof hook.result.current.reconcileAccountStatus>;
    await act(async () => {
      retry = hook.result.current.reconcileAccountStatus('nodeseek');
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(hook.result.current.accountSessionViewModels.nodeseek).toMatchObject({
        currentUser: nodeSeekUser,
        identityTrust: 'confirmed',
        canWrite: true,
        isVerifying: true
      })
    );

    await act(async () => {
      retryIdentity.resolve(nodeSeekUser);
      await retry;
    });

    await waitFor(() =>
      expect(hook.result.current.accountSessionViewModels.nodeseek).toMatchObject({
        currentUser: nodeSeekUser,
        identityTrust: 'confirmed',
        canWrite: true
      })
    );
  });

  it('reports an explicitly confirmed anonymous session without changing scope', async () => {
    mockGetCurrentUser.mockRejectedValue(
      Object.assign(new Error('未登录'), {
        loginRequired: true,
        reason: 'expired',
        source: 'nodeseek'
      })
    );
    const { hook, onAccountStatusChanged } = await renderStatusController({
      readManagedCookieHeader: jest.fn(async () => ({ status: 'ok' as const, header: '' }))
    });
    let result: Awaited<ReturnType<typeof hook.result.current.reconcileAccountStatus>> | undefined;

    await act(async () => {
      result = await hook.result.current.reconcileAccountStatus('nodeseek');
    });

    expect(result).toMatchObject({ status: 'anonymous' });
    expect(onAccountStatusChanged).not.toHaveBeenCalled();
  });

  it('does not publish an anonymous result detected inside an open login surface', async () => {
    mockGetCurrentUser.mockRejectedValue(
      Object.assign(new Error('未登录'), { loginRequired: true, reason: 'expired', source: 'nodeseek' })
    );
    const sessions = projectTestAccountSessions(
      createSiteSessionStates({
        nodeseek: {
          site: 'nodeseek',
          status: 'logged-in',
          cookieSummary: ['session'],
          isVerifying: false,
          currentUser: nodeSeekUser
        }
      })
    );
    const { hook, onAccountStatusChanged } = await renderStatusController({
      readManagedCookieHeader: jest.fn(async () => ({ status: 'ok' as const, header: '' })),
      sessionViewModels: sessions
    });

    await expect(
      hook.result.current.reconcileAccountStatus('nodeseek', { publishAnonymous: false })
    ).resolves.toMatchObject({ status: 'anonymous' });

    expect(hook.result.current.accountSessionViewModels.nodeseek).toMatchObject({
      currentUser: nodeSeekUser,
      identityTrust: 'confirmed'
    });
    expect(onAccountStatusChanged).not.toHaveBeenCalled();
    expect(await AsyncStorage.getItem('account-session.v1.nodeseek')).toBeNull();
  });

  it('lets the linux.do current-session response decide identity when a candidate cookie has no _t', async () => {
    const readManagedCookieHeader = jest.fn<ReadManagedCookieHeader>(async () => ({
      status: 'ok' as const,
      header: '_forum_session=current-session'
    }));
    mockGetCurrentUser.mockImplementation(async ({ source }) => (source === 'linuxdo' ? linuxUser : (null as never)));
    const { hook, refreshStatus } = await renderStatusController({ readManagedCookieHeader });

    await refreshStatus();

    await waitFor(() =>
      expect(hook.result.current.accountSessionViewModels.linuxdo).toMatchObject({
        status: 'logged-in',
        currentUser: linuxUser
      })
    );
    expect(readManagedCookieHeader).toHaveBeenCalledWith('https://linux.do/session/current.json');
    expect(mockGetCurrentUser).toHaveBeenCalledWith(
      expect.not.objectContaining({
        cookieHeader: expect.anything()
      })
    );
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

  it('projects a confirmed Yaohuo logout as anonymous without invoking a clear command', async () => {
    mockReadYaohuoCookieHeader.mockResolvedValueOnce('sid=safe');
    mockCheckYaohuoLogin.mockResolvedValueOnce({
      source: 'yaohuo',
      ok: false,
      loginRequired: true,
      loginUrl: 'https://www.yaohuo.me/login.aspx',
      message: 'expired',
      reason: 'expired'
    });
    const { hook, notify, refreshStatus } = await renderStatusController();

    await refreshStatus();
    await waitFor(() =>
      expect(hook.result.current.accountSessionViewModels.yaohuo).toMatchObject({
        status: 'anonymous',
        isLoggedIn: false
      })
    );
    expect(notify).toHaveBeenCalledWith('账号状态已刷新');
  });

  it('never forwards an exact CookieManager header into the Account verifier', async () => {
    mockGetCurrentUser.mockImplementation(async ({ source }) => (source === 'nodeseek' ? nodeSeekUser : linuxUser));
    const readNodeSeekCookieHeader = jest.fn(async () => 'session=safe');
    const { hook, notify, refreshStatus } = await renderStatusController({
      readNodeSeekCookieHeader
    });

    await refreshStatus();
    await waitFor(() =>
      expect(hook.result.current.accountSessionViewModels.nodeseek).toMatchObject({
        status: 'logged-in',
        currentUser: nodeSeekUser
      })
    );
    expect(mockGetCurrentUser).toHaveBeenCalledWith(
      expect.not.objectContaining({
        nodeSeekCookie: expect.anything()
      })
    );
    expect(notify).toHaveBeenCalledWith('账号状态已刷新');
  });

  it('lets the NodeSeek current-session response decide identity when the candidate has no known login cookie name', async () => {
    mockGetCurrentUser.mockResolvedValue(nodeSeekUser);
    const readNodeSeekCookieHeader = jest.fn(async () => 'cf_clearance=current-verification');
    const { hook, refreshStatus } = await renderStatusController({ readNodeSeekCookieHeader });

    await refreshStatus();

    await waitFor(() =>
      expect(hook.result.current.accountSessionViewModels.nodeseek).toMatchObject({
        status: 'logged-in',
        currentUser: nodeSeekUser
      })
    );
    expect(mockGetCurrentUser).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'nodeseek'
      })
    );
    expect(mockGetCurrentUser).not.toHaveBeenCalledWith(
      expect.objectContaining({
        nodeSeekCookie: expect.any(String)
      })
    );
  });

  it('projects a confirmed NodeSeek logout without deleting login cookies', async () => {
    mockExpiredNodeSeekSession();
    const readNodeSeekCookieHeader = jest.fn(async () => 'session=expired');
    const { hook, refreshStatus } = await renderStatusController({
      readNodeSeekCookieHeader
    });

    await refreshStatus();

    await waitFor(() =>
      expect(hook.result.current.accountSessionViewModels.nodeseek).toMatchObject({
        status: 'anonymous',
        isLoggedIn: false
      })
    );
  });

  it('cannot invoke a failing NodeSeek logout command during status refresh', async () => {
    mockExpiredNodeSeekSession();
    const { hook, notify, refreshStatus } = await renderStatusController({
      readNodeSeekCookieHeader: jest.fn(async () => 'session=expired')
    });

    await refreshStatus();

    await waitFor(() =>
      expect(hook.result.current.accountSessionViewModels.nodeseek).toMatchObject({
        status: 'anonymous',
        isLoggedIn: false
      })
    );
    expect(notify).toHaveBeenLastCalledWith('账号状态已刷新');
  });

  it('keeps confirmed logout detection separate from Cookie deletion', async () => {
    mockExpiredNodeSeekSession();
    const states = createSiteSessionStates({
      nodeseek: {
        site: 'nodeseek',
        status: 'logged-in',
        cookieSummary: ['session'],
        isVerifying: false,
        currentUser: nodeSeekUser
      }
    });
    const { hook, notify, refreshStatus } = await renderStatusController({
      readNodeSeekCookieHeader: jest.fn(async () => 'session=expired'),
      sessionViewModels: projectTestAccountSessions(states)
    });

    await refreshStatus();

    await waitFor(() =>
      expect(hook.result.current.accountSessionViewModels.nodeseek).toMatchObject({
        status: 'anonymous',
        isLoggedIn: false
      })
    );
    expect(notify).toHaveBeenLastCalledWith('账号状态已刷新');
  });

  it('projects a linux.do anonymous response without mutating workflow state', async () => {
    mockReadLinuxDoCookieHeader.mockResolvedValue('_t=safe');
    mockGetCurrentUser.mockImplementation(async ({ source }) => {
      if (source === 'linuxdo') {
        throw Object.assign(new Error('会话已失效'), {
          source: 'linuxdo',
          kind: 'login-expired',
          loginRequired: true,
          reason: 'expired'
        });
      }
      return null as never;
    });
    const { hook, refreshStatus } = await renderStatusController();

    await refreshStatus();
    await waitFor(() =>
      expect(hook.result.current.accountSessionViewModels.linuxdo).toMatchObject({
        status: 'anonymous',
        isLoggedIn: false
      })
    );
  });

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
    const reconcile = hook.result.current.reconcileAccountStatus;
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
      expect(joined).toBe(checked);
      expect(readManagedCookieHeader).toHaveBeenCalledTimes(1);
      await act(async () => {
        protectedRead.resolve();
        ordinary.resolve({ status: 'ok', header: '' });
        await Promise.all([old, checked, joined]);
      });
      await expect(old).resolves.toMatchObject({ status: 'stale' });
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
    let probe!: ReturnType<typeof hook.result.current.reconcileAccountStatus>;
    try {
      await act(async () => {
        probe = hook.result.current.reconcileAccountStatus('nodeseek');
      });
      await waitFor(() => expect(hook.result.current.statusBusy).toBe(true));
      await act(async () => {
        hook.result.current.beginAccountSessionClear('nodeseek');
      });
      await act(async () => {
        waiting.resolve(nodeSeekUser);
        await probe;
      });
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
    let staleProbe!: ReturnType<typeof hook.result.current.reconcileAccountStatus>;

    await act(async () => {
      staleProbe = hook.result.current.reconcileAccountStatus('nodeseek', { surfaceGeneration: 1 });
      await Promise.resolve();
    });
    await waitFor(() => expect(readManagedCookieHeader).toHaveBeenCalledTimes(1));

    let currentProbe!: ReturnType<typeof hook.result.current.reconcileAccountStatus>;
    let verifyingAtAdmission: boolean | undefined;
    await act(async () => {
      currentProbe = hook.result.current.reconcileAccountStatus('nodeseek', { surfaceGeneration: 2 });
      verifyingAtAdmission = appQueryClient.getQueryData<AccountSessionSnapshot>(
        accountQueryKeys.snapshot('nodeseek')
      )?.isVerifying;
    });
    await waitFor(() => expect(readManagedCookieHeader).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(hook.result.current.statusBusy).toBe(true));
    const verifyingBeforeOldFinally = appQueryClient.getQueryData<AccountSessionSnapshot>(
      accountQueryKeys.snapshot('nodeseek')
    )?.isVerifying;
    await act(async () => {
      firstCookieRead.resolve({ status: 'ok', header: 'session=stale' });
      await staleProbe;
    });
    const currentProbePending = appQueryClient.getQueryData<AccountSessionSnapshot>(
      accountQueryKeys.snapshot('nodeseek')
    )?.isVerifying;
    const busyAfterOldFinally = hook.result.current.statusBusy;
    const requestsBeforeCurrentCookie = mockGetCurrentUser.mock.calls.length;
    await act(async () => {
      currentCookieRead.resolve({ status: 'ok', header: 'session=current' });
      await currentProbe;
    });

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
    const terminals = diagnosticEvents.filter(
      (event) => event.operation === 'account-reconcile' && event.phase === 'finish'
    );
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
    let closingProbe!: ReturnType<typeof hook.result.current.reconcileAccountStatus>;

    await act(async () => {
      closingProbe = hook.result.current.reconcileAccountStatus('nodeseek', {
        surfaceGeneration: 1
      });
      await Promise.resolve();
    });
    await waitFor(() => expect(readManagedCookieHeader).toHaveBeenCalledTimes(1));

    await act(async () => {
      hook.result.current.beginAccountIdentityCheck('nodeseek', 2);
      firstCookieRead.resolve({ status: 'ok', header: 'session=stale' });
      await closingProbe;
    });

    expect(mockGetCurrentUser).not.toHaveBeenCalled();
    expect(onAccountStatusChanged).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(hook.result.current.accountSessionViewModels.nodeseek).toMatchObject({
        identityTrust: 'unknown',
        isVerifying: true
      })
    );
  });

  it('retains a newer account check when a superseded surface asks for a handoff', async () => {
    const read = Promise.withResolvers<{ status: 'ok'; header: string }>();
    const readManagedCookieHeader = jest.fn<ReadManagedCookieHeader>(() => read.promise);
    const { hook } = await renderStatusController({ readManagedCookieHeader });
    const beforeProbe = jest.fn(async () => undefined);
    await act(async () => {
      const current = hook.result.current.reconcileAccountStatus('nodeseek', { surfaceGeneration: 4 });
      const old = hook.result.current.reconcileAccountStatus('nodeseek', { surfaceGeneration: 3, beforeProbe });
      read.resolve({ status: 'ok', header: '' });
      await expect(current).resolves.toMatchObject({ status: 'anonymous' });
      await expect(old).resolves.toMatchObject({ status: 'stale' });
    });
    expect(beforeProbe).not.toHaveBeenCalled();
  });

  it('publishes an anonymous observation when a closing surface joins its pending check', async () => {
    mockGetCurrentUser.mockRejectedValue(
      Object.assign(new Error('未登录'), { loginRequired: true, reason: 'expired', source: 'nodeseek' })
    );
    const identity = Promise.withResolvers<{ status: 'ok'; header: string }>();
    const { hook } = await renderStatusController({
      readManagedCookieHeader: jest.fn(() => identity.promise),
      sessionViewModels: projectTestAccountSessions(
        createSiteSessionStates({
          nodeseek: {
            site: 'nodeseek',
            status: 'logged-in',
            currentUser: nodeSeekUser,
            cookieSummary: [],
            isVerifying: false
          }
        })
      )
    });
    await act(async () => {
      const check = hook.result.current.reconcileAccountStatus('nodeseek', {
        surfaceGeneration: 3,
        publishAnonymous: false
      });
      const close = hook.result.current.reconcileAccountStatus('nodeseek', { surfaceGeneration: 3 });
      identity.resolve({ status: 'ok', header: '' });
      await expect(Promise.all([check, close])).resolves.toMatchObject([
        { status: 'anonymous' },
        { status: 'anonymous' }
      ]);
    });
    await waitFor(() => expect(hook.result.current.accountSessionViewModels.nodeseek.identityTrust).toBe('none'));
    expect(JSON.parse((await AsyncStorage.getItem('account-session.v1.nodeseek'))!)).toMatchObject({
      state: 'anonymous'
    });
  });

  it('deduplicates concurrent reconciliation for the same source', async () => {
    const storedCookie = Promise.withResolvers<string | undefined>();
    const readNodeSeekCookieHeader = jest.fn(async () => storedCookie.promise);
    const { hook } = await renderStatusController({ readNodeSeekCookieHeader });
    let first!: ReturnType<typeof hook.result.current.reconcileAccountStatus>;

    await act(async () => {
      first = hook.result.current.reconcileAccountStatus('nodeseek');
      await Promise.resolve();
    });
    await waitFor(() => expect(hook.result.current.statusBusy).toBe(true));
    let second!: ReturnType<typeof hook.result.current.reconcileAccountStatus>;
    await act(async () => {
      second = hook.result.current.reconcileAccountStatus('nodeseek');
      await Promise.resolve();
    });
    expect(second).toBe(first);
    expect(readNodeSeekCookieHeader).toHaveBeenCalledTimes(1);

    await act(async () => {
      storedCookie.resolve(undefined);
      await Promise.all([first, second]);
    });
    expect(
      diagnosticEvents.filter((event) => event.operation === 'account-reconcile' && event.phase === 'intent')
    ).toHaveLength(1);
    expect(
      diagnosticEvents.filter((event) => event.operation === 'account-reconcile' && event.phase === 'finish')
    ).toHaveLength(1);
  });

  it('hydrates a verified Yaohuo self id before projecting the account', async () => {
    const readManagedCookieHeader = jest.fn<ReadManagedCookieHeader>(async () => ({
      status: 'ok' as const,
      header: 'sidyaohuo=safe'
    }));
    mockCheckYaohuoLogin.mockResolvedValue({
      source: 'yaohuo',
      ok: true,
      loginRequired: false,
      loginUrl: '',
      message: undefined,
      reason: undefined,
      currentUser: {
        source: 'yaohuo',
        id: '31',
        username: '31',
        url: 'https://www.yaohuo.me/bbs/userinfo.aspx?touserid=31'
      }
    });
    const fetcher = jest.fn<Parameters<typeof useAccountStatusController>[0]['fetcher']>(async (input) => {
      if (input === 'https://www.yaohuo.me/bbs/userinfo.aspx?touserid=31&siteid=1000') {
        return new Response('<div class="content">昵称:dave</div>');
      }
      throw new Error(`unexpected ${input}`);
    });
    const { hook, refreshStatus } = await renderStatusController({ fetcher, readManagedCookieHeader });

    await refreshStatus();

    await waitFor(() =>
      expect(hook.result.current.accountSessionViewModels.yaohuo.currentUser).toMatchObject({
        source: 'yaohuo',
        id: '31',
        username: 'dave',
        url: 'https://www.yaohuo.me/bbs/userinfo.aspx?touserid=31'
      })
    );
    expect(readManagedCookieHeader).toHaveBeenCalledWith('https://www.yaohuo.me/wapindex.aspx?sid=-2');
    expect(mockCheckYaohuoLogin).toHaveBeenCalledWith(
      expect.not.objectContaining({
        yaohuoCookie: expect.anything()
      })
    );
    expect(mockGetCurrentUser).not.toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'yaohuo'
      })
    );
    expect(fetcher).toHaveBeenCalledWith(
      'https://www.yaohuo.me/bbs/userinfo.aspx?touserid=31&siteid=1000',
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
  });

  it('keeps a verified Yaohuo identity when optional profile enrichment fails', async () => {
    mockReadYaohuoCookieHeader.mockResolvedValue('sidyaohuo=safe');
    mockCheckYaohuoLogin.mockResolvedValue({
      source: 'yaohuo',
      ok: true,
      loginRequired: false,
      loginUrl: '',
      message: undefined,
      reason: undefined,
      currentUser: {
        source: 'yaohuo',
        id: '31',
        username: '31',
        url: 'https://www.yaohuo.me/bbs/userinfo.aspx?touserid=31'
      }
    });
    const fetcher = jest.fn(async (input: string) => {
      if (input === 'https://www.yaohuo.me/bbs/userinfo.aspx?touserid=31&siteid=1000') {
        return new Response('profile unavailable', { status: 503 });
      }
      throw new Error(`unexpected ${input}`);
    });
    const { hook, notify, refreshStatus } = await renderStatusController({ fetcher });

    await refreshStatus();

    await waitFor(() =>
      expect(hook.result.current.accountSessionViewModels.yaohuo).toMatchObject({
        status: 'logged-in',
        currentUser: {
          source: 'yaohuo',
          id: '31',
          username: '31'
        },
        lastError: 'HTTP 503'
      })
    );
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
    mockCheckYaohuoLogin.mockImplementation(async () => {
      if (failing)
        return {
          source: 'yaohuo',
          ok: false,
          loginRequired: false,
          loginUrl: '',
          message: '妖火状态暂时无法确认。',
          reason: 'unknown'
        };
      return {
        source: 'yaohuo',
        ok: true,
        loginRequired: false,
        loginUrl: '',
        message: undefined,
        reason: undefined,
        currentUser: yaohuoUser
      };
    });
    const { hook, notify, refreshStatus } = await renderStatusController({
      readNodeSeekCookieHeader: jest.fn(async () => 'session=safe')
    });

    await refreshStatus();
    await waitFor(() => {
      expect(hook.result.current.accountSessionViewModels.nodeseek.currentUser).toEqual(nodeSeekUser);
      expect(hook.result.current.accountSessionViewModels.linuxdo.currentUser).toEqual(linuxUser);
      expect(hook.result.current.accountSessionViewModels.yaohuo.currentUser).toEqual(yaohuoUser);
    });

    failing = true;
    await refreshStatus();

    await waitFor(() => {
      expect(hook.result.current.accountSessionViewModels.nodeseek).toMatchObject({
        currentUser: nodeSeekUser,
        status: 'logged-in',
        lastError: 'NodeSeek offline'
      });
      expect(hook.result.current.accountSessionViewModels.linuxdo).toMatchObject({
        currentUser: linuxUser,
        status: 'logged-in',
        lastError: 'linux.do offline'
      });
      expect(hook.result.current.accountSessionViewModels.yaohuo).toMatchObject({
        currentUser: yaohuoUser,
        status: 'logged-in',
        lastError: '妖火状态暂时无法确认。'
      });
    });
    expect(notify).toHaveBeenLastCalledWith('账号状态部分刷新失败：NodeSeek、linux.do、妖火');
  });

  it.each(['nodeseek', 'linuxdo', 'yaohuo'] as const)(
    'supersedes a %s clear when a new identity flow, terminal event, or clear replaces it',
    async (source) => {
      const user = source === 'nodeseek' ? nodeSeekUser : source === 'linuxdo' ? linuxUser : yaohuoUser;
      const onAccountStatusChanged = jest.fn();
      const { hook } = await renderStatusController({ onAccountStatusChanged });
      await act(async () => {
        hook.result.current.applyAccountSessionEvent({
          site: source,
          type: 'session-updated',
          loggedIn: true,
          currentUser: user
        });
        hook.result.current.beginAccountIdentityCheck(source, 10);
      });
      const beforeNewLogin = hook.result.current.beginAccountSessionClear(source);
      expect(beforeNewLogin()).toBe(true);
      await act(async () => {
        hook.result.current.beginAccountIdentityCheck(source, 1);
      });
      expect(beforeNewLogin()).toBe(false);
      await waitFor(() =>
        expect(hook.result.current.accountSessionViewModels[source]).toMatchObject({
          currentUser: user,
          isVerifying: true
        })
      );
      const beforeTerminal = hook.result.current.beginAccountSessionClear(source);
      onAccountStatusChanged.mockClear();
      await act(async () => {
        hook.result.current.applyAccountSessionEvent({
          site: source,
          type: 'session-updated',
          loggedIn: true,
          currentUser: user
        });
      });
      expect(beforeTerminal()).toBe(false);
      expect(onAccountStatusChanged).not.toHaveBeenCalled();
      const beforeReplacement = hook.result.current.beginAccountSessionClear(source);
      const replacement = hook.result.current.beginAccountSessionClear(source);
      expect(beforeReplacement()).toBe(false);
      expect(replacement()).toBe(true);
      await hook.rerender({ renderedEnabledSources: [] });
      expect(replacement()).toBe(false);
    }
  );

  it('never clears NodeSeek login cookies for an ordinary HTTP 404', async () => {
    mockGetCurrentUser.mockRejectedValueOnce(
      Object.assign(new Error('HTTP 404'), {
        status: 404
      })
    );
    const states = createSiteSessionStates({
      nodeseek: {
        site: 'nodeseek',
        status: 'logged-in',
        cookieSummary: ['session'],
        isVerifying: false,
        currentUser: nodeSeekUser
      }
    });
    const { hook, refreshStatus } = await renderStatusController({
      readNodeSeekCookieHeader: jest.fn(async () => 'session=current'),
      sessionViewModels: projectTestAccountSessions(states)
    });

    await refreshStatus();

    await waitFor(() =>
      expect(hook.result.current.accountSessionViewModels.nodeseek).toMatchObject({
        status: 'logged-in',
        currentUser: nodeSeekUser,
        lastError: 'HTTP 404'
      })
    );
  });
});
