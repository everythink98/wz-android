import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useState,
  useSyncExternalStore
} from 'react';
import { type Source } from '@/domain/forum/sourceCatalog';
import { useReadNetworkRuntimeGeneration } from '@/platform/network/readNetworkRuntime';
import { recordImageBudgetTimeout } from '@/platform/media/imageLoadDiagnostics';
import { recordMediaBudgetTimeout } from '@/platform/media/mediaPlaybackDiagnostics';
import { TopicAudioSessionProvider } from './TopicAudioSession';
import { MediaPlaybackSession, MediaPlaybackSessionContext } from '@/platform/media/mediaPlaybackSession';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { OriginalImageUpgradeBoundary } from '@/platform/media/originalImageLoading';

const MAX_WARM_BLOCK_MEDIA = 8;
const MAX_IN_FLIGHT_BODY_MEDIA = 4;
const MEDIA_NO_PROGRESS_TIMEOUT_MS = 30_000;
// Allow the list's delayed viewability update to discard rows we just scrolled past.
const STICKER_SCROLL_SETTLE_MS = 300;
// Native frames are already decoded. Only wait for a break in the 16 ms scroll events.
const NATIVE_STICKER_SETTLE_MS = 64;

type TopicBodyMediaKind =
  'audio' | 'base' | 'inline' | 'sticker' | 'stickerAnimation' | 'nativeSticker' | 'poster' | 'video' | 'original';
type TopicBodyMediaPriority = 'visible' | 'prefetch' | 'upgrade' | 'user';
type TopicBodyMediaOutcome = 'displayed' | 'error';
type TopicBodyMediaFailure = 'error' | 'timeout' | null;
type TopicBodyMediaEntryState =
  | { phase: 'waiting' }
  | { phase: 'running'; deadline: number; lastProgressValue: number | null }
  | { phase: 'prepared' }
  | { phase: 'displayed' }
  | { phase: 'failed'; failure: Exclude<TopicBodyMediaFailure, null> };

type TopicBodyMediaDiagnosticSession = Readonly<{
  networkMediaCount: number;
  plannedRowCount: number;
  responseReadyAt?: number;
  source: Source;
  topicRef: string;
}>;

export type TopicBodyMediaAggregate = Readonly<
  Omit<TopicBodyMediaDiagnosticSession, 'responseReadyAt'> & {
    cancelCount: number;
    displayCount: number;
    errorCount: number;
    firstMediaElapsedMs?: number;
    firstRowElapsedMs?: number;
    operation: 'topic-body-media';
    phase: 'finish';
    retryCount: number;
    runningHighWater: number;
    timeoutCount: number;
    timerHighWater: number;
    warmHighWater: number;
  }
>;

type TopicBodyMediaAggregateReporter = (aggregate: TopicBodyMediaAggregate) => void | Promise<void>;

type TopicBodyMediaSnapshot = {
  admitted: boolean;
  playing: boolean;
  attachmentKey: string;
  attemptId: string;
  failure: TopicBodyMediaFailure;
};

type TopicBodyMediaEntry = {
  automaticRetry: boolean;
  attempt: number;
  attachmentRevision: number;
  key: string;
  kind: TopicBodyMediaKind;
  listener: (snapshot: TopicBodyMediaSnapshot) => void;
  priorityOrder: number;
  published: {
    admitted: boolean;
    playing: boolean;
    attachmentRevision: number;
    attempt: number;
    failure: TopicBodyMediaFailure;
  };
  requestIdentity: string;
  rowKey: string;
  sequence: number;
  state: TopicBodyMediaEntryState;
};

const PRIORITY_ORDER: Record<TopicBodyMediaPriority, number> = {
  user: 0,
  visible: 1,
  prefetch: 2,
  upgrade: 3
};

function viewportOrder(keys: readonly string[]) {
  const order = new Map<string, number>();
  keys.forEach((key, index) => order.set(key, index));
  return order;
}

class TopicBodyMediaCoordinator {
  private active: boolean;
  private automaticallyRetriedIdentities = new Set<string>();
  private cancelCount = 0;
  private diagnosticFinished = false;
  private diagnosticSession: TopicBodyMediaDiagnosticSession | undefined;
  private displayCount = 0;
  private displayedRows = new Set<string>();
  private displayedRowsListener: ((rows: ReadonlySet<string>) => void) | undefined;
  private disposed = false;
  private entries = new Map<string, TopicBodyMediaEntry>();
  private errorCount = 0;
  private explicitlyRetriedIdentities = new Set<string>();
  private failedIdentities = new Map<string, Exclude<TopicBodyMediaFailure, null>>();
  private firstMediaElapsedMs: number | undefined;
  private firstRowElapsedMs: number | undefined;
  private onDiagnosticFinish: TopicBodyMediaAggregateReporter | undefined;
  private paused: boolean;
  private retryCount = 0;
  // Refill only when the running requests are a contiguous prefix of a single media kind.
  // A skipped duplicate, promotion that changes order, or preemption invalidates that shortcut.
  private waiting?: { candidates: TopicBodyMediaEntry[]; index: number };
  private recomputeScheduled = false;
  private runtimeGeneration: number;
  private runningByIdentity = new Map<string, TopicBodyMediaEntry>();
  private runningHighWater = 0;
  private sequence = 0;
  private lastScrollAt = -Infinity;
  private timer: { handle: ReturnType<typeof setTimeout>; deadline: number } | null = null;
  private timeoutCount = 0;
  private timerHighWater = 0;
  private visibleRows: ReadonlySet<string>;
  private viewportRowOrder: ReadonlyMap<string, number>;
  private viewportListeners = new Map<string, Set<() => void>>();
  private warmHighWater = 0;

  constructor(
    { active, paused, visibleRowKeys, viewportRowKeys }: CoordinatorGate,
    diagnosticSession?: TopicBodyMediaDiagnosticSession,
    onDiagnosticFinish?: TopicBodyMediaAggregateReporter,
    runtimeGeneration = 0
  ) {
    this.active = active;
    this.diagnosticSession = diagnosticSession;
    this.onDiagnosticFinish = onDiagnosticFinish;
    this.paused = paused;
    this.runtimeGeneration = runtimeGeneration;
    this.visibleRows = new Set(visibleRowKeys);
    this.viewportRowOrder = viewportOrder(viewportRowKeys);
  }

  observeDisplayedRows(listener: ((rows: ReadonlySet<string>) => void) | undefined) {
    this.displayedRowsListener = listener;
    listener?.(this.displayedRows);
    return () => {
      if (this.displayedRowsListener === listener) this.displayedRowsListener = undefined;
    };
  }

  register(
    options: Pick<TopicBodyMediaEntry, 'automaticRetry' | 'key' | 'kind' | 'requestIdentity' | 'rowKey'> & {
      priority: TopicBodyMediaPriority;
    },
    listener: TopicBodyMediaEntry['listener']
  ) {
    const failure = this.failedIdentities.get(options.requestIdentity);
    const entry: TopicBodyMediaEntry = {
      automaticRetry: options.automaticRetry,
      attempt: 0,
      attachmentRevision: 0,
      key: options.key,
      kind: options.kind,
      listener,
      priorityOrder: PRIORITY_ORDER[options.priority],
      published: { admitted: false, playing: false, attachmentRevision: 0, attempt: 0, failure: null },
      requestIdentity: options.requestIdentity,
      rowKey: options.rowKey,
      sequence: this.sequence++,
      state: failure ? { phase: 'failed', failure } : { phase: 'waiting' }
    };
    const previous = this.entries.get(entry.key);
    if (previous?.state.phase === 'running') this.runningByIdentity.delete(previous.requestIdentity);
    this.entries.set(entry.key, entry);
    this.scheduleRecompute();
    return () => {
      if (this.entries.get(entry.key) !== entry) return;
      if (entry.state.phase === 'running') {
        this.cancelCount += 1;
        this.runningByIdentity.delete(entry.requestIdentity);
      }
      this.entries.delete(entry.key);
      this.scheduleRecompute();
    };
  }

  updateGate({ active, paused, visibleRowKeys, viewportRowKeys }: CoordinatorGate) {
    this.waiting = undefined;
    this.active = active;
    this.paused = paused;
    this.visibleRows = new Set(visibleRowKeys);
    const previous = this.viewportRowOrder;
    const current = viewportOrder(viewportRowKeys);
    this.viewportRowOrder = current;
    if (this.viewportListeners.size) {
      for (const key of previous.keys()) {
        if (!current.has(key)) this.viewportListeners.get(key)?.forEach((listener) => listener());
      }
      for (const key of current.keys()) {
        if (!previous.has(key)) this.viewportListeners.get(key)?.forEach((listener) => listener());
      }
    }
    this.recompute();
  }

  inViewport(key: string) {
    return this.viewportRowOrder.has(key);
  }

  observeScroll() {
    // A pending wakeup rechecks this deadline. Scrolling itself never queues a render or timer.
    this.lastScrollAt = monotonicNowMs();
  }

  subscribeViewport(key: string, listener: () => void) {
    const listeners = this.viewportListeners.get(key) ?? new Set<() => void>();
    listeners.add(listener);
    this.viewportListeners.set(key, listeners);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) this.viewportListeners.delete(key);
    };
  }

  updateDiagnosticReporter(
    diagnosticSession?: TopicBodyMediaDiagnosticSession,
    onDiagnosticFinish?: TopicBodyMediaAggregateReporter
  ) {
    if (diagnosticSession) {
      const current = this.diagnosticSession;
      const { source, topicRef, networkMediaCount, plannedRowCount, responseReadyAt } = diagnosticSession;
      this.diagnosticSession =
        current && current.source === source && current.topicRef === topicRef
          ? {
              ...current,
              networkMediaCount: Math.max(
                safeAggregateCount(current.networkMediaCount),
                safeAggregateCount(networkMediaCount)
              ),
              plannedRowCount: Math.max(
                safeAggregateCount(current.plannedRowCount),
                safeAggregateCount(plannedRowCount)
              ),
              responseReadyAt: current.responseReadyAt ?? responseReadyAt
            }
          : diagnosticSession;
    }
    this.onDiagnosticFinish = onDiagnosticFinish;
  }

  restartRunningForRuntimeGeneration(generation: number) {
    if (!Number.isSafeInteger(generation) || generation <= this.runtimeGeneration) return;
    this.runtimeGeneration = generation;
    const deadline = monotonicNowMs() + MEDIA_NO_PROGRESS_TIMEOUT_MS;
    let restarted = false;
    for (const entry of this.runningByIdentity.values()) {
      if (entry.state.phase !== 'running') continue;
      this.cancelCount += 1;
      entry.attempt += 1;
      entry.attachmentRevision += 1;
      entry.state = { phase: 'running', deadline, lastProgressValue: null };
      restarted = true;
    }
    if (restarted) this.recompute();
  }

  settle(key: string, attemptId: string, outcome: TopicBodyMediaOutcome) {
    const entry = this.entries.get(key);
    if (
      !entry ||
      (entry.state.phase !== 'running' && !(outcome === 'error' && entry.state.phase === 'displayed')) ||
      attemptId !== this.attemptIdFor(entry)
    ) {
      return;
    }
    if (outcome === 'error') {
      this.errorCount += 1;
      this.failAttempt(entry, 'error');
    } else if (entry.kind === 'nativeSticker') {
      // Release the network slot now. Keep the same attachment until playback or eviction.
      entry.state = { phase: 'prepared' };
      this.recompute();
      return;
    } else {
      this.displayCount += 1;
      entry.state = { phase: 'displayed' };
    }
    this.recompute(outcome === 'displayed' ? entry : undefined);
  }

  progress(key: string, attemptId: string, value: number) {
    const entry = this.entries.get(key);
    if (
      !entry ||
      entry.state.phase !== 'running' ||
      attemptId !== this.attemptIdFor(entry) ||
      !Number.isFinite(value) ||
      (entry.state.lastProgressValue !== null && value <= entry.state.lastProgressValue)
    ) {
      return;
    }
    const previousDeadline = entry.state.deadline;
    const deadline = monotonicNowMs() + MEDIA_NO_PROGRESS_TIMEOUT_MS;
    entry.state.lastProgressValue = value;
    entry.state.deadline = deadline;
    if (
      this.timer === null ||
      (deadline !== previousDeadline && (previousDeadline === this.timer.deadline || deadline < this.timer.deadline))
    ) {
      this.scheduleTimer();
    }
  }

  markFirstRowElapsed(elapsedMs: number) {
    if (this.firstRowElapsedMs !== undefined || !Number.isFinite(elapsedMs)) return;
    this.firstRowElapsedMs = Math.max(0, Math.floor(elapsedMs));
  }

  retry(key: string, attemptId: string) {
    const entry = this.entries.get(key);
    if (
      !entry ||
      attemptId !== this.attemptIdFor(entry) ||
      entry.state.phase !== 'failed' ||
      this.explicitlyRetriedIdentities.has(entry.requestIdentity)
    )
      return;
    this.explicitlyRetriedIdentities.add(entry.requestIdentity);
    this.updateIdentity(entry, 'retry');
    this.recompute();
  }

  dispose() {
    if (this.disposed) return;
    this.cancelCount += this.runningByIdentity.size;
    this.finishDiagnosticAggregate();
    this.disposed = true;
    this.waiting = undefined;
    this.recomputeScheduled = false;
    this.replaceTimer(null);
    this.entries.clear();
    this.automaticallyRetriedIdentities.clear();
    this.explicitlyRetriedIdentities.clear();
    this.failedIdentities.clear();
    this.runningByIdentity.clear();
    this.viewportListeners.clear();
    this.displayedRowsListener = undefined;
  }

  isDisposed() {
    return this.disposed;
  }

  private failAttempt(entry: TopicBodyMediaEntry, failure: NonNullable<TopicBodyMediaFailure>) {
    const { automaticRetry, requestIdentity } = entry;
    if (automaticRetry && !this.automaticallyRetriedIdentities.has(requestIdentity)) {
      this.automaticallyRetriedIdentities.add(requestIdentity);
      this.updateIdentity(entry, 'retry');
    } else {
      this.updateIdentity(entry, failure);
    }
  }

  private updateIdentity(owner: TopicBodyMediaEntry, outcome: 'retry' | NonNullable<TopicBodyMediaFailure>) {
    const { requestIdentity } = owner;
    if (outcome === 'retry') {
      this.retryCount += 1;
      this.failedIdentities.delete(requestIdentity);
    } else {
      this.failedIdentities.set(requestIdentity, outcome);
    }
    // One request owns the retry budget. Healthy displayed copies keep their attachments.
    for (const entry of this.entries.values()) {
      if (entry.requestIdentity !== requestIdentity || (entry.state.phase === 'displayed' && entry !== owner)) continue;
      if (outcome === 'retry') {
        entry.attachmentRevision += 1;
        entry.state = { phase: 'waiting' };
      } else {
        entry.state = { phase: 'failed', failure: outcome };
      }
    }
  }

  private finishDiagnosticAggregate() {
    if (this.diagnosticFinished) return;
    this.diagnosticFinished = true;
    const session = this.diagnosticSession;
    const reporter = this.onDiagnosticFinish;
    if (!session || !reporter) return;
    const aggregate: TopicBodyMediaAggregate = {
      cancelCount: this.cancelCount,
      displayCount: this.displayCount,
      errorCount: this.errorCount,
      ...(this.firstMediaElapsedMs === undefined ? {} : { firstMediaElapsedMs: this.firstMediaElapsedMs }),
      ...(this.firstRowElapsedMs === undefined ? {} : { firstRowElapsedMs: this.firstRowElapsedMs }),
      networkMediaCount: safeAggregateCount(session.networkMediaCount),
      operation: 'topic-body-media',
      phase: 'finish',
      plannedRowCount: safeAggregateCount(session.plannedRowCount),
      retryCount: this.retryCount,
      runningHighWater: this.runningHighWater,
      source: session.source,
      timeoutCount: this.timeoutCount,
      timerHighWater: this.timerHighWater,
      topicRef: safeOpaqueTopicRef(session.topicRef),
      warmHighWater: this.warmHighWater
    };
    try {
      void Promise.resolve(reporter(aggregate)).catch(() => undefined);
    } catch {
      // Aggregate diagnostics must never change route lifecycle behavior.
    }
  }

  private attemptIdFor(entry: TopicBodyMediaEntry) {
    // An unstarted lease has no callbacks to accept and needs no idle-state commit.
    return entry.attempt === 0 && entry.state.phase === 'waiting'
      ? `${entry.key}:0`
      : `${entry.key}:${entry.sequence}:${entry.attempt}`;
  }

  private publishSnapshot(entry: TopicBodyMediaEntry) {
    const admitted =
      entry.state.phase === 'displayed' || entry.state.phase === 'running' || entry.state.phase === 'prepared';
    const playing = entry.kind === 'nativeSticker' && entry.state.phase === 'displayed';
    const failure = entry.state.phase === 'failed' ? entry.state.failure : null;
    const previous = entry.published;
    if (
      previous.admitted === admitted &&
      previous.playing === playing &&
      previous.failure === failure &&
      previous.attempt === entry.attempt &&
      previous.attachmentRevision === entry.attachmentRevision
    )
      return;
    entry.published = {
      admitted,
      playing,
      attachmentRevision: entry.attachmentRevision,
      attempt: entry.attempt,
      failure
    };
    entry.listener({
      admitted,
      playing,
      attachmentKey: `${entry.key}:attachment:${entry.attachmentRevision}`,
      attemptId: this.attemptIdFor(entry),
      failure
    });
  }

  private scheduleRecompute() {
    this.waiting = undefined;
    if (this.disposed || this.recomputeScheduled) return;
    this.recomputeScheduled = true;
    void Promise.resolve().then(() => {
      if (!this.recomputeScheduled || this.disposed) return;
      this.recompute();
    });
  }

  private selectRequests(afterDisplay: boolean) {
    const rowOrder = this.viewportRowOrder;
    const visibleRows = this.visibleRows;
    const priorityFor = (entry: TopicBodyMediaEntry) =>
      entry.kind === 'nativeSticker' && !visibleRows.has(entry.rowKey) ? PRIORITY_ORDER.prefetch : entry.priorityOrder;
    const compare = (left: TopicBodyMediaEntry, right: TopicBodyMediaEntry, promoted = false) => {
      const priority = priorityFor(left) - priorityFor(right);
      if (priority) return priority;
      const leftRunning = promoted || left.state.phase === 'running';
      const rightRunning = promoted || right.state.phase === 'running';
      if (left.rowKey === right.rowKey) {
        return Number(rightRunning) - Number(leftRunning) || left.sequence - right.sequence;
      }
      const leftVisibleRunning = leftRunning && visibleRows.has(left.rowKey);
      const rightVisibleRunning = rightRunning && visibleRows.has(right.rowKey);
      return (
        Number(rightVisibleRunning) - Number(leftVisibleRunning) ||
        (rowOrder.get(left.rowKey) ?? 0) - (rowOrder.get(right.rowKey) ?? 0)
      );
    };

    let ordered = true;
    let stable = afterDisplay;
    let prior: TopicBodyMediaEntry | undefined;
    const candidates: TopicBodyMediaEntry[] = [];
    let stickerWakeAt: number | null = null;
    let eligibleCount = 0;
    for (const entry of this.entries.values()) {
      if (entry.state.phase === 'failed' || entry.state.phase === 'displayed') continue;
      if (!rowOrder.has(entry.rowKey)) {
        if (entry.state.phase === 'prepared') entry.state = { phase: 'waiting' };
        continue;
      }
      if (entry.kind === 'audio' && !visibleRows.has(entry.rowKey)) continue;
      eligibleCount += 1;
      if (!this.active || (this.paused && entry.state.phase !== 'running')) continue;
      const prepared = entry.state.phase === 'prepared';
      if (prepared || (entry.kind === 'stickerAnimation' && entry.state.phase === 'waiting')) {
        if (!visibleRows.has(entry.rowKey)) continue;
        const startAfter = this.lastScrollAt + (prepared ? NATIVE_STICKER_SETTLE_MS : STICKER_SCROLL_SETTLE_MS);
        if (startAfter > monotonicNowMs()) {
          stickerWakeAt = Math.min(stickerWakeAt ?? startAfter, startAfter);
          continue;
        }
        if (prepared) {
          entry.state = { phase: 'displayed' };
          this.displayCount += 1;
          continue;
        }
      }
      if (ordered && prior) {
        ordered = compare(prior, entry) <= 0;
        // A promotion can move a visible request ahead of an older one.
        stable &&=
          prior.kind === entry.kind &&
          (prior.rowKey === entry.rowKey ? prior.sequence < entry.sequence : compare(prior, entry, true) <= 0);
      }
      candidates.push(entry);
      prior = entry;
    }
    // Every permit is in the warm window. The remaining warm entries only contribute to diagnostics.
    this.warmHighWater = Math.max(this.warmHighWater, Math.min(eligibleCount, MAX_WARM_BLOCK_MEDIA));
    const scheduled = new Map<string, TopicBodyMediaEntry>();
    let hasOriginal = false;
    // Ordered candidates can be consumed once. Otherwise select only the next
    // admissible request per slot, retaining registration order on equal priority.
    let cursor = 0;
    while (scheduled.size < MAX_IN_FLIGHT_BODY_MEDIA) {
      let best: TopicBodyMediaEntry | undefined;
      for (let i = cursor; i < candidates.length; i++) {
        const entry = candidates[i]!;
        if (best && compare(best, entry) <= 0) continue;
        if ((entry.kind === 'original' && hasOriginal) || scheduled.has(entry.requestIdentity)) continue;
        best = entry;
        if (ordered) {
          cursor = i + 1;
          break;
        }
      }
      if (!best) break;
      if (stable && candidates[scheduled.size] !== best) stable = false;
      scheduled.set(best.requestIdentity, best);
      if (best.kind === 'original') hasOriginal = true;
    }
    const waiting =
      ordered && stable && scheduled.size < candidates.length ? { candidates, index: scheduled.size } : undefined;
    return { scheduled, waiting, stickerWakeAt };
  }

  private start(entry: TopicBodyMediaEntry) {
    entry.attempt++;
    entry.state = {
      phase: 'running',
      deadline: monotonicNowMs() + MEDIA_NO_PROGRESS_TIMEOUT_MS,
      lastProgressValue: null
    };
    const ready = this.diagnosticSession?.responseReadyAt;
    if (this.firstMediaElapsedMs === undefined && typeof ready === 'number' && Number.isFinite(ready)) {
      this.firstMediaElapsedMs = Math.max(0, Math.floor(monotonicNowMs() - ready));
    }
  }

  private recompute(displayed?: TopicBodyMediaEntry) {
    if (this.disposed) return;
    this.recomputeScheduled = false;
    const queue = this.waiting;
    const next = queue?.candidates[queue.index];
    if (
      displayed &&
      queue &&
      next &&
      next.kind !== 'stickerAnimation' &&
      this.displayedRows.has(displayed.rowKey) &&
      (next.requestIdentity === displayed.requestIdentity || !this.runningByIdentity.has(next.requestIdentity))
    ) {
      queue.index++;
      this.runningByIdentity.delete(displayed.requestIdentity);
      this.runningByIdentity.set(next.requestIdentity, next);
      this.start(next);
      this.scheduleTimer();
      this.publishSnapshot(next);
      return;
    }
    this.waiting = undefined;
    const { scheduled, waiting, stickerWakeAt } = this.selectRequests(!!displayed);
    let canRefill = true;
    for (const entry of this.runningByIdentity.values()) {
      if (entry.state.phase === 'running' && scheduled.get(entry.requestIdentity) !== entry) {
        this.cancelCount += 1;
        entry.state = { phase: 'waiting' };
        canRefill = false;
      }
    }

    this.runningByIdentity = scheduled;
    for (const entry of scheduled.values()) if (entry.state.phase === 'waiting') this.start(entry);
    this.scheduleTimer(stickerWakeAt);
    this.runningHighWater = Math.max(this.runningHighWater, scheduled.size);
    if (this.timer?.handle) this.timerHighWater = 1;
    const displayedRows = new Set<string>();
    for (const entry of this.entries.values()) {
      if (entry.state.phase === 'displayed') displayedRows.add(entry.rowKey);
      this.publishSnapshot(entry);
    }
    if (
      displayedRows.size !== this.displayedRows.size ||
      (displayedRows.size > 0 && [...displayedRows].some((key) => !this.displayedRows.has(key)))
    ) {
      this.displayedRows = displayedRows;
      this.displayedRowsListener?.(displayedRows);
    }
    // Synchronous listeners may have changed registrations or scheduled another pass.
    if (canRefill && scheduled === this.runningByIdentity && !this.recomputeScheduled && !this.disposed)
      this.waiting = waiting;
  }

  // Progress and fast refills must preserve any earlier wakeup for a waiting animation.
  private scheduleTimer(nextDeadline: number | null = this.timer?.deadline ?? null) {
    if (this.disposed) return;
    for (const entry of this.runningByIdentity.values()) {
      if (entry.state.phase === 'running') {
        nextDeadline = nextDeadline === null ? entry.state.deadline : Math.min(nextDeadline, entry.state.deadline);
      }
    }
    this.replaceTimer(nextDeadline);
  }

  private replaceTimer(deadline: number | null) {
    if (this.timer?.handle && this.timer.deadline === deadline) return;
    if (this.timer?.handle) clearTimeout(this.timer.handle);
    this.timer =
      deadline === null
        ? null
        : { deadline, handle: setTimeout(() => this.expireRequests(), Math.max(0, deadline - monotonicNowMs())) };
  }

  private expireRequests() {
    this.timer = null;
    const now = monotonicNowMs();
    const timedOut: TopicBodyMediaEntry[] = [];
    for (const entry of this.runningByIdentity.values()) {
      if (entry.state.phase === 'running' && entry.state.deadline <= now) {
        const { kind, requestIdentity } = entry;
        if (kind === 'audio' || kind === 'video' || kind === 'stickerAnimation' || kind === 'nativeSticker') {
          recordMediaBudgetTimeout(requestIdentity, kind === 'audio' ? 'audio' : 'video', MEDIA_NO_PROGRESS_TIMEOUT_MS);
        } else recordImageBudgetTimeout(requestIdentity, MEDIA_NO_PROGRESS_TIMEOUT_MS);
        timedOut.push(entry);
      }
    }
    this.timeoutCount += timedOut.length;
    for (const entry of timedOut) this.failAttempt(entry, 'timeout');
    this.recompute();
  }
}

export function monotonicNowMs() {
  return typeof globalThis.performance?.now === 'function' ? globalThis.performance.now() : Date.now();
}

function safeAggregateCount(value: number) {
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

function safeOpaqueTopicRef(value: string) {
  return /^topic-[A-Za-z0-9_-]{1,80}$/.test(value) ? value : 'topic-unknown';
}

type CoordinatorGate = {
  active: boolean;
  paused: boolean;
  visibleRowKeys: readonly string[];
  viewportRowKeys: readonly string[];
};

const TopicBodyMediaCoordinatorContext = createContext<TopicBodyMediaCoordinator | null>(null);
const TopicBodyPlaybackEnabledContext = createContext(true);
export const useTopicBodyPlaybackEnabled = () => useContext(TopicBodyPlaybackEnabledContext);
const TopicBodyMediaRowContext = createContext('');

export function TopicBodyMediaCoordinatorProvider({
  diagnosticSession,
  visibleRowKeys,
  viewportRowKeys,
  ...props
}: Omit<CoordinatorGate, 'visibleRowKeys'> & {
  children: ReactNode;
  diagnosticSession?: TopicBodyMediaDiagnosticSession;
  onDiagnosticFinish?: TopicBodyMediaAggregateReporter;
  onDisplayedRowsChange?: (rows: ReadonlySet<string>) => void;
  visibleRowKeys?: readonly string[];
}) {
  const runtimeGeneration = useReadNetworkRuntimeGeneration(diagnosticSession?.source);
  const sessionIdentity = diagnosticSession
    ? JSON.stringify([diagnosticSession.source, diagnosticSession.topicRef])
    : 'pending-topic-session';
  return (
    <TopicBodyMediaCoordinatorSessionProvider
      key={sessionIdentity}
      diagnosticSession={diagnosticSession}
      runtimeGeneration={runtimeGeneration}
      visibleRowKeys={visibleRowKeys || viewportRowKeys}
      viewportRowKeys={viewportRowKeys}
      {...props}
    />
  );
}

function TopicBodyMediaCoordinatorSessionProvider({
  active,
  children,
  diagnosticSession,
  onDiagnosticFinish,
  onDisplayedRowsChange,
  paused,
  runtimeGeneration,
  visibleRowKeys,
  viewportRowKeys
}: CoordinatorGate & {
  children: ReactNode;
  diagnosticSession?: TopicBodyMediaDiagnosticSession;
  onDiagnosticFinish?: TopicBodyMediaAggregateReporter;
  onDisplayedRowsChange?: (rows: ReadonlySet<string>) => void;
  runtimeGeneration: number;
}) {
  const createResources = useCallback(
    () => ({
      playback: new MediaPlaybackSession(),
      coordinator: new TopicBodyMediaCoordinator(
        { active, paused, visibleRowKeys, viewportRowKeys },
        diagnosticSession,
        undefined,
        runtimeGeneration
      )
    }),
    [active, diagnosticSession, paused, runtimeGeneration, visibleRowKeys, viewportRowKeys]
  );
  const createResourcesRef = useCommittedRef(createResources);
  const [{ playback, coordinator }, setResources] = useState(createResources);
  const currentCoordinatorRef = useCommittedRef(coordinator);
  const onDiagnosticFinishRef = useCommittedRef(onDiagnosticFinish);
  const reportCurrentDiagnostic = useCallback(
    (aggregate: TopicBodyMediaAggregate) => {
      const reporter = onDiagnosticFinishRef.current;
      // A replayed setup replaces the retired resource before its queued summary is observed.
      return Promise.resolve().then(() => {
        if (currentCoordinatorRef.current === coordinator) return reporter?.(aggregate);
      });
    },
    [coordinator, currentCoordinatorRef, onDiagnosticFinishRef]
  );
  useLayoutEffect(() => {
    if (coordinator.isDisposed()) {
      setResources(createResourcesRef.current());
      return;
    }
    return () => coordinator.dispose();
  }, [coordinator, createResourcesRef]);
  useLayoutEffect(() => playback.updateGate(active && !paused, !paused), [active, paused, playback]);
  useLayoutEffect(() => () => playback.dispose(), [playback]);
  useLayoutEffect(() => {
    coordinator.updateGate({ active, paused, visibleRowKeys, viewportRowKeys });
  }, [active, coordinator, paused, visibleRowKeys, viewportRowKeys]);
  useLayoutEffect(() => {
    coordinator.updateDiagnosticReporter(diagnosticSession, onDiagnosticFinish ? reportCurrentDiagnostic : undefined);
  }, [coordinator, diagnosticSession, onDiagnosticFinish, reportCurrentDiagnostic]);
  useLayoutEffect(() => coordinator.observeDisplayedRows(onDisplayedRowsChange), [coordinator, onDisplayedRowsChange]);
  useLayoutEffect(() => {
    coordinator.restartRunningForRuntimeGeneration(runtimeGeneration);
  }, [coordinator, runtimeGeneration]);
  return (
    <TopicBodyMediaCoordinatorContext.Provider value={coordinator}>
      <MediaPlaybackSessionContext.Provider value={playback}>
        <TopicAudioSessionProvider active={active} paused={paused} runtimeGeneration={runtimeGeneration}>
          <TopicBodyPlaybackEnabledContext.Provider value={active && !paused}>
            {children}
          </TopicBodyPlaybackEnabledContext.Provider>
        </TopicAudioSessionProvider>
      </MediaPlaybackSessionContext.Provider>
    </TopicBodyMediaCoordinatorContext.Provider>
  );
}

export function TopicBodyMediaRowBoundary({ children, rowKey }: { children: ReactNode; rowKey: string }) {
  return <TopicBodyMediaRowContext.Provider value={rowKey}>{children}</TopicBodyMediaRowContext.Provider>;
}

export function TopicViewportOriginalImageBoundary({ children }: { children: ReactNode }) {
  const coordinator = useContext(TopicBodyMediaCoordinatorContext);
  const rowKey = useContext(TopicBodyMediaRowContext);
  const subscribe = useCallback(
    (listener: () => void) => coordinator?.subscribeViewport(rowKey, listener) ?? (() => {}),
    [coordinator, rowKey]
  );
  const getSnapshot = useCallback(() => coordinator?.inViewport(rowKey) ?? false, [coordinator, rowKey]);
  const enabled = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return <OriginalImageUpgradeBoundary enabled={enabled}>{children}</OriginalImageUpgradeBoundary>;
}

export function useTopicBodyMediaFirstRowMarker() {
  const coordinator = useContext(TopicBodyMediaCoordinatorContext);
  return useCallback((elapsedMs: number) => coordinator?.markFirstRowElapsed(elapsedMs), [coordinator]);
}

export function useTopicBodyMediaScroll() {
  const coordinator = useContext(TopicBodyMediaCoordinatorContext);
  return useCallback(() => coordinator?.observeScroll(), [coordinator]);
}

const UNMANAGED_MEDIA_LEASE = {
  admitted: true,
  playing: true,
  attachmentKey: 'unmanaged',
  attemptId: 'unmanaged',
  failure: null,
  progress: (_value: number) => undefined,
  retry: () => undefined,
  settle: (_outcome: TopicBodyMediaOutcome) => undefined
} as const;

export function useTopicBodyMediaLease({
  automaticRetry = true,
  enabled = true,
  kind,
  priority = 'visible',
  requestIdentity
}: {
  automaticRetry?: boolean;
  enabled?: boolean;
  kind: TopicBodyMediaKind;
  priority?: TopicBodyMediaPriority;
  requestIdentity: string;
}) {
  const coordinator = useContext(TopicBodyMediaCoordinatorContext);
  const rowKey = useContext(TopicBodyMediaRowContext);
  const registrationId = useId();
  const key = useMemo(
    () => `${rowKey}\u0000${kind}\u0000${requestIdentity}\u0000${registrationId}`,
    [kind, registrationId, requestIdentity, rowKey]
  );
  const idleSnapshot = useMemo<TopicBodyMediaSnapshot>(
    () => ({
      admitted: false,
      playing: false,
      attachmentKey: `${key}:attachment:0`,
      attemptId: `${key}:0`,
      failure: null
    }),
    [key]
  );
  const descriptor = useMemo(
    () => ({ automaticRetry, coordinator, enabled, key, kind, priority, requestIdentity, rowKey }),
    [automaticRetry, coordinator, enabled, key, kind, priority, requestIdentity, rowKey]
  );
  const [registeredSnapshot, setRegisteredSnapshot] = useState<{
    descriptor: typeof descriptor;
    registration: { active: boolean } | null;
    snapshot: TopicBodyMediaSnapshot;
  }>(() => ({ descriptor, registration: null, snapshot: idleSnapshot }));
  const snapshot =
    !enabled || (coordinator && !rowKey)
      ? idleSnapshot
      : registeredSnapshot.descriptor === descriptor && registeredSnapshot.registration?.active
        ? registeredSnapshot.snapshot
        : idleSnapshot;
  useEffect(() => {
    if (!coordinator || !rowKey || !enabled) return undefined;
    const registration = { active: true };
    const unregister = coordinator.register(descriptor, (nextSnapshot) => {
      if (registration.active) setRegisteredSnapshot({ descriptor, registration, snapshot: nextSnapshot });
    });
    return () => {
      registration.active = false;
      unregister();
    };
  }, [coordinator, descriptor, enabled, rowKey]);
  const { attemptId } = snapshot;
  const actions = useMemo(
    () => ({
      settle: (outcome: TopicBodyMediaOutcome) => coordinator?.settle(key, attemptId, outcome),
      progress: (value: number) => coordinator?.progress(key, attemptId, value),
      retry: () => coordinator?.retry(key, attemptId)
    }),
    [coordinator, key, attemptId]
  );
  return useMemo(
    () => (coordinator || !enabled ? { ...snapshot, ...actions } : UNMANAGED_MEDIA_LEASE),
    [actions, coordinator, enabled, snapshot]
  );
}
