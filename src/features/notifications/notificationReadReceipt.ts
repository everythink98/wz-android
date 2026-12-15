import type { PrivateTopicTimings } from '@/domain/notifications/models';

type Attempt = Readonly<{ controller: AbortController }>;
type ViewportReading = { topicTime: number; timings: Record<number, number> };
const privateReadDwellMs = 1000;
type Mark =
  | { phase: 'idle' | 'confirmed' | 'retryable' }
  | {
      phase: 'pending';
      attempt: Attempt;
      messageIds: string[];
      privateReading?: ViewportReading & { through: number };
    };

export function createNotificationReadReceipt() {
  let state: Mark = { phase: 'idle' };
  let visit: 'unattempted' | 'attempted' = 'unattempted';
  const messageMarks = new Map<string, 'attempted' | 'confirmed'>();
  let viewport: { floors: readonly number[]; at: number } | undefined;
  let topicTime = 0;
  let timings: Record<number, number> = {};
  const qualifiedFloors = new Set<number>();
  let confirmedPrivateFloor = 0;
  let reportedReading: ViewportReading | undefined;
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
    reportedReading = undefined;
  };
  const owns = (attempt: Attempt) =>
    state.phase === 'pending' && state.attempt === attempt && !attempt.controller.signal.aborted;
  const unconfirmed = (ids: readonly string[] | undefined) =>
    Boolean(ids?.some((id) => messageMarks.get(id) !== 'confirmed'));
  const privateTopicTimings = (lastRead: number | undefined): PrivateTopicTimings | undefined => {
    const readThrough = Math.max(lastRead ?? 0, confirmedPrivateFloor);
    const duration = topicTime - (reportedReading?.topicTime ?? 0);
    let visited: Record<number, number> | undefined;
    for (const floor of qualifiedFloors) {
      if (floor <= readThrough) continue;
      const elapsed = timings[floor]! - (reportedReading?.timings[floor] ?? 0);
      if (elapsed > 0) (visited ??= {})[floor] = elapsed;
    }
    return visited ? { topicTime: duration, timings: visited } : undefined;
  };
  const recheckPrivateRead = () => {
    cancelPrivateWake();
    if (!viewport?.floors.length || !privateObservation || visit === 'attempted') return;
    const { lastRead, onReady } = privateObservation;
    advanceViewport(performance.now());
    const reading = privateTopicTimings(lastRead);
    if (reading) {
      onReady(reading);
      return;
    }
    const readThrough = Math.max(lastRead ?? 0, confirmedPrivateFloor);
    let delay = Infinity;
    for (const floor of viewport.floors) {
      if (floor > readThrough) delay = Math.min(delay, privateReadDwellMs - (timings[floor] || 0));
    }
    if (Number.isFinite(delay)) privateWake = setTimeout(recheckPrivateRead, delay);
  };
  return {
    owns,
    stopPrivateReading,
    schedulePrivateRead(lastRead: number | undefined, onReady: (reading: PrivateTopicTimings) => void) {
      privateObservation = { lastRead, onReady };
      recheckPrivateRead();
    },
    privateTopicTimings,
    get phase() {
      return state.phase;
    },
    get attemptedThisVisit() {
      return visit === 'attempted';
    },
    beginVisit() {
      visit = 'unattempted';
      clearViewport();
    },
    observePrivatePosts(floors: readonly number[], at: number) {
      advanceViewport(at);
      viewport = { floors, at };
      if (!floors.length) cancelPrivateWake();
    },
    hasNewMessages(ids: readonly string[] | undefined) {
      return Boolean(ids?.some((id) => !messageMarks.has(id)));
    },
    begin(privateTimings?: PrivateTopicTimings) {
      if (state.phase === 'pending') return null;
      cancelPrivateWake();
      const attempt = { controller: new AbortController() };
      visit = 'attempted';
      const privateReading = privateTimings && {
        through: Math.max(...Object.keys(privateTimings.timings).map(Number)),
        topicTime,
        timings: { ...timings }
      };
      state = { phase: 'pending', attempt, messageIds: [], privateReading };
      return attempt;
    },
    select(attempt: Attempt, ids: readonly string[] | undefined, explicitRetry: boolean) {
      if (state.phase !== 'pending' || !owns(attempt)) return [];
      const selected = (ids || []).filter((id) =>
        explicitRetry ? messageMarks.get(id) !== 'confirmed' : !messageMarks.has(id)
      );
      state = { ...state, messageIds: selected };
      return selected;
    },
    noMessages(attempt: Attempt, ids: readonly string[] | undefined) {
      if (owns(attempt)) state = { phase: unconfirmed(ids) ? 'retryable' : 'confirmed' };
      return state.phase;
    },
    willSend(attempt: Attempt) {
      if (state.phase === 'pending' && owns(attempt))
        state.messageIds.forEach((id) => messageMarks.set(id, 'attempted'));
    },
    completed(attempt: Attempt, confirmed: boolean, remainingIds: readonly string[] | undefined, serverUnread = false) {
      if (state.phase !== 'pending' || !owns(attempt)) return false;
      if (confirmed) state.messageIds.forEach((id) => messageMarks.set(id, 'confirmed'));
      const remaining = serverUnread || unconfirmed(remainingIds);
      const acceptedReading = confirmed && state.privateReading;
      if (acceptedReading) {
        confirmedPrivateFloor = Math.max(confirmedPrivateFloor, acceptedReading.through);
        for (const floor of qualifiedFloors) if (floor <= confirmedPrivateFloor) qualifiedFloors.delete(floor);
        reportedReading = acceptedReading;
        visit = 'unattempted';
      }
      state = { phase: confirmed && !remaining ? 'confirmed' : 'retryable' };
      if (acceptedReading) recheckPrivateRead();
      return remaining;
    },
    failed(attempt: Attempt) {
      if (owns(attempt)) state = { phase: 'retryable' };
    },
    cancel() {
      if (state.phase === 'pending') {
        state.attempt.controller.abort();
        state.messageIds.forEach((id) => {
          if (messageMarks.get(id) === 'attempted') messageMarks.delete(id);
        });
        state = { phase: 'retryable' };
      }
      visit = 'unattempted';
      clearViewport();
    }
  };
}
