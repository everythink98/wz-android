import { observeImage, observingImage } from '@/platform/media/imageObservation';
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore
} from 'react';
import { type Source } from '@/domain/forum/sourceCatalog';
import { useReadNetworkRuntimeGeneration } from '@/platform/network/readNetworkRuntime';
import { cachedImageDisplayDimensions } from '@/platform/media/imageDisplayDimensions';
import { recordImageBudgetTimeout } from '@/platform/media/imageLoadDiagnostics';
import { recordMediaBudgetTimeout } from '@/platform/media/mediaPlaybackDiagnostics';
import { TopicAudioSessionProvider } from './TopicAudioSession';
import { TopicSvgPlayback } from './TopicSvgPlayback';
import { MediaPlaybackSession, MediaPlaybackSessionContext } from '@/platform/media/mediaPlaybackSession';
import { UNMANAGED_MEDIA_ADMISSION } from '@/ui/content/mediaAdmission';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { lastOriginalImageDisplay, OriginalImageUpgradeBoundary } from '@/platform/media/originalImageLoading';

// A decoded sticker waiting for playback still owns a view after releasing its network slot.
const MAX_WARM_BODY_MEDIA = 8;
const MAX_IN_FLIGHT_BODY_MEDIA = 4;
// A row holds up to four photos. Cover the first and second halves before filling gaps.
const PHOTO_ROUNDS = [0, 2, 1, 3];
const MEDIA_NO_PROGRESS_TIMEOUT_MS = 30_000;
// Allow the list's delayed viewability update to discard rows we just scrolled past.
const SCROLL_SETTLE_MS = 300;
// Native frames are already decoded. Only wait for a break in the 16 ms scroll events.
const NATIVE_STICKER_SETTLE_MS = 64;

type TopicBodyMediaKind =
  | 'audio'
  | 'base'
  | 'inline'
  | 'sticker'
  | 'stickerAnimation'
  | 'stickerWithoutPreview'
  | 'nativeSticker'
  | 'poster'
  | 'video'
  | 'original';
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
    displayedImageHighWater: number;
    offscreenImageHighWater: number;
    outsideWindowImageHighWater: number;
    timeoutCount: number;
    timerHighWater: number;
    warmHighWater: number;
  }
>;

type TopicBodyMediaAggregateReporter = (aggregate: TopicBodyMediaAggregate) => void | Promise<void>;

type TopicBodyMediaSnapshot = {
  admitted: boolean;
  canRetry: boolean;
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
  groupPhotoKey?: string;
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
  private diagnosticSession: TopicBodyMediaDiagnosticSession | undefined;
  private displayCount = 0;
  private displayedRows = new Set<string>();
  private displayedRowsListener: ((rows: ReadonlySet<string>) => void) | undefined;
  private disposed = false;
  private entries = new Map<string, TopicBodyMediaEntry>();
  private errorCount = 0;
  private explicitlyRetriedIdentities = new Set<string>();
  private failedIdentities = new Map<
    string,
    { failure: NonNullable<TopicBodyMediaFailure>; lastDisplay?: ReturnType<typeof lastOriginalImageDisplay> }
  >();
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
  // Coordinator attachments, not decoded bitmaps. Only a reporter needs these counts.
  private displayedImages = 0;
  private offscreenImages = 0;
  private outsideWindowImages = 0;
  private displayedImageHighWater = 0;
  private offscreenImageHighWater = 0;
  private outsideWindowImageHighWater = 0;
  private sequence = 0;
  private lastScrollAt = -Infinity;
  readonly svgPlayback = new TopicSvgPlayback(() => this.lastScrollAt + SCROLL_SETTLE_MS - monotonicNowMs());
  private timer: { handle: ReturnType<typeof setTimeout>; deadline: number } | null = null;
  private timeoutCount = 0;
  private timerHighWater = 0;
  private photoPrefetch: CoordinatorGate['photoPrefetch'];
  private visibleRows: ReadonlySet<string>;
  private viewportRowOrder: ReadonlyMap<string, number>;
  private viewportListeners = new Map<string, Set<() => void>>();
  private warmHighWater = 0;

  constructor(
    { active, paused, photoPrefetch, visibleRowKeys, viewportRowKeys }: CoordinatorGate,
    diagnosticSession?: TopicBodyMediaDiagnosticSession,
    runtimeGeneration = 0
  ) {
    this.active = active;
    this.diagnosticSession = diagnosticSession;
    this.paused = paused;
    this.runtimeGeneration = runtimeGeneration;
    this.photoPrefetch = photoPrefetch;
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

  private observe(entry: TopicBodyMediaEntry, event: Parameters<typeof observeImage>[3]) {
    if (!observingImage() || entry.kind === 'audio' || entry.kind === 'video') return;
    observeImage(entry, entry.requestIdentity, 'body', event, { attempt: entry.attempt, kind: entry.kind });
  }

  private position(row: string) {
    return this.visibleRows.has(row) ? 'visible' : this.viewportRowOrder.has(row) ? 'prefetch' : 'outside';
  }

  register(
    options: Pick<
      TopicBodyMediaEntry,
      'automaticRetry' | 'groupPhotoKey' | 'key' | 'kind' | 'requestIdentity' | 'rowKey'
    > & {
      priority: TopicBodyMediaPriority;
    },
    listener: TopicBodyMediaEntry['listener']
  ) {
    const failed = this.failedIdentities.get(options.requestIdentity);
    let failure = failed?.failure;
    if (failed && options.kind === 'original') {
      // A new preview can succeed while the row is gone. It does not replenish the request's retry budget.
      const display = lastOriginalImageDisplay(options.requestIdentity);
      if (display && display !== failed.lastDisplay) {
        this.failedIdentities.delete(options.requestIdentity);
        failure = undefined;
      }
    }
    const entry: TopicBodyMediaEntry = {
      automaticRetry: options.automaticRetry,
      attempt: 0,
      attachmentRevision: 0,
      key: options.key,
      kind: options.kind,
      groupPhotoKey: options.groupPhotoKey,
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
    if (previous) this.observe(previous, 'released');
    this.entries.set(entry.key, entry);
    this.observe(entry, 'registered');
    if (observingImage()) this.observe(entry, this.position(entry.rowKey));
    this.scheduleRecompute();
    return () => {
      if (this.entries.get(entry.key) !== entry) return;
      if (entry.state.phase === 'running') {
        this.cancelCount += 1;
        this.runningByIdentity.delete(entry.requestIdentity);
      }
      this.observe(entry, 'released');
      this.entries.delete(entry.key);
      this.scheduleRecompute();
    };
  }

  updateGate({ active, paused, photoPrefetch, visibleRowKeys, viewportRowKeys }: CoordinatorGate) {
    this.waiting = undefined;
    const visibilityChanged = active !== this.active || paused !== this.paused;
    if (visibilityChanged && (!active || paused)) this.svgPlayback.interrupt();
    this.active = active;
    this.paused = paused;
    this.photoPrefetch = photoPrefetch;
    const priorVisible = this.visibleRows;
    this.visibleRows = new Set(visibleRowKeys);
    const previous = this.viewportRowOrder;
    const current = viewportOrder(viewportRowKeys);
    this.viewportRowOrder = current;
    if (observingImage())
      for (const entry of this.entries.values()) {
        const row = entry.rowKey;
        const before = priorVisible.has(row) ? 'visible' : previous.has(row) ? 'prefetch' : 'outside';
        const after = this.position(row);
        if (before !== after) this.observe(entry, after);
      }
    if (this.viewportListeners.size) {
      for (const key of previous.keys()) {
        if (!current.has(key)) this.viewportListeners.get(key)?.forEach((listener) => listener());
      }
      for (const key of current.keys()) {
        if (!previous.has(key) || visibilityChanged || priorVisible.has(key) !== this.visibleRows.has(key)) {
          this.viewportListeners.get(key)?.forEach((listener) => listener());
        }
      }
    }
    this.recompute();
  }

  inViewport(key: string) {
    return this.viewportRowOrder.has(key);
  }

  isVisible(key: string) {
    return this.active && !this.paused && this.visibleRows.has(key);
  }

  observeScroll(event: 'begin' | 'scroll' | 'end' = 'scroll', owner?: object) {
    this.lastScrollAt = monotonicNowMs();
    if (this.active && !this.paused) this.svgPlayback.motion(event, owner);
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
    if (outcome === 'displayed') this.observe(entry, 'displayed');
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

  // A playing track can outlive its row. Its failure still uses the same manual retry budget.
  failDetachedAudio = (requestIdentity: string) => {
    if (this.disposed) return;
    this.errorCount += 1;
    this.updateIdentity(requestIdentity, 'error');
    this.recompute();
  };

  failureFor(requestIdentity: string) {
    return this.failedIdentities.get(requestIdentity)?.failure ?? null;
  }

  canRetry(requestIdentity: string) {
    return !this.explicitlyRetriedIdentities.has(requestIdentity);
  }

  retry(key: string, attemptId: string) {
    const entry = this.entries.get(key);
    if (
      !entry ||
      entry.state.phase !== 'failed' ||
      attemptId !== this.attemptIdFor(entry) ||
      !this.canRetry(entry.requestIdentity)
    )
      return false;
    this.explicitlyRetriedIdentities.add(entry.requestIdentity);
    this.updateIdentity(entry.requestIdentity, 'retry', entry);
    this.recompute();
    return true;
  }

  dispose() {
    if (this.disposed) return;
    this.cancelCount += this.runningByIdentity.size;
    this.disposed = true;
    this.finishDiagnosticAggregate();
    this.waiting = undefined;
    this.recomputeScheduled = false;
    this.replaceTimer(null);
    if (observingImage()) for (const entry of this.entries.values()) this.observe(entry, 'released');
    this.entries.clear();
    this.automaticallyRetriedIdentities.clear();
    this.explicitlyRetriedIdentities.clear();
    this.failedIdentities.clear();
    this.runningByIdentity.clear();
    this.viewportListeners.clear();
    this.svgPlayback.dispose();
    this.displayedRowsListener = undefined;
  }

  isDisposed() {
    return this.disposed;
  }

  private failAttempt(entry: TopicBodyMediaEntry, failure: NonNullable<TopicBodyMediaFailure>) {
    this.observe(entry, failure === 'timeout' ? 'timeout' : 'failed');
    const { automaticRetry, requestIdentity } = entry;
    if (automaticRetry && !this.automaticallyRetriedIdentities.has(requestIdentity)) {
      this.automaticallyRetriedIdentities.add(requestIdentity);
      this.updateIdentity(requestIdentity, 'retry', entry);
    } else {
      this.updateIdentity(requestIdentity, failure, entry);
    }
  }

  private updateIdentity(
    requestIdentity: string,
    outcome: 'retry' | NonNullable<TopicBodyMediaFailure>,
    owner?: TopicBodyMediaEntry
  ) {
    if (outcome === 'retry') {
      this.retryCount += 1;
      this.failedIdentities.delete(requestIdentity);
    } else {
      this.failedIdentities.set(requestIdentity, {
        failure: outcome,
        lastDisplay: owner?.kind === 'original' ? lastOriginalImageDisplay(requestIdentity) : undefined
      });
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
      displayedImageHighWater: this.displayedImageHighWater,
      offscreenImageHighWater: this.offscreenImageHighWater,
      outsideWindowImageHighWater: this.outsideWindowImageHighWater,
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
    if (previous.admitted !== admitted) this.observe(entry, admitted ? 'admitted' : 'detached');
    entry.published = {
      admitted,
      playing,
      attachmentRevision: entry.attachmentRevision,
      attempt: entry.attempt,
      failure
    };
    entry.listener({
      admitted,
      canRetry: !!failure && this.canRetry(entry.requestIdentity),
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

  private photoRounds() {
    const rounds = new Map<TopicBodyMediaEntry, number>();
    const counts = new Map<string, number>();
    const approaching: TopicBodyMediaEntry[] = [];
    const moving = this.lastScrollAt + SCROLL_SETTLE_MS > monotonicNowMs();
    for (const entry of this.entries.values()) {
      if (entry.groupPhotoKey === undefined) continue;
      const visible = this.visibleRows.has(entry.rowKey);
      if (!visible && this.viewportRowOrder.get(entry.rowKey) !== this.visibleRows.size) continue;
      // Include completed photos so their neighbors keep the same positions as a row settles.
      if (!visible && this.photoPrefetch && moving) {
        approaching.push(entry);
        continue;
      }
      const index = counts.get(entry.rowKey) ?? 0;
      counts.set(entry.rowKey, index + 1);
      const round = PHOTO_ROUNDS[index] ?? index;
      if (visible) rounds.set(entry, round);
      else if (this.photoPrefetch && entry.state.phase === 'running') rounds.set(entry, 0);
      else rounds.set(entry, round + 1);
    }
    if (approaching.length) {
      // Cover separated parts of the next group, starting with the photo that
      // has the most time to load. A known size hints at a possible cache hit.
      if (this.photoPrefetch === 'bottom') approaching.reverse();
      const next = approaching.map((entry, index) => ({
        entry,
        order: PHOTO_ROUNDS[index] ?? index,
        known: Boolean(cachedImageDisplayDimensions(entry.groupPhotoKey!))
      }));
      next.sort((a, b) => Number(b.known) - Number(a.known) || a.order - b.order);
      next.forEach(({ entry }, index) => {
        // Running visible loads stay first. Give one slot to the approaching
        // group, then let each visible group show a photo before filling gaps.
        const round = index < 2 ? index - 1 : index;
        rounds.set(entry, entry.state.phase === 'running' ? Math.min(round, 0) : round);
      });
    }
    return rounds;
  }

  private selectRequests(afterDisplay: boolean) {
    const rowOrder = this.viewportRowOrder;
    const visibleRows = this.visibleRows;
    const photoRounds = this.photoRounds();
    const round = (entry: TopicBodyMediaEntry) =>
      photoRounds.get(entry) ?? (visibleRows.has(entry.rowKey) ? 0 : PHOTO_ROUNDS.length + 1);
    const priorityFor = (entry: TopicBodyMediaEntry) =>
      entry.kind === 'nativeSticker' && !visibleRows.has(entry.rowKey) ? PRIORITY_ORDER.prefetch : entry.priorityOrder;
    const canDisplace = (request: TopicBodyMediaEntry, prepared: TopicBodyMediaEntry) =>
      request.priorityOrder === PRIORITY_ORDER.user ||
      (visibleRows.has(request.rowKey) && !visibleRows.has(prepared.rowKey));
    const compare = (left: TopicBodyMediaEntry, right: TopicBodyMediaEntry, promoted = false) => {
      const priority = priorityFor(left) - priorityFor(right);
      if (priority) return priority;
      const leftRunning = promoted || left.state.phase === 'running';
      const rightRunning = promoted || right.state.phase === 'running';
      const leftVisibleRunning = leftRunning && visibleRows.has(left.rowKey);
      const rightVisibleRunning = rightRunning && visibleRows.has(right.rowKey);
      return (
        Number(rightVisibleRunning) - Number(leftVisibleRunning) ||
        round(left) - round(right) ||
        (rowOrder.get(left.rowKey) ?? 0) - (rowOrder.get(right.rowKey) ?? 0) ||
        Number(rightRunning) - Number(leftRunning) ||
        left.sequence - right.sequence
      );
    };

    let ordered = true;
    let stable = afterDisplay;
    let prior: TopicBodyMediaEntry | undefined;
    const candidates: TopicBodyMediaEntry[] = [];
    const preparedStickers: TopicBodyMediaEntry[] = [];
    let stickerWakeAt: number | null = null;
    const canPlaySticker = (entry: TopicBodyMediaEntry) =>
      this.active && !this.paused && (entry.kind === 'stickerWithoutPreview' || visibleRows.has(entry.rowKey));
    const settled = (settleMs: number) => {
      const startAfter = this.lastScrollAt + settleMs;
      if (startAfter <= monotonicNowMs()) return true;
      stickerWakeAt = Math.min(stickerWakeAt ?? startAfter, startAfter);
      return false;
    };
    for (const entry of this.entries.values()) {
      const inWindow = rowOrder.has(entry.rowKey);
      if (entry.state.phase === 'failed') continue;
      // A browser sticker loops for the life of its WebView. Only native frames can wait without playing.
      if (entry.kind === 'stickerAnimation' || entry.kind === 'stickerWithoutPreview') {
        if (!inWindow || !canPlaySticker(entry)) {
          if (entry.state.phase === 'displayed') entry.state = { phase: 'waiting' };
          continue;
        }
        if (entry.kind === 'stickerAnimation' && entry.state.phase === 'waiting' && !settled(SCROLL_SETTLE_MS))
          continue;
      }
      if (entry.state.phase === 'displayed') {
        if (entry.kind !== 'nativeSticker' || (inWindow && canPlaySticker(entry))) continue;
        entry.state = { phase: 'prepared' };
      }
      if (!inWindow) {
        if (entry.state.phase === 'prepared') entry.state = { phase: 'waiting' };
        continue;
      }
      if (entry.state.phase === 'prepared') {
        if (canPlaySticker(entry) && settled(NATIVE_STICKER_SETTLE_MS)) {
          entry.state = { phase: 'displayed' };
          this.displayCount += 1;
        } else preparedStickers.push(entry);
        continue;
      }
      if (!this.active || (this.paused && entry.state.phase !== 'running')) continue;
      if (entry.kind === 'audio' && !visibleRows.has(entry.rowKey)) continue;
      if (ordered && prior) {
        ordered = compare(prior, entry) <= 0;
        // A promotion can move a visible request ahead of an older one.
        stable &&= prior.kind === entry.kind && compare(prior, entry, true) <= 0;
      }
      candidates.push(entry);
      prior = entry;
    }
    if (preparedStickers.length + MAX_IN_FLIGHT_BODY_MEDIA > MAX_WARM_BODY_MEDIA) preparedStickers.sort(compare);
    // A whole visible row can stop at once, even when no new request needs a slot.
    while (preparedStickers.length > MAX_WARM_BODY_MEDIA) preparedStickers.pop()!.state = { phase: 'waiting' };
    const scheduled = new Map<string, TopicBodyMediaEntry>();
    let hasOriginal = false;
    // Ordered candidates can be consumed once. Otherwise select only the next
    // admissible request per slot, retaining registration order on equal priority.
    let cursor = 0;
    while (scheduled.size < MAX_IN_FLIGHT_BODY_MEDIA) {
      // Let visible work displace the last prefetch, without cycling other prefetches through a full window.
      const evict =
        preparedStickers.length + scheduled.size >= MAX_WARM_BODY_MEDIA ? preparedStickers.at(-1) : undefined;
      let best: TopicBodyMediaEntry | undefined;
      for (let i = cursor; i < candidates.length; i++) {
        const entry = candidates[i]!;
        if (best && compare(best, entry) <= 0) continue;
        if ((entry.kind === 'original' && hasOriginal) || scheduled.has(entry.requestIdentity)) continue;
        if (evict && !canDisplace(entry, evict)) continue;
        best = entry;
        if (ordered) {
          cursor = i + 1;
          break;
        }
      }
      if (!best) break;
      if (evict) {
        preparedStickers.pop();
        evict.state = { phase: 'waiting' };
      }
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

  private countDisplayedImage(entry: TopicBodyMediaEntry) {
    if (!this.onDiagnosticFinish || entry.kind === 'audio' || entry.kind === 'video') return;
    this.displayedImageHighWater = Math.max(this.displayedImageHighWater, ++this.displayedImages);
    if (!this.visibleRows.has(entry.rowKey)) {
      this.offscreenImageHighWater = Math.max(this.offscreenImageHighWater, ++this.offscreenImages);
      if (!this.viewportRowOrder.has(entry.rowKey)) {
        this.outsideWindowImageHighWater = Math.max(this.outsideWindowImageHighWater, ++this.outsideWindowImages);
      }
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
      // The fast refill changes only one displayed attachment. All membership and viewport changes invalidate this queue.
      this.countDisplayedImage(displayed);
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
    let warmCount = 0;
    this.displayedImages = 0;
    this.offscreenImages = 0;
    this.outsideWindowImages = 0;
    for (const entry of this.entries.values()) {
      this.publishSnapshot(entry);
      if (entry.state.phase === 'displayed') {
        displayedRows.add(entry.rowKey);
        this.countDisplayedImage(entry);
      } else if (entry.published.admitted) warmCount += 1;
    }
    this.warmHighWater = Math.max(this.warmHighWater, warmCount);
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
        if (
          kind === 'audio' ||
          kind === 'video' ||
          kind === 'stickerAnimation' ||
          kind === 'stickerWithoutPreview' ||
          kind === 'nativeSticker'
        ) {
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
  photoPrefetch?: 'top' | 'bottom';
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
  playbackIdentity?: string;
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
  playbackIdentity,
  photoPrefetch,
  runtimeGeneration,
  visibleRowKeys,
  viewportRowKeys
}: CoordinatorGate & {
  children: ReactNode;
  playbackIdentity?: string;
  diagnosticSession?: TopicBodyMediaDiagnosticSession;
  onDiagnosticFinish?: TopicBodyMediaAggregateReporter;
  onDisplayedRowsChange?: (rows: ReadonlySet<string>) => void;
  runtimeGeneration: number;
}) {
  const createResources = useLatestCallback(() => ({
    playbackIdentity,
    playback: new MediaPlaybackSession(),
    coordinator: new TopicBodyMediaCoordinator(
      { active, paused, photoPrefetch, visibleRowKeys, viewportRowKeys },
      diagnosticSession,
      runtimeGeneration
    )
  }));
  const [resources, setResources] = useState(createResources);
  const { playback, coordinator } = resources;
  if (resources.playbackIdentity !== playbackIdentity) {
    // Row recycling keeps players alive, but they belong to a single media identity.
    setResources({ coordinator, playbackIdentity, playback: new MediaPlaybackSession() });
  }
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
      setResources(createResources());
      return;
    }
    return () => coordinator.dispose();
  }, [coordinator, createResources]);
  useLayoutEffect(
    () => playback.updateGate(active && !paused, !paused, visibleRowKeys),
    [active, paused, playback, visibleRowKeys]
  );
  useLayoutEffect(() => () => playback.dispose(), [playback]);
  useLayoutEffect(() => {
    coordinator.updateGate({ active, paused, photoPrefetch, visibleRowKeys, viewportRowKeys });
  }, [active, coordinator, paused, photoPrefetch, visibleRowKeys, viewportRowKeys]);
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
        <TopicAudioSessionProvider
          active={active}
          onDetachedError={coordinator.failDetachedAudio}
          paused={paused}
          runtimeGeneration={runtimeGeneration}
        >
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

export function useTopicMediaRowVisible(region: 'visible' | 'viewport' = 'visible') {
  const coordinator = useContext(TopicBodyMediaCoordinatorContext);
  const rowKey = useContext(TopicBodyMediaRowContext);
  const subscribe = useCallback(
    (listener: () => void) => coordinator?.subscribeViewport(rowKey, listener) ?? (() => {}),
    [coordinator, rowKey]
  );
  const getSnapshot = useCallback(
    () =>
      region === 'visible' ? (coordinator?.isVisible(rowKey) ?? true) : (coordinator?.inViewport(rowKey) ?? false),
    [coordinator, region, rowKey]
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function TopicViewportOriginalImageBoundary({ children }: { children: ReactNode }) {
  const enabled = useTopicMediaRowVisible('viewport');
  return <OriginalImageUpgradeBoundary enabled={enabled}>{children}</OriginalImageUpgradeBoundary>;
}

export function useTopicBodyMediaFirstRowMarker() {
  const coordinator = useContext(TopicBodyMediaCoordinatorContext);
  return useCallback((elapsedMs: number) => coordinator?.markFirstRowElapsed(elapsedMs), [coordinator]);
}

export function useTopicBodyMediaScroll(phase: 'begin' | 'scroll' | 'end' = 'scroll') {
  const coordinator = useContext(TopicBodyMediaCoordinatorContext);
  return useCallback(() => coordinator?.observeScroll(phase), [coordinator, phase]);
}

export function useTopicHorizontalMediaDrag(identity: string, enabled: boolean) {
  const coordinator = useContext(TopicBodyMediaCoordinatorContext);
  const owner = useMemo(() => ({ coordinator, identity, enabled }), [coordinator, identity, enabled]);
  const current = useRef<typeof owner | null>(null);
  useLayoutEffect(() => {
    if (!coordinator || !enabled) return;
    current.current = owner;
    return () => {
      current.current = null;
      coordinator.svgPlayback.motion('end', owner);
    };
  }, [coordinator, enabled, owner]);
  // A worklet may deliver a callback after FlashList has recycled the row.
  const begin = useCallback(() => {
    if (current.current === owner) coordinator?.observeScroll('begin', owner);
  }, [coordinator, owner]);
  const end = useCallback(() => {
    if (current.current === owner) coordinator?.observeScroll('end', owner);
  }, [coordinator, owner]);
  return { begin, end };
}

export function useTopicSvgPlayback() {
  return useContext(TopicBodyMediaCoordinatorContext)?.svgPlayback;
}

const UNMANAGED_MEDIA_LEASE = {
  ...UNMANAGED_MEDIA_ADMISSION,
  playing: true,
  attachmentKey: 'unmanaged'
} as const;

export function useTopicBodyMediaLease({
  automaticRetry = true,
  bindAudio,
  enabled = true,
  groupPhotoKey,
  kind,
  priority = 'visible',
  requestIdentity
}: {
  automaticRetry?: boolean;
  bindAudio?: (release: () => void) => void;
  enabled?: boolean;
  kind: TopicBodyMediaKind;
  groupPhotoKey?: string;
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
  // Unselected audio cards share the request's retry budget without joining the loading queue.
  const failure = kind === 'audio' && !enabled ? (coordinator?.failureFor(requestIdentity) ?? null) : null;
  const canRetry = !!failure && !!coordinator?.canRetry(requestIdentity);
  const idleSnapshot = useMemo<TopicBodyMediaSnapshot>(
    () => ({
      admitted: false,
      canRetry,
      playing: false,
      attachmentKey: `${key}:attachment:0`,
      attemptId: `${key}:0`,
      failure
    }),
    [canRetry, failure, key]
  );
  const descriptor = useMemo(
    () => ({
      automaticRetry,
      bindAudio,
      coordinator,
      enabled,
      groupPhotoKey,
      key,
      kind,
      priority,
      requestIdentity,
      rowKey
    }),
    [automaticRetry, bindAudio, coordinator, enabled, groupPhotoKey, key, kind, priority, requestIdentity, rowKey]
  );
  const [registeredSnapshot, setRegisteredSnapshot] = useState<{
    descriptor: typeof descriptor;
    registration: { active: boolean } | null;
    snapshot: TopicBodyMediaSnapshot;
  }>(() => ({ descriptor, registration: null, snapshot: idleSnapshot }));
  const snapshot =
    registeredSnapshot.descriptor === descriptor && registeredSnapshot.registration?.active
      ? registeredSnapshot.snapshot
      : idleSnapshot;
  useEffect(() => {
    if (!coordinator || !rowKey || !enabled) return undefined;
    const registration = { active: true };
    const unregister = coordinator.register(descriptor, (nextSnapshot) => {
      if (registration.active) setRegisteredSnapshot({ descriptor, registration, snapshot: nextSnapshot });
    });
    const release = () => {
      if (!registration.active) return;
      registration.active = false;
      unregister();
    };
    descriptor.bindAudio?.(release);
    return release;
  }, [coordinator, descriptor, enabled, rowKey]);
  const { attemptId } = snapshot;
  const actions = useMemo(
    () => ({
      settle: (outcome: TopicBodyMediaOutcome) => coordinator?.settle(key, attemptId, outcome),
      progress: (value: number) => coordinator?.progress(key, attemptId, value),
      retry: () => coordinator?.retry(key, attemptId) ?? false
    }),
    [coordinator, key, attemptId]
  );
  return useMemo(
    () => (coordinator || !enabled ? { ...snapshot, ...actions, rowKey } : UNMANAGED_MEDIA_LEASE),
    [actions, coordinator, enabled, rowKey, snapshot]
  );
}
