import type { ForumNotification, NotificationDeliveryRow, NotificationPage } from '@/domain/notifications/models';
import {
  canObserveChat,
  chatApiId,
  decideChatDelivery,
  maxDefined,
  planChatReads,
  type ChatChannelHistory,
  type ChatDeliveryObservation,
  type ChatDeliveryReader,
  type ChatNotificationWindow,
  type ChatThreadConfirmation,
  type ChatThreadTail,
  type ChatWork
} from '@/domain/notifications/chatDelivery';
import { NOTIFICATION_DELIVERY_ROW_LIMIT, notificationPageError } from '@/domain/notifications/notificationQuality';
import { sourceCatalog, type NotificationSource } from '@/domain/forum/sourceCatalog';
import {
  beginDiagnosticTrace,
  finishDiagnosticTrace,
  hintDiagnosticOutcome,
  markDiagnosticStage,
  withDiagnosticFetcher
} from '@/platform/diagnostics/diagnostics';
import {
  normalizeDiagnosticReason,
  type DiagnosticFields,
  type DiagnosticPhase,
  type DiagnosticTrace
} from '@/platform/diagnostics/diagnosticPolicy';
import { sourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import { withAbortableTimeout, withFetchGuard, type Fetcher } from '@/platform/network/request';
import { createKeyedSerialRunner } from '@/platform/concurrency/keyedSerialRunner';
import { createNotificationWorkerDeadline } from './notificationWorkerDeadline';
import { createNotificationDeliveryAttempt } from './notificationDeliveryAttempt';
import {
  advanceNotificationDelivery,
  notificationDeliveryAllowed,
  notificationDeliveryPlanMatches,
  readNotificationDeliveryScope,
  type NotificationContentDisableGuard,
  type NotificationDeliveryCommit,
  type NotificationDeliveryScanFields,
  type NotificationDeliveryScope,
  type NotificationState
} from './notificationStore';

const actionText = {
  mention: '提到了你',
  reply: '回复了你的主题',
  'private-message': '发来了私信',
  chat: '有新聊天消息'
} as const;

export function buildSourceNotificationDigest<Row extends NotificationDeliveryRow>(
  source: NotificationSource,
  items: readonly Row[]
) {
  const latest = items
    .map((item) => ({ item, time: item.createdAt ? Date.parse(item.createdAt) : Number.NEGATIVE_INFINITY }))
    .sort((left, right) => right.time - left.time)[0]?.item;
  if (!latest || !(latest.kind in actionText)) throw new Error('没有可投递的新消息');
  const action = actionText[latest.kind as keyof typeof actionText];
  const extra = items.length > 1 ? `，另有 ${items.length - 1} 条新互动` : '';
  return {
    title: sourceCatalog[source].label,
    body: `${latest.kind === 'chat' ? '' : latest.actor.name}${action}${extra}`,
    data: { source }
  };
}

type NotificationDigest = ReturnType<typeof buildSourceNotificationDigest>;

interface NotificationWorkerAccess {
  fetcher?: Fetcher;
  identityKey: string;
  userId: string;
  signal?: AbortSignal;
}

export interface NotificationWorkerDependencies<Access extends NotificationWorkerAccess = NotificationWorkerAccess> {
  sources: readonly NotificationSource[];
  sourceAllowed(source: NotificationSource): boolean | Promise<boolean>;
  privateAccessAllowed?(source: NotificationSource, identityKey: string): boolean | Promise<boolean>;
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
    remember(
      scope: NotificationDeliveryScope,
      work: readonly ChatWork[],
      assertCurrent: () => Promise<unknown>
    ): Promise<unknown>;
  };
  store: {
    load(): Promise<NotificationState>;
    record(
      source: NotificationSource,
      scope: NotificationDeliveryScope,
      scannedIds: string[],
      fields: NotificationDeliveryScanFields,
      delivery?: NotificationDeliveryCommit,
      assertCurrent?: () => Promise<unknown>
    ): Promise<{ committed: boolean; newIds: string[]; rollback(): Promise<unknown> }>;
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
  // Foreground scheduling stays occupied until native cleanup and commits release their identity lanes.
  captureDeliverySettlement?(settlement: Promise<void>): void;
  now?: () => Date;
}

const deliverableKinds = new Set(['mention', 'reply', 'private-message']);
const CHAT_SCAN_MAX_MS = 12_000;
const DELIVERY_RESERVE_MS = 10_000;
const deliveries = createKeyedSerialRunner<string>();

function projectDeliveryRow(item: ForumNotification): NotificationDeliveryRow {
  const { target } = item;
  if (target.type === 'chat-channel') return { ...item, chatTargetKind: 'channel', chatChannelId: target.channelId };
  if (target.type === 'chat-thread')
    return { ...item, chatTargetKind: 'thread', chatChannelId: target.channelId, chatThreadId: target.threadId };
  return item;
}

async function scanNotificationChats<Access extends NotificationWorkerAccess>({
  items,
  window,
  sourceState,
  reader,
  access,
  deadline,
  remember,
  hintPartial
}: {
  items: readonly NotificationDeliveryRow[];
  window: ChatNotificationWindow;
  sourceState: NotificationState['sources'][NotificationSource];
  reader: ChatDeliveryReader<Access>;
  access: Access;
  deadline: ReturnType<typeof createNotificationWorkerDeadline>;
  remember(work: readonly ChatWork[]): Promise<unknown>;
  hintPartial: (reason: DiagnosticFields['reason']) => void;
}): Promise<ChatDeliveryObservation | undefined> {
  const previous = sourceState.chat;
  if (!canObserveChat(previous, window)) return undefined;
  const startedAt = performance.now();
  const budget = Math.min(CHAT_SCAN_MAX_MS, deadline.remainingMs() - DELIVERY_RESERVE_MS);
  const channels = new Map<string, ChatChannelHistory>();
  const tails = new Map<string, ChatThreadTail>();
  const confirmations = new Map<number, ChatThreadConfirmation>();
  const observations: ChatDeliveryObservation = { window, notifications: items, channels, tails, confirmations };
  const known = new Set(sourceState.deliveredIds);
  const estimate = decideChatDelivery(previous, observations, known);
  const reserved = estimate.toConfirm.length && budget >= 2 ? Math.min(2_000, Math.floor(budget / 2)) : 0;
  const reportFailure = (error: unknown) => {
    if (deadline.signal.aborted) throw deadline.error;
    hintPartial(normalizeDiagnosticReason(error));
  };

  if (items.some((item) => item.unread && item.chatNotification && !chatApiId(item.chatMessageId))) {
    hintPartial('invalid_response');
  }
  if (budget - reserved < 1) hintPartial('timeout');
  else {
    await withAbortableTimeout(
      async (signal) => {
        const scanAccess = { ...access, signal };
        const directory = await reader.readDirectory(scanAccess);
        if (signal.aborted) return;
        observations.directory = directory;
        const requests = planChatReads(previous, directory);
        const tasks = [
          ...requests.channels.map(
            (request) => () =>
              reader.readChannel(request, scanAccess, (result) => {
                if (!signal.aborted) channels.set(request.channelId, result);
              })
          ),
          ...requests.threads.map(
            (request) => () =>
              reader.readThreadTail(request, scanAccess, (result) => {
                if (!signal.aborted) tails.set(request.channelId + ':' + request.threadId, result);
              })
          )
        ];
        for (let start = 0; start < tasks.length && !signal.aborted; start += 4) {
          await Promise.all(
            tasks.slice(start, start + 4).map((read) =>
              read().catch((error: unknown) => {
                if (!signal.aborted) reportFailure(error);
              })
            )
          );
        }
      },
      { signal: deadline.signal, timeoutMs: budget - reserved }
    ).catch(reportFailure);
  }

  const { work, toConfirm, overflow } = decideChatDelivery(previous, observations, known);
  if (overflow) hintPartial('busy');
  if (work.length) await remember(work);
  if (!toConfirm.length) return observations;

  const remaining = Math.min(
    CHAT_SCAN_MAX_MS - (performance.now() - startedAt),
    deadline.remainingMs() - DELIVERY_RESERVE_MS
  );
  if (remaining < 1) {
    hintPartial('timeout');
    return observations;
  }
  await withAbortableTimeout(
    async (signal) => {
      for (let start = 0; start < toConfirm.length && !signal.aborted; start += 4) {
        await Promise.all(
          toConfirm.slice(start, start + 4).map(async (target) => {
            try {
              const confirmed = await reader.confirmThread(target, { ...access, signal });
              if (!signal.aborted) confirmations.set(target.messageId, confirmed);
            } catch (error) {
              if (!signal.aborted) reportFailure(error);
            }
          })
        );
      }
    },
    { signal: deadline.signal, timeoutMs: remaining }
  ).catch(reportFailure);
  return observations;
}

export function notificationIdentifierForIdentity(source: NotificationSource, identityKey: string) {
  return `wz-message-${source}-${encodeURIComponent(identityKey)}`;
}

export function notificationIdentifiersForIdentity(source: NotificationSource, identityKey: string) {
  const base = notificationIdentifierForIdentity(source, identityKey);
  return [base, `${base}-a`, `${base}-b`];
}

function stagingNotificationIdentifier(
  source: NotificationSource,
  identityKey: string,
  previousIdentifier: string | undefined
) {
  const [, first, second] = notificationIdentifiersForIdentity(source, identityKey);
  return previousIdentifier === first ? second! : first!;
}

export async function runNotificationBackgroundWorker<Access extends NotificationWorkerAccess>(
  dependencies: NotificationWorkerDependencies<Access>
) {
  const roundTrace = beginDiagnosticTrace('source', 'notification-worker', {
    flow: dependencies.flow || 'background',
    ...(dependencies.parentTrace ? { parentTraceId: dependencies.parentTrace.traceId } : {}),
    count: dependencies.sources.length
  });
  let roundState: DiagnosticFields['state'] = 'proxy-restore';
  let roundReason: DiagnosticFields['reason'];
  const finishRound = <
    T extends { status: 'success' | 'failed'; delivered: number; failedSources: number; reason?: string }
  >(
    result: T
  ) => {
    finishDiagnosticTrace(
      roundTrace,
      result.status === 'failed'
        ? 'failure'
        : roundReason === 'permission_denied'
          ? 'blocked'
          : result.failedSources
            ? 'partial'
            : result.delivered
              ? 'success'
              : 'noop',
      {
        state: roundState,
        delivered: result.delivered,
        failedSources: result.failedSources,
        ...(result.reason === 'deadline' ? { reason: 'timeout' as const } : roundReason ? { reason: roundReason } : {})
      }
    );
    return result;
  };
  const deadline = dependencies.deadline ?? createNotificationWorkerDeadline(dependencies.deadlineMs);
  const deadlineError = deadline.error;
  const beforeDeadline = deadline.before;
  const sourceAllowed = (source: NotificationSource) =>
    beforeDeadline(Promise.resolve(dependencies.sourceAllowed(source)));
  const assertSourceCurrent = async (source: NotificationSource) => {
    if (deadline.signal.aborted) throw deadlineError;
    if (!(await sourceAllowed(source))) {
      throw Object.assign(new Error('内容源已停用'), { reason: 'source-disabled', source });
    }
    if (deadline.signal.aborted) throw deadlineError;
  };
  const assertPrivateAccessCurrent = async (source: NotificationSource, scope: NotificationDeliveryScope) => {
    await assertSourceCurrent(source);
    const latestState = await beforeDeadline(dependencies.store.load());
    const callerAllows = dependencies.privateAccessAllowed
      ? await beforeDeadline(Promise.resolve(dependencies.privateAccessAllowed(source, scope.identityKey)))
      : true;
    await assertSourceCurrent(source);
    if (!notificationDeliveryAllowed(latestState, source, scope) || !callerAllows) {
      throw Object.assign(new Error('消息私有访问状态已变化'), {
        reason: 'private-access-stale',
        source
      });
    }
    return latestState;
  };
  try {
    try {
      markDiagnosticStage(roundTrace, 'guard', { state: roundState });
      await beforeDeadline(dependencies.network.restoreProxy());
    } catch (error) {
      roundReason = normalizeDiagnosticReason(error);
      if (error === deadlineError) {
        return finishRound({ status: 'failed' as const, reason: 'deadline' as const, delivered: 0, failedSources: 0 });
      }
      return finishRound({ status: 'failed' as const, reason: 'proxy' as const, delivered: 0, failedSources: 0 });
    }
    if (deadline.signal.aborted) {
      return finishRound({ status: 'failed' as const, reason: 'deadline' as const, delivered: 0, failedSources: 0 });
    }
    try {
      roundState = 'permission-check';
      markDiagnosticStage(roundTrace, 'guard', { state: roundState });
      if (!(await beforeDeadline(dependencies.system.permissionGranted()))) {
        roundReason = 'permission_denied';
        return finishRound({ status: 'success' as const, delivered: 0, failedSources: 0, timedOut: false });
      }
    } catch (error) {
      roundReason = normalizeDiagnosticReason(error);
      return finishRound(
        error === deadlineError
          ? { status: 'failed' as const, reason: 'deadline' as const, delivered: 0, failedSources: 0 }
          : { status: 'failed' as const, reason: 'permission' as const, delivered: 0, failedSources: 0 }
      );
    }
    roundState = 'state-load';
    markDiagnosticStage(roundTrace, 'persist', { state: roundState });
    const state = await beforeDeadline(dependencies.store.load());
    if (!state.globalEnabled) {
      roundState = 'global-disabled';
      return finishRound({ status: 'success' as const, delivered: 0, failedSources: 0, timedOut: false });
    }
    const enabledSources = dependencies.sources.flatMap((source) => {
      const scope = readNotificationDeliveryScope(state, source);
      return scope ? [{ source, scope }] : [];
    });
    roundState = enabledSources.length ? 'applying' : 'no-enabled-sources';
    markDiagnosticStage(roundTrace, 'guard', { state: roundState, count: enabledSources.length });
    let delivered = 0;
    const settlement = Promise.allSettled(
      enabledSources.map(({ source, scope }) =>
        deliveries.run(`${source}\u0000${scope.identityKey}`, async () => {
          const trace = beginDiagnosticTrace('source', 'notification-delivery', {
            source,
            parentTraceId: roundTrace.traceId,
            flow: dependencies.flow || 'background'
          });
          const hintParseOutcome = (outcome: 'partial' | 'failure', reason: DiagnosticFields['reason']) => {
            hintDiagnosticOutcome(trace, outcome, { reason });
            hintDiagnosticOutcome(roundTrace, outcome, { reason });
            if (dependencies.parentTrace) hintDiagnosticOutcome(dependencies.parentTrace, outcome, { reason });
          };
          const step = async <T>(phase: DiagnosticPhase, state: DiagnosticFields['state'], run: () => Promise<T>) => {
            markDiagnosticStage(trace, phase, { source, state, isPending: true });
            try {
              const result = await run();
              markDiagnosticStage(trace, phase, { source, state, result: 'success', isPending: false });
              return result;
            } catch (error) {
              markDiagnosticStage(trace, phase, {
                source,
                state,
                result: 'failure',
                isPending: false,
                reason: normalizeDiagnosticReason(error)
              });
              throw error;
            }
          };
          const { identityKey: capturedIdentityKey } = scope;
          const assertCurrent = () => assertPrivateAccessCurrent(source, scope);
          try {
            const currentState = await assertCurrent();
            // The caller deadline is bounded; started mutations keep the lane until they settle.
            await step('apply', 'reconcile', () =>
              dependencies.system.reconcileDigests(
                source,
                capturedIdentityKey,
                currentState.sources[source].notificationIdentifier
              )
            );
            await assertCurrent();
            const access = await step('credential', 'probe-access', () =>
              beforeDeadline(
                dependencies.network.probeAccess(source, deadline.signal, async () => {
                  await assertCurrent();
                })
              )
            );
            if (
              !access ||
              access.identityKey !== capturedIdentityKey ||
              access.identityKey !== `${source}:${access.userId}`
            ) {
              finishDiagnosticTrace(trace, 'blocked', { source, reason: 'not_ready' });
              return;
            }
            const diagnosticAccess = {
              ...access,
              fetcher: withFetchGuard(withDiagnosticFetcher(trace, access.fetcher || fetch), async () => {
                await assertCurrent();
              }),
              signal: deadline.signal
            };
            // Foreground rows and each network page need a fresh check immediately before the read.
            if (dependencies.foregroundRows) await assertCurrent();
            const foregroundWindow = dependencies.foregroundRows?.(source);
            const foregroundRows = foregroundWindow?.slice(0, NOTIFICATION_DELIVERY_ROW_LIMIT);
            const fetchedRows: NotificationDeliveryRow[] = [];
            const seenCursors = new Set<string>();
            let notificationSnapshotMs =
              source === 'linuxdo' && foregroundRows
                ? maxDefined(...foregroundRows.map((item) => Date.parse(item.createdAt ?? '')))
                : undefined;
            let droppedRowsByLimit = false;
            let lastPageHasMore = false;
            let cursor: string | null | undefined;
            while (!foregroundRows && fetchedRows.length < NOTIFICATION_DELIVERY_ROW_LIMIT) {
              await assertCurrent();
              const observeSnapshot = source === 'linuxdo' && cursor === undefined;
              const page = await beforeDeadline(
                dependencies.network.listPage(
                  source,
                  diagnosticAccess,
                  deadline.signal,
                  cursor,
                  NOTIFICATION_DELIVERY_ROW_LIMIT
                )
              );
              const summary = sourceDiagnosticSummary(page);
              markDiagnosticStage(trace, 'parse', {
                source,
                ...summary,
                itemCount: page.items.length,
                hasMore: page.hasMore,
                hasNextCursor: Boolean(page.cursor),
                hasRepeatedCursor: Boolean(page.hasMore && page.cursor && seenCursors.has(page.cursor))
              });
              const invalidCursor = page.hasMore && (!page.cursor || seenCursors.has(page.cursor));
              const qualityError = notificationPageError(invalidCursor ? 'partial' : page.quality);
              if (qualityError) {
                hintParseOutcome(
                  page.quality === 'invalid' ? 'failure' : 'partial',
                  page.quality === 'invalid' ? 'parse_empty' : 'invalid_response'
                );
                throw qualityError;
              }
              await assertCurrent();
              const remaining = NOTIFICATION_DELIVERY_ROW_LIMIT - fetchedRows.length;
              if (page.items.length > remaining) droppedRowsByLimit = true;
              lastPageHasMore = page.hasMore;
              const pageRows = page.items.slice(0, remaining);
              if (observeSnapshot) {
                notificationSnapshotMs =
                  page.responseDateMs ?? maxDefined(...pageRows.map((item) => Date.parse(item.createdAt ?? '')));
              }
              fetchedRows.push(...pageRows.map(projectDeliveryRow));
              const nextCursor = page.hasMore ? page.cursor : null;
              if (!nextCursor || seenCursors.has(nextCursor)) break;
              seenCursors.add(nextCursor);
              cursor = nextCursor;
            }
            const rawItems = foregroundRows ?? fetchedRows;
            const uniqueItems = new Map<string, NotificationDeliveryRow>();
            for (const item of rawItems) {
              const key = `${item.source}:${item.id}`;
              if (!uniqueItems.has(key)) uniqueItems.set(key, item);
            }
            const items = [...uniqueItems.values()];
            const chat = source === 'linuxdo' ? dependencies.chat : undefined;
            const notificationsTruncated =
              (foregroundWindow?.length ?? 0) > NOTIFICATION_DELIVERY_ROW_LIMIT ||
              droppedRowsByLimit ||
              lastPageHasMore;
            const window: ChatNotificationWindow = notificationsTruncated
              ? { kind: 'truncated', firstPageTimeMs: notificationSnapshotMs }
              : { kind: 'complete', firstPageTimeMs: notificationSnapshotMs };
            const preChatState = await assertCurrent();
            const chatObservation = chat
              ? await scanNotificationChats({
                  items: rawItems,
                  window,
                  sourceState: preChatState.sources[source],
                  reader: chat.reader,
                  access: diagnosticAccess,
                  deadline,
                  remember: (work) => step('persist', 'applying', () => chat.remember(scope, work, assertCurrent)),
                  hintPartial: (reason) => hintParseOutcome('partial', reason)
                })
              : undefined;
            const latestState = await assertCurrent();
            const scanned = items.filter(
              (item) =>
                item.unread &&
                !(item.chatNotification || item.chatMessageId || item.chatTargetKind) &&
                deliverableKinds.has(item.kind)
            );
            const scannedIds = scanned.map((item) => item.id);
            const fields: NotificationDeliveryScanFields = {
              lastSuccessAt: (dependencies.now?.() || new Date()).toISOString(),
              ...(chatObservation ? { chat: chatObservation } : {})
            };
            const latestSourceState = latestState.sources[source];
            const preview = advanceNotificationDelivery(latestSourceState, access.identityKey, scannedIds, fields);
            const newIds = new Set(preview.newIds);
            const newItems = [...scanned.filter((item) => newIds.has(item.id)), ...preview.chatRows];
            if (!newItems.length) {
              const recorded = await step('persist', 'applying', () =>
                dependencies.store.record(source, scope, scannedIds, fields, undefined, assertCurrent)
              );
              if (!recorded.committed) {
                throw Object.assign(new Error('消息投递状态已变化'), { reason: 'private-access-stale', source });
              }
              finishDiagnosticTrace(trace, 'success', { source, itemCount: items.length, count: 0 });
              return;
            }
            const previousIdentifier = latestSourceState.notificationIdentifier;
            const plan = { previousIdentifier, expectedNewIds: preview.newIds };
            const attempt = createNotificationDeliveryAttempt(
              stagingNotificationIdentifier(source, access.identityKey, previousIdentifier)
            );
            try {
              attempt.presented(
                await step('apply', 'present', () =>
                  dependencies.system.presentDigest(
                    source,
                    buildSourceNotificationDigest(source, newItems),
                    attempt.identifier,
                    async () => {
                      await assertCurrent();
                      const current = await beforeDeadline(dependencies.store.load());
                      const advanced = advanceNotificationDelivery(
                        current.sources[source],
                        access.identityKey,
                        scannedIds,
                        fields
                      );
                      if (
                        !notificationDeliveryAllowed(current, source, scope) ||
                        !notificationDeliveryPlanMatches(advanced, plan)
                      ) {
                        throw Object.assign(new Error('消息投递状态已变化'), {
                          reason: 'private-access-stale',
                          source
                        });
                      }
                    }
                  )
                )
              );
              await assertCurrent();
              attempt.recording();
              const commitOperation = step('persist', 'applying', () =>
                dependencies.store.record(source, scope, scannedIds, fields, {
                  ...plan,
                  notificationIdentifier: attempt.identifier
                })
              );
              const recorded = await commitOperation;
              if (!recorded.committed) {
                throw Object.assign(new Error('消息投递状态已变化'), { reason: 'private-access-stale', source });
              }
              attempt.recorded(recorded.rollback);
              await assertCurrent();
              if (previousIdentifier && previousIdentifier !== attempt.identifier) {
                await step('apply', 'dismiss-previous', () => dependencies.system.dismissDigest(previousIdentifier));
              }
              delivered += newItems.length;
              finishDiagnosticTrace(trace, 'success', { source, itemCount: items.length, count: newItems.length });
            } catch (error) {
              markDiagnosticStage(trace, 'guard', {
                source,
                result: 'failure',
                reason: normalizeDiagnosticReason(error),
                isCommitted: attempt.committed
              });
              const compensation = attempt.compensation(error === deadlineError);
              if (error === deadlineError) {
                if (compensation.kind === 'dismiss') {
                  await step('rollback', 'dismiss-staged', () =>
                    dependencies.system.dismissDigest(attempt.identifier)
                  ).catch(() => undefined);
                }
                throw error;
              }
              if (compensation.kind === 'rollback') {
                await step('rollback', 'rollback-delivery', compensation.rollback).catch(() => undefined);
                // A failed replacement cleanup may leave this digest as the only durable receipt for the new rows.
                const cause = error && typeof error === 'object' ? (error as { reason?: unknown }).reason : undefined;
                if (cause !== 'private-access-stale' && cause !== 'source-disabled') {
                  const permitted = await beforeDeadline(dependencies.system.permissionGranted()).catch(() => false);
                  const current = permitted ? await assertCurrent().catch(() => null) : null;
                  if (current?.sources[source].notificationIdentifier === attempt.identifier) throw error;
                }
              }
              await step('rollback', 'dismiss-staged', () =>
                dependencies.system.dismissDigest(attempt.identifier)
              ).catch(() => undefined);
              if (
                compensation.kind === 'rollback' &&
                error &&
                typeof error === 'object' &&
                (error as { reason?: unknown }).reason === 'source-disabled'
              ) {
                await step('rollback', 'clear-disabled-source', () =>
                  dependencies.store.clearForContentDisable(source, {
                    ...scope,
                    sourceStillDisabled: async () => !(await sourceAllowed(source))
                  })
                ).catch(() => undefined);
              }
              throw error;
            }
          } catch (error) {
            if (
              error &&
              typeof error === 'object' &&
              (error as { reason?: unknown }).reason === 'private-access-stale'
            ) {
              finishDiagnosticTrace(trace, 'stale', { source, reason: 'stale' });
              return;
            }
            const reason = normalizeDiagnosticReason(error);
            if (reason === 'source_disabled') {
              finishDiagnosticTrace(trace, 'stale', { source, reason });
              return;
            }
            const blocked = ['login_required', 'permission_denied', 'verification_required'].includes(reason);
            finishDiagnosticTrace(trace, reason === 'canceled' ? 'canceled' : blocked ? 'blocked' : 'failure', {
              source,
              reason
            });
            throw error;
          }
        })
      )
    );
    dependencies.captureDeliverySettlement?.(settlement.then(() => undefined));
    let settled: Awaited<typeof settlement>;
    try {
      settled = await beforeDeadline(settlement);
    } catch (error) {
      if (error === deadlineError) {
        return finishRound({ status: 'failed' as const, reason: 'deadline' as const, delivered: 0, failedSources: 0 });
      }
      throw error;
    }
    if (deadline.signal.aborted) {
      return finishRound({ status: 'failed' as const, reason: 'deadline' as const, delivered: 0, failedSources: 0 });
    }
    return finishRound({
      status: 'success' as const,
      delivered,
      failedSources: settled.filter((result) => result.status === 'rejected').length,
      timedOut: deadline.signal.aborted
    });
  } catch (error) {
    if (error === deadlineError) {
      return finishRound({ status: 'failed' as const, reason: 'deadline' as const, delivered: 0, failedSources: 0 });
    }
    finishDiagnosticTrace(roundTrace, 'failure', { state: roundState, reason: normalizeDiagnosticReason(error) });
    throw error;
  } finally {
    if (!dependencies.deadline) deadline.release();
  }
}
