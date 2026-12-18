import { captureDiagnosticEvents } from '../../../tests/helpers/diagnosticEvents';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import AsyncStorage from '@react-native-async-storage/async-storage';

const storage = vi.hoisted(() => new Map<string, string>());
vi.mock('@react-native-async-storage/async-storage', async () =>
  (await import('../../../tests/helpers/storageMocks')).createMemoryAsyncStorage(storage)
);

import {
  advanceNotificationDelivery,
  clearNotificationSourceForContentDisable,
  confirmDisabledNotificationDismissal,
  defaultNotificationState,
  loadNotificationState,
  markAndroidNotificationPermissionRequestStarted,
  NOTIFICATION_STORAGE_KEY,
  normalizeNotificationState,
  notificationWorkerStore,
  readNotificationDeliveryScope,
  recordNotificationDelivery,
  recordNotificationSnapshot,
  rememberChatDeliveryWork,
  resetNotificationSourceIdentity,
  setGlobalNotificationIntent,
  setSourceNotificationIntent
} from './notificationStore';
import { saveNotificationState } from '../../../tests/helpers/notificationState';
import * as sourceCatalog from '@/domain/forum/sourceCatalog';
import {
  prepareChatDelivery,
  type ChatDeliveryState,
  type ChatThreadConfirmation,
  type ChatWork
} from '@/domain/notifications/chatDelivery';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';

beforeEach(() => storage.clear());
const legacyNodeSeekScope = { identityKey: 'nodeseek:7', deliveryGeneration: 0 };

function storedNodeSeekDelivery(notificationIdentifier?: string) {
  const state = defaultNotificationState();
  state.globalEnabled = true;
  state.sources.nodeseek = {
    ...state.sources.nodeseek,
    intentEnabled: true,
    identityKey: legacyNodeSeekScope.identityKey,
    baselineReady: true,
    deliveredIds: ['old'],
    ...(notificationIdentifier ? { notificationIdentifier } : {})
  };
  return state;
}

describe('chat delivery persistence', () => {
  const source = 'linuxdo';
  const scope = { identityKey: 'linuxdo:alice', deliveryGeneration: 0 };
  const at = '2026-12-04T08:00:00.000Z';
  const time = Date.parse(at);
  const anchor = { orderedIds: [89, 90], latestCreatedAtMs: time };
  const ready = {
    version: 4,
    window: { kind: 'complete', firstPageTimeMs: time },
    channels: { 71: { phase: 'observed', anchor, bounded: true, threadActivity: false }, 72: { phase: 'pending' } },
    threads: { '72:7': { phase: 'pending', cursor: 99, anchor: { orderedIds: [99] } } },
    pending: []
  } satisfies ChatDeliveryState;
  const baseline = {
    intentEnabled: true,
    identityKey: scope.identityKey,
    baselineReady: true,
    deliveredIds: ['old']
  };

  it.each([
    { title: 'known anchor before the candidate', id: 88, order: [89, 88], createdAtMs: time, outcome: 'deliver' },
    { title: 'known anchor after the candidate', id: 91, order: [91, 89], createdAtMs: time, outcome: 'absorb' },
    { title: 'newer clock between two anchors', id: 91, order: [89, 91, 90], createdAtMs: time + 1, outcome: 'absorb' },
    { title: 'equal time and no surviving anchor', id: 91, order: [91], createdAtMs: time, outcome: 'defer' },
    { title: 'missing time after a surviving anchor', id: 91, order: [90, 91], outcome: 'deliver' },
    { title: 'later time and no surviving anchor', id: 88, order: [88], createdAtMs: time + 1000, outcome: 'deliver' },
    { title: 'older timestamp with a higher ID', id: 91, order: [91], createdAtMs: time - 1000, outcome: 'absorb' }
  ])('uses scoped chronology with $title', ({ id, order, createdAtMs, outcome }) => {
    const chatId = 'chat-message:' + id;
    const result = advanceNotificationDelivery({ ...baseline, chat: ready }, scope.identityKey, [], {
      chat: {
        window: { kind: 'complete' },
        notifications: [],
        channels: new Map([
          [
            '71',
            {
              coverage: 'bounded',
              messages: order.map((orderedId) => ({
                id: orderedId,
                createdAtMs: orderedId === id ? createdAtMs : time,
                status: 'unread'
              }))
            }
          ]
        ]),
        tails: new Map(),
        confirmations: new Map()
      }
    });

    expect(result.newIds).toEqual(outcome === 'deliver' ? [chatId] : []);
    expect(result.state.deliveredIds.includes(chatId)).toBe(outcome !== 'defer');
  });

  it('rechecks later confirmations and ledger changes against the same channel history', () => {
    const pending: ChatWork = {
      target: { kind: 'thread', channelId: '73', threadId: '8', messageId: 91 },
      rule: { kind: 'after-baseline', anchor, cutoffSecond: Math.floor(time / 1000) - 1 }
    };
    const previous = { ...baseline, chat: { ...ready, pending: [pending] } };
    const confirmations = new Map<number, ChatThreadConfirmation>();
    const chat = prepareChatDelivery({
      window: { kind: 'complete' },
      notifications: [],
      channels: new Map([
        ['71', { coverage: 'bounded', messages: [{ id: 92, status: 'unread', createdAtMs: time + 1 }] }]
      ]),
      tails: new Map(),
      confirmations
    });

    expect(advanceNotificationDelivery(previous, scope.identityKey, [], { chat }).newIds).toEqual(['chat-message:92']);
    confirmations.set(91, { status: 'confirmed', order: [90, 91] });
    expect(advanceNotificationDelivery(previous, scope.identityKey, [], { chat }).newIds).toEqual(['chat-message:92']);
    confirmations.set(91, { status: 'confirmed', createdAtMs: time, order: [90, 91] });
    const confirmed = advanceNotificationDelivery(previous, scope.identityKey, [], { chat });
    expect(confirmed.newIds).toEqual(['chat-message:91', 'chat-message:92']);
    expect(advanceNotificationDelivery(confirmed.state, scope.identityKey, [], { chat }).newIds).toEqual([]);
  });

  it('commits tail completion and quiet IDs together, then restores the exact pending work on rollback', async () => {
    const state = defaultNotificationState();
    state.globalEnabled = true;
    state.sources[source] = { ...baseline, chat: ready };
    await saveNotificationState(state);

    const work: ChatWork = {
      target: { kind: 'thread', channelId: '72', threadId: '7', messageId: 102 },
      rule: { kind: 'after-baseline', cutoffSecond: Math.floor(time / 1000) }
    };
    await rememberChatDeliveryWork(scope, [work], async () => undefined);
    const checkpoint = (await loadNotificationState()).sources[source];
    expect(checkpoint).toEqual({ ...baseline, chat: { ...ready, pending: [work] } });
    const result = await recordNotificationDelivery(
      source,
      scope,
      ['new'],
      {
        lastSuccessAt: at,
        chat: {
          window: { kind: 'complete' },
          notifications: [],
          directory: {
            channels: [{ channelId: '72', unreadCount: 1, threadActivity: true, muted: false, isRead: false }],
            unreadThreads: [{ channelId: '72', threadId: '7' }]
          },
          channels: new Map([['72', { coverage: 'complete', messages: [{ id: 940, status: 'unread' }] }]]),
          tails: new Map([['72:7', { anchor: { orderedIds: [100] }, progress: { kind: 'complete' } }]]),
          confirmations: new Map([[102, { status: 'skip' }]])
        }
      },
      { expectedNewIds: ['new'], previousIdentifier: undefined, notificationIdentifier: 'staged' }
    );

    expect(result).toMatchObject({ committed: true, newIds: ['new'] });
    expect(result.state.sources[source]).toMatchObject({
      notificationIdentifier: 'staged',
      deliveredIds: expect.arrayContaining(['new', 'chat-message:940', 'chat-message:102', 'old']),
      chat: {
        pending: [],
        channels: { 72: { phase: 'observed' } },
        threads: { '72:7': { phase: 'observed', anchor: { orderedIds: [99, 100] } } }
      }
    });
    await result.rollback();
    expect((await loadNotificationState()).sources[source]).toEqual({ ...checkpoint, lastSuccessAt: at });
    expect((await resetNotificationSourceIdentity(source, 'linuxdo:bob')).sources[source]).toMatchObject({
      identityKey: 'linuxdo:bob',
      baselineReady: false,
      deliveredIds: []
    });
    expect((await loadNotificationState()).sources[source].chat).toBeUndefined();
    await rememberChatDeliveryWork(scope, [work], async () => undefined);
    expect((await loadNotificationState()).sources[source].chat).toBeUndefined();
  });

  it.each([undefined, 2, 3])(
    'discards unprovable legacy chat evidence while preserving the ordinary delivery baseline (%s)',
    (version) => {
      const state = normalizeNotificationState({
        sources: {
          linuxdo: {
            ...baseline,
            deliveryGeneration: 5,
            notificationIdentifier: 'current',
            chatBaselineReady: true,
            chatBaselineVersion: version,
            chatChannelBaselineBoundary: { 71: { maxId: 90, threadCutoffCreatedAtMs: time } },
            chatThreadBaselineBoundary: { '72:7': { maxId: 99 } },
            chatUnscannedBaselineThreadKeys: ['72:7']
          }
        }
      }).sources.linuxdo;
      expect(state).toEqual({ ...baseline, deliveryGeneration: 5, notificationIdentifier: 'current' });
    }
  );

  it.each([
    { channels: { '01': { phase: 'pending' } } },
    { channels: { ['__proto__']: { phase: 'pending' } } },
    { threads: { ['__proto__']: { phase: 'pending' } } },
    { threads: { '72:07': { phase: 'pending' } } },
    { threads: { '72:7': { phase: 'pending', cursor: 0 } } },
    { threads: { '72:7': { phase: 'pending', cursor: Number.MAX_SAFE_INTEGER + 1 } } },
    {
      pending: [
        { target: { kind: 'thread', channelId: '72', threadId: '7', messageId: 102 }, rule: { kind: 'after-baseline' } }
      ]
    },
    { window: { kind: 'truncated' } },
    { window: { kind: 'complete', firstPageTimeMs: Infinity } }
  ])('requires a fresh chat baseline when persisted evidence is invalid (%o)', (malformed) => {
    const state = normalizeNotificationState({
      sources: { linuxdo: { ...baseline, chat: { ...ready, ...malformed } } }
    }).sources.linuxdo;
    expect(state).toEqual(baseline);
  });
});

describe('notification delivery state', () => {
  it('reads through every guard and validates changes, corruption and recovery independently of public loads', async () => {
    const guard = notificationWorkerStore.createGuardReader();
    const state = storedNodeSeekDelivery();
    const reads = vi.mocked(AsyncStorage.getItem).mock.calls.length;
    storage.set(NOTIFICATION_STORAGE_KEY, JSON.stringify(state));
    const checked = await guard();
    expect(checked).toEqual(state);
    Reflect.set(checked.sources.nodeseek, 'deliveryGeneration', 42);
    const other = await loadNotificationState();
    other.sources.nodeseek.intentEnabled = false;
    await expect(guard()).resolves.toEqual(state);

    storage.set(NOTIFICATION_STORAGE_KEY, '{');
    await expect(guard()).rejects.toMatchObject({ reason: 'invalid_response' });
    await expect(guard()).rejects.toMatchObject({ reason: 'invalid_response' });
    state.sources.nodeseek.deliveryGeneration = 1;
    const legacy = { ...state, hasOptedIn: true, androidPermissionRequestStarted: undefined };
    storage.set(NOTIFICATION_STORAGE_KEY, JSON.stringify(legacy));
    await expect(guard()).resolves.toEqual({ ...legacy, androidPermissionRequestStarted: true });
    expect(vi.mocked(AsyncStorage.getItem).mock.calls).toHaveLength(reads + 6);
  });

  it.each(['[]', 'null', '{}', '{"version":2,"sources":{}}', '{"version":1,"sources":[]}'])(
    'preserves an unreadable stored envelope on initialization and mutation (%s)',
    async (raw) => {
      storage.set('wz.notifications.v1', raw);
      await expect(loadNotificationState()).rejects.toThrow('通知存储格式损坏');
      await expect(setGlobalNotificationIntent(true)).rejects.toThrow('通知存储格式损坏');
      expect(storage.get('wz.notifications.v1')).toBe(raw);
    }
  );

  it('rejects invalid stored JSON and blocks writes without exposing the saved value', async () => {
    storage.set('wz.notifications.v1', 'PRIVATE_CORRUPT_JSON');
    const recordedEvents = captureDiagnosticEvents();
    try {
      await expect(loadNotificationState()).rejects.toThrow('通知存储格式损坏');
      await expect(setGlobalNotificationIntent(true)).rejects.toThrow('通知存储格式损坏');
    } finally {
      setDiagnosticWriter(null);
    }
    expect(storage.get('wz.notifications.v1')).toBe('PRIVATE_CORRUPT_JSON');
    expect(recordedEvents).toContainEqual(
      expect.objectContaining({ operation: 'notification-state-load', outcome: 'failure', reason: 'invalid_response' })
    );
    expect(JSON.stringify(recordedEvents)).not.toContain('PRIVATE_CORRUPT_JSON');
  });
  it('enables only the three launch sources on first opt-in when another source gains notifications', async () => {
    const catalog: { readonly notificationSources: readonly sourceCatalog.Source[] } = sourceCatalog;
    const expanded = [...catalog.notificationSources, 'v2ex' as const];
    const sources = vi.spyOn(catalog, 'notificationSources', 'get').mockReturnValue(expanded);
    try {
      const first = await setGlobalNotificationIntent(true);
      expect(first.sources).toMatchObject({
        nodeseek: { intentEnabled: true },
        linuxdo: { intentEnabled: true },
        yaohuo: { intentEnabled: true },
        v2ex: { intentEnabled: false }
      });
      await setSourceNotificationIntent('linuxdo', false);
      await setGlobalNotificationIntent(false);
      expect((await setGlobalNotificationIntent(true)).sources).toMatchObject({
        linuxdo: { intentEnabled: false },
        v2ex: { intentEnabled: false }
      });
    } finally {
      sources.mockRestore();
    }
  });

  it('leaves the saved unread state intact if authority changes during the queued read', async () => {
    await recordNotificationSnapshot('nodeseek', 'nodeseek:7', 2, '2026-08-03');
    const reading = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    vi.mocked(AsyncStorage.getItem).mockImplementationOnce(async (key) => {
      reading.resolve();
      await release.promise;
      return storage.get(key) || null;
    });
    const writes = vi.mocked(AsyncStorage.setItem).mock.calls.length;
    let canCommit = true;
    const old = recordNotificationSnapshot('nodeseek', 'nodeseek:7', 97, '2026-08-04', () => canCommit);
    try {
      await reading.promise;
      canCommit = false;
      release.resolve();
      expect((await old).sources.nodeseek.unreadCount).toBe(2);
      expect(AsyncStorage.setItem).toHaveBeenCalledTimes(writes);
    } finally {
      release.resolve();
      await old;
    }
  });

  it('skips byte-identical delivery and snapshot writes while preserving success time, ID order and unread changes', async () => {
    const state = defaultNotificationState();
    const scope = legacyNodeSeekScope;
    const lastSuccessAt = '2026-08-03T00:00:00.000Z';
    const later = '2026-08-03T00:01:00.000Z';
    state.globalEnabled = true;
    state.sources.nodeseek = {
      ...advanceNotificationDelivery(undefined, scope.identityKey, ['a', 'b']).state,
      intentEnabled: true,
      lastSuccessAt,
      unreadCount: 2
    };
    await saveNotificationState(state);
    const writes = vi.mocked(AsyncStorage.setItem);
    writes.mockClear();
    const repeat = (at: string) => recordNotificationDelivery('nodeseek', scope, ['a', 'b'], { lastSuccessAt: at });
    const [delivery] = await Promise.all([
      repeat(lastSuccessAt),
      recordNotificationSnapshot('nodeseek', scope.identityKey, 2, lastSuccessAt)
    ]);
    expect(delivery).toMatchObject({ committed: true, newIds: [] });
    expect(writes).toHaveBeenCalledTimes(0);

    await Promise.all([repeat(later), repeat(later)]);
    expect((await loadNotificationState()).sources.nodeseek.lastSuccessAt).toBe(later);
    expect(writes).toHaveBeenCalledTimes(1);
    await recordNotificationDelivery('nodeseek', scope, ['b', 'a'], { lastSuccessAt: later });
    expect((await loadNotificationState()).sources.nodeseek.deliveredIds).toEqual(['b', 'a']);
    expect(writes).toHaveBeenCalledTimes(2);
    await recordNotificationSnapshot('nodeseek', scope.identityKey, 3, later);
    expect((await loadNotificationState()).sources.nodeseek.unreadCount).toBe(3);
    expect(writes).toHaveBeenCalledTimes(3);
  });

  it('persists a legacy ledger normalization once when the same snapshot is replayed', async () => {
    const at = '2026-08-03T00:00:00.000Z';
    const current = await recordNotificationSnapshot('nodeseek', legacyNodeSeekScope.identityKey, 2, at);
    const legacy: Partial<typeof current> = { ...current };
    delete legacy.androidPermissionRequestStarted;
    storage.set(NOTIFICATION_STORAGE_KEY, JSON.stringify(legacy));
    const writes = vi.mocked(AsyncStorage.setItem);
    writes.mockClear();
    await recordNotificationSnapshot('nodeseek', legacyNodeSeekScope.identityKey, 2, at);
    expect(storage.get(NOTIFICATION_STORAGE_KEY)).toBe(JSON.stringify(current));
    await recordNotificationSnapshot('nodeseek', legacyNodeSeekScope.identityKey, 2, at);
    expect(writes).toHaveBeenCalledTimes(1);
  });

  it('builds a silent baseline, delivers only new ids, and caps retained ids at 200', () => {
    const baseline = advanceNotificationDelivery(undefined, 'nodeseek:7', ['a', 'b']);
    expect(baseline.newIds).toEqual([]);
    expect(baseline.state).toMatchObject({ identityKey: 'nodeseek:7', baselineReady: true, deliveredIds: ['a', 'b'] });

    const next = advanceNotificationDelivery(baseline.state, 'nodeseek:7', [
      'c',
      'a',
      ...Array.from({ length: 205 }, (_, index) => `old-${index}`)
    ]);
    expect(next.newIds[0]).toBe('c');
    expect(next.state.deliveredIds).toHaveLength(200);
    expect(advanceNotificationDelivery(next.state, 'nodeseek:7', ['c', 'a']).newIds).toEqual([]);
  });

  it.each(['at-me', 'reply-to-me'])(
    'upgrades legacy %s delivery rows without replaying existing notifications',
    (group) => {
      const identityKey = 'nodeseek:7';
      const old = {
        identityKey,
        intentEnabled: true,
        baselineReady: true,
        deliveredIds: [group + ':12', group + ':98']
      };
      const current = group + ':row:12:102:3';
      const unrelated = group + ':row:13:105:';
      const otherDelivery = group + ':row:12:103:';
      const collision = group + ':row:98:108:';
      for (const scan of [
        [collision, group + ':98'],
        [group + ':98', collision]
      ]) {
        expect(advanceNotificationDelivery(old, identityKey, scan).newIds).toEqual([collision]);
      }
      const upgraded = advanceNotificationDelivery(old, identityKey, [
        current,
        otherDelivery,
        unrelated,
        group + ':98'
      ]);
      expect(upgraded.newIds).toEqual([otherDelivery, unrelated]);
      const saved = normalizeNotificationState({ sources: { nodeseek: upgraded.state } }).sources.nodeseek;
      const next = group + ':row:12:102:4';
      const distinct = group + ':row:98:108:';
      expect(
        advanceNotificationDelivery(saved, identityKey, [next, current, unrelated, distinct, group + ':12']).newIds
      ).toEqual([next, distinct, group + ':12']);
    }
  );

  it('retains the first 200 distinct valid IDs when normalizing a ledger with duplicates and invalid entries', () => {
    const ids = Array.from({ length: 210 }, (_, index) => 'reply:' + index);
    const deliveredIds = [null, '', 'x'.repeat(257), ...ids.flatMap((id) => [id, id])];
    const state = normalizeNotificationState({ sources: { nodeseek: { deliveredIds } } });
    expect(state.sources.nodeseek.deliveredIds).toEqual(ids.slice(0, 200));
  });

  it('silently resets the baseline when the account identity changes', () => {
    const previous = advanceNotificationDelivery(undefined, 'nodeseek:7', ['a']).state;
    const changed = advanceNotificationDelivery(previous, 'nodeseek:8', ['fresh-for-account-8']);

    expect(changed.newIds).toEqual([]);
    expect(changed.state).toMatchObject({
      identityKey: 'nodeseek:8',
      deliveredIds: ['fresh-for-account-8'],
      baselineReady: true
    });
  });

  it.each([
    { identityKey: 'nodeseek:7', retainedId: 'message:101' },
    { identityKey: 'nodeseek:7', retainedId: 'reply-to-me:fallback:legacy' },
    { identityKey: 'linuxdo:7', retainedId: 'message:fallback:legacy' }
  ])('keeps the existing delivery baseline for $identityKey and $retainedId', ({ identityKey, retainedId }) => {
    const previous = advanceNotificationDelivery(undefined, identityKey, [retainedId]).state;
    const advanced = advanceNotificationDelivery(previous, identityKey, [retainedId, 'new']);
    expect(advanced.newIds).toEqual(['new']);
    expect(advanced.state.deliveredIds).toEqual([retainedId, 'new']);
  });

  it('drops message content and credentials from persisted state', async () => {
    const state = defaultNotificationState();
    const nodeSeek = {
      ...state.sources.nodeseek,
      intentEnabled: true,
      identityKey: 'nodeseek:7',
      deliveredIds: ['public-id'],
      preview: 'private body',
      cookie: 'secret',
      token: 'secret'
    };
    await saveNotificationState({
      ...state,
      globalEnabled: true,
      sources: { ...state.sources, nodeseek: nodeSeek }
    });

    const raw = storage.get(NOTIFICATION_STORAGE_KEY);
    expect(raw).toBeDefined();
    const persisted = JSON.parse(raw!).sources.nodeseek;
    expect(persisted).toMatchObject({ identityKey: 'nodeseek:7', deliveredIds: ['public-id'] });
    for (const field of ['preview', 'cookie', 'token']) expect(persisted).not.toHaveProperty(field);
    expect(raw).not.toMatch(/private body|secret/);
  });

  it('rebuilds a silent baseline after global notifications are re-enabled', async () => {
    const state = storedNodeSeekDelivery();
    state.hasOptedIn = true;
    await saveNotificationState(state);

    const disabled = await setGlobalNotificationIntent(false);
    const reenabled = await setGlobalNotificationIntent(true);

    expect(disabled.sources.nodeseek).toMatchObject({ baselineReady: false, deliveredIds: [] });
    expect(reenabled.sources.nodeseek.intentEnabled).toBe(true);
    expect(advanceNotificationDelivery(reenabled.sources.nodeseek, 'nodeseek:7', ['while-disabled']).newIds).toEqual(
      []
    );
  });

  it('advances a persisted source generation only for a new notification delivery scope', async () => {
    const state = storedNodeSeekDelivery();
    state.hasOptedIn = true;
    await saveNotificationState(state);
    const writes = vi.mocked(AsyncStorage.setItem).mock.calls.length;

    expect(await setGlobalNotificationIntent(true)).toEqual(state);
    expect(await setSourceNotificationIntent('nodeseek', true)).toEqual(state);
    expect(AsyncStorage.setItem).toHaveBeenCalledTimes(writes);

    const disabled = await setSourceNotificationIntent('nodeseek', false);
    expect(disabled.sources.nodeseek.deliveryGeneration).toBe(1);
    expect(await setSourceNotificationIntent('nodeseek', false)).toEqual(disabled);
    const reenabled = await setSourceNotificationIntent('nodeseek', true);
    expect(readNotificationDeliveryScope(reenabled, 'nodeseek')).toEqual({
      ...legacyNodeSeekScope,
      deliveryGeneration: 2
    });
    expect(reenabled.sources.linuxdo).toEqual(state.sources.linuxdo);

    await setGlobalNotificationIntent(false);
    const globallyReenabled = await setGlobalNotificationIntent(true);
    expect(globallyReenabled.sources.nodeseek.deliveryGeneration).toBe(4);
    expect(globallyReenabled.sources.linuxdo.deliveryGeneration).toBe(2);
    const scope = readNotificationDeliveryScope(globallyReenabled, 'nodeseek')!;
    expect(
      (await clearNotificationSourceForContentDisable('nodeseek', scope)).sources.nodeseek.deliveryGeneration
    ).toBe(5);
    expect((await resetNotificationSourceIdentity('nodeseek', 'nodeseek:8')).sources.nodeseek.deliveryGeneration).toBe(
      6
    );
    await resetNotificationSourceIdentity('nodeseek', 'nodeseek:7');
    expect(readNotificationDeliveryScope(await loadNotificationState(), 'nodeseek')).toEqual({
      ...legacyNodeSeekScope,
      deliveryGeneration: 7
    });
  });

  it('clears delivery state for a disabled content source without changing its notification intent or identity', async () => {
    const state = defaultNotificationState();
    state.globalEnabled = true;
    state.sources.nodeseek = {
      intentEnabled: true,
      identityKey: 'nodeseek:7',
      baselineReady: true,
      deliveredIds: ['old'],
      lastSuccessAt: '2026-08-03T00:00:00Z',
      unreadCount: 3,
      notificationIdentifier: 'android-id'
    };
    await saveNotificationState(state);

    const disabled = await clearNotificationSourceForContentDisable('nodeseek', legacyNodeSeekScope);

    expect(disabled.sources.nodeseek).toEqual({
      intentEnabled: true,
      identityKey: 'nodeseek:7',
      deliveryGeneration: 1,
      baselineReady: false,
      deliveredIds: []
    });
    expect(advanceNotificationDelivery(disabled.sources.nodeseek, 'nodeseek:7', ['while-disabled']).newIds).toEqual([]);
  });

  it.each(['preference', 'other-account', 'returning-account'] as const)(
    'keeps content cleanup bound to the same identity across %s changes',
    async (change) => {
      const initial = defaultNotificationState();
      initial.globalEnabled = true;
      initial.hasOptedIn = true;
      initial.sources.nodeseek = {
        ...initial.sources.nodeseek,
        intentEnabled: true,
        identityKey: 'nodeseek:7',
        unreadCount: 5,
        notificationIdentifier: 'fixture-digest'
      };
      await saveNotificationState(initial);
      const cleanup = { ...legacyNodeSeekScope, identityGeneration: 0 };
      await setGlobalNotificationIntent(false);
      if (change !== 'preference') {
        await resetNotificationSourceIdentity('nodeseek', 'nodeseek:8');
        if (change === 'returning-account') await resetNotificationSourceIdentity('nodeseek', 'nodeseek:7');
        await recordNotificationSnapshot(
          'nodeseek',
          change === 'returning-account' ? 'nodeseek:7' : 'nodeseek:8',
          7,
          'fixture-time'
        );
      }
      const cleared = await clearNotificationSourceForContentDisable('nodeseek', cleanup);
      expect(cleared.sources.nodeseek.unreadCount).toBe(change === 'preference' ? undefined : 7);
      expect(cleared.sources.nodeseek.notificationIdentifier).toBeUndefined();
      expect(cleared.globalEnabled).toBe(false);
    }
  );

  it.each(['global', 'source'] as const)(
    'keeps the disabled %s baseline clear when an old delivery rolls back',
    async (scope) => {
      const state = storedNodeSeekDelivery('old-id');
      state.hasOptedIn = true;
      await saveNotificationState(state);
      const delivered = await recordNotificationDelivery(
        'nodeseek',
        legacyNodeSeekScope,
        ['new'],
        { lastSuccessAt: '2026-11-20T00:00:00Z' },
        { expectedNewIds: ['new'], previousIdentifier: 'old-id', notificationIdentifier: 'staged-id' }
      );
      expect(delivered.committed).toBe(true);
      const setEnabled =
        scope === 'global'
          ? setGlobalNotificationIntent
          : (enabled: boolean) => setSourceNotificationIntent('nodeseek', enabled);
      await setEnabled(false);
      await delivered.rollback();
      expect((await loadNotificationState()).sources.nodeseek).toMatchObject({
        baselineReady: false,
        deliveredIds: [],
        notificationIdentifier: 'staged-id'
      });
      await setEnabled(true);
      await delivered.rollback();
      expect((await loadNotificationState()).sources.nodeseek).toMatchObject({
        baselineReady: false,
        deliveredIds: []
      });
    }
  );

  it('rejects an old baseline, matching digest plan, and rollback after a replacement baseline reuses its slot', async () => {
    const state = storedNodeSeekDelivery('previous-id');
    state.hasOptedIn = true;
    await saveNotificationState(state);
    const fields = { lastSuccessAt: '2026-11-20T00:00:00Z' };
    const old = await recordNotificationDelivery('nodeseek', legacyNodeSeekScope, ['old-scan'], fields, {
      expectedNewIds: ['old-scan'],
      previousIdentifier: 'previous-id',
      notificationIdentifier: 'same-slot'
    });
    expect(old.committed).toBe(true);
    await setSourceNotificationIntent('nodeseek', false);
    const reenabled = await setSourceNotificationIntent('nodeseek', true);
    const currentScope = readNotificationDeliveryScope(reenabled, 'nodeseek')!;
    expect(await recordNotificationDelivery('nodeseek', legacyNodeSeekScope, ['old-scan'], fields)).toMatchObject({
      committed: false
    });
    expect(await recordNotificationDelivery('nodeseek', currentScope, ['new-baseline'], fields)).toMatchObject({
      committed: true,
      newIds: []
    });
    expect(
      await recordNotificationDelivery('nodeseek', legacyNodeSeekScope, ['old-scan'], fields, {
        expectedNewIds: ['old-scan'],
        previousIdentifier: 'same-slot',
        notificationIdentifier: 'stale-id'
      })
    ).toMatchObject({ committed: false });
    await old.rollback();
    expect((await loadNotificationState()).sources.nodeseek).toMatchObject({
      baselineReady: true,
      deliveredIds: ['new-baseline'],
      notificationIdentifier: 'same-slot'
    });
  });

  it.each(['current', 'identity changed', 'slot changed'] as const)(
    'clears a disabled digest only for the matching persisted owner: %s',
    async (owner) => {
      const state = defaultNotificationState();
      state.hasOptedIn = true;
      state.sources.nodeseek = {
        intentEnabled: true,
        identityKey: owner === 'identity changed' ? 'nodeseek:8' : 'nodeseek:7',
        baselineReady: false,
        deliveredIds: [],
        notificationIdentifier: owner === 'slot changed' ? 'new-id' : 'old-id'
      };
      await saveNotificationState(state);
      await confirmDisabledNotificationDismissal('nodeseek', 'nodeseek:7', 'old-id');
      expect((await loadNotificationState()).sources.nodeseek.notificationIdentifier).toBe(
        owner === 'current' ? undefined : state.sources.nodeseek.notificationIdentifier
      );
    }
  );

  it('does not record or deliver after the user disables the source during a background run', async () => {
    const state = defaultNotificationState();
    state.globalEnabled = false;
    state.sources.nodeseek = {
      intentEnabled: false,
      identityKey: 'nodeseek:7',
      baselineReady: true,
      deliveredIds: ['old']
    };
    await saveNotificationState(state);

    const result = await recordNotificationDelivery('nodeseek', legacyNodeSeekScope, ['new'], {
      lastSuccessAt: '2026-08-03T00:00:00Z'
    });

    expect(result.newIds).toEqual([]);
    expect(result.state.sources.nodeseek.deliveredIds).toEqual(['old']);
  });

  it('releases a failed delivery so the same remote id remains retryable', async () => {
    const state = storedNodeSeekDelivery();
    await saveNotificationState(state);

    const first = await recordNotificationDelivery(
      'nodeseek',
      legacyNodeSeekScope,
      ['new'],
      { lastSuccessAt: '2026-08-03T00:00:00Z' },
      { expectedNewIds: ['new'], previousIdentifier: undefined, notificationIdentifier: 'staged-id' }
    );
    await first.rollback();
    const retried = await recordNotificationDelivery(
      'nodeseek',
      legacyNodeSeekScope,
      ['new'],
      { lastSuccessAt: '2026-08-03T00:01:00Z' },
      { expectedNewIds: ['new'], previousIdentifier: undefined, notificationIdentifier: 'staged-id' }
    );

    expect(first.committed).toBe(true);
    expect(first.newIds).toEqual(['new']);
    expect(retried.committed).toBe(true);
    expect(retried.newIds).toEqual(['new']);
  });

  it('atomically commits delivered ids with the native-acked identifier', async () => {
    const state = storedNodeSeekDelivery('old-id');
    await saveNotificationState(state);

    const committed = await recordNotificationDelivery(
      'nodeseek',
      legacyNodeSeekScope,
      ['new'],
      { lastSuccessAt: '2026-08-03T00:01:00Z' },
      {
        expectedNewIds: ['new'],
        previousIdentifier: 'old-id',
        notificationIdentifier: 'staged-id'
      }
    );

    expect(committed.committed).toBe(true);
    expect((await loadNotificationState()).sources.nodeseek).toMatchObject({
      deliveredIds: ['new', 'old'],
      notificationIdentifier: 'staged-id'
    });

    await committed.rollback();
    expect((await loadNotificationState()).sources.nodeseek).toMatchObject({
      deliveredIds: ['old'],
      notificationIdentifier: 'old-id'
    });
  });

  it.each([
    ['全局已关闭', false, true, 'nodeseek:7'],
    ['来源已关闭', true, false, 'nodeseek:7'],
    ['账号已变化', true, true, 'nodeseek:8']
  ])(
    'keeps the notification identifier cleared when %s',
    async (_scenario, globalEnabled, intentEnabled, identityKey) => {
      const state = defaultNotificationState();
      state.globalEnabled = globalEnabled;
      state.sources.nodeseek = {
        ...state.sources.nodeseek,
        intentEnabled,
        identityKey,
        baselineReady: true,
        deliveredIds: ['old']
      };
      await saveNotificationState(state);

      const committed = await recordNotificationDelivery(
        'nodeseek',
        legacyNodeSeekScope,
        ['new'],
        { lastSuccessAt: '2026-08-03T00:00:00Z' },
        { expectedNewIds: ['new'], previousIdentifier: undefined, notificationIdentifier: 'stale-id' }
      );
      const updated = await loadNotificationState();

      expect(committed.committed).toBe(false);
      expect(updated.sources.nodeseek.notificationIdentifier).toBeUndefined();
    }
  );

  it('does not let a stale compound rollback overwrite a newer delivery', async () => {
    const state = storedNodeSeekDelivery('old-id');
    await saveNotificationState(state);

    const first = await recordNotificationDelivery(
      'nodeseek',
      legacyNodeSeekScope,
      ['one'],
      { lastSuccessAt: '2026-08-03T00:00:00Z' },
      { expectedNewIds: ['one'], previousIdentifier: 'old-id', notificationIdentifier: 'staged-a' }
    );
    const second = await recordNotificationDelivery(
      'nodeseek',
      legacyNodeSeekScope,
      ['two', 'one'],
      { lastSuccessAt: '2026-08-03T00:01:00Z' },
      { expectedNewIds: ['two'], previousIdentifier: 'staged-a', notificationIdentifier: 'staged-b' }
    );

    await first.rollback();
    expect(first.committed).toBe(true);
    expect(second.committed).toBe(true);
    expect((await loadNotificationState()).sources.nodeseek).toMatchObject({
      deliveredIds: ['two', 'one', 'old'],
      notificationIdentifier: 'staged-b'
    });
  });

  it.each(['expected ids', 'previous identifier'] as const)(
    'returns computed ids without compensation when the %s do not match',
    async (mismatch) => {
      const state = storedNodeSeekDelivery('old-id');
      await saveNotificationState(state);

      const declined = await recordNotificationDelivery(
        'nodeseek',
        legacyNodeSeekScope,
        ['new', 'old'],
        { lastSuccessAt: '2026-08-03T00:01:00Z' },
        {
          expectedNewIds: mismatch === 'expected ids' ? ['other'] : ['new'],
          previousIdentifier: mismatch === 'previous identifier' ? 'other-id' : 'old-id',
          notificationIdentifier: 'staged-id'
        }
      );
      const reads = vi.mocked(AsyncStorage.getItem).mock.calls.length;
      const writes = vi.mocked(AsyncStorage.setItem).mock.calls.length;

      expect(declined.newIds).toEqual(['new']);
      expect(declined.committed).toBe(false);
      expect(declined.state).toEqual(state);
      expect(await declined.rollback()).toBe(declined.state);
      expect(AsyncStorage.getItem).toHaveBeenCalledTimes(reads);
      expect(AsyncStorage.setItem).toHaveBeenCalledTimes(writes);
      expect(await loadNotificationState()).toEqual(state);
    }
  );

  it('allows repeated compensation while the same notification identifier remains current', async () => {
    const state = storedNodeSeekDelivery('same-id');
    await saveNotificationState(state);
    const first = await recordNotificationDelivery(
      'nodeseek',
      legacyNodeSeekScope,
      ['one'],
      { lastSuccessAt: '2026-08-03T00:00:00Z' },
      { expectedNewIds: ['one'], previousIdentifier: 'same-id', notificationIdentifier: 'same-id' }
    );
    await first.rollback();
    const second = await recordNotificationDelivery(
      'nodeseek',
      legacyNodeSeekScope,
      ['two'],
      { lastSuccessAt: '2026-08-03T00:01:00Z' },
      { expectedNewIds: ['two'], previousIdentifier: 'same-id', notificationIdentifier: 'same-id' }
    );
    expect((await loadNotificationState()).sources.nodeseek.deliveredIds).toEqual(['two', 'old']);

    await first.rollback();

    expect(first.committed).toBe(true);
    expect(second.committed).toBe(true);
    expect((await loadNotificationState()).sources.nodeseek).toMatchObject({
      deliveredIds: ['old'],
      notificationIdentifier: 'same-id'
    });
  });

  it('uses generation zero for a raw legacy v1 Store and commits its first silent baseline', async () => {
    storage.set(
      'wz.notifications.v1',
      JSON.stringify({
        version: 1,
        globalEnabled: true,
        hasOptedIn: true,
        sources: { nodeseek: { intentEnabled: true, identityKey: 'nodeseek:7' } }
      })
    );
    const scope = readNotificationDeliveryScope(await loadNotificationState(), 'nodeseek');
    expect(scope).toEqual(legacyNodeSeekScope);
    const recorded = await recordNotificationDelivery('nodeseek', scope!, ['baseline'], {
      lastSuccessAt: '2026-08-03T00:00:00Z'
    });
    const writes = vi.mocked(AsyncStorage.setItem).mock.calls.length;

    expect(recorded.committed).toBe(true);
    expect(recorded.newIds).toEqual([]);
    expect(recorded.state.sources.nodeseek).toMatchObject({ baselineReady: true, deliveredIds: ['baseline'] });
    expect(await recorded.rollback()).toBe(recorded.state);
    expect(AsyncStorage.setItem).toHaveBeenCalledTimes(writes);
  });

  it('rejects a failed durable commit and leaves the same delivery retryable', async () => {
    const state = storedNodeSeekDelivery();
    await saveNotificationState(state);
    const failure = new Error('storage unavailable');
    vi.mocked(AsyncStorage.setItem).mockRejectedValueOnce(failure);
    const record = () =>
      recordNotificationDelivery(
        'nodeseek',
        legacyNodeSeekScope,
        ['new'],
        { lastSuccessAt: '2026-08-03T00:00:00Z' },
        { expectedNewIds: ['new'], previousIdentifier: undefined, notificationIdentifier: 'staged-id' }
      );

    await expect(record()).rejects.toBe(failure);
    expect(await loadNotificationState()).toEqual(state);
    expect(await record()).toMatchObject({ committed: true, newIds: ['new'] });
    expect((await loadNotificationState()).sources.nodeseek.notificationIdentifier).toBe('staged-id');
  });

  it('restores the exact pre-commit watermark when rollback follows 200-id truncation', async () => {
    const previousIds = Array.from({ length: 200 }, (_, index) => `old-${index}`);
    const state = storedNodeSeekDelivery('old-id');
    state.sources.nodeseek.deliveredIds = previousIds;
    await saveNotificationState(state);

    const committed = await recordNotificationDelivery(
      'nodeseek',
      legacyNodeSeekScope,
      ['new', ...previousIds],
      { lastSuccessAt: '2026-08-03T00:01:00Z' },
      { expectedNewIds: ['new'], previousIdentifier: 'old-id', notificationIdentifier: 'staged-id' }
    );
    await committed.rollback();

    expect((await loadNotificationState()).sources.nodeseek.deliveredIds).toEqual(previousIds);
  });

  it('defaults androidPermissionRequestStarted to false for new records and migrates missing v1 records from hasOptedIn', async () => {
    expect(defaultNotificationState()).toMatchObject({
      version: 1,
      globalEnabled: false,
      hasOptedIn: false,
      androidPermissionRequestStarted: false
    });
    expect(await loadNotificationState()).toMatchObject({
      version: 1,
      globalEnabled: false,
      hasOptedIn: false,
      androidPermissionRequestStarted: false
    });

    // Legacy v1 record with hasOptedIn=true and no androidPermissionRequestStarted migrates to true
    // while preserving per-site toggles and delivery records.
    storage.set(
      'wz.notifications.v1',
      JSON.stringify({
        version: 1,
        globalEnabled: true,
        hasOptedIn: true,
        sources: {
          nodeseek: {
            intentEnabled: true,
            identityKey: 'nodeseek:7',
            baselineReady: true,
            deliveredIds: ['reply:1', 'reply:2'],
            lastSuccessAt: '2026-10-01T00:00:00.000Z',
            unreadCount: 4,
            notificationIdentifier: 'wz-message-nodeseek-nodeseek%3A7-a'
          },
          linuxdo: {
            intentEnabled: false,
            identityKey: 'linuxdo:8',
            baselineReady: true,
            deliveredIds: ['ld:1']
          }
        }
      })
    );
    const migratedOptedIn = await loadNotificationState();
    expect(migratedOptedIn).toMatchObject({
      version: 1,
      globalEnabled: true,
      hasOptedIn: true,
      androidPermissionRequestStarted: true,
      sources: {
        nodeseek: {
          intentEnabled: true,
          identityKey: 'nodeseek:7',
          baselineReady: true,
          deliveredIds: ['reply:1', 'reply:2'],
          lastSuccessAt: '2026-10-01T00:00:00.000Z',
          unreadCount: 4,
          notificationIdentifier: 'wz-message-nodeseek-nodeseek%3A7-a'
        },
        linuxdo: {
          intentEnabled: false,
          identityKey: 'linuxdo:8',
          baselineReady: true,
          deliveredIds: ['ld:1']
        }
      }
    });

    // Legacy v1 record with hasOptedIn=false migrates to false.
    expect(
      normalizeNotificationState({ version: 1, globalEnabled: false, hasOptedIn: false, sources: {} })
    ).toMatchObject({
      version: 1,
      globalEnabled: false,
      hasOptedIn: false,
      androidPermissionRequestStarted: false
    });

    // Explicit androidPermissionRequestStarted=false is preserved even when hasOptedIn=true.
    expect(
      normalizeNotificationState({
        version: 1,
        globalEnabled: true,
        hasOptedIn: true,
        androidPermissionRequestStarted: false,
        sources: {}
      })
    ).toMatchObject({
      version: 1,
      globalEnabled: true,
      hasOptedIn: true,
      androidPermissionRequestStarted: false
    });

    // Persisting global intent does not prematurely mark androidPermissionRequestStarted=true.
    storage.clear();
    const optedIn = await setGlobalNotificationIntent(true);
    expect(optedIn).toMatchObject({
      globalEnabled: true,
      hasOptedIn: true,
      androidPermissionRequestStarted: false
    });

    // Recording OS permission request started flips only that flag and is idempotent on repeat calls.
    const started = await markAndroidNotificationPermissionRequestStarted();
    expect(started).toMatchObject({
      globalEnabled: true,
      hasOptedIn: true,
      androidPermissionRequestStarted: true
    });
    const writesAfterStarted = vi.mocked(AsyncStorage.setItem).mock.calls.length;
    const repeated = await markAndroidNotificationPermissionRequestStarted();
    expect(repeated.androidPermissionRequestStarted).toBe(true);
    expect(AsyncStorage.setItem).toHaveBeenCalledTimes(writesAfterStarted);
  });
});
