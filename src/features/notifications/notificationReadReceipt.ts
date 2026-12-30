import type {
  ForumNotification,
  NotificationDetail,
  NotificationMarkResult,
  PrivateTopicTimings
} from '@/domain/notifications/models';
import { privateTopicConversationId, privateTopicNotificationId } from '@/domain/notifications/conversations';
import type { ForumWrites, NotificationReadState, SettledMark } from '@/forum/forumWrites';

type Attempt = {
  token: symbol;
  controller: AbortController;
  dispatch: { mayHaveSent: boolean };
  messageIds: string[];
  reading?: PrivateTopicTimings;
};

export const privateTopicReadTarget = privateTopicNotificationId;
export function notificationReadTarget(item: ForumNotification) {
  if (item.source === 'linuxdo' && item.remoteReadId) return JSON.stringify(['remote', item.remoteReadId]);
  const topic = privateTopicConversationId(item);
  if (topic) return privateTopicReadTarget(topic);
  const { target } = item;
  if (item.source === 'nodeseek' && target.type === 'private-conversation')
    return JSON.stringify([target.type, target.conversationId]);
  if (target.type === 'chat-channel') return JSON.stringify([target.type, target.channelId]);
  return item.id;
}

export function notificationReadTargets(item: ForumNotification, detail: NotificationDetail) {
  if (item.source === 'nodeseek' && item.target.type === 'private-conversation') {
    const unread = detail.unreadMessageIds ?? [];
    const unknown = detail.unknownReadMessageIds;
    return { unread, unknown, pending: unread.concat(unknown ?? []) };
  }
  if (item.target.type === 'chat-channel' && !item.remoteReadId) {
    const latest = detail.messages?.at(-1)?.id;
    const unread = latest ? [latest] : [];
    return { unread, pending: unread };
  }
}

const empty: SettledMark = { phase: 'idle', messages: new Map(), confirmedPrivateFloor: 0 };
function settled(value: NotificationReadState) {
  return value.phase === 'pending' ? value.previous : value;
}
export function observePrivateProgress(session: ForumWrites, target: string, lastRead: number | undefined) {
  if (!session.active || !lastRead) return;
  const state = session.marks.get(target) ?? empty;
  const previous = settled(state);
  if (lastRead <= previous.confirmedPrivateFloor) return;
  const next = { ...previous, confirmedPrivateFloor: lastRead };
  if (lastRead >= (next.unconfirmedPrivateFloor ?? 0)) {
    next.phase = 'confirmed';
    delete next.unconfirmedPrivateFloor;
  }
  session.marks.set(target, state.phase === 'pending' ? { ...state, previous: next } : next);
  session.notify();
}

export function createNotificationReadReceipt(session: ForumWrites, target: string) {
  const snapshot = () => session.marks.get(target) ?? empty;
  const prior = () => settled(snapshot());
  let active: Attempt | undefined;
  const owns = (attempt: Attempt) => {
    const state = snapshot();
    return session.active && active === attempt && state.phase === 'pending' && state.token === attempt.token;
  };
  function publish(mark: NotificationReadState) {
    session.marks.set(target, mark);
    session.notify();
  }

  // Time belongs to the mounted conversation. Only server evidence and submitted ids cross views.
  let visible: readonly number[] = [];
  let since = 0;
  let topicTime = 0;
  const dwell = new Map<number, number>();
  const sent = new Map<number, number>();
  let wake: ReturnType<typeof setTimeout> | undefined;
  let ready: ((reading: PrivateTopicTimings) => void) | undefined;
  let entry: string | null | undefined;
  function observePrivatePosts(floors: readonly number[], at: number) {
    const elapsed = Math.max(0, at - since);
    if (visible.length) topicTime += elapsed;
    for (const floor of visible) dwell.set(floor, (dwell.get(floor) ?? 0) + elapsed);
    visible = floors;
    since = at;
  }
  function privateTopicTimings(lastRead: number | undefined, at = since): PrivateTopicTimings | undefined {
    observePrivatePosts(visible, at);
    const floor = Math.max(lastRead ?? 0, prior().confirmedPrivateFloor);
    const timings: Record<number, number> = {};
    for (const [n, total] of dwell) {
      if (n <= floor || total < 1000) continue;
      const additional = Math.floor(Math.min(topicTime, total - (sent.get(n) ?? 0)));
      if (additional > 0) timings[n] = additional;
    }
    // Keep fractional dwell until dispatch so only the whole milliseconds sent are deducted.
    if (Object.keys(timings).length) return { topicTime: Math.floor(topicTime), timings };
  }
  function schedule() {
    clearTimeout(wake);
    if (!ready || !session.active || !visible.length || snapshot().phase === 'pending') return;
    const { confirmedPrivateFloor, unconfirmedPrivateFloor = 0 } = prior();
    const floor = Math.max(confirmedPrivateFloor, unconfirmedPrivateFloor);
    const reading = privateTopicTimings(floor, performance.now());
    if (reading) {
      const notify = ready;
      ready = undefined;
      notify(reading);
    } else {
      const wait = Math.min(...visible.filter((n) => n > floor).map((n) => 1000 - (dwell.get(n) ?? 0)));
      if (Number.isFinite(wait)) wake = setTimeout(schedule, Math.max(1, Math.ceil(wait)));
    }
  }
  function stopPrivateReading() {
    clearTimeout(wake);
    ready = undefined;
    observePrivatePosts([], performance.now());
  }
  function settle(attempt: Attempt, result: NotificationMarkResult, pending?: readonly string[]) {
    if (!owns(attempt)) return false;
    active = undefined;
    const previous = prior();
    const messages = new Map(previous.messages);
    for (const id of attempt.messageIds) messages.set(id, result.confirmed ? 'confirmed' : 'attempted');
    let incomplete = !result.confirmed || !!pending?.some((id) => messages.get(id) !== 'confirmed');
    const next: SettledMark = { ...previous, messages };
    const reading = attempt.reading;
    if (reading) {
      if (attempt.dispatch.mayHaveSent) {
        topicTime = Math.max(0, topicTime - reading.topicTime);
        for (const [key, time] of Object.entries(reading.timings)) sent.set(+key, (sent.get(+key) ?? 0) + time);
      }
      const through = Math.max(0, ...Object.keys(reading.timings).map(Number));
      next.confirmedPrivateFloor = Math.max(
        next.confirmedPrivateFloor,
        result.privateLastReadPostNumber ?? (result.confirmed ? through : 0)
      );
      next.unconfirmedPrivateFloor = Math.max(next.unconfirmedPrivateFloor ?? 0, through);
      incomplete = next.unconfirmedPrivateFloor > next.confirmedPrivateFloor;
      if (!incomplete) delete next.unconfirmedPrivateFloor;
    }
    next.phase = incomplete ? 'retryable' : 'confirmed';
    publish(next);
    schedule();
    return incomplete || !!result.remainingUnread;
  }
  return {
    subscribe: session.subscribe,
    snapshot,
    owns,
    get phase() {
      return snapshot().phase;
    },
    privateTopicTimings,
    observePrivatePosts,
    stopPrivateReading,
    schedulePrivateRead(lastRead: number | undefined, onReady: (reading: PrivateTopicTimings) => void) {
      observePrivateProgress(session, target, lastRead);
      ready = onReady;
      schedule();
    },
    preparePrivateRead(attempt: Attempt, reading: PrivateTopicTimings, lastRead: number | undefined) {
      if (!owns(attempt)) return;
      const reconcileProgress = (floor: number) => {
        if (owns(attempt)) observePrivateProgress(session, target, floor);
        return prior().confirmedPrivateFloor;
      };
      const progress = reconcileProgress(lastRead ?? 0);
      const timings = Object.fromEntries(Object.entries(reading.timings).filter(([n]) => +n > progress));
      if (!Object.keys(timings).length) return;
      attempt.reading = { topicTime: reading.topicTime, timings };
      return { ...attempt.reading, reconcileProgress };
    },
    observeChannelMessage(latest: string | undefined) {
      if (entry === undefined) entry = latest ?? null;
      return !!latest && latest !== entry;
    },
    canMarkAutomatically(ids?: readonly string[]) {
      const state = snapshot();
      return (
        session.active &&
        state.phase !== 'pending' &&
        (ids ? ids.some((id) => !state.messages.has(id)) : state.phase === 'idle')
      );
    },
    begin(reading?: PrivateTopicTimings) {
      const previous = snapshot();
      if (!session.active || previous.phase === 'pending') return null;
      const token = Symbol();
      active = { token, controller: new AbortController(), dispatch: { mayHaveSent: false }, messageIds: [], reading };
      publish({ phase: 'pending', token, previous });
      return active;
    },
    select(attempt: Attempt, ids: readonly string[] | undefined, explicit: boolean) {
      if (!owns(attempt)) return [];
      const { messages } = prior();
      return (attempt.messageIds = (ids ?? []).filter((id) =>
        explicit ? messages.get(id) !== 'confirmed' : !messages.has(id)
      ));
    },
    noMessages(attempt: Attempt, ids: readonly string[] | undefined) {
      settle(attempt, { confirmed: true }, ids);
      return snapshot().phase;
    },
    completed: settle,
    failed(attempt: Attempt) {
      settle(attempt, { confirmed: false });
    },
    cancel() {
      stopPrivateReading();
      entry = undefined;
      topicTime = 0;
      dwell.clear();
      sent.clear();
      if (!active || !owns(active)) return;
      const attempt = active;
      if (attempt.dispatch.mayHaveSent) settle(attempt, { confirmed: false });
      else {
        active = undefined;
        publish(prior());
      }
      sent.clear();
      attempt.controller.abort();
    }
  };
}
