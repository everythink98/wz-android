import { z } from 'zod';
import type { NotificationDeliveryRow } from './models';
import { NOTIFICATION_DELIVERY_ROW_LIMIT } from './notificationQuality';

export const CHAT_HISTORY_PAGE_LIMIT = 3;
export const CHAT_HISTORY_PAGE_SIZE = 30;
const MAX_ANCHORS = CHAT_HISTORY_PAGE_LIMIT * CHAT_HISTORY_PAGE_SIZE;
const MAX_PENDING_CHECKS = 200;

export function chatApiNumericId(value: unknown) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : undefined;
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) return undefined;
  const id = Number(value);
  return Number.isSafeInteger(id) ? id : undefined;
}

export function chatApiId(value: unknown) {
  const id = chatApiNumericId(value);
  if (id === undefined) return undefined;
  return typeof value === 'string' ? value : String(id);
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

interface ChatChannel {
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

type PreparedChatDelivery = ReturnType<typeof prepareChatDelivery>;
export type ChatDeliveryScan = ChatDeliveryObservation | PreparedChatDelivery;

const threadKey = ({ channelId, threadId }: ChatThread) => channelId + ':' + threadId;
const deliveryId = (id: number) => 'chat-message:' + id;
const second = (timestamp: number) => Math.floor(timestamp / 1000);

export function chatHistoryAnchor(messages: readonly { id: number; createdAtMs?: number }[]): HistoryAnchor {
  const ids = new Set<number>();
  let latestCreatedAtMs: number | undefined;
  for (const { id, createdAtMs } of messages) {
    ids.add(id);
    latestCreatedAtMs = maxDefined(latestCreatedAtMs, createdAtMs);
  }
  return { orderedIds: [...ids].slice(-MAX_ANCHORS), latestCreatedAtMs };
}

export function canObserveChat(state: ChatDeliveryState | undefined, window: ChatNotificationWindow) {
  return Boolean(state) || window.kind === 'complete' || window.firstPageTimeMs !== undefined;
}

function usesChannelHistory(target: ChatTarget, rule: ChatWork['rule']) {
  return target.kind === 'channel' || (rule.kind === 'after-baseline' && rule.anchorScope === 'channel');
}

function needsChannelHistory({ target, seenInChannel }: ChatWork, readThrough: number | undefined) {
  return !seenInChannel || readThrough === undefined || target.messageId > readThrough;
}

function pendingChannelReads(work: readonly ChatWork[]) {
  const groups = new Map<string, ChatWork[]>();
  for (const item of work) {
    if (item.rule.kind === 'skip-digest' || !usesChannelHistory(item.target, item.rule)) continue;
    const { channelId } = item.target;
    const pending = groups.get(channelId);
    if (pending) pending.push(item);
    else groups.set(channelId, [item]);
  }
  return groups;
}

export function planChatReads(state: ChatDeliveryState | undefined, directory: ChatDirectory) {
  const pendingChannels = pendingChannelReads(state?.pending ?? []);
  const unmuted = new Set<string>();
  const channels: ChatChannelRequest[] = [];
  for (const channel of directory.channels) {
    const { channelId, readThrough } = channel;
    if (channel.muted) continue;
    unmuted.add(channelId);
    if (readThrough === undefined) continue;
    const pending = pendingChannels.get(channelId);
    if (!channel.unreadCount && !pending) continue;
    const pendingMessageIds: number[] = [];
    for (const work of pending ?? []) {
      if (needsChannelHistory(work, readThrough)) pendingMessageIds.push(work.target.messageId);
    }
    if (channel.unreadCount || pendingMessageIds.length) channels.push({ ...channel, readThrough, pendingMessageIds });
  }
  channels.sort(
    (a, b) =>
      Number(Boolean(b.pendingMessageIds.length)) - Number(Boolean(a.pendingMessageIds.length)) ||
      (b.head?.createdAtMs ?? -Infinity) - (a.head?.createdAtMs ?? -Infinity) ||
      (b.head?.id ?? 0) - (a.head?.id ?? 0)
  );
  const threads: ChatThreadRequest[] = [];
  for (const thread of directory.unreadThreads) {
    if (!unmuted.has(thread.channelId)) continue;
    const current = state?.threads[threadKey(thread)];
    if (!state) threads.push(thread);
    else if (current?.phase === 'pending') threads.push({ ...thread, cursor: current.cursor });
    if (threads.length === NOTIFICATION_DELIVERY_ROW_LIMIT) break;
  }
  return { channels: channels.slice(0, NOTIFICATION_DELIVERY_ROW_LIMIT), threads };
}

function updateChatBaseline(state: ChatDeliveryState, observation: PreparedChatDelivery, initializing: boolean) {
  const { directory, retained, unmutedThreads } = observation;
  if (!directory) return state;
  let pendingChannels: Map<string, ChatWork[]> | undefined;
  const channels = { ...state.channels };
  const threads = { ...state.threads };
  for (const channel of directory.channels) {
    const { channelId } = channel;
    if (channel.muted) continue;
    const previous = channels[channelId];
    if (channel.isRead && !initializing) {
      pendingChannels ??= pendingChannelReads(state.pending);
      if (!pendingChannels.get(channelId)?.some((work) => needsChannelHistory(work, channel.readThrough))) {
        delete channels[channelId];
        continue;
      }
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
  for (const thread of unmutedThreads) {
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

function indexChatHistory(channels: ChatDeliveryObservation['channels']) {
  const observedMessages = new Map<string, { channelId: string; message: ChatHistoryMessage }>();
  const eligible: { id: number; channelId: string; nearbyTime: number; position: number }[] = [];
  for (const [channelId, { messages }] of channels) {
    let nearbyTime = Number.NEGATIVE_INFINITY;
    messages.forEach((message, position) => {
      const { id, status, createdAtMs } = message;
      observedMessages.set(deliveryId(id), { channelId, message });
      nearbyTime = createdAtMs ?? nearbyTime;
      if (status === 'unread') eligible.push({ id, channelId, nearbyTime, position });
    });
  }
  eligible.sort((a, b) => b.nearbyTime - a.nearbyTime || b.position - a.position || b.id - a.id);
  const retained = new Map<number, string>();
  for (const { id, channelId } of eligible.slice(0, NOTIFICATION_DELIVERY_ROW_LIMIT)) retained.set(id, channelId);
  return { observedMessages, retained };
}

function targetFromNotification(
  item: NotificationDeliveryRow,
  messageId: number,
  channelId?: string
): ChatTarget | undefined {
  if (!channelId) return undefined;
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

// Only index the completed scan. Confirmation results, the ledger and pending work can still change before commit.
export function prepareChatDelivery(observation: ChatDeliveryObservation) {
  const { observedMessages, retained } = indexChatHistory(observation.channels);
  const channelDirectory = new Map<string, ChatChannel>();
  const unmuted = new Set<string>();
  for (const channel of observation.directory?.channels ?? []) {
    channelDirectory.set(channel.channelId, channel);
    if (!channel.muted) unmuted.add(channel.channelId);
  }
  const unmutedThreads = observation.directory?.unreadThreads.filter((thread) => unmuted.has(thread.channelId)) ?? [];
  const notices = new Map<number, { target: ChatTarget; unread: boolean; createdAt: string | null }>();
  const unlocated: { messageId: number; channelId?: string; createdAt: string | null }[] = [];
  for (const item of observation.notifications) {
    if (!item.chatMessageId) continue;
    const messageId = chatApiNumericId(item.chatMessageId);
    if (!messageId) continue;
    const channelId = chatApiId(item.chatChannelId);
    const target = targetFromNotification(item, messageId, channelId);
    if (!target) {
      if (item.unread) unlocated.push({ messageId, channelId, createdAt: item.createdAt });
      continue;
    }
    const previous = notices.get(messageId);
    notices.set(messageId, {
      target: preferThreadTarget(previous?.target, target),
      unread: item.unread || previous?.unread === true,
      createdAt: !item.unread && previous?.unread ? previous.createdAt : item.createdAt
    });
  }
  return { ...observation, observedMessages, retained, channelDirectory, unmutedThreads, notices, unlocated };
}

function hasChannelBaseline(channel: ChatDeliveryState['channels'][string] | undefined) {
  return channel && (channel.phase === 'pending' || channel.bounded || channel.threadActivity);
}

function baselineChannelIds(state: ChatDeliveryState) {
  const ids = new Set<string>();
  for (const [key, channel] of Object.entries(state.channels)) {
    if (hasChannelBaseline(channel)) ids.add(key);
  }
  for (const key of Object.keys(state.threads)) ids.add(key.slice(0, key.indexOf(':')));
  return ids;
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
  const scoped = Boolean(thread || hasChannelBaseline(channel));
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

type HistoryOrder = readonly (number | ChatHistoryMessage)[];

// A decision may classify many candidates against the same channel or thread.
// Keep first positions and the last surviving anchor local to this observation.
function createHistoryLookup() {
  const anchors = new Map<HistoryAnchor, Set<number>>();
  const idsFor = (anchor: HistoryAnchor) => {
    let ids = anchors.get(anchor);
    if (!ids) {
      ids = new Set(anchor.orderedIds);
      anchors.set(anchor, ids);
    }
    return ids;
  };
  const positions = new Map<HistoryOrder, Map<number, number>>();
  const tails = new Map<HistoryAnchor, { order: HistoryOrder; threadId?: string; index: number }>();
  function position(order: HistoryOrder, id: number) {
    let indices = positions.get(order);
    if (!indices) {
      indices = new Map();
      for (const [index, entry] of order.entries()) {
        const key = typeof entry === 'number' ? entry : entry.id;
        if (!indices.has(key)) indices.set(key, index);
      }
      positions.set(order, indices);
    }
    return indices.get(id) ?? -1;
  }
  function lastAnchor(order: HistoryOrder, anchor: HistoryAnchor, threadId?: string) {
    const cached = tails.get(anchor);
    if (cached?.order === order && cached.threadId === threadId) return cached.index;
    const ids = idsFor(anchor);
    let index = order.length - 1;
    for (; index >= 0; index--) {
      const entry = order[index]!;
      if (threadId !== undefined && typeof entry !== 'number' && entry.threadId !== threadId) continue;
      if (ids.has(typeof entry === 'number' ? entry : entry.id)) break;
    }
    tails.set(anchor, { order, threadId, index });
    return index;
  }
  return { idsFor, position, lastAnchor };
}

function classifyByEvidence(
  rule: ConfirmationRule,
  target: ChatTarget,
  createdAtMs: number | undefined,
  history: ChatChannelHistory | undefined,
  lookup: ReturnType<typeof createHistoryLookup>,
  confirmedOrder?: readonly number[]
) {
  if (rule.kind !== 'after-baseline') return 'new';
  const { messageId } = target;
  const { anchor, cutoffSecond } = rule;
  if (anchor && lookup.idsFor(anchor).has(messageId)) return 'old';
  if (cutoffSecond !== undefined && createdAtMs !== undefined && second(createdAtMs) <= cutoffSecond) return 'old';
  if (!anchor) return cutoffSecond !== undefined && createdAtMs !== undefined ? 'new' : 'unknown';
  const previousTime = anchor.latestCreatedAtMs;
  if (createdAtMs !== undefined && previousTime !== undefined && createdAtMs < previousTime) return 'old';
  const newer = previousTime !== undefined && createdAtMs !== undefined && createdAtMs > previousTime;
  const threadId = target.kind === 'thread' && !usesChannelHistory(target, rule) ? target.threadId : undefined;
  const order = threadId !== undefined && confirmedOrder ? confirmedOrder : history?.messages;
  const index = order ? lookup.position(order, messageId) : -1;
  // The last surviving anchor wins. A later anchor overrides a newer timestamp, but an earlier one
  // cannot satisfy a required cutoff without a timestamp.
  const earlierCanProveNew = !newer && (cutoffSecond === undefined || createdAtMs !== undefined);
  const start = earlierCanProveNew ? 0 : index + 1;
  if (order && index >= 0 && start < order.length && anchor.orderedIds.length) {
    const last = lookup.lastAnchor(order, anchor, threadId);
    if (last >= start) return last > index ? 'old' : 'new';
  }
  return newer ? 'new' : 'unknown';
}

export function addChatWork(state: ChatDeliveryState, work: readonly ChatWork[], known: ReadonlySet<string>) {
  if (!work.length) return state;
  const pending = new Map<number, ChatWork>();
  for (const item of state.pending) pending.set(item.target.messageId, item);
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
  observation: ChatDeliveryScan,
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

  const lookup = createHistoryLookup();
  const { idsFor } = lookup;
  const scan = 'observedMessages' in observation ? observation : prepareChatDelivery(observation);
  const { observedMessages, retained, channelDirectory, notices, unlocated } = scan;
  const updated = updateChatBaseline(state, scan, initializing);
  const pending = new Map<number, ChatWork>();
  const candidates = new Map<number, ChatTarget>();
  for (const item of state.pending) {
    pending.set(item.target.messageId, item);
    candidates.set(item.target.messageId, item.target);
  }
  for (const { target, unread } of notices.values()) {
    if (!unread) continue;
    const current = candidates.get(target.messageId);
    // Keep pending targets by identity. Give each decision its own copy for new work and confirmations.
    if (preferThreadTarget(current, target) !== current) candidates.set(target.messageId, { ...target });
  }
  for (const [messageId, channelId] of retained) {
    if (!candidates.has(messageId)) candidates.set(messageId, { kind: 'channel', channelId, messageId });
  }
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
  for (const candidate of candidates.values()) {
    const { channelId, messageId } = candidate;
    const id = deliveryId(messageId);
    const channel = channelDirectory.get(channelId);
    if (channel?.muted || known.has(id)) continue;
    const history = channels.get(channelId);
    const message = observedMessages.get(id);
    const actual = message?.channelId === channelId ? message.message : undefined;
    const target: ChatTarget =
      candidate.kind === 'channel' && actual?.threadId
        ? { kind: 'thread', channelId, threadId: actual.threadId, messageId }
        : candidate;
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
      ((oldChannelAnchor && idsFor(oldChannelAnchor).has(messageId)) ||
        (previousThread?.anchor && idsFor(previousThread.anchor).has(messageId)) ||
        (thread?.anchor && idsFor(thread.anchor).has(messageId)));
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
    const result = verified
      ? classifyByEvidence(rule, target, createdAtMs, history, lookup, confirmation?.order)
      : 'unknown';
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

  let scopedChannels: Set<string> | undefined;
  for (const { messageId, channelId, createdAt } of unlocated) {
    if (candidates.has(messageId)) continue;
    const id = deliveryId(messageId);
    if (settled.has(id)) continue;
    if (channelId && channelDirectory.get(channelId)?.muted) continue;
    if (known.has(id)) {
      settled.add(id);
      continue;
    }
    const matching = observedMessages.get(id);
    if (matching && (!channelId || matching.channelId === channelId) && matching.message.status !== 'unread') {
      settled.add(id);
      continue;
    }
    if (!initializing) {
      if (state.window.kind === 'truncated') continue;
      scopedChannels ??= baselineChannelIds(state);
      if (channelId ? scopedChannels.has(channelId) : scopedChannels.size > 0) continue;
      rows.push(chatDigestRow(id, createdAt));
    }
    settled.add(id);
  }

  const refreshKnown = (id: string, channelId: string) => {
    if (known.has(id) && !channelDirectory.get(channelId)?.muted) settled.add(id);
  };
  if (known.size) {
    for (const [id, { channelId }] of observedMessages) refreshKnown(id, channelId);
    for (const { target } of notices.values()) refreshKnown(deliveryId(target.messageId), target.channelId);
  }

  return {
    state: {
      ...updated,
      pending: updated.pending.filter(({ target }) => {
        const id = deliveryId(target.messageId);
        return !settled.has(id) && !known.has(id);
      })
    },
    settled,
    rows,
    work,
    toConfirm,
    overflow
  };
}
