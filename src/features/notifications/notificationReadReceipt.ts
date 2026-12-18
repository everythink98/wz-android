import type { QueryClient } from '@tanstack/react-query';
import type {
  ForumNotification,
  NotificationDetail,
  NotificationMarkResult,
  PrivateTopicTimings
} from '@/domain/notifications/models';
import type { RequestDispatchState } from '@/platform/network/request';
import type { forumWriteReceiptKeys } from '@/platform/query/serverState';

type Attempt = {
  token: symbol;
  controller: AbortController;
  dispatch: RequestDispatchState;
  messageIds: string[];
  privateReading?: ViewportReading & { through: number };
};
type ViewportReading = { topicTime: number; timings: Record<number, number> };
const privateReadDwellMs = 1000;
type SettledMark = {
  phase: 'idle' | 'confirmed' | 'retryable';
  messages: ReadonlyMap<string, 'attempted' | 'confirmed'>;
  confirmedPrivateFloor: number;
  unconfirmedPrivateFloor?: number;
};
export type NotificationReadState = SettledMark | { phase: 'pending'; previous: SettledMark; token: symbol };
const idle: SettledMark = { phase: 'idle', messages: new Map(), confirmedPrivateFloor: 0 };

// Discourse confirms a private topic through a floor. A later read can settle an earlier lost receipt.
function privateReadProgress(previous: SettledMark, confirmed: number, attempted = 0): SettledMark {
  const confirmedPrivateFloor = Math.max(previous.confirmedPrivateFloor, confirmed);
  const through = Math.max(previous.unconfirmedPrivateFloor ?? 0, attempted);
  if (through > confirmedPrivateFloor)
    return { ...previous, phase: 'retryable', confirmedPrivateFloor, unconfirmedPrivateFloor: through };
  return { phase: 'confirmed', messages: previous.messages, confirmedPrivateFloor };
}

export function privateTopicReadTarget(conversationId: string) {
  return JSON.stringify(['private-topic', conversationId]);
}

export function notificationReadTarget({ source, target, id, remoteReadId }: ForumNotification) {
  if (source === 'nodeseek' && target.type === 'private-conversation')
    return JSON.stringify([target.type, target.conversationId]);
  if (target.type === 'chat-channel' && !remoteReadId) return JSON.stringify([target.type, target.channelId]);
  if (source === 'linuxdo') {
    // Discourse can present one notification in several menus under different display IDs.
    if (remoteReadId) return JSON.stringify(['item', remoteReadId]);
    if (target.type === 'private-conversation' && id === `private-topic:${target.conversationId}`)
      return privateTopicReadTarget(target.conversationId);
  }
  // NodeSeek can reuse the same server row for a different delivery.
  return JSON.stringify(['item', id]);
}

export function notificationReadMessageIds(item: ForumNotification, detail: NotificationDetail) {
  if (item.source === 'nodeseek' && item.target.type === 'private-conversation') return detail.unreadMessageIds ?? [];
  if (item.target.type === 'chat-channel' && !item.remoteReadId) {
    const latest = detail.messages?.at(-1);
    return latest ? [latest.id] : [];
  }
}

type ReadKey = ReturnType<typeof forumWriteReceiptKeys.notificationRead>;

export function observePrivateProgress(client: QueryClient, key: ReadKey, lastRead: number | undefined) {
  if (lastRead === undefined) return;
  const state = client.getQueryData<NotificationReadState>(key) ?? idle;
  const previous = state.phase === 'pending' ? state.previous : state;
  if (lastRead <= previous.confirmedPrivateFloor) return;
  const progress = privateReadProgress(previous, lastRead);
  const next: NotificationReadState = state.phase === 'pending' ? { ...state, previous: progress } : progress;
  client.setQueryData<NotificationReadState>(key, next);
}

export function createNotificationReadReceipt(client: QueryClient, key: ReadKey) {
  // The session owns receipts. Only the initiating view owns the request and its reading time.
  const read = () => client.getQueryData<NotificationReadState>(key) ?? idle;
  const publish = (state: NotificationReadState) => client.setQueryData<NotificationReadState>(key, state);
  const confirmedFloor = () => {
    const state = read();
    return (state.phase === 'pending' ? state.previous : state).confirmedPrivateFloor;
  };
  let active: Attempt | undefined;
  let viewport: { floors: readonly number[]; at: number } | undefined;
  let topicTime = 0;
  let timings: Record<number, number> = {};
  const qualifiedFloors = new Set<number>();
  let dispatchedReading: ViewportReading | undefined;
  let privateWake: ReturnType<typeof setTimeout> | undefined;
  let privateObservation: { lastRead: number | undefined; onReady: (reading: PrivateTopicTimings) => void } | undefined;
  const cancelPrivateWake = () => {
    if (privateWake !== undefined) clearTimeout(privateWake);
    privateWake = undefined;
  };
  const advanceViewport = (at: number) => {
    if (!viewport || at < viewport.at) return;
    const elapsed = Math.floor(at) - Math.floor(viewport.at);
    if (viewport.floors.length) topicTime += elapsed;
    const confirmedPrivateFloor = confirmedFloor();
    for (const floor of viewport.floors) {
      if (floor <= confirmedPrivateFloor) continue;
      const dwell = (timings[floor] || 0) + elapsed;
      timings[floor] = dwell;
      if (dwell >= privateReadDwellMs) qualifiedFloors.add(floor);
    }
    viewport.at = at;
  };
  const stopPrivateReading = () => {
    cancelPrivateWake();
    privateObservation = undefined;
    if (viewport) advanceViewport(performance.now());
    viewport = undefined;
  };
  const clearViewport = () => {
    stopPrivateReading();
    topicTime = 0;
    timings = {};
    qualifiedFloors.clear();
    dispatchedReading = undefined;
  };
  const owned = (attempt: Attempt) => {
    const state = read();
    if (
      active === attempt &&
      !attempt.controller.signal.aborted &&
      state.phase === 'pending' &&
      state.token === attempt.token
    )
      return state.previous;
  };
  const finishAttempt = (attempt: Attempt) => {
    const previous = owned(attempt);
    if (active === attempt) active = undefined;
    // A lost POST can already have counted this interval. A read-only preflight consumes no time.
    if (previous && attempt.dispatch.mayHaveSent && attempt.privateReading) dispatchedReading = attempt.privateReading;
    return previous;
  };
  const requireRetry = (previous: SettledMark, attempt: Attempt) => {
    if (attempt.privateReading) {
      publish(privateReadProgress(previous, 0, attempt.privateReading.through));
      return;
    }
    const messages = new Map(previous.messages);
    for (const id of attempt.messageIds) messages.set(id, 'attempted');
    publish({ ...previous, phase: 'retryable', messages });
  };
  const privateTopicTimings = (lastRead: number | undefined, at?: number): PrivateTopicTimings | undefined => {
    if (at !== undefined) advanceViewport(at);
    const readThrough = Math.max(lastRead ?? 0, confirmedFloor());
    const duration = topicTime - (dispatchedReading?.topicTime ?? 0);
    let visited: Record<number, number> | undefined;
    for (const floor of qualifiedFloors) {
      if (floor <= readThrough) continue;
      const elapsed = timings[floor]! - (dispatchedReading?.timings[floor] ?? 0);
      if (elapsed > 0) (visited ??= {})[floor] = elapsed;
    }
    return visited ? { topicTime: duration, timings: visited } : undefined;
  };
  const recheckPrivateRead = () => {
    cancelPrivateWake();
    const state = read();
    if (!viewport?.floors.length || !privateObservation || state.phase === 'pending') return;
    const { lastRead, onReady } = privateObservation;
    const readThrough = Math.max(lastRead ?? 0, state.confirmedPrivateFloor, state.unconfirmedPrivateFloor ?? 0);
    advanceViewport(performance.now());
    const reading = privateTopicTimings(readThrough);
    if (reading) {
      onReady(reading);
      return;
    }
    let delay = Infinity;
    for (const floor of viewport.floors) {
      if (floor > readThrough) delay = Math.min(delay, privateReadDwellMs - (timings[floor] || 0));
    }
    if (Number.isFinite(delay)) privateWake = setTimeout(recheckPrivateRead, delay);
  };
  return {
    owns: (attempt: Attempt) => Boolean(owned(attempt)),
    stopPrivateReading,
    schedulePrivateRead(lastRead: number | undefined, onReady: (reading: PrivateTopicTimings) => void) {
      observePrivateProgress(client, key, lastRead);
      privateObservation = { lastRead, onReady };
      recheckPrivateRead();
    },
    privateTopicTimings,
    preparePrivateRead(attempt: Attempt, reading: PrivateTopicTimings, lastRead: number | undefined) {
      if (!owned(attempt)) return;
      observePrivateProgress(client, key, lastRead);
      const through = confirmedFloor();
      const entries = Object.entries(reading.timings).filter(([floor]) => Number(floor) > through);
      if (!entries.length) return;
      return {
        topicTime: reading.topicTime,
        timings: Object.fromEntries(entries),
        // The preflight is authoritative even if the subsequent POST or readback fails.
        reconcileProgress(floor: number) {
          if (!owned(attempt)) return floor;
          observePrivateProgress(client, key, floor);
          return confirmedFloor();
        }
      };
    },
    get phase() {
      return read().phase;
    },
    observePrivatePosts(floors: readonly number[], at: number) {
      advanceViewport(at);
      viewport = { floors, at };
      if (!floors.length) cancelPrivateWake();
    },
    canMarkAutomatically(ids?: readonly string[]) {
      const state = read();
      return (
        state.phase === 'idle' || (state.phase !== 'pending' && Boolean(ids?.some((id) => !state.messages.has(id))))
      );
    },
    begin(privateTimings?: PrivateTopicTimings) {
      const state = read();
      if (state.phase === 'pending') return null;
      cancelPrivateWake();
      const privateReading = privateTimings && {
        through: Math.max(...Object.keys(privateTimings.timings).map(Number)),
        topicTime,
        timings: { ...timings }
      };
      const attempt: Attempt = {
        token: Symbol(),
        controller: new AbortController(),
        dispatch: { mayHaveSent: false },
        messageIds: [],
        privateReading
      };
      active = attempt;
      publish({ phase: 'pending', previous: state, token: attempt.token });
      return attempt;
    },
    select(attempt: Attempt, ids: readonly string[] | undefined, explicitRetry: boolean) {
      const previous = owned(attempt);
      if (!previous) return [];
      const selected = (ids || []).filter((id) =>
        explicitRetry ? previous.messages.get(id) !== 'confirmed' : !previous.messages.has(id)
      );
      attempt.messageIds = selected;
      return selected;
    },
    noMessages(attempt: Attempt, ids: readonly string[] | undefined) {
      const previous = finishAttempt(attempt);
      if (previous) {
        const remaining = ids?.some((id) => previous.messages.get(id) !== 'confirmed');
        publish({ ...previous, phase: remaining ? 'retryable' : 'confirmed' });
      }
      return read().phase;
    },
    completed(attempt: Attempt, result: NotificationMarkResult, remainingIds?: readonly string[]) {
      const previous = finishAttempt(attempt);
      if (!previous) return false;
      if (attempt.privateReading) {
        const { through } = attempt.privateReading;
        const confirmed = result.privateLastReadPostNumber ?? (result.confirmed ? through : 0);
        const progress = privateReadProgress(previous, confirmed, through);
        for (const floor of qualifiedFloors) if (floor <= progress.confirmedPrivateFloor) qualifiedFloors.delete(floor);
        publish(progress);
        recheckPrivateRead();
        return result.remainingUnread || progress.phase === 'retryable';
      }
      if (!result.confirmed) {
        requireRetry(previous, attempt);
        return true;
      }
      const messages = new Map(previous.messages);
      attempt.messageIds.forEach((id) => messages.set(id, 'confirmed'));
      const remaining = result.remainingUnread || Boolean(remainingIds?.some((id) => messages.get(id) !== 'confirmed'));
      publish({ ...previous, phase: remaining ? 'retryable' : 'confirmed', messages });
      return remaining;
    },
    failed(attempt: Attempt) {
      const previous = finishAttempt(attempt);
      if (previous) requireRetry(previous, attempt);
    },
    cancel() {
      if (active) {
        const attempt = active;
        const previous = finishAttempt(attempt);
        // Losing focus cancels a viewport, but cannot retract a write already handed to the transport.
        if (previous && attempt.dispatch.mayHaveSent) requireRetry(previous, attempt);
        else if (previous) publish(previous);
        attempt.controller.abort();
      }
      clearViewport();
    }
  };
}
