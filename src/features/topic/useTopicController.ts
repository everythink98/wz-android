import { authenticatedReadAt, sameReadAccess } from '@/domain/forum/readPlan';
import { useYaohuoLoginPrompt } from '@/ui/hooks/useYaohuoLoginPrompt';
import { useScopedVisit } from '@/ui/hooks/useScopedVisit';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { NodeSeekReplySearchIncomplete, type NodeSeekReplySearchCursor } from '@/domain/forum/replySearchContinuation';
import {
  hashKey,
  isCancelledError,
  useInfiniteQuery,
  useIsFetching,
  useQueries,
  useQuery,
  useQueryClient,
  type QueryClient,
  type QueryFunction,
  type QueryFunctionContext,
  type QueryKey,
  type UseQueryResult
} from '@tanstack/react-query';
import { captureDiscoursePolicyRead } from '@/platform/query/discoursePolicyCache';
import type { TopicReadGateway } from '@/sources/readGateway';
import { fillNodeSeekReplyPolls, indexNodeSeekPolls } from '@/sources/replyContent';
import { topicKey } from '@/domain/reader/readerData';
import type { ReaderCommand, ReaderView } from '@/domain/reader/readerRecordState';
import { replyKey as replyRenderKey } from '@/domain/forum/feed';
import { findReplyLocation } from '@/domain/forum/replyLocation';
import { topicLocationForReply } from '@/domain/forum/topicLocation';
import { isCanceledRequest } from '@/platform/network/errors';
import { RequestCanceledError } from '@/platform/network/request';
import {
  firstReplyData,
  removeReplyFromDetail,
  removeReplyFromPage,
  matchesReplyCursor,
  replyCursor,
  settleReplyPages,
  completeWindowCursor,
  needsPartialReplyRead,
  createReplyPageProjection,
  mergedReplyPages,
  visibleReplyPages,
  nextReplyPage,
  previousReplyPage,
  cachedReplyPageAt,
  REPLY_PAGE_SIZE,
  replyEdgePosition,
  type ReplyCursorPosition,
  type ReplyPage,
  type ReplyPageParam,
  type ReplyDeletion,
  type ReplyWindow,
  type ReplyWindowEdge
} from './model/replyPagination';
import { commitReplyEdit, commitReplySnapshot as publishReplyTotals, replyViewKeys } from './model/topicReplyViews';
import {
  type ReplyWrite,
  replyWriteCursor,
  replyWritePosition,
  readAfterReplyWrite,
  planReplyWriteUpdate,
  usesCreatedReplyTarget
} from './actions/replyWriteRefresh';
import type { TopicSessionController } from './useTopicSessionController';
import {
  sourceErrorFromUnknown,
  sourceReadRecoveryOutcome,
  yaohuoErrorRequiresLoginPanel
} from '@/sources/sourceErrors';
import type {
  Reply,
  ReplyLocationTarget,
  TopicLocationTarget,
  ReplyOrder,
  Source,
  SourceErrorInfo,
  Topic,
  TopicDetail
} from '@/domain/forum/models';
import type { ReplyRefreshCommand } from './model/types';
import { planQuoteReads, type QuoteRequest } from './model/quoteReads';
import {
  quotedPostReferenceKey,
  replyQuotedPostInstanceKey,
  topicOpeningPostAsReply,
  type ToggleReplyQuoteOptions,
  type ToggleTopicBodyQuoteOptions
} from '@/domain/forum/quotedPosts';
import { beginDiagnosticTrace, finishDiagnosticTrace, markDiagnosticStage } from '@/platform/diagnostics/diagnostics';
import {
  diagnosticRef,
  normalizeDiagnosticReason,
  type DiagnosticTrace
} from '@/platform/diagnostics/diagnosticPolicy';
import type { ReadResumeOutcome } from '@/domain/session/sessionContracts';
import type { ReadRecovery } from '@/platform/query/readRecovery';
import { isDiscourseSource, isSessionSource, type SessionSource } from '@/domain/forum/sourceCatalog';
import { sourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import { getQueryEntry, markQueryStale, projectReadResult } from '@/platform/query/queryEntry';
import { forumQueryKeys } from '@/platform/query/serverState';
import { resumeExactQuery, resumeInfiniteQueryPage } from '@/platform/query/useFirstPageInfiniteQuery';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { prepareReplyContent } from '@/domain/forum/topicContentSplit';
import { useTopicReadingEntry } from './useTopicReadingEntry';
import { useTopicExtras } from './useTopicExtras';
import { createTopicEntryVisit } from './model/topicEntryVisit';
import { topicEntryQuery, type TopicEntryPrefetch } from './model/topicEntryQuery';
import { isTopicAccessNotice } from './model/topicOpeningPresentation';
import {
  useTopicReplyWindow,
  useTopicReplyWindowPrefetch,
  type ReplyWindowRun,
  type RefreshRequest,
  type ReplyFailure
} from './useTopicReplyWindow';
import { resolveReplyTarget, useTopicLocationRequest, type LocationRecovery } from './useTopicLocationRequest';
import { readingResumeAnchor } from '@/domain/forum/discourseReading';

type QuoteQueryProjection = Pick<UseQueryResult<Reply>, 'data' | 'error' | 'errorUpdatedAt' | 'fetchStatus'>;

type ResumedTopicRead = Readonly<{ isCurrent: () => boolean; signal: AbortSignal | undefined }>;
type TopicReadRun = ReplyWindowRun | ResumedTopicRead;
type PrefetchedResumePage = {
  pages: [ReplyPage];
  readingRequest: ReturnType<NonNullable<TopicReadGateway['reading']>['startRequest']>;
};
const PARTIAL_NODESEEK_POLLS: ReplyFailure = {
  error: { kind: 'ordinary', message: '部分投票未能载入，可重试。', retryable: true },
  retry: { kind: 'partial', silent: true }
};
const PARTIAL_INDEXED_REPLIES: ReplyFailure = {
  error: { kind: 'ordinary', message: '部分回复未能载入，可重试。', retryable: true },
  retry: { kind: 'partial', silent: true }
};
type TopicReadIntent = {
  plans?: ReadRecovery['plans'];
  resume: (read: ResumedTopicRead) => Promise<ReadResumeOutcome>;
  isCurrent?: () => boolean;
  ownsIntent?: () => boolean;
  cancel?: () => void;
  defer?: (present: () => void) => void;
};

type TopicQuery<T> = { queryKey: QueryKey; queryFn: QueryFunction<T> };

async function loadTopicQuery<T>(client: QueryClient, options: TopicQuery<T>, read?: ResumedTopicRead) {
  if (!read) {
    await client.query(options);
    return;
  }
  const outcome = await resumeExactQuery(client, options, read.isCurrent, read.signal);
  if (outcome.kind === 'failed') throw outcome.error;
  if (outcome.kind === 'stale') throw new RequestCanceledError();
}

// Query promises resolve to the transport response. Only the published data includes
// revisions confirmed during the read, including between resolution and handoff.
function publishedTopicData<T>(client: QueryClient, options: TopicQuery<T>) {
  const data = client.getQueryData<T>(options.queryKey);
  if (data === undefined) throw new RequestCanceledError();
  return data;
}

function replyTotalChanges(detail: TopicDetail, page: ReplyPage) {
  return {
    totalCount: page.totalCount,
    replyWatermark: page.replyWatermark === detail.replyWatermark ? undefined : page.replyWatermark
  };
}

function combineQuoteQueryResults(results: QuoteQueryProjection[]): QuoteQueryProjection[] {
  return results.map(({ data, error, errorUpdatedAt, fetchStatus }) => ({
    data,
    error,
    errorUpdatedAt,
    fetchStatus
  }));
}

export function useTopicController({
  focused,
  isSoleTopicRoute,
  appActive,
  commitReaderData,
  linuxDoIdentityKey,
  notify,
  onRetryIdentityStatus,
  onNodeSeekTopicVerificationRequired,
  onOpenTopic,
  onReplyLocationResolved,
  readerData,
  showLinuxDoVerification,
  requestYaohuoVerification,
  showYaohuoLogin,
  readGateway,
  location,
  locationRequestId,
  topic,
  topicSession,
  entryPrefetch,
  routeKey
}: {
  focused: boolean;
  isSoleTopicRoute: () => boolean;
  appActive: boolean;
  commitReaderData: (command: ReaderCommand) => void;
  linuxDoIdentityKey?: string;
  notify: (message: string) => void;
  onRetryIdentityStatus: (source: SessionSource) => Promise<unknown> | unknown;
  onNodeSeekTopicVerificationRequired: (message: string, recovery: ReadRecovery) => void;
  onOpenTopic: (topic: Topic) => void;
  onReplyLocationResolved: (location: TopicLocationTarget) => void;
  readerData: ReaderView;
  showLinuxDoVerification: (message?: string, recovery?: ReadRecovery) => void | boolean | Promise<void | boolean>;
  showYaohuoLogin: (message?: string) => void;
  requestYaohuoVerification: (message: string, recovery: ReadRecovery) => boolean | void;
  readGateway: TopicReadGateway;
  location?: TopicLocationTarget;
  locationRequestId?: number;
  topic: Topic;
  topicSession: TopicSessionController;
  entryPrefetch?: TopicEntryPrefetch;
  routeKey?: string;
}) {
  const queryClient = useQueryClient();
  const {
    state: { expandedQuotes, replyOrder, selectedTopic: sessionTopic },
    commands: { quotes: topicQuotes, topic: topicCommands }
  } = topicSession;
  const selectedTopic = sessionTopic || topic;
  const [quoteRequests, setQuoteRequests] = useState<Record<string, QuoteRequest>>({});
  const [authorRequests, setAuthorRequests] = useState<{ scope: string; requests: Record<string, QuoteRequest> }>({
    scope: '',
    requests: {}
  });
  const handledTopicErrorRef = useRef(0);
  const handledRepliesErrorRef = useRef<{ queryIdentity: string; error: Error; count: number } | null>(null);
  const handledQuoteErrorsRef = useRef<Record<string, number>>({});
  const selectedSource = selectedTopic.source;
  const selectedTopicKey = topicKey(selectedTopic);
  const { claimLoginPrompt, allowNextPrompt } = useYaohuoLoginPrompt(
    selectedSource === 'yaohuo' ? selectedTopicKey : null
  );
  const captured = readGateway.getReadPlans(selectedSource, 'topic', 'replies', 'reply');
  const accessIdentity = hashKey([captured]);
  const access = useMemo(() => captured, [accessIdentity]);
  const { topic: topicReadPlan, replies: repliesReadPlan, reply: quoteReadPlan } = access;
  const definition = topicEntryQuery(queryClient, readGateway, selectedTopic, topicReadPlan, linuxDoIdentityKey);
  const { ordinaryLinuxDoTopic } = definition;
  const policyAccount = useMemo(() => definition.policyAccount, [linuxDoIdentityKey, topicReadPlan]);
  const topicReadBlocked = topicReadPlan.state === 'blocked';
  const repliesReadBlocked = repliesReadPlan.state === 'blocked';
  const selectedReadBlocked = topicReadBlocked || repliesReadBlocked;
  const active = focused && appActive;
  const enabled = focused;
  const entryKey = hashKey(definition.queryKey);
  const topicQueryKey = useMemo(() => definition.queryKey, [entryKey]);
  const {
    key: repliesQueryKey,
    otherKey: otherRepliesQueryKey,
    localKey: scopedRepliesQueryKey,
    owner: replyWindowOwner,
    publish: publishReplyWindow,
    lifecycle: replyWindows,
    searchChoice: replySearchChoice,
    entrySettled,
    setEntrySettled,
    failures: replyWindowFailures,
    recordFailure: recordReplyWindowFailure,
    clearErrors: clearReplyWindowErrors
  } = useTopicReplyWindow(queryClient, topicQueryKey, repliesReadPlan.cacheScope, replyOrder, focused);
  const repliesQueryIdentity = hashKey(repliesQueryKey);
  const { isCurrent: ownsReplyVisit } = useScopedVisit(enabled && !selectedReadBlocked ? repliesQueryIdentity : null);
  const admittedVisit = routeKey ? entryPrefetch?.getVisit(routeKey, entryKey) : undefined;
  const [wholeTopicRevision, setWholeTopicRevision] = useState(0);
  const newEntryVisit = () =>
    admittedVisit ?? createTopicEntryVisit(entryKey, Boolean(queryClient.getQueryData(topicQueryKey)));
  const [entryVisit, setEntryVisit] = useState(newEntryVisit);
  if (entryVisit.key !== entryKey) setEntryVisit(newEntryVisit());
  const interactionActiveRef = useCommittedRef(active);
  const isReadRecoveryCurrent = useCallback(
    () => interactionActiveRef.current && ownsReplyVisit(),
    [interactionActiveRef, ownsReplyVisit]
  );
  const epoch = topicReadPlan.sessionEpoch;
  const locationInput = hashKey([selectedTopicKey, epoch, locationRequestId, location]);
  const nodeSeekIntentKey = selectedSource === 'nodeseek' ? locationInput + replyOrder : '';
  const { isCurrent: ownsNodeSeekVisit } = useScopedVisit(active && nodeSeekIntentKey ? nodeSeekIntentKey : null);
  const requestNodeSeekReadVerification = useCallback(
    (message: string, queryKey: ReadRecovery['queryKey'], intent: TopicReadIntent) => {
      const isCurrent = () => {
        if (!ownsNodeSeekVisit() || (intent.ownsIntent && !intent.ownsIntent())) return false;
        const plan = readGateway.getReadPlan('nodeseek', 'topic');
        return plan.state !== 'blocked' || plan.reason !== 'source-disabled';
      };
      onNodeSeekTopicVerificationRequired(message, {
        queryKey,
        plans: intent.plans ?? [topicReadPlan, repliesReadPlan],
        isCurrent,
        cancel: intent.cancel,
        resume: async (signal) => {
          const ownsRead = () => {
            if (signal?.aborted || !isCurrent()) return false;
            const { topic: topicPlan, replies: replyPlan } = readGateway.getReadPlans('nodeseek', 'topic', 'replies');
            return (
              topicPlan.state === 'ready' &&
              replyPlan.state === 'ready' &&
              sameReadAccess(topicReadPlan, topicPlan) &&
              sameReadAccess(repliesReadPlan, replyPlan)
            );
          };
          return ownsRead() ? intent.resume({ isCurrent: ownsRead, signal }) : 'stale';
        }
      });
    },
    [ownsNodeSeekVisit, onNodeSeekTopicVerificationRequired, readGateway, repliesReadPlan, topicReadPlan]
  );
  const targetReplyQueryRoot = useMemo(
    () => forumQueryKeys.replyPageRead(scopedRepliesQueryKey, 'target-floor'),
    [scopedRepliesQueryKey]
  );
  const rebuildRepliesQueryRoot = useMemo(
    () => forumQueryKeys.replyPageRead(scopedRepliesQueryKey, 'rebuild-start'),
    [scopedRepliesQueryKey]
  );
  const isReplyWindowFetching = useCallback(
    () =>
      queryClient.isFetching({ queryKey: repliesQueryKey, exact: true }) > 0 ||
      queryClient.isFetching({ queryKey: rebuildRepliesQueryRoot }) > 0,
    [queryClient, rebuildRepliesQueryRoot, repliesQueryKey]
  );
  const loadingTargetReply = useIsFetching({ queryKey: targetReplyQueryRoot }) > 0;
  const readTopic = definition.read(entryVisit);
  const detailCacheStatus = queryClient.getQueryState(topicQueryKey)?.status ?? 'pending';
  const detailQuery = useQuery({
    queryKey: topicQueryKey,
    enabled: enabled && (!ordinaryLinuxDoTopic || !entryVisit.settled || detailCacheStatus === 'pending'),
    subscribed: focused,
    retryOnMount: admittedVisit ? false : undefined,
    queryFn: readTopic
  });
  const reloadTopic = useCallback(
    async (windowRun: TopicReadRun, deleted?: ReplyDeletion) => {
      if ('signal' in windowRun || deleted) {
        const options = {
          queryKey: topicQueryKey,
          staleTime: 0,
          queryFn: deleted
            ? async (context: QueryFunctionContext) => {
                const detail = await readTopic(context);
                return removeReplyFromDetail(detail, deleted, {
                  confirmedCount: queryClient.getQueryData<TopicDetail>(topicQueryKey)?.replyCount
                });
              }
            : readTopic
        };
        await loadTopicQuery(queryClient, options, 'signal' in windowRun ? windowRun : undefined);
        return publishedTopicData(queryClient, options);
      }
      const result = await detailQuery.refetch();
      if (!windowRun.isCurrent()) throw new RequestCanceledError();
      if (result.error) {
        handledTopicErrorRef.current = result.errorUpdatedAt;
        throw result.error;
      }
      if (!result.data) throw new Error('主题刷新未返回数据');
      return result.data;
    },
    [detailQuery.refetch, queryClient, readTopic, topicQueryKey]
  );

  const topicDetail = detailQuery.data || null;
  const replyAccessDenied = useMemo(() => Boolean(topicDetail && isTopicAccessNotice(topicDetail)), [topicDetail]);
  const canReadReplyWindow = useCallback(() => {
    if (repliesReadBlocked) return false;
    const detail = queryClient.getQueryData<TopicDetail>(topicQueryKey);
    return !detail || !isTopicAccessNotice(detail);
  }, [queryClient, repliesReadBlocked, topicQueryKey]);
  const commitReplySnapshot = useCallback(
    (detail: TopicDetail, page: ReplyPage) => {
      publishReplyTotals(queryClient, topicQueryKey, replyTotalChanges(detail, page));
      markQueryStale(queryClient, otherRepliesQueryKey);
    },
    [otherRepliesQueryKey, queryClient, topicQueryKey]
  );
  const topicCacheInvalidated = queryClient.getQueryState(topicQueryKey)?.isInvalidated;
  useTopicExtras(
    readGateway,
    topicQueryKey,
    topicReadPlan.cacheScope,
    enabled && !topicReadBlocked && !detailQuery.isFetching ? topicDetail?.pendingOpening : undefined
  );
  const canUseTopicReplies =
    selectedSource !== 'nodeseek' || (!selectedReadBlocked && topicReadPlan.cacheScope === repliesReadPlan.cacheScope);
  const replySeed =
    enabled && topicDetail && canUseTopicReplies && !topicCacheInvalidated && !replyAccessDenied
      ? topicDetail
      : undefined;
  const openingReplies = useMemo(
    () => (replySeed ? firstReplyData(replySeed, replyOrder) : undefined),
    [replyOrder, replySeed]
  );
  const replyCache = queryClient.getQueryState<ReplyWindow>(repliesQueryKey);
  const cachedReplyPages = replyCache?.data;
  const { choose: chooseEntry, baseline: currentBaseline } = useTopicReadingEntry({
    active,
    focused,
    topic: selectedTopic,
    detail: topicDetail,
    updatedAt: detailQuery.dataUpdatedAt,
    location: replyAccessDenied ? { kind: 'opening' } : location,
    hasCachedFloor: (floor) =>
      !selectedReadBlocked &&
      !replyCache?.isInvalidated &&
      Boolean(findReplyLocation(mergedReplyPages(cachedReplyPages ?? openingReplies), { floor })),
    visit: entryVisit,
    gateway: readGateway,
    commit: commitReaderData
  });
  const {
    entry: readingEntry,
    target: targetReply,
    requestReplyLocation,
    cancel: cancelPosition,
    forgetWindow
  } = useTopicLocationRequest({
    input: replyAccessDenied ? 'denied:' + locationInput : locationInput,
    order: replyOrder,
    filters: JSON.stringify([topicSession.state.replyFilter, topicSession.state.commentQuery]),
    active,
    focused,
    detail: repliesReadBlocked ? null : topicDetail,
    choose: chooseEntry,
    load: loadTarget,
    clearFilters: topicSession.commands.view.clearReplyFilters
  });
  const { command } = readingEntry;
  const currentCommand = useCommittedRef(command);

  const loadReplyPage = useCallback(
    async (
      detail: TopicDetail,
      order: ReplyOrder,
      position: ReplyPageParam,
      signal: AbortSignal | undefined,
      trace: ReturnType<typeof beginDiagnosticTrace>,
      topicPage?: ReplyPage,
      deferReadingObservation = false
    ): Promise<ReplyPage> => {
      if (!canReadReplyWindow() || isTopicAccessNotice(detail)) throw new RequestCanceledError();
      const observePolicy =
        detail.source === 'linuxdo' && policyAccount && authenticatedReadAt(repliesReadPlan, policyAccount.sessionEpoch)
          ? captureDiscoursePolicyRead(queryClient, policyAccount, detail.id)
          : undefined;
      const nodeSeekTopicPage = topicPage?.nodeSeekPendingPollIds?.length
        ? { topicId: detail.id, order, page: topicPage, pollIds: topicPage.nodeSeekPendingPollIds }
        : undefined;
      const cachedPage = () => cachedReplyPageAt(queryClient.getQueryData(repliesQueryKey), position);
      const before = nodeSeekTopicPage ? cachedPage() : undefined;
      const loaded = await readGateway.getReplies(
        {
          source: detail.source,
          id: detail.id,
          categoryId: detail.categoryId,
          ...(detail.isPrivateMessage ? { isPrivateMessage: true } : {}),
          ...(detail.privateMessageScope ? { privateMessageScope: detail.privateMessageScope } : {}),
          order,
          position,
          ...(nodeSeekTopicPage ? { nodeSeekTopicPage } : {}),
          replyCount: detail.replyCount,
          limit: REPLY_PAGE_SIZE,
          signal
        },
        { plan: repliesReadPlan, trace, ...(deferReadingObservation ? { deferReadingObservation } : {}) }
      );
      if (!canReadReplyWindow()) throw new RequestCanceledError();
      if (sourceDiagnosticSummary(loaded)?.isParseEmpty) {
        throw new Error(
          position.kind === 'start'
            ? '评论内容解析为空，无法更新，请重试。'
            : '评论内容解析为空，无法加载相邻窗口，请重试。'
        );
      }
      const resolvedPage = loaded.currentPage;
      if (!resolvedPage || !Number.isSafeInteger(resolvedPage) || resolvedPage <= 0) {
        throw new Error('原站未确认回复窗口页码');
      }
      const requestedOffset = loaded.currentOffset ?? (position.kind === 'cursor' ? position.offset : null);
      const page: ReplyPage = {
        ...loaded,
        requestedPage: resolvedPage,
        requestedOffset
      };
      if (loaded.hasMore && !nextReplyPage(page)) {
        throw new Error('原站返回了重复的回复游标');
      }
      if (loaded.previousPage && !previousReplyPage(page)) {
        throw new Error('原站返回了重复的上一回复游标');
      }
      if (nodeSeekTopicPage && !signal?.aborted) {
        const snapshot = queryClient.getQueryState<TopicDetail>(topicQueryKey);
        const current = snapshot?.data;
        if (!current) throw new RequestCanceledError();
        const openingPage =
          nodeSeekTopicPage.page.currentPage === 1 && detail.nodeSeekReplyPollIds?.length
            ? firstReplyData(detail, order)?.pages[0]
            : undefined;
        const updatesOpening =
          openingPage &&
          nodeSeekTopicPage.page.currentOffset === openingPage.currentOffset &&
          openingPage.items.length === nodeSeekTopicPage.page.items.length &&
          openingPage.items.every(
            (reply, index) => replyRenderKey(reply) === replyRenderKey(nodeSeekTopicPage.page.items[index])
          );
        if (updatesOpening && !current.nodeSeekReplyPollIds?.length) {
          const newer = firstReplyData(current, order)?.pages[0];
          if (newer) return newer;
          throw new RequestCanceledError();
        }
        if (updatesOpening && current.nodeSeekReplyPollIds !== detail.nodeSeekReplyPollIds) {
          const openingIds = new Set(detail.nodeSeekReplyPollIds);
          if (current.nodeSeekReplyPollIds?.some((id) => !openingIds.has(id))) throw new RequestCanceledError();
        }
        const latest = cachedPage();
        const currentRows =
          latest && latest !== before && latest.currentPage === page.currentPage
            ? latest.items
            : updatesOpening && current.replies !== detail.replies
              ? firstReplyData(current, order)?.pages[0]?.items
              : undefined;
        if (currentRows && currentRows !== nodeSeekTopicPage.page.items) {
          const polls = page.items.flatMap((reply) => reply.polls ?? []);
          page.items = fillNodeSeekReplyPolls(currentRows, indexNodeSeekPolls(polls, nodeSeekTopicPage.pollIds));
        }
        if (updatesOpening && !snapshot.isInvalidated) {
          const { nodeSeekReplyPollIds, ...opening } = current;
          const confirmed = new Set<string>();
          for (const reply of page.items) {
            reply.polls?.forEach(({ id }) => {
              if (id !== undefined) confirmed.add(id);
            });
          }
          const remaining = nodeSeekReplyPollIds?.filter((id) => !confirmed.has(id));
          queryClient.setQueryData<TopicDetail>(
            topicQueryKey,
            {
              ...opening,
              replies: order === 'newest' ? [...page.items].reverse() : page.items,
              ...(remaining?.length ? { nodeSeekReplyPollIds: remaining } : {})
            },
            { updatedAt: snapshot.dataUpdatedAt }
          );
        }
      }
      return !signal?.aborted && observePolicy ? { ...page, items: page.items.map(observePolicy) } : page;
    },
    [canReadReplyWindow, policyAccount, queryClient, readGateway, repliesQueryKey, repliesReadPlan, topicQueryKey]
  );
  const reading = readGateway.reading;
  const readingScope = reading.scope();
  const authenticatedEntry =
    topicReadPlan.state === 'ready' &&
    topicReadPlan.lane === 'authenticated' &&
    repliesReadPlan.state === 'ready' &&
    repliesReadPlan.lane === 'authenticated';
  const prefetchedResumeFloor = useMemo(() => {
    if (
      !ordinaryLinuxDoTopic ||
      selectedTopic.isPrivateMessage !== false ||
      location ||
      !readingScope ||
      entryVisit.cached ||
      !authenticatedEntry
    )
      return;
    const floor = readingResumeAnchor(reading.state()[selectedTopic.id])?.floor;
    return floor && floor > REPLY_PAGE_SIZE + 1 ? floor : undefined;
  }, [
    authenticatedEntry,
    entryVisit,
    location,
    ordinaryLinuxDoTopic,
    reading,
    readingScope,
    selectedTopic.id,
    selectedTopic.isPrivateMessage
  ]);
  const entryResumeQueryKey = useMemo(
    () => [...targetReplyQueryRoot, 'entry-resume', readingScope, prefetchedResumeFloor] as const,
    [targetReplyQueryRoot, readingScope, prefetchedResumeFloor]
  );
  useTopicReplyWindowPrefetch<PrefetchedResumePage>(
    queryClient,
    entryResumeQueryKey,
    enabled && !selectedReadBlocked,
    () => {
      if (!reading || !prefetchedResumeFloor || queryClient.getQueryState(topicQueryKey)?.status !== 'pending') return;
      const floor = prefetchedResumeFloor;
      return async ({ signal }) => {
        const readingRequest = reading.startRequest();
        const trace = beginDiagnosticTrace('reply', 'load-more', {
          source: 'linuxdo',
          positionKind: 'target',
          replyOrder,
          topicRef: diagnosticRef('topic', `linuxdo:${selectedTopic.id}`)
        });
        try {
          const page = await loadReplyPage(
            { ...selectedTopic, contentHtml: '', replies: [] },
            replyOrder,
            {
              kind: 'target',
              target: { floor, readingResume: true }
            },
            signal,
            trace,
            undefined,
            true
          );
          finishDiagnosticTrace(trace, 'success', { itemCount: page.items.length });
          return { pages: [page], readingRequest };
        } catch (error) {
          finishDiagnosticTrace(trace, signal.aborted ? 'canceled' : 'failure', {
            reason: normalizeDiagnosticReason(error)
          });
          throw error;
        }
      };
    }
  );
  // Finishing a jump (including a miss) never requests a second entry from the start.
  const openingPending = readingEntry.ready && !entrySettled && !targetReply;
  const needsOpeningWindow = Boolean(
    enabled &&
    !replyAccessDenied &&
    ordinaryLinuxDoTopic &&
    openingPending &&
    cachedReplyPages?.pages[0] &&
    previousReplyPage(cachedReplyPages.pages[0], cachedReplyPages.pages)
  );
  useEffect(() => {
    if (!needsOpeningWindow) return;
    // Resetting the Query would revive its obsolete initialData from the topic response.
    queryClient.setQueryData<ReplyWindow>(repliesQueryKey, { pages: [], pageParams: [] });
    markQueryStale(queryClient, repliesQueryKey);
  }, [needsOpeningWindow, queryClient, repliesQueryKey]);
  const readReplyForQuery = useCallback(
    async ({ pageParam, signal }: QueryFunctionContext<QueryKey, ReplyPageParam>, ownsRead?: () => boolean) => {
      const detail = topicDetail!;
      const trace = beginDiagnosticTrace('reply', pageParam.kind === 'start' ? 'refresh' : 'load-more', {
        source: detail.source,
        topicRef: diagnosticRef('topic', `${detail.source}:${detail.id}`),
        replyOrder,
        positionKind: pageParam.kind,
        ...(pageParam.kind === 'cursor' ? { page: pageParam.page } : {})
      });
      try {
        const state = queryClient.getQueryState<ReplyWindow>(repliesQueryKey);
        const window =
          detail.source === 'nodeseek' && !state?.isInvalidated ? (state?.data ?? openingReplies) : undefined;
        const cached = cachedReplyPageAt(window, pageParam);
        if (
          cached &&
          !cached.nodeSeekPendingPollIds?.length &&
          window?.pages.some((page) => page.nodeSeekPendingPollIds?.length)
        ) {
          if (!canReadReplyWindow() || isTopicAccessNotice(detail) || signal.aborted || (ownsRead && !ownsRead()))
            throw new RequestCanceledError();
          finishDiagnosticTrace(trace, 'success', { itemCount: cached.items.length, resolvedPage: cached.currentPage });
          return cached;
        }
        const topicPage = cached?.nodeSeekPendingPollIds?.length ? cached : undefined;
        const page = await loadReplyPage(detail, replyOrder, pageParam, signal, trace, topicPage);
        if (!topicPage && !signal.aborted && (!ownsRead || ownsRead())) {
          // Infinite queries publish the window after this function returns. Use the same
          // confirmed changes when publishing the page total to the separate topic query.
          const projected = projectReadResult(queryClient, repliesQueryKey, { pages: [page], pageParams: [pageParam] });
          commitReplySnapshot(detail, projected.pages[0]);
        }
        finishDiagnosticTrace(trace, 'success', {
          itemCount: page.items.length,
          hasMore: Boolean(nextReplyPage(page)),
          replyOrder,
          positionKind: pageParam.kind,
          resolvedPage: page.currentPage!
        });
        return page;
      } catch (error) {
        finishDiagnosticTrace(trace, signal.aborted ? 'canceled' : 'failure', {
          source: detail.source,
          reason: signal.aborted ? 'canceled' : normalizeDiagnosticReason(error)
        });
        throw error;
      }
    },
    [
      canReadReplyWindow,
      commitReplySnapshot,
      loadReplyPage,
      openingReplies,
      queryClient,
      repliesQueryKey,
      replyOrder,
      topicDetail
    ]
  );
  const observeExistingWindow = !ordinaryLinuxDoTopic && Boolean(openingReplies || (!targetReply && cachedReplyPages));
  // Ordinary paging and a verification retry must agree on cursor direction and page identity.
  const pageOptions = useMemo(
    () => ({
      queryKey: repliesQueryKey,
      initialPageParam: { kind: 'start' } as const,
      getNextPageParam: nextReplyPage,
      getPreviousPageParam: previousReplyPage,
      retry: false as const
    }),
    [repliesQueryKey]
  );
  const repliesQuery = useInfiniteQuery({
    ...pageOptions,
    subscribed: focused,
    enabled:
      enabled &&
      !replyAccessDenied &&
      readingEntry.ready &&
      !needsOpeningWindow &&
      Boolean(topicDetail) &&
      (openingPending || observeExistingWindow),
    initialData: openingReplies,
    initialDataUpdatedAt: openingReplies ? detailQuery.dataUpdatedAt || undefined : undefined,
    ...((cachedReplyPages ?? openingReplies)?.pages.some((page) => page.nodeSeekPendingPollIds?.length)
      ? { staleTime: 0 }
      : {}),
    refetchOnMount: true,
    queryFn: readReplyForQuery
  });
  useEffect(() => {
    if (replyAccessDenied) return;
    if (
      (readingEntry.ready &&
        !needsOpeningWindow &&
        repliesQuery.data &&
        !repliesQuery.isStale &&
        !queryClient.getQueryState(repliesQueryKey)?.isInvalidated) ||
      repliesQuery.isError
    )
      setEntrySettled(true);
  }, [
    readingEntry.ready,
    needsOpeningWindow,
    replyAccessDenied,
    setEntrySettled,
    repliesQuery.data,
    repliesQuery.isError,
    repliesQuery.isStale,
    repliesQueryIdentity,
    queryClient,
    repliesQueryKey
  ]);

  useEffect(() => {
    if (!openingReplies || queryClient.getQueryData(repliesQueryKey)) return;
    queryClient.setQueryData(repliesQueryKey, openingReplies, { updatedAt: detailQuery.dataUpdatedAt });
  }, [detailQuery.dataUpdatedAt, openingReplies, queryClient, repliesQueryKey]);

  const replyData = replyAccessDenied ? undefined : (repliesQuery.data as ReplyWindow | undefined);
  const [projectReplyPages] = useState(createReplyPageProjection);
  // Keep the last readable window on a failed order change. Its cursors
  // belong to the other order, so only its rows participate in display.
  const displayReplies = useMemo(() => {
    if (
      replyData?.pages.length ||
      !repliesQuery.isError ||
      !enabled ||
      selectedReadBlocked ||
      replyAccessDenied ||
      !isDiscourseSource(selectedSource)
    )
      return replyData;
    const previous = queryClient.getQueryState<ReplyWindow>(otherRepliesQueryKey);
    if (previous?.data?.pages.length && !previous.isInvalidated) return previous.data;
    return replySeed ? firstReplyData(replySeed, 'oldest') : undefined;
  }, [
    replyData,
    repliesQuery.isError,
    enabled,
    selectedReadBlocked,
    replyAccessDenied,
    selectedSource,
    queryClient,
    otherRepliesQueryKey,
    replySeed
  ]);
  const topicReplies = useMemo(() => projectReplyPages(displayReplies), [displayReplies, projectReplyPages]);
  const replyPages = visibleReplyPages(replyData);
  const firstReplyPage = replyPages[0];
  const replyPreviousCursor = firstReplyPage ? previousReplyPage(firstReplyPage, replyPages) : undefined;
  const lastReplyPage = replyPages.at(-1);
  const replyHasPrevious = !replyAccessDenied && Boolean(repliesQuery.hasPreviousPage);
  const replyHasMore = !replyAccessDenied && Boolean(repliesQuery.hasNextPage);
  const nextReplyCursor = useMemo(() => (lastReplyPage ? nextReplyPage(lastReplyPage) : undefined), [lastReplyPage]);
  const replyNextPage = nextReplyCursor?.page ?? null;
  const replyNextOffset = nextReplyCursor?.offset ?? null;

  const replyRowsPartial = Boolean(
    !replyAccessDenied &&
    ((displayReplies !== replyData && topicReplies.length > 0) ||
      replyPages.some((page) => page.completeness !== 'complete') ||
      (!replyData && topicDetail?.replies.length && topicDetail.replyCompleteness !== 'complete'))
  );
  const rebuildReplyWindow = useCallback(
    async (
      detail: TopicDetail,
      windowRun: TopicReadRun,
      refresh: 'topic' | 'replies' | 'partial',
      deleted?: ReplyDeletion
    ) => {
      const ownsWindow = windowRun.isCurrent;
      if (isTopicAccessNotice(detail)) return ownsWindow();
      const wholeTopic = refresh === 'topic';
      const replyKeys = wholeTopic ? [repliesQueryKey, otherRepliesQueryKey] : [repliesQueryKey];
      await Promise.all(replyKeys.map((queryKey) => queryClient.cancelQueries({ queryKey, exact: true })));
      if (!ownsWindow()) return false;

      const fromTopic = wholeTopic && canUseTopicReplies ? firstReplyData(detail, replyOrder) : undefined;
      let rebuilt = fromTopic?.pages[0]?.nodeSeekPendingPollIds?.length ? undefined : fromTopic;
      if (!rebuilt) {
        const cachedWindow = queryClient.getQueryState<ReplyWindow>(repliesQueryKey);
        const retryWindow =
          refresh === 'partial' &&
          !cachedWindow?.isInvalidated &&
          cachedWindow?.data?.pages.some((page) => needsPartialReplyRead(detail.source, page))
            ? cachedWindow.data
            : undefined;
        if (refresh === 'partial' && !retryWindow) return false;
        const pageParams = retryWindow?.pageParams ?? [{ kind: 'start' } as const];
        const resumed = 'signal' in windowRun;
        const queryKey = resumed
          ? [...rebuildRepliesQueryRoot, refresh, 'verification']
          : [...rebuildRepliesQueryRoot, refresh];
        const trace = beginDiagnosticTrace('reply', 'refresh', {
          source: detail.source,
          topicRef: diagnosticRef('topic', `${detail.source}:${detail.id}`),
          replyOrder,
          positionKind: 'start'
        });
        try {
          const queryOptions = {
            queryKey,
            staleTime: 0,
            queryFn: async ({ signal }: QueryFunctionContext) => {
              const results = await Promise.allSettled(
                pageParams.map(async (position, index) => {
                  const cached = retryWindow?.pages[index];
                  if (cached && !needsPartialReplyRead(detail.source, cached)) return cached;
                  if (cached && isDiscourseSource(detail.source)) position = completeWindowCursor(cached);
                  const page = await loadReplyPage(
                    detail,
                    replyOrder,
                    position,
                    signal,
                    trace,
                    cached ?? fromTopic?.pages[0]
                  );
                  return deleted ? removeReplyFromPage(page, deleted) : page;
                })
              );
              return settleReplyPages(
                results,
                retryWindow,
                (reason) =>
                  !isCanceledRequest(reason) && sourceErrorFromUnknown(detail.source, reason).kind === 'ordinary'
              );
            },
            retry: false as const
          };
          await loadTopicQuery(queryClient, queryOptions, resumed ? windowRun : undefined);
          if (!ownsWindow()) {
            finishDiagnosticTrace(trace, 'stale', { reason: 'stale' });
            return false;
          }
          const { pages, failure } = publishedTopicData(queryClient, queryOptions);
          if (failure && retryWindow) {
            if (pages.some((page, i) => page !== retryWindow.pages[i])) {
              queryClient.setQueryData<ReplyWindow>(repliesQueryKey, (current) =>
                current === retryWindow ? { pages, pageParams } : undefined
              );
            }
            throw failure.reason;
          }
          rebuilt = { pages, pageParams };
          const first = pages[0];
          if (!fromTopic && !retryWindow) commitReplySnapshot(detail, first);
          finishDiagnosticTrace(trace, 'success', { resolvedPage: first.currentPage || first.requestedPage });
        } catch (error) {
          if (!ownsWindow()) return false;
          finishDiagnosticTrace(trace, isCanceledRequest(error) ? 'canceled' : 'failure', {
            reason: isCanceledRequest(error) ? 'canceled' : normalizeDiagnosticReason(error)
          });
          throw error;
        } finally {
          queryClient.removeQueries({ queryKey, exact: true });
        }
      }
      if (!ownsWindow()) return false;
      publishReplyWindow(rebuilt);
      if (wholeTopic) queryClient.removeQueries({ queryKey: otherRepliesQueryKey, exact: true });
      clearReplyWindowErrors(wholeTopic ? 'all' : 'current');
      return true;
    },
    [
      canUseTopicReplies,
      clearReplyWindowErrors,
      commitReplySnapshot,
      loadReplyPage,
      otherRepliesQueryKey,
      publishReplyWindow,
      queryClient,
      rebuildRepliesQueryRoot,
      repliesQueryKey,
      replyOrder
    ]
  );
  const showYaohuoLoginForRead = useCallback(
    (reason?: SourceErrorInfo) => {
      if (!interactionActiveRef.current || topicCommands.getCurrentKey() !== selectedTopicKey || !claimLoginPrompt())
        return;
      showYaohuoLogin(
        !reason
          ? '请先登录妖火后再读取。'
          : reason.kind === 'login-expired'
            ? '妖火登录已失效，请重新登录。'
            : reason.message
      );
    },
    [claimLoginPrompt, interactionActiveRef, selectedTopicKey, showYaohuoLogin, topicCommands]
  );
  const handleReadError = useCallback(
    (source: Source, error: unknown, queryKey: ReadRecovery['queryKey'], intent: TopicReadIntent): SourceErrorInfo => {
      const sourceError = sourceErrorFromUnknown(source, error);
      if ((source === 'linuxdo' || source === 'yaohuo') && sourceError.kind === 'verification-required') {
        const { defer, cancel } = intent;
        const isCurrent = () => interactionActiveRef.current && (intent.isCurrent ?? isReadRecoveryCurrent)();
        const present = () => {
          if (!isCurrent()) {
            cancel?.();
            return;
          }
          try {
            const verify = source === 'yaohuo' ? requestYaohuoVerification : showLinuxDoVerification;
            const accepted = verify(sourceError.message, {
              queryKey,
              plans: intent.plans ?? [topicReadPlan, repliesReadPlan],
              isCurrent,
              cancel,
              resume: async (signal) => {
                const ownsRead = () => !signal?.aborted && isCurrent();
                return ownsRead() ? intent.resume({ isCurrent: ownsRead, signal }) : 'stale';
              }
            });
            void Promise.resolve(accepted).then(
              (value) => {
                if (value === false) cancel?.();
              },
              () => cancel?.()
            );
          } catch {
            cancel?.();
          }
        };
        if (defer && !interactionActiveRef.current) defer(present);
        else present();
      } else if (source === 'nodeseek' && sourceError.kind === 'verification-required') {
        requestNodeSeekReadVerification(sourceError.message, queryKey, intent);
      } else if (source === 'yaohuo' && yaohuoErrorRequiresLoginPanel(sourceError)) {
        showYaohuoLoginForRead(sourceError);
      } else if (!isCanceledRequest(error)) {
        notify(sourceError.message);
      }
      return sourceError;
    },
    [
      interactionActiveRef,
      isReadRecoveryCurrent,
      notify,
      requestNodeSeekReadVerification,
      topicReadPlan,
      repliesReadPlan,
      showLinuxDoVerification,
      requestYaohuoVerification,
      showYaohuoLoginForRead
    ]
  );
  const partialReplyFailure =
    !replyCache?.isInvalidated &&
    !repliesQuery.isFetching &&
    !repliesQuery.error &&
    repliesQuery.data?.pages.some((page) => needsPartialReplyRead(selectedSource, page))
      ? selectedSource === 'nodeseek'
        ? PARTIAL_NODESEEK_POLLS
        : PARTIAL_INDEXED_REPLIES
      : null;
  const replyRefreshFailure = replyAccessDenied ? null : (replyWindowFailures.refresh ?? partialReplyFailure);
  useEffect(() => {
    if (
      selectedSource === 'yaohuo' &&
      replyRefreshFailure?.retry.kind === 'manual' &&
      yaohuoErrorRequiresLoginPanel(replyRefreshFailure.error)
    )
      showYaohuoLoginForRead(replyRefreshFailure.error);
  }, [selectedSource, replyRefreshFailure, showYaohuoLoginForRead]);

  useEffect(() => {
    if (!detailQuery.error || handledTopicErrorRef.current === detailQuery.errorUpdatedAt) return;
    handledTopicErrorRef.current = detailQuery.errorUpdatedAt;
    const topic = selectedTopic;
    handleReadError(topic.source, detailQuery.error, topicQueryKey, {
      plans: [topicReadPlan],
      resume: async (read) => {
        try {
          await reloadTopic(read);
          return 'completed';
        } catch (error) {
          if (!read.isCurrent()) return 'stale';
          handledTopicErrorRef.current = queryClient.getQueryState(topicQueryKey)?.errorUpdatedAt ?? 0;
          return sourceReadRecoveryOutcome(topic.source, error);
        }
      }
    });
  }, [
    detailQuery.error,
    detailQuery.errorUpdatedAt,
    topicReadPlan,
    handleReadError,
    reloadTopic,
    selectedTopic,
    queryClient,
    topicQueryKey
  ]);

  const showsQuoteAuthors = topicDetail?.source === 'linuxdo' && !replyAccessDenied;
  const authorReadPlan = showsQuoteAuthors && !topicReadBlocked ? quoteReadPlan : undefined;
  const authorScope =
    authorReadPlan && authorReadPlan.state !== 'blocked' ? JSON.stringify([entryKey, authorReadPlan.cacheScope]) : '';
  const visibleAuthorScope = useCommittedRef(active ? authorScope : '');
  useEffect(() => {
    setAuthorRequests((current) => (current.scope === authorScope ? current : { scope: authorScope, requests: {} }));
  }, [authorScope]);
  const quoteReads = useMemo(() => {
    if (replyAccessDenied) return [];
    return planQuoteReads({
      authorRequests: authorScope && authorScope === authorRequests.scope ? authorRequests.requests : undefined,
      quoteRequests,
      expandedQuotes,
      replies: topicReplies,
      source: selectedSource
    });
  }, [authorRequests, authorScope, expandedQuotes, quoteRequests, replyAccessDenied, selectedSource, topicReplies]);
  const currentQuoteReads = useCommittedRef(quoteReads);
  const authorOnlyQuotedReferences = useMemo(() => {
    const authors = quoteReads.filter((read) => read.authorOnly).map((read) => read.key);
    return authors.length ? new Set(authors) : undefined;
  }, [quoteReads]);
  const quoteQueries = useQueries({
    subscribed: focused,
    queries: quoteReads.map(({ reference, requestedInstances, interactive }) => {
      const readPlan =
        reference.source === selectedSource ? quoteReadPlan : readGateway.getReadPlan(reference.source, 'reply');
      return {
        queryKey: forumQueryKeys.reply(readPlan, reference.topicId, reference.postNumber),
        enabled: enabled && readPlan.state === 'ready' && readPlan.lane !== 'local' && requestedInstances.length > 0,
        queryFn: async ({ signal }: { signal: AbortSignal }) => {
          if (!canReadReplyWindow()) throw new RequestCanceledError();
          const trace = beginDiagnosticTrace('reply', interactive ? 'toggle-quote' : 'prefetch-post', {
            source: reference.source,
            topicRef: diagnosticRef('topic', `${reference.source}:${reference.topicId}`)
          });
          try {
            const loaded = await readGateway.getReply(
              {
                source: reference.source,
                id: reference.topicId,
                floor: reference.postNumber,
                signal
              },
              { plan: readPlan, trace }
            );
            if (sourceDiagnosticSummary(loaded)?.isParseEmpty) {
              throw new Error('引用内容解析为空，无法展开，请重试。');
            }
            finishDiagnosticTrace(trace, 'success');
            return loaded;
          } catch (error) {
            finishDiagnosticTrace(trace, signal.aborted ? 'canceled' : 'failure', {
              source: reference.source,
              reason: signal.aborted ? 'canceled' : normalizeDiagnosticReason(error)
            });
            throw error;
          }
        }
      };
    }),
    combine: combineQuoteQueryResults
  });

  const { loadedQuotedReplies, loadingQuotedFloors } = useMemo(() => {
    const loaded: Record<string, Reply> = {};
    const loading: Record<string, boolean> = {};
    quoteReads.forEach(({ key, requestedInstances }, index) => {
      const result = quoteQueries[index];
      if (result?.data) loaded[key] = result.data;
      if (result && result.fetchStatus !== 'idle') {
        for (const instance of requestedInstances) loading[instance] = true;
      }
    });
    return { loadedQuotedReplies: loaded, loadingQuotedFloors: loading };
  }, [quoteQueries, quoteReads]);

  useEffect(() => {
    if (!active || !isReadRecoveryCurrent()) return;
    quoteReads.forEach(({ reference, key: referenceKey, interactive }, index) => {
      if (!interactive) return;
      const result = quoteQueries[index];
      if (!result?.error || handledQuoteErrorsRef.current[referenceKey] === result.errorUpdatedAt) return;
      handledQuoteErrorsRef.current[referenceKey] = result.errorUpdatedAt;
      const plan = readGateway.getReadPlan(reference.source, 'reply');
      const queryKey = forumQueryKeys.reply(plan, reference.topicId, reference.postNumber);
      handleReadError(reference.source, result.error, queryKey, {
        plans: [plan],
        isCurrent: () =>
          isReadRecoveryCurrent() &&
          currentQuoteReads.current.some((read) => read.key === referenceKey && read.interactive),
        resume: async (read) => {
          if (!canReadReplyWindow() || topicCommands.getCurrentKey() !== selectedTopicKey) return 'stale';
          await queryClient.refetchQueries({ queryKey, exact: true });
          if (!read.isCurrent()) return 'stale';
          const state = queryClient.getQueryState(queryKey);
          handledQuoteErrorsRef.current[referenceKey] = state?.errorUpdatedAt || 0;
          const error = state?.error;
          return error ? sourceReadRecoveryOutcome(reference.source, error) : 'completed';
        }
      });
    });
  }, [
    active,
    canReadReplyWindow,
    currentQuoteReads,
    handleReadError,
    isReadRecoveryCurrent,
    queryClient,
    quoteQueries,
    quoteReads,
    readGateway,
    selectedTopicKey,
    topicCommands
  ]);

  const openTopic = useCallback(
    async (topic: Topic): Promise<ReadResumeOutcome> => {
      const currentKey = topicCommands.getCurrentKey();
      if (currentKey && currentKey !== topicKey(topic)) onOpenTopic(topic);
      return 'completed';
    },
    [onOpenTopic, topicCommands]
  );

  useEffect(() => {
    if (focused) return;
    return queryClient.getQueryCache().subscribe((event) => {
      if (event.type === 'removed' && event.query.queryHash === repliesQueryIdentity) {
        setEntrySettled(false);
        forgetWindow();
      }
    });
  }, [focused, queryClient, repliesQueryIdentity, setEntrySettled, forgetWindow]);

  const releaseEntryForManualRefresh = useCallback(() => {
    setEntrySettled(true);
    cancelPosition();
  }, [cancelPosition, setEntrySettled]);

  const runRefresh = useCallback(
    async function refresh(
      request: RefreshRequest,
      diagnosticTrace?: DiagnosticTrace,
      resumedRead?: ResumedTopicRead
    ): Promise<ReadResumeOutcome> {
      if (
        request.kind !== 'whole' &&
        (!topicDetail || !canReadReplyWindow() || !(resumedRead?.isCurrent ?? ownsReplyVisit)())
      )
        return 'stale';
      const windowRun = resumedRead ?? replyWindows.beginRead(ownsReplyVisit);
      const ownsWindow = windowRun.isCurrent;
      let recoveryKey: QueryKey = repliesQueryKey;
      let command = request;
      async function readBack(
        command: ReplyWrite,
        cursor: ReplyCursorPosition,
        detail: TopicDetail
      ): Promise<ReadResumeOutcome> {
        const targetedCreatedCommand = usesCreatedReplyTarget(command, selectedSource);
        let refreshedDetail = detail;
        if (command.kind !== 'edited' && !targetedCreatedCommand) {
          refreshedDetail = await reloadTopic(windowRun, command.kind === 'deleted' ? command : undefined);
          if (!ownsWindow()) return 'stale';
          if (isTopicAccessNotice(refreshedDetail)) return 'stale';
          if (
            (refreshedDetail.replyCount !== undefined &&
              (!Number.isSafeInteger(refreshedDetail.replyCount) || refreshedDetail.replyCount < 0)) ||
            (command.kind === 'created' && refreshedDetail.replyCount === 0)
          ) {
            throw new Error('原站未返回可定位的最新楼层');
          }
        }
        if (!ownsWindow()) return 'stale';

        const position = replyWritePosition(command, cursor, refreshedDetail.replyCount);
        const reanchor = position.kind === 'start';
        const refreshKey = [
          ...forumQueryKeys.replyRefresh(scopedRepliesQueryKey, cursor.page, cursor.offset, REPLY_PAGE_SIZE),
          command.kind,
          ...(position.kind === 'cursor' && position.endOffset !== undefined ? [position.endOffset] : []),
          ...(resumedRead ? ['verification'] : [])
        ] as const;
        const trace =
          diagnosticTrace ||
          beginDiagnosticTrace('reply', 'refresh', {
            source: selectedTopic.source,
            replyOrder,
            positionKind: targetedCreatedCommand || (reanchor && replyOrder === 'oldest') ? 'target' : position.kind
          });
        const ownsTrace = !diagnosticTrace;
        try {
          recoveryKey = refreshKey;
          const queryOptions = {
            queryKey: refreshKey,
            staleTime: 0,
            queryFn: ({ signal }: QueryFunctionContext) =>
              readAfterReplyWrite(command, refreshedDetail, replyOrder, position, signal, trace, loadReplyPage)
          };
          await loadTopicQuery(queryClient, queryOptions, resumedRead);
          const {
            pages: [page],
            createdTarget
          } = publishedTopicData(queryClient, queryOptions);
          if (!ownsWindow()) {
            if (ownsTrace) finishDiagnosticTrace(trace, 'stale', { reason: 'stale' });
            return 'stale';
          }

          if (targetedCreatedCommand) setEntrySettled(true);
          const centered = reanchor && replyOrder === 'oldest';
          const { edit, updateWindow } = planReplyWriteUpdate(command, selectedTopic.source, position, page);
          if (edit) {
            const committed = commitReplyEdit(
              queryClient,
              replyViewKeys(
                access,
                selectedTopic.id,
                selectedTopic.isPrivateMessage,
                { order: replyOrder, owner: replyWindowOwner },
                edit.reply.floor
              ),
              edit,
              ownsWindow,
              replyTotalChanges(refreshedDetail, page)
            );
            if (!committed) {
              if (ownsTrace) finishDiagnosticTrace(trace, 'stale', { reason: 'stale' });
              return 'stale';
            }
            markQueryStale(queryClient, otherRepliesQueryKey);
          } else {
            publishReplyWindow(updateWindow, centered ? { openingStale: true } : undefined);
            commitReplySnapshot(refreshedDetail, page);
          }
          clearReplyWindowErrors('all');
          if (command.kind === 'created' && createdTarget)
            onReplyLocationResolved(topicLocationForReply(selectedTopic.source, createdTarget));
          if (ownsTrace) {
            finishDiagnosticTrace(trace, 'success', {
              itemCount: page.items.length,
              hasMore: Boolean(page.hasMore)
            });
          } else {
            markDiagnosticStage(trace, 'apply', {
              state: 'refresh-success',
              itemCount: page.items.length
            });
          }
          if (!command.silent) notify('评论已更新');
          return 'completed';
        } catch (error) {
          if (!ownsWindow()) {
            if (ownsTrace) finishDiagnosticTrace(trace, 'stale', { reason: 'stale' });
            return 'stale';
          }
          if (ownsTrace) finishDiagnosticTrace(trace, 'failure', { reason: normalizeDiagnosticReason(error) });
          else
            markDiagnosticStage(trace, 'apply', {
              state: 'refresh-unconfirmed',
              reason: normalizeDiagnosticReason(error)
            });
          throw error;
        } finally {
          queryClient.removeQueries({ queryKey: refreshKey, exact: true });
        }
      }

      try {
        if (command.kind === 'whole') {
          recoveryKey = [...repliesQueryKey, 'whole-refresh'];
          const detail = await reloadTopic(windowRun);
          if (!ownsWindow() || !(await rebuildReplyWindow(detail, windowRun, 'topic'))) return 'stale';
          setWholeTopicRevision((revision) => revision + 1);
          if (!command.silent) notify('主题已更新');
          return 'completed';
        }
        if (!topicDetail) return 'stale';
        if (command.kind !== 'manual' && command.kind !== 'partial') {
          await queryClient.cancelQueries({ queryKey: repliesQueryKey, exact: true });
          if (!ownsWindow()) return 'stale';
          const current = queryClient.getQueryData<ReplyWindow>(repliesQueryKey);
          const cursor = replyWriteCursor(command, current);
          if (cursor) return await readBack(command, cursor, topicDetail);
          // There is no page to patch. Rebuild once under this same read, without replaying the write.
          markQueryStale(queryClient, otherRepliesQueryKey);
          if (command.kind !== 'deleted') command = { kind: 'manual', silent: command.silent };
        }
        if (command.kind !== 'partial') releaseEntryForManualRefresh();
        const mode = command.kind === 'partial' ? 'partial' : 'replies';
        recoveryKey = [...rebuildRepliesQueryRoot, mode];
        if (!(await rebuildReplyWindow(topicDetail, windowRun, mode, command.kind === 'deleted' ? command : undefined)))
          return 'stale';
        if (command.kind !== 'partial' && !command.silent) notify('评论已更新');
        return 'completed';
      } catch (error) {
        if (!ownsWindow()) return 'stale';
        const retry = command.kind === 'manual' ? { ...command, silent: true } : command;
        recordReplyWindowFailure('refresh', { error: sourceErrorFromUnknown(selectedSource, error), retry });
        if ('ownsIntent' in windowRun) {
          const resume = command.kind === 'whole' ? { ...command, silent: true } : command;
          handleReadError(selectedSource, error, recoveryKey, {
            isCurrent: ownsWindow,
            ownsIntent: windowRun.ownsIntent,
            resume: (read) => refresh(resume, undefined, read)
          });
        }
        return sourceReadRecoveryOutcome(selectedSource, error);
      }
    },
    [
      canReadReplyWindow,
      clearReplyWindowErrors,
      commitReplySnapshot,
      handleReadError,
      loadReplyPage,
      notify,
      onReplyLocationResolved,
      otherRepliesQueryKey,
      ownsReplyVisit,
      publishReplyWindow,
      queryClient,
      readGateway,
      rebuildReplyWindow,
      rebuildRepliesQueryRoot,
      recordReplyWindowFailure,
      releaseEntryForManualRefresh,
      reloadTopic,
      repliesQueryKey,
      repliesReadPlan.cacheScope,
      replyOrder,
      replyWindows,
      scopedRepliesQueryKey,
      access,
      replyWindowOwner,
      selectedSource,
      selectedTopic,
      setEntrySettled,
      topicDetail,
      topicQueryKey
    ]
  );
  const reloadWholeTopic = useCallback(
    async (signal?: AbortSignal): Promise<ReadResumeOutcome> => {
      if (selectedReadBlocked) {
        const blockedPlan = topicReadBlocked ? topicReadPlan : repliesReadPlan;
        if (
          blockedPlan.state === 'blocked' &&
          (blockedPlan.reason === 'identity-pending' || blockedPlan.reason === 'identity-unavailable') &&
          isSessionSource(selectedTopic.source)
        ) {
          await onRetryIdentityStatus(selectedTopic.source);
        } else if (
          blockedPlan.state === 'blocked' &&
          blockedPlan.reason === 'login-required' &&
          selectedTopic.source === 'yaohuo'
        ) {
          showYaohuoLoginForRead();
        }
        return 'stale';
      }
      releaseEntryForManualRefresh();
      if (!signal) return runRefresh({ kind: 'whole' });
      const window = replyWindows.beginRead(ownsReplyVisit);
      return runRefresh({ kind: 'whole' }, undefined, {
        isCurrent: () => !signal.aborted && window.isCurrent(),
        signal
      });
    },
    [
      ownsReplyVisit,
      onRetryIdentityStatus,
      releaseEntryForManualRefresh,
      repliesReadPlan,
      replyWindows,
      runRefresh,
      selectedReadBlocked,
      selectedTopic,
      showYaohuoLoginForRead,
      topicReadBlocked,
      topicReadPlan
    ]
  );
  const verifyNodeSeek = useCallback(() => {
    if (selectedSource !== 'nodeseek' || !interactionActiveRef.current) return;
    const run = replyWindows.beginRead(ownsReplyVisit);
    const message = detailQuery.error
      ? sourceErrorFromUnknown(selectedSource, detailQuery.error).message
      : 'NodeSeek 需要完成 Cloudflare 验证';
    requestNodeSeekReadVerification(message, topicQueryKey, {
      ownsIntent: run.ownsIntent,
      resume: (read) => runRefresh({ kind: 'whole', silent: true }, undefined, read)
    });
  }, [
    ownsReplyVisit,
    detailQuery.error,
    interactionActiveRef,
    replyWindows,
    requestNodeSeekReadVerification,
    runRefresh,
    selectedSource,
    topicQueryKey
  ]);

  const loadReplyEdge = useCallback(
    async (
      edge: ReplyWindowEdge,
      {
        silent = false,
        expectedCursor,
        resumedRead
      }: { silent?: boolean; expectedCursor?: ReplyCursorPosition; resumedRead?: ResumedTopicRead } = {}
    ): Promise<ReadResumeOutcome> => {
      if (!canReadReplyWindow() || !(resumedRead?.isCurrent ?? isReadRecoveryCurrent)()) return 'stale';
      if (isReplyWindowFetching()) return resumedRead ? 'stale' : 'completed';
      const before = queryClient.getQueryState<ReplyWindow>(repliesQueryKey);
      const cursor = replyEdgePosition(before?.data, edge);
      if (expectedCursor && !matchesReplyCursor(cursor, expectedCursor)) return 'stale';
      if (cursor.kind !== 'cursor') return 'completed';

      const run = replyWindows.beginRead(ownsReplyVisit);
      const ownsRead = resumedRead ? () => resumedRead.isCurrent() && run.ownsIntent() : run.isCurrent;
      if (resumedRead) {
        const outcome = await resumeInfiniteQueryPage<ReplyPage, ReplyPageParam>(
          queryClient,
          {
            ...pageOptions,
            enabled: false,
            queryFn: (context) => readReplyForQuery(context, ownsRead)
          },
          { kind: edge === 'start' ? 'previous' : 'next', pageParam: cursor },
          ownsRead,
          resumedRead.signal
        );
        if (outcome.kind === 'stale') return 'stale';
        if (outcome.kind === 'failed') return sourceReadRecoveryOutcome(selectedTopic.source, outcome.error);
      } else if (edge === 'start') await repliesQuery.fetchPreviousPage();
      else await repliesQuery.fetchNextPage();
      if (!ownsRead() || !canReadReplyWindow()) return 'stale';

      const after = queryClient.getQueryState<ReplyWindow>(repliesQueryKey);
      if (after?.error && after.errorUpdateCount !== before?.errorUpdateCount) {
        return sourceReadRecoveryOutcome(selectedTopic.source, after.error);
      }
      if (!after?.data || after.data.pages.length <= (before?.data?.pages.length ?? 0)) return 'stale';
      const index = edge === 'start' ? 0 : -1;
      const loaded = after.data.pages.at(index);
      if (!loaded || !matchesReplyCursor(after.data.pageParams.at(index), cursor)) return 'stale';

      recordReplyWindowFailure(edge, null);
      if (!silent && isReadRecoveryCurrent()) {
        const direction = edge === 'end' ? '' : replyOrder === 'newest' ? '更新' : '更早';
        notify(`已加载 ${loaded.items.length} 条${direction}回复`);
      }
      return 'completed';
    },
    [
      ownsReplyVisit,
      canReadReplyWindow,
      isReadRecoveryCurrent,
      isReplyWindowFetching,
      notify,
      pageOptions,
      queryClient,
      readReplyForQuery,
      recordReplyWindowFailure,
      repliesQuery.fetchNextPage,
      repliesQuery.fetchPreviousPage,
      repliesQueryKey,
      replyOrder,
      replyWindows,
      selectedTopic.source
    ]
  );
  // Only a new user action can reopen login within this topic visit. A silent
  // readback or a resumed verification belongs to the existing action.
  const startRefresh = useCallback(
    async (
      request:
        | ReplyRefreshCommand
        | { kind: 'whole'; signal?: AbortSignal }
        | { kind: 'retry'; failure: ReplyFailure | null; resumedRead?: ResumedTopicRead },
      trace?: DiagnosticTrace
    ): Promise<ReadResumeOutcome> => {
      const resumedRead = request.kind === 'retry' ? request.resumedRead : undefined;
      if (
        request.kind === 'retry' &&
        (!canReadReplyWindow() || !(resumedRead?.isCurrent ?? isReadRecoveryCurrent)() || isReplyWindowFetching())
      )
        return 'stale';
      const command = request.kind === 'retry' ? request.failure?.retry : request;
      if (!command) return 'completed';
      const signal = request.kind === 'whole' ? request.signal : undefined;
      if (command.kind === 'whole' && (signal?.aborted || !interactionActiveRef.current)) return 'stale';
      if (request.kind === 'manual' && (!topicDetail || !canReadReplyWindow() || !ownsReplyVisit())) return 'stale';

      if (
        !resumedRead &&
        (request.kind === 'whole' || request.kind === 'retry' || (request.kind === 'manual' && !request.silent))
      )
        allowNextPrompt();

      if (command.kind === 'whole')
        return resumedRead
          ? runRefresh({ kind: 'whole', silent: true }, undefined, resumedRead)
          : reloadWholeTopic(signal);
      if (command.kind !== 'edge') return runRefresh(command, trace, resumedRead);
      if (command.position.kind !== 'cursor') return 'stale';
      return loadReplyEdge(command.edge, { silent: true, expectedCursor: command.position, resumedRead });
    },
    [
      allowNextPrompt,
      canReadReplyWindow,
      interactionActiveRef,
      isReadRecoveryCurrent,
      isReplyWindowFetching,
      loadReplyEdge,
      ownsReplyVisit,
      reloadWholeTopic,
      runRefresh,
      topicDetail
    ]
  );
  const refreshWholeTopic = useCallback(
    (signal?: AbortSignal) => startRefresh({ kind: 'whole', signal }),
    [startRefresh]
  );
  const refreshTopicReplies = useCallback(
    (command: ReplyRefreshCommand = { kind: 'manual' }, trace?: DiagnosticTrace) => startRefresh(command, trace),
    [startRefresh]
  );
  const retryFailedReplies = useCallback(
    (edge?: ReplyWindowEdge) =>
      startRefresh({ kind: 'retry', failure: edge ? replyWindowFailures[edge] : replyRefreshFailure }),
    [replyWindowFailures, replyRefreshFailure, startRefresh]
  );

  useEffect(() => {
    const { error, errorUpdateCount } = repliesQuery;
    if (!active || replyAccessDenied || !error) return;
    const handled = handledRepliesErrorRef.current;
    if (
      handled?.queryIdentity === repliesQueryIdentity &&
      handled.count === errorUpdateCount &&
      handled.error === error
    )
      return;
    handledRepliesErrorRef.current = { queryIdentity: repliesQueryIdentity, count: errorUpdateCount, error };
    const failedEdge = repliesQuery.isFetchPreviousPageError
      ? ('start' as const)
      : repliesQuery.isFetchNextPageError
        ? ('end' as const)
        : undefined;
    const slot = failedEdge || 'refresh';
    const failure: ReplyFailure = {
      error: sourceErrorFromUnknown(selectedSource, error),
      retry: failedEdge
        ? { kind: 'edge', edge: failedEdge, position: replyEdgePosition(repliesQuery.data, failedEdge) }
        : { kind: 'manual', silent: true }
    };
    recordReplyWindowFailure(slot, failure);
    handleReadError(selectedSource, error, repliesQueryKey, {
      resume: (read) => startRefresh({ kind: 'retry', failure, resumedRead: read })
    });
  }, [
    active,
    handleReadError,
    replyAccessDenied,
    repliesQuery.data,
    repliesQuery.error,
    repliesQuery.errorUpdateCount,
    repliesQuery.isFetchNextPageError,
    repliesQuery.isFetchPreviousPageError,
    repliesQueryIdentity,
    repliesQueryKey,
    startRefresh,
    selectedSource,
    recordReplyWindowFailure
  ]);

  useLayoutEffect(
    () => replyWindows.dismissContinuation,
    [active, repliesQueryIdentity, locationInput, selectedReadBlocked, replyWindows]
  );

  const cancelReplyLocation = useCallback(() => {
    if (currentCommand.current !== command) return;
    cancelPosition();
    const queryKey = replyWindows.cancelLocation();
    if (queryKey) void queryClient.cancelQueries({ queryKey });
  }, [command, currentCommand, cancelPosition, queryClient, replyWindows]);

  async function loadTarget(
    target: ReplyLocationTarget,
    silent: boolean,
    { settle, defer }: LocationRecovery
  ): Promise<ReadResumeOutcome> {
    if (!active || !topicDetail || !canReadReplyWindow()) return 'stale';
    setEntrySettled(true);
    replyWindows.dismissContinuation();
    if (topicLocationForReply(selectedTopic.source, target, topicDetail).kind === 'opening') {
      replyWindows.invalidate();
      return 'completed';
    }
    const commentId =
      target.commentId && Number.isSafeInteger(target.commentId) && target.commentId > 0 ? target.commentId : undefined;
    const floor = target.floor && Number.isSafeInteger(target.floor) && target.floor > 0 ? target.floor : undefined;
    if ((target.commentId !== undefined && !commentId) || (!commentId && !floor)) {
      if (!silent) notify('目标楼层未找到');
      return 'failed';
    }
    const pageHint =
      target.pageHint && Number.isSafeInteger(target.pageHint) && target.pageHint > 0 ? target.pageHint : undefined;
    const expectedAuthorUsername = target.expectedAuthorUsername?.trim().toLowerCase();
    if (target.expectedAuthorUsername !== undefined && !expectedAuthorUsername) {
      if (!silent) notify('目标楼层未找到');
      return 'failed';
    }
    const normalizedTarget: ReplyLocationTarget = {
      ...(target.readingResume ? { readingResume: true } : {}),
      ...(commentId ? { commentId } : {}),
      ...(floor ? { floor } : {}),
      ...(pageHint ? { pageHint } : {}),
      ...(expectedAuthorUsername ? { expectedAuthorUsername } : {})
    };
    const loadedReply = findReplyLocation(topicReplies, normalizedTarget);
    // Cancellation can restore another window. Recheck freshness even when the pages are unchanged.
    const hasTarget = (pages: typeof replyData) =>
      (pages === replyData ? loadedReply : findReplyLocation(mergedReplyPages(pages), normalizedTarget)) &&
      (!target.readingResume || !queryClient.getQueryState(repliesQueryKey)?.isInvalidated);
    if (hasTarget(replyData)) {
      replyWindows.invalidate();
      return 'completed';
    }
    const targetQueryKey = [
      ...targetReplyQueryRoot,
      floor ?? null,
      commentId ?? null,
      pageHint ?? null,
      expectedAuthorUsername ?? null
    ] as const;
    const windowRun = replyWindows.beginLocation(ownsReplyVisit, targetReplyQueryRoot);
    const ownsTargetWindow = windowRun.isCurrent;
    const loadTargetWindow = async (resumedRead?: ResumedTopicRead, cursor?: NodeSeekReplySearchCursor) => {
      const ownsWindow = resumedRead?.isCurrent ?? ownsTargetWindow;
      const segmentKey = cursor ? [...targetQueryKey, 'continue', cursor.nextPage] : targetQueryKey;
      const entryResume =
        !resumedRead && normalizedTarget.readingResume && floor === prefetchedResumeFloor
          ? getQueryEntry<PrefetchedResumePage>(queryClient, entryResumeQueryKey)
          : undefined;
      const queryKey = resumedRead ? [...segmentKey, 'verification'] : segmentKey;
      if (!ownsWindow()) {
        return 'stale' as const;
      }
      await queryClient.cancelQueries({
        queryKey: repliesQueryKey,
        exact: true,
        predicate: (query) => query.getObserversCount() <= 1
      });
      if (!ownsWindow()) {
        return 'stale' as const;
      }
      if (hasTarget(queryClient.getQueryData(repliesQueryKey))) return 'completed' as const;
      const currentDetail = queryClient.getQueryData<TopicDetail>(topicQueryKey) || topicDetail;
      const trace = beginDiagnosticTrace('reply', 'load-more', {
        source: selectedTopic.source,
        topicRef: diagnosticRef('topic', `${selectedTopic.source}:${currentDetail.id}`),
        replyOrder,
        positionKind: 'target'
      });
      const discardStaleTarget = () => {
        queryClient.removeQueries({ queryKey, exact: true });
        finishDiagnosticTrace(trace, 'stale', {
          source: selectedTopic.source,
          reason: 'stale',
          replyOrder,
          positionKind: 'target'
        });
        return 'stale' as const;
      };
      try {
        const position = {
          kind: 'target',
          target: cursor ? { ...normalizedTarget, nodeSeekScan: cursor } : normalizedTarget
        } satisfies ReplyPageParam;
        const queryOptions = {
          queryKey,
          queryFn: async ({ signal }: QueryFunctionContext) => ({
            pages: [await loadReplyPage(currentDetail, replyOrder, position, signal, trace)]
          })
        };
        let prefetched: PrefetchedResumePage | undefined;
        if (entryResume) {
          try {
            if (entryResume.state.status === 'error') throw entryResume.state.error;
            if (!entryResume.state.data) await entryResume.promise;
            if (getQueryEntry(queryClient, entryResumeQueryKey) === entryResume) prefetched = entryResume.state.data;
          } catch (error) {
            if (!isCancelledError(error) || !ownsWindow()) throw error;
          }
          if (!ownsWindow()) return discardStaleTarget();
        }
        if (!prefetched) await loadTopicQuery(queryClient, queryOptions, resumedRead);
        if (!ownsWindow()) return discardStaleTarget();
        const [page] = (prefetched ?? publishedTopicData(queryClient, queryOptions)).pages;
        if (prefetched && page.isPrivateMessage) throw new RequestCanceledError();
        const resolvedPage = page.currentPage!;
        const resolvedReply = resolveReplyTarget(page.items, normalizedTarget);
        if (!resolvedReply) throw new Error('目标楼层未找到或引用不匹配');
        if (prefetched && page.reading?.readPostNumbers?.length)
          reading.observe(
            [{ topicId: currentDetail.id, readPostNumbers: page.reading.readPostNumbers }],
            prefetched.readingRequest
          );
        const resolvedOffset = page.currentOffset ?? null;
        const reusableReadingWindow =
          ordinaryLinuxDoTopic &&
          (target.readingResume || (!silent && readGateway.reading.scope())) &&
          isSoleTopicRoute();
        const openingStale =
          (page.totalCount !== undefined && page.totalCount !== currentDetail.replyCount) ||
          (page.replyWatermark !== undefined && page.replyWatermark !== currentDetail.replyWatermark);
        publishReplyWindow(
          { pages: [page], pageParams: [replyCursor(resolvedPage, resolvedOffset)] },
          reusableReadingWindow ? undefined : { openingStale }
        );
        commitReplySnapshot(currentDetail, page);
        clearReplyWindowErrors('edges');
        if (prefetched) queryClient.removeQueries({ queryKey: entryResumeQueryKey, exact: true });
        else queryClient.removeQueries({ queryKey, exact: true });
        finishDiagnosticTrace(trace, 'success', {
          itemCount: page.items.length,
          hasMore: Boolean(nextReplyPage(page)),
          replyOrder,
          positionKind: 'target',
          resolvedPage
        });
        return 'completed' as const;
      } catch (error) {
        if (!ownsWindow()) return discardStaleTarget();
        finishDiagnosticTrace(trace, isCanceledRequest(error) ? 'canceled' : 'failure', {
          source: selectedTopic.source,
          reason: isCanceledRequest(error) ? 'canceled' : normalizeDiagnosticReason(error)
        });
        throw error;
      } finally {
        if (resumedRead) queryClient.removeQueries({ queryKey, exact: true });
      }
    };
    let cursor: NodeSeekReplySearchCursor | undefined;
    try {
      for (;;) {
        try {
          return await loadTargetWindow(undefined, cursor);
        } catch (error) {
          if (!(error instanceof NodeSeekReplySearchIncomplete) || selectedTopic.source !== 'nodeseek') throw error;
          if (!interactionActiveRef.current || !ownsTargetWindow()) return 'stale';
          const proceed = await replyWindows.waitForContinuation(windowRun);
          if (!proceed || !ownsTargetWindow()) return 'stale';
          cursor = error.cursor;
        }
      }
    } catch (error) {
      const finish = (outcome: ReadResumeOutcome) => {
        if (windowRun.ownsIntent()) replyWindows.cancelLocation();
        settle(outcome);
        return outcome;
      };
      const resume = async (resumedRead: ResumedTopicRead) => {
        queryClient.removeQueries({ queryKey: targetQueryKey, exact: true });
        try {
          return finish(await loadTargetWindow(resumedRead, cursor));
        } catch (retryError) {
          return finish(
            resumedRead.signal?.aborted ? 'stale' : sourceReadRecoveryOutcome(selectedTopic.source, retryError)
          );
        }
      };
      handleReadError(selectedTopic.source, error, targetQueryKey, {
        isCurrent: ownsTargetWindow,
        ownsIntent: windowRun.ownsIntent,
        resume,
        cancel: () => finish('failed'),
        defer
      });
      return sourceReadRecoveryOutcome(selectedTopic.source, error);
    }
  }

  useEffect(() => {
    if (command && readingEntry.location?.kind === 'opening') replyWindows.invalidate();
  }, [readingEntry.location?.kind, command, replyWindows]);

  const targetReplyKey = useMemo(() => {
    if (!command || !targetReply || !readingEntry.canResolveTarget) return;
    const reply = resolveReplyTarget(topicReplies, targetReply);
    return reply && replyRenderKey(reply);
  }, [command, readingEntry.canResolveTarget, targetReply, topicReplies]);

  const loadPreviousReplies = useCallback(
    (options?: { silent?: boolean }) => loadReplyEdge('start', options),
    [loadReplyEdge]
  );

  const loadMoreReplies = useCallback(
    // A delayed scroll can outlive its page while the query already points at the following one.
    (options?: { silent?: boolean }) => loadReplyEdge('end', { ...options, expectedCursor: nextReplyCursor }),
    [loadReplyEdge, nextReplyCursor]
  );

  const toggleTopicBodyQuote = useCallback(
    async ({
      instanceKey,
      prefetch,
      quotedPost,
      reference
    }: ToggleTopicBodyQuoteOptions): Promise<ReadResumeOutcome> => {
      if (!canReadReplyWindow()) return 'stale';
      const readPlan = readGateway.getReadPlan(reference.source, 'reply');
      if (readPlan.state === 'blocked') return 'stale';
      if (
        prefetch === 'author' &&
        (!authorScope || visibleAuthorScope.current !== authorScope || reference.source !== 'linuxdo')
      )
        return 'stale';
      if (!prefetch && topicQuotes.isExpanded(instanceKey)) {
        topicQuotes.changeExpanded(instanceKey, false);
        return 'completed';
      }
      const cachedTopic =
        reference.postNumber === 1
          ? queryClient.getQueryData<TopicDetail>(
              forumQueryKeys.topic(readGateway.getReadPlan(reference.source, 'topic'), reference.topicId)
            )
          : undefined;
      const reusableCandidate = quotedPost || (cachedTopic ? topicOpeningPostAsReply(cachedTopic) : undefined);
      const reusableQuotedPost = reusableCandidate
        ? prepareReplyContent(reusableCandidate, reference.source, 'quoted-reply')
        : undefined;
      if (readPlan.lane === 'local' && !reusableQuotedPost) {
        if (!prefetch) {
          topicQuotes.changeExpanded(instanceKey, true);
          notify('引用楼层未加载');
        }
        return 'failed';
      }
      const queryKey = forumQueryKeys.reply(readPlan, reference.topicId, reference.postNumber);
      const queryState = queryClient.getQueryState(queryKey);
      if (!reusableQuotedPost && queryState?.status === 'error') {
        handledQuoteErrorsRef.current[quotedPostReferenceKey(reference)] = queryState.errorUpdatedAt;
        void queryClient.refetchQueries({ queryKey, exact: true });
      }
      if (reusableQuotedPost) queryClient.setQueryData(queryKey, reusableQuotedPost);
      if (prefetch === 'author') {
        setAuthorRequests((current) => ({
          scope: authorScope,
          requests: {
            ...(current.scope === authorScope ? current.requests : {}),
            [instanceKey]: { prefetch, reference }
          }
        }));
      } else setQuoteRequests((current) => ({ ...current, [instanceKey]: { prefetch, reference } }));
      if (!prefetch) {
        topicQuotes.changeExpanded(instanceKey, true);
      }
      return 'completed';
    },
    [authorScope, canReadReplyWindow, visibleAuthorScope, notify, queryClient, readGateway, topicQuotes]
  );

  const toggleReplyQuote = useCallback(
    ({ replyKey, reference, quotedReply, occurrence }: ToggleReplyQuoteOptions) => {
      if (selectedTopic.source !== reference.source) {
        notify('引用楼层未加载');
        return;
      }
      return toggleTopicBodyQuote({
        instanceKey: replyQuotedPostInstanceKey(replyKey, reference, occurrence),
        reference,
        quotedPost: quotedReply
      });
    },
    [notify, selectedTopic, toggleTopicBodyQuote]
  );

  const currentTopicKey = topicDetail ? topicKey(topicDetail) : selectedTopicKey;
  const topicError =
    !topicDetail && detailQuery.error ? sourceErrorFromUnknown(selectedTopic.source, detailQuery.error) : null;
  const topicFavorite = Boolean(readerData.favorites[currentTopicKey]);
  const unreadReplyCount =
    !ordinaryLinuxDoTopic && typeof topicDetail?.replyCount === 'number'
      ? Math.max(0, topicDetail.replyCount - (currentBaseline?.replyCount ?? topicDetail.replyCount))
      : 0;
  const lastReadFloor = ordinaryLinuxDoTopic ? readingEntry.baseline : currentBaseline?.replyWatermark;
  return {
    ...(lastReadFloor !== undefined ? { newReplyFloorStart: lastReadFloor + 1 } : {}),
    readingEntry: { ...readingEntry, targetReplyKey },
    readingRuntime: ordinaryLinuxDoTopic ? readGateway.reading : undefined,
    hasNewReplies:
      ordinaryLinuxDoTopic &&
      Boolean(
        readingEntry.baseline &&
        Math.max(topicDetail?.reading?.highestPostNumber || 0, readingEntry.highest || 0) > readingEntry.baseline
      ),

    currentTopicKey,
    loadPreviousReplies,
    loadMoreReplies,
    cancelReplyLocation,
    ...(active && replySearchChoice?.isCurrent() ? { continueReplySearch: replySearchChoice.proceed } : {}),
    requestReplyLocation,
    loadedQuotedReplies,
    authorOnlyQuotedReferences,
    loadingMoreReplies: !replyAccessDenied && (loadingTargetReply || repliesQuery.isFetchingNextPage),
    loadingPreviousReplies: !replyAccessDenied && repliesQuery.isFetchingPreviousPage,
    loadingQuotedFloors,
    openTopic,
    refreshTopicReplies,
    refreshWholeTopic,
    verifyNodeSeek,
    wholeTopicRevision,
    verifyLinuxDo() {
      if (selectedSource !== 'linuxdo') return;
      return showLinuxDoVerification(topicError?.message, {
        queryKey: [...topicQueryKey, 'manual-verification'],
        plans: [topicReadPlan, repliesReadPlan],
        isCurrent: isReadRecoveryCurrent,
        resume: refreshWholeTopic
      });
    },
    repliesError: replyAccessDenied
      ? null
      : replyRefreshFailure?.error ||
        (repliesQuery.error && !repliesQuery.isFetchPreviousPageError && !repliesQuery.isFetchNextPageError
          ? sourceErrorFromUnknown(selectedTopic.source, repliesQuery.error)
          : null),
    replyStartError: replyAccessDenied ? null : replyWindowFailures.start?.error || null,
    replyEndError: replyAccessDenied ? null : replyWindowFailures.end?.error || null,
    replyWindowOwner,
    repliesLoading:
      enabled &&
      !replyAccessDenied &&
      Boolean(topicDetail) &&
      ((repliesQuery.isPending &&
        !repliesQuery.data &&
        (openingPending || loadingTargetReply || repliesQuery.isFetching)) ||
        (Boolean(replyWindowFailures.refresh) && detailQuery.isFetching)),
    retryReplies: retryFailedReplies,
    replyRowsPartial,
    replyHasPrevious,
    replyHasMore,
    replyPreviousCursor,
    replyNextOffset,
    replyNextPage,
    toggleReplyQuote,
    toggleTopicBodyQuote,
    topicBusy: enabled && (detailQuery.isPending || (!topicDetail && detailQuery.isFetching)),
    topicDetail,
    topicError,
    topicFavorite,
    topicQueryKey,
    topicReplies,
    unreadReplyCount
  };
}
