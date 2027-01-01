import { createRef, useCallback, useEffect, useLayoutEffect, useState, useReducer } from 'react';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { findReadingResumeReply } from '@/domain/forum/discourseReading';
import { findReplyLocation } from '@/domain/forum/replyLocation';
import { replyKey } from '@/domain/forum/feed';
import { resolveTopicLocation } from '@/domain/forum/topicLocation';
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
import { filterTopicReplies } from './model/topicDerivedData';
import type { ReplyFilter } from './model/types';

export type EntryChoice =
  | { location?: TopicLocationTarget; waitFor?: 'window' | 'viewport' }
  | { anchor: ReadingAnchor; waitFor: 'window' | 'viewport' };
export type PositionCommand =
  | { kind: 'manual' | 'entry' | 'receipt'; location: TopicLocationTarget }
  | { kind: 'resume'; location: TopicLocationTarget; anchor: ReadingAnchor }
  | { kind: 'refresh'; location: TopicLocationTarget; anchor: RefreshAnchor }
  | { kind: 'order' };
export type ReplyLocationRequestOutcome = 'window-ready' | Exclude<ReadResumeOutcome, 'completed'>;
export type LocationRecovery = {
  accepts: (reply: Reply) => boolean;
  settle: (outcome: ReadResumeOutcome) => void;
  defer: (present: () => void) => void;
};
type Options = {
  input: { scope: string; entry?: string; reader?: string; confirmed?: boolean };
  session: ReturnType<typeof useTopicReplyView>;
  active: boolean;
  focused: boolean;
  ownsVisit: () => boolean;
  detail: TopicDetail | null;
  replies: readonly Reply[];
  firstWindowReady: boolean;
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
  Pick<EntryChoice, 'waitFor'> & {
    command?: PositionCommand;
    opened?: Extract<TopicLocationTarget, { kind: 'opening' }>;
    phase: 'choose' | 'requested' | 'loading' | 'verifying' | 'positioning' | 'unresolved' | 'finished';
    present?: () => void;
  };
function destination(state: Position) {
  return state.command?.kind === 'order' ? undefined : (state.command?.location ?? state.opened);
}
function finished({ input }: Position): Position {
  return { input, phase: 'finished' };
}
function positionForVisit(saved: Position | undefined, input: Options['input']): Position {
  if (saved && saved.input.entry === input.entry) {
    // A link can briefly have no detail while the authenticated query opens.
    // Discard the retained public target before a newly private detail can start a read.
    if (saved.input.scope === input.scope && saved.input.reader === input.reader) return saved;
    if (
      saved.command?.kind === 'manual' &&
      saved.command.location.kind === 'reply' &&
      input.confirmed &&
      !saved.input.confirmed &&
      input.reader &&
      input.reader === saved.input.reader
    )
      return requeue({ ...saved, input });
    // Account confirmation can supply a new implicit anchor or unblock an
    // outstanding deep link. It cannot replay a consumed route destination.
    if (input.entry && saved.phase !== 'choose' && saved.phase !== 'unresolved' && saved.command?.kind !== 'entry')
      return { input, phase: 'finished' };
  }
  return { input, phase: 'choose' };
}
function requeue(state: Position): Position {
  const { command } = state;
  if (!command || command.kind === 'order' || command.location.kind !== 'reply') return state;
  // A retained destination is a new request after a route or window handoff.
  return { ...state, command: { ...command }, phase: 'requested', present: undefined };
}
function enter(state: Position, choice: EntryChoice, detail: TopicDetail | null, previous?: Position): Position {
  let command: PositionCommand;
  if ('anchor' in choice) {
    const { anchor } = choice;
    const location: TopicLocationTarget =
      anchor.floor <= 1 ? { kind: 'opening' } : { kind: 'reply', target: { floor: anchor.floor, readingResume: true } };
    command = { kind: 'resume', location, anchor };
  } else {
    const location = resolveTopicLocation(detail, choice.location);
    if (!location) return finished(state);
    command = { kind: 'entry', location };
  }
  if (!detail) return state;
  const needsReply = command.location.kind === 'reply';
  const replacingWindow = needsReply && previous?.waitFor === 'window' && previous.phase === 'loading';
  return {
    input: state.input,
    waitFor: replacingWindow ? 'window' : choice.waitFor,
    command,
    phase: needsReply ? 'requested' : 'positioning'
  };
}

// An edit can be undone in the same batch, before another render. Revoke the
// pending operation here, at the event, including a paused scan or verification.
function positionStore(changed: () => void, clearFilters: () => void) {
  // Only the mounted list owns a reading session. A menu can pause sampling
  // while the user is still able to jump from it.
  const readerInteraction = createRef<() => void>();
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
      if (command?.kind === 'manual' || command?.kind === 'entry' || command?.kind === 'receipt') clearFilters();
    }
    current = next;
    changed();
  }
  return {
    readerInteraction,
    interact: () => readerInteraction.current?.(),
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
const ALL_REPLIES: { replyFilter: ReplyFilter; commentQuery: string } = { replyFilter: 'all', commentQuery: '' };

export function useTopicReplyView() {
  const [filters, setFilters] = useState(ALL_REPLIES);
  const [replyOrder, setReplyOrder] = useState<ReplyOrder>('oldest');
  const [debouncedCommentQuery, setDebouncedCommentQuery] = useState('');
  const { commentQuery } = filters;
  useEffect(() => {
    if (commentQuery === debouncedCommentQuery) return;
    const timer = setTimeout(() => setDebouncedCommentQuery(commentQuery), 180);
    return () => clearTimeout(timer);
  }, [commentQuery, debouncedCommentQuery]);

  const [, changed] = useReducer((n: number) => n + 1, 0);
  const [commands] = useState(() => {
    function showAll() {
      setFilters(ALL_REPLIES);
      setDebouncedCommentQuery('');
    }
    const position = positionStore(changed, showAll);
    function changeFilters(change?: Partial<typeof ALL_REPLIES>) {
      position.cancel();
      if (change) setFilters((current) => ({ ...current, ...change }));
      else showAll();
    }
    const view = {
      changeCommentQuery: (commentQuery: string) => changeFilters({ commentQuery }),
      changeReplyFilter: (replyFilter: ReplyFilter) => changeFilters({ replyFilter }),
      clearReplyFilters: () => changeFilters(),
      changeReplyOrder(value: ReplyOrder) {
        position.orderReplies();
        setReplyOrder(value);
      }
    };
    return { position, view };
  });
  return { commands, state: { filters, debouncedCommentQuery, replyOrder } };
}

export function useTopicLocationRequest(options: Options) {
  const { active, focused, detail, input, session, choose, load, ownsVisit } = options;
  const {
    state: view,
    commands: { position: owner }
  } = session;
  const visit = useScopedVisit(active ? input.scope + view.replyOrder : null);
  const saved = owner.get();
  let state = positionForVisit(saved, input);
  if (state.phase === 'choose') {
    const choice = choose();
    if (choice) state = enter(state, choice, detail, saved);
  }
  const { command, phase, waitFor } = state;
  const anchor = command?.kind === 'resume' ? command.anchor : undefined;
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
          owner.set(
            latest.command?.kind === 'entry' || latest.command?.kind === 'resume'
              ? { input, phase: 'unresolved' }
              : finished(latest)
          );
      }
    }
    const result = await load(target, {
      // Keep the user's projection on an implicit resume. Decide on the
      // actual readable successor, before replacing the current window.
      accepts: (reply) =>
        request.command?.kind !== 'resume' ||
        (!!detail &&
          filterTopicReplies({
            ...view.filters,
            source: detail.source,
            topicDetail: detail,
            topicReplies: [reply]
          }).length > 0),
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

  async function jump(to: TopicLocationTarget, kind: 'manual' | 'receipt'): Promise<ReplyLocationRequestOutcome> {
    if (!detail || !ownsVisit()) return 'stale';
    if (kind === 'manual') owner.interact();
    const location = resolveTopicLocation(detail, to)!;
    // A replacement jump must not uncover an unfinished reading entry.
    const next: Position = { input, phase: 'positioning', command: { kind, location }, waitFor: owner.get()?.waitFor };
    if (location.kind === 'reply') {
      if (kind === 'manual') return read(next, location.target);
      // Resolve against the window just published by the write, after React
      // has switched the reader to it. The old render can still show another page.
      next.phase = 'requested';
    }
    owner.set(next);
    return 'window-ready';
  }

  const manual = useCommittedRef(jump);
  const requestLocation = useCallback(
    (to: TopicLocationTarget) => (visit.isCurrent() ? manual.current(to, 'manual') : Promise.resolve('stale' as const)),
    [visit, manual]
  );
  // On re-entry the previous projection may still contain the right key at
  // the wrong index. Only a first mount can start directly before acceptance.
  const accepted = !saved || command === saved.command;
  const ready = phase !== 'choose' && accepted;
  const canResolveTarget =
    ready &&
    (command?.kind !== 'order' || options.firstWindowReady) &&
    (waitFor !== 'window' || phase === 'positioning') &&
    (!anchor || view.filters.commentQuery === view.debouncedCommentQuery);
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
    unresolved: phase === 'unresolved',
    requestLocation,
    locateCreatedReply: (target: ReplyLocationTarget) => void jump({ kind: 'reply', target }, 'receipt'),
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
