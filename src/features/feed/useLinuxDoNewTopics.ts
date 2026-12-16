import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from 'react';
import { focusManager, useQueryClient, type InfiniteData } from '@tanstack/react-query';
import { LINUX_DO_NEW_TOPIC_LIMIT } from '@/domain/forum/feedOptions';
import type { Category, FeedResponse, Topic } from '@/domain/forum/models';
import type { ForumReadPlan } from '@/domain/forum/readPlan';
import { getQueryEntry } from '@/platform/query/queryEntry';
import type { ReadRecovery } from '@/platform/query/readRecovery';
import type { forumQueryKeys } from '@/platform/query/serverState';
import type { ReadGateway } from '@/sources/readGateway';
import { sourceErrorFromUnknown, sourceReadRecoveryOutcome } from '@/sources/sourceErrors';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { useScopedVisit, useVisitCallback } from '@/ui/hooks/useScopedVisit';

export type FeedPageTiming = { readStartedAt?: number };
type FeedData = InfiniteData<FeedResponse & FeedPageTiming>;
type FeedEntry = NonNullable<ReturnType<typeof getQueryEntry<FeedData>>>;
type Candidates = Map<string, { created: number; backlog: boolean }>;
type Subscription = {
  cursor?: number;
  pending: Candidates;
  blockedAtUpdate?: number;
};
type Inbox = Subscription & {
  entry?: FeedEntry;
  batch?: string[];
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

function recentCandidates(pending: Candidates, batch?: string[]) {
  if (pending.size <= LINUX_DO_NEW_TOPIC_LIMIT) return pending;
  // A late publication can predate every ID already on the wire. Keep it for the next tap.
  const requested = new Set(batch);
  return new Map(
    [...pending]
      .sort(
        ([idA, a], [idB, b]) =>
          Number(requested.has(idA)) - Number(requested.has(idB)) || b.created - a.created || Number(idB) - Number(idA)
      )
      .slice(0, LINUX_DO_NEW_TOPIC_LIMIT)
  );
}

function consume(pending: Candidates, ids: Iterable<string>) {
  const remaining = new Map(pending);
  for (const id of ids) remaining.delete(id);
  return remaining;
}

function insertBatch(data: FeedData, topics: Topic[]) {
  const listed = new Set(data.pages.flatMap((page) => page.items.map((topic) => topic.id)));
  const added = topics.filter((topic) => !listed.has(topic.id));
  if (!added.length) return { data, added };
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
  return { data: { ...data, pages }, added };
}

export function useLinuxDoNewTopics({
  active,
  paused,
  categories,
  showVerification,
  scope,
  queryKey,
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
  plan?: Extract<ForumReadPlan, { state: 'ready' }>;
  data?: FeedData;
  busy: boolean;
  readGateway: ReadGateway;
  notify: (message: string) => void;
}) {
  const queryClient = useQueryClient();
  const focused = useSyncExternalStore(focusManager.subscribe, () => focusManager.isFocused());
  const { watchLinuxDoNewTopics, getLinuxDoNewTopics } = readGateway;
  const category = queryKey[3].category ?? undefined;
  const currentScope = plan && data?.pages.length ? scope : null;
  const visit = useScopedVisit(active && focused ? currentScope : null);
  // Resume only the same cached list. Replacing the query (including an account
  // change) also drops the subscription. Clicks and highlights belong to one visit.
  const entry = currentScope ? getQueryEntry<FeedData>(queryClient, queryKey) : undefined;
  const [subscriptions] = useState(() => new WeakMap<FeedEntry, Subscription>());
  const [inbox, setInbox] = useState<Inbox>(() => ({ entry, pending: new Map() }));
  const { batch, highlighted } = inbox;
  const cursor = useCommittedRef(inbox.cursor);
  const report = useLatestCallback(notify);
  const verify = useLatestCallback(showVerification);
  const parentCategory = useLatestCallback(
    (id: string) => categories.find((c) => c.source === 'linuxdo' && c.id === id)?.parentId
  );
  if (inbox.entry !== entry) {
    const saved = entry && subscriptions.get(entry);
    setInbox({ entry, ...(saved ?? { pending: new Map() }) });
  } else if (batch && (!visit.scope || busy)) setInbox({ ...inbox, batch: undefined });

  useLayoutEffect(() => {
    const { entry, pending, cursor, blockedAtUpdate } = inbox;
    if (entry) subscriptions.set(entry, { pending, cursor, blockedAtUpdate });
  }, [inbox, subscriptions]);

  const blockPolling = useLatestCallback((owner: FeedEntry) => {
    const blockedAtUpdate = owner.state.dataUpdateCount;
    setInbox((state) => (state.entry === owner ? { ...state, blockedAtUpdate } : state));
  });
  const canPoll = !paused && inbox.blockedAtUpdate !== entry?.state.dataUpdateCount;
  useLayoutEffect(() => {
    if (!canPoll || !visit.scope || !plan || !entry || !watchLinuxDoNewTopics) return;
    const controller = new AbortController();
    watchLinuxDoNewTopics(
      {
        category,
        parentCategory,
        signal: controller.signal,
        cursor: cursor.current,
        since: replaySince(entry, category),
        onBlocked() {
          if (!controller.signal.aborted && visit.isCurrent()) blockPolling(entry);
        },
        onTopics(topics, next) {
          if (controller.signal.aborted || !visit.isCurrent() || !focusManager.isFocused()) return;
          const feed = queryClient.getQueryData<FeedData>(queryKey);
          if (!feed) return;
          const since = replaySince(entry, category);
          setInbox((current) => {
            if (current.entry !== entry) return current;
            const pending = new Map(current.pending);
            for (const topic of topics) {
              pending.set(topic.id, { created: Date.parse(topic.createdAt), backlog: !!topic.backlog });
            }
            // The previous cursor may still be in flight after a successful first-page reload.
            if (current.cursor === undefined) removeOlderBacklog(pending, since);
            removeListed(pending, feed);
            return { ...current, pending: recentCandidates(pending, current.batch), cursor: next };
          });
        }
      },
      plan
    );
    return () => controller.abort();
  }, [
    blockPolling,
    canPoll,
    category,
    cursor,
    entry,
    parentCategory,
    plan,
    queryClient,
    queryKey,
    visit,
    watchLinuxDoNewTopics
  ]);

  const beginRefresh = useLatestCallback(() => {
    if (!entry) return;
    const snapshot = inbox.pending;
    return () => {
      const since = replaySince(entry, category);
      setInbox((state) => {
        if (state.entry !== entry) return state;
        const pending = consume(state.pending, snapshot.keys());
        removeOlderBacklog(pending, since);
        // Invalidate the saved resume point, without interrupting a live long poll.
        return { ...state, pending, cursor: undefined };
      });
    };
  });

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
    if (busy || paused || !focusManager.isFocused()) return;
    setInbox((current) =>
      current.batch || !current.pending.size ? current : { ...current, batch: [...current.pending.keys()] }
    );
  });
  useLayoutEffect(() => {
    if (!batch || !plan || !entry || !visit.scope) return;
    const query = entry;
    const previous = query.state.data;
    const controller = new AbortController();
    const { signal } = controller;
    const current = () =>
      !signal.aborted &&
      visit.isCurrent() &&
      focusManager.isFocused() &&
      query === getQueryEntry(queryClient, queryKey) &&
      query.state.fetchStatus === 'idle' &&
      query.state.data === previous;
    const finish = (result?: ReturnType<typeof insertBatch>) => {
      if (signal.aborted) return;
      setInbox((state) => {
        if (state.batch !== batch) return state;
        if (!result) return { ...state, batch: undefined };
        return {
          ...state,
          pending: consume(state.pending, batch),
          blockedAtUpdate: undefined,
          batch: undefined,
          highlighted: result.added.length ? new Set(result.added.map((topic) => topic.id)) : undefined
        };
      });
    };
    const cancel = () => {
      finish();
      controller.abort();
    };
    const read = async () => {
      if (!previous || !current()) return;
      const response = await getLinuxDoNewTopics({ ids: batch, category, signal }, plan);
      if (!current()) return;
      const result = insertBatch(previous, response.items);
      if (result.data !== previous) queryClient.setQueryData(queryKey, result.data);
      return result;
    };
    const load = async () => {
      try {
        finish(await read());
      } catch (error) {
        if (!current()) return finish();
        const cause = sourceErrorFromUnknown('linuxdo', error);
        if (cause.kind !== 'verification-required') {
          report('新帖加载失败，请点击横幅重试');
          return finish();
        }
        blockPolling(query);
        let phase: 'waiting' | 'resuming' = 'waiting';
        const opened = await verify(cause.message, {
          queryKey: [...queryKey, 'new-topics'],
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
              const result = await read();
              finish(result);
              return result ? 'completed' : 'stale';
            } catch (retryError) {
              const outcome = current() ? sourceReadRecoveryOutcome('linuxdo', retryError) : 'stale';
              if (outcome === 'verification-required') phase = 'waiting';
              else finish();
              return outcome;
            } finally {
              resumeSignal?.removeEventListener('abort', cancel);
            }
          }
        });
        if (opened === false) cancel();
      }
    };
    void load().catch(cancel);
    return () => controller.abort();
  }, [batch, blockPolling, category, entry, getLinuxDoNewTopics, plan, queryClient, queryKey, report, verify, visit]);

  useEffect(() => {
    if (!highlighted) return;
    const timer = setTimeout(
      () => setInbox((state) => (state.highlighted === highlighted ? { ...state, highlighted: undefined } : state)),
      1800
    );
    return () => clearTimeout(timer);
  }, [highlighted]);
  // Pausing a list stops its reads but must not remove an existing header above the reader.
  const newTopics =
    entry && (inbox.pending.size || highlighted)
      ? { count: inbox.pending.size, loading: Boolean(batch), disabled: !visit.scope || paused, onPress, highlighted }
      : undefined;
  return { newTopics, beginRefresh };
}
