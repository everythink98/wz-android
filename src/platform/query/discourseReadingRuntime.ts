import type { QueryClient } from '@tanstack/react-query';
import {
  EMPTY_DISCOURSE_READING_STATE,
  mergeDiscourseReading,
  type DiscourseReadingState
} from '@/domain/forum/discourseReading';
import type { DiscourseTopicReading, ReadingAnchor } from '@/domain/forum/models';
import type { LinuxDoReadingRecovery } from '@/domain/session/sessionContracts';
import { beginDiagnosticTrace, finishDiagnosticTrace } from '@/platform/diagnostics/diagnostics';
import type { DiagnosticFields } from '@/platform/diagnostics/diagnosticPolicy';

export const discourseReadingQueryKey = (scope: string | null) => ['linuxdo-reading', scope] as const;

const MAX_BATCH_AGE_MS = 100_000;
const MAX_BATCH_TIME_MS = 60_000;
const MAX_FLOOR_TIME_MS = 360_000;
const IDLE_TIMEOUT_MS = 180_000;
const RETRY_DELAYS_MS = [5_000, 10_000, 20_000, 40_000];
let readingBatchSequence = 0;

export interface ReadingBatch {
  topicId: string;
  topicTime: number;
  timings: Record<number, number>;
}
interface ReadingRequest {
  scope: string | null;
  sequence: number;
  localVersion: number;
}
type PendingBatch = ReadingBatch & {
  id: number;
  scope: string;
  born: number;
  attempts: number;
  sends: number;
  due: number;
};
type ReadingSendContext = {
  batchId: number;
  attempt: number;
  batchAgeMs: number;
  recovery: boolean;
  beforePost: () => void;
};
export interface ReadingSession {
  visible: (floors: readonly number[], anchor?: ReadingAnchor) => void;
  active: (active: boolean) => void;
  interact: () => void;
  end: () => void;
}

type ReadingSealSchedule = { phase: 'first' } | { phase: 'paced'; at: number };
type ReadingFlight = { batch: PendingBatch; controller: AbortController };
type ReadingTransport =
  | { phase: 'idle' }
  | { phase: 'scheduled'; timer: ReturnType<typeof setTimeout> }
  | { phase: 'sending'; flight: ReadingFlight };
type RecoveryExecution = { phase: 'available' } | { phase: 'claimed' } | { phase: 'waiting'; cancel: () => void };
type ReadingRecoveryAttempt = { batch: PendingBatch; handle: LinuxDoReadingRecovery; execution: RecoveryExecution };
type ReadingRecoveryGate =
  { phase: 'open' } | { phase: 'paused' } | { phase: 'verification'; attempt: ReadingRecoveryAttempt };

function sameFloorOrder(onscreen: ReadonlyMap<number, number>, floors: readonly number[]) {
  if (onscreen.size !== floors.length) return false;
  let index = 0;
  for (const floor of onscreen.keys()) if (floors[index++] !== floor) return false;
  return true;
}

/** Query owns observable facts; the bounded queue owns only unacknowledged increments. */
export function createDiscourseReadingRuntime({
  queryClient,
  scope,
  send,
  now: clock = () => performance.now(),
  onError,
  onVerificationRequired
}: {
  queryClient: QueryClient;
  scope: () => string | null;
  send: (batch: ReadingBatch, identity: string, signal: AbortSignal, context: ReadingSendContext) => Promise<void>;
  now?: () => number;
  onError?: (error: unknown) => void;
  onVerificationRequired?: (recovery: LinuxDoReadingRecovery) => void;
}) {
  // Use integer clock boundaries so consecutive intervals retain fractional time without sending fractional timings.
  const now = () => Math.floor(clock());
  let sequence = 0;
  let localVersion = 0;
  let foreground = true;
  let backgroundAllowance = 0;
  let disposed = false;
  let appActive = true;
  let recoveryGate: ReadingRecoveryGate = { phase: 'open' };
  const deferredBatch = Object.assign(new Error('阅读批次已过期或恢复等待前台'), { reason: 'canceled' });
  let currentScope = scope();
  let queue: PendingBatch[] = [];
  let sendNotBefore = 0;
  let transport: ReadingTransport = { phase: 'idle' };
  const activeFlight = () => (transport.phase === 'sending' ? transport.flight : undefined);
  const paused = () => recoveryGate.phase !== 'open';
  const recoveryAttempt = () => (recoveryGate.phase === 'verification' ? recoveryGate.attempt : undefined);
  const cancelRecoveryWait = () => {
    const current = recoveryAttempt();
    if (current?.execution.phase === 'waiting') current.execution.cancel();
  };
  const clearWake = () => {
    if (transport.phase !== 'scheduled') return;
    clearTimeout(transport.timer);
    transport = { phase: 'idle' };
  };
  const finishFlight = (flight: ReadingFlight) => {
    if (transport.phase === 'sending' && transport.flight === flight) transport = { phase: 'idle' };
  };
  const sessions = new Set<{
    topicId: string;
    totals: Map<number, number>;
    pending: () => boolean;
    tick: () => void;
    seal: () => void;
    stop: () => void;
    foreground: (active: boolean) => void;
    discard: () => void;
  }>();
  const state = (): DiscourseReadingState =>
    queryClient.getQueryData(discourseReadingQueryKey(scope())) || EMPTY_DISCOURSE_READING_STATE;
  const publish = (topicId: string, entry: DiscourseReadingState[string]) => {
    queryClient.setQueryData<DiscourseReadingState>(discourseReadingQueryKey(scope()), (previous) => ({
      ...previous,
      [topicId]: entry
    }));
  };
  const startRequest = (): ReadingRequest => ({ scope: scope(), sequence: ++sequence, localVersion });
  const observe = (snapshots: readonly DiscourseTopicReading[], request: ReadingRequest) => {
    if (!snapshots.length || !request.scope || scope() !== request.scope || disposed) return;
    const key = discourseReadingQueryKey(request.scope);
    const current = queryClient.getQueryData<DiscourseReadingState>(key) || EMPTY_DISCOURSE_READING_STATE;
    const pending = new Set<string>();
    const recovery = recoveryAttempt();
    const flight = activeFlight();
    if (recovery) pending.add(recovery.batch.topicId);
    if (flight) pending.add(flight.batch.topicId);
    for (const batch of queue) pending.add(batch.topicId);
    for (const session of sessions) if (session.pending()) pending.add(session.topicId);
    let updated: Record<string, DiscourseReadingState[string]> | undefined;
    for (const snapshot of snapshots) {
      const previous = (updated ?? current)[snapshot.topicId];
      const next = mergeDiscourseReading(previous, snapshot, request, pending.has(snapshot.topicId));
      if (next === previous) continue;
      updated ??= { ...current };
      updated[snapshot.topicId] = next;
    }
    if (updated) queryClient.setQueryData(key, updated);
  };
  const record = (batch: PendingBatch, state: DiagnosticFields['readingRecoveryState']) => {
    const trace = beginDiagnosticTrace('source', 'reading-recovery', {
      source: 'linuxdo',
      batchId: batch.id,
      attempt: batch.sends,
      batchAgeMs: Math.max(0, now() - batch.born),
      readingRecoveryState: state,
      count: Object.keys(batch.timings).length
    });
    finishDiagnosticTrace(
      trace,
      state === 'blocked' || state === 'paused'
        ? 'blocked'
        : state === 'failed'
          ? 'failure'
          : state === 'canceled'
            ? 'canceled'
            : state === 'stale' || state === 'expired'
              ? 'stale'
              : 'success'
    );
  };
  const unpause = () => {
    cancelRecoveryWait();
    recoveryGate = { phase: 'open' };
    sessions.forEach((session) => session.foreground(foreground));
  };
  const deliver = async (batch: PendingBatch, controller: AbortController, recovering: boolean) => {
    await send(
      { topicId: batch.topicId, topicTime: batch.topicTime, timings: batch.timings },
      batch.scope,
      controller.signal,
      {
        batchId: batch.id,
        attempt: ++batch.sends,
        batchAgeMs: Math.max(0, now() - batch.born),
        recovery: recovering,
        beforePost: () => {
          if (now() - batch.born > MAX_BATCH_AGE_MS || (recovering && !appActive)) throw deferredBatch;
        }
      }
    );
    if (disposed || scope() !== batch.scope || controller.signal.aborted) return;
    const current = state()[batch.topicId];
    if (!current) return;
    let highest = current.server.lastReadPostNumber || 0;
    for (const floor of Object.keys(batch.timings)) highest = Math.max(highest, Number(floor));
    publish(batch.topicId, {
      ...current,
      visited: true,
      server: { ...current.server, lastReadPostNumber: highest },
      requestSequence: ++sequence
    });
  };
  const honorRetryAfter = (delay: number | undefined) => {
    if (delay !== undefined && Number.isFinite(delay) && delay > 0)
      sendNotBefore = Math.max(sendNotBefore, now() + delay);
  };
  const retry = (batch: PendingBatch, error: unknown) => {
    const failure = error as { safeToRetry?: boolean; retryAfterMs?: number } | null;
    if (failure?.safeToRetry) honorRetryAfter(failure.retryAfterMs);
    const delay = RETRY_DELAYS_MS[batch.attempts];
    if (failure?.safeToRetry && delay !== undefined && now() - batch.born < MAX_BATCH_AGE_MS)
      queue.push({ ...batch, attempts: batch.attempts + 1, due: now() + Math.max(delay, failure.retryAfterMs || 0) });
  };
  const requireVerification = (batch: PendingBatch, error: unknown) => {
    const ownRecovery: LinuxDoReadingRecovery = {
      kind: 'reading',
      batchId: batch.id,
      isCurrent: () => !disposed && scope() === batch.scope && recoveryAttempt() === attempt,
      isExpired: () => now() - batch.born > MAX_BATCH_AGE_MS,
      cancel: () => {
        if (!ownRecovery.isCurrent()) return;
        record(batch, 'canceled');
        cancelRecoveryWait();
        activeFlight()?.controller.abort();
        queue = [];
        sessions.forEach((session) => session.discard());
        recoveryGate = { phase: 'paused' };
        // Keep this reading session paused until a new entry or explicit verification.
      },
      resume: async () => {
        if (!ownRecovery.isCurrent() || !appActive || activeFlight() || attempt.execution.phase !== 'available')
          return 'stale';
        attempt.execution = { phase: 'claimed' };
        try {
          const remaining = sendNotBefore - now();
          if (remaining > 0)
            await new Promise<void>((resolve) => {
              const complete = () => {
                clearTimeout(timer);
                if (attempt.execution === waiting) attempt.execution = { phase: 'claimed' };
                resolve();
              };
              const timer = setTimeout(
                complete,
                Math.min(remaining, Math.max(0, MAX_BATCH_AGE_MS + 1 - (now() - batch.born)))
              );
              const waiting: RecoveryExecution = { phase: 'waiting', cancel: complete };
              attempt.execution = waiting;
            });
          if (!ownRecovery.isCurrent() || !appActive) return 'stale';
          if (now() - batch.born > MAX_BATCH_AGE_MS) {
            record(batch, 'expired');
            unpause();
            pump();
            return 'stale';
          }
          const controller = new AbortController();
          const flight = { batch, controller };
          transport = { phase: 'sending', flight };
          record(batch, 'resuming');
          try {
            await deliver(batch, controller, true);
            if (!ownRecovery.isCurrent() || controller.signal.aborted) return 'stale';
            record(batch, 'completed');
            unpause();
            return 'completed';
          } catch (error) {
            if (!ownRecovery.isCurrent() || controller.signal.aborted) return 'stale';
            if (error === deferredBatch) {
              const expired = now() - batch.born > MAX_BATCH_AGE_MS;
              record(batch, expired ? 'expired' : 'paused');
              if (expired) unpause();
              return 'stale';
            }
            if ((error as { reason?: string }).reason === 'cloudflare') {
              honorRetryAfter((error as { retryAfterMs?: number }).retryAfterMs);
              record(batch, 'blocked');
              return 'verification-required';
            }
            record(batch, 'failed');
            ownRecovery.failureMessage = error instanceof Error ? error.message : '阅读同步请求失败';
            unpause();
            return 'failed';
          } finally {
            finishFlight(flight);
            pump();
          }
        } finally {
          attempt.execution = { phase: 'available' };
        }
      }
    };
    const attempt: ReadingRecoveryAttempt = { batch, handle: ownRecovery, execution: { phase: 'available' } };
    recoveryGate = { phase: 'verification', attempt };
    sessions.forEach((session) => session.foreground(false));
    honorRetryAfter((error as { retryAfterMs?: number }).retryAfterMs);
    record(batch, 'paused');
    if (appActive) onVerificationRequired?.(ownRecovery);
  };
  const pump = () => {
    clearWake();
    if (!queue.length) return;
    let earliest = Infinity;
    queue = queue.filter((batch) => {
      const current = now() - batch.born <= MAX_BATCH_AGE_MS && batch.scope === scope();
      if (current) earliest = Math.min(earliest, batch.due);
      else record(batch, scope() !== batch.scope ? 'stale' : 'expired');
      return current;
    });
    if (disposed || paused() || activeFlight() || (!foreground && backgroundAllowance <= 0) || !queue.length) return;
    const nextDue = Math.max(sendNotBefore, earliest);
    if (nextDue > now()) {
      if (foreground) transport = { phase: 'scheduled', timer: setTimeout(pump, Math.max(1, nextDue - now())) };
      return;
    }
    const index = queue.findIndex((batch) => batch.due <= now());
    const [batch] = queue.splice(index, 1);
    if (!foreground) backgroundAllowance--;
    const controller = new AbortController();
    const flight = { batch, controller };
    transport = { phase: 'sending', flight };
    // The transport must not replay an ambiguous POST failure.
    void deliver(batch, controller, false)
      .then(
        () => undefined,
        (error: unknown) => {
          if (disposed || scope() !== batch.scope || controller.signal.aborted) return;
          if (error === deferredBatch) {
            record(batch, 'expired');
            return;
          }
          if ((error as { reason?: string }).reason === 'cloudflare') {
            requireVerification(batch, error);
            return;
          }
          onError?.(error);
          retry(batch, error);
        }
      )
      .finally(() => {
        finishFlight(flight);
        pump();
      });
  };
  const begin = (topicId: string): ReadingSession => {
    if (recoveryGate.phase === 'paused') unpause();
    const identity = scope();
    let phase: 'inactive' | 'active' | 'ended' = 'inactive';
    let timer: ReturnType<typeof setInterval> | undefined;
    let lastTick = now();
    let lastInteraction = now();
    let sealSchedule: ReadingSealSchedule = { phase: 'first' };
    let bufferStart = now();
    let topicTime = 0;
    let timings: Record<number, number> = {};
    let bufferContent: 'known' | 'new' = 'known';
    let anchor: ReadingAnchor | undefined;
    let onscreen = new Map<number, number>();
    const totals = [...sessions].find((session) => session.topicId === topicId)?.totals || new Map<number, number>();
    const valid = () => phase !== 'ended' && Boolean(identity) && scope() === identity && !disposed;
    const seal = () => {
      if (!topicTime || !Object.keys(timings).length) return;
      if (valid())
        queue.push({
          topicId,
          topicTime,
          timings,
          id: ++readingBatchSequence,
          scope: identity!,
          born: bufferStart,
          attempts: 0,
          sends: 0,
          due: now()
        });
      timings = {};
      topicTime = 0;
      bufferContent = 'known';
      const sealedAt = now();
      sealSchedule = sealedAt === Number.NEGATIVE_INFINITY ? { phase: 'first' } : { phase: 'paced', at: sealedAt };
      bufferStart = now();
      pump();
    };
    const tick = () => {
      const time = now();
      const diff = time - lastTick;
      lastTick = time;
      if (
        !valid() ||
        paused() ||
        phase !== 'active' ||
        !foreground ||
        time - lastInteraction >= IDLE_TIMEOUT_MS ||
        diff <= 0 ||
        diff > 2000
      )
        return;
      if (topicTime && (topicTime + diff > MAX_BATCH_TIME_MS || time - bufferStart > MAX_BATCH_TIME_MS)) seal();
      const visible = onscreen;
      const eligible: number[] = [];
      for (const [floor, since] of visible) {
        if (time - since >= 1000 && (totals.get(floor) || 0) < MAX_FLOOR_TIME_MS) eligible.push(floor);
      }
      if (!eligible.length) return;
      if (!topicTime) bufferStart = time - diff;
      const current = state()[topicId] || mergeDiscourseReading(undefined, { topicId }, startRequest(), false);
      let { readPosts, highestKnown } = current;
      let nextAnchor: ReadingAnchor | undefined;
      for (const floor of eligible) {
        const total = totals.get(floor) || 0;
        const increment = Math.min(diff, time - visible.get(floor)!, MAX_FLOOR_TIME_MS - total);
        totals.set(floor, total + increment);
        timings[floor] = (timings[floor] || 0) + increment;
        if (floor === anchor?.floor) nextAnchor = anchor;
        highestKnown = Math.max(highestKnown, floor);
        if (!readPosts[floor]) {
          if (readPosts === current.readPosts) readPosts = { ...readPosts };
          readPosts[floor] = true;
          bufferContent = 'new';
        }
      }
      topicTime += diff;
      nextAnchor ??= { floor: eligible[0] };
      if (
        readPosts !== current.readPosts ||
        current.anchor?.floor !== nextAnchor.floor ||
        current.anchor?.revision !== nextAnchor.revision ||
        current.anchor?.rowKey !== nextAnchor.rowKey ||
        current.anchor?.offset !== nextAnchor.offset
      ) {
        publish(topicId, { ...current, readPosts, anchor: nextAnchor, highestKnown, localVersion: ++localVersion });
      }
      if (
        sealSchedule.phase === 'first' ||
        (bufferContent === 'new' && time - sealSchedule.at >= 5000) ||
        time - bufferStart >= MAX_BATCH_TIME_MS
      )
        seal();
      pump();
    };
    const stop = () => {
      if (timer) clearInterval(timer);
      timer = undefined;
      if (phase !== 'ended') phase = 'inactive';
      lastTick = now();
    };
    const resume = () => {
      if (phase !== 'active') return;
      lastTick = lastInteraction = now();
      const resumed = new Map<number, number>();
      for (const floor of onscreen.keys()) resumed.set(floor, now());
      onscreen = resumed;
      if (foreground && !timer) timer = setInterval(tick, 1000);
    };
    const owner = {
      topicId,
      totals,
      pending: () => topicTime > 0,
      discard() {
        topicTime = 0;
        timings = {};
        bufferContent = 'known';
        bufferStart = now();
      },
      tick,
      seal,
      stop() {
        phase = 'ended';
        stop();
      },
      foreground(active: boolean) {
        if (timer) clearInterval(timer);
        timer = undefined;
        lastTick = now();
        if (active && phase === 'active' && valid()) resume();
      }
    };
    sessions.add(owner);
    return {
      visible(floors, nextAnchor) {
        if (sameFloorOrder(onscreen, floors)) {
          anchor = nextAnchor;
          return;
        }
        const next = new Map<number, number>();
        let entered = false;
        floors.forEach((floor) => {
          if (!onscreen.has(floor)) entered = true;
          if (Number.isSafeInteger(floor) && floor > 0) next.set(floor, 0);
        });
        if (entered || next.size !== onscreen.size) tick();
        const time = now();
        for (const floor of next.keys()) next.set(floor, onscreen.get(floor) ?? time);
        onscreen = next;
        anchor = nextAnchor;
      },
      active(active) {
        const previousPhase = phase;
        if ((previousPhase === 'active') === active || previousPhase === 'ended') return;
        if (!active) {
          tick();
          seal();
          stop();
        } else if (valid()) {
          // A scope callback can end this session while valid() is being checked.
          if (phase !== 'ended') phase = 'active';
          resume();
        }
      },
      interact() {
        if (now() - lastInteraction >= IDLE_TIMEOUT_MS) lastTick = now();
        lastInteraction = now();
      },
      end() {
        if (phase === 'ended') return;
        tick();
        seal();
        stop();
        phase = 'ended';
        sessions.delete(owner);
      }
    };
  };
  const stopReadingSessions = () => {
    cancelRecoveryWait();
    const recovery = recoveryAttempt();
    if (recovery) record(recovery.batch, 'stale');
    recoveryGate = { phase: 'open' };
    sessions.forEach((session) => session.stop());
    sessions.clear();
    activeFlight()?.controller.abort();
    queue = [];
  };
  return {
    state,
    startRequest,
    observe,
    begin,
    scope,
    setAppActive(active: boolean) {
      appActive = active;
      if (!active) cancelRecoveryWait();
      const recovery = recoveryAttempt();
      if (active && recovery) onVerificationRequired?.(recovery.handle);
    },
    verified() {
      if (recoveryGate.phase === 'paused') {
        unpause();
        pump();
      }
    },
    foreground(active: boolean) {
      if (foreground === active) return;
      if (!active) {
        for (const session of sessions) {
          session.tick();
          session.seal();
        }
        backgroundAllowance = paused() ? 0 : 1;
      }
      foreground = active;
      sessions.forEach((session) => session.foreground(active && !paused()));
      pump();
    },
    sessionChanged() {
      if (scope() === currentScope) return;
      stopReadingSessions();
      sendNotBefore = 0;
      clearWake();
      if (currentScope) queryClient.removeQueries({ queryKey: discourseReadingQueryKey(currentScope), exact: true });
      currentScope = scope();
    },
    dispose() {
      disposed = true;
      stopReadingSessions();
      clearWake();
    }
  };
}

export type DiscourseReadingRuntime = ReturnType<typeof createDiscourseReadingRuntime>;
