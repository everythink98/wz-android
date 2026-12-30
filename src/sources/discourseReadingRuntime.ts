import type { QueryClient } from '@tanstack/react-query';
import {
  discourseReadingBadge,
  EMPTY_DISCOURSE_READING_STATE,
  mergeDiscourseReading,
  selectDiscourseVisited,
  type DiscourseReadingState,
  type DiscourseVisitedState
} from '@/domain/forum/discourseReading';
import type { DiscourseTopicReading, ReadingAnchor } from '@/domain/forum/models';
import type { LinuxDoReadingRecovery, ReadResumeOutcome } from '@/domain/session/sessionContracts';

export interface ReadingBatch {
  topicId: string;
  topicTime: number;
  timings: Record<number, number>;
}
export interface ReadingSession {
  visible: (floors: readonly number[], anchor?: ReadingAnchor) => void;
  active: (active: boolean) => void;
  interact: () => void;
  end: () => void;
}
type Evidence = { scope: string | null; sequence: number; localVersion: number };
type Entry = DiscourseReadingState[string];
type SendContext = { batchId: number; attempt: number; batchAgeMs: number; recovery: boolean; beforePost: () => void };
type Options = {
  queryClient: QueryClient;
  scope: () => string | null;
  getReadingOrigin?: () => object | null | undefined;
  send: (batch: ReadingBatch, identity: string, signal: AbortSignal, context: SendContext) => Promise<void>;
  now?: () => number;
  onVerificationRequired: (recovery: LinuxDoReadingRecovery) => void;
};

const badges = new WeakMap<DiscourseReadingState, DiscourseVisitedState>();
export const discourseReadingQueryKey = (scope: string | null) => ['linuxdo-reading', scope] as const;
export function discourseVisitedQueryOptions(scope: string | null) {
  let previous: DiscourseVisitedState | undefined;
  return {
    queryKey: discourseReadingQueryKey(scope),
    enabled: false,
    gcTime: Infinity,
    structuralSharing: false,
    select(state: DiscourseReadingState): DiscourseVisitedState {
      previous = badges.get(state) ?? selectDiscourseVisited(state, previous);
      badges.set(state, previous);
      return previous;
    },
    queryFn: async () => EMPTY_DISCOURSE_READING_STATE
  };
}

// Only changed topics can invalidate the feed indicators. Other observers share the same immutable projection.
function publish(client: QueryClient, identity: string, source: DiscourseReadingState, changes: Record<string, Entry>) {
  const next = { ...source, ...changes };
  const previous = badges.get(source);
  if (previous) {
    let updates: Record<string, DiscourseVisitedState[string]> | undefined;
    for (const [id, row] of Object.entries(changes)) {
      const badge = discourseReadingBadge(row);
      if (previous[id]?.visited !== badge.visited || previous[id]?.hasNewReplies !== badge.hasNewReplies)
        (updates ??= {})[id] = badge;
    }
    badges.set(next, updates ? { ...previous, ...updates } : previous);
  }
  client.setQueryData(discourseReadingQueryKey(identity), next);
}

const DWELL = 1000,
  CADENCE = 5000,
  MAX_BATCH = 60000,
  MAX_AGE = 100000,
  IDLE = 180000,
  FLOOR_LIMIT = 360000;
type Visit = { topicId: string; origin?: object | null };
type Job = {
  visit: Visit;
  identity: string;
  body: ReadingBatch;
  born: number;
  id: number;
  attempt: number;
  due: number;
};
type Verification = { kind: 'paused'; visit: Visit } | { kind: 'challenge'; job: Job; retry?: AbortController };
type Timer = ReturnType<typeof setTimeout>;
type View = {
  visit: Visit;
  visibleSince: Map<number, number>;
  anchor?: ReadingAnchor;
  accrued: Map<number, number>;
  idle: number;
  start?: number;
  creditedThrough: number;
  next: number;
  pending?: Job;
};
function floorTime(now: number) {
  return Math.floor(now);
}
function emptyEntry(topicId: string): Entry {
  return { server: { topicId }, visited: false, readPosts: {}, highestKnown: 0, requestSequence: 0, localVersion: 0 };
}
export function createDiscourseReadingRuntime({
  queryClient,
  scope,
  getReadingOrigin,
  send,
  now = () => performance.now(),
  onVerificationRequired
}: Options) {
  let sequence = 0,
    version = 0,
    id = 0;
  let identity = scope();
  const state = () =>
    queryClient.getQueryData<DiscourseReadingState>(discourseReadingQueryKey(scope())) ?? EMPTY_DISCOURSE_READING_STATE;
  const startRequest = (): Evidence => ({ scope: scope(), sequence: ++sequence, localVersion: version });
  let disposed = false,
    visible = true,
    appActive = true;
  const views = new Set<View>();
  let current: View | undefined;
  let tick: Timer | undefined;
  let gate: Verification | undefined;
  let running: { job: Job; controller: AbortController; phase: 'preparing' | 'authorized' | 'suspended' } | undefined;
  let queue: Job[] = [];
  let cooldown = 0;
  let wake: Timer | undefined;
  const expired = (job: Job) => now() - job.born > MAX_AGE;
  const eligible = (job: Job) => !disposed && job.identity === identity && job.identity === scope() && !expired(job);
  const visitLive = (visit: Visit) =>
    [...views].some((v) => v.visit === visit) &&
    (!current || current.visit === visit) &&
    (!visit.origin || visit.origin === getReadingOrigin?.());
  function update(topicId: string, build: (row: Entry) => Entry) {
    if (!identity || identity !== scope() || disposed) return;
    const previous = state(),
      row = previous[topicId] ?? emptyEntry(topicId);
    const result = build(row);
    if (row !== result) publish(queryClient, identity, previous, { [topicId]: { ...result, localVersion: ++version } });
  }
  function observe(snapshots: readonly DiscourseTopicReading[], request: Evidence) {
    if (!request.scope || request.scope !== scope() || disposed) return;
    const previous = state(),
      changes: Record<string, Entry> = {};
    const pending = new Set(
      [running?.job, current?.pending, gate?.kind === 'challenge' ? gate.job : undefined, ...queue].map(
        (item) => item?.body.topicId
      )
    );
    for (const snapshot of snapshots) {
      const key = snapshot.topicId;
      const before = changes[key] ?? previous[key];
      const row = mergeDiscourseReading(before, snapshot, request, pending.has(key));
      if (before !== row) changes[key] = row;
    }
    if (Object.keys(changes).length) publish(queryClient, request.scope, previous, changes);
  }

  function clearGate() {
    if (gate?.kind === 'challenge') gate.retry?.abort();
    gate = undefined;
    if (current) current.next = 0;
    resetClock();
    deliver();
  }
  function challenge(job: Job) {
    if (!visitLive(job.visit) || !eligible(job)) return;
    const hold = (gate = { kind: 'challenge', job } as Extract<Verification, { kind: 'challenge' }>);
    const isCurrent = () => gate === hold && visitLive(job.visit) && !disposed && identity === scope();
    if (current) current.pending = undefined;
    resetClock();
    onVerificationRequired({
      kind: 'reading',
      batchId: job.id,
      isCurrent,
      isExpired: () => expired(job),
      cancel() {
        if (gate !== hold) return;
        hold.retry?.abort();
        gate = { kind: 'paused', visit: job.visit };
        resetClock();
      },
      async resume() {
        if (hold.retry || !appActive || !isCurrent() || expired(job) || running) return 'stale';
        const controller = (hold.retry = new AbortController());
        try {
          const delay = cooldown - now();
          if (delay > 0)
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, delay);
              controller.signal.addEventListener(
                'abort',
                () => {
                  clearTimeout(timer);
                  resolve();
                },
                { once: true }
              );
            });
          if (controller.signal.aborted || !appActive || !isCurrent() || expired(job)) return 'stale';
          const outcome = await submit(job, controller);
          if (!isCurrent()) return 'stale';
          if (outcome === 'completed' || expired(job)) clearGate();
          else if (outcome === 'failed') {
            gate = { kind: 'paused', visit: job.visit };
            resetClock();
          }
          return outcome;
        } finally {
          hold.retry = undefined;
        }
      }
    });
  }
  async function submit(job: Job, retry?: AbortController): Promise<ReadResumeOutcome> {
    const controller = retry ?? new AbortController();
    const { signal } = controller;
    running = { job, controller, phase: 'preparing' };
    try {
      await send(job.body, job.identity, signal, {
        batchId: job.id,
        attempt: ++job.attempt,
        batchAgeMs: now() - job.born,
        recovery: !!retry,
        beforePost() {
          // A second check at transport dispatch can prove the earlier authorization was still queued.
          if (retry && (!appActive || running?.phase === 'suspended')) controller.abort();
          if (
            signal.aborted ||
            !eligible(job) ||
            running?.controller !== controller ||
            (retry && !visitLive(job.visit))
          )
            throw new Error('阅读记录已过期');
          running.phase = 'authorized';
        }
      });
      if (signal.aborted || job.identity !== scope()) return 'stale';
      update(job.body.topicId, (row) => {
        const lastReadPostNumber = Math.max(
          row.server.lastReadPostNumber ?? 0,
          ...Object.keys(job.body.timings).map(Number)
        );
        return { ...row, visited: true, server: { ...row.server, lastReadPostNumber } };
      });
      return 'completed';
    } catch (error) {
      if (signal.aborted || !eligible(job)) return 'stale';
      const { reason, retryAfterMs, safeToRetry } = (error ?? {}) as {
        reason?: string;
        retryAfterMs?: number;
        safeToRetry?: boolean;
      };
      if (retryAfterMs && retryAfterMs > 0) cooldown = Math.max(cooldown, now() + retryAfterMs);
      if (reason === 'cloudflare') {
        if (!retry) challenge(job);
        return 'verification-required';
      }
      if (!retry && safeToRetry && job.attempt < 2) {
        job.due = cooldown > now() ? cooldown : now() + CADENCE;
        queue.unshift(job);
      }
      return 'failed';
    } finally {
      if (running?.controller === controller) running = undefined;
      deliver();
    }
  }
  function deliver() {
    clearTimeout(wake);
    if (disposed || running || gate) return;
    const time = now();
    queue = queue.filter((job) => eligible(job));
    const ready = queue.findIndex((job) => job.due <= time);
    if (ready >= 0 && cooldown <= time) {
      const [job] = queue.splice(ready, 1);
      void submit(job);
    } else if (visible && queue.length) {
      const due = Math.max(cooldown, Math.min(...queue.map((job) => job.due)));
      wake = setTimeout(deliver, Math.max(1, due - time));
    }
  }
  function enqueue(view: View) {
    const job = view.pending;
    view.pending = undefined;
    if (!job) return;
    const previous = queue.at(-1);
    if (
      previous &&
      previous.visit === job.visit &&
      !previous.attempt &&
      previous.body.topicTime + job.body.topicTime <= MAX_BATCH
    ) {
      previous.body.topicTime += job.body.topicTime;
      const timings = previous.body.timings;
      for (const [floor, time] of Object.entries(job.body.timings)) timings[+floor] = (timings[+floor] ?? 0) + time;
    } else queue.push(job);
    deliver();
  }

  function sample() {
    const view = current;
    if (!identity || !view || view.start === undefined) return;
    const start = view.start;
    const elapsed = Math.min(view.idle, floorTime(now()) - start);
    if (elapsed <= 0) return;
    const stop = start + elapsed;
    view.idle -= elapsed;
    view.start = stop;
    if (!view.idle) {
      clearTimeout(tick);
      tick = undefined;
    }
    if (!view.visibleSince.size || gate?.kind === 'challenge') return;
    const { visit, anchor } = view;
    const floors: number[] = [];
    const tokens: Record<number, number> = {};
    let credit = 0;
    for (const [floor, since] of view.visibleSince) {
      if (stop - since < DWELL) continue;
      floors.push(floor);
      if (gate) continue;
      // First qualifying sample includes the uninterrupted dwell. Overlapping floors share topic time.
      const interval = start - since < DWELL ? stop - since : elapsed;
      const used = view.accrued.get(floor) ?? 0;
      const delta = Math.min(interval, FLOOR_LIMIT - used);
      if (delta <= 0) continue;
      view.accrued.set(floor, used + delta);
      tokens[floor] = delta;
      credit = Math.max(credit, Math.min(delta, stop - view.creditedThrough));
    }
    if (!floors.length) return;
    if (credit) {
      view.creditedThrough = stop;
      if (view.pending && view.pending.body.topicTime + credit > MAX_BATCH) enqueue(view);
      const { body } = (view.pending ??= {
        visit,
        identity,
        born: stop - elapsed,
        id: ++id,
        attempt: 0,
        due: 0,
        body: { topicId: visit.topicId, topicTime: 0, timings: {} }
      });
      body.topicTime += Math.min(credit, MAX_BATCH);
      for (const [floor, delta] of Object.entries(tokens))
        body.timings[+floor] = (body.timings[+floor] ?? 0) + Math.min(delta, MAX_BATCH);
    }
    update(visit.topicId, (row) => {
      let readPosts = row.readPosts;
      for (const floor of Object.keys(tokens).map(Number)) {
        if (readPosts[floor]) continue;
        if (readPosts === row.readPosts) readPosts = { ...readPosts };
        readPosts[floor] = true;
      }
      const highestKnown = gate ? row.highestKnown : Math.max(row.highestKnown, ...floors);
      const same =
        row.anchor?.floor === anchor?.floor &&
        row.anchor?.rowKey === anchor?.rowKey &&
        row.anchor?.revision === anchor?.revision &&
        row.anchor?.offset === anchor?.offset;
      return same && row.readPosts === readPosts && row.highestKnown === highestKnown
        ? row
        : { ...row, readPosts, anchor, highestKnown };
    });
    if (view.pending && ((stop >= view.next && running?.job.visit !== view.visit) || !view.idle)) {
      view.next = stop + CADENCE;
      enqueue(view);
    }
  }
  function schedule(view: View) {
    clearTimeout(tick);
    if (view.start === undefined || !view.idle) return;
    let delay = Math.min(DWELL, view.idle);
    for (const since of view.visibleSince.values()) {
      const remaining = since + DWELL - view.start;
      if (remaining > 0) delay = Math.min(delay, remaining);
    }
    tick = setTimeout(() => {
      if (current !== view) return;
      sample();
      if (current === view) schedule(view);
    }, delay);
  }
  function resetClock() {
    clearTimeout(tick);
    if (!current) return;
    current.start = undefined;
    if (!visible || !appActive || !identity || !current.idle || gate?.kind === 'challenge') return;
    current.start = floorTime(now());
    for (const floor of current.visibleSince.keys()) current.visibleSince.set(floor, current.start);
    schedule(current);
  }
  function activate(view: View | undefined) {
    if (current === view) return;
    if (current) {
      sample();
      enqueue(current);
    }
    current = view;
    if (view) {
      view.next = 0;
      if (
        gate &&
        (gate.kind === 'challenge'
          ? gate.job.visit !== view.visit
          : gate.visit !== view.visit && getReadingOrigin?.() !== null)
      )
        clearGate();
    }
    resetClock();
  }
  function begin(topicId: string): ReadingSession {
    const origin = getReadingOrigin?.();
    const visit = [...views].find((v) => v.visit.topicId === topicId && v.visit.origin === origin)?.visit ?? {
      topicId,
      origin
    };
    const view: View = { visit, idle: IDLE, accrued: new Map(), visibleSince: new Map(), creditedThrough: 0, next: 0 };
    if (!disposed) views.add(view);
    return {
      visible(values, anchor) {
        if (!views.has(view)) return;
        const floors = [...new Set(values.filter((f) => Number.isSafeInteger(f) && f > 0))];
        if (current === view) sample();
        view.anchor = anchor ?? (floors.length ? { floor: floors[0] } : undefined);
        if (floors.length === view.visibleSince.size && floors.every((f) => view.visibleSince.has(f))) return;
        const since = floorTime(now());
        view.visibleSince = new Map(floors.map((f) => [f, view.visibleSince.get(f) ?? since]));
        if (current === view) schedule(view);
      },
      active(active) {
        const access = scope();
        if (!views.has(view) || disposed || access !== identity) return;
        if (active) activate(view);
        else if (current === view) activate(undefined);
      },
      interact() {
        if (!views.has(view)) return;
        if (current === view) sample();
        view.idle = IDLE;
        if (current === view && (view.start === undefined || !tick)) resetClock();
      },
      end() {
        if (!views.delete(view)) return;
        if (current === view) activate(undefined);
        if (gate?.kind === 'challenge' && !visitLive(gate.job.visit)) clearGate();
      }
    };
  }
  function reset() {
    clearTimeout(tick);
    clearTimeout(wake);
    views.clear();
    current = undefined;
    queue = [];
    cooldown = 0;
    if (gate?.kind === 'challenge') gate.retry?.abort();
    gate = undefined;
    running?.controller.abort();
    running = undefined;
  }
  return {
    state,
    startRequest,
    observe,
    scope,
    begin,
    foreground(active: boolean) {
      if (visible === active) return;
      sample();
      visible = active;
      if (current && !active) enqueue(current);
      resetClock();
      deliver();
    },
    setAppActive(active: boolean) {
      if (appActive === active) return;
      sample();
      appActive = active;
      if (!active && gate?.kind === 'challenge') {
        if (running && running.phase !== 'preparing') running.phase = 'suspended';
        else gate.retry?.abort();
      }
      resetClock();
    },
    capturePausedVerification() {
      const pause = gate;
      if (pause?.kind === 'paused')
        return () => {
          if (gate === pause) clearGate();
        };
    },
    sessionChanged() {
      const next = scope();
      if (next !== identity) {
        if (identity) {
          reset();
          queryClient.removeQueries({ queryKey: discourseReadingQueryKey(identity), exact: true });
        }
        identity = next;
        resetClock();
      }
      if (gate?.kind === 'challenge' && !visitLive(gate.job.visit)) clearGate();
      if (gate?.kind === 'paused' && getReadingOrigin?.() && gate.visit.origin !== getReadingOrigin?.()) clearGate();
      deliver();
    },
    dispose() {
      disposed = true;
      reset();
    }
  };
}
export type DiscourseReadingRuntime = ReturnType<typeof createDiscourseReadingRuntime>;
