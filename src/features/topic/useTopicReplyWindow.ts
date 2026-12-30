import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { hashKey, type QueryClient, type QueryFunction, type QueryKey } from '@tanstack/react-query';
import { RequestCanceledError } from '@/platform/network/request';
import { resumeExactQuery } from '@/platform/query/useFirstPageInfiniteQuery';
import type { Reply, ReplyOrder, ReplyWindowPosition, SourceErrorInfo, TopicDetail } from '@/domain/forum/models';
import type { ForumReadPlans } from '@/domain/forum/readPlan';
import { markQueryStale, projectQueryData } from '@/platform/query/queryEntry';
import { forumQueryKeys, forumReplyWindowOwner } from '@/platform/query/serverState';
import { restrictTopic } from '@/forum/topicViews';
import { applyReplyDeletions } from '@/sources/sourceErrors';
import type { ReplyRefreshCommand } from './model/types';
import {
  replyCursor,
  REPLY_PAGE_SIZE,
  type ReplyWindow,
  type ReplyWindowEdge,
  type ReplyPage,
  type RefreshAnchor,
  type ReplyPageParam
} from './model/replyPagination';
import { commitReplyEdit, commitReplySnapshot, replyQuoteKey, updateReplyWindows } from './model/topicReplyViews';
import { planReplyWriteUpdate, type ReplyWrite } from './actions/replyWriteRefresh';

type ReplyWindowErrorSlot = ReplyWindowEdge | 'refresh';
export type RefreshRequest = (ReplyRefreshCommand | { kind: 'whole'; silent?: boolean }) & {
  menu?: { anchor?: RefreshAnchor };
};
export type ReplyFailure = {
  error: SourceErrorInfo;
  retry: RefreshRequest | { kind: 'edge'; edge: ReplyWindowEdge; position: ReplyWindowPosition };
};
type ReplyWindowFailures = Record<ReplyWindowErrorSlot, ReplyFailure | null>;
const EMPTY_FAILURES: ReplyWindowFailures = { start: null, end: null, refresh: null };
type ResumedTopicRead = Readonly<{ isCurrent: () => boolean; signal: AbortSignal | undefined }>;
export type TopicReadRun = ReplyWindowRun | ResumedTopicRead;
export type ReplyWindowRun = Readonly<{ isCurrent: () => boolean; ownsIntent: () => boolean }>;
export type TopicQuery<T> = { queryKey: QueryKey; queryFn: QueryFunction<T> };

// Read from the cache at publication time. Confirmed edits can arrive after the transport resolves.
export async function loadTopicQuery<T>(client: QueryClient, run: TopicReadRun, options: TopicQuery<T>) {
  if ('signal' in run) {
    const outcome = await resumeExactQuery(client, options, run.isCurrent, run.signal);
    if (outcome.kind === 'failed') throw outcome.error;
    if (outcome.kind === 'stale') throw new RequestCanceledError();
  } else await client.query(options);
  return () => {
    if (!run.isCurrent()) throw new RequestCanceledError();
    const data = client.getQueryData<T>(options.queryKey);
    if (data === undefined) throw new RequestCanceledError();
    return data;
  };
}
type ReplySearchChoice = { isCurrent: () => boolean; proceed: () => void };
type ActiveRead = ReplyWindowRun & { targetKey?: QueryKey; choose?: (proceed: boolean) => void };

function createWindowLifecycle(client: QueryClient, publishChoice: (choice: ReplySearchChoice | null) => void) {
  let current: ActiveRead | undefined;
  const dismissContinuation = () => current?.choose?.(false);
  function beginRead(ownsVisit: () => boolean, targetKey?: QueryKey): ReplyWindowRun {
    dismissContinuation();
    const run: ActiveRead = {
      targetKey,
      ownsIntent: () => current === run,
      isCurrent: () => current === run && ownsVisit()
    };
    current = run;
    return run;
  }
  function invalidate() {
    dismissContinuation();
    current = undefined;
  }
  return {
    beginRead,
    dismissContinuation,
    invalidate,
    cancelLocation() {
      const queryKey = current?.targetKey;
      if (!queryKey) return;
      invalidate();
      void client.cancelQueries({ queryKey });
    },
    waitForContinuation(run: ReplyWindowRun): Promise<boolean> {
      const active = current;
      if (!active || active !== run || !run.isCurrent()) return Promise.resolve(false);
      return new Promise((resolve) => {
        const finish = (proceed: boolean) => {
          if (active.choose !== finish) return;
          active.choose = undefined;
          publishChoice(null);
          resolve(proceed && run.isCurrent());
        };
        active.choose = finish;
        publishChoice({ isCurrent: run.isCurrent, proceed: () => finish(true) });
      });
    }
  };
}

export function useTopicReplyWindow(
  client: QueryClient,
  topic: QueryKey,
  access: ForumReadPlans<'topic' | 'replies' | 'reply'>,
  order: ReplyOrder,
  focused: boolean,
  isSoleTopicRoute: () => boolean
) {
  const [searchChoice, publishChoice] = useState<ReplySearchChoice | null>(null);
  const [lifecycle] = useState(() => createWindowLifecycle(client, publishChoice));
  // A route owns an order only after it publishes a confirmed window. Cache
  // eviction must not silently switch readers or editors back to another route.
  const owner = useId();
  const readScope = access.replies.cacheScope;
  const scope = hashKey([topic, readScope]);
  const orderScope = scope + order;
  const [owned, setOwned] = useState<Partial<Record<ReplyOrder, string>>>({});
  const { active, local, shared, otherKey, reads } = useMemo(() => {
    const other = order === 'oldest' ? 'newest' : 'oldest';
    const shared = forumQueryKeys.replies(topic, order, readScope);
    const local = forumQueryKeys.replies(topic, order, readScope, owner);
    const active = owned[order] === scope ? local : shared;
    const otherKey = forumQueryKeys.replies(topic, other, readScope, owned[other] === scope ? owner : undefined);
    const rebuild = forumQueryKeys.replyPageRead(local, 'rebuild-start');
    const reads = {
      opening: () => client.getQueryData<ReplyWindow>(shared),
      target: forumQueryKeys.replyPageRead(local, 'target-floor'),
      rebuild,
      afterWrite(command: ReplyWrite, position: ReplyPageParam, run: TopicReadRun) {
        return [
          ...forumQueryKeys.replyRefresh(local, position, REPLY_PAGE_SIZE),
          command.kind,
          ...('signal' in run ? ['verification'] : [])
        ] as const;
      },
      previous: () => client.getQueryState<ReplyWindow>(otherKey),
      cancelRefresh: () => client.cancelQueries({ queryKey: forumQueryKeys.replyPageRead(local, 'refresh') })
    };
    return { shared, local, active, otherKey, reads };
  }, [topic, readScope, owner, owned, scope, order, client]);
  const ownsQuery = useCallback(
    ({ queryKey }: { queryKey: QueryKey }) => forumReplyWindowOwner(queryKey) === owner,
    [owner]
  );
  useEffect(() => {
    if (!focused) void client.cancelQueries({ predicate: ownsQuery });
  }, [client, focused, ownsQuery]);
  useEffect(() => () => client.removeQueries({ predicate: ownsQuery }), [client, ownsQuery]);
  const [entry, setEntry] = useState({ orderScope, settled: false });
  if (entry.orderScope !== orderScope) setEntry({ orderScope, settled: false });
  const setEntrySettled = useCallback(
    (settled: boolean) =>
      setEntry((current) =>
        current.orderScope === orderScope && current.settled !== settled ? { orderScope, settled } : current
      ),
    [orderScope]
  );
  const [failuresByKey, setFailures] = useState<Record<string, ReplyWindowFailures>>({});
  const recordFailure = useCallback(
    (slot: ReplyWindowErrorSlot, failure: ReplyFailure | null) => {
      setFailures((current) => ({
        ...current,
        [orderScope]: { ...(current[orderScope] || EMPTY_FAILURES), [slot]: failure }
      }));
    },
    [orderScope]
  );
  const publish = useMemo(() => {
    const replyScope = { detailKey: topic, repliesReadPlanScope: readScope };
    const invalidateOther = () => markQueryStale(client, otherKey);
    const totals = (detail: TopicDetail, page: ReplyPage) => ({
      totalCount: page.totalCount,
      replyWatermark: page.replyWatermark === detail.replyWatermark ? undefined : page.replyWatermark
    });
    function commitPage(detail: TopicDetail, page: ReplyPage) {
      commitReplySnapshot(client, topic, totals(detail, page));
      invalidateOther();
    }
    function projectOpening(page: ReplyPage) {
      if (access.topic.source !== 'linuxdo' || page.currentPage !== 1 || page.currentOffset !== 0) return;
      if (order === 'newest' && (page.hasMore || page.previousPage != null)) return;
      projectQueryData<TopicDetail>(client, topic, (detail) => {
        if (detail.accessRequirement || detail.replies === page.items) return detail;
        // This embedded interval seeds a later visit if the reply query is evicted.
        return {
          ...detail,
          replies: order === 'oldest' ? page.items : [...page.items].reverse(),
          replyCompleteness: page.completeness,
          replyPreview: page.preview,
          replyHasMore: page.hasMore,
          replyNextPage: page.nextPage,
          replyNextOffset: page.nextOffset
        };
      });
    }
    function replace(
      window: ReplyWindow | ((previous?: ReplyWindow) => ReplyWindow | undefined),
      isolate?: { openingStale: boolean }
    ) {
      client.setQueryData<ReplyWindow>(isolate ? local : active, window);
      if (!isolate) return;
      if (isolate.openingStale) markQueryStale(client, shared);
      setOwned((current) => (current[order] === scope ? current : { ...current, [order]: scope }));
    }
    return {
      invalidateOther,
      restricted(detail?: TopicDetail) {
        restrictTopic(client, topic, readScope, detail);
        setFailures({});
      },
      // The stream can retain deleted IDs. Replace only the body in each
      // cached view of this account; neither counts nor cursors can advance.
      deletions(changes: ReadonlyMap<number, Reply | null>) {
        const update = (rows: Reply[]) => applyReplyDeletions(rows, changes);
        updateReplyWindows(client, replyScope, update);
        projectQueryData<TopicDetail>(client, topic, (detail) => {
          const replies = update(detail.replies);
          return replies === detail.replies ? detail : { ...detail, replies };
        });
      },
      opening(seed: ReplyWindow, updatedAt: number) {
        if (!client.getQueryData(active)) client.setQueryData(active, seed, { updatedAt });
      },
      partial(previous: ReplyWindow, pages: ReplyPage[]) {
        if (pages.some((page, i) => page !== previous.pages[i])) {
          if (pages[0] !== previous.pages[0] && client.getQueryData(active) === previous) projectOpening(pages[0]);
          replace((current) => (current === previous ? { pages } : undefined));
        }
      },
      commitPage,
      rebuild(window: ReplyWindow, refresh: 'topic' | 'replies', detail?: TopicDetail, visible?: ReplyWindow) {
        if (detail) commitPage(detail, window.pages[0]);
        projectOpening(window.pages[0]);
        const sole = isSoleTopicRoute();
        if (visible || !sole) replace(visible ?? window, { openingStale: !sole });
        else replace(window);
        // A jump isolates the route. A refreshed first page also belongs to new
        // visits, unless replacing it would move another open reader.
        if (sole && (active === local || visible)) client.setQueryData(shared, window);
        if (refresh === 'topic') {
          if (sole) client.removeQueries({ queryKey: otherKey, exact: true });
          else markQueryStale(client, otherKey);
          setFailures({});
        } else setFailures((current) => ({ ...current, [orderScope]: EMPTY_FAILURES }));
      },
      location(detail: TopicDetail, page: ReplyPage, reusable: boolean) {
        const cursor = replyCursor(page.currentPage, page.currentOffset);
        const openingStale =
          (page.totalCount !== undefined && page.totalCount !== detail.replyCount) ||
          (page.replyWatermark !== undefined && page.replyWatermark !== detail.replyWatermark);
        replace(
          { pages: [{ ...page, position: cursor }] },
          reusable && isSoleTopicRoute() ? undefined : { openingStale }
        );
        commitPage(detail, page);
        setFailures((current) => ({
          ...current,
          [orderScope]: { ...(current[orderScope] || EMPTY_FAILURES), start: null, end: null }
        }));
      },
      afterWrite(
        detail: TopicDetail,
        page: ReplyPage,
        command: ReplyWrite,
        position: ReplyPageParam,
        isCurrent: () => boolean
      ) {
        if (!isCurrent()) return false;
        const { edit, updateWindow } = planReplyWriteUpdate(command, detail.source, position, page);
        if (edit) {
          const quotedReplyKey = replyQuoteKey(access, detail.id, edit.reply.floor);
          const keys = { ...replyScope, quotedReplyKey };
          if (!commitReplyEdit(client, keys, edit, isCurrent, totals(detail, page))) return false;
          invalidateOther();
        } else {
          const centered = position.kind === 'start' && order === 'oldest';
          replace(updateWindow, centered ? { openingStale: true } : undefined);
          commitPage(detail, page);
        }
        setFailures({});
        return true;
      }
    };
  }, [access, active, client, isSoleTopicRoute, local, order, orderScope, otherKey, readScope, scope, shared, topic]);
  return {
    view: { detailKey: topic, repliesKey: active, access },
    reads,
    owner: active === local ? owner : undefined,
    publish,
    lifecycle,
    searchChoice,
    entrySettled: entry.settled,
    setEntrySettled,
    failures: failuresByKey[orderScope] || EMPTY_FAILURES,
    recordFailure
  };
}
