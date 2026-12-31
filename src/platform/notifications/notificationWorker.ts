import { sourceCatalog, type NotificationSource } from '@/domain/forum/sourceCatalog';
import {
  NOTIFICATION_DELIVERY_ROW_LIMIT as scanLimit,
  NOTIFICATION_RECEIPT_LIMIT,
  notificationPageError
} from '@/domain/notifications/notificationQuality';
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
  NotificationDeliveryRow,
  NotificationPage,
  NotificationUnreadSnapshot,
  ForumNotification
} from '@/domain/notifications/models';
import { createKeyedSerialRunner } from '@/platform/concurrency/keyedSerialRunner';
import type { Fetcher } from '@/platform/network/request';
import {
  beginDiagnosticTrace,
  finishDiagnosticTrace,
  hintDiagnosticOutcome,
  markDiagnosticStage,
  recordDiagnosticError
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
  type recordNotificationDelivery,
  type NotificationDeliveryScope,
  type NotificationDeliveryScanFields,
  type NotificationContentDisableGuard,
  type NotificationDeliveryCommit
} from './notificationStore';

const nodeSeekFullCheckIntervalMs = 30 * 60_000;
type Deadline = ReturnType<typeof createNotificationWorkerDeadline>;
type SourceState = NotificationState['sources'][NotificationSource];
type DeliverySnapshot = Pick<NotificationUnreadSnapshot, 'total' | 'deliveryRows' | 'deliveryChatDirectory'>;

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
    readNodeSeekUnreadCount?(access: Access): Promise<number | undefined>;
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
    remember(
      scope: NotificationDeliveryScope,
      work: readonly ChatWork[],
      assertCurrent: () => Promise<unknown>
    ): Promise<unknown>;
  };
  store: {
    load(): Promise<NotificationState>;
    createGuardReader?(): () => Promise<NotificationState>;
    record(...args: Parameters<typeof recordNotificationDelivery>): Promise<{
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
  onBackgroundFailure?(source: NotificationSource, scope: NotificationDeliveryScope, error: unknown): Promise<unknown>;
  foregroundSnapshot?(source: NotificationSource): DeliverySnapshot | undefined;
  parentTrace?: DiagnosticTrace;
  captureDeliverySettlement?(settlement: Promise<void>): void;
}

interface DeliveryRun<A> {
  site: NotificationSource;
  scope: NotificationDeliveryScope;
  access: A;
  snapshot?: DeliverySnapshot;
  deadline: Deadline;
  trace: DiagnosticTrace;
  assertCurrent(): Promise<void>;
}

class Retired extends Error {}
class UnconfirmedAccount extends Retired {
  readonly reason = 'account-recheck-required';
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
  network: NotificationWorkerDependencies<A>['network'],
  { site, access, deadline, assertCurrent, snapshot }: DeliveryRun<A>,
  previous: SourceState
) {
  // Only a full scan with no eligible unread rows starts this interval. A count cannot extend it.
  const emptyAge = previous.nodeSeekEmptyAt ? Date.now() - Date.parse(previous.nodeSeekEmptyAt) : Infinity;
  const nodeSeekCountOnly =
    site === 'nodeseek' &&
    emptyAge >= 0 &&
    emptyAge < nodeSeekFullCheckIntervalMs &&
    (snapshot
      ? snapshot.total === 0
      : !!network.readNodeSeekUnreadCount && (await deadline.before(network.readNodeSeekUnreadCount(access))) === 0);
  const supplied = nodeSeekCountOnly ? [] : snapshot?.deliveryRows;
  const ordinary: NotificationDeliveryRow[] = [];
  const chat: NotificationDeliveryRow[] = [];
  const known = new Set(previous.deliveredIds);
  const seen = new Set<string>();
  let scanned = 0;
  let fresh = 0;
  function collect(row: NotificationDeliveryRow) {
    scanned++;
    if (row.chatNotification || row.chatTargetKind || row.kind === 'chat') {
      // Chat's baseline uses the first raw window, independent of ordinary delivery.
      if (scanned <= scanLimit) chat.push(row);
    } else if (
      ordinary.length < NOTIFICATION_RECEIPT_LIMIT &&
      !seen.has(row.id) &&
      row.unread &&
      (row.kind === 'mention' || row.kind === 'reply' || row.kind === 'private-message')
    ) {
      ordinary.push(row);
      if (!known.has(row.id)) fresh++;
    }
    seen.add(row.id);
  }

  let window: ChatNotificationWindow;
  if (supplied) {
    supplied.forEach(collect);
    window =
      supplied.length >= scanLimit
        ? { kind: 'truncated', firstPageTimeMs: newestTimestamp(supplied) }
        : { kind: 'complete' };
    return { ordinary, chat, window, nodeSeekCountOnly };
  }

  const cursors = new Set<string>();
  let cursor: string | undefined;
  let firstPageTimeMs: number | undefined;
  while (true) {
    await assertCurrent();
    const limit = Math.min(scanLimit, NOTIFICATION_RECEIPT_LIMIT - scanned);
    const page = await deadline.before(network.listPage(site, access, deadline.signal, cursor, limit));
    const error = notificationPageError(page.quality);
    if (error) throw error;
    if (cursor === undefined) firstPageTimeMs = page.responseDateMs ?? newestTimestamp(page.items);
    for (const item of page.items) collect(asRow(item));
    if (!page.hasMore || scanned >= NOTIFICATION_RECEIPT_LIMIT || (previous.baselineReady && fresh >= scanLimit)) {
      window = { kind: page.hasMore || scanned > scanLimit ? 'truncated' : 'complete', firstPageTimeMs };
      return { ordinary, chat, window, nodeSeekCountOnly };
    }
    if (!page.cursor || cursors.has(page.cursor)) throw notificationPageError('partial');
    cursor = page.cursor;
    cursors.add(cursor);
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
  { access, scope, deadline, assertCurrent, trace, snapshot }: DeliveryRun<A>,
  previous: SourceState,
  inbox: Awaited<ReturnType<typeof scanInbox>>
) {
  const channels = new Map<string, ChatChannelHistory>();
  const tails = new Map<string, ChatThreadTail>();
  const confirmations = new Map<number, ChatThreadConfirmation>();
  const { reader } = chat;
  const window = inbox.window;
  const notifications = inbox.chat;
  let incomplete = false;
  const partial = (reason: DiagnosticReason) => {
    incomplete = true;
    hintDiagnosticOutcome(trace, 'partial', { reason });
  };
  const optional = async <T>(action: () => Promise<T>) => {
    try {
      return await action();
    } catch (error) {
      if (error instanceof Retired || error === deadline.error) throw error;
      partial(normalizeDiagnosticReason(error));
    }
  };
  if (!canObserveChat(previous.chat, window)) {
    partial('unconfirmed');
    return { window, notifications, directory: undefined, channels, tails, confirmations, incomplete };
  }
  const directory =
    snapshot?.deliveryChatDirectory ??
    (await optional(() => chatWindow(deadline, 5000, (signal) => reader.readDirectory({ ...access, signal }))));
  if (directory) {
    const { channels: requests, threads, overflow } = planChatReads(previous.chat, directory);
    if (overflow) partial('unconfirmed');
    await chatWindow(deadline, 12000, async (signal) => {
      const probe = { ...access, signal };
      const history = requests.map(
        (request) => () =>
          reader.readChannel(request, probe, (result) => {
            if (!signal.aborted) channels.set(request.channelId, result);
          })
      );
      const replies = threads.map(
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
    if (!incomplete && (channels.size < requests.length || tails.size < threads.length)) partial('timeout');
    if (
      [...channels.values()].some((entry) => entry.coverage === 'interrupted') ||
      [...tails.values()].some((entry) => entry.progress.kind === 'continue')
    )
      partial('unconfirmed');
  } else if (!incomplete) partial('timeout');
  await assertCurrent();
  const observed = prepareChatDelivery({ window, notifications, directory, channels, tails, confirmations });
  const { toConfirm, work, overflow } = decideChatDelivery(previous.chat, observed, new Set(previous.deliveredIds));
  if (work.length) await chat.remember(scope, work, assertCurrent);
  if (notifications.some((item) => item.chatNotification && !item.chatMessageId)) partial('invalid_response');
  else if (overflow) partial('unconfirmed');
  if (toConfirm.length)
    await chatWindow(deadline, 5000, async (signal) => {
      for (const target of toConfirm.slice(0, scanLimit)) {
        if (signal.aborted) return;
        const found = await optional(() => reader.confirmThread(target, { ...access, signal }));
        if (found && !signal.aborted) confirmations.set(target.messageId, found);
      }
    });
  if (!incomplete && confirmations.size < toConfirm.length) partial('timeout');
  return { ...observed, incomplete };
}

type LedgerChange = { staged?: string; receipt?: { rollback(): Promise<unknown> } };

async function replaceDigest<A extends NotificationWorkerAccess>(
  deps: NotificationWorkerDependencies<A>,
  { site, scope, trace, deadline, assertCurrent }: DeliveryRun<A>,
  rows: NotificationDeliveryRow[],
  fields: NotificationDeliveryScanFields,
  previous: SourceState,
  validateCommit: () => Promise<unknown>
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
    throw new UnconfirmedAccount();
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
  const snapshot = deps.flow === 'foreground' ? deps.foregroundSnapshot?.(site) : undefined;
  const run = { site, scope, access, snapshot, deadline, trace, assertCurrent };
  const inbox = await scanInbox(network, run, previous);
  await assertCurrent();
  const chat = site === 'linuxdo' && deps.chat ? await collectChat(deps.chat, run, previous, inbox) : undefined;
  const fields = {
    lastSuccessAt: new Date().toISOString(),
    flow: deps.flow ?? 'background',
    nodeSeekCountOnly: inbox.nodeSeekCountOnly,
    chat
  };
  const current = await deadline.before(validate());
  if (!(await deadline.before(system.permissionGranted()))) throw new Retired();
  return replaceDigest(deps, run, inbox.ordinary, fields, current, validate);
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
            if (error instanceof Retired && !(error instanceof UnconfirmedAccount)) return;
          } else {
            ++total.failedSources;
            const reason = normalizeDiagnosticReason(error);
            finishDiagnosticTrace(child, 'failure', { source: site, reason });
            const outcome = reason === 'parse_empty' ? 'failure' : 'partial';
            hintDiagnosticOutcome(trace, outcome, { reason });
            if (deps.parentTrace) hintDiagnosticOutcome(deps.parentTrace, outcome, { reason });
          }
          if (deps.flow !== 'foreground' && deps.onBackgroundFailure) {
            try {
              await deps.onBackgroundFailure(site, scope, error);
            } catch (writeError) {
              recordDiagnosticError('app', 'notification-background-task', writeError);
            }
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
