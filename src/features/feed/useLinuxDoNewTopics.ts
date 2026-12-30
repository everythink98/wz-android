import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { focusManager, useQueryClient } from '@tanstack/react-query';
import type { Category } from '@/domain/forum/models';
import type { ForumReadPlan } from '@/domain/forum/readPlan';
import { getQueryEntry, projectQueryData } from '@/platform/query/queryEntry';
import type { RequestReadVerification } from '@/forum/readRecovery';
import type { forumQueryKeys } from '@/platform/query/serverState';
import type { ReadGateway } from '@/sources/readGateway';
import { sourceErrorFromUnknown, sourceReadRecoveryOutcome } from '@/sources/sourceErrors';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { subscribeBackground, useScopedVisit, useVisitCallback } from '@/ui/hooks/useScopedVisit';
import { consume, insertBatch, newestTopicIds, removeListed, type Candidates, type FeedData } from './newTopicBatch';
import { followNewTopicFocus } from './newTopicLifecycle';

type FeedEntry = NonNullable<ReturnType<typeof getQueryEntry<FeedData>>>;
type RenewSubscription = (signal: AbortSignal) => Promise<void>;
type TopicVerification = { phase: 'verifying'; snapshot: Candidates; message: string };
type Challenge = { phase: 'blocked'; renew?: RenewSubscription } | TopicVerification;
type Poll = { round: number } & ({ phase: 'listening' } | Challenge);
type Subscription = {
  cursor?: number;
  pending: Candidates;
  // A tap acknowledges the entire count. Only the newest page enters the cached feed.
  acknowledged?: ReadonlySet<string>;
  // A challenge belongs to this list. Only the attempt to resolve it belongs to a visit.
  poll: Poll;
};
type Inbox = Subscription & {
  entry?: FeedEntry;
  catchUp?: AbortSignal;
  refreshing?: { pending: Candidates; round: number };
  attempt: number;
  batch?:
    | { phase: 'requested'; snapshot: Candidates }
    | { phase: 'failed' }
    | TopicVerification
    | { phase: 'renewing'; renew: RenewSubscription };
  highlighted?: Set<string>;
};

function replaySince(state: FeedEntry['state'], category?: string) {
  const page = state.data?.pages[0];
  // A quiet category can have an old head. Include posts published while its request was in flight.
  const newest = Date.parse(page?.items.find((topic) => !topic.pinned)?.createdAt ?? '');
  return !category && Number.isFinite(newest) ? newest : (page?.readStartedAt ?? state.dataUpdatedAt);
}

function removeOlderBacklog(pending: Candidates, since: number) {
  for (const [id, topic] of pending) {
    if (topic.backlog && topic.created < since) pending.delete(id);
  }
}

function acknowledge(state: Inbox, snapshot: Candidates, addedIds?: Set<string>): Inbox {
  const skipped = [...snapshot.keys()].filter((id) => !addedIds?.has(id));
  return {
    ...state,
    pending: consume(state.pending, snapshot),
    // Only the newest page enters the list. Don't replay other acknowledged IDs.
    acknowledged: skipped.length ? new Set([...(state.acknowledged ?? []), ...skipped]) : state.acknowledged,
    highlighted: addedIds ?? state.highlighted
  };
}

function bannerRetry({
  batch,
  poll,
  pending
}: Inbox): { label: string; request: NonNullable<Inbox['batch']> } | undefined {
  if (batch?.phase === 'failed' && pending.size)
    return { label: '新帖加载失败，点击重试', request: { phase: 'requested', snapshot: pending } };
  if (batch || poll.phase === 'listening') return;
  if (poll.phase === 'verifying') return { label: '验证后查看新帖', request: poll };
  if (!pending.size && poll.renew)
    return { label: '验证后接收新帖', request: { phase: 'renewing', renew: poll.renew } };
}

function startSubscription(): Subscription {
  return { pending: new Map(), poll: { phase: 'listening', round: 0 } };
}

// A new challenge invalidates every earlier proof, even if both events are batched
// in one render. An ordinary refresh must not restart a listening subscription.
function transitionPoll(poll: Poll, event: Challenge | { phase: 'readable'; round: number }): Poll {
  if (event.phase !== 'readable') return { ...event, round: poll.round + 1 };
  if (poll.phase === 'listening' || poll.round !== event.round) return poll;
  return { phase: 'listening', round: poll.round };
}

function nextBatch(state: Inbox, batch?: Inbox['batch']): Inbox {
  return { ...state, attempt: state.attempt + 1, batch };
}

export function useLinuxDoNewTopics({
  active,
  paused,
  categories,
  requestReadVerification,
  scope,
  queryKey,
  category,
  plan,
  data,
  busy,
  readGateway,
  notify
}: {
  active: boolean;
  paused: boolean;
  categories: Category[];
  requestReadVerification: RequestReadVerification;
  scope: string;
  queryKey: ReturnType<typeof forumQueryKeys.feed>;
  category?: string;
  plan?: Extract<ForumReadPlan, { state: 'ready' }>;
  data?: FeedData;
  busy: boolean;
  readGateway: Pick<ReadGateway, 'watchLinuxDoNewTopics' | 'getLinuxDoNewTopics'>;
  notify: (message: string) => void;
}) {
  const queryClient = useQueryClient();
  const focused = useSyncExternalStore(focusManager.subscribe, () => focusManager.isFocused());
  const { watchLinuxDoNewTopics, getLinuxDoNewTopics } = readGateway;
  const currentScope = plan && data?.pages.length ? scope : null;
  const visit = useScopedVisit(active && focused ? currentScope : null);
  // Resume only the same cached list. Replacing the query (including an account
  // change) also drops the subscription. Clicks and highlights belong to one visit.
  const entry = currentScope ? getQueryEntry<FeedData>(queryClient, queryKey) : undefined;
  const [subscriptions] = useState(() => new WeakMap<FeedEntry, Subscription>());
  const [inbox, setInbox] = useState<Inbox>(() => ({ entry, attempt: 0, ...startSubscription() }));
  const { attempt, batch, highlighted, poll } = inbox;
  const { round, phase } = poll;
  const report = useLatestCallback(notify);
  const verify = useLatestCallback(requestReadVerification);
  const parentCategory = useLatestCallback(
    (id: string) => categories.find((c) => c.source === 'linuxdo' && c.id === id)?.parentId
  );
  const count = inbox.pending.size;
  const merging = count > 0 && Boolean(inbox.catchUp && !inbox.catchUp.aborted);
  const retry = bannerRetry(inbox);
  if (inbox.entry !== entry) {
    const saved = entry && subscriptions.get(entry);
    setInbox({ entry, attempt: attempt + 1, ...(saved ?? startSubscription()) });
  } else if (batch && (!visit.scope || busy)) {
    setInbox(nextBatch(inbox));
  }

  useLayoutEffect(() => {
    const { entry, pending, acknowledged, cursor, poll } = inbox;
    if (entry) subscriptions.set(entry, { pending, acknowledged, cursor, poll });
  }, [inbox, subscriptions]);

  // The account document belongs to the active feed, even while another
  // category's first page is loading. Each /new cursor still belongs to its list.
  const sessionScope = active && !paused && plan?.lane === 'authenticated' ? plan.cacheScope : null;
  const sessionSignal = useRef<AbortSignal | undefined>(undefined);
  useLayoutEffect(() => {
    if (!sessionScope) return;
    const owner = new AbortController();
    sessionSignal.current = owner.signal;
    return () => {
      sessionSignal.current = undefined;
      owner.abort();
    };
  }, [sessionScope, watchLinuxDoNewTopics]);

  useLayoutEffect(() => {
    if (phase !== 'listening' || paused || !active || !plan || !entry) return;
    return followNewTopicFocus((watch) => {
      const cursor = subscriptions.get(entry)?.cursor;
      // Combine publications heard in the background with the immediate resume response.
      // This belongs to a single poll, never to a replacement list or a later visit.
      if (cursor !== undefined)
        setInbox((state) => (state.entry === entry ? { ...state, catchUp: watch.signal } : state));
      const onCaughtUp = () => {
        if (watch.signal.aborted) return;
        setInbox((state) => {
          if (state.catchUp !== watch.signal) return state;
          return { ...state, catchUp: undefined };
        });
      };
      watchLinuxDoNewTopics(
        {
          category,
          parentCategory,
          ...watch,
          sessionSignal: sessionSignal.current,
          cursor,
          onCaughtUp,
          since: replaySince(entry.state, category),
          onBlocked(renew) {
            if (watch.signal.aborted) return;
            // Only a successful first-page refresh or explicit renewal can resume this poll.
            setInbox((state) =>
              state.entry === entry && state.poll.phase === 'listening' && state.poll.round === round
                ? nextBatch({
                    ...state,
                    catchUp: undefined,
                    poll: transitionPoll(state.poll, { phase: 'blocked', renew })
                  })
                : state
            );
          },
          onTopics(topics, next) {
            if (watch.signal.aborted || watch.backgroundWindow() === 'expired') return;
            const feed = queryClient.getQueryData<FeedData>(queryKey);
            if (!feed) return;
            const state = entry.state;
            setInbox((current) => {
              if (current.entry !== entry || current.poll.phase !== 'listening' || current.poll.round !== round)
                return current;
              if (!topics.length) return current.cursor === next ? current : { ...current, cursor: next };
              const arrivals: Candidates = new Map();
              const since = replaySince(state, category);
              for (const topic of topics) {
                if (current.pending.has(topic.id) || current.acknowledged?.has(topic.id)) continue;
                const created = Date.parse(topic.createdAt);
                // A saved cursor can also replay old publications. Live messages may arrive out of order.
                if (topic.backlog && created < since) continue;
                arrivals.set(topic.id, { created, backlog: !!topic.backlog });
              }
              removeListed(arrivals, feed);
              if (!arrivals.size) return current.cursor === next ? current : { ...current, cursor: next };
              const pending = new Map(current.pending);
              for (const [id, candidate] of arrivals) pending.set(id, candidate);
              return { ...current, pending, cursor: next };
            });
          }
        },
        plan
      );
    });
  }, [
    active,
    paused,
    phase,
    round,
    category,
    entry,
    parentCategory,
    plan,
    queryClient,
    queryKey,
    subscriptions,
    watchLinuxDoNewTopics
  ]);

  useLayoutEffect(() => {
    if (!entry) return;
    // Manual refresh and refetch after invalidation commit through the same query. Neither
    // pagination nor a local banner insertion proves that the first page was readable.
    // Capture in the same update queue as onBlocked and onTopics, even if React
    // has not committed their updates when the query starts.
    const begin = () =>
      setInbox((state) =>
        state.entry === entry ? { ...state, refreshing: { pending: state.pending, round: state.poll.round } } : state
      );
    if (entry.state.fetchStatus !== 'idle' && !entry.state.fetchMeta?.fetchMore) begin();
    return queryClient.getQueryCache().subscribe((event) => {
      if (event.type !== 'updated' || event.query !== entry) return;
      if (event.action.type === 'error' || (event.action.type === 'setState' && entry.state.fetchStatus === 'idle')) {
        setInbox((state) => (state.entry === entry && state.refreshing ? { ...state, refreshing: undefined } : state));
        return;
      }
      if (entry.state.fetchMeta?.fetchMore) return;
      if (event.action.type === 'fetch') return begin();
      if (event.action.type !== 'success' || event.action.manual) return;
      const since = replaySince(entry.state, category);
      const refreshed = entry.state.data;
      setInbox((state) => {
        if (state.entry !== entry || !state.refreshing) return state;
        const pending = consume(state.pending, state.refreshing.pending);
        removeOlderBacklog(pending, since);
        if (refreshed) removeListed(pending, refreshed);
        // Invalidate the saved resume point, without interrupting a live long poll.
        return {
          ...state,
          pending,
          refreshing: undefined,
          acknowledged: undefined,
          cursor: undefined,
          poll: transitionPoll(state.poll, { phase: 'readable', round: state.refreshing.round })
        };
      });
    });
  }, [category, entry, queryClient]);

  useLayoutEffect(() => {
    if (!data || !entry) return;
    setInbox((current) => {
      if (current.entry !== entry || !current.pending.size) return current;
      const pending = new Map(current.pending);
      removeListed(pending, data);
      return pending.size === current.pending.size ? current : { ...current, pending };
    });
  }, [data, entry]);

  const onPress = useVisitCallback(visit, () => {
    if (
      merging ||
      busy ||
      paused ||
      !focusManager.isFocused() ||
      !entry ||
      entry.state.data !== data ||
      !data ||
      entry !== getQueryEntry(queryClient, queryKey) ||
      entry.state.fetchStatus !== 'idle'
    )
      return;
    if (batch && batch.phase !== 'failed') return;
    // Retain the exact snapshot that the reader saw. A new event can arrive
    // before the tap commits or while the page is being read.
    const request = retry?.request ?? (count ? { phase: 'requested' as const, snapshot: inbox.pending } : undefined);
    if (!request) return;
    setInbox((state) =>
      state.entry === entry && state.attempt === attempt && state.poll.round === round && state.poll.phase === phase
        ? nextBatch(state, request)
        : state
    );
  });
  useLayoutEffect(() => {
    if (!batch || batch.phase === 'failed' || !plan || !entry || !visit.scope) return;
    const query = entry;
    const controller = new AbortController();
    const { signal } = controller;
    const current = () =>
      !signal.aborted &&
      visit.isCurrent() &&
      focusManager.isFocused() &&
      query === getQueryEntry(queryClient, queryKey) &&
      query.state.fetchStatus === 'idle';
    const fail = () => {
      if (signal.aborted) return;
      setInbox((state) => {
        if (state.attempt !== attempt) return state;
        return nextBatch(state, batch.phase !== 'renewing' && state.pending.size ? { phase: 'failed' } : undefined);
      });
    };
    const cancel = () => {
      if (signal.aborted) return;
      setInbox((state) => (state.attempt === attempt ? nextBatch(state) : state));
      controller.abort();
    };
    const read = async () => {
      if (batch.phase === 'renewing') {
        await batch.renew(signal);
        if (!current()) return false;
        setInbox((state) =>
          state.attempt === attempt
            ? nextBatch({ ...state, poll: transitionPoll(state.poll, { phase: 'readable', round }) })
            : state
        );
        return true;
      }
      const { items } = await getLinuxDoNewTopics({ ids: newestTopicIds(batch.snapshot), category, signal }, plan);
      if (!current()) return false;
      const latest = query.state.data;
      if (!latest) return false;
      const { data: updated, addedIds } = insertBatch(latest, items);
      if (addedIds) projectQueryData(queryClient, queryKey, () => updated);
      else report('这批新帖在当前列表中没有可添加的内容');
      setInbox((state) => {
        if (state.attempt !== attempt) return state;
        const confirmed = acknowledge(state, batch.snapshot, addedIds);
        // Reading a page does not renew a blocked MessageBus subscription.
        return nextBatch({
          ...confirmed,
          poll: state.poll.phase === 'verifying' ? transitionPoll(state.poll, { phase: 'readable', round }) : state.poll
        });
      });

      return true;
    };
    const openVerification = async (message: string) => {
      let phase: 'waiting' | 'resuming' = 'waiting';
      const opened = await verify('linuxdo', message, {
        queryKey: [...queryKey, 'new-topics'],
        plans: [plan],
        explicit: true,
        isCurrent: current,
        cancel,
        resume: async (resumeSignal) => {
          if (phase !== 'waiting') return 'stale';
          if (!current() || resumeSignal?.aborted) {
            cancel();
            return 'stale';
          }
          phase = 'resuming';
          resumeSignal?.addEventListener('abort', cancel, { once: true });
          try {
            return (await read()) ? 'completed' : 'stale';
          } catch (error) {
            const outcome = current() ? sourceReadRecoveryOutcome('linuxdo', error) : 'stale';
            if (outcome === 'verification-required') phase = 'waiting';
            else fail();
            return outcome;
          } finally {
            resumeSignal?.removeEventListener('abort', cancel);
          }
        }
      });
      if (!opened) cancel();
    };
    const load = async () => {
      if (batch.phase === 'renewing') return openVerification('请完成 Linux Do 验证后继续接收新帖');
      if (batch.phase === 'verifying') return openVerification(batch.message);
      try {
        if (!(await read())) fail();
      } catch (error) {
        if (!current()) return fail();
        const cause = sourceErrorFromUnknown('linuxdo', error);
        if (cause.kind !== 'verification-required') {
          report('新帖加载失败，请点击横幅重试');
          return fail();
        }
        const verification: TopicVerification = {
          phase: 'verifying',
          snapshot: batch.snapshot,
          message: cause.message
        };
        setInbox((state) =>
          state.attempt === attempt
            ? nextBatch({ ...state, poll: transitionPoll(state.poll, verification) }, verification)
            : state
        );
      }
    };
    // A background round trip or an entire refresh can fit between two commits.
    // Invalidate this attempt at the event, before a late reply can update the list.
    const stopFocus = subscribeBackground(cancel);
    const stopQuery = queryClient.getQueryCache().subscribe((event) => {
      if (event.type === 'updated' && event.query === query && event.action.type === 'fetch') cancel();
    });
    void load().catch(cancel);
    return () => {
      stopFocus();
      stopQuery();
      controller.abort();
    };
  }, [attempt, round, batch, category, entry, getLinuxDoNewTopics, plan, queryClient, queryKey, report, verify, visit]);
  useEffect(() => {
    if (!highlighted) return;
    const timer = setTimeout(
      () => setInbox((state) => (state.highlighted === highlighted ? { ...state, highlighted: undefined } : state)),
      1800
    );
    return () => clearTimeout(timer);
  }, [highlighted]);
  // Pausing a list stops its reads but must not remove an existing header above the reader.
  const loading =
    merging || batch?.phase === 'requested' || batch?.phase === 'renewing' || batch?.phase === 'verifying';
  const newTopics =
    entry && (count || retry || loading || highlighted)
      ? {
          count,
          retryLabel: retry?.label,
          loading,
          disabled: !visit.scope || paused,
          onPress,
          highlighted
        }
      : undefined;
  const canResume = Boolean(
    entry &&
    inbox.entry === entry &&
    plan &&
    !paused &&
    poll.phase === 'listening' &&
    (inbox.cursor !== undefined || inbox.pending.size)
  );
  return { newTopics, canResume };
}
