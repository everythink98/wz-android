import { act, cleanup, renderHook, waitFor } from '@testing-library/react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Notifications from 'expo-notifications';
import type { NotificationSource } from '@/domain/forum/sourceCatalog';
import { useNotificationsRuntime } from '@/features/notifications/useNotificationsRuntime';
import type { Fetcher } from '@/platform/network/request';
import {
  defaultNotificationState,
  loadNotificationState,
  NOTIFICATION_STORAGE_KEY
} from '@/platform/notifications/notificationStore';
import { presentSourceNotification } from '@/platform/notifications/notificationSystem';
import { runNotificationBackgroundWorker } from '@/platform/notifications/notificationWorker';
import { appQueryClient } from '@/platform/query/serverState';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import {
  createLoggedInSession,
  projectTestAccountSessions,
  createSiteSessionStates
} from '../../helpers/accountSessions';
import { QueryTestWrapper } from '../QueryTestWrapper';
import { actStart } from '../../helpers/actAndWait';

jest.mock('expo-notifications', () => ({
  addNotificationResponseReceivedListener: jest.fn(() => ({ remove: jest.fn() })),
  clearLastNotificationResponse: jest.fn(),
  getLastNotificationResponse: jest.fn(() => null)
}));

jest.mock('@/platform/notifications/notificationSystem', () => {
  const system = jest
    .requireActual<typeof import('../notificationSystemMock')>('../notificationSystemMock')
    .mockNotificationSystem(true);
  system.presentSourceNotification.mockImplementation(async (_source, _digest, identifier, assertCurrent) => {
    await assertCurrent();
    return identifier;
  });
  return system;
});

let mockWorkerActive = 0;
let mockWorkerPeak = 0;
jest.mock('@/platform/notifications/notificationWorker', () => {
  const actual = jest.requireActual<typeof import('@/platform/notifications/notificationWorker')>(
    '@/platform/notifications/notificationWorker'
  );
  return {
    ...actual,
    runNotificationBackgroundWorker: jest.fn(
      async (...args: Parameters<typeof actual.runNotificationBackgroundWorker>) => {
        mockWorkerPeak = Math.max(mockWorkerPeak, ++mockWorkerActive);
        try {
          return await actual.runNotificationBackgroundWorker(...args);
        } finally {
          mockWorkerActive -= 1;
        }
      }
    )
  };
});

const releases = new Set<() => void>();
const response = (value: unknown) =>
  new Response(typeof value === 'string' ? value : JSON.stringify(value), { status: 200 });

function heldResponse(value: unknown) {
  let release!: () => void;
  const promise = new Promise<Response>((resolve) => {
    release = () => {
      releases.delete(release);
      resolve(response(value));
    };
  });
  releases.add(release);
  return { promise, release };
}

function listResponse(url: string, id: number) {
  return {
    list: url.includes('/reply-to-me/')
      ? [{ id, post_id: 7, commenter_id: 9, commenter_name: `actor-${id}`, post_title: `private-title-${id}` }]
      : [],
    hasMore: false
  };
}

function sourceSelection(enabled: NotificationSource[]) {
  return { visibleNotificationSources: enabled, persistedNotificationAccess: { enabled, disableCounts: {} } };
}

function optionsFor(
  fetcher: Fetcher,
  userId = '42',
  source: NotificationSource = 'nodeseek'
): Parameters<typeof useNotificationsRuntime>[0] {
  const sessions = projectTestAccountSessions(
    createSiteSessionStates({
      [source]: createLoggedInSession(source, {
        currentUser: {
          source,
          id: userId,
          username: 'alice',
          url: `https://account.invalid/${source}/${userId}`
        }
      })
    })
  );
  return {
    appActive: true,
    hasCommittedSourceSettings: true,
    ...sourceSelection([source]),
    fetcher,
    getLinuxDoUserAgent: () => 'linux.do',
    getNodeSeekUserAgent: () => 'NodeSeek',
    onSessionExpired: jest.fn(),
    checkRestoredAccount: jest.fn(() => undefined),
    requestAccountRecheck: jest.fn(),
    openSource: () => true,
    notify: jest.fn(),
    privateAccessAllowed: (candidate, identityKey) => candidate === source && identityKey === `${source}:${userId}`,
    remoteReady: true,
    sessionsReady: true,
    sessionEpochs: initialForumSessionEpochs,
    sessions
  };
}

async function settleWorkers() {
  await act(async () => {
    let count = -1;
    while (count !== jest.mocked(runNotificationBackgroundWorker).mock.results.length) {
      count = jest.mocked(runNotificationBackgroundWorker).mock.results.length;
      await Promise.all(jest.mocked(runNotificationBackgroundWorker).mock.results.map(({ value }) => value));
      await jest.advanceTimersByTimeAsync(0);
    }
  });
}

function expectActiveListener() {
  const subscriptions = jest.mocked(Notifications.addNotificationResponseReceivedListener).mock.results;
  expect(subscriptions.filter(({ value }) => jest.mocked(value.remove).mock.calls.length === 0)).toHaveLength(1);
}

async function expectDetached(requestCount: () => number) {
  const count = requestCount();
  await act(async () => jest.advanceTimersByTimeAsync(600_000));
  expect(requestCount()).toBe(count);
  expect(mockWorkerActive).toBe(0);
  expect(releases.size).toBe(0);
  for (const { value } of jest.mocked(Notifications.addNotificationResponseReceivedListener).mock.results) {
    expect(value.remove).toHaveBeenCalledTimes(1);
  }
  expect(
    appQueryClient
      .getQueryCache()
      .getAll()
      .every((query) => query.getObserversCount() === 0)
  ).toBe(true);
  expect(appQueryClient.isFetching()).toBe(0);
}

beforeEach(async () => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  mockWorkerActive = 0;
  mockWorkerPeak = 0;
  await AsyncStorage.clear();
  const stored = defaultNotificationState();
  stored.globalEnabled = true;
  stored.hasOptedIn = true;
  stored.sources.nodeseek = { ...stored.sources.nodeseek, intentEnabled: true, identityKey: 'nodeseek:42' };
  await AsyncStorage.setItem(NOTIFICATION_STORAGE_KEY, JSON.stringify(stored));
});

afterEach(async () => {
  await cleanup();
  releases.forEach((release) => release());
  await settleWorkers();
  jest.useRealTimers();
});

describe('notification runtime repeated lifecycle pressure', () => {
  it.each(['snapshot', 'queued scan'] as const)(
    'stops a late %s from starting foreground reads in the background and resumes on return',
    async (pendingStage) => {
      let holdSnapshot = pendingStage === 'snapshot';
      let holdLists = pendingStage === 'queued scan';
      const fetcher = jest.fn<ReturnType<Fetcher>, Parameters<Fetcher>>(async (url) => {
        if (url.endsWith('/unread-count')) {
          const payload = { atMe: 0, reply: 1, message: 0 };
          return holdSnapshot ? heldResponse(payload).promise : response(payload);
        }
        const payload = listResponse(url, 1);
        return holdLists ? heldResponse(payload).promise : response(payload);
      });
      const listRequests = () => fetcher.mock.calls.filter(([url]) => !url.endsWith('/unread-count')).length;
      let options = optionsFor(fetcher);
      const hook = await renderHook(() => useNotificationsRuntime(options), { wrapper: QueryTestWrapper });
      await waitFor(() => expect(releases.size).toBe(pendingStage === 'snapshot' ? 1 : 3));
      if (pendingStage === 'queued scan') {
        await act(async () => hook.result.current.refreshSnapshots());
      }
      const workerCount = jest.mocked(runNotificationBackgroundWorker).mock.calls.length;
      const listCount = listRequests();
      options = { ...options, appActive: false };
      await act(async () => hook.rerender({}));
      holdSnapshot = false;
      holdLists = false;
      await act(async () => releases.forEach((release) => release()));
      await settleWorkers();
      await act(async () => jest.advanceTimersByTimeAsync(300_001));
      expect(runNotificationBackgroundWorker).toHaveBeenCalledTimes(workerCount);
      expect(listRequests()).toBe(listCount);
      expect(presentSourceNotification).not.toHaveBeenCalled();

      options = { ...options, appActive: true };
      await act(async () => hook.rerender({}));
      await waitFor(() => expect(runNotificationBackgroundWorker).toHaveBeenCalledTimes(workerCount + 1));
      await settleWorkers();
      expect(listRequests()).toBe(listCount + 3);
      expect(hook.result.current.hasUnreadNotifications).toBe(true);
      expect((await loadNotificationState()).sources.nodeseek.baselineReady).toBe(true);
      expectActiveListener();
      await hook.unmount();
      await expectDetached(() => fetcher.mock.calls.length);
    }
  );

  it.each(['linuxdo', 'yaohuo'] as const)(
    'preserves %s protocol counts and delivery IDs through 20 slow scans and four identity changes',
    async (source) => {
      const stored = await loadNotificationState();
      stored.sources[source] = { ...stored.sources[source], intentEnabled: true, identityKey: `${source}:42` };
      await AsyncStorage.setItem(NOTIFICATION_STORAGE_KEY, JSON.stringify(stored));
      let id = 0;
      let holdNext = false;
      let heldSignal: AbortSignal | null | undefined;
      const slowResponse = (value: unknown, signal?: AbortSignal | null) => {
        if (!holdNext) return response(value);
        holdNext = false;
        heldSignal = signal;
        return heldResponse(value).promise;
      };
      // Shapes match the existing Discourse and Yaohuo adapter fixtures; all parsing stays in production.
      const fetcher = jest.fn<ReturnType<Fetcher>, Parameters<Fetcher>>(async (input, init) => {
        const url = new URL(input);
        if (source === 'linuxdo') {
          if (url.pathname === '/session/current.json') {
            expect(url.origin).toBe('https://linux.do');
            expect(init?.method ?? 'GET').toBe('GET');
            return response({ current_user: { username: 'alice', grouped_unread_notifications: { 2: 50 + id } } });
          }
          if (url.pathname === '/chat/api/me/channels') {
            expect(url.origin).toBe('https://linux.do');
            expect(init?.method ?? 'GET').toBe('GET');
            expect(url.search).toBe('');
            return response({ direct_message_channels: [], public_channels: [] });
          }
          expect(url.origin + url.pathname).toBe('https://linux.do/notifications');
          expect(url.searchParams.has('offset')).toBe(false);
          expect(url.searchParams.get('limit')).toBe('60');
          expect(url.searchParams.has('filter')).toBe(false);
          const payload = {
            notifications: [
              { id: id * 10 + 1, notification_type: 2, read: false, acting_user_name: `actor-${id}` },
              { id: id * 10 + 2, notification_type: 6, read: false, acting_user_name: `actor-${id}` },
              { id: id * 10 + 3, notification_type: 2, read: true, acting_user_name: 'already-read' },
              { id: id * 10 + 4, notification_type: 5, read: false, acting_user_name: 'reaction-only' }
            ]
          };
          return slowResponse(payload, init?.signal);
        }
        expect(url.origin + url.pathname).toBe('https://www.yaohuo.me/bbs/messagelist.aspx');
        expect(url.searchParams.get('types')).toBe('0');
        const page = Number(url.searchParams.get('page'));
        expect([1, 2]).toContain(page);
        const row = (suffix: number, unread: boolean, actor = `actor-${id}`) =>
          `<ul class="msglist-rows"><li><a class="msglist-row${unread ? ' is-unread' : ''}" href="/bbs/messagelist_view.aspx?id=${id * 10 + suffix}">` +
          `<span class="msglist-text">private-title</span><span class="msglist-from">${actor}</span>` +
          '<time class="msglist-time">刚刚</time></a></li></ul>';
        const rows =
          page === 1
            ? row(1, true) + row(3, false)
            : row(1, true) +
              row(4, true, '系统') +
              Array.from({ length: 55 }, (_, n) => row(100_000 + n, false, 'already-read')).join('') +
              row(2, true) +
              row(5, true, 'after-read-rows');
        const payload = rows + `<div class="showpage">${page}/2 页</div>`;
        return page === 2 ? slowResponse(payload, init?.signal) : response(payload);
      });
      let options = optionsFor(fetcher, '42', source);
      const hook = await renderHook(() => useNotificationsRuntime(options), { wrapper: QueryTestWrapper });
      await waitFor(() => expect(runNotificationBackgroundWorker).toHaveBeenCalledTimes(1));
      await settleWorkers();
      expect(presentSourceNotification).not.toHaveBeenCalled();
      const eligible = (n: number) =>
        (source === 'linuxdo' ? [1, 2] : [1, 2, 5]).map((suffix) => String(n * 10 + suffix));
      let expectedIds = eligible(0);
      let expectedWorkers = 1;

      for (let cycle = 1; cycle <= 20; cycle += 1) {
        id = cycle * 10;
        holdNext = true;
        const { pending: refresh } = await actStart(() => hook.result.current.refreshSnapshots());
        await waitFor(() => expect(releases.size).toBe(1));
        // Discourse has a separate delivery endpoint. Yaohuo must finish page 2 before starting delivery.
        expect(runNotificationBackgroundWorker).toHaveBeenCalledTimes(expectedWorkers + (source === 'linuxdo' ? 1 : 0));
        expectedWorkers += 1;
        if (cycle % 5 === 0) {
          id += 1;
          options = optionsFor(fetcher, String(42 + cycle), source);
          await act(async () => hook.rerender({}));
          await waitFor(() => expect(hook.result.current.identityKeys[source]).toBe(`${source}:${42 + cycle}`));
          expectedIds = [];
          if (source === 'yaohuo') await waitFor(() => expect(heldSignal?.aborted).toBe(true));
          else expectedWorkers += 1;
        }
        await act(async () => {
          releases.forEach((release) => release());
          await refresh;
        });
        await waitFor(() => expect(runNotificationBackgroundWorker).toHaveBeenCalledTimes(expectedWorkers));
        await settleWorkers();
        expectedIds = [...eligible(id), ...expectedIds];
        const unreadCount = source === 'linuxdo' ? 50 + id : 4;
        expect(hook.result.current.hasUnreadNotifications).toBe(true);
        expect((await loadNotificationState()).sources[source]).toMatchObject({
          identityKey: `${source}:${42 + Math.floor(cycle / 5) * 5}`,
          unreadCount,
          deliveredIds: expectedIds,
          baselineReady: true
        });
        expect(presentSourceNotification).toHaveBeenCalledTimes(cycle - Math.floor(cycle / 5));
        if (cycle % 5 !== 0) {
          expect(presentSourceNotification).toHaveBeenLastCalledWith(
            source,
            {
              title: source === 'linuxdo' ? 'linux.do' : '妖火',
              body: `actor-${id}${source === 'linuxdo' ? '发表了回复，另有 1 条新互动' : '发来了私信，另有 2 条新互动'}`
            },
            expect.stringContaining(encodeURIComponent(`${source}:${42 + Math.floor(cycle / 5) * 5}`)),
            expect.any(Function)
          );
        }
        const chatReads = fetcher.mock.calls.filter(([url]) => new URL(url).pathname === '/chat/api/me/channels');
        expect(chatReads).toHaveLength(source === 'linuxdo' ? 1 + cycle : 0);
        expect(fetcher.mock.calls.length - chatReads.length).toBe(2 * (1 + cycle + Math.floor(cycle / 5)));
        expect(mockWorkerPeak).toBe(1);
        expectActiveListener();
      }
      expect(runNotificationBackgroundWorker).toHaveBeenCalledTimes(source === 'linuxdo' ? 25 : 21);
      await hook.unmount();
      await expectDetached(() => fetcher.mock.calls.length);
    }
  );

  it('coalesces 192 refreshes across 24 foreground cycles while real delivery reads are slow', async () => {
    let id = 0;
    let holdLists = true;
    const fetcher = jest.fn<ReturnType<Fetcher>, Parameters<Fetcher>>(async (url) => {
      if (url.endsWith('/unread-count')) return response({ atMe: 0, reply: id, message: 0 });
      const payload = listResponse(url, id);
      return holdLists ? heldResponse(payload).promise : response(payload);
    });
    let options = { ...optionsFor(fetcher), appActive: false };
    const hook = await renderHook(() => useNotificationsRuntime(options), { wrapper: QueryTestWrapper });
    await waitFor(() => expect(hook.result.current.ready).toBe(true));
    expect(fetcher).not.toHaveBeenCalled();

    for (id = 1; id <= 24; id += 1) {
      holdLists = true;
      options = { ...options, appActive: true };
      await act(async () => hook.rerender({}));
      await waitFor(() => expect(releases.size).toBe(3));
      expect(runNotificationBackgroundWorker).toHaveBeenCalledTimes(id * 2 - 1);
      for (let refresh = 0; refresh < 8; refresh += 1) {
        await act(async () => hook.result.current.refreshSnapshots());
        await act(async () => jest.advanceTimersByTimeAsync(0));
      }
      expect(releases.size).toBe(3);
      expect(runNotificationBackgroundWorker).toHaveBeenCalledTimes(id * 2 - 1);
      holdLists = false;
      await act(async () => releases.forEach((release) => release()));
      await waitFor(() => expect(runNotificationBackgroundWorker).toHaveBeenCalledTimes(id * 2));
      await settleWorkers();
      expect(mockWorkerPeak).toBe(1);
      expectActiveListener();
      expect(fetcher).toHaveBeenCalledTimes(id * 15);
      expect(hook.result.current.hasUnreadNotifications).toBe(true);
      const saved = (await loadNotificationState()).sources.nodeseek;
      expect(saved.deliveredIds).toEqual(Array.from({ length: id }, (_, index) => `reply-to-me:row:${id - index}:7:`));
      expect(saved.unreadCount).toBe(id);
      expect(presentSourceNotification).toHaveBeenCalledTimes(id - 1);
      if (id > 1) {
        expect(presentSourceNotification).toHaveBeenLastCalledWith(
          'nodeseek',
          { title: 'NodeSeek', body: `actor-${id}发表了回复` },
          expect.stringContaining('nodeseek%3A42'),
          expect.any(Function)
        );
      }
      options = { ...options, appActive: false };
      await act(async () => hook.rerender({}));
      await act(async () => jest.advanceTimersByTimeAsync(300_001));
      expect(fetcher).toHaveBeenCalledTimes(id * 15);
    }
    await hook.unmount();
    await expectDetached(() => fetcher.mock.calls.length);
  });

  it('rejects late snapshots through 12 identity changes and source disable cycles, then releases its observers', async () => {
    const pending: { signal: AbortSignal; release: () => void }[] = [];
    let holdSnapshots = false;
    let total = 1;
    const fetcher = jest.fn<ReturnType<Fetcher>, Parameters<Fetcher>>(async (url, init) => {
      if (!url.endsWith('/unread-count')) return response(listResponse(url, total));
      if (!holdSnapshots) return response({ atMe: 0, reply: total, message: 0 });
      const held = heldResponse({ atMe: 0, reply: 99_999, message: 0 });
      pending.push({ signal: init!.signal!, release: held.release });
      // Deliberately allow an aborted transport to finish: the real query/gateway must reject its late payload.
      return held.promise;
    });
    let options = optionsFor(fetcher);
    const hook = await renderHook(() => useNotificationsRuntime(options), { wrapper: QueryTestWrapper });
    await waitFor(() => expect(runNotificationBackgroundWorker).toHaveBeenCalledTimes(1));
    await settleWorkers();

    for (let cycle = 1; cycle <= 12; cycle += 1) {
      holdSnapshots = true;
      const { pending: identityRefresh } = await actStart(() => hook.result.current.refreshSnapshots());
      await waitFor(() => expect(pending).toHaveLength(cycle * 2 - 1));
      const previousIdentity = pending.at(-1)!;
      total = cycle + 1;
      holdSnapshots = false;
      options = optionsFor(fetcher, String(42 + cycle));
      await act(async () => hook.rerender({}));
      await waitFor(() => expect(previousIdentity.signal.aborted).toBe(true));
      await act(async () => {
        previousIdentity.release();
        await identityRefresh;
      });
      await waitFor(() => expect(hook.result.current.hasUnreadNotifications).toBe(true));
      await settleWorkers();
      expect((await loadNotificationState()).sources.nodeseek).toMatchObject({
        identityKey: `nodeseek:${42 + cycle}`,
        unreadCount: total,
        deliveredIds: [`reply-to-me:row:${total}:7:`]
      });

      holdSnapshots = true;
      const { pending: disabledRefresh } = await actStart(() => hook.result.current.refreshSnapshots());
      await waitFor(() => expect(pending).toHaveLength(cycle * 2));
      const disabledSource = pending.at(-1)!;
      options = { ...options, ...sourceSelection([]) };
      await act(async () => hook.rerender({}));
      await waitFor(() => expect(disabledSource.signal.aborted).toBe(true));
      await act(async () => {
        disabledSource.release();
        await disabledRefresh;
      });
      await waitFor(() => expect(hook.result.current.state.sources.nodeseek.baselineReady).toBe(false));
      expect(hook.result.current.activeSources).toEqual([]);
      expect(hook.result.current.hasUnreadNotifications).toBe(false);
      expect((await loadNotificationState()).sources.nodeseek.deliveredIds).toEqual([]);
      holdSnapshots = false;
      options = { ...options, ...sourceSelection(['nodeseek']) };
      await act(async () => hook.rerender({}));
      await waitFor(() => expect(hook.result.current.hasUnreadNotifications).toBe(true));
      await settleWorkers();
      expect((await loadNotificationState()).sources.nodeseek).toMatchObject({
        identityKey: `nodeseek:${42 + cycle}`,
        unreadCount: total,
        deliveredIds: [`reply-to-me:row:${total}:7:`]
      });
      expect(presentSourceNotification).not.toHaveBeenCalled();
      expect(mockWorkerPeak).toBe(1);
      expectActiveListener();
    }
    holdSnapshots = true;
    const { pending: finalRefresh } = await actStart(() => hook.result.current.refreshSnapshots());
    await waitFor(() => expect(pending).toHaveLength(25));
    const savedBeforeUnmount = await loadNotificationState();
    await hook.unmount();
    expect(pending.at(-1)!.signal.aborted).toBe(true);
    await act(async () => {
      pending.at(-1)!.release();
      await finalRefresh;
    });
    await settleWorkers();
    expect(await loadNotificationState()).toEqual(savedBeforeUnmount);
    expect(presentSourceNotification).not.toHaveBeenCalled();
    expect(pending.every(({ signal }) => signal.aborted)).toBe(true);
    expect(runNotificationBackgroundWorker).toHaveBeenCalledTimes(25);
    expect(fetcher).toHaveBeenCalledTimes(125);
    await expectDetached(() => fetcher.mock.calls.length);
  });

  it('discards 13 stale real worker batches after repeated identity changes, source cleanup, and unmount', async () => {
    let id = 1;
    let holdLists = false;
    const fetcher = jest.fn<ReturnType<Fetcher>, Parameters<Fetcher>>(async (url) => {
      if (url.endsWith('/unread-count')) return response({ atMe: 0, reply: id, message: 0 });
      const payload = listResponse(url, id);
      return holdLists ? heldResponse(payload).promise : response(payload);
    });
    let options = optionsFor(fetcher);
    const hook = await renderHook(() => useNotificationsRuntime(options), { wrapper: QueryTestWrapper });
    await waitFor(() => expect(runNotificationBackgroundWorker).toHaveBeenCalledTimes(1));
    await settleWorkers();

    for (let cycle = 1; cycle <= 12; cycle += 1) {
      id += 1;
      holdLists = true;
      await act(async () => hook.result.current.refreshSnapshots());
      await waitFor(() => expect(releases.size).toBe(3));
      const staleWorker = jest.mocked(runNotificationBackgroundWorker).mock.results.at(-1)!.value;
      if (cycle % 2 === 1) {
        options = optionsFor(fetcher, String(100 + cycle));
        await act(async () => hook.rerender({}));
      } else {
        options = { ...options, ...sourceSelection([]) };
        await act(async () => hook.rerender({}));
        await waitFor(() => expect(hook.result.current.state.sources.nodeseek.baselineReady).toBe(false));
        options = { ...options, ...sourceSelection(['nodeseek']) };
        await act(async () => hook.rerender({}));
      }
      await waitFor(() => expect(hook.result.current.hasUnreadNotifications).toBe(true));
      await act(async () => jest.advanceTimersByTimeAsync(0));
      expect(runNotificationBackgroundWorker).toHaveBeenCalledTimes(cycle * 2);
      expect(releases.size).toBe(3);
      holdLists = false;
      await act(async () => releases.forEach((release) => release()));
      await waitFor(() => expect(runNotificationBackgroundWorker).toHaveBeenCalledTimes(cycle * 2 + 1));
      await settleWorkers();
      expect(await staleWorker).toMatchObject({ status: 'success', delivered: 0, failedSources: 0 });
      expect((await loadNotificationState()).sources.nodeseek).toMatchObject({
        identityKey: `nodeseek:${100 + (cycle % 2 ? cycle : cycle - 1)}`,
        deliveredIds: [`reply-to-me:row:${id}:7:`],
        unreadCount: id,
        baselineReady: true
      });
      expect(presentSourceNotification).not.toHaveBeenCalled();
      expect(mockWorkerPeak).toBe(1);
      expectActiveListener();
    }
    id += 1;
    holdLists = true;
    await act(async () => hook.result.current.refreshSnapshots());
    await waitFor(() => expect(releases.size).toBe(3));
    const finalWorker = jest.mocked(runNotificationBackgroundWorker).mock.results.at(-1)!.value;
    const savedBeforeUnmount = await loadNotificationState();
    await hook.unmount();
    await act(async () => releases.forEach((release) => release()));
    await settleWorkers();
    expect(await finalWorker).toMatchObject({ status: 'success', delivered: 0, failedSources: 0 });
    expect(await loadNotificationState()).toEqual(savedBeforeUnmount);
    expect(presentSourceNotification).not.toHaveBeenCalled();
    expect(runNotificationBackgroundWorker).toHaveBeenCalledTimes(26);
    expect(fetcher).toHaveBeenCalledTimes(104);
    await expectDetached(() => fetcher.mock.calls.length);
  });
});
