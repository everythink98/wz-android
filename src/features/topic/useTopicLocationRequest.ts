import { useCallback, useEffect, useState } from 'react';
import type { ReadResumeOutcome } from '@/domain/session/sessionContracts';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import type {
  ReadingAnchor,
  Reply,
  ReplyLocationTarget,
  ReplyOrder,
  TopicDetail,
  TopicLocationTarget
} from '@/domain/forum/models';
import { resolveTopicLocation } from '@/domain/forum/topicLocation';
import { findReplyLocation } from '@/domain/forum/replyLocation';
import { findReadingResumeReply } from '@/domain/forum/discourseReading';

export type EntryChoice = {
  location?: TopicLocationTarget;
  anchor?: ReadingAnchor;
  baseline?: number;
  highest?: number;
  waitFor?: 'window' | 'viewport';
};

// Object identity distinguishes repeated requests for the same floor. A window
// can be fetched again after eviction without issuing a second scroll.
export type PositionCommand =
  { kind: 'entry' | 'manual'; location: TopicLocationTarget } | { kind: 'order'; filters: string };
export type ReplyLocationRequestOutcome = 'window-ready' | Exclude<ReadResumeOutcome, 'completed'>;
export type LocationRecovery = {
  settle: (outcome: ReadResumeOutcome) => void;
  defer: (present: () => void) => void;
};
type Position = {
  input: string;
  order: ReplyOrder;
  phase: 'choosing' | 'window' | 'viewport' | 'interactive' | 'settled';
  command?: PositionCommand;
  read?: LocationRecovery | 'ready';
  deferred?: () => void;
  anchor?: ReadingAnchor;
  baseline?: number;
  highest?: number;
};

function release({ input, order, baseline, highest }: Position): Position {
  return { input, order, baseline, highest, phase: 'settled' };
}

export function resolveReplyTarget(replies: readonly Reply[], target: ReplyLocationTarget) {
  return (
    findReplyLocation(replies, target) ??
    (target.readingResume ? findReadingResumeReply(replies, target.floor ?? 1) : undefined)
  );
}

export function useTopicLocationRequest({
  input,
  order,
  filters,
  active,
  focused,
  detail,
  choose,
  load,
  clearFilters
}: {
  input: string;
  order: ReplyOrder;
  filters: string;
  active: boolean;
  focused: boolean;
  detail: TopicDetail | null;
  choose: () => EntryChoice | undefined;
  load: (target: ReplyLocationTarget, silent: boolean, recovery: LocationRecovery) => Promise<ReadResumeOutcome>;
  clearFilters: () => void;
}) {
  function enter(choice: EntryChoice | undefined, waitForWindow = false): Position {
    if (!choice) return { input, order, phase: 'choosing' };
    const { location, anchor, baseline, highest, waitFor } = choice;
    const needsWindow = waitForWindow && location?.kind === 'reply';
    return {
      input,
      order,
      anchor,
      baseline,
      highest,
      command: location && { kind: 'entry', location },
      phase: !location ? 'settled' : needsWindow ? 'window' : (waitFor ?? 'interactive')
    };
  }
  const [state, set] = useState(() => enter(choose()));
  const { command, read, phase, deferred } = state;
  if (state.input !== input) {
    // A replacement cannot use a reply from the window still being replaced.
    set(enter(choose(), phase === 'window'));
  } else if (state.order !== order) {
    set({ ...release(state), order, command: { kind: 'order', filters }, phase: 'interactive' });
  } else if (phase === 'choosing') {
    const choice = choose();
    if (choice) set(enter(choice));
  } else if (command?.kind === 'order' && (!active || command.filters !== filters)) {
    set(release(state));
  } else if (!focused && read && read !== 'ready') {
    set({ ...state, read: undefined, deferred: undefined });
  }

  const location = resolveTopicLocation(detail, command?.kind === 'order' ? undefined : command?.location);
  const target = location?.kind === 'reply' ? location.target : undefined;
  const waitingForWindow = phase === 'window' && !!target;
  const cancel = useCallback(() => {
    set((current) => (current.command === command && current.phase !== 'settled' ? release(current) : current));
  }, [command]);
  const onViewportConfirmed = useCallback(() => {
    if (!command || waitingForWindow) return;
    set((current) => {
      if (current.command !== command || current.phase === 'settled') return current;
      return command.kind === 'order' ? release(current) : { ...current, phase: 'settled' };
    });
  }, [command, waitingForWindow]);
  const forgetWindow = useCallback(() => {
    set((current) => (current.read === 'ready' ? { ...current, read: undefined } : current));
  }, []);

  const loadWindow = useLatestCallback(load);
  const run = useCallback(
    async (next: PositionCommand, target: ReplyLocationTarget, silent: boolean) => {
      const request: LocationRecovery = {
        defer(present) {
          set((current) => (current.read === request ? { ...current, deferred: present } : current));
        },
        settle(outcome) {
          set((current) => {
            if (current.read !== request) return current;
            if (outcome !== 'completed') return release(current);
            const nextPhase = current.phase === 'window' ? 'viewport' : current.phase;
            return { ...current, phase: nextPhase, read: 'ready', deferred: undefined };
          });
        }
      };
      set((current) =>
        current.command === next
          ? { ...current, read: request }
          : { ...release(current), command: next, phase: 'interactive', read: request }
      );
      const outcome = await loadWindow(target, silent, request);
      if (outcome !== 'verification-required') request.settle(outcome);
      return outcome;
    },
    [loadWindow]
  );
  const requestReplyLocation = useCallback(
    async (target: ReplyLocationTarget, options?: { silent?: boolean }): Promise<ReplyLocationRequestOutcome> => {
      if (!active || !detail) return 'stale';
      clearFilters();
      // Only the list can confirm that the target entered the viewport.
      const outcome = await run({ kind: 'manual', location: { kind: 'reply', target } }, target, !!options?.silent);
      return outcome === 'completed' ? 'window-ready' : outcome;
    },
    [active, detail, clearFilters, run]
  );
  useEffect(() => {
    if (active && detail && command && target && !read) void run(command, target, true);
  }, [active, command, detail, read, run, target]);
  useEffect(() => {
    if (!active || !deferred) return;
    set((current) => (current.deferred === deferred ? { ...current, deferred: undefined } : current));
    deferred();
  }, [active, deferred]);

  return {
    entry: {
      command: phase === 'settled' ? undefined : command,
      location: phase === 'settled' && target ? undefined : location,
      anchor: phase === 'settled' ? undefined : state.anchor,
      baseline: state.baseline,
      highest: state.highest,
      ready: phase !== 'choosing',
      canResolveTarget: phase !== 'choosing' && !waitingForWindow,
      canShowTopic: phase === 'interactive' || phase === 'settled',
      onViewportConfirmed,
      failed: cancel
    },
    target,
    requestReplyLocation,
    cancel,
    forgetWindow
  };
}
