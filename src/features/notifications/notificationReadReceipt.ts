import type { PrivateTopicTimings } from '@/domain/notifications/models';

type Attempt = Readonly<{ controller: AbortController }>;
type ViewportReading = { topicTime: number; timings: Record<number, number> };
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
  const attemptedIds = new Set<string>();
  const confirmedIds = new Set<string>();
  let viewport: { floors: readonly number[]; at: number } | undefined;
  let topicTime = 0;
  let timings: Record<number, number> = {};
  let confirmedPrivateFloor = 0;
  let reportedReading: ViewportReading | undefined;
  const clearViewport = () => {
    viewport = undefined;
    topicTime = 0;
    timings = {};
    reportedReading = undefined;
  };
  const owns = (attempt: Attempt) =>
    state.phase === 'pending' && state.attempt === attempt && !attempt.controller.signal.aborted;
  const unconfirmed = (ids: readonly string[] | undefined) => Boolean(ids?.some((id) => !confirmedIds.has(id)));
  return {
    owns,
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
      if (viewport && viewport.floors.length && at >= viewport.at) {
        const elapsed = Math.floor(at) - Math.floor(viewport.at);
        topicTime += elapsed;
        for (const floor of viewport.floors) timings[floor] = (timings[floor] || 0) + elapsed;
      }
      viewport = { floors, at };
    },
    privateTopicTimings(lastRead: number | undefined): PrivateTopicTimings | undefined {
      const readThrough = Math.max(lastRead ?? 0, confirmedPrivateFloor);
      const duration = topicTime - (reportedReading?.topicTime ?? 0);
      const visited = Object.entries(timings).flatMap(([floor, dwell]) => {
        const elapsed = dwell - (reportedReading?.timings[Number(floor)] ?? 0);
        return Number(floor) > readThrough && dwell >= 1000 && elapsed > 0 ? [[floor, elapsed]] : [];
      });
      return visited.length ? { topicTime: duration, timings: Object.fromEntries(visited) } : undefined;
    },
    hasNewMessages(ids: readonly string[] | undefined) {
      return Boolean(ids?.some((id) => !attemptedIds.has(id) && !confirmedIds.has(id)));
    },
    begin(privateTimings?: PrivateTopicTimings) {
      if (state.phase === 'pending') return null;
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
      const selected = (ids || []).filter((id) => !confirmedIds.has(id) && (explicitRetry || !attemptedIds.has(id)));
      state = { ...state, messageIds: selected };
      return selected;
    },
    noMessages(attempt: Attempt, ids: readonly string[] | undefined) {
      if (owns(attempt)) state = { phase: unconfirmed(ids) ? 'retryable' : 'confirmed' };
      return state.phase;
    },
    willSend(attempt: Attempt) {
      if (state.phase === 'pending' && owns(attempt)) state.messageIds.forEach((id) => attemptedIds.add(id));
    },
    completed(attempt: Attempt, confirmed: boolean, remainingIds: readonly string[] | undefined, serverUnread = false) {
      if (state.phase !== 'pending' || !owns(attempt)) return false;
      if (confirmed) state.messageIds.forEach((id) => confirmedIds.add(id));
      const remaining = serverUnread || unconfirmed(remainingIds);
      if (confirmed && state.privateReading) {
        confirmedPrivateFloor = Math.max(confirmedPrivateFloor, state.privateReading.through);
        reportedReading = state.privateReading;
        visit = 'unattempted';
      }
      state = { phase: confirmed && !remaining ? 'confirmed' : 'retryable' };
      return remaining;
    },
    failed(attempt: Attempt) {
      if (owns(attempt)) state = { phase: 'retryable' };
    },
    cancel() {
      if (state.phase === 'pending') {
        state.attempt.controller.abort();
        state.messageIds.forEach((id) => {
          if (!confirmedIds.has(id)) attemptedIds.delete(id);
        });
        state = { phase: 'retryable' };
      }
      visit = 'unattempted';
      clearViewport();
    }
  };
}
