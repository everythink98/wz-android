import { z } from 'zod';
import { strictPositiveInteger as chatApiNumericId } from '@/domain/forum/numericValues';
import { NOTIFICATION_DELIVERY_ROW_LIMIT as limit, NOTIFICATION_RECEIPT_LIMIT } from './notificationQuality';
import type { ChatChannel, ChatDirectory, ChatThread, NotificationDeliveryRow } from './models';

export const CHAT_HISTORY_PAGE_LIMIT = 3;
export const CHAT_HISTORY_PAGE_SIZE = 30;
const historyLimit = CHAT_HISTORY_PAGE_LIMIT * CHAT_HISTORY_PAGE_SIZE;
export { chatApiNumericId };
export function chatApiId(value: unknown) {
  return chatApiNumericId(value)?.toString();
}
export function maxDefined(...values: (number | undefined)[]) {
  return values.reduce<number | undefined>(
    (a, b) => (b === undefined || (a !== undefined && a > b) ? a : b),
    undefined
  );
}

const id = z.number().int().positive();
const key = z.string().refine((value) => chatApiId(value) === value);
const time = z.number().int().nonnegative();
const anchorSchema = z
  .object({
    orderedIds: z.array(id).max(historyLimit),
    latestCreatedAtMs: time.optional()
  })
  .refine((a) => a.orderedIds.length > 0 || a.latestCreatedAtMs !== undefined);
const common = { channelId: key, messageId: id };
const threadTarget = z.object({ ...common, kind: z.literal('thread'), threadId: key });
const workSchema = z.object({
  target: z.discriminatedUnion('kind', [z.object({ ...common, kind: z.literal('channel') }), threadTarget]),
  rule: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('confirm-message') }),
    z.object({ kind: z.literal('unread-notice') }),
    z.object({ kind: z.literal('skip-digest') }),
    z.object({ kind: z.literal('await-thread-tail') }),
    z
      .object({
        kind: z.literal('after-baseline'),
        anchor: anchorSchema.optional(),
        cutoffSecond: time.optional(),
        anchorScope: z.literal('channel').optional()
      })
      .refine((rule) => rule.anchor !== undefined || rule.cutoffSecond !== undefined)
  ]),
  seenInChannel: z.literal(true).optional(),
  unreadConflict: z.literal(true).optional()
});
const windowSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('complete'), firstPageTimeMs: time.optional() }),
  z.object({ kind: z.literal('truncated'), firstPageTimeMs: time })
]);
const threadKeySchema = z.string().refine((value) => {
  const ids = value.split(':');
  return ids.length === 2 && ids.every((part) => chatApiId(part) === part);
});
export const chatDeliveryStateSchema = z.preprocess(
  (input) => {
    if (input && typeof input === 'object') {
      for (const field of ['channels', 'threads'] as const) {
        const record = Reflect.get(input, field);
        if (record && Object.hasOwn(record, '__proto__')) return null;
      }
    }
    return input;
  },
  z.object({
    version: z.literal(4),
    window: windowSchema,
    channels: z.record(
      key,
      z.discriminatedUnion('phase', [
        z.object({ phase: z.literal('pending') }),
        z.object({
          phase: z.literal('observed'),
          anchor: anchorSchema.optional(),
          bounded: z.boolean(),
          threadActivity: z.boolean()
        })
      ])
    ),
    threads: z.record(
      threadKeySchema,
      z.discriminatedUnion('phase', [
        z.object({ phase: z.literal('pending'), anchor: anchorSchema.optional(), cursor: id.optional() }),
        z.object({ phase: z.literal('observed'), anchor: anchorSchema })
      ])
    ),
    pending: z.array(workSchema)
  })
);

type HistoryAnchor = z.infer<typeof anchorSchema>;
export type ChatWork = z.infer<typeof workSchema>;
type ChatTarget = ChatWork['target'];
export type ChatThreadTarget = z.infer<typeof threadTarget>;
export type ChatDeliveryState = z.infer<typeof chatDeliveryStateSchema>;
export type ChatNotificationWindow = ChatDeliveryState['window'] | { kind: 'truncated'; firstPageTimeMs?: undefined };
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
interface ChatDeliveryObservation {
  incomplete?: boolean;
  window: ChatNotificationWindow;
  notifications: readonly NotificationDeliveryRow[];
  directory: ChatDirectory | undefined;
  channels: ReadonlyMap<string, ChatChannelHistory>;
  tails: ReadonlyMap<string, ChatThreadTail>;
  confirmations: ReadonlyMap<number, ChatThreadConfirmation>;
}
type PreparedChatDelivery = ReturnType<typeof prepareChatDelivery>;
export type ChatDeliveryScan = ChatDeliveryObservation | PreparedChatDelivery;

const threadKey = ({ channelId, threadId }: ChatThread) => channelId + ':' + threadId;
const receiptPrefix = 'chat-message:';
const receipt = (messageId: number) => receiptPrefix + messageId;
export const isChatReceipt = (id: string) => id.startsWith(receiptPrefix);
export function chatHistoryAnchor(messages: readonly { id: number; createdAtMs?: number }[]): HistoryAnchor {
  return {
    orderedIds: [...new Set(messages.map((m) => m.id))].slice(-historyLimit),
    latestCreatedAtMs: maxDefined(...messages.map((m) => m.createdAtMs))
  };
}

export function canObserveChat(state: ChatDeliveryState | undefined, window: ChatNotificationWindow) {
  return !!state || window.kind === 'complete' || window.firstPageTimeMs !== undefined;
}

export function planChatReads(state: ChatDeliveryState | undefined, directory: ChatDirectory) {
  const channels: ChatChannelRequest[] = [];
  const threads: ChatThreadRequest[] = [];
  const muted = new Set(directory.channels.filter((c) => c.muted).map((c) => c.channelId));
  for (const channel of directory.channels) {
    const { muted, readThrough, unreadCount, channelId } = channel;
    if (muted || readThrough === undefined || unreadCount === undefined) continue;
    const pendingMessageIds =
      state?.pending
        .filter(
          ({ target, seenInChannel }) =>
            target.channelId === channelId &&
            (seenInChannel || target.kind === 'channel') &&
            target.messageId > readThrough
        )
        .map((w) => w.target.messageId) ?? [];
    if (unreadCount > 0 || pendingMessageIds.length) channels.push({ ...channel, readThrough, pendingMessageIds });
  }
  for (const thread of directory.unreadThreads) {
    const saved = state?.threads[threadKey(thread)];
    if (!muted.has(thread.channelId) && (!state || saved?.phase === 'pending'))
      threads.push({ ...thread, cursor: saved?.phase === 'pending' ? saved.cursor : undefined });
  }
  return {
    channels: channels.slice(0, limit),
    threads: threads.slice(0, limit),
    overflow: channels.length > limit || threads.length > limit
  };
}

type Notice = { target: ChatTarget; unread: boolean | 'conflict'; createdAt: string | null };

function compatibleLocation(a: ChatTarget, b: ChatTarget) {
  return a.channelId === b.channelId && (a.kind !== 'thread' || b.kind !== 'thread' || a.threadId === b.threadId);
}

function mergeNotice(previous: Notice | null | undefined, current: Notice): Notice | null {
  if (previous === undefined) return current;
  if (!previous) return null;
  const a = previous.target;
  const b = current.target;
  if (!compatibleLocation(a, b)) return null;
  return {
    target: a.kind === 'thread' ? a : b,
    unread: previous.unread === current.unread ? current.unread : 'conflict',
    createdAt:
      !previous.createdAt || (current.createdAt && Date.parse(current.createdAt) > Date.parse(previous.createdAt))
        ? current.createdAt
        : previous.createdAt
  };
}

export function prepareChatDelivery(observation: ChatDeliveryObservation) {
  const { directory, notifications, channels } = observation;
  const channelDirectory = new Map(directory?.channels.map((channel) => [channel.channelId, channel]));
  const unmutedThreads = directory?.unreadThreads.filter((t) => !channelDirectory.get(t.channelId)?.muted) ?? [];
  const notices = new Map<number, Notice | null>();
  const unlocated: { messageId: number; channelId?: string; createdAt: string | null }[] = [];
  const retained = new Map<number, string>();
  const observedMessages = new Map<string, { channelId: string; message: ChatHistoryMessage }>();
  for (const { chatMessageId, chatChannelId, chatThreadId, chatTargetKind, unread, createdAt } of notifications) {
    const messageId = chatApiNumericId(chatMessageId);
    if (!messageId) continue;
    const channelId = chatApiId(chatChannelId);
    const threadId = chatApiId(chatThreadId);
    const muted = channelId && channelDirectory.get(channelId)?.muted;
    if (!muted) retained.set(messageId, receipt(messageId));
    if (!channelId || (chatTargetKind === 'thread' && !threadId && !unread)) {
      if (!muted) unlocated.push({ messageId, channelId, createdAt });
      continue;
    }
    const target: ChatTarget = threadId
      ? { kind: 'thread', channelId, threadId, messageId }
      : { kind: 'channel', channelId, messageId };
    notices.set(
      messageId,
      mergeNotice(notices.get(messageId), {
        target,
        unread,
        createdAt: createdAt && Number.isFinite(Date.parse(createdAt)) ? createdAt : null
      })
    );
  }
  // 先比较各频道的末条时间。频道内按站点返回的顺序倒取，不能按消息 ID 断定先后。
  const ordered = [...channels].sort(
    ([a, first], [b, second]) =>
      (second.messages.at(-1)?.createdAtMs ?? 0) - (first.messages.at(-1)?.createdAtMs ?? 0) || Number(a) - Number(b)
  );
  for (const [channelId, history] of ordered) {
    for (const message of [...history.messages].reverse()) {
      const token = receipt(message.id);
      retained.set(message.id, token);
      observedMessages.set(token, { channelId, message });
    }
  }
  return { ...observation, channelDirectory, unmutedThreads, notices, unlocated, retained, observedMessages };
}

export function addChatWork(
  state: ChatDeliveryState,
  work: readonly ChatWork[],
  known: ReadonlySet<string>
): ChatDeliveryState {
  const pending = new Map<number, ChatWork>();
  for (const item of [...state.pending, ...work]) {
    if (!known.has(receipt(item.target.messageId))) pending.set(item.target.messageId, item);
  }
  return { ...state, pending: [...pending.values()] };
}

function advanceBoundaries(
  previous: ChatDeliveryState | undefined,
  scan: PreparedChatDelivery
): ChatDeliveryState | undefined {
  const window = previous?.window ?? scan.window;
  if (!previous && !scan.directory) return;
  if (window.kind === 'truncated' && window.firstPageTimeMs === undefined) return;
  const channels = { ...previous?.channels };
  const threads = { ...previous?.threads };
  for (const channel of scan.channelDirectory.values()) {
    const { muted, channelId, threadActivity, isRead, unreadCount, readThrough } = channel;
    if (muted) continue;
    if (isRead && !threadActivity) {
      delete channels[channelId];
      continue;
    }
    if (previous && channels[channelId]?.phase !== 'pending') continue;
    if (readThrough !== undefined && unreadCount === 0) {
      if (threadActivity) channels[channelId] = { phase: 'observed', bounded: false, threadActivity };
      continue;
    }
    const history = scan.channels.get(channelId);
    if (!history || history.coverage === 'interrupted') {
      channels[channelId] = { phase: 'pending' };
      continue;
    }
    const anchor = chatHistoryAnchor(history.messages);
    channels[channelId] = {
      phase: 'observed',
      threadActivity,
      bounded: history.coverage === 'bounded' || anchor.orderedIds.length > limit,
      anchor: anchor.orderedIds.length ? anchor : undefined
    };
  }
  for (const thread of scan.unmutedThreads) {
    const name = threadKey(thread);
    const saved = threads[name];
    if (previous && saved?.phase !== 'pending') continue;
    const tail = scan.tails.get(name);
    if (!tail) {
      threads[name] ??= { phase: 'pending' };
      continue;
    }
    const anchor = {
      orderedIds: [...new Set([...(saved?.anchor?.orderedIds ?? []), ...tail.anchor.orderedIds])].slice(-historyLimit),
      latestCreatedAtMs: maxDefined(saved?.anchor?.latestCreatedAtMs, tail.anchor.latestCreatedAtMs)
    };
    threads[name] =
      tail.progress.kind === 'complete'
        ? { phase: 'observed', anchor }
        : { phase: 'pending', anchor, cursor: tail.progress.cursor };
  }
  return { version: 4, window, channels, threads, pending: [] };
}
type Evidence = {
  target: ChatTarget;
  saved?: ChatWork;
  notice?: Notice;
  message?: ChatHistoryMessage;
};

function collectCandidates(previous: ChatDeliveryState | undefined, scan: PreparedChatDelivery) {
  const byMessage = new Map<number, Evidence>();
  for (const saved of previous?.pending ?? []) {
    byMessage.set(saved.target.messageId, { target: saved.target, saved });
  }
  for (const notice of scan.notices.values()) {
    if (!notice) continue;
    const { target } = notice;
    const pending = byMessage.get(target.messageId);
    // Muting blocks new work, but read and conflicting notices still update
    // the same message deferred during an earlier directory failure.
    if (pending ? !compatibleLocation(pending.target, target) : scan.channelDirectory.get(target.channelId)?.muted)
      continue;
    const candidate = pending ?? { target: { ...target } };
    if (candidate.target.kind === 'channel' && target.kind === 'thread') candidate.target = { ...target };
    candidate.notice = notice;
    byMessage.set(target.messageId, candidate);
  }
  for (const { message, channelId } of scan.observedMessages.values()) {
    const { id: messageId, threadId } = message;
    const pending = byMessage.get(messageId);
    if (!pending && (message.status !== 'unread' || scan.channelDirectory.get(channelId)?.muted)) continue;
    if (
      pending &&
      (pending.target.channelId !== channelId ||
        (threadId && pending.target.kind === 'thread' && pending.target.threadId !== threadId))
    )
      continue;
    const candidate: Evidence = pending ?? { target: { kind: 'channel', channelId, messageId } };
    if (threadId && candidate.target.kind === 'channel')
      candidate.target = { kind: 'thread', channelId, threadId, messageId };
    candidate.message = message;
    byMessage.set(messageId, candidate);
  }
  return byMessage;
}

type Rule = ChatWork['rule'];
const skip = { kind: 'skip-digest' } as const;
const confirm = { kind: 'confirm-message' } as const;
const fromNotice = { kind: 'unread-notice' } as const;

function deliveryRule(
  { saved, notice, target, message }: Evidence,
  previous: ChatDeliveryState | undefined,
  state: ChatDeliveryState
): Rule {
  if (!previous || notice?.unread === false || saved?.rule.kind === 'skip-digest') return skip;
  // 重试继承首次确认的边界。只有新证据能把普通通知识别为频道广播或已知话题。
  if (saved?.target.kind === target.kind && saved.rule.kind !== 'await-thread-tail') {
    const broadcast = target.kind === 'thread' && message && !saved.seenInChannel && !state.threads[threadKey(target)];
    if (!broadcast) return saved.rule;
  }
  const channel = previous.channels[target.channelId];
  const anchor = channel?.phase === 'observed' ? channel.anchor : undefined;
  const { window } = previous;
  const cutoffSecond = window.firstPageTimeMs === undefined ? undefined : Math.floor(window.firstPageTimeMs / 1000);
  if (target.kind === 'thread') {
    const key = threadKey(target);
    const thread = state.threads[key];
    if (previous.threads[key]?.anchor?.orderedIds.includes(target.messageId)) return skip;
    if (thread?.phase === 'pending') return { kind: 'await-thread-tail' };
    if (thread) return { kind: 'after-baseline', anchor: thread.anchor };
    if (message && anchor) return { kind: 'after-baseline', anchor, anchorScope: 'channel' };
    if (cutoffSecond !== undefined && (window.kind === 'truncated' || channel))
      return { kind: 'after-baseline', cutoffSecond };
    return notice?.unread === true ? fromNotice : confirm;
  }
  if (channel?.phase === 'pending') return skip;
  if (channel?.phase === 'observed' && anchor?.orderedIds.includes(target.messageId)) return skip;
  if (channel?.phase === 'observed' && channel.bounded && anchor) return { kind: 'after-baseline', anchor };
  return notice?.unread === true ? fromNotice : confirm;
}

type Outcome = 'absorb' | 'deliver' | 'wait' | 'confirm';

function compareHistory(
  id: number,
  rule: Extract<Rule, { kind: 'after-baseline' }>,
  order: readonly number[],
  createdAtMs?: number
): Outcome {
  const { anchor, cutoffSecond } = rule;
  if (cutoffSecond !== undefined) {
    if (createdAtMs === undefined) return 'wait';
    if (Math.floor(createdAtMs / 1000) <= cutoffSecond) return 'absorb';
  }
  if (!anchor) return 'deliver';
  if (anchor.orderedIds.includes(id)) return 'absorb';
  const position = order.indexOf(id);
  const last = order.findLastIndex((value) => anchor.orderedIds.includes(value));
  if (last >= 0 && position >= 0) return position > last ? 'deliver' : 'absorb';
  if (createdAtMs === undefined || anchor.latestCreatedAtMs === undefined || createdAtMs === anchor.latestCreatedAtMs)
    return 'wait';
  return createdAtMs > anchor.latestCreatedAtMs ? 'deliver' : 'absorb';
}

function resolveMessage(
  { target, rule, seenInChannel, unreadConflict }: ChatWork,
  scan: PreparedChatDelivery,
  message?: ChatHistoryMessage
): Outcome {
  const { channelId, messageId } = target;
  const channel = scan.channelDirectory.get(channelId);
  if (
    rule.kind === 'skip-digest' ||
    (message && message.status !== 'unread') ||
    (seenInChannel && channel?.readThrough !== undefined && messageId <= channel.readThrough)
  )
    return 'absorb';
  // A failed directory read cannot establish that the channel allows notifications.
  if (!scan.directory || channel?.muted || rule.kind === 'await-thread-tail') return 'wait';
  if (rule.kind === 'after-baseline' && rule.anchor?.orderedIds.includes(messageId)) return 'absorb';
  // A thread lookup confirms the author and time, but cannot prove unread progress.
  if (unreadConflict && !message) return scan.confirmations.get(messageId)?.status === 'skip' ? 'absorb' : 'wait';
  if (target.kind === 'thread') {
    const confirmation = scan.confirmations.get(messageId);
    if (confirmation?.status === 'skip') return 'absorb';
    if (rule.kind === 'unread-notice') return 'deliver';
    if (message?.status === 'unread') {
      if (rule.kind === 'confirm-message') return 'deliver';
      const order =
        rule.anchorScope === 'channel' ? (scan.channels.get(channelId)?.messages.map((m) => m.id) ?? []) : [];
      const progress = compareHistory(messageId, rule, order, message.createdAtMs);
      if (progress !== 'wait' || rule.anchorScope === 'channel') return progress;
    }
    if (!confirmation) return 'confirm';
    return rule.kind === 'confirm-message'
      ? 'deliver'
      : compareHistory(messageId, rule, confirmation.order, confirmation.createdAtMs);
  }
  if (rule.kind === 'unread-notice') return 'deliver';
  if (!message) return 'wait';
  if (rule.kind === 'confirm-message') return 'deliver';
  return compareHistory(
    messageId,
    rule,
    scan.channels.get(channelId)?.messages.map((m) => m.id) ?? [],
    message.createdAtMs
  );
}

function deliveryTime({ notice, message, target }: Evidence, scan: PreparedChatDelivery) {
  if (notice?.createdAt) return notice.createdAt;
  const thread = target.kind === 'thread' && scan.confirmations.get(target.messageId);
  const time = message?.createdAtMs ?? (thread && thread.status === 'confirmed' ? thread.createdAtMs : undefined);
  return time === undefined ? null : new Date(time).toJSON();
}

export function decideChatDelivery(
  previous: ChatDeliveryState | undefined,
  observation: ChatDeliveryScan,
  known: ReadonlySet<string>
) {
  const scan = 'observedMessages' in observation ? observation : prepareChatDelivery(observation);
  const state = advanceBoundaries(previous, scan);
  const settled = new Set<string>();
  const rows: NotificationDeliveryRow[] = [];
  const work: ChatWork[] = [];
  const toConfirm: ChatThreadTarget[] = [];
  const candidates = collectCandidates(previous, scan);
  let overflow = false;
  let position = 0;
  let historyCount = 0;
  if (!previous && state) for (const item of scan.unlocated) settled.add(receipt(item.messageId));
  for (const candidate of candidates.values()) {
    const { target, saved, message } = candidate;
    const id = receipt(target.messageId);
    // Keep the same bounded window on replay. Otherwise an evicted receipt
    // outside it could displace another and trigger the same digest every poll.
    if (message || candidate.notice) position++;
    if (position > NOTIFICATION_RECEIPT_LIMIT && !saved) {
      overflow = true;
      continue;
    }
    if (known.has(id)) {
      settled.add(id);
      continue;
    }
    if (!state) continue;
    const rule = deliveryRule(candidate, previous, state);
    const next: ChatWork = { target, rule, ...(message || saved?.seenInChannel ? { seenInChannel: true } : {}) };
    if (!message && (candidate.notice?.unread === 'conflict' || saved?.unreadConflict)) next.unreadConflict = true;
    const outcome = resolveMessage(next, scan, message);
    // Charge new history only when it can be delivered or seeds the initial
    // baseline. Staging a pending row between planning and commit must not
    // open a second batch, and unresolved channels cannot block another one.
    if (message && !candidate.notice && (!previous || outcome === 'deliver') && ++historyCount > limit) {
      if (saved) state.pending.push(next);
      overflow = true;
      continue;
    }
    if (outcome === 'wait' || outcome === 'confirm') {
      state.pending.push(next);
      if (outcome === 'confirm' && target.kind === 'thread') toConfirm.push(target);
    } else {
      settled.add(id);
      if (outcome === 'deliver')
        rows.push({
          id,
          source: 'linuxdo',
          actor: { name: '' },
          kind: 'chat',
          unread: true,
          createdAt: deliveryTime(candidate, scan)
        });
    }
    if (outcome === 'absorb') next.rule = skip;
    if (
      previous &&
      (outcome !== 'absorb' || saved) &&
      (target !== saved?.target ||
        next.rule !== saved.rule ||
        next.seenInChannel !== saved.seenInChannel ||
        next.unreadConflict !== saved.unreadConflict)
    )
      work.push(next);
  }
  for (const id of scan.retained.values()) if (known.has(id)) settled.add(id);
  return { state, settled, rows, work, toConfirm, overflow };
}
