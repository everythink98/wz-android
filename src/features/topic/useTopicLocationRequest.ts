import { useCallback, useEffect, useLayoutEffect, useState, useReducer } from 'react';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { findReadingResumeReply } from '@/domain/forum/discourseReading';
import { replyKey } from '@/domain/forum/feed';
import { resolveTopicLocation, topicLocationForReply } from '@/domain/forum/topicLocation';
import type { ReadResumeOutcome } from '@/domain/session/sessionContracts';
import type {
  ReadingAnchor,
  Reply,
  ReplyLocationTarget,
  ReplyOrder,
  TopicDetail,
  TopicLocationTarget
} from '@/domain/forum/models';
import { useScopedVisit } from '@/ui/hooks/useScopedVisit';
import type { RefreshAnchor } from './model/replyPagination';

export type EntryChoice = {
  location?: TopicLocationTarget;
  anchor?: ReadingAnchor;
  baseline?: number;
  highest?: number;
  waitFor?: 'window' | 'viewport';
};
export type PositionCommand =
  | { kind: 'manual' | 'entry'; location: TopicLocationTarget }
  | { kind: 'refresh'; location: TopicLocationTarget; anchor: RefreshAnchor; filters: string }
  | { kind: 'order'; filters: string };
export type ReplyLocationRequestOutcome = 'window-ready' | Exclude<ReadResumeOutcome, 'completed'>;
export type LocationRecovery = { settle: (outcome: ReadResumeOutcome) => void; defer: (present: () => void) => void };
type Options = {
  input: string;
  order: ReplyOrder;
  filters: string;
  active: boolean;
  focused: boolean;
  ownsVisit: () => boolean;
  detail: TopicDetail | null;
  replies: readonly Reply[];
  choose: () => EntryChoice | undefined;
  load: (target: ReplyLocationTarget, silent: boolean, recovery: LocationRecovery) => Promise<ReadResumeOutcome>;
  clearFilters: () => void;
};

function positive(n: number | undefined): n is number {
  return n !== undefined && Number.isSafeInteger(n) && n > 0;
}

export function resolveReplyTarget(replies: readonly Reply[], target: ReplyLocationTarget) {
  const { commentId, floor, readingResume, expectedAuthorUsername } = target;
  if (readingResume && floor != null) return findReadingResumeReply(replies, floor);
  if (!positive(commentId) && !positive(floor)) return;
  const hits = replies.filter((row) => (commentId != null ? row.commentId === commentId : row.floor === floor));
  if (hits.length !== 1) return;
  const [reply] = hits;
  if (reply.replyLocationConflict === 'identity' || (commentId == null && reply.replyLocationConflict === 'floor'))
    return;
  if (expectedAuthorUsername && reply.author.toLowerCase() !== expectedAuthorUsername.toLowerCase()) return;
  return reply;
}
export function cachedReplyTarget(replies: readonly Reply[], target: ReplyLocationTarget) {
  if (target.readingResume && !replies.some((row) => row.floor === target.floor)) return;
  return resolveReplyTarget(replies, target);
}

type Position = Pick<Options, 'input' | 'order'> &
  Pick<EntryChoice, 'baseline' | 'highest' | 'anchor' | 'waitFor'> & {
    command?: PositionCommand;
    opened?: Extract<TopicLocationTarget, { kind: 'opening' }>;
    phase: 'choose' | 'requested' | 'loading' | 'verifying' | 'positioning' | 'finished';
    present?: () => void;
  };
function destination(state: Position) {
  return state.command?.kind === 'order' ? undefined : (state.command?.location ?? state.opened);
}
function finished({ input, order, baseline, highest }: Position): Position {
  return { input, order, baseline, highest, phase: 'finished' };
}
function requeue(state: Position): Position {
  const { command } = state;
  if (!command || command.kind === 'order' || command.location.kind !== 'reply') return state;
  // A retained destination is a new request after a route or window handoff.
  return { ...state, command: { ...command }, phase: 'requested', present: undefined };
}
function start(state: Position, kind: 'manual' | 'entry', location?: TopicLocationTarget): Position {
  if (!location) return finished(state);
  return { ...state, command: { kind, location }, phase: location.kind === 'reply' ? 'requested' : 'positioning' };
}

// Each list acknowledgment and read completion carries the command instance that issued it.
function positionStore(changed: () => void) {
  let current: Position | undefined;
  return {
    get: () => current,
    set(next: Position) {
      if (current === next) return;
      current = next;
      changed();
    }
  };
}
export function useTopicLocationRequest(options: Options) {
  const { active, focused, detail, input, order, filters, choose, load, ownsVisit, clearFilters } = options;
  const visit = useScopedVisit(active ? input + order : null);
  const [, changed] = useReducer((n: number) => n + 1, 0);
  const [owner] = useState(() => positionStore(changed));
  const saved = owner.get();
  let state: Position = saved?.input === input ? saved : { input, order, phase: 'choose' };
  if (state.order !== order)
    state = { ...finished(state), order, phase: 'positioning', command: { kind: 'order', filters } };
  if (state.command && 'filters' in state.command && state.command.filters !== filters) state = finished(state);
  if (state.phase === 'choose') {
    const choice = choose();
    if (choice && (detail || !choice.location)) {
      const { location, ...rest } = choice;
      if (saved?.waitFor === 'window' && saved.phase === 'loading' && location?.kind === 'reply')
        rest.waitFor = 'window';
      state = start({ ...state, ...rest }, 'entry', resolveTopicLocation(detail, location));
    }
  }
  const { command, anchor, baseline, highest, phase, waitFor } = state;
  const location = destination(state);
  const target = location?.kind === 'reply' ? location.target : undefined;

  const finish = useCallback(() => {
    const current = owner.get();
    if (current?.command === command && current && current.phase !== 'finished') owner.set(finished(current));
  }, [command, owner]);
  const confirm = useCallback(() => {
    const current = owner.get();
    if (!current || !command || current.command !== command) return;
    owner.set({ ...finished(current), opened: location?.kind === 'opening' ? location : undefined });
  }, [command, owner, location]);
  const forgetWindow = useCallback(() => {
    const current = owner.get();
    if (current && current.phase !== 'requested') owner.set(requeue(current));
  }, [owner]);

  async function read(
    request: Position,
    target: ReplyLocationTarget,
    silent: boolean
  ): Promise<ReplyLocationRequestOutcome> {
    const pending: Position = { ...request, phase: 'loading' };
    owner.set(pending);
    function settle(outcome: ReadResumeOutcome) {
      const latest = owner.get();
      if (!latest || latest.command !== pending.command || latest.phase === 'positioning') return;
      switch (outcome) {
        case 'completed':
          owner.set({ ...pending, phase: 'positioning' });
          break;
        case 'verification-required':
          owner.set({ ...latest, phase: 'verifying' });
          break;
        default:
          owner.set(finished(latest));
      }
    }
    const result = await load(target, silent, {
      settle,
      defer(present) {
        const current = owner.get();
        if (current === pending || (current?.command === pending.command && current?.phase === 'verifying'))
          owner.set({ ...pending, phase: 'verifying', present });
      }
    });
    if (owner.get()?.command !== pending.command) return 'stale';
    if (owner.get() === pending) settle(result);
    return result === 'completed' ? 'window-ready' : result;
  }

  useLayoutEffect(() => {
    if (owner.get() !== saved) return;
    if (!focused && (phase === 'loading' || phase === 'verifying')) {
      owner.set(requeue(state));
    } else if (focused && active && detail && target && phase === 'requested') {
      void read(state, target, true);
    } else owner.set(state);
  });
  const present = active && phase === 'verifying' ? state.present : undefined;
  useEffect(() => {
    if (!present) return;
    const current = owner.get();
    if (current?.phase !== 'verifying' || current.command !== command || current.present !== present) return;
    owner.set({ ...current, present: undefined });
    present();
  }, [owner, command, present]);

  async function requestReplyLocation(
    target: ReplyLocationTarget,
    { silent = false } = {}
  ): Promise<ReplyLocationRequestOutcome> {
    if (!detail || !visit.isCurrent() || !ownsVisit()) return 'stale';
    const location = topicLocationForReply(detail.source, target, detail);
    clearFilters();
    const next = start(finished(state), 'manual', location);
    if (location.kind === 'reply') return read(next, location.target, silent);
    owner.set(next);
    return 'window-ready';
  }

  const manual = useCommittedRef(requestReplyLocation);
  const request = useCallback(
    (...args: Parameters<typeof requestReplyLocation>) =>
      visit.isCurrent() ? manual.current(...args) : Promise.resolve('stale' as const),
    [visit, manual]
  );
  const resolvingTarget = !!target && phase !== 'positioning';
  const ready = phase !== 'choose';
  const canResolveTarget = ready && (!resolvingTarget || waitFor !== 'window');
  // Only a confirmed resume window can tell us which row replaces a missing floor.
  const match = canResolveTarget && target && resolveReplyTarget(options.replies, target);
  return {
    entry: {
      command,
      location,
      anchor,
      baseline,
      highest,
      ready,
      canResolveTarget,
      targetReplyKey: match ? replyKey(match) : undefined,
      canShowTopic: ready && (!waitFor || phase === 'finished'),
      onViewportConfirmed: confirm,
      failed: finish
    },
    target,
    resolvingTarget,
    requestReplyLocation: request,
    restoreRefreshPosition(anchor: RefreshAnchor) {
      const current = owner.get();
      if (!current || !visit.isCurrent() || !ownsVisit()) return;
      const { commentId, floor } = anchor;
      owner.set({
        ...finished(current),
        phase: 'positioning',
        command: { kind: 'refresh', location: { kind: 'reply', target: { commentId, floor } }, anchor, filters }
      });
    },
    cancel: finish,
    forgetWindow
  };
}
