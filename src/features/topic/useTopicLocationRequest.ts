import { useCallback, useEffect, useLayoutEffect, useState, useReducer } from 'react';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { findReadingResumeReply } from '@/domain/forum/discourseReading';
import { findReplyLocation } from '@/domain/forum/replyLocation';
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
  waitFor?: 'window' | 'viewport';
};
export type PositionCommand =
  | { kind: 'manual' | 'entry'; location: TopicLocationTarget }
  | { kind: 'refresh'; location: TopicLocationTarget; anchor: RefreshAnchor }
  | { kind: 'order' };
export type ReplyLocationRequestOutcome = 'window-ready' | Exclude<ReadResumeOutcome, 'completed'>;
export type LocationRecovery = { settle: (outcome: ReadResumeOutcome) => void; defer: (present: () => void) => void };
type Options = {
  input: string;
  order: ReplyOrder;
  owner: ReturnType<typeof useTopicPositionOwner>;
  active: boolean;
  focused: boolean;
  ownsVisit: () => boolean;
  detail: TopicDetail | null;
  replies: readonly Reply[];
  choose: () => EntryChoice | undefined;
  load: (target: ReplyLocationTarget, recovery: LocationRecovery) => Promise<ReadResumeOutcome>;
};

// A cache miss cannot prove a resume floor disappeared. Only the requested
// window may choose the next readable row. Explicit jumps always require an exact hit.
export function resolveReplyTarget(replies: readonly Reply[], target: ReplyLocationTarget, from: 'cache' | 'window') {
  const { floor, commentId } = target;
  if (target.readingResume && floor != null) {
    if (from === 'cache' && !replies.some((row) => row.floor === floor)) return;
    return findReadingResumeReply(replies, floor);
  }
  const id = commentId ?? floor;
  if (id !== undefined && Number.isSafeInteger(id) && id > 0) return findReplyLocation(replies, target);
}

type Position = Pick<Options, 'input'> &
  Pick<EntryChoice, 'anchor' | 'waitFor'> & {
    command?: PositionCommand;
    opened?: Extract<TopicLocationTarget, { kind: 'opening' }>;
    phase: 'choose' | 'requested' | 'loading' | 'verifying' | 'positioning' | 'finished';
    present?: () => void;
  };
function destination(state: Position) {
  return state.command?.kind === 'order' ? undefined : (state.command?.location ?? state.opened);
}
function finished({ input }: Position): Position {
  return { input, phase: 'finished' };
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

// An edit can be undone in the same batch, before another render. Revoke the
// pending operation here, at the event, including a paused scan or verification.
function positionStore(changed: () => void, clearFilters: () => void) {
  let current: Position | undefined;
  let read: { stop?: () => void; choice?: { dismiss: () => void; proceed: () => void } } | undefined;
  function retirePositionRead(abort: boolean) {
    if (!read?.stop) return;
    const { stop, choice } = read;
    read = undefined;
    choice?.dismiss();
    if (abort) stop();
  }
  function set(next: Position) {
    if (current === next) return;
    const { command } = next;
    if (command !== current?.command || current?.input !== next.input) {
      // A new jump to the same floor can still reuse the in-flight query.
      retirePositionRead(false);
      if ((command?.kind === 'manual' || command?.kind === 'entry') && !next.anchor) clearFilters();
    }
    current = next;
    changed();
  }
  return {
    get: () => current,
    set,
    cancel() {
      retirePositionRead(true);
      if (current && current.phase !== 'finished') set(finished(current));
    },
    orderReplies() {
      retirePositionRead(true);
      if (current) set({ ...finished(current), phase: 'positioning', command: { kind: 'order' } });
    },
    // Paging and ordinary refresh supersede older reads, but are not
    // themselves positioning operations. Dragging must leave them alone.
    beginRead(stop?: () => void) {
      read?.choice?.dismiss();
      const request = { stop };
      read = request;
      return () => read === request;
    },
    get continueReplySearch() {
      return read?.choice?.proceed;
    },
    waitForContinuation(owns: () => boolean, signal?: AbortSignal): Promise<boolean> {
      const request = read;
      if (!request || !owns()) return Promise.resolve(false);
      return new Promise((resolve) => {
        const dismiss = () => finish(false);
        const finish = (accepted: boolean) => {
          if (request.choice?.dismiss !== dismiss) return;
          signal?.removeEventListener('abort', dismiss);
          request.choice = undefined;
          changed();
          resolve(accepted && owns());
        };
        request.choice = { dismiss, proceed: () => finish(true) };
        signal?.addEventListener('abort', dismiss, { once: true });
        changed();
      });
    }
  };
}
export function useTopicPositionOwner(clearFilters: () => void) {
  const [, changed] = useReducer((n: number) => n + 1, 0);
  return useState(() => positionStore(changed, clearFilters))[0];
}

export function useTopicLocationRequest(options: Options) {
  const { active, focused, detail, input, order, owner, choose, load, ownsVisit } = options;
  const visit = useScopedVisit(active ? input + order : null);
  const saved = owner.get();
  let state: Position = saved?.input === input ? saved : { input, phase: 'choose' };
  if (state.phase === 'choose') {
    const choice = choose();
    if (choice && (detail || !choice.location)) {
      const { location, ...rest } = choice;
      if (saved?.waitFor === 'window' && saved.phase === 'loading' && location?.kind === 'reply')
        rest.waitFor = 'window';
      state = start({ ...state, ...rest }, 'entry', resolveTopicLocation(detail, location));
    }
  }
  const { command, anchor, phase, waitFor } = state;
  const location = destination(state);
  const target = location?.kind === 'reply' ? location.target : undefined;
  const ownsPosition = () => visit.isCurrent() && owner.get()?.command === command;

  const finish = useCallback(
    (confirmed = false) => {
      const current = owner.get();
      if (!current || current.command !== command || current.phase === 'finished') return;
      owner.set({ ...finished(current), opened: confirmed && location?.kind === 'opening' ? location : undefined });
    },
    [command, owner, location]
  );
  const forgetWindow = useCallback(() => {
    const current = owner.get();
    if (current?.phase === 'positioning') owner.set(requeue(current));
  }, [owner]);

  async function read(request: Position, target: ReplyLocationTarget): Promise<ReplyLocationRequestOutcome> {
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
    const result = await load(target, {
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
      void read(state, target);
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

  async function requestReplyLocation(target: ReplyLocationTarget): Promise<ReplyLocationRequestOutcome> {
    if (!detail || !visit.isCurrent() || !ownsVisit()) return 'stale';
    const location = topicLocationForReply(detail.source, target, detail);
    const next = start(finished(state), 'manual', location);
    if (location.kind === 'reply') return read(next, location.target);
    owner.set(next);
    return 'window-ready';
  }

  const manual = useCommittedRef(requestReplyLocation);
  const request = useCallback(
    (target: ReplyLocationTarget) => (visit.isCurrent() ? manual.current(target) : Promise.resolve('stale' as const)),
    [visit, manual]
  );
  // On re-entry the previous projection may still contain the right key at
  // the wrong index. Only a first mount can start directly before acceptance.
  const accepted = !saved || command === saved.command;
  const ready = phase !== 'choose' && accepted;
  const canResolveTarget = ready && (waitFor !== 'window' || phase === 'positioning');
  // Only a confirmed resume window can tell us which row replaces a missing floor.
  const match = canResolveTarget && target && resolveReplyTarget(options.replies, target, 'window');
  return {
    entry: {
      command: accepted ? command : undefined,
      location,
      anchor,
      ready,
      canResolveTarget,
      ownsPosition,
      targetReplyKey: match ? replyKey(match) : undefined,
      canShowTopic: ready && (!waitFor || phase === 'finished'),
      onViewportConfirmed: () => finish(true),
      failed: () => finish()
    },
    target,
    requestReplyLocation: request,
    restoreRefreshPosition(anchor: RefreshAnchor) {
      const current = owner.get();
      if (!current || !visit.isCurrent() || !ownsVisit()) return;
      const { commentId, floor } = anchor;
      owner.set({
        ...finished(current),
        phase: 'positioning',
        command: { kind: 'refresh', location: { kind: 'reply', target: { commentId, floor } }, anchor }
      });
    },
    cancel: owner.cancel,
    forgetWindow
  };
}
