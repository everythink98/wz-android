import { unexpectedFetch } from '../../tests/helpers/unexpectedFetch';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { notificationSources, sourceCatalog, type NotificationSource } from '@/domain/forum/sourceCatalog';
import type { AccountSessionSnapshot } from '@/domain/session/siteSessionState';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import { notificationSourceLifecycles } from '@/platform/notifications/notificationSourceLifecycle';
import {
  clearNotificationSourceForContentDisable,
  defaultNotificationState,
  loadNotificationState,
  recordNotificationSnapshot
} from '@/platform/notifications/notificationStore';
import { saveNotificationState } from '../../tests/helpers/notificationState';
import type {
  NotificationWorkerDependencies,
  runNotificationBackgroundWorker
} from '@/platform/notifications/notificationWorker';
import { markAccountSessionHandoffPending, saveAccountSessionSnapshot } from '@/platform/storage/accountSessionStore';
import { withReaderSettings } from '@/platform/storage/readerDataStore';
import type { NotificationAdapter } from '@/sources/notificationAdapter';

const mocks = vi.hoisted(() => ({
  storage: new Map<string, string>(),
  task: undefined as undefined | (() => Promise<unknown>),
  dismissBroad: vi.fn(async () => undefined),
  dismissExact: vi.fn(async () => undefined),
  loadReaderSettings: vi.fn(),
  listPage: vi.fn<NotificationAdapter['listPage']>(),
  readUnreadSnapshot: vi.fn<NotificationAdapter['readUnreadSnapshot']>(),
  readChatDirectory: vi.fn<NonNullable<NotificationAdapter['chatDelivery']>['readDirectory']>(),
  probeAccess: vi.fn<NotificationWorkerDependencies['network']['probeAccess']>(),
  presentDigest: vi.fn<NotificationWorkerDependencies['system']['presentDigest']>(),
  reconcile: vi.fn(async () => undefined),
  runWorker: vi.fn<typeof runNotificationBackgroundWorker>()
}));

vi.mock('@react-native-async-storage/async-storage', async () =>
  (await import('../../tests/helpers/storageMocks')).createMemoryAsyncStorage(mocks.storage)
);
vi.mock('expo-background-task', () => ({
  BackgroundTaskResult: { Failed: 'failed', Success: 'success' }
}));
vi.mock('expo-task-manager', () => ({
  isTaskDefined: vi.fn(() => false),
  defineTask: vi.fn((_name: string, task: () => Promise<unknown>) => {
    mocks.task = task;
  })
}));
vi.mock('@/platform/network/networkProxy', () => ({
  activeNetworkRoute: vi.fn(() => null),
  needsVpnConfirmation: () => false,
  applyNetworkProxy: vi.fn(),
  loadNetworkProxyState: vi.fn(async () => ({ enabled: false }))
}));
vi.mock('@/sources/notificationAdapters', () => ({
  notificationAdapters: {
    linuxdo: { listPage: mocks.listPage, chatDelivery: { readDirectory: mocks.readChatDirectory } },
    nodeseek: { listPage: mocks.listPage, readUnreadSnapshot: mocks.readUnreadSnapshot },
    yaohuo: { listPage: mocks.listPage }
  }
}));
vi.mock('@/sources/notificationBackgroundAccess', () => ({ probeBackgroundNotificationAccess: mocks.probeAccess }));
vi.mock('@/platform/notifications/notificationSystem', () => ({
  NOTIFICATION_BACKGROUND_TASK: 'wz-message-notifications',
  dismissSourceNotification: mocks.dismissBroad,
  notificationWorkerSystem: {
    dismissDigest: mocks.dismissExact,
    permissionGranted: vi.fn(async () => true),
    presentDigest: mocks.presentDigest,
    reconcileDigests: mocks.reconcile
  }
}));
vi.mock('@/platform/notifications/notificationWorker', () => ({
  runNotificationBackgroundWorker: mocks.runWorker
}));
vi.mock('@/platform/storage/readerDataStore', () => ({
  withReaderSettings: vi.fn((run: (read: typeof mocks.loadReaderSettings) => Promise<unknown>) =>
    run(mocks.loadReaderSettings)
  )
}));

import './notificationBackgroundTask';
import { informationNotification, completeNotificationPage } from '../../tests/helpers/notificationFixtures';
import { expectNoCalls, expectCalledOnce } from '../../tests/unit/checks';
import { testAccountSnapshot } from '../../tests/helpers/accountSessions';

beforeEach(() => {
  mocks.storage.clear();
  vi.mocked(AsyncStorage.getItem)
    .mockReset()
    .mockImplementation(async (key) => mocks.storage.get(key) ?? null);
  mocks.loadReaderSettings.mockReset();
  vi.mocked(withReaderSettings).mockClear();
  mocks.listPage.mockReset();
  mocks.readUnreadSnapshot.mockReset().mockResolvedValue({ total: 0, checkedAt: new Date().toISOString() });
  mocks.readChatDirectory.mockReset().mockResolvedValue({ channels: [], unreadThreads: [] });
  mocks.probeAccess.mockReset();
  mocks.presentDigest.mockReset().mockImplementation(async (_source, _digest, identifier) => identifier);
  mocks.reconcile.mockClear();
  mocks.dismissExact.mockClear();
  mocks.runWorker.mockReset().mockResolvedValue({ status: 'success', delivered: 0, failedSources: 0 });
});

const delivery = { listPage: mocks.listPage, presentDigest: mocks.presentDigest };
function runTask() {
  if (!mocks.task) throw new Error('Background task was not registered');
  return mocks.task();
}

async function expectDelivery(source: NotificationSource) {
  await expect(runTask()).resolves.toBe('success');
  expectCalledOnce(delivery);
  expect((await loadNotificationState()).sources[source].deliveredIds).toEqual(['new-reply', 'previous']);
}

describe('notification background task content-source allowlist', () => {
  it.each(['open', 'read'])(
    'times out a delayed settings %s and closes the connection without starting delivery',
    async (stage) => {
      vi.useFakeTimers();
      const { promise: blocked, resolve: release } = Promise.withResolvers<void>();
      const close = vi.fn();
      const read = vi.fn(async () => {
        if (stage === 'read') await blocked;
        return createEmptyReaderData().settings;
      });
      vi.mocked(withReaderSettings).mockImplementationOnce(async (run) => {
        if (stage === 'open') await blocked;
        try {
          return await run(read);
        } finally {
          close();
        }
      });
      let result: unknown = 'pending';
      const task = runTask().then((value) => {
        result = value;
      });
      try {
        await vi.advanceTimersByTimeAsync(50_000);
        expect(result).toBe('failed');
        release();
        await vi.advanceTimersByTimeAsync(0);
        expect(read).toHaveBeenCalledTimes(stage === 'open' ? 0 : 1);
        expect(close).toHaveBeenCalledOnce();
        expect(mocks.runWorker).not.toHaveBeenCalled();
      } finally {
        release();
        await task;
        vi.useRealTimers();
      }
    }
  );

  it('uses the remaining task budget for the worker and rejects a late identity probe', async () => {
    await prepareBackgroundDelivery('nodeseek');
    vi.useFakeTimers();
    const { promise: blocked, resolve: release } = Promise.withResolvers<void>();
    mocks.loadReaderSettings.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40_000));
      return {};
    });
    mocks.probeAccess.mockImplementationOnce(async () => {
      await blocked;
      return { fetcher: unexpectedFetch, identityKey: 'nodeseek:7', userId: '7' };
    });
    let result: unknown = 'pending';
    const task = runTask().then((value) => {
      result = value;
    });
    try {
      await vi.advanceTimersByTimeAsync(49_999);
      expect(mocks.probeAccess).toHaveBeenCalledOnce();
      expect(result).toBe('pending');
      await vi.advanceTimersByTimeAsync(1);
      expect(result).toBe('failed');
      expect(mocks.probeAccess.mock.calls[0]?.[1].aborted).toBe(true);
    } finally {
      release();
      await task;
      vi.useRealTimers();
    }
    expectNoCalls(delivery);
  });
  it('loads preferences for each invocation and rechecks them through the worker current-source gate', async () => {
    mocks.loadReaderSettings
      .mockResolvedValueOnce({
        contentSources: [
          { source: 'nodeseek', enabled: true },
          { source: 'linuxdo', enabled: false }
        ]
      })
      .mockResolvedValueOnce({ contentSources: [{ source: 'nodeseek', enabled: false }] })
      .mockResolvedValueOnce({ contentSources: [{ source: 'linuxdo', enabled: true }] });

    mocks.runWorker.mockImplementationOnce(async (dependencies) => {
      expect(await dependencies.sourceAllowed('nodeseek')).toBe(false);
      return { status: 'success', delivered: 0, failedSources: 0 };
    });
    await expect(runTask()).resolves.toBe('success');
    const firstDependencies = mocks.runWorker.mock.calls[0]![0];
    expect(firstDependencies.sources).toEqual(['nodeseek', 'yaohuo']);
    await firstDependencies.system.dismissDigest('wz-message-nodeseek-nodeseek%3A7-a');
    expect(mocks.dismissExact).toHaveBeenCalledWith('wz-message-nodeseek-nodeseek%3A7-a');
    expect(mocks.dismissBroad).not.toHaveBeenCalled();
    await firstDependencies.system.reconcileDigests('nodeseek', 'nodeseek:7', 'wz-message-nodeseek-nodeseek%3A7-a');
    expect(mocks.reconcile).toHaveBeenCalledWith('nodeseek', 'nodeseek:7', 'wz-message-nodeseek-nodeseek%3A7-a');

    await expect(runTask()).resolves.toBe('success');
    expect(mocks.runWorker.mock.calls[1]![0].sources).toEqual(['linuxdo', 'nodeseek', 'yaohuo']);
    expect(mocks.loadReaderSettings).toHaveBeenCalledTimes(3);
    expect(withReaderSettings).toHaveBeenCalledTimes(2);
  });
});

async function prepareBackgroundDelivery(source: NotificationSource) {
  const worker = await vi.importActual<typeof import('@/platform/notifications/notificationWorker')>(
    '@/platform/notifications/notificationWorker'
  );
  mocks.runWorker.mockImplementation(worker.runNotificationBackgroundWorker);
  mocks.loadReaderSettings.mockResolvedValue({});
  const snapshot: AccountSessionSnapshot = {
    site: source,
    status: 'logged-in',
    cookieSummary: [],
    isVerifying: false,
    identityTrust: 'confirmed',
    currentUser: { source, id: '7', username: 'fixture-user', url: sourceCatalog[source].baseUrl }
  };
  await saveAccountSessionSnapshot(snapshot);
  const state = defaultNotificationState();
  state.globalEnabled = true;
  state.sources[source] = {
    intentEnabled: true,
    identityKey: `${source}:7`,
    baselineReady: true,
    deliveredIds: ['previous']
  };
  await saveNotificationState(state);
  mocks.probeAccess.mockResolvedValue({ fetcher: unexpectedFetch, identityKey: `${source}:7`, userId: '7' });
  mocks.listPage.mockResolvedValue(
    completeNotificationPage([
      informationNotification({
        source,
        id: 'new-reply',
        actor: { name: 'fixture-actor' },
        title: 'fixture-reply',
        unread: true
      })
    ])
  );
  return snapshot;
}

describe('notification background task account handoff', () => {
  it('rechecks NodeSeek lists after 30 minutes even if the unread count stays zero', async () => {
    await prepareBackgroundDelivery('nodeseek');
    mocks.listPage.mockResolvedValueOnce(completeNotificationPage([]));
    await runTask();
    await runTask();
    expect(mocks.listPage).toHaveBeenCalledOnce();
    expect(mocks.presentDigest).not.toHaveBeenCalled();
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 30 * 60_000);
    try {
      await runTask();
      expect(mocks.presentDigest).toHaveBeenCalledOnce();
    } finally {
      now.mockRestore();
    }
  });

  it('stops at verification, preserves the last full background check and falls back on network errors', async () => {
    await prepareBackgroundDelivery('nodeseek');
    const status = async () => (await loadNotificationState()).sources.nodeseek.backgroundCheck;
    mocks.listPage.mockResolvedValueOnce(completeNotificationPage([]));
    await runTask();
    const first = await status();
    mocks.readUnreadSnapshot.mockRejectedValueOnce(Object.assign(new Error(), { verificationRequired: true }));
    await runTask();
    expect(mocks.listPage).toHaveBeenCalledOnce();
    expect(mocks.presentDigest).not.toHaveBeenCalled();
    await recordNotificationSnapshot('nodeseek', 'nodeseek:7', 0, '2030-01-01T00:00:00Z');
    expect(await status()).toEqual({ at: expect.any(String), outcome: 'verification', lastSuccessAt: first!.at });
    mocks.readUnreadSnapshot.mockRejectedValueOnce(new TypeError('Network request failed'));
    await runTask();
    expect(await status()).toEqual({ at: expect.any(String), outcome: 'success' });
    expect(mocks.presentDigest).toHaveBeenCalledOnce();
  });

  it('records a network failure without changing existing delivery progress', async () => {
    await prepareBackgroundDelivery('yaohuo');
    mocks.probeAccess.mockRejectedValueOnce(new TypeError('Network request failed'));
    await runTask();
    const row = (await loadNotificationState()).sources.yaohuo;
    expect(row.backgroundCheck).toEqual({ at: expect.any(String), outcome: 'network' });
    expect(row.deliveredIds).toEqual(['previous']);
  });

  it('reports a different remote account without checking its messages', async () => {
    await prepareBackgroundDelivery('linuxdo');
    mocks.probeAccess.mockResolvedValueOnce({ fetcher: unexpectedFetch, identityKey: 'linuxdo:8', userId: '8' });
    await runTask();
    const row = (await loadNotificationState()).sources.linuxdo;
    expect(row.backgroundCheck?.outcome).toBe('login');
    expect(row.identityKey).toBe('linuxdo:7');
    expectNoCalls(delivery);
  });

  it('pauses headless reads during foreground disable cleanup and rebuilds a silent baseline afterwards', async () => {
    await prepareBackgroundDelivery('nodeseek');
    const release = Promise.withResolvers<void>();
    notificationSourceLifecycles.markCleaning(['nodeseek']);
    const { operation } = notificationSourceLifecycles.runCleanup('nodeseek', async () => {
      await release.promise;
      await clearNotificationSourceForContentDisable('nodeseek', { identityKey: 'nodeseek:7', deliveryGeneration: 0 });
    });
    try {
      await expect(runTask()).resolves.toBe('success');
      expectNoCalls({ probeAccess: mocks.probeAccess, listPage: mocks.listPage });
      expect((await loadNotificationState()).sources.nodeseek.deliveredIds).toEqual(['previous']);
    } finally {
      release.resolve();
      await operation;
    }
    await expect(runTask()).resolves.toBe('success');
    expect(mocks.listPage).toHaveBeenCalledOnce();
    expect((await loadNotificationState()).sources.nodeseek.deliveredIds).toEqual(['new-reply']);
    expect(mocks.presentDigest).not.toHaveBeenCalled();
  });

  it.each(notificationSources)(
    'probes the restored %s account before touching its digest or messages',
    async (source) => {
      await prepareBackgroundDelivery(source);
      await expectDelivery(source);
      expect(mocks.probeAccess).toHaveBeenCalledBefore(mocks.reconcile);
      expect(mocks.reconcile).toHaveBeenCalledBefore(mocks.listPage);
    }
  );

  it.each(notificationSources)(
    'preserves %s delivery state when a handoff starts during the identity probe, then resumes',
    async (source) => {
      const snapshot = await prepareBackgroundDelivery(source);
      const previous = (await loadNotificationState()).sources[source];
      mocks.probeAccess.mockImplementationOnce(async () => {
        await markAccountSessionHandoffPending(source);
        return { fetcher: unexpectedFetch, identityKey: `${source}:7`, userId: '7' };
      });
      await expect(runTask()).resolves.toBe('success');
      expectNoCalls({ reconcile: mocks.reconcile, ...delivery });
      expect((await loadNotificationState()).sources[source]).toEqual(previous);

      await saveAccountSessionSnapshot(snapshot, { isCurrent: () => true, completeHandoff: true });
      await expectDelivery(source);
    }
  );

  it.each(['missing', 'anonymous', 'mismatched', 'pending', 'logout-pending', 'invalid', 'unreadable'] as const)(
    'blocks private work without changing notification data when the stored account is %s',
    async (state) => {
      const source = 'nodeseek';
      const snapshot = await prepareBackgroundDelivery(source);
      const previous = await loadNotificationState();
      const accountKey = `account-session.v1.${source}`;
      if (state === 'missing') mocks.storage.delete(accountKey);
      if (state === 'anonymous') {
        await saveAccountSessionSnapshot(testAccountSnapshot(source, 'none'));
      }
      if (state === 'mismatched') {
        await saveAccountSessionSnapshot({ ...snapshot, currentUser: { ...snapshot.currentUser!, id: '8' } });
      }
      if (state === 'pending') await markAccountSessionHandoffPending(source);
      if (state === 'logout-pending') await saveAccountSessionSnapshot({ ...snapshot, logoutPending: true });
      if (state === 'invalid') mocks.storage.set(accountKey, '{');
      if (state === 'unreadable') {
        vi.mocked(AsyncStorage.getItem).mockImplementation(async (key) => {
          if (key === accountKey) throw new Error('storage unavailable');
          return mocks.storage.get(key) ?? null;
        });
      }

      await expect(runTask()).resolves.toBe('success');
      expectNoCalls({ probeAccess: mocks.probeAccess, ...delivery });
      expect(mocks.reconcile).not.toHaveBeenCalled();
      expect(await loadNotificationState()).toEqual(previous);
    }
  );
});
