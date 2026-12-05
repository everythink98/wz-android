import { z } from 'zod';
import type { NotificationDeliveryRow } from './models';
import { NOTIFICATION_DELIVERY_ROW_LIMIT } from './notificationQuality';

export const CHAT_HISTORY_PAGE_LIMIT = 3;
export const CHAT_HISTORY_PAGE_SIZE = 30;
const MAX_ANCHORS = CHAT_HISTORY_PAGE_LIMIT * CHAT_HISTORY_PAGE_SIZE;
const MAX_PENDING_CHECKS = 200;

export function chatApiId(value: unknown) {
  const id = typeof value === 'string' || typeof value === 'number' ? String(value) : '';
  return /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id)) ? id : undefined;
}

export function chatApiNumericId(value: unknown) {
  const id = chatApiId(value);
  return id ? Number(id) : undefined;
}

export function maxDefined(...values: (number | undefined)[]) {
  let max: number | undefined;
  for (const value of values) {
    if (value !== undefined && Number.isFinite(value) && (max === undefined || value > max)) max = value;
  }
  return max;
}

const id = z.number().int().positive();
const scopeId = z.string().refine((value) => chatApiId(value) !== undefined);
const timestamp = z.number().int();
const anchorSchema = z
  .object({ orderedIds: z.array(id).max(MAX_ANCHORS), latestCreatedAtMs: timestamp.optional() })
  .refine(({ orderedIds, latestCreatedAtMs }) => orderedIds.length > 0 || latestCreatedAtMs !== undefined);
const channelTarget = z.object({ kind: z.literal('channel'), channelId: scopeId, messageId: id });
const threadTarget = z.object({ kind: z.literal('thread'), channelId: scopeId, threadId: scopeId, messageId: id });
const targetSchema = z.discriminatedUnion('kind', [channelTarget, threadTarget]);
const ruleSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('confirm-message') }),
  z.object({ kind: z.literal('unread-notice') }),
  z
    .object({
      kind: z.literal('after-baseline'),
      anchor: anchorSchema.optional(),
      cutoffSecond: timestamp.optional(),
      anchorScope: z.literal('channel').optional()
    })
    .refine(
      ({ anchor, cutoffSecond }) =>
        cutoffSecond !== undefined || Boolean(anchor?.orderedIds.length || anchor?.latestCreatedAtMs !== undefined)
    )
]);
const workSchema = z
  .object({
    target: targetSchema,
    rule: z.union([
      ruleSchema,
      z.object({ kind: z.literal('await-thread-tail') }),
      z.object({ kind: z.literal('skip-digest') })
    ]),
    seenInChannel: z.literal(true).optional()
  })
  .refine(
    ({ target, rule }) =>
      target.kind === 'thread' || (rule.kind !== 'await-thread-tail' && rule.kind !== 'unread-notice')
  );
const baselineWindowSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('complete'), firstPageTimeMs: timestamp.optional() }),
  z.object({ kind: z.literal('truncated'), firstPageTimeMs: timestamp })
]);
const channelSchema = z.discriminatedUnion('phase', [
  z.object({ phase: z.literal('pending') }),
  z.object({
    phase: z.literal('observed'),
    anchor: anchorSchema.optional(),
    bounded: z.boolean(),
    threadActivity: z.boolean()
  })
]);
const threadSchema = z.discriminatedUnion('phase', [
  z
    .object({ phase: z.literal('pending'), anchor: anchorSchema.optional(), cursor: id.optional() })
    .refine(({ anchor, cursor }) => cursor === undefined || Boolean(anchor?.orderedIds.includes(cursor))),
  z.object({ phase: z.literal('observed'), anchor: anchorSchema })
]);

export const chatDeliveryStateSchema = z.preprocess(
  (value) => {
    if (value && typeof value === 'object') {
      for (const key of ['channels', 'threads'] as const) {
        const scopes: unknown = Object.getOwnPropertyDescriptor(value, key)?.value;
        if (scopes && typeof scopes === 'object' && Object.hasOwn(scopes, '__proto__')) return undefined;
      }
    }
    return value;
  },
  z.object({
    version: z.literal(4),
    window: baselineWindowSchema,
    channels: z.record(scopeId, channelSchema),
    threads: z.record(
      z
        .string()
        .regex(/^[1-9]\d*:[1-9]\d*$/)
        .refine((key) => key.split(':').every(chatApiId)),
      threadSchema
    ),
    pending: z.array(workSchema).max(MAX_PENDING_CHECKS)
  })
);

type HistoryAnchor = z.infer<typeof anchorSchema>;
type ChatTarget = z.infer<typeof targetSchema>;
type ConfirmationRule = z.infer<typeof ruleSchema>;
export type ChatThreadTarget = z.infer<typeof threadTarget>;
export type ChatWork = z.infer<typeof workSchema>;
export type ChatDeliveryState = z.infer<typeof chatDeliveryStateSchema>;
export type ChatNotificationWindow =
  z.infer<typeof baselineWindowSchema> | { kind: 'truncated'; firstPageTimeMs?: undefined };

export interface ChatChannel {
  channelId: string;
  head?: { id: number; createdAtMs?: number };
  unreadCount?: number;
  threadActivity: boolean;
  muted: boolean;
  readThrough?: number;
  isRead: boolean;
}

export interface ChatThread {
  channelId: string;
  threadId: string;
  lastReplyCreatedAtMs?: number;
}

export interface ChatDirectory {
  channels: ChatChannel[];
  unreadThreads: ChatThread[];
  responseDateMs?: number;
}

export interface ChatChannelRequest extends ChatChannel {
  readThrough: number;
  pendingMessageIds: number[];
}

export interface ChatHistoryMessage {
  id: number;
  createdAtMs?: number;
  threadId?: string;
  status: 'unread' | 'read' | 'deleted' | 'self';
}

export interface ChatChannelHistory {
  messages: readonly ChatHistoryMessage[];
  coverage: 'complete' | 'bounded' | 'interrupted';
}

export interface ChatThreadRequest extends ChatThread {
  cursor?: number;
}

export interface ChatThreadTail {
  anchor: HistoryAnchor;
  progress: { kind: 'complete' } | { kind: 'continue'; cursor: number };
}

export type ChatThreadConfirmation =
  { status: 'skip' } | { status: 'confirmed'; createdAtMs?: number; order: readonly number[] };

export interface ChatDeliveryReader<Access> {
  readDirectory(access: Access): Promise<ChatDirectory>;
  readChannel(
    request: ChatChannelRequest,
    access: Access,
    observe: (history: ChatChannelHistory) => void
  ): Promise<void>;
  readThreadTail(request: ChatThreadRequest, access: Access, observe: (tail: ChatThreadTail) => void): Promise<void>;
  confirmThread(target: ChatThreadTarget, access: Access): Promise<ChatThreadConfirmation>;
}

export interface ChatDeliveryObservation {
  window: ChatNotificationWindow;
  notifications: readonly NotificationDeliveryRow[];
  directory?: ChatDirectory;
  channels: ReadonlyMap<string, ChatChannelHistory>;
  tails: ReadonlyMap<string, ChatThreadTail>;
  confirmations: ReadonlyMap<number, ChatThreadConfirmation>;
}

const threadKey = ({ channelId, threadId }: ChatThread) => channelId + ':' + threadId;
const deliveryId = (id: number) => 'chat-message:' + id;
const second = (timestamp: number) => Math.floor(timestamp / 1000);

export function chatHistoryAnchor(messages: readonly { id: number; createdAtMs?: number }[]): HistoryAnchor {
  return {
    orderedIds: [...new Set(messages.map(({ id }) => id))].slice(-MAX_ANCHORS),
    latestCreatedAtMs: maxDefined(...messages.map(({ createdAtMs }) => createdAtMs))
  };
}

export function canObserveChat(state: ChatDeliveryState | undefined, window: ChatNotificationWindow) {
  return Boolean(state) || window.kind === 'complete' || window.firstPageTimeMs !== undefined;
}

function usesChannelHistory(target: ChatTarget, rule: ChatWork['rule']) {
  return target.kind === 'channel' || (rule.kind === 'after-baseline' && rule.anchorScope === 'channel');
}

function needsChannelHistory({ target, rule, seenInChannel }: ChatWork, readThrough: number | undefined) {
  return (
    rule.kind !== 'skip-digest' &&
    usesChannelHistory(target, rule) &&
    (!seenInChannel || readThrough === undefined || target.messageId > readThrough)
  );
}

export function planChatReads(state: ChatDeliveryState | undefined, directory: ChatDirectory) {
  const pendingChannels = new Map<string, ChatWork[]>();
  for (const work of state?.pending ?? []) {
    const pending = pendingChannels.get(work.target.channelId) ?? [];
    pending.push(work);
    pendingChannels.set(work.target.channelId, pending);
  }
  const unmuted = new Set(directory.channels.filter((channel) => !channel.muted).map(({ channelId }) => channelId));
  const channels = directory.channels
    .flatMap((channel) => {
      const { readThrough } = channel;
      if (channel.muted || readThrough === undefined) return [];
      const pendingMessageIds = (pendingChannels.get(channel.channelId) ?? []).flatMap((work) =>
        needsChannelHistory(work, readThrough) ? [work.target.messageId] : []
      );
      return channel.unreadCount || pendingMessageIds.length ? [{ ...channel, readThrough, pendingMessageIds }] : [];
    })
    .sort(
      (a, b) =>
        Number(Boolean(b.pendingMessageIds.length)) - Number(Boolean(a.pendingMessageIds.length)) ||
        (b.head?.createdAtMs ?? -Infinity) - (a.head?.createdAtMs ?? -Infinity) ||
        (b.head?.id ?? 0) - (a.head?.id ?? 0)
    )
    .slice(0, NOTIFICATION_DELIVERY_ROW_LIMIT);
  const threads = directory.unreadThreads
    .flatMap((thread) => {
      if (!unmuted.has(thread.channelId)) return [];
      const current = state?.threads[threadKey(thread)];
      if (!state) return [thread];
      return current?.phase === 'pending' ? [{ ...thread, cursor: current.cursor }] : [];
    })
    .slice(0, NOTIFICATION_DELIVERY_ROW_LIMIT);
  return { channels, threads };
}

function updateChatBaseline(
  state: ChatDeliveryState,
  observation: ChatDeliveryObservation,
  retained: ReadonlyMap<number, string>,
  initializing: boolean
) {
  const { directory } = observation;
  if (!directory) return state;
  const channels = { ...state.channels };
  const threads = { ...state.threads };
  const unmuted = new Set<string>();
  for (const channel of directory.channels) {
    const { channelId } = channel;
    if (channel.muted) continue;
    unmuted.add(channelId);
    const previous = channels[channelId];
    if (
      channel.isRead &&
      !initializing &&
      !state.pending.some(
        (work) => work.target.channelId === channelId && needsChannelHistory(work, channel.readThrough)
      )
    ) {
      delete channels[channelId];
      continue;
    }
    if (!initializing && previous?.phase !== 'pending') continue;
    const history = observation.channels.get(channelId);
    if (
      (!history || history.coverage === 'interrupted') &&
      (previous?.phase === 'pending' || channel.unreadCount !== 0)
    ) {
      channels[channelId] = { phase: 'pending' };
      continue;
    }
    if (history?.messages.length || channel.threadActivity) {
      const bounded =
        history?.coverage === 'bounded' ||
        Boolean(history?.messages.some(({ id, status }) => status === 'unread' && !retained.has(id)));
      channels[channelId] = {
        phase: 'observed',
        bounded,
        threadActivity: channel.threadActivity,
        anchor: history?.messages.length ? chatHistoryAnchor(history.messages) : undefined
      };
    } else delete channels[channelId];
  }
  for (const thread of directory.unreadThreads) {
    if (!unmuted.has(thread.channelId)) continue;
    const key = threadKey(thread);
    const previous = threads[key];
    if (!initializing && previous?.phase !== 'pending') continue;
    const anchor =
      previous?.anchor ??
      (initializing && thread.lastReplyCreatedAtMs !== undefined
        ? { orderedIds: [], latestCreatedAtMs: thread.lastReplyCreatedAtMs }
        : undefined);
    const tail = observation.tails.get(key);
    if (!tail) {
      if (initializing) threads[key] = { phase: 'pending', anchor };
      continue;
    }
    const observedIds = new Set(tail.anchor.orderedIds);
    const merged: HistoryAnchor = {
      orderedIds: [...(anchor?.orderedIds.filter((id) => !observedIds.has(id)) ?? []), ...observedIds].slice(
        -MAX_ANCHORS
      ),
      latestCreatedAtMs: maxDefined(anchor?.latestCreatedAtMs, tail.anchor.latestCreatedAtMs)
    };
    threads[key] =
      tail.progress.kind === 'complete'
        ? { phase: 'observed', anchor: merged }
        : { phase: 'pending', anchor: merged, cursor: tail.progress.cursor };
  }
  return { ...state, channels, threads };
}

function retainedHistory(observation: ChatDeliveryObservation) {
  const eligible = [...observation.channels].flatMap(([channelId, { messages }]) => {
    let nearbyTime = Number.NEGATIVE_INFINITY;
    return messages.flatMap(({ id, createdAtMs, status }, position) => {
      nearbyTime = createdAtMs ?? nearbyTime;
      return status === 'unread' ? [{ id, channelId, nearbyTime, position }] : [];
    });
  });
  eligible.sort((a, b) => b.nearbyTime - a.nearbyTime || b.position - a.position || b.id - a.id);
  return new Map(eligible.slice(0, NOTIFICATION_DELIVERY_ROW_LIMIT).map(({ id, channelId }) => [id, channelId]));
}

function targetFromNotification(item: NotificationDeliveryRow): ChatTarget | undefined {
  const messageId = chatApiNumericId(item.chatMessageId);
  const channelId = chatApiId(item.chatChannelId);
  if (!messageId || !channelId) return undefined;
  if (item.chatTargetKind === 'channel') return { kind: 'channel', channelId, messageId };
  const threadId = chatApiId(item.chatThreadId);
  if (item.chatTargetKind === 'thread' && threadId) return { kind: 'thread', channelId, threadId, messageId };
}

function preferThreadTarget(current: ChatTarget | undefined, observed: ChatTarget): ChatTarget {
  if (
    !current ||
    (current.kind === 'channel' && observed.kind === 'thread' && current.channelId === observed.channelId)
  )
    return observed;
  return current;
}

function candidateRule(
  state: ChatDeliveryState,
  target: ChatTarget,
  thread: ChatDeliveryState['threads'][string] | undefined,
  inChannel: boolean,
  filtered: boolean
): ConfirmationRule | 'unverified' | undefined {
  const channel = state.channels[target.channelId];
  const main = channel?.phase === 'observed' ? channel : undefined;
  const channelAnchor = main?.bounded ? main.anchor : undefined;
  if (target.kind === 'channel') {
    if (channelAnchor) return { kind: 'after-baseline', anchor: channelAnchor };
    return filtered ? { kind: 'confirm-message' } : undefined;
  }

  const firstPageTimeMs = state.window.firstPageTimeMs;
  const scoped = Boolean(thread || channel?.phase === 'pending' || main?.threadActivity || main?.bounded);
  const cutoffSecond =
    firstPageTimeMs !== undefined && (state.window.kind === 'truncated' || (scoped && !thread && !inChannel))
      ? second(firstPageTimeMs)
      : undefined;
  if (!thread && inChannel && channelAnchor)
    return { kind: 'after-baseline', anchor: channelAnchor, anchorScope: 'channel', cutoffSecond };
  if (thread?.anchor || cutoffSecond !== undefined)
    return { kind: 'after-baseline', anchor: thread?.anchor, cutoffSecond };
  if (filtered) return { kind: 'confirm-message' };
  return scoped && !inChannel ? 'unverified' : undefined;
}

function classifyByEvidence(
  rule: ConfirmationRule,
  messageId: number,
  createdAtMs: number | undefined,
  order: readonly number[]
) {
  if (rule.kind !== 'after-baseline') return 'new';
  const { anchor, cutoffSecond } = rule;
  if (anchor?.orderedIds.includes(messageId)) return 'old';
  if (cutoffSecond !== undefined && createdAtMs !== undefined && second(createdAtMs) <= cutoffSecond) return 'old';
  const index = order.indexOf(messageId);
  const anchorIds = new Set(anchor?.orderedIds);
  if (index >= 0 && order.slice(index + 1).some((id) => anchorIds.has(id))) return 'old';
  const previousTime = anchor?.latestCreatedAtMs;
  if (createdAtMs !== undefined && previousTime !== undefined && createdAtMs < previousTime) return 'old';
  if (cutoffSecond !== undefined && createdAtMs === undefined) return 'unknown';
  if (previousTime !== undefined && createdAtMs !== undefined && createdAtMs > previousTime) return 'new';
  if (index >= 0 && order.slice(0, index).some((id) => anchorIds.has(id))) return 'new';
  if (!anchor && cutoffSecond !== undefined) return 'new';
  return 'unknown';
}

export function addChatWork(state: ChatDeliveryState, work: readonly ChatWork[], known: ReadonlySet<string>) {
  const pending = new Map(state.pending.map((item) => [item.target.messageId, item]));
  let changed = false;
  for (const item of work) {
    const messageId = item.target.messageId;
    if (known.has(deliveryId(messageId)) || (!pending.has(messageId) && pending.size >= MAX_PENDING_CHECKS)) continue;
    pending.set(messageId, item);
    changed = true;
  }
  return changed ? { ...state, pending: [...pending.values()] } : state;
}

function chatDigestRow(id: string, createdAt: string | null): NotificationDeliveryRow {
  return { source: 'linuxdo', id, kind: 'chat', unread: true, actor: { name: '' }, createdAt };
}

export function decideChatDelivery(
  previous: ChatDeliveryState | undefined,
  observation: ChatDeliveryObservation,
  known: ReadonlySet<string>
) {
  const { window, directory, channels, confirmations } = observation;
  const settled = new Set<string>();
  const rows: NotificationDeliveryRow[] = [];
  const work: ChatWork[] = [];
  const toConfirm: ChatThreadTarget[] = [];
  const initializing = !previous;
  const state =
    previous ??
    (directory && (window.kind === 'complete' || window.firstPageTimeMs !== undefined)
      ? ({ version: 4, window, channels: {}, threads: {}, pending: [] } satisfies ChatDeliveryState)
      : undefined);
  if (!state) return { state, settled, rows, work, toConfirm, overflow: false };

  const retained = retainedHistory(observation);
  const updated = updateChatBaseline(state, observation, retained, initializing);
  const observedMessages = new Map<number, { channelId: string; message: ChatHistoryMessage }>();
  for (const [channelId, { messages }] of channels) {
    for (const message of messages) observedMessages.set(message.id, { channelId, message });
  }
  const notices = new Map<number, { target: ChatTarget; unread: boolean; createdAt: string | null }>();
  const unlocated: NotificationDeliveryRow[] = [];
  for (const item of observation.notifications) {
    const target = targetFromNotification(item);
    if (!target) {
      if (item.unread && item.chatMessageId) unlocated.push(item);
      continue;
    }
    const previous = notices.get(target.messageId);
    notices.set(target.messageId, {
      target: preferThreadTarget(previous?.target, target),
      unread: item.unread || previous?.unread === true,
      createdAt: !item.unread && previous?.unread ? previous.createdAt : item.createdAt
    });
  }
  const pending = new Map(state.pending.map((item) => [item.target.messageId, item]));
  const candidates = new Map([...pending].map(([messageId, item]) => [messageId, item.target]));
  for (const { target, unread } of notices.values()) {
    if (unread) candidates.set(target.messageId, preferThreadTarget(candidates.get(target.messageId), target));
  }
  for (const [messageId, channelId] of retained) {
    if (!candidates.has(messageId)) candidates.set(messageId, { kind: 'channel', channelId, messageId });
  }
  for (const [messageId, target] of candidates) {
    const observed = observedMessages.get(messageId);
    if (observed?.message.threadId && observed.channelId === target.channelId) {
      candidates.set(
        messageId,
        preferThreadTarget(target, {
          kind: 'thread',
          channelId: observed.channelId,
          threadId: observed.message.threadId,
          messageId
        })
      );
    }
  }
  const channelDirectory = new Map(directory?.channels.map((channel) => [channel.channelId, channel]));
  let queuedCount = pending.size;
  let overflow = false;
  const remember = (target: ChatTarget, rule: ChatWork['rule'], seenInChannel: ChatWork['seenInChannel']) => {
    const saved = pending.get(target.messageId);
    if (!saved && queuedCount >= MAX_PENDING_CHECKS) {
      overflow = true;
      return false;
    }
    if (!saved) queuedCount++;
    if (saved?.target !== target || saved.rule !== rule || saved.seenInChannel !== seenInChannel) {
      work.push({ target, rule, seenInChannel });
    }
    return true;
  };
  for (const target of candidates.values()) {
    const { channelId, messageId } = target;
    const id = deliveryId(messageId);
    const channel = channelDirectory.get(channelId);
    if (channel?.muted || known.has(id)) continue;
    const history = channels.get(channelId);
    const message = observedMessages.get(messageId);
    const actual = message?.channelId === channelId ? message.message : undefined;
    const saved = pending.get(messageId);
    const seenInChannel = actual || saved?.seenInChannel ? true : undefined;
    const inChannel = target.kind === 'channel' || seenInChannel === true;
    const notice = notices.get(messageId);
    const proofOfRead = seenInChannel && channel?.readThrough !== undefined && channel.readThrough >= messageId;
    const oldChannel = state.channels[channelId];
    const key = target.kind === 'thread' ? threadKey(target) : undefined;
    const previousThread = key ? state.threads[key] : undefined;
    const thread = previousThread && key ? updated.threads[key] : undefined;
    const completeSilently = () => {
      if (saved) {
        const rule = saved.rule.kind === 'skip-digest' ? saved.rule : { kind: 'skip-digest' as const };
        remember(target, rule, seenInChannel);
      }
      settled.add(id);
    };
    if (initializing || proofOfRead || notice?.unread === false || saved?.rule.kind === 'skip-digest') {
      completeSilently();
      continue;
    }
    const sameTargetRule = saved?.target === target ? saved.rule : undefined;
    const filtered = actual !== undefined && actual.status !== 'unread';
    const currentRule = candidateRule(state, target, thread, inChannel, filtered);
    const learnedChannelAnchor =
      !saved?.seenInChannel &&
      currentRule !== 'unverified' &&
      currentRule?.kind === 'after-baseline' &&
      currentRule.anchorScope === 'channel';
    const savedRule =
      sameTargetRule?.kind === 'await-thread-tail' ||
      (sameTargetRule?.kind === 'unread-notice' && (filtered || currentRule !== undefined)) ||
      (thread && sameTargetRule?.kind === 'after-baseline' && sameTargetRule.anchorScope === 'channel') ||
      learnedChannelAnchor
        ? undefined
        : sameTargetRule;
    const oldChannelAnchor = inChannel && oldChannel?.phase === 'observed' ? oldChannel.anchor : undefined;
    // A saved rule owns the baseline for this retry even if a later tail scan moved the boundary.
    const seenAtBaseline =
      !savedRule &&
      (oldChannelAnchor?.orderedIds.includes(messageId) ||
        previousThread?.anchor?.orderedIds.includes(messageId) ||
        thread?.anchor?.orderedIds.includes(messageId));
    if (seenAtBaseline || (target.kind === 'channel' && filtered)) {
      completeSilently();
      continue;
    }
    if (!savedRule && inChannel && oldChannel?.phase === 'pending' && !thread) {
      if (actual && history?.coverage !== 'interrupted') completeSilently();
      continue;
    }
    if (thread?.phase === 'pending' && !savedRule) {
      remember(
        target,
        sameTargetRule?.kind === 'await-thread-tail' ? sameTargetRule : { kind: 'await-thread-tail' },
        seenInChannel
      );
      continue;
    }

    const criterion = savedRule ?? currentRule;
    const confirmation = confirmations.get(messageId);
    if (confirmation?.status === 'skip') {
      completeSilently();
      continue;
    }
    if (criterion === 'unverified') continue;
    const observedUnread = confirmation?.status === 'confirmed' || actual?.status === 'unread';
    const canUseNotice = target.kind === 'thread' && notice?.unread && !filtered;
    if (!criterion && !observedUnread && !canUseNotice) continue;
    const rule = criterion ?? { kind: !observedUnread && canUseNotice ? 'unread-notice' : 'confirm-message' };
    const verified = observedUnread || (rule.kind === 'unread-notice' && canUseNotice);
    const createdAtMs = confirmation?.createdAtMs ?? actual?.createdAtMs;
    const order =
      target.kind === 'thread' && !usesChannelHistory(target, rule)
        ? (confirmation?.order ??
          history?.messages
            .filter((message) => message.id === messageId || message.threadId === target.threadId)
            .map(({ id }) => id) ??
          [])
        : (history?.messages.map(({ id }) => id) ?? []);
    const result = verified ? classifyByEvidence(rule, messageId, createdAtMs, order) : 'unknown';
    if (result === 'old') {
      completeSilently();
      continue;
    }
    const channelOutsideWindow = target.kind === 'channel' && !retained.has(messageId) && !saved;
    if (result === 'new' && channelOutsideWindow) continue;
    if (!remember(target, rule, seenInChannel)) continue;
    if (result === 'new') {
      settled.add(id);
      rows.push(
        chatDigestRow(id, createdAtMs === undefined ? (notice?.createdAt ?? null) : new Date(createdAtMs).toISOString())
      );
      continue;
    }
    if (!confirmation && target.kind === 'thread') {
      toConfirm.push(target);
    }
  }

  for (const item of unlocated) {
    const messageId = chatApiNumericId(item.chatMessageId);
    if (messageId === undefined || candidates.has(messageId)) continue;
    const id = deliveryId(messageId);
    if (settled.has(id)) continue;
    const channelId = chatApiId(item.chatChannelId);
    if (channelId && channelDirectory.get(channelId)?.muted) continue;
    if (known.has(id)) {
      settled.add(id);
      continue;
    }
    const matching = observedMessages.get(messageId);
    if (matching && (!channelId || matching.channelId === channelId) && matching.message.status !== 'unread') {
      settled.add(id);
      continue;
    }
    if (!initializing) {
      const scoped =
        Object.entries(state.channels).some(
          ([key, channel]) =>
            (!channelId || key === channelId) &&
            (channel.phase === 'pending' || channel.bounded || channel.threadActivity)
        ) || Object.keys(state.threads).some((key) => !channelId || key.startsWith(channelId + ':'));
      if (state.window.kind === 'truncated' || scoped) continue;
      rows.push(chatDigestRow(id, item.createdAt));
    }
    settled.add(id);
  }

  const refreshKnown = (messageId: number, channelId: string) => {
    const id = deliveryId(messageId);
    if (known.has(id) && !channelDirectory.get(channelId)?.muted) settled.add(id);
  };
  for (const [messageId, { channelId }] of observedMessages) refreshKnown(messageId, channelId);
  for (const { target } of notices.values()) refreshKnown(target.messageId, target.channelId);

  return {
    state: {
      ...updated,
      pending: updated.pending.filter(
        ({ target }) => !settled.has(deliveryId(target.messageId)) && !known.has(deliveryId(target.messageId))
      )
    },
    settled,
    rows,
    work,
    toConfirm,
    overflow
  };
}
