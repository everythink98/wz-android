import { unexpectedFetch } from '../../../tests/helpers/unexpectedFetch';
import { captureDiagnosticEvents } from '../../../tests/helpers/diagnosticEvents';
import { assert, describe, expect, it, vi } from 'vitest';

import { beginDiagnosticTrace, finishDiagnosticTrace, setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
import { annotateSourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import type { ForumNotification, NotificationPage } from '@/domain/notifications/models';
import {
  buildSourceNotificationDigest,
  runNotificationBackgroundWorker,
  type NotificationWorkerDependencies
} from './notificationWorker';
import {
  clearNotificationSourceForContentDisable,
  defaultNotificationState,
  loadNotificationState,
  notificationWorkerStore,
  recordNotificationDelivery,
  recordNotificationSnapshot,
  resetNotificationSourceIdentity,
  type NotificationState
} from './notificationStore';
import { informationNotification, completeNotificationPage } from '../../../tests/helpers/notificationFixtures';
import { expectCalledOnce, expectNoCalls } from '../../../tests/unit/checks';

const persistence = vi.hoisted(() => ({ state: undefined as NotificationState | undefined }));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: async () => (persistence.state ? JSON.stringify(persistence.state) : null),
    setItem: async (_key: string, value: string) => Object.assign(persistence.state!, JSON.parse(value))
  }
}));

const permissionGranted = async () => true;
const dismissDigest = async () => undefined;
const reconcileDigests = async () => undefined;
const sourceAllowed = async () => true;
const clearForContentDisable = async () => undefined;

function unreadReply(id: string, name = '甲', title = '不进入摘要') {
  return informationNotification({ source: 'nodeseek', id, kind: 'reply', actor: { name }, title, unread: true });
}

async function unreadNodeSeekReplyPage(): Promise<NotificationPage> {
  return completeNotificationPage([unreadReply('new')]);
}

async function nodeSeekWorkerAccess() {
  return { fetcher: unexpectedFetch, identityKey: 'nodeseek:7', userId: '7' };
}

function enabledNodeSeekState(overrides: Partial<NotificationState['sources']['nodeseek']> = {}) {
  const state = defaultNotificationState();
  state.globalEnabled = true;
  state.sources.nodeseek = {
    ...state.sources.nodeseek,
    intentEnabled: true,
    identityKey: 'nodeseek:7',
    ...overrides
  };
  return state;
}

function nodeSeekStateWithDigest() {
  return enabledNodeSeekState({
    baselineReady: true,
    deliveredIds: ['old'],
    notificationIdentifier: 'existing-digest'
  });
}

function testRecord(state: NotificationState) {
  persistence.state = state;
  return recordNotificationDelivery;
}

type Worker = NotificationWorkerDependencies;

type WorkerOptions = Partial<
  Omit<Worker, 'network' | 'store' | 'system'> &
    Worker['network'] &
    Pick<Worker['store'], 'record' | 'clearForContentDisable'> &
    Pick<Worker['system'], 'presentDigest' | 'permissionGranted' | 'reconcileDigests' | 'dismissDigest'>
>;

function runWorker(state: NotificationState | Worker['store']['load'], overrides: WorkerOptions) {
  const {
    restoreProxy = async () => undefined,
    probeAccess = nodeSeekWorkerAccess,
    listPage = unreadNodeSeekReplyPage,
    record = vi.fn(),
    clearForContentDisable: clear = clearForContentDisable,
    permissionGranted: permission = permissionGranted,
    reconcileDigests: reconcile = reconcileDigests,
    presentDigest = vi.fn(),
    dismissDigest: dismiss = dismissDigest,
    ...options
  } = overrides;
  return runNotificationBackgroundWorker({
    sources: ['nodeseek'],
    sourceAllowed,
    privateAccessAllowed: () => true,
    ...options,
    network: { restoreProxy, probeAccess, listPage },
    store: { load: typeof state === 'function' ? state : async () => state, record, clearForContentDisable: clear },
    system: { permissionGranted: permission, reconcileDigests: reconcile, presentDigest, dismissDigest: dismiss }
  });
}

async function expectDeadline(operation: ReturnType<typeof runWorker>) {
  await new Promise((resolve) => setTimeout(resolve, 15));
  expect(await operation).toMatchObject({ status: 'failed', reason: 'deadline' });
}

describe('background notification digest', () => {
  it.each(['failure', 'partial'] as const)(
    'rejects parser %s for delivery while preserving safe diagnostics at every level',
    async (outcome) => {
      const state = enabledNodeSeekState({ identityKey: 'nodeseek:PRIVATE_USER', baselineReady: true });
      const recordedEvents = captureDiagnosticEvents();
      try {
        const parentTrace = beginDiagnosticTrace('app', 'notification-background-task');
        const result = await runWorker(state, {
          parentTrace,
          probeAccess: async () => ({
            fetcher: unexpectedFetch,
            identityKey: 'nodeseek:PRIVATE_USER',
            userId: 'PRIVATE_USER'
          }),
          listPage: async () =>
            annotateSourceDiagnosticSummary(
              { quality: outcome === 'failure' ? 'invalid' : 'partial', items: [], cursor: null, hasMore: false },
              {
                parserVariant: 'nodeseek-notifications',
                candidateCount: outcome === 'failure' ? 1 : 0,
                hasDegradation: true
              }
            ),
          record: testRecord(state)
        });
        expect(result).toEqual({ status: 'success', delivered: 0, failedSources: 1, timedOut: false });
        finishDiagnosticTrace(parentTrace, 'success');
      } finally {
        setDiagnosticWriter(null);
      }
      const finishes = recordedEvents.filter((event) => event.phase === 'finish');
      for (const operation of ['notification-delivery', 'notification-worker', 'notification-background-task']) {
        expect(finishes.filter((event) => event.operation === operation)).toEqual([
          expect.objectContaining({
            outcome: operation === 'notification-delivery' ? 'failure' : outcome,
            reason: outcome === 'failure' ? 'parse_empty' : 'invalid_response'
          })
        ]);
      }
      expect(JSON.stringify(recordedEvents)).not.toContain('PRIVATE_');
    }
  );

  it('keeps the original delivery failure and failed compensation in separate safe stages', async () => {
    const state = enabledNodeSeekState({
      identityKey: 'nodeseek:PRIVATE_USER',
      baselineReady: true,
      notificationIdentifier: 'PRIVATE_PREVIOUS'
    });
    const item: ForumNotification = informationNotification({
      source: 'nodeseek',
      id: 'PRIVATE_ID',
      actor: { name: 'PRIVATE_ACTOR' },
      title: 'PRIVATE_TITLE',
      unread: true
    });
    const record = testRecord(state);
    const events = captureDiagnosticEvents();
    try {
      const result = await runWorker(state, {
        probeAccess: async () => ({
          fetcher: unexpectedFetch,
          identityKey: 'nodeseek:PRIVATE_USER',
          userId: 'PRIVATE_USER'
        }),
        listPage: async () => completeNotificationPage([item]),
        record: async (...args) => ({
          ...(await record(...args)),
          rollback: async () => {
            throw new Error('storage PRIVATE_ROLLBACK');
          }
        }),
        presentDigest: async (_source, _digest, identifier) => identifier,
        dismissDigest: async () => {
          throw new Error('network PRIVATE_DISMISS');
        }
      });
      expect(result).toMatchObject({ failedSources: 1 });
    } finally {
      setDiagnosticWriter(null);
    }
    const round = events.find((event) => event.operation === 'notification-worker' && event.phase === 'intent');
    assert.exists(round, 'Expected a notification-worker intent');
    expect(events).toContainEqual(
      expect.objectContaining({ operation: 'notification-delivery', phase: 'intent', parentTraceId: round.traceId })
    );
    expect(events).toContainEqual(expect.objectContaining({ phase: 'apply', state: 'present', result: 'success' }));
    expect(events).toContainEqual(expect.objectContaining({ phase: 'persist', result: 'success' }));
    expect(events).toContainEqual(
      expect.objectContaining({ phase: 'apply', state: 'dismiss-previous', result: 'failure', reason: 'network_error' })
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        phase: 'rollback',
        state: 'rollback-delivery',
        result: 'failure',
        reason: 'storage_error'
      })
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        operation: 'notification-worker',
        phase: 'finish',
        outcome: 'partial',
        failedSources: 1
      })
    );
    expect(JSON.stringify(events)).not.toContain('PRIVATE_');
  });

  it.each(['permission-check', 'global-disabled', 'no-enabled-sources', 'state-load'] as const)(
    'records the worker exit at %s before any source probe',
    async (expectedState) => {
      const state = defaultNotificationState();
      state.globalEnabled = expectedState !== 'global-disabled';
      const probeAccess = vi.fn();
      const recordedEvents = captureDiagnosticEvents();
      try {
        const run = runWorker(
          async () => {
            if (expectedState === 'state-load') throw new Error('storage unavailable');
            return state;
          },
          { probeAccess, listPage: vi.fn(), permissionGranted: async () => expectedState !== 'permission-check' }
        );
        if (expectedState === 'state-load') await expect(run).rejects.toThrow('storage unavailable');
        else await run;
      } finally {
        setDiagnosticWriter(null);
      }
      expect(probeAccess).not.toHaveBeenCalled();
      const finishes = recordedEvents.filter(
        (event) => event.operation === 'notification-worker' && event.phase === 'finish'
      );
      expect(finishes).toHaveLength(1);
      expect(finishes[0]).toMatchObject({
        state: expectedState,
        outcome: expectedState === 'state-load' ? 'failure' : expectedState === 'permission-check' ? 'blocked' : 'noop'
      });
    }
  );
  it('chooses the latest actor without reordering input or repeatedly reading dates in comparisons', () => {
    let reads = 0;
    const items: ForumNotification[] = Array.from({ length: 60 }, (_, index) => {
      const minute = (index * 17) % 60;
      return {
        source: 'nodeseek',
        id: String(minute),
        kind: 'reply',
        actor: { name: `作者${minute}` },
        title: '主题',
        get createdAt() {
          reads++;
          return new Date(Date.UTC(2026, 8, 5, 0, minute)).toISOString();
        },
        unread: true,
        target: { type: 'information' }
      };
    });
    const originalOrder = items.map((item) => item.id);
    expect(buildSourceNotificationDigest('nodeseek', items).body).toBe('作者59发表了回复，另有 59 条新互动');
    expect(items.map((item) => item.id)).toEqual(originalOrder);
    expect(reads).toBe(items.length);
  });

  it.each([
    { times: [null, null], actor: '作者0' },
    { times: [null, '2026-09-05T00:00:00Z'], actor: '作者1' },
    { times: ['2026-09-05T00:00:00Z', '2026-09-05T00:00:00Z'], actor: '作者0' },
    { times: ['invalid', '2026-09-05T00:00:00Z'], actor: '作者0' },
    { times: ['2026-09-05T00:00:00Z', 'invalid', '2026-09-05T00:00:01Z'], actor: '作者0' }
  ])('preserves timestamp ordering for $times', ({ times, actor }) => {
    const items: ForumNotification[] = times.map((createdAt, index) =>
      informationNotification({
        source: 'nodeseek',
        id: String(index),
        actor: { name: `作者${index}` },
        title: '主题',
        createdAt,
        unread: true
      })
    );

    expect(buildSourceNotificationDigest('nodeseek', items).body).toBe(
      `${actor}发表了回复，另有 ${times.length - 1} 条新互动`
    );
    expect(() => buildSourceNotificationDigest('nodeseek', [])).toThrow('没有可投递的新消息');
  });

  it('uses only the source, actor, action, and count without leaking message content', () => {
    const sensitiveItem = {
      source: 'nodeseek' as const,
      id: '1',
      kind: 'reply' as const,
      actor: { name: '张三' },
      title: 'TITLE_SENTINEL',
      preview: 'PREVIEW_SENTINEL',
      body: 'BODY_SENTINEL',
      token: 'TOKEN_SENTINEL',
      cookie: 'COOKIE_SENTINEL',
      createdAt: '2026-08-03T02:00:00Z',
      unread: true,
      target: { type: 'information' as const }
    };
    const digest = buildSourceNotificationDigest('nodeseek', [
      sensitiveItem,
      informationNotification({
        source: 'nodeseek',
        id: '2',
        kind: 'mention',
        actor: { name: '李四' },
        title: '另一个标题',
        preview: '另一个正文',
        createdAt: '2026-08-03T01:00:00Z',
        unread: true
      })
    ]);

    expect(digest).toEqual({
      title: 'NodeSeek',
      body: '张三发表了回复，另有 1 条新互动',
      data: { source: 'nodeseek' }
    });
    const serialized = JSON.stringify(digest);
    for (const sentinel of [
      'TITLE_SENTINEL',
      'PREVIEW_SENTINEL',
      'BODY_SENTINEL',
      'TOKEN_SENTINEL',
      'COOKIE_SENTINEL'
    ]) {
      expect(serialized).not.toContain(sentinel);
    }
  });

  it('fails closed before account probes when proxy restoration fails', async () => {
    const probeAccess = vi.fn();
    const listPage = vi.fn();
    const presentDigest = vi.fn();

    const recordedEvents = captureDiagnosticEvents();
    const result = await runWorker(async () => defaultNotificationState(), {
      restoreProxy: async () => {
        throw new Error('proxy unavailable');
      },
      probeAccess,
      listPage,
      presentDigest
    }).finally(() => setDiagnosticWriter(null));

    expect(result).toMatchObject({ status: 'failed', reason: 'proxy' });
    expectNoCalls({ probeAccess, listPage, presentDigest });
    expect(recordedEvents).toContainEqual(
      expect.objectContaining({
        operation: 'notification-worker',
        phase: 'finish',
        outcome: 'failure',
        state: 'proxy-restore'
      })
    );
  });

  it('stops before account probes when the OS notification permission has been revoked', async () => {
    const state = enabledNodeSeekState({ baselineReady: true });
    const probeAccess = vi.fn();
    const listPage = vi.fn();
    const presentDigest = vi.fn();

    const result = await runWorker(state, {
      probeAccess,
      listPage,
      permissionGranted: async () => false,
      presentDigest
    });

    expect(result).toEqual({ status: 'success', delivered: 0, failedSources: 0, timedOut: false });
    expectNoCalls({ probeAccess, listPage, presentDigest });
  });

  it('does not fall back to stored notification intents when the explicit source allowlist is empty', async () => {
    const state = enabledNodeSeekState();
    const probeAccess = vi.fn();

    await runWorker(state, { sources: [], probeAccess, listPage: vi.fn() });

    expect(probeAccess).not.toHaveBeenCalled();
  });

  it.each([false, null])('does not probe a source without trusted permission (%s)', async (allowed) => {
    const state = enabledNodeSeekState();
    const probeAccess = vi.fn();

    const result = await runWorker(state, {
      sourceAllowed: async () => allowed,
      probeAccess,
      listPage: vi.fn()
    });

    expect(result).toEqual({ status: 'success', delivered: 0, failedSources: 0, timedOut: false });
    expect(probeAccess).not.toHaveBeenCalled();
  });

  it('does not list notifications when a content source is disabled during its account probe', async () => {
    const state = enabledNodeSeekState();
    let allowed = true;
    const listPage = vi.fn();

    await runWorker(state, {
      sourceAllowed: async () => allowed,
      probeAccess: async () => {
        allowed = false;
        return { fetcher: unexpectedFetch, identityKey: 'nodeseek:7', userId: '7' };
      },
      listPage
    });

    expect(listPage).not.toHaveBeenCalled();
  });

  it.each([
    { flow: 'background', allowed: true },
    { flow: 'foreground', allowed: true },
    { flow: 'background', allowed: false },
    { flow: 'foreground', allowed: false }
  ] as const)(
    'uses only the $flow notification input when access after probing is $allowed',
    async ({ flow, allowed }) => {
      const state = enabledNodeSeekState({ baselineReady: true, deliveredIds: ['old'] });
      let accessCurrent = true;
      const foregroundRows = vi.fn(() => []);
      const listPage = vi.fn(async () => completeNotificationPage());
      const record = vi.fn(testRecord(state));
      const clearForContentDisable = vi.fn();

      const result = await runWorker(state, {
        privateAccessAllowed: () => accessCurrent,
        probeAccess: async () => {
          accessCurrent = allowed;
          return nodeSeekWorkerAccess();
        },
        listPage,
        flow,
        foregroundRows: flow === 'foreground' ? foregroundRows : undefined,
        clearForContentDisable,
        record
      });

      expect(result).toMatchObject({ status: 'success', failedSources: 0, delivered: 0 });
      expect(accessCurrent).toBe(allowed);
      expect(foregroundRows).toHaveBeenCalledTimes(allowed && flow === 'foreground' ? 1 : 0);
      expect(listPage).toHaveBeenCalledTimes(allowed && flow === 'background' ? 1 : 0);
      expect(record).toHaveBeenCalledTimes(allowed ? 1 : 0);
      expect(clearForContentDisable).not.toHaveBeenCalled();
      expect(state.sources.nodeseek.deliveredIds).toEqual(['old']);
    }
  );

  it('does not record notifications when a content source is disabled during its list request', async () => {
    const state = enabledNodeSeekState();
    let allowed = true;
    const record = vi.fn();

    await runWorker(state, {
      sourceAllowed: async () => allowed,
      listPage: async () => {
        allowed = false;
        return completeNotificationPage();
      },
      record
    });

    expect(record).not.toHaveBeenCalled();
  });

  it.each([
    { change: 'the source is disabled', enabled: false, patch: {} },
    { change: 'the account changes', enabled: true, patch: { identityKey: 'nodeseek:8' } },
    { change: 'the delivery generation changes', enabled: true, patch: { deliveryGeneration: 1 } }
  ])('[worker] stops a multi-request adapter before its next transport when $change', async ({ enabled, patch }) => {
    const state = enabledNodeSeekState();
    const record = vi.fn(testRecord(state));
    let allowed = true;
    const transport = vi.fn(async (input: string) => {
      if (input === '/first') {
        allowed = enabled;
        Object.assign(state.sources.nodeseek, patch);
      }
      return new Response('{}', { status: 200 });
    });

    const result = await runNotificationBackgroundWorker({
      privateAccessAllowed: () => true,
      sources: ['nodeseek'],
      sourceAllowed: async () => allowed,
      network: {
        restoreProxy: async () => undefined,
        probeAccess: async () => ({ fetcher: transport, identityKey: 'nodeseek:7', userId: '7' }),
        listPage: async (_source, access) => {
          await access.fetcher!('/first');
          await access.fetcher!('/second');
          return completeNotificationPage();
        }
      },
      store: { ...notificationWorkerStore, record },
      system: { permissionGranted, reconcileDigests, presentDigest: vi.fn(), dismissDigest }
    });

    expect(result).toEqual({ status: 'success', delivered: 0, failedSources: 0, timedOut: false });
    expect(transport.mock.calls.map(([input]) => input)).toEqual(['/first']);
    expect(record).not.toHaveBeenCalled();
  });

  it('rechecks the current content-source allowlist immediately before recording', async () => {
    const state = enabledNodeSeekState();
    let allowed = true;
    const persist = testRecord(state);
    const record = vi.fn((...args: Parameters<typeof persist>) => {
      allowed = false;
      return persist(...args);
    });

    const result = await runWorker(state, {
      sourceAllowed: () => allowed,
      listPage: async () => completeNotificationPage(),
      record
    });

    expect(record).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ status: 'success', failedSources: 0, delivered: 0 });
    expect(state.sources.nodeseek.baselineReady).toBe(false);
    expect(state.sources.nodeseek.lastSuccessAt).toBeUndefined();
  });

  it('rolls back the compound commit when a content source is disabled during the store write', async () => {
    const state = enabledNodeSeekState({ baselineReady: true, deliveredIds: ['old'] });
    let allowed = true;
    const rollback = vi.fn(async () => undefined);
    const atomicRecord = testRecord(state);
    const presentDigest = vi.fn(async (_source, _digest, identifier) => identifier);
    const dismiss = vi.fn(async () => undefined);

    await runWorker(state, {
      sourceAllowed: async () => allowed,
      record: async (...args: Parameters<typeof atomicRecord>) => {
        const recorded = await atomicRecord(...args);
        allowed = false;
        return { ...recorded, rollback };
      },
      presentDigest,
      dismissDigest: dismiss
    });

    expectCalledOnce({ rollback, presentDigest });
    expect(dismiss).toHaveBeenCalledWith('wz-message-nodeseek-nodeseek%3A7-a');
  });

  it('retracts a digest when a content source is disabled after the compound commit', async () => {
    const state = enabledNodeSeekState({ baselineReady: true, deliveredIds: ['old'] });
    let allowed = true;
    let recorded = false;
    const rollback = vi.fn(async () => undefined);
    const atomicRecord = testRecord(state);
    const presentDigest = vi.fn(async (_source, _digest, identifier) => identifier);
    const dismiss = vi.fn(async () => undefined);

    await runWorker(
      async () => {
        if (recorded) allowed = false;
        return state;
      },
      {
        sourceAllowed: async () => allowed,
        record: async (...args) => {
          const result = await atomicRecord(...args);
          recorded = true;
          return { ...result, rollback };
        },
        presentDigest,
        dismissDigest: dismiss
      }
    );

    expectCalledOnce({ rollback, presentDigest });
    expect(dismiss).toHaveBeenCalledWith('wz-message-nodeseek-nodeseek%3A7-a');
  });

  it('dismisses and rolls back a digest when its content source is disabled while Android presents it', async () => {
    const state = enabledNodeSeekState({ baselineReady: true, deliveredIds: ['old'] });
    let allowed = true;
    const record = vi.fn(testRecord(state));
    const dismiss = vi.fn(async () => undefined);

    await runWorker(state, {
      sourceAllowed: async () => allowed,
      record,
      presentDigest: async () => {
        allowed = false;
        return 'android-id';
      },
      dismissDigest: dismiss
    });

    expect(dismiss).toHaveBeenCalledWith('android-id');
    expect(record).not.toHaveBeenCalled();
  });

  it('rolls back a pending digest without clearing the prior one when settings become unavailable', async () => {
    const state = nodeSeekStateWithDigest();
    const persist = testRecord(state);
    let allowed: boolean | null = true;
    const clear = vi.fn();
    const dismiss = vi.fn(async () => undefined);
    const outcome = await runWorker(state, {
      sourceAllowed: () => allowed,
      record: async (...args) => {
        const saved = await persist(...args);
        allowed = null;
        return saved;
      },
      presentDigest: async () => 'temporary-digest',
      dismissDigest: dismiss,
      clearForContentDisable: clear
    });
    expect(outcome).toMatchObject({ delivered: 0, failedSources: 0 });
    expect(dismiss).toHaveBeenCalledWith('temporary-digest');
    expect(clear).not.toHaveBeenCalled();
    expect((await loadNotificationState()).sources.nodeseek).toMatchObject({
      deliveredIds: ['old'],
      notificationIdentifier: 'existing-digest'
    });
  });

  it('clears a digest written back after the content source was disabled during identifier persistence', async () => {
    const state = enabledNodeSeekState({ baselineReady: true, deliveredIds: ['old'] });
    let allowed = true;
    const identifierStarted = Promise.withResolvers<void>();
    const identifierFinished = Promise.withResolvers<void>();
    const rollback = vi.fn(async () => undefined);
    const dismiss = vi.fn(async () => undefined);
    const atomicRecord = testRecord(state);
    const clearForContentDisable = vi.fn(async () => {
      state.sources.nodeseek = {
        intentEnabled: true,
        identityKey: 'nodeseek:7',
        baselineReady: false,
        deliveredIds: []
      };
    });

    const operation = runWorker(state, {
      sourceAllowed: async () => allowed,
      record: async (...args) => {
        identifierStarted.resolve();
        await identifierFinished.promise;
        const recorded = await atomicRecord(...args);
        return { ...recorded, rollback };
      },
      clearForContentDisable,
      presentDigest: async () => 'android-id',
      dismissDigest: dismiss
    });

    await identifierStarted.promise;
    allowed = false;
    identifierFinished.resolve();

    await expect(operation).resolves.toMatchObject({ delivered: 0, failedSources: 0 });
    expect(dismiss).toHaveBeenCalledWith('android-id');
    expect(rollback).toHaveBeenCalledTimes(1);
    expect(clearForContentDisable).toHaveBeenCalledWith(
      'nodeseek',
      expect.objectContaining({ identityKey: 'nodeseek:7' })
    );
    expect(state.sources.nodeseek.notificationIdentifier).toBeUndefined();
  });

  it.each(['same', 'replacement'] as const)(
    'preserves the %s identity state after a retired worker finishes disabled cleanup',
    async (account) => {
      const state = enabledNodeSeekState({ baselineReady: true, deliveredIds: ['old'] });
      const record = testRecord(state);
      let allowed = true;
      const dismissStarted = Promise.withResolvers<void>();
      const finishDismiss = Promise.withResolvers<void>();
      const readPage = async (id: string) => {
        const page = await unreadNodeSeekReplyPage();
        return { ...page, items: page.items.map((item) => ({ ...item, id })) };
      };
      const options: WorkerOptions = {
        sourceAllowed: async () => allowed,
        listPage: () => readPage('first-new'),
        record,
        clearForContentDisable: clearNotificationSourceForContentDisable,
        presentDigest: async (_source, _digest, identifier) => identifier
      };
      const retired = runWorker(loadNotificationState, {
        ...options,
        record: async (...args) => {
          const receipt = await record(...args);
          allowed = false;
          return receipt;
        },
        dismissDigest: async (identifier) => {
          expect(identifier).toBe('wz-message-nodeseek-nodeseek%3A7-a');
          dismissStarted.resolve();
          await finishDismiss.promise;
        }
      });
      try {
        await dismissStarted.promise;
        allowed = true;
        const identityKey = account === 'same' ? 'nodeseek:7' : 'nodeseek:8';
        if (account === 'replacement') await resetNotificationSourceIdentity('nodeseek', identityKey);
        await recordNotificationSnapshot('nodeseek', identityKey, 5, '2026-06-01T00:00:00Z');
        if (account === 'replacement') {
          const probeAccess = async () => ({ fetcher: unexpectedFetch, identityKey, userId: '8' });
          expect((await runWorker(loadNotificationState, { ...options, probeAccess })).delivered).toBe(0);
          const replacement = await runWorker(loadNotificationState, {
            ...options,
            probeAccess,
            listPage: () => readPage('replacement-new')
          });
          expect(replacement.delivered).toBe(1);
        }
        const beforeDismiss = (await loadNotificationState()).sources.nodeseek;
        expect(beforeDismiss).toMatchObject({ identityKey, unreadCount: 5, baselineReady: true });
        if (account === 'replacement') {
          expect(beforeDismiss.notificationIdentifier).toBe('wz-message-nodeseek-nodeseek%3A8-a');
        }
        finishDismiss.resolve();
        await retired;
        expect((await loadNotificationState()).sources.nodeseek).toEqual(beforeDismiss);
      } finally {
        finishDismiss.resolve();
        await retired;
      }
    }
  );

  it.each(['proxy', 'initial storage'] as const)(
    'returns at the wall-clock deadline even when %s never settles',
    async (stage) => {
      const result = await Promise.race([
        runWorker(() => new Promise(() => undefined), {
          deadlineMs: 5,
          restoreProxy: () => (stage === 'proxy' ? new Promise<void>(() => undefined) : Promise.resolve()),
          probeAccess: vi.fn(),
          listPage: vi.fn()
        }),
        new Promise<{ status: 'test-timeout' }>((resolve) => setTimeout(() => resolve({ status: 'test-timeout' }), 100))
      ]);

      expect(result).toMatchObject({ status: 'failed', reason: 'deadline' });
    }
  );

  it('does not read or notify when the direct account probe does not match the saved identity', async () => {
    const state = enabledNodeSeekState({ baselineReady: true });
    const listPage = vi.fn();
    const record = vi.fn();
    const presentDigest = vi.fn();

    const result = await runWorker(state, {
      probeAccess: async () => ({ fetcher: unexpectedFetch, identityKey: 'nodeseek:8', userId: '8' }),
      listPage,
      record,
      presentDigest
    });

    expect(result).toEqual({ status: 'success', delivered: 0, failedSources: 0, timedOut: false });
    expectNoCalls({ listPage, record, presentDigest });
  });

  it.each([
    [
      '全局通知意图关闭',
      (state: ReturnType<typeof defaultNotificationState>) => {
        state.globalEnabled = false;
      }
    ],
    [
      '来源通知意图关闭',
      (state: ReturnType<typeof defaultNotificationState>) => {
        state.sources.nodeseek = { ...state.sources.nodeseek, intentEnabled: false };
      }
    ],
    [
      '账号身份切换',
      (state: ReturnType<typeof defaultNotificationState>) => {
        state.sources.nodeseek = { ...state.sources.nodeseek, identityKey: 'nodeseek:8' };
      }
    ]
  ])('stops before private list when %s during the health probe', async (_name, mutate) => {
    const state = nodeSeekStateWithDigest();
    const probeStarted = Promise.withResolvers<void>();
    const probeResult = Promise.withResolvers<Awaited<ReturnType<typeof nodeSeekWorkerAccess>>>();
    const listPage = vi.fn();
    const record = vi.fn();
    const clearForContentDisable = vi.fn();
    const presentDigest = vi.fn();
    const dismissDigest = vi.fn();

    const operation = runWorker(state, {
      probeAccess: async () => {
        probeStarted.resolve();
        return probeResult.promise;
      },
      listPage,
      record,
      clearForContentDisable,
      presentDigest,
      dismissDigest
    });

    await probeStarted.promise;
    mutate(state);
    probeResult.resolve({ fetcher: unexpectedFetch, identityKey: 'nodeseek:7', userId: '7' });
    await expect(operation).resolves.toMatchObject({ delivered: 0, failedSources: 0 });

    expectNoCalls({ listPage, record, presentDigest, dismissDigest, clearForContentDisable });
    expect(state.sources.nodeseek.deliveredIds).toEqual(['old']);
    expect(state.sources.nodeseek.notificationIdentifier).toBe('existing-digest');
  });

  it.each(['missing', 'repeated'] as const)(
    'rejects a %s continuation before consuming delivery state',
    async (continuation) => {
      const state = nodeSeekStateWithDigest();
      const previous = structuredClone(state);
      const record = vi.fn(testRecord(state));
      const presentDigest = vi.fn();
      const listPage = vi.fn(async () => ({
        ...(await unreadNodeSeekReplyPage()),
        cursor: continuation === 'missing' ? null : 'page-2',
        hasMore: true
      }));

      const result = await runWorker(state, { listPage, record, presentDigest });

      expect(result).toEqual({ status: 'success', delivered: 0, failedSources: 1, timedOut: false });
      expect(listPage).toHaveBeenCalledTimes(continuation === 'missing' ? 1 : 2);
      expectNoCalls({ record, presentDigest });
      expect(state).toEqual(previous);
    }
  );

  it('stops pagination before page two when notification intent changes after page one', async () => {
    const state = enabledNodeSeekState({ baselineReady: true, deliveredIds: ['old'] });
    const record = vi.fn();
    const clearForContentDisable = vi.fn();
    const listPage = vi.fn(async () => {
      state.sources.nodeseek = { ...state.sources.nodeseek, intentEnabled: false };
      return completeNotificationPage([], 'page-2');
    });

    await runWorker(state, { listPage, record, clearForContentDisable, dismissDigest: vi.fn() });

    expect(listPage).toHaveBeenCalledTimes(1);
    expectNoCalls({ record, clearForContentDisable });
    expect(state.sources.nodeseek.deliveredIds).toEqual(['old']);
  });

  it('preserves the previous Android digest when private access changes while presenting a replacement', async () => {
    const state = nodeSeekStateWithDigest();
    let accessCurrent = true;
    const record = vi.fn(testRecord(state));
    const clearForContentDisable = vi.fn();
    const dismiss = vi.fn();
    const visibleNotifications = new Set(['existing-digest']);

    const result = await runWorker(state, {
      privateAccessAllowed: async () => accessCurrent,
      record,
      clearForContentDisable,
      presentDigest: async () => {
        visibleNotifications.add('new-digest');
        accessCurrent = false;
        return 'new-digest';
      },
      dismissDigest: async (identifier) => {
        dismiss(identifier);
        visibleNotifications.delete(identifier);
      }
    });

    expect(result).toMatchObject({ delivered: 0, failedSources: 0 });
    expect(record).not.toHaveBeenCalled();
    expect(dismiss).toHaveBeenCalledTimes(1);
    expect(dismiss).toHaveBeenCalledWith('new-digest');
    expect(dismiss).not.toHaveBeenCalledWith('existing-digest');
    expect(clearForContentDisable).not.toHaveBeenCalled();
    expect(visibleNotifications).toEqual(new Set(['existing-digest']));
    expect(state.sources.nodeseek.deliveredIds).toEqual(['old']);
    expect(state.sources.nodeseek.notificationIdentifier).toBe('existing-digest');
  });

  it('restores the previous store identifier when private access changes after identifier persistence', async () => {
    const state = nodeSeekStateWithDigest();
    let accessCurrent = true;
    const rollbackCompound = vi.fn(async () => {
      state.sources.nodeseek.deliveredIds = ['old'];
      if (state.sources.nodeseek.notificationIdentifier === 'new-digest') {
        state.sources.nodeseek.notificationIdentifier = 'existing-digest';
      }
    });
    const atomicRecord = testRecord(state);
    const visibleNotifications = new Set(['existing-digest']);

    const result = await runWorker(state, {
      privateAccessAllowed: async () => accessCurrent,
      record: async (...args) => {
        const recorded = await atomicRecord(...args);
        accessCurrent = false;
        return { ...recorded, rollback: rollbackCompound };
      },
      presentDigest: async () => {
        visibleNotifications.add('new-digest');
        return 'new-digest';
      },
      dismissDigest: async (identifier: string) => {
        visibleNotifications.delete(identifier);
      }
    });

    expect(result).toMatchObject({ delivered: 0, failedSources: 0 });
    expect(rollbackCompound).toHaveBeenCalledTimes(1);
    expect(state.sources.nodeseek.notificationIdentifier).toBe('existing-digest');
    expect(visibleNotifications).toEqual(new Set(['existing-digest']));
  });

  it.each([
    [false, true],
    [true, true],
    [true, false]
  ])(
    'keeps the current committed digest after previous dismissal fails, rollback failure=%s, permission retained=%s',
    async (rollbackFails, permissionRetained) => {
      const previousIdentifier = 'wz-message-nodeseek';
      const state = enabledNodeSeekState({
        baselineReady: true,
        deliveredIds: ['old'],
        notificationIdentifier: previousIdentifier
      });
      const rollbackCompound = vi.fn(async () => {
        canNotify = permissionRetained;
        if (rollbackFails) throw new Error('notification state unavailable');
        state.sources.nodeseek.deliveredIds = ['old'];
        state.sources.nodeseek.notificationIdentifier = previousIdentifier;
      });
      const atomicRecord = testRecord(state);
      const visibleNotifications = new Set([previousIdentifier]);
      let canNotify = true;

      const result = await runWorker(state, {
        record: async (...args) => {
          const recorded = await atomicRecord(...args);
          return { ...recorded, rollback: rollbackCompound };
        },
        permissionGranted: async () => canNotify,
        presentDigest: async (_source, _digest, identifier) => {
          visibleNotifications.add(identifier);
          return identifier;
        },
        dismissDigest: async (identifier) => {
          if (identifier === previousIdentifier) throw new Error('cancel failed');
          visibleNotifications.delete(identifier);
        }
      });

      expect(result).toMatchObject({ delivered: 0, failedSources: 1 });
      expect(rollbackCompound).toHaveBeenCalledTimes(1);
      if (!rollbackFails) {
        expect(state.sources.nodeseek.notificationIdentifier).toBe(previousIdentifier);
        expect(state.sources.nodeseek.deliveredIds).toEqual(['old']);
        expect(visibleNotifications).toEqual(new Set([previousIdentifier]));
      } else {
        const currentIdentifier = state.sources.nodeseek.notificationIdentifier!;
        expect(currentIdentifier).not.toBe(previousIdentifier);
        expect(visibleNotifications).toEqual(
          new Set(permissionRetained ? [previousIdentifier, currentIdentifier] : [previousIdentifier])
        );
      }
    }
  );

  it('isolates a failed source while delivering another source', async () => {
    const state = defaultNotificationState();
    state.globalEnabled = true;
    for (const source of ['nodeseek', 'linuxdo'] as const) {
      state.sources[source] = {
        ...state.sources[source],
        intentEnabled: true,
        identityKey: `${source}:7`,
        baselineReady: true,
        deliveredIds: ['old']
      };
    }
    const presentDigest = vi.fn(async () => 'android-id');
    const result = await runWorker(state, {
      sources: ['nodeseek', 'linuxdo'],
      probeAccess: async (source) => ({ fetcher: unexpectedFetch, identityKey: source + ':7', userId: '7' }),
      listPage: async (source) => {
        if (source === 'linuxdo') throw new Error('temporary failure');
        const mention = informationNotification({
          source,
          id: 'new',
          kind: 'mention',
          actor: { name: '甲' },
          title: '不进入摘要',
          unread: true
        });
        return completeNotificationPage([mention]);
      },
      record: testRecord(state),
      presentDigest
    });

    expect(result).toMatchObject({ status: 'success', delivered: 1, failedSources: 1, timedOut: false });
    expect(presentDigest).toHaveBeenCalledTimes(1);
  });

  it('records a failed background source without persisting the raw failure message', async () => {
    const state = enabledNodeSeekState({ baselineReady: true });
    const events = captureDiagnosticEvents();

    try {
      await runWorker(state, {
        listPage: async () => {
          throw new Error('PRIVATE_BACKGROUND_FAILURE');
        }
      });
    } finally {
      setDiagnosticWriter(null);
    }

    expect(events).toContainEqual(
      expect.objectContaining({
        area: 'source',
        operation: 'notification-delivery',
        phase: 'finish',
        outcome: 'failure',
        source: 'nodeseek'
      })
    );
    expect(JSON.stringify(events)).not.toContain('PRIVATE_BACKGROUND_FAILURE');
  });

  it('deduplicates foreground rows before checking unread status and keeps chat out of the regular digest', async () => {
    const state = enabledNodeSeekState({ baselineReady: true });
    const reply = (await unreadNodeSeekReplyPage()).items[0]!;
    const record = vi.fn(testRecord(state));
    const listPage = vi.fn();
    const presentDigest = vi.fn(async (_source, _digest, identifier) => identifier);
    const result = await runWorker(state, {
      flow: 'foreground',
      foregroundRows: () => [
        { ...reply, id: 'seen', unread: false },
        { ...reply, id: 'seen' },
        { ...reply, id: 'chat', chatNotification: true },
        { ...reply, id: 'thread', chatTargetKind: 'thread' },
        reply,
        { ...reply, actor: { name: '重复' } }
      ],
      listPage,
      record,
      presentDigest
    });
    expect(result).toMatchObject({ delivered: 1, failedSources: 0 });
    expect(listPage).not.toHaveBeenCalled();
    expect(record.mock.calls[0]?.[2]).toEqual(['new']);
    expect(presentDigest.mock.calls[0]?.[1].body).toBe('甲发表了回复');
  });

  it.each([
    { source: 'nodeseek', count: 61, lastSecond: 60, cursors: [undefined] },
    { source: 'yaohuo', count: 70, lastSecond: 70, cursors: [undefined, '2'] }
  ] as const)(
    'delivers at most the latest 60 $source items across pages',
    async ({ source, count, lastSecond, cursors }) => {
      const state = defaultNotificationState();
      state.globalEnabled = true;
      state.sources[source] = {
        ...state.sources[source],
        intentEnabled: true,
        identityKey: source + ':7',
        baselineReady: true,
        deliveredIds: ['old']
      };
      const items = Array.from({ length: count }, (_, index) =>
        informationNotification({
          source,
          id: 'new-' + index,
          actor: { name: '用户' + index },
          title: 'title-' + index,
          ...(source === 'yaohuo' ? { kind: 'private-message' as const } : { preview: 'preview-' + index }),
          createdAt: new Date(Date.UTC(2026, 7, 3, 2, 0, lastSecond - index)).toISOString(),
          unread: true
        })
      );
      const listPage = vi.fn<Worker['network']['listPage']>(async (_site, _access, _signal, cursor) => {
        if (source === 'nodeseek') return completeNotificationPage(items);
        return cursor === '2'
          ? completeNotificationPage(items.slice(35))
          : completeNotificationPage(items.slice(0, 35), '2');
      });
      const presentDigest = vi.fn<Worker['system']['presentDigest']>(async () => 'android-id');
      const record = vi.fn(testRecord(state));
      const result = await runWorker(state, {
        sources: [source],
        probeAccess: async () => ({ fetcher: unexpectedFetch, identityKey: source + ':7', userId: '7' }),
        listPage,
        record,
        presentDigest
      });
      expect(result).toEqual({ status: 'success', delivered: 60, failedSources: 0, timedOut: false });
      expect(listPage.mock.calls.map((args) => args[3])).toEqual(cursors);
      expect(record).toHaveBeenCalledOnce();
      const recordedIds = record.mock.calls[0][2];
      expect(recordedIds).toEqual(items.slice(0, 60).map((item) => item.id));
      expect(recordedIds).not.toContain('new-60');
      expect(presentDigest).toHaveBeenCalledTimes(1);
      if (source === 'nodeseek')
        expect(presentDigest.mock.calls[0][1]).toMatchObject({ body: '用户0发表了回复，另有 59 条新互动' });
    }
  );

  it('retries the same remote id after notification or identifier persistence fails', async () => {
    const state = enabledNodeSeekState({ baselineReady: true, deliveredIds: ['old'] });
    const items = [unreadReply('retry-me')];
    const presentDigest = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error('system unavailable'))
      .mockResolvedValue('android-id');
    const atomicRecord = testRecord(state);
    const record = vi.fn(atomicRecord).mockRejectedValueOnce(new Error('storage unavailable'));
    const run = () =>
      runWorker(state, { listPage: async () => completeNotificationPage(items), record, presentDigest });
    const notificationFailed = await run();
    const identifierFailed = await run();
    const retried = await run();

    expect(notificationFailed).toMatchObject({ status: 'success', delivered: 0, failedSources: 1 });
    expect(identifierFailed).toMatchObject({ status: 'success', delivered: 0, failedSources: 1 });
    expect(retried).toMatchObject({ status: 'success', delivered: 1, failedSources: 0 });
    expect(presentDigest).toHaveBeenCalledTimes(3);
    expect(record).toHaveBeenCalledTimes(2);
  });

  it.each([
    [
      '全局开关已关闭',
      (state: ReturnType<typeof defaultNotificationState>) => {
        state.globalEnabled = false;
      }
    ],
    [
      '来源开关已关闭',
      (state: ReturnType<typeof defaultNotificationState>) => {
        state.sources.nodeseek.intentEnabled = false;
      }
    ],
    [
      '账号身份已变化',
      (state: ReturnType<typeof defaultNotificationState>) => {
        state.sources.nodeseek.identityKey = 'nodeseek:8';
      }
    ]
  ])('retracts the native ack when %s before the compound commit', async (_scenario, changeState) => {
    const state = enabledNodeSeekState({ baselineReady: true, deliveredIds: ['old'] });
    const presentDigest = vi.fn(async (_source, _digest, identifier) => identifier);
    const dismiss = vi.fn(async () => undefined);
    const atomicRecord = testRecord(state);

    const result = await runWorker(state, {
      record: async (...args) => {
        changeState(state);
        return atomicRecord(...args);
      },
      presentDigest,
      dismissDigest: dismiss
    });

    expect(result).toEqual({ status: 'success', delivered: 0, failedSources: 0, timedOut: false });
    expect(presentDigest).toHaveBeenCalledTimes(1);
    expect(dismiss).toHaveBeenCalledWith('wz-message-nodeseek-nodeseek%3A7-a');
    expect(state.sources.nodeseek.deliveredIds).toEqual(['old']);
    expect(state.sources.nodeseek.notificationIdentifier).toBeUndefined();
  });

  it('retracts a digest when notification intent changes while Android is presenting it', async () => {
    const state = enabledNodeSeekState({ baselineReady: true, deliveredIds: ['old'] });
    const visibleNotifications = new Set<string>();
    const record = vi.fn(testRecord(state));

    const result = await runWorker(state, {
      record,
      permissionGranted: async () => true,
      presentDigest: async () => {
        visibleNotifications.add('wz-message-nodeseek:7');
        state.globalEnabled = false;
        return 'wz-message-nodeseek:7';
      },
      dismissDigest: async (identifier) => {
        visibleNotifications.delete(identifier);
      }
    });

    expect(result).toMatchObject({ status: 'success', delivered: 0, failedSources: 0 });
    expect(visibleNotifications).toEqual(new Set());
    expect(record).not.toHaveBeenCalled();
    expect(state.sources.nodeseek.deliveredIds).toEqual(['old']);
  });

  it('does not commit delivered ids before native presentation acknowledgement', async () => {
    const state = enabledNodeSeekState({ baselineReady: true, deliveredIds: ['old'] });
    const presentStarted = Promise.withResolvers<void>();
    const nativeAcknowledgement = Promise.withResolvers<void>();
    const record = vi.fn(testRecord(state));

    const operation = runWorker(state, {
      record,
      presentDigest: async (_source, _digest, identifier) => {
        presentStarted.resolve();
        await nativeAcknowledgement.promise;
        return identifier;
      }
    });

    await presentStarted.promise;
    expect(state.sources.nodeseek.deliveredIds).toEqual(['old']);
    expect(state.sources.nodeseek.notificationIdentifier).toBeUndefined();
    const commitsBeforeNativeAck = record.mock.calls.length;
    nativeAcknowledgement.resolve();
    await operation;

    expect(commitsBeforeNativeAck).toBe(0);
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0]?.[4]).toEqual({
      expectedNewIds: ['new'],
      previousIdentifier: undefined,
      notificationIdentifier: 'wz-message-nodeseek-nodeseek%3A7-a'
    });
    expect(state.sources.nodeseek).toMatchObject({
      deliveredIds: ['new', 'old'],
      notificationIdentifier: 'wz-message-nodeseek-nodeseek%3A7-a'
    });
  });

  it('preserves the staged digest when a compound commit succeeds after the deadline', async () => {
    const state = nodeSeekStateWithDigest();
    const commitStarted = Promise.withResolvers<void>();
    const releaseCommit = Promise.withResolvers<void>();
    const events: string[] = [];
    const atomicRecord = testRecord(state);

    const operation = runWorker(state, {
      deadlineMs: 5,
      record: async (...args) => {
        commitStarted.resolve();
        await releaseCommit.promise;
        const recorded = await atomicRecord(...args);
        return recorded;
      },
      presentDigest: async (_source, _digest, identifier) => identifier,
      dismissDigest: async (identifier) => {
        events.push(`dismiss:${identifier}`);
      }
    });

    await commitStarted.promise;
    await expectDeadline(operation);
    expect(events).toEqual([]);
    expect(state.sources.nodeseek).toMatchObject({
      deliveredIds: ['old'],
      notificationIdentifier: 'existing-digest'
    });

    releaseCommit.resolve();
    await vi.waitFor(() =>
      expect(state.sources.nodeseek).toMatchObject({
        deliveredIds: ['new', 'old'],
        notificationIdentifier: 'wz-message-nodeseek-nodeseek%3A7-a'
      })
    );
    expect(events).toEqual([]);
  });

  it.each(['not-committed', 'rejected'] as const)(
    'dismisses the staged digest only after a late compound commit is %s',
    async (outcome) => {
      const state = nodeSeekStateWithDigest();
      const commitStarted = Promise.withResolvers<void>();
      const releaseCommit = Promise.withResolvers<void>();
      const dismissStarted = Promise.withResolvers<void>();
      const releaseDismiss = Promise.withResolvers<void>();
      const secondReconciled = Promise.withResolvers<string | undefined>();
      const rollback = vi.fn(async () => undefined);
      const dismiss = vi.fn(async () => {
        dismissStarted.resolve();
        await releaseDismiss.promise;
      });

      const operation = runWorker(state, {
        deadlineMs: 5,
        record: async () => {
          commitStarted.resolve();
          await releaseCommit.promise;
          if (outcome === 'rejected') throw new Error('storage unavailable');
          return { committed: false, newIds: ['new'], rollback };
        },
        presentDigest: async (_source, _digest, identifier) => identifier,
        dismissDigest: dismiss
      });

      await commitStarted.promise;
      await expectDeadline(operation);
      expectNoCalls({ dismiss, rollback });

      const second = runWorker(state, {
        deadlineMs: 500,
        listPage: async () => completeNotificationPage(),
        record: testRecord(state),
        reconcileDigests: async (_source, _identityKey, currentIdentifier) => {
          secondReconciled.resolve(currentIdentifier);
        }
      });
      releaseCommit.resolve();
      await dismissStarted.promise;
      const secondEnteredLaneBeforeDismiss = await Promise.race([
        secondReconciled.promise.then(() => true),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), 25))
      ]);
      releaseDismiss.resolve();
      await second;

      expect(secondEnteredLaneBeforeDismiss).toBe(false);
      expect(dismiss).toHaveBeenCalledWith('wz-message-nodeseek-nodeseek%3A7-a');
      expect(await secondReconciled.promise).toBe('existing-digest');
      expect(rollback).not.toHaveBeenCalled();
      expect(state.sources.nodeseek).toMatchObject({
        deliveredIds: ['old'],
        notificationIdentifier: 'existing-digest'
      });
    }
  );

  it('preserves a committed staged digest when the deadline wins the post-commit check', async () => {
    const state = nodeSeekStateWithDigest();
    const postCommitCheckStarted = Promise.withResolvers<void>();
    const neverFinishPostCommitCheck = new Promise<void>(() => undefined);
    const rollback = vi.fn(async () => undefined);
    const dismiss = vi.fn(async () => undefined);
    const atomicRecord = testRecord(state);
    let committed = false;

    const operation = runWorker(
      async () => {
        if (committed) {
          postCommitCheckStarted.resolve();
          await neverFinishPostCommitCheck;
        }
        return state;
      },
      {
        deadlineMs: 5,
        record: async (...args) => {
          const recorded = await atomicRecord(...args);
          committed = true;
          return { ...recorded, rollback };
        },
        presentDigest: async (_source, _digest, identifier) => identifier,
        dismissDigest: dismiss
      }
    );

    await postCommitCheckStarted.promise;
    await expectDeadline(operation);
    expectNoCalls({ rollback, dismiss });
    expect(state.sources.nodeseek).toMatchObject({
      deliveredIds: ['new', 'old'],
      notificationIdentifier: 'wz-message-nodeseek-nodeseek%3A7-a'
    });
  });

  it('keeps foreground drain pending while native failure cleanup outlives the deadline', async () => {
    vi.useFakeTimers();
    const cleanupStarted = Promise.withResolvers<void>();
    const releaseCleanup = Promise.withResolvers<void>();
    let drain: Promise<void> | undefined;
    let drained = false;
    try {
      const state = enabledNodeSeekState({ identityKey: 'nodeseek:cleanup', baselineReady: true });
      const worker = runWorker(state, {
        deadlineMs: 10,
        captureDeliverySettlement: (settlement) => {
          drain = settlement;
          void settlement.then(() => {
            drained = true;
          });
        },
        probeAccess: async () => ({ fetcher: unexpectedFetch, identityKey: 'nodeseek:cleanup', userId: 'cleanup' }),
        listPage: async () =>
          completeNotificationPage([
            informationNotification({ source: 'nodeseek', id: 'new', actor: { name: 'A' }, title: '', unread: true })
          ]),
        record: testRecord(state),
        presentDigest: async () => {
          throw new Error('native presentation failed');
        },
        dismissDigest: () => {
          cleanupStarted.resolve();
          return releaseCleanup.promise;
        }
      });
      await cleanupStarted.promise;
      await vi.advanceTimersByTimeAsync(10);
      expect(await worker).toMatchObject({ status: 'failed', reason: 'deadline' });
      expect(drain).toBeDefined();
      expect(drained).toBe(false);
      releaseCleanup.resolve();
      await drain;
      expect(drained).toBe(true);
    } finally {
      releaseCleanup.resolve();
      await drain;
      vi.useRealTimers();
    }
  });

  it('keeps the identity lane owned by a pending commit after the worker deadline returns', async () => {
    const state = nodeSeekStateWithDigest();
    const commitStarted = Promise.withResolvers<void>();
    const releaseCommit = Promise.withResolvers<void>();
    const secondReconciled = Promise.withResolvers<string | undefined>();
    const allowSecondProbe = Promise.withResolvers<void>();
    const atomicRecord = testRecord(state);
    let deliveryDrain: Promise<void> | undefined;
    let deliverySettled = false;
    const item = unreadReply('new');

    const first = runWorker(state, {
      deadlineMs: 5,
      captureDeliverySettlement: (settlement) => {
        deliveryDrain = settlement;
        void settlement.then(() => {
          deliverySettled = true;
        });
      },
      listPage: async () => completeNotificationPage([item]),
      record: async (...args) => {
        commitStarted.resolve();
        await releaseCommit.promise;
        return atomicRecord(...args);
      },
      presentDigest: async (_source, _digest, identifier) => identifier
    });

    await commitStarted.promise;
    expect(await first).toMatchObject({ status: 'failed', reason: 'deadline' });
    const settledAtDeadline = deliverySettled;

    const second = runWorker(state, {
      deadlineMs: 500,
      probeAccess: async () => {
        await allowSecondProbe.promise;
        return { fetcher: unexpectedFetch, identityKey: 'nodeseek:7', userId: '7' };
      },
      listPage: async () => completeNotificationPage([item]),
      record: atomicRecord,
      reconcileDigests: async (_source, _identityKey, currentIdentifier) => {
        secondReconciled.resolve(currentIdentifier);
      }
    });

    const secondEnteredLaneBeforeCommit = await Promise.race([
      secondReconciled.promise.then(() => true),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), 25))
    ]);
    releaseCommit.resolve();
    allowSecondProbe.resolve();
    await second;
    await deliveryDrain;
    expect(deliveryDrain).toBeDefined();
    expect(settledAtDeadline).toBe(false);
    expect(deliverySettled).toBe(true);

    expect(secondEnteredLaneBeforeCommit).toBe(false);
    expect(await secondReconciled.promise).toBe('wz-message-nodeseek-nodeseek%3A7-a');
    expect(state.sources.nodeseek).toMatchObject({
      deliveredIds: ['new', 'old'],
      notificationIdentifier: 'wz-message-nodeseek-nodeseek%3A7-a'
    });
  });

  it('keeps the first scan silent and never delivers the same remote id twice', async () => {
    const state = enabledNodeSeekState();
    let items = [unreadReply('old', '甲', '不应投递的旧标题')];
    const commitOrder: string[] = [];
    const presentDigest = vi.fn<Worker['system']['presentDigest']>(async (_source, _digest, identifier) => {
      commitOrder.push('present:' + identifier);
      return identifier;
    });
    const atomicRecord = testRecord(state);
    const run = () =>
      runWorker(state, {
        listPage: async () => completeNotificationPage(items),
        record: async (...args) => {
          const recorded = await atomicRecord(...args);
          const delivery = args[4];
          if (recorded.committed && delivery) commitOrder.push('store:' + delivery.notificationIdentifier);
          return recorded;
        },
        presentDigest,
        dismissDigest: async (identifier) => {
          commitOrder.push('dismiss:' + identifier);
        }
      });
    await run();
    expect(presentDigest).not.toHaveBeenCalled();
    state.sources.nodeseek.notificationIdentifier = 'old-digest';

    items = [
      {
        ...items[0]!,
        id: 'new',
        actor: { name: '乙' },
        title: '不能出现在系统通知里的标题'
      },
      ...items
    ];
    await run();
    await run();

    expect(presentDigest).toHaveBeenCalledTimes(1);
    expect(commitOrder).toEqual([
      'present:wz-message-nodeseek-nodeseek%3A7-a',
      'store:wz-message-nodeseek-nodeseek%3A7-a',
      'dismiss:old-digest'
    ]);
    expect(presentDigest.mock.calls[0]?.[1]).toMatchObject({ body: '乙发表了回复' });
    expect(JSON.stringify(presentDigest.mock.calls[0]?.[1])).not.toContain('标题');
  });

  it('serializes concurrent delivery for the same source identity', async () => {
    const state = enabledNodeSeekState({ identityKey: 'nodeseek:77', baselineReady: true, deliveredIds: ['old'] });
    const firstPresentationStarted = Promise.withResolvers<void>();
    const releaseFirstPresentation = Promise.withResolvers<void>();
    const secondPresentationStarted = Promise.withResolvers<void>();
    const secondInitialStateLoaded = Promise.withResolvers<void>();
    const events: string[] = [];
    let secondLoadCalls = 0;

    const run = (actor: 'first' | 'second') =>
      runWorker(
        async () => {
          if (actor === 'second' && ++secondLoadCalls === 1) secondInitialStateLoaded.resolve();
          return state;
        },
        {
          probeAccess: async () => ({ fetcher: unexpectedFetch, identityKey: 'nodeseek:77', userId: '77' }),
          listPage: async () => completeNotificationPage([unreadReply(actor, actor)]),
          record: testRecord(state),
          presentDigest: async (_source, digest, identifier) => {
            const label = digest.body.startsWith('first') ? 'first' : 'second';
            events.push(label + ':start');
            if (label === 'first') {
              firstPresentationStarted.resolve();
              await releaseFirstPresentation.promise;
            } else secondPresentationStarted.resolve();
            events.push(label + ':end');
            return identifier;
          }
        }
      );
    const first = run('first');
    await firstPresentationStarted.promise;
    const second = run('second');
    await secondInitialStateLoaded.promise;
    const overlapped = await Promise.race([
      secondPresentationStarted.promise.then(() => true),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), 25))
    ]);
    releaseFirstPresentation.resolve();
    await Promise.all([first, second]);

    expect(overlapped).toBe(false);
    expect(events).toEqual(['first:start', 'first:end', 'second:start', 'second:end']);
  });

  it('reconciles crash-orphan slots before the next eligible source read', async () => {
    const currentIdentifier = 'wz-message-nodeseek-nodeseek%3A7-a';
    const state = enabledNodeSeekState({ baselineReady: true, notificationIdentifier: currentIdentifier });
    const visibleNotifications = new Set([
      currentIdentifier,
      'wz-message-nodeseek-nodeseek%3A7-b',
      'wz-message-nodeseek'
    ]);
    const order: string[] = [];

    await runWorker(state, {
      probeAccess: async () => {
        order.push('probe');
        return { fetcher: unexpectedFetch, identityKey: 'nodeseek:7', userId: '7' };
      },
      listPage: async () => completeNotificationPage(),
      record: testRecord(state),
      reconcileDigests: async (_source, _identityKey, current) => {
        order.push('reconcile');
        for (const identifier of [...visibleNotifications]) {
          if (identifier !== current) visibleNotifications.delete(identifier);
        }
      }
    });

    expect(order).toEqual(['reconcile', 'probe']);
    expect(visibleNotifications).toEqual(new Set([currentIdentifier]));
  });
});
