import { sourceCatalog, type NotificationSource } from '@/domain/forum/sourceCatalog';
import {
  canObserveChat,
  planChatReads,
  decideChatDelivery,
  prepareChatDelivery,
  type ChatDeliveryReader,
  type ChatWork,
  type ChatChannelHistory,
  type ChatNotificationWindow,
  type ChatThreadConfirmation,
  type ChatThreadTail
} from '@/domain/notifications/chatDelivery';
import type {
  ChatDirectory,
  NotificationDeliveryRow,
  NotificationPage,
  ForumNotification
} from '@/domain/notifications/models';
import { createKeyedSerialRunner } from '@/platform/concurrency/keyedSerialRunner';
import type { Fetcher } from '@/platform/network/request';
import {
  beginDiagnosticTrace,
  finishDiagnosticTrace,
  hintDiagnosticOutcome,
  markDiagnosticStage
} from '@/platform/diagnostics/diagnostics';
import {
  normalizeDiagnosticReason,
  type DiagnosticFields,
  type DiagnosticReason,
  type DiagnosticTrace
} from '@/platform/diagnostics/diagnosticPolicy';
import { createNotificationWorkerDeadline } from './notificationWorkerDeadline';
import {
  advanceNotificationDelivery,
  notificationDeliveryAllowed,
  readNotificationDeliveryScope,
  type NotificationState,
  type NotificationDeliveryScope,
  type NotificationDeliveryScanFields,
  type NotificationContentDisableGuard,
  type NotificationDeliveryCommit
} from './notificationStore';

const scanLimit = 60;
type Deadline = ReturnType<typeof createNotificationWorkerDeadline>;
type SourceState = NotificationState['sources'][NotificationSource];

export function buildSourceNotificationDigest<Row extends NotificationDeliveryRow>(
  source: NotificationSource,
  items: readonly Row[]
) {
  const first = items[0];
  if (!first) throw new Error('没有可投递的新消息');
  let newest = first;
  let latest = -Infinity;
  for (const item of items) {
    const value = item.createdAt;
    const time = value === null ? -Infinity : Date.parse(value);
    if (Number.isNaN(time)) break;
    if (time > latest) {
      latest = time;
      newest = item;
    }
  }
  const actor = newest.actor.name || '站内消息';
  const action =
    newest.kind === 'chat'
      ? '有新聊天消息'
      : newest.kind === 'mention'
        ? actor + '提到了你'
        : newest.kind === 'private-message'
          ? actor + '发来了私信'
          : newest.kind === 'reply'
            ? actor + '发表了回复'
            : actor + '有新互动';
  return {
    title: sourceCatalog[source].label,
    body: action + (items.length > 1 ? '，另有 ' + (items.length - 1) + ' 条新互动' : '')
  };
}

export function notificationIdentifiersForIdentity(source: NotificationSource, identityKey: string) {
  const base = 'wz-message-' + source + '-' + encodeURIComponent(identityKey);
  return [base, base + '-a', base + '-b'];
}
type NotificationDigest = ReturnType<typeof buildSourceNotificationDigest>;
interface NotificationWorkerAccess {
  fetcher: Fetcher;
  identityKey: string;
  userId: string;
  signal?: AbortSignal;
}
export interface NotificationWorkerDependencies<Access extends NotificationWorkerAccess = NotificationWorkerAccess> {
  sources: readonly NotificationSource[];
  sourceAllowed(source: NotificationSource): boolean | null | Promise<boolean | null>;
  candidateCurrent(source: NotificationSource, identityKey: string): boolean | Promise<boolean>;
  network: {
    restoreProxy(): Promise<void>;
    probeAccess(
      source: NotificationSource,
      signal: AbortSignal,
      assertCurrent: () => Promise<void>
    ): Promise<Access | null>;
    listPage(
      source: NotificationSource,
      access: Access,
      signal: AbortSignal,
      cursor: string | null | undefined,
      limit: number
    ): Promise<NotificationPage>;
  };
  chat?: {
    reader: ChatDeliveryReader<Access>;
    foregroundDirectory?: ChatDirectory;
    remember(
      scope: NotificationDeliveryScope,
      work: readonly ChatWork[],
      assertCurrent: () => Promise<unknown>
    ): Promise<unknown>;
  };
  store: {
    load(): Promise<NotificationState>;
    createGuardReader?(): () => Promise<NotificationState>;
    record(
      source: NotificationSource,
      scope: NotificationDeliveryScope,
      scannedIds: string[],
      fields: NotificationDeliveryScanFields,
      delivery?: NotificationDeliveryCommit,
      assertCurrent?: () => Promise<unknown>
    ): Promise<{
      committed: boolean;
      newIds: string[];
      rollback(): Promise<unknown>;
    }>;
    clearForContentDisable(source: NotificationSource, guard: NotificationContentDisableGuard): Promise<unknown>;
  };
  system: {
    permissionGranted(): Promise<boolean>;
    reconcileDigests(
      source: NotificationSource,
      identityKey: string,
      currentIdentifier: string | undefined
    ): Promise<void>;
    presentDigest(
      source: NotificationSource,
      digest: NotificationDigest,
      identifier: string,
      assertCurrent: () => Promise<void>
    ): Promise<string>;
    dismissDigest(identifier: string): Promise<void>;
  };
  deadlineMs?: number;
  deadline?: ReturnType<typeof createNotificationWorkerDeadline>;
  flow?: 'foreground' | 'background';
  foregroundRows?(source: NotificationSource): readonly NotificationDeliveryRow[] | undefined;
  parentTrace?: DiagnosticTrace;
  captureDeliverySettlement?(settlement: Promise<void>): void;
}

class Retired extends Error {}
class BadPage extends Error {
  constructor(readonly reason: 'parse_empty' | 'invalid_response') {
    super(reason);
  }
}

function asRow(item: ForumNotification): NotificationDeliveryRow {
  const {
    id,
    source,
    kind,
    actor: { name },
    createdAt,
    unread,
    chatMessageId,
    chatNotification,
    target
  } = item;
  const row = { id, source, kind, actor: { name }, createdAt, unread, chatMessageId, chatNotification };
  switch (target.type) {
    case 'chat-thread':
      return { ...row, chatTargetKind: 'thread', chatChannelId: target.channelId, chatThreadId: target.threadId };
    case 'chat-channel':
      return { ...row, chatTargetKind: 'channel', chatChannelId: target.channelId };
    default:
      return row;
  }
}

function splitInbox(rows: readonly NotificationDeliveryRow[], window: ChatNotificationWindow) {
  const seen = new Set<string>();
  const chat: NotificationDeliveryRow[] = [];
  const ordinary: NotificationDeliveryRow[] = [];
  for (const item of rows) {
    if (item.chatNotification || item.chatTargetKind || item.kind === 'chat') chat.push(item);
    else if (
      !seen.has(item.id) &&
      item.unread &&
      (item.kind === 'mention' || item.kind === 'reply' || item.kind === 'private-message')
    )
      ordinary.push(item);
    seen.add(item.id);
  }
  return { ordinary, chat, window };
}

function newestTimestamp(rows: readonly NotificationDeliveryRow[]) {
  let newest: number | undefined;
  for (const { createdAt } of rows) {
    if (!createdAt || !createdAt.endsWith('Z')) continue;
    const time = Date.parse(createdAt);
    if (Number.isFinite(time) && createdAt.slice(0, 10) === new Date(time).toISOString().slice(0, 10))
      newest = Math.max(time, newest ?? time);
  }
  return newest;
}

async function scanInbox<A extends NotificationWorkerAccess>(
  deps: NotificationWorkerDependencies<A>,
  site: NotificationSource,
  access: A,
  deadline: Deadline,
  assertCurrent: () => Promise<void>
) {
  const pushed = deps.flow === 'foreground' ? deps.foregroundRows?.(site) : undefined;
  if (pushed)
    return splitInbox(
      pushed.slice(0, scanLimit),
      pushed.length >= scanLimit
        ? { kind: 'truncated', firstPageTimeMs: newestTimestamp(pushed) }
        : { kind: 'complete' }
    );
  const rows: NotificationDeliveryRow[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  let firstPageTimeMs: number | undefined;
  while (true) {
    await assertCurrent();
    const page = await deadline.before(
      deps.network.listPage(site, access, deadline.signal, cursor, scanLimit - rows.length)
    );
    if (page.quality !== 'complete') throw new BadPage(page.quality === 'invalid' ? 'parse_empty' : 'invalid_response');
    if (cursor === undefined) firstPageTimeMs = page.responseDateMs ?? newestTimestamp(page.items);
    const left = scanLimit - rows.length;
    rows.push(...page.items.slice(0, left).map(asRow));
    if (page.items.length > left || (page.hasMore && rows.length === scanLimit))
      return splitInbox(rows, { kind: 'truncated', firstPageTimeMs });
    if (!page.hasMore) return splitInbox(rows, { kind: 'complete', firstPageTimeMs });
    if (!page.cursor || seen.has(page.cursor)) throw new BadPage('invalid_response');
    cursor = page.cursor;
    seen.add(cursor);
  }
}

// Chat history is optional. Reserve time for exact thread confirmation and committing ordinary notifications.
async function chatWindow<T>(deadline: Deadline, reserve: number, read: (signal: AbortSignal) => Promise<T>) {
  const duration = deadline.remainingMs() - reserve;
  if (duration <= 0) return;
  const controller = new AbortController();
  const canceled = new Promise<undefined>((resolve) =>
    controller.signal.addEventListener('abort', () => resolve(undefined), { once: true })
  );
  const timer = setTimeout(() => controller.abort(), duration);
  try {
    return await Promise.race([canceled, read(controller.signal)]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

async function collectChat<A extends NotificationWorkerAccess>(
  chat: NonNullable<NotificationWorkerDependencies<A>['chat']>,
  access: A,
  scope: NotificationDeliveryScope,
  previous: SourceState,
  inbox: ReturnType<typeof splitInbox>,
  deadline: Deadline,
  assertCurrent: () => Promise<void>,
  trace: DiagnosticTrace
) {
  const channels = new Map<string, ChatChannelHistory>();
  const tails = new Map<string, ChatThreadTail>();
  const confirmations = new Map<number, ChatThreadConfirmation>();
  const { reader } = chat;
  const window = inbox.window;
  const notifications = inbox.chat;
  const optional = async <T>(action: () => Promise<T>) => {
    try {
      return await action();
    } catch (error) {
      if (error instanceof Retired || error === deadline.error) throw error;
      hintDiagnosticOutcome(trace, 'partial', { reason: normalizeDiagnosticReason(error) });
    }
  };
  if (!canObserveChat(previous.chat, window)) return;
  const directory =
    chat.foregroundDirectory ??
    (await optional(() => chatWindow(deadline, 5000, (signal) => reader.readDirectory({ ...access, signal }))));
  if (directory) {
    const { channels: requests, threads } = planChatReads(previous.chat, directory);
    await chatWindow(deadline, 12000, async (signal) => {
      const probe = { ...access, signal };
      const history = requests.slice(0, scanLimit).map(
        (request) => () =>
          reader.readChannel(request, probe, (result) => {
            if (!signal.aborted) channels.set(request.channelId, result);
          })
      );
      const replies = threads.slice(0, scanLimit).map(
        (request) => () =>
          reader.readThreadTail(request, probe, (result) => {
            if (!signal.aborted) tails.set(request.channelId + ':' + request.threadId, result);
          })
      );
      const queue = [...replies, ...history].values();
      const drain = async () => {
        for (const read of queue) {
          if (signal.aborted) return;
          await optional(read);
        }
      };
      await Promise.all([drain(), drain(), drain()]);
    });
  }
  await assertCurrent();
  const observed = prepareChatDelivery({ window, notifications, directory, channels, tails, confirmations });
  const { toConfirm, work, overflow } = decideChatDelivery(previous.chat, observed, new Set(previous.deliveredIds));
  if (work.length) await chat.remember(scope, work, assertCurrent);
  if (overflow || notifications.some((item) => item.chatNotification && !item.chatMessageId))
    hintDiagnosticOutcome(trace, 'partial', { reason: 'invalid_response' });
  if (toConfirm.length)
    await chatWindow(deadline, 5000, async (signal) => {
      for (const target of toConfirm.slice(0, scanLimit)) {
        if (signal.aborted) return;
        const found = await optional(() => reader.confirmThread(target, { ...access, signal }));
        if (found && !signal.aborted) confirmations.set(target.messageId, found);
      }
    });
  return observed;
}

type LedgerChange = { staged?: string; receipt?: { rollback(): Promise<unknown> } };

async function replaceDigest<A extends NotificationWorkerAccess>(
  deps: NotificationWorkerDependencies<A>,
  site: NotificationSource,
  scope: NotificationDeliveryScope,
  rows: NotificationDeliveryRow[],
  fields: NotificationDeliveryScanFields,
  previous: SourceState,
  trace: DiagnosticTrace,
  deadline: Deadline,
  assertCurrent: () => Promise<void>,
  validateCommit: () => Promise<void>
) {
  const { system, store } = deps;
  const ids = rows.map((row) => row.id);
  const { newIds, chatRows } = advanceNotificationDelivery(previous, scope.identityKey, ids, fields);
  const candidates = new Set(newIds);
  const digestRows = [...rows, ...chatRows].filter((row) => candidates.has(row.id));
  const previousIdentifier = previous.notificationIdentifier;
  const change: LedgerChange = {};
  const stage = async <T>(
    phase: 'apply' | 'persist' | 'rollback',
    state: DiagnosticFields['state'],
    task: () => Promise<T>
  ) => {
    try {
      const value = await task();
      markDiagnosticStage(trace, phase, { state, result: 'success' });
      return value;
    } catch (error) {
      markDiagnosticStage(trace, phase, { state, result: 'failure', reason: normalizeDiagnosticReason(error) });
      throw error;
    }
  };
  try {
    let delivery: NotificationDeliveryCommit | undefined;
    if (digestRows.length) {
      const [, a, b] = notificationIdentifiersForIdentity(site, scope.identityKey);
      const next = (a === previousIdentifier ? b : a)!;
      change.staged = next;
      const digest = buildSourceNotificationDigest(site, digestRows);
      change.staged = await stage('apply', 'present', () => system.presentDigest(site, digest, next, assertCurrent));
      delivery = { expectedNewIds: newIds, previousIdentifier, notificationIdentifier: change.staged };
    }
    await assertCurrent();
    const receipt = await stage('persist', 'persisted', () =>
      store.record(site, scope, ids, fields, delivery, delivery ? undefined : validateCommit)
    );
    if (!receipt.committed) throw new Retired();
    change.receipt = receipt;
    await assertCurrent();
    if (delivery && previousIdentifier && previousIdentifier !== change.staged)
      await stage('apply', 'dismiss-previous', () => system.dismissDigest(previousIdentifier));
    return receipt.newIds.length;
  } catch (error) {
    // A successful late commit belongs to the next reconciliation, even if this run can no longer inspect it.
    if (change.receipt && deadline.signal.aborted) throw error;
    if (change.receipt) {
      const receipt = change.receipt;
      try {
        await stage('rollback', 'rollback-delivery', () => receipt.rollback());
      } catch {
        if (await system.permissionGranted().catch(() => false)) throw error;
      }
    }
    if (change.staged) {
      const staged = change.staged;
      await stage('rollback', 'dismiss-staged', () => system.dismissDigest(staged)).catch(() => undefined);
    }
    if (change.receipt && (await deps.sourceAllowed(site)) === false) {
      await stage('rollback', 'clear-disabled-source', () =>
        store.clearForContentDisable(site, {
          ...scope,
          sourceStillDisabled: async () => (await deps.sourceAllowed(site)) === false
        })
      );
    }
    throw error;
  }
}

async function deliver<A extends NotificationWorkerAccess>(
  deps: NotificationWorkerDependencies<A>,
  site: NotificationSource,
  scope: NotificationDeliveryScope,
  trace: DiagnosticTrace,
  deadline: Deadline
) {
  const { network, system, store } = deps;
  const { identityKey } = scope;
  const load = store.createGuardReader?.() ?? store.load;
  const validate = async () => {
    if (!(await deps.candidateCurrent(site, identityKey))) throw new Retired();
    const state = await load();
    if (!notificationDeliveryAllowed(state, site, scope) || (await deps.sourceAllowed(site)) !== true)
      throw new Retired();
    return state.sources[site];
  };
  const assertCurrent = async () => {
    if (deadline.signal.aborted) throw deadline.error;
    await deadline.before(validate());
  };
  await assertCurrent();
  const identity = await deadline.before(network.probeAccess(site, deadline.signal, assertCurrent));
  if (!identity || identity.identityKey !== identityKey || site + ':' + identity.userId !== identityKey)
    throw new Retired();
  const access = {
    ...identity,
    signal: deadline.signal,
    fetcher: async (input: string, init?: RequestInit) => {
      await assertCurrent();
      return identity.fetcher(input, init);
    }
  };
  const previous = await deadline.before(validate());
  await system.reconcileDigests(site, identityKey, previous.notificationIdentifier);
  await assertCurrent();
  const inbox = await scanInbox(deps, site, access, deadline, assertCurrent);
  await assertCurrent();
  const chat =
    site === 'linuxdo' && deps.chat
      ? await collectChat(deps.chat, access, scope, previous, inbox, deadline, assertCurrent, trace)
      : undefined;
  const fields = { lastSuccessAt: new Date().toISOString(), chat };
  const current = await deadline.before(validate());
  if (!(await deadline.before(system.permissionGranted()))) throw new Retired();
  return replaceDigest(deps, site, scope, inbox.ordinary, fields, current, trace, deadline, assertCurrent, async () => {
    await validate();
  });
}

// A timed-out worker still owns its account until Android and storage settle.
const deliveries = createKeyedSerialRunner<string>('after-reaction');

type RoundResult =
  | { status: 'success'; delivered: number; failedSources: number }
  | { status: 'failed'; reason: 'permission' | 'proxy' | 'deadline'; delivered: number; failedSources: number };

export async function runNotificationBackgroundWorker<A extends NotificationWorkerAccess>(
  deps: NotificationWorkerDependencies<A>
): Promise<RoundResult> {
  const deadline = deps.deadline ?? createNotificationWorkerDeadline(deps.deadlineMs);
  const trace = beginDiagnosticTrace('app', 'notification-worker', {
    parentTraceId: deps.parentTrace?.traceId,
    flow: deps.flow ?? 'background'
  });
  const total = { delivered: 0, failedSources: 0 };
  const complete = () => ({ status: 'success' as const, ...total });
  let state: DiagnosticFields['state'] = 'proxy-restore';
  try {
    await deadline.before(deps.network.restoreProxy());
    state = 'permission-check';
    if (!(await deadline.before(deps.system.permissionGranted()))) {
      finishDiagnosticTrace(trace, 'blocked', { state, reason: 'permission_denied' });
      return complete();
    }
    state = 'state-load';
    const initial = await deadline.before(deps.store.load());
    const eligible = deps.sources.flatMap((site) => {
      const scope = readNotificationDeliveryScope(initial, site);
      return scope ? [{ site, scope }] : [];
    });
    if (!initial.globalEnabled || !eligible.length) {
      finishDiagnosticTrace(trace, 'noop', { state: initial.globalEnabled ? 'no-enabled-sources' : 'global-disabled' });
      return complete();
    }
    state = 'active';
    const jobs = eligible.map(({ site, scope }) =>
      deliveries.run(scope.identityKey, async () => {
        const child = beginDiagnosticTrace('source', 'notification-delivery', {
          source: site,
          parentTraceId: trace.traceId
        });
        try {
          const delivered = await deliver(deps, site, scope, child, deadline);
          total.delivered += delivered;
          finishDiagnosticTrace(child, 'success', { source: site, delivered });
        } catch (error) {
          if (error instanceof Retired || error === deadline.error) {
            finishDiagnosticTrace(child, 'stale', {
              source: site,
              reason: error instanceof Retired ? 'stale' : 'timeout'
            });
          } else {
            ++total.failedSources;
            const reason: DiagnosticReason = error instanceof BadPage ? error.reason : normalizeDiagnosticReason(error);
            finishDiagnosticTrace(child, 'failure', { source: site, reason });
            const outcome = reason === 'parse_empty' ? 'failure' : 'partial';
            hintDiagnosticOutcome(trace, outcome, { reason });
            if (deps.parentTrace) hintDiagnosticOutcome(deps.parentTrace, outcome, { reason });
          }
        }
      })
    );
    const settlement = Promise.all(jobs).then(() => undefined);
    deps.captureDeliverySettlement?.(settlement);
    await deadline.before(settlement);
    finishDiagnosticTrace(trace, 'success', total);
    return complete();
  } catch (error) {
    const timedOut = error === deadline.error || deadline.signal.aborted;
    finishDiagnosticTrace(trace, 'failure', {
      ...total,
      state,
      reason: timedOut ? 'timeout' : normalizeDiagnosticReason(error)
    });
    if (timedOut) return { status: 'failed', reason: 'deadline', ...total };
    if (state === 'state-load' || state === 'active') throw error;
    return { status: 'failed', reason: state === 'proxy-restore' ? 'proxy' : 'permission', ...total };
  } finally {
    if (!deps.deadline) deadline.release();
  }
}
