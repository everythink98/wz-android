import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import { notificationSources, sourceCatalog, type NotificationSource } from '@/domain/forum/sourceCatalog';
import { saveAccountSessionSnapshot } from '@/platform/storage/accountSessionStore';
import { readerSchema } from '@/platform/storage/readerDatabase';
import {
  advanceNotificationDelivery,
  defaultNotificationState,
  loadNotificationState,
  NOTIFICATION_STORAGE_KEY,
  type NotificationState
} from '@/platform/notifications/notificationStore';
import { saveNotificationState } from '../../helpers/notificationState';
import { encodeNodeSeekPayload } from '../../helpers/nodeSeekPayload';
import '@/app/notificationBackgroundTask';
import { openFileBackedSqlite } from '../../helpers/fileBackedSqlite';

const harness = vi.hoisted(() => ({
  directory: '',
  connections: [] as { close(): void }[],
  storage: new Map<string, string>(),
  presentations: [] as { source: NotificationSource; body: string; at: number }[],
  sqliteOpens: 0,
  sqlStatements: [] as string[],
  storageWrites: [] as string[],
  registeredTask: undefined as (() => Promise<unknown>) | undefined
}));
vi.mock('expo-sqlite', () => ({
  openDatabaseAsync: async (name: string) => {
    harness.sqliteOpens++;
    return openFileBackedSqlite(join(harness.directory, name), harness.connections, (sql) =>
      harness.sqlStatements.push(sql)
    );
  }
}));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: async (key: string) => harness.storage.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      harness.storageWrites.push(key);
      harness.storage.set(key, value);
    }
  }
}));
vi.mock('expo-secure-store', () => ({ getItemAsync: async () => null }));
vi.mock('expo-background-task', () => ({ BackgroundTaskResult: { Success: 'success', Failed: 'failed' } }));
vi.mock('expo-task-manager', () => ({
  isTaskDefined: () => false,
  defineTask: (_name: string, task: () => Promise<unknown>) => {
    harness.registeredTask = task;
  }
}));
vi.mock('expo-notifications', () => ({
  getPermissionsAsync: async () => ({ granted: true }),
  getNotificationChannelAsync: async () => null,
  AndroidImportance: { DEFAULT: 'default' },
  AndroidNotificationVisibility: { PRIVATE: 'private' },
  setNotificationChannelAsync: async () => undefined
}));
vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  NativeModules: {
    NotificationDigestModule: {
      present: async (identifier: string, _title: string, body: string, source: NotificationSource) => {
        harness.presentations.push({ source, body, at: performance.now() });
        return identifier;
      },
      dismiss: async () => undefined
    }
  }
}));

const userIds = { nodeseek: '7', linuxdo: 'fixture', yaohuo: '7' };
const messageId = (source: NotificationSource, id: number) => (source === 'nodeseek' ? `message:${id}` : String(id));
const settings = createEmptyReaderData().settings;

beforeAll(() => {
  harness.directory = mkdtempSync(join(tmpdir(), 'wz-notification-round-'));
  const db = new DatabaseSync(join(harness.directory, 'reader-data.db'));
  try {
    db.exec(readerSchema);
    db.prepare('INSERT INTO reader_meta(id,status,settings,bytes,nextOrdinal) VALUES(1,?,?,0,1)').run(
      'ready',
      JSON.stringify(settings)
    );
  } finally {
    db.close();
  }
});
afterAll(() => {
  vi.unstubAllGlobals();
  for (const db of harness.connections.splice(0)) db.close();
  if (harness.directory) rmSync(harness.directory, { recursive: true, force: true });
});

async function seed(enabled: boolean) {
  harness.storage.clear();
  const state = defaultNotificationState();
  state.globalEnabled = enabled;
  for (const source of notificationSources) {
    const id = userIds[source];
    await saveAccountSessionSnapshot({
      site: source,
      status: 'logged-in',
      isVerifying: false,
      identityTrust: 'confirmed',
      cookieSummary: [],
      currentUser: { source, id, username: id, url: sourceCatalog[source].baseUrl }
    });
    state.sources[source] = {
      ...advanceNotificationDelivery(undefined, `${source}:${id}`, [messageId(source, 10)]).state,
      intentEnabled: true,
      ...(source === 'linuxdo'
        ? { chat: { version: 4, window: { kind: 'complete' }, channels: {}, threads: {}, pending: [] } }
        : {}),
      lastSuccessAt: '2026-08-03T00:00:00.000Z'
    };
  }
  await saveNotificationState(state);
}

// All three formats use 13 as a read row and 10 as an existing receipt.
const batches = { empty: [13], known: [10, 13], new: [11, 11, 12, 10, 13] };
function responseBody(
  url: URL,
  batch: keyof typeof batches
): { identity: boolean; text: string; format: 'html' | 'json' } {
  const rows = batches[batch];
  const json = (value: unknown, identity = false) => ({
    text: JSON.stringify(value),
    format: 'json' as const,
    identity
  });
  const html = (text: string, identity = false) => ({ text, format: 'html' as const, identity });
  if (url.origin === 'https://linux.do') {
    if (url.pathname === '/session/current.json') return json({ current_user: { username: userIds.linuxdo } }, true);
    if (url.pathname === '/chat/api/me/channels') {
      return json({ direct_message_channels: [], public_channels: [], tracking: { channel_tracking: {} } });
    }
    if (url.pathname === '/notifications') {
      return json({
        total_rows_notifications: rows.length,
        notifications: rows.map((id) => ({
          id,
          notification_type: 2,
          read: id === 13,
          acting_user_name: 'fixture-actor'
        }))
      });
    }
  }
  if (url.origin === 'https://www.nodeseek.com') {
    if (url.pathname === '/') {
      const identity = encodeNodeSeekPayload({ user: { member_id: 7, member_name: 'fixture' } });
      return html(`<script id="temp-script">${identity}</script>`, true);
    }
    if (url.pathname === '/api/notification/unread-count')
      return json({ atMe: 0, reply: 0, message: new Set(rows.filter((id) => id !== 13)).size });
    if (url.pathname === '/api/notification/at-me/list') return json({ atList: [] });
    if (url.pathname === '/api/notification/reply-to-me/list') return json({ replyList: [] });
    if (url.pathname === '/api/notification/message/list') {
      return json({ msgArray: rows.map((id) => ({ id, sender_id: 9, receiver_id: 7, viewed: id === 13 })) });
    }
  }
  if (url.origin === 'https://www.yaohuo.me') {
    if (url.pathname === '/wapindex.aspx') {
      return html(
        '<div class="top2"><a href="/myfile.aspx">我的地盘</a><a href="/bbs/userinfo.aspx?touserid=7">空间</a><a href="/bbs/book_list_search.aspx">帖子</a><a href="/bbs/messagelist.aspx">信箱</a></div>',
        true
      );
    }
    if (url.pathname === '/bbs/messagelist.aspx') {
      return html(
        '<ul class="msglist-rows">' +
          rows
            .map(
              (id) =>
                `<li><a class="msglist-row${id === 13 ? '' : ' is-unread'}" href="/bbs/messagelist_view.aspx?id=${id}"><span class="msglist-text">fixture</span><span class="msglist-from">fixture-actor</span><time class="msglist-time">今天</time></a></li>`
            )
            .join('') +
          '</ul><div class="showpage">1/1 页</div>'
      );
    }
  }
  throw new Error(`Unexpected fixture request ${url.origin}${url.pathname}`);
}

type NetworkMode = 'immediate' | 'delayed' | 'stalled';
const fixedReplies = new Map<string, ReturnType<typeof responseBody>>();
function round(batch: keyof typeof batches, mode: NetworkMode = 'immediate') {
  const requests = { identity: 0, inbox: 0, counts: 0, aborted: 0, responseBodyBytes: 0 };
  const inboxStarted = Promise.withResolvers<void>();
  const unexpected: unknown[] = [];
  harness.presentations.length = 0;
  harness.storageWrites = [];
  harness.sqlStatements = [];
  harness.sqliteOpens = 0;
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    let reply: ReturnType<typeof responseBody>;
    try {
      if ((init?.method ?? 'GET') !== 'GET') throw new Error('Fixture accepts only GET');
      const canonical = new URL(input);
      if (canonical.pathname === '/api/notification/unread-count') requests.counts++;
      const key = `${batch}:${canonical.origin}${canonical.pathname}`;
      reply = fixedReplies.get(key) ?? responseBody(canonical, batch);
      fixedReplies.set(key, reply);
    } catch (error) {
      unexpected.push(error);
      throw error;
    }
    if (reply.identity) requests.identity++;
    else if (++requests.inbox === 5) inboxStarted.resolve();
    if (mode === 'delayed') await new Promise((resolve) => setTimeout(resolve, 20));
    if (mode === 'stalled' && !reply.identity) {
      return new Promise<Response>((_resolve, reject) => {
        const abort = () => {
          requests.aborted++;
          reject(new DOMException('Canceled fixture', 'AbortError'));
        };
        if (init?.signal?.aborted) abort();
        else init?.signal?.addEventListener('abort', abort, { once: true });
      });
    }
    requests.responseBodyBytes += Buffer.byteLength(reply.text);
    return new Response(reply.text, {
      headers: { 'content-type': reply.format === 'json' ? 'application/json' : 'text/html; charset=utf-8' }
    });
  });
  if (!harness.registeredTask) throw new Error('Background task was not registered');
  const started = performance.now();
  const done = harness.registeredTask().then((status) => {
    const elapsedMs = performance.now() - started;
    if (unexpected.length) throw unexpected[0];
    return {
      status,
      ...requests,
      sqliteOpens: harness.sqliteOpens,
      sqlStatements: harness.sqlStatements,
      storageWrites: harness.storageWrites,
      elapsedMs,
      presentations: harness.presentations.map(({ source, body, at }) => ({ source, body, elapsedMs: at - started }))
    };
  });
  return { done, requests, inboxStarted: inboxStarted.promise };
}

function assertDelivered(state: NotificationState, hasNew: boolean) {
  for (const source of notificationSources) {
    const expected = (hasNew ? [10, 11, 12] : [10]).map((id) => messageId(source, id));
    expect(state.sources[source].deliveredIds.toSorted()).toEqual(expected.toSorted());
  }
}

function percentile(values: number[], ratio: number) {
  if (!values.length) return null;
  return Number(values.toSorted((a, b) => a - b)[Math.ceil(values.length * ratio) - 1]!.toFixed(2));
}

function tally(labels: string[]) {
  const counts: Record<string, number> = {};
  for (const label of labels) counts[label] = (counts[label] ?? 0) + 1;
  return counts;
}

function sqliteCall(sql: string) {
  if (sql.includes('FROM reader_meta')) return 'settingsRead';
  if (sql.includes('FROM sqlite_master')) return 'tableList';
  if (sql === 'PRAGMA user_version') return 'userVersion';
  if (sql.startsWith('PRAGMA busy_timeout')) return 'connectionPragmas';
  return 'other';
}

describe('registered background task through source transports and digest storage', () => {
  it('rechecks identity and fresh counts on an empty NodeSeek inbox, then catches new private messages once', async () => {
    await seed(true);
    expect(await round('empty').done).toMatchObject({ identity: 3, counts: 0, inbox: 6, presentations: [] });
    expect(await round('empty').done).toMatchObject({ identity: 3, counts: 1, inbox: 4, presentations: [] });
    const newMail = await round('new').done;
    expect(newMail).toMatchObject({ identity: 3, counts: 1, inbox: 7 });
    expect(newMail.presentations.map(({ source }) => source).sort()).toEqual([...notificationSources].sort());
    assertDelivered(await loadNotificationState(), true);
    expect((await round('new').done).presentations).toEqual([]);
  });

  it.each(['disabled', 'no-new', 'new', 'replay', 'delayed'] as const)(
    'measures %s with three enabled fixture accounts',
    async (scenario) => {
      const batch = scenario === 'no-new' ? 'known' : 'new';
      const allowed = scenario !== 'disabled';
      const delivers = scenario === 'new' || scenario === 'delayed';
      const network = scenario === 'delayed' ? 'delayed' : 'immediate';
      await seed(allowed);
      if (scenario === 'replay') await round('new').done;
      const initialLedger = harness.storage.get(NOTIFICATION_STORAGE_KEY)!;
      const before: NotificationState = JSON.parse(initialLedger);
      await round(batch, network).done;
      const samples = [];
      const cpuStart = process.cpuUsage();
      for (let iteration = 0; iteration < 31; iteration++) {
        harness.storage.set(NOTIFICATION_STORAGE_KEY, initialLedger);
        const result = await round(batch, network).done;
        samples.push({ ...result, ledger: harness.storage.get(NOTIFICATION_STORAGE_KEY)! });
      }
      const { user, system } = process.cpuUsage(cpuStart);
      const expectedUnread = allowed ? batches[batch].filter((id) => id !== 13) : [];
      const uniqueUnread = [...new Set(expectedUnread)];
      const expectedNew = notificationSources.flatMap((source) =>
        uniqueUnread
          .map((id) => ({ source, id: messageId(source, id) }))
          .filter(({ id }) => !before.sources[source].deliveredIds.includes(id))
      );
      let missedIds = 0;
      let extraDigests = 0;
      for (const result of samples) {
        expect(result).toMatchObject({
          status: 'success',
          aborted: 0,
          identity: allowed ? 3 : 0,
          inbox: allowed ? 6 : 0
        });
        const ledger: NotificationState = JSON.parse(result.ledger);
        const presentingSources = new Set(result.presentations.map((digest) => digest.source));
        missedIds += expectedNew.filter(
          ({ source, id }) => !presentingSources.has(source) || !ledger.sources[source].deliveredIds.includes(id)
        ).length;
        extraDigests +=
          result.presentations.length -
          new Set(
            result.presentations
              .filter(({ source }) => expectedNew.some((message) => message.source === source))
              .map(({ source }) => source)
          ).size;
        expect(result.presentations.map(({ source }) => source).sort()).toEqual(
          delivers ? [...notificationSources].sort() : []
        );
        expect(result.sqliteOpens).toBe(1);
        expect(result.sqlStatements.map(sqliteCall)).not.toContain('other');
        expect(result.storageWrites).toEqual(allowed ? notificationSources.map(() => NOTIFICATION_STORAGE_KEY) : []);
        assertDelivered(ledger, delivers || scenario === 'replay');
        for (const source of notificationSources) {
          const row = ledger.sources[source];
          expect(row.backgroundCheck).toEqual(allowed ? { at: row.lastSuccessAt, outcome: 'success' } : undefined);
        }
        for (const entry of result.presentations) expect(entry.body).toContain('另有 1 条新互动');
      }
      expect({ missedIds, extraDigests }).toEqual({ missedIds: 0, extraDigests: 0 });
      const { identity, inbox, responseBodyBytes, sqliteOpens, sqlStatements, storageWrites } = samples[0]!;
      const elapsed = samples.map((entry) => entry.elapsedMs);
      const arrivals = samples.flatMap((entry) => entry.presentations.map((digest) => digest.elapsedMs));
      process.stdout.write(
        `PERF ${JSON.stringify({
          scenario,
          samples: samples.length,
          identity,
          inbox,
          responseBodyBytes,
          sqliteOpens,
          sqliteCalls: sqlStatements.length,
          sqliteCallTypes: tally(sqlStatements.map(sqliteCall)),
          ledgerWrites: storageWrites.length,
          digestCalls: samples[0]!.presentations.length,
          eligibleNewIds: expectedNew.length,
          duplicateInputPerRound: (expectedUnread.length - uniqueUnread.length) * notificationSources.length,
          alreadyDeliveredPerRound: uniqueUnread.length * notificationSources.length - expectedNew.length,
          missedIds,
          extraDigests,
          elapsedP50Ms: percentile(elapsed, 0.5),
          elapsedP95Ms: percentile(elapsed, 0.95),
          pollToNativeP50Ms: percentile(arrivals, 0.5),
          pollToNativeP95Ms: percentile(arrivals, 0.95),
          batchProcessCpuMs: (user + system) / 1000
        })}\n`
      );
    }
  );

  it('aborts five in-flight inbox reads at the production deadline, then recovers every unique eligible ID on retry', async () => {
    await seed(true);
    const before = await loadNotificationState();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const pending = round('new', 'stalled');
      await pending.inboxStarted;
      const virtualDeadlineMs = 50_000;
      await vi.advanceTimersByTimeAsync(virtualDeadlineMs - 1);
      expect(pending.requests).toMatchObject({ inbox: 5, aborted: 0 });
      expect(await Promise.race([pending.done, Promise.resolve('pending')])).toBe('pending');
      await vi.advanceTimersByTimeAsync(1);
      const result = await pending.done;
      expect(result).toMatchObject({
        status: 'failed',
        identity: 3,
        inbox: 5,
        aborted: 5,
        presentations: []
      });
      expect(result.storageWrites).toEqual(notificationSources.map(() => NOTIFICATION_STORAGE_KEY));
      const timedOut = await loadNotificationState();
      for (const source of notificationSources) {
        expect(timedOut.sources[source]).toEqual({
          ...before.sources[source],
          backgroundCheck: { at: expect.any(String), outcome: 'timeout' }
        });
      }
      process.stdout.write(
        `PERF ${JSON.stringify({
          scenario: 'deadline',
          virtualDeadlineMs,
          identity: result.identity,
          inbox: result.inbox,
          aborted: result.aborted,
          responseBodyBytes: result.responseBodyBytes,
          ledgerWrites: result.storageWrites.length,
          digestCalls: result.presentations.length,
          pendingIdsUntilRetry: 6
        })}\n`
      );
    } finally {
      vi.useRealTimers();
    }
    const retry = await round('new').done;
    expect(retry.presentations).toHaveLength(3);
    assertDelivered(await loadNotificationState(), true);
    expect((await round('new').done).presentations).toEqual([]);
  });
});
