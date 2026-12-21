import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { focusManager, useQueryClient, type InfiniteData } from '@tanstack/react-query';
import { LINUX_DO_FEED_PAGE_SIZE, LINUX_DO_NEW_TOPIC_LIMIT } from '@/domain/forum/feedOptions';
import type { Category, FeedResponse, Topic } from '@/domain/forum/models';
import type { ForumReadPlan } from '@/domain/forum/readPlan';
import { waitForNextRequest } from '@/platform/network/request';
import { getQueryEntry, projectQueryData } from '@/platform/query/queryEntry';
import type { ReadRecovery } from '@/platform/query/readRecovery';
import type { forumQueryKeys } from '@/platform/query/serverState';
import type { ReadGateway } from '@/sources/readGateway';
import { sourceErrorFromUnknown, sourceReadRecoveryOutcome } from '@/sources/sourceErrors';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { useScopedVisit, useVisitCallback } from '@/ui/hooks/useScopedVisit';
import { followNewTopicFocus } from './newTopicLifecycle';

export type FeedPageTiming = { readStartedAt?: number };
type FeedData = InfiniteData<FeedResponse & FeedPageTiming>;
type FeedEntry = NonNullable<ReturnType<typeof getQueryEntry<FeedData>>>;
type Candidates = Map<string, { created: number; backlog: boolean; topic?: Topic }>;
type RenewSubscription = (signal: AbortSignal) => Promise<void>;
type TopicVerification = { phase: 'verifying'; ids: string[]; message: string };
type Challenge = { phase: 'blocked'; renew?: RenewSubscription } | TopicVerification;
type Poll = { round: number } & ({ phase: 'listening' } | Challenge);
type Subscription = {
  cursor?: number;
  pending: Candidates;
  // A challenge belongs to this list. Only the attempt to resolve it belongs to a visit.
  poll: Poll;
};
type Inbox = Subscription & {
  entry?: FeedEntry;
  refreshing?: { pending: Candidates; round: number };
  attempt: number;
  batch?:
    | { phase: 'checking' | 'requested' | 'failed'; ids: string[] }
    | TopicVerification
    | { phase: 'renewing'; renew: RenewSubscription };
  highlighted?: Set<string>;
};

function replaySince(entry: FeedEntry, category?: string) {
  const page = entry.state.data?.pages[0];
  // A quiet category can have an old head. Include posts published while its request was in flight.
  const newest = Date.parse(page?.items.find((topic) => !topic.pinned)?.createdAt ?? '');
  return !category && Number.isFinite(newest) ? newest : (page?.readStartedAt ?? entry.state.dataUpdatedAt);
}

function removeOlderBacklog(pending: Candidates, since: number) {
  for (const [id, topic] of pending) {
    if (topic.backlog && topic.created < since) pending.delete(id);
  }
}

function removeListed(pending: Candidates, data: FeedData) {
  for (const page of data.pages) {
    for (const topic of page.items) pending.delete(topic.id);
  }
}

function newestTopics(topics: Topic[]) {
  return topics.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).slice(0, LINUX_DO_FEED_PAGE_SIZE);
}

function recentCandidates(pending: Candidates) {
  if (pending.size <= LINUX_DO_NEW_TOPIC_LIMIT) return pending;
  // Keep already confirmed rows until the user consumes them.
  return new Map(
    [...pending]
      .sort(
        ([idA, a], [idB, b]) =>
          Number(!!b.topic) - Number(!!a.topic) || b.created - a.created || Number(idB) - Number(idA)
      )
      .slice(0, LINUX_DO_NEW_TOPIC_LIMIT)
  );
}

function consume(pending: Candidates, ids: Iterable<string>) {
  const remaining = new Map(pending);
  for (const id of ids) remaining.delete(id);
  return remaining;
}

function bannerRetry({ batch, poll }: Inbox): { label: string; request: NonNullable<Inbox['batch']> } | undefined {
  if (batch?.phase === 'failed')
    return { label: '新帖检查失败，点击重试', request: { phase: 'requested', ids: batch.ids } };
  if (batch || poll.phase === 'listening') return;
  if (poll.phase === 'verifying') return { label: '验证后查看新帖', request: poll };
  if (poll.renew) return { label: '验证后接收新帖', request: { phase: 'renewing', renew: poll.renew } };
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

function insertBatch(data: FeedData, topics: Topic[]) {
  const listed = new Set(data.pages.flatMap((page) => page.items.map((topic) => topic.id)));
  const added = topics.filter((topic) => !listed.has(topic.id));
  if (!added.length) return { data, addedIds: undefined };
  // The batch is in creation order. Merge across pages without shifting existing rows between cursors.
  let next = 0;
  const pages = data.pages.map((page, index) => {
    if (next === added.length) return page;
    const items: Topic[] = [];
    for (const item of page.items) {
      if (!item.pinned) {
        const created = Date.parse(item.createdAt);
        while (next < added.length && Date.parse(added[next]!.createdAt) > created) items.push(added[next++]!);
      }
      items.push(item);
    }
    if (index === data.pages.length - 1) items.push(...added.slice(next));
    return items.length === page.items.length ? page : { ...page, items };
  });
  return { data: { ...data, pages }, addedIds: new Set(added.map((topic) => topic.id)) };
}

export function useLinuxDoNewTopics({
  active,
  paused,
  categories,
  showVerification,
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
  showVerification: (message: string, recovery: ReadRecovery) => void | boolean | Promise<void | boolean>;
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
  const verify = useLatestCallback(showVerification);
  const parentCategory = useLatestCallback(
    (id: string) => categories.find((c) => c.source === 'linuxdo' && c.id === id)?.parentId
  );
  const visible = newestTopics([...inbox.pending.values()].flatMap((candidate) => candidate.topic ?? []));
  const retry = visible.length ? undefined : bannerRetry(inbox);
  if (inbox.entry !== entry) {
    const saved = entry && subscriptions.get(entry);
    setInbox({ entry, attempt: attempt + 1, ...(saved ?? startSubscription()) });
  } else if (batch && (!visit.scope || busy || (paused && batch.phase === 'checking'))) {
    setInbox(nextBatch(inbox));
  } else if (
    !batch &&
    poll.phase === 'listening' &&
    visit.scope &&
    !busy &&
    !paused &&
    visible.length < LINUX_DO_FEED_PAGE_SIZE &&
    visible.length < inbox.pending.size
  ) {
    const ids = [...inbox.pending].filter(([, candidate]) => !candidate.topic).map(([id]) => id);
    setInbox(nextBatch(inbox, { phase: 'checking', ids }));
  }

  useLayoutEffect(() => {
    const { entry, pending, cursor, poll } = inbox;
    if (entry) subscriptions.set(entry, { pending, cursor, poll });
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
    if (phase !== 'listening' || paused || !active || !plan || !entry || !watchLinuxDoNewTopics) return;
    return followNewTopicFocus((watch) => {
      watchLinuxDoNewTopics(
        {
          category,
          parentCategory,
          ...watch,
          sessionSignal: sessionSignal.current,
          cursor: subscriptions.get(entry)?.cursor,
          since: replaySince(entry, category),
          onBlocked(renew) {
            if (watch.signal.aborted) return;
            // Only a successful first-page refresh or explicit renewal can resume this poll.
            setInbox((state) =>
              state.entry === entry && state.poll.phase === 'listening' && state.poll.round === round
                ? nextBatch({ ...state, poll: transitionPoll(state.poll, { phase: 'blocked', renew }) })
                : state
            );
          },
          onTopics(topics, next) {
            if (watch.signal.aborted || Date.now() >= (watch.backgroundUntil() ?? Infinity)) return;
            const feed = queryClient.getQueryData<FeedData>(queryKey);
            if (!feed) return;
            const since = replaySince(entry, category);
            setInbox((current) => {
              if (current.entry !== entry || current.poll.phase !== 'listening' || current.poll.round !== round)
                return current;
              const pending = new Map(current.pending);
              for (const topic of topics) {
                if (pending.has(topic.id)) continue;
                pending.set(topic.id, { created: Date.parse(topic.createdAt), backlog: !!topic.backlog });
              }
              // The previous cursor may still be in flight after a successful first-page reload.
              if (current.cursor === undefined) removeOlderBacklog(pending, since);
              removeListed(pending, feed);
              return { ...current, pending: recentCandidates(pending), cursor: next };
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
      const since = replaySince(entry, category);
      const refreshed = entry.state.data;
      setInbox((state) => {
        if (state.entry !== entry || !state.refreshing) return state;
        const pending = consume(state.pending, state.refreshing.pending.keys());
        removeOlderBacklog(pending, since);
        if (refreshed) removeListed(pending, refreshed);
        // Invalidate the saved resume point, without interrupting a live long poll.
        return {
          ...state,
          pending,
          refreshing: undefined,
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
    if (visible.length) {
      // Insert exactly what this banner counted, even if more messages are on the wire.
      const { data: updated, addedIds } = insertBatch(data, visible);
      if (!addedIds) return;
      projectQueryData(queryClient, queryKey, () => updated);
      setInbox((state) =>
        state.entry === entry ? { ...state, pending: consume(state.pending, addedIds), highlighted: addedIds } : state
      );
    } else if (retry) {
      setInbox((state) =>
        state.attempt === attempt && state.poll.round === round && state.poll.phase === phase
          ? nextBatch(state, retry.request)
          : state
      );
    }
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
      setInbox((state) =>
        state.attempt === attempt
          ? nextBatch(state, batch.phase === 'renewing' ? undefined : { phase: 'failed', ids: batch.ids })
          : state
      );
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
      const received = new Map<string, Topic>();
      // Publication can precede list visibility. A full page is the site's cap.
      for (const delay of [0, 600, 1_500]) {
        if (delay) await waitForNextRequest(delay, signal);
        if (!current()) return false;
        const ids = batch.ids.filter((id) => !received.has(id));
        const response = await getLinuxDoNewTopics(
          { ids, category, signal, background: batch.phase === 'checking' },
          plan
        );
        if (!current()) return false;
        for (const item of response.items) received.set(item.id, item);
        if (received.size >= LINUX_DO_FEED_PAGE_SIZE || received.size === batch.ids.length) break;
      }
      const latest = query.state.data;
      if (!latest) return false;
      // An explicit retry (including verification) is a request to show the recovered batch.
      const inserted =
        batch.phase === 'checking' ? undefined : insertBatch(latest, newestTopics([...received.values()]));
      if (inserted) projectQueryData(queryClient, queryKey, () => inserted.data);
      setInbox((state) => {
        if (state.attempt !== attempt) return state;
        const pending = new Map(state.pending);
        for (const id of batch.ids) {
          const candidate = pending.get(id);
          if (!candidate) continue;
          const topic = received.get(id);
          if (topic) pending.set(id, { ...candidate, topic });
          else if (received.size < LINUX_DO_FEED_PAGE_SIZE) pending.delete(id);
        }
        // Several short responses can confirm more than one page. Keep every unlisted result.
        removeListed(pending, inserted?.data ?? latest);
        return nextBatch({
          ...state,
          pending,
          poll: transitionPoll(state.poll, { phase: 'readable', round }),
          highlighted: inserted?.addedIds ?? state.highlighted
        });
      });
      return true;
    };
    const openVerification = async (message: string) => {
      let phase: 'waiting' | 'resuming' = 'waiting';
      const opened = await verify(message, {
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
      if (opened === false) cancel();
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
          if (batch.phase === 'requested') report('新帖加载失败，请点击横幅重试');
          return fail();
        }
        const verification: TopicVerification = { phase: 'verifying', ids: batch.ids, message: cause.message };
        setInbox((state) =>
          state.attempt === attempt
            ? nextBatch(
                { ...state, poll: transitionPoll(state.poll, verification) },
                batch.phase === 'requested' ? verification : undefined
              )
            : state
        );
      }
    };
    void load().catch(cancel);
    return () => controller.abort();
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
  const loading = batch?.phase === 'requested' || batch?.phase === 'renewing' || batch?.phase === 'verifying';
  const newTopics =
    entry && (visible.length || retry || loading || highlighted)
      ? {
          count: visible.length,
          retryLabel: retry?.label,
          loading,
          disabled: !visit.scope || paused,
          onPress,
          highlighted
        }
      : undefined;
  return newTopics;
}
