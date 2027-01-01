import { useCallback, useEffect, useMemo, useState } from 'react';
import { hashKey, skipToken, useQueryClient, useQuery, type Query } from '@tanstack/react-query';
import type { ReplyLocationTarget, TopicDetail, Topic } from '@/domain/forum/models';
import { samePageParam } from '@/platform/query/useFirstPageInfiniteQuery';
import { topicKey } from '@/domain/forum/entityKeys';
import { NodeSeekReplySearchIncomplete } from '@/domain/forum/replySearchContinuation';
import type { ReadResumeOutcome } from '@/domain/session/sessionContracts';
import type { ReplyRefreshCommand, TopicReadRecovery } from './model/types';
import {
  firstReplyData,
  mergedReplyPages,
  needsPartialReplyRead,
  pageCursor,
  createReplyPageProjection,
  reverseCompleteWindow,
  type ReplyWindow,
  type RefreshAnchor,
  type ReplyPage,
  type ReplyWindowEdge
} from './model/replyPagination';
import { filterTopicReplies } from './model/topicDerivedData';
import { topicEntryVisibility } from './model/topicEntryVisit';
import { useTopicReadingEntry } from './useTopicReadingEntry';
import { useTopicLocationRequest, resolveReplyTarget, type WindowResult } from './useTopicLocationRequest';
import { useTopicReplyWindow, type ReplyFailure, type RefreshRequest } from './useTopicReplyWindow';
import { useTopicExtras } from './useTopicExtras';
import { useYaohuoOpeningPage } from './useYaohuoOpeningPage';
import { topicWindowReads, type TopicReadRun } from './topicWindowReads';
import { RestrictedTopicError, sourceErrorFromUnknown, sourceReadRecoveryOutcome } from '@/sources/sourceErrors';
import { claimReadError, markQueryStale } from '@/platform/query/queryEntry';
import { beginDiagnosticTrace, finishDiagnosticTrace, markDiagnosticStage } from '@/platform/diagnostics/diagnostics';
import type { DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import { useTopicAccess, type TopicAccess } from './topicAccess';
import { useReadingPreview, useTopicAdmission } from './readingPreview';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { useScopedVisit } from '@/ui/hooks/useScopedVisit';
import { yaohuoReadBlock } from '@/ui/yaohuoReadAccess';
import { useTopicQuotes } from './topicQuotes';
import { floorMenu, pageReader, readMenuWindow } from './topicPages';

type Move = { kind: 'location'; target: ReplyLocationTarget };
type Read = RefreshRequest | Move | (Extract<ReplyFailure['retry'], { kind: 'edge' }> & { silent?: boolean });
type Progress = TopicReadRun & { read: Read; owner: string };

export type TopicScreenRead = Omit<ReturnType<typeof useTopicController>, 'replyView' | 'foreground'>;

export function useTopicController(input: TopicAccess) {
  const visit = useTopicAccess(input);
  const { topic, key, owns, access, permits } = visit;
  const { focused, appActive, readGateway, topicSession, location } = input;
  const { source } = topic;
  const { replyOrder: order } = topicSession.state;
  const { position } = topicSession.commands;
  const client = useQueryClient();
  const admission = useTopicAdmission(visit);
  const { entry, topicQueryKey } = admission;
  const [handled] = useState(() => new WeakMap<Query, number>());
  const [wholeTopicRevision, increment] = useState(0);
  const [progress, setProgress] = useState<Progress>();
  const blocked = yaohuoReadBlock(access.topic);
  const query = useQuery({
    queryKey: topicQueryKey,
    queryFn: entry.read(admission.visit),
    enabled: focused && !blocked,
    subscribed: focused,
    retryOnMount: admission.retry,
    structuralSharing: false
  });
  const window = useTopicReplyWindow(client, topicQueryKey, access, order, focused, input.isSoleTopicRoute);
  const { reads, publish, failures } = window;
  const { repliesKey } = window.view;
  const openingPage = useYaohuoOpeningPage(
    visit,
    topicQueryKey,
    focused && !blocked && query.fetchStatus === 'idle' ? query.data?.yaohuoContinuation : undefined,
    publish.restricted
  );
  const openingError = query.error ? sourceErrorFromUnknown(source, query.error) : null;
  const restricted =
    blocked ??
    yaohuoReadBlock(
      access.topic,
      openingError,
      openingPage?.error,
      failures.refresh?.error,
      failures.start?.error,
      failures.end?.error
    );
  const detail = restricted ? null : (query.data ?? null);
  const topicError = restricted ?? openingError;
  const pages = useQuery<ReplyWindow>({
    queryKey: repliesKey,
    queryFn: skipToken,
    subscribed: focused,
    structuralSharing: false
  });
  const available = pages.data;
  const previousOrder = reads.previous();
  const fallback = useMemo(() => {
    if (available || !detail) return;
    // A reply-only refresh leaves the opening rows untouched. Switch order
    // from the live window when complete, otherwise read the requested edge.
    if (!previousOrder?.data) return firstReplyData(detail, order);
    if (!previousOrder.isInvalidated) return reverseCompleteWindow(previousOrder.data);
  }, [available, detail, previousOrder, order]);
  const seedUpdatedAt = previousOrder?.data ? previousOrder.dataUpdatedAt : query.dataUpdatedAt;
  const readable = detail && !detail.accessRequirement && access.replies.state === 'ready';
  const visible = readable ? available : undefined;
  const retained = readable && !available && failures.refresh && source === 'linuxdo' ? previousOrder?.data : undefined;
  const project = useMemo(createReplyPageProjection, []);
  const {
    items: topicReplies,
    previewGap,
    partial
  } = useMemo(() => project(visible ?? retained), [project, visible, retained]);
  const repairPages = visible?.pages.some((page) => needsPartialReplyRead(source, page));
  const repairError =
    repairPages || previewGap
      ? { message: '部分回复未能载入，请重试', kind: 'ordinary' as const, retryable: true }
      : null;
  const read = pageReader(client, visit);
  const preview = useReadingPreview(visit, admission, read);
  const replyFloorMenuQuery = floorMenu(client, visit, topicQueryKey, detail, window.owner, read);
  function restrictCurrentTopic(error: RestrictedTopicError) {
    if (
      error.topic.source !== source ||
      error.topic.id !== topic.id ||
      !permits(access.topic) ||
      !permits(access.replies)
    )
      return false;
    publish.restricted(error.topic);
    return true;
  }
  const quotes = useTopicQuotes(visit, admission.owner, readable ? detail : null, restrictCurrentTopic);
  useTopicExtras(
    readGateway,
    window.view,
    focused && query.fetchStatus === 'idle' ? detail?.pendingOpening : undefined
  );
  const reading = useTopicReadingEntry({
    active: focused && appActive,
    focused,
    topic,
    detail,
    updatedAt: query.dataUpdatedAt,
    location,
    visit: admission.visit,
    gateway: readGateway,
    commit: input.commitReaderData,
    hasCachedFloor: (floor) => !!resolveReplyTarget(topicReplies, { floor, readingResume: true }, 'cache')
  });
  const foreground = useScopedVisit(focused && appActive ? visit.scope : null);
  const orderVisit = useScopedVisit(focused ? visit.scope + order : null);
  const owner = hashKey(repliesKey);
  const stopPages = useCallback(
    (task?: Progress) => {
      if (!task?.pending) return;
      for (const queryKey of task.pending) void client.cancelQueries({ queryKey, exact: true });
      task.pending.clear();
    },
    [client]
  );
  useEffect(() => {
    if (!progress?.pending) return;
    if (!focused || owner !== progress.owner) stopPages(progress);
    return () => stopPages(progress);
  }, [progress, owner, focused, stopPages]);
  const pending = progress?.owner === owner && progress.isCurrent() ? progress.read : undefined;
  const staleOrder =
    !!previousOrder?.data && (previousOrder.dataUpdatedAt > pages.dataUpdatedAt || progress?.read.kind === 'created');
  const needsStart =
    !available ||
    staleOrder ||
    !!client.getQueryState(repliesKey)?.isInvalidated ||
    (entry.ordinaryLinuxDoTopic && !!available.pages[0]?.previousPage);
  const visibility = topicEntryVisibility(topic, detail).kind;
  const intent = useTopicLocationRequest({
    input: {
      scope: visit.scope,
      entry: location && JSON.stringify([input.routeKey, key, location]),
      reader:
        source === 'linuxdo' &&
        input.linuxDoReader &&
        (visibility === 'public' || (!detail && visibility === 'unresolved'))
          ? JSON.stringify([input.routeKey, key, input.linuxDoReader])
          : undefined,
      confirmed: !!input.linuxDoIdentityKey
    },
    session: topicSession,
    active: focused && appActive,
    focused,
    detail,
    replies: topicReplies,
    // A previous order can still display its centered window while we fetch the first page.
    firstWindowReady: !needsStart && !!visible && !pending && !failures.refresh && !repairError,
    ownsVisit: owns,
    choose: reading.choose,
    load: (target, recovery) => run({ kind: 'location', target }, recovery)
  });

  const cursors = { start: pageCursor('start', visible), end: pageCursor('end', visible) };

  const verifyOpening =
    topicError?.kind === 'verification-required' && (source === 'linuxdo' || source === 'nodeseek')
      ? () => {
          const isCurrent = () => foreground.isCurrent() && owns();
          if (!isCurrent()) return;
          return visit.verify(source, topicError.message, {
            queryKey: topicQueryKey,
            plans: [access.topic],
            explicit: true,
            isCurrent,
            resume: (signal) =>
              isCurrent() ? run({ kind: 'whole' }, { owns: isCurrent, signal }) : Promise.resolve('stale')
          });
        }
      : undefined;
  function offerOpening() {
    if (!query.error || !owns()) return;
    visit.failure(
      query.error,
      {
        queryKey: topicQueryKey,
        plans: [access.topic],
        isCurrent: owns,
        resume: (signal) => (owns() ? run({ kind: 'whole' }, { owns, signal }) : Promise.resolve('stale'))
      },
      true
    );
  }
  useEffect(() => {
    if (focused && appActive && query.error && claimReadError(client, handled, topicQueryKey, query.error))
      offerOpening();
  });

  function run(command: Move, resuming?: TopicReadRecovery): Promise<WindowResult>;
  function run(
    command: Exclude<Read, Move>,
    resuming?: TopicReadRecovery,
    incoming?: DiagnosticTrace
  ): Promise<ReadResumeOutcome>;
  async function run(command: Read, resuming?: TopicReadRecovery, incoming?: DiagnosticTrace): Promise<WindowResult> {
    const whole = command.kind === 'whole';
    const edge = command.kind === 'edge';
    const moving = command.kind === 'location';
    const menu = (whole || command.kind === 'manual') && command.menu;
    const slot = edge ? command.edge : 'refresh';
    const plan = whole ? access.topic : access.replies;
    if (!owns() || resuming?.signal?.aborted) return 'stale';
    if (plan.state === 'blocked') {
      if (plan.reason === 'identity-unavailable' && source !== 'v2ex') {
        await input.onRetryIdentityStatus(source);
        return 'stale';
      }
      if (plan.reason === 'source-disabled') return 'stale';
      if (source === 'yaohuo') return 'stale';
    }
    if (restricted) return 'stale';
    const ownsRead = () => orderVisit.isCurrent() && permits(plan);
    if (!whole && (!readable || !ownsRead() || client.getQueryData<TopicDetail>(topicQueryKey)?.accessRequirement))
      return 'stale';
    if (edge) {
      if (progress?.owner === owner && progress.isCurrent()) return 'stale';
      const cursor = pageCursor(command.edge, client.getQueryData<ReplyWindow>(repliesKey));
      if (!cursor || !samePageParam(command.position, cursor)) return 'stale';
    }
    const targetKey = moving ? [...reads.target, command.target] : undefined;
    if (!resuming && !moving && !edge && command.kind !== 'partial' && (command.kind !== 'manual' || !command.silent))
      intent.cancel();
    const cancelKey = menu ? reads.rebuild : targetKey;
    const ownsIntent =
      resuming?.owns ??
      position.beginRead(cancelKey ? () => void client.cancelQueries({ queryKey: cancelKey }) : undefined);
    const current = () => {
      if (!ownsIntent() || !ownsRead()) return false;
      if (resuming) return !resuming.signal?.aborted;
      return !menu || foreground.isCurrent();
    };
    stopPages(progress);
    const token: Progress = {
      read: command,
      owner,
      isCurrent: current,
      recovery: resuming,
      pending: edge || command.kind === 'partial' ? new Set() : undefined
    };
    const queryKey = targetKey ?? (whole ? topicQueryKey : reads.rebuild);
    const trace =
      incoming ??
      beginDiagnosticTrace(whole ? 'topic' : 'reply', edge ? 'load-more-replies' : 'refresh', {
        source,
        replyOrder: order
      });
    let retry = command;
    let page: ReplyPage | undefined;
    let outcome: ReadResumeOutcome = 'stale';
    function finish(status: ReadResumeOutcome) {
      if (incoming) return;
      finishDiagnosticTrace(trace, status === 'completed' ? 'success' : status === 'stale' ? 'stale' : 'failure', {
        ...(status === 'stale' && { reason: 'stale' }),
        replyOrder: order,
        positionKind: moving ? 'target' : edge ? 'cursor' : 'start',
        resolvedPage: page?.currentPage
      });
    }
    function commit() {
      if (!moving) window.recordFailure(slot, null);
      if (!edge && !moving) {
        if (replyFloorMenuQuery) client.removeQueries({ queryKey: replyFloorMenuQuery.queryKey, exact: true });
        if (whole) increment((v) => v + 1);
      }
      outcome = 'completed';
      return outcome;
    }
    const requests = topicWindowReads(client, visit, window, token, trace);
    setProgress(token);
    try {
      if (moving) {
        if (!detail) return outcome;
        if (fallback) publish.opening(fallback, seedUpdatedAt);
        let matched =
          !client.getQueryState(repliesKey)?.isInvalidated &&
          resolveReplyTarget(fallback ? mergedReplyPages(fallback) : topicReplies, command.target, 'cache');
        if (!matched) {
          const staged = readMenuWindow(client, replyFloorMenuQuery, order);
          if (staged && resolveReplyTarget(staged.items, command.target, 'cache')) page = staged;
          let target = command.target;
          if (!page && target.readingResume && !resuming) page = await preview(target, current);
          while (!page && current()) {
            try {
              const result = await requests.target(detail, target);
              page = result();
            } catch (error) {
              if (!(error instanceof NodeSeekReplySearchIncomplete)) throw error;
              if (!(await position.waitForContinuation(current, resuming?.signal))) return outcome;
              target = { ...target, nodeSeekScan: error.cursor };
              retry = { ...command, target };
            }
          }
          if (!current() || !page) return outcome;
          matched = resolveReplyTarget(page.items, command.target, 'window');
          if (!matched) throw new Error('目标楼层未找到');
        }
        // Validate the actual successor before replacing a filtered reading window.
        if (
          command.target.readingResume &&
          !filterTopicReplies({
            ...topicSession.state.filters,
            source,
            topicDetail: detail,
            topicReplies: [matched]
          }).length
        )
          return outcome;
        if (page)
          publish.location(detail, page, entry.ordinaryLinuxDoTopic && !location && !!readGateway.reading.scope());
        return commit();
      }
      const receipt = edge
        ? detail && (await requests.extend(detail, command.edge, command.position))
        : await requests.refresh(command, detail);
      if (!receipt) return outcome;
      page = receipt.page;
      if (receipt.createdTarget && current()) intent.locateCreatedReply(receipt.createdTarget);
      if (receipt.feedback && !resuming && current()) {
        if (receipt.feedback.anchor) intent.restoreRefreshPosition(receipt.feedback.anchor);
        input.notify(receipt.feedback.message);
      }
      return commit();
    } catch (error) {
      if (!current()) return outcome;
      if (error instanceof RestrictedTopicError) {
        if (restrictCurrentTopic(error)) outcome = 'failed';
        return outcome;
      }
      if (whole) claimReadError(client, handled, topicQueryKey, error);
      outcome = sourceReadRecoveryOutcome(source, error);
      const info = sourceErrorFromUnknown(source, error);
      if (!moving) {
        window.recordFailure(slot, { error: info, retry: command });
        if (!whole && !edge) markQueryStale(client, repliesKey);
      } else if (yaohuoReadBlock(plan, info)?.loginRequired) {
        window.recordFailure('refresh', { error: info, retry: { kind: 'whole' } });
      }
      if (incoming && command.kind === 'created')
        markDiagnosticStage(incoming, 'apply', {
          state: 'refresh-unconfirmed',
          reason: 'unconfirmed',
          hasTarget: typeof command.createdTarget === 'object'
        });
      if (!resuming) {
        const isCurrent = () => owns() && ownsIntent();
        const show = () =>
          visit.failure(
            error,
            {
              queryKey,
              plans: [plan],
              isCurrent,
              cancel: () => {
                if (moving && isCurrent()) intent.cancel();
              },
              async resume(signal) {
                if (!isCurrent()) return 'stale';
                const recovery = { owns: isCurrent, signal };
                return retry.kind === 'location' ? intent.resume(retry.target, recovery) : run(retry, recovery);
              }
            },
            moving ? !!command.target.readingResume : command.silent
          );
        if (menu && whole && info.kind === 'ordinary' && !client.getQueryState(topicQueryKey)?.error)
          input.notify('正文已刷新，评论未更新');
        else if (moving && outcome === 'verification-required') return { present: show };
        else show();
      }
      return outcome;
    } finally {
      setProgress((p) => (p === token ? undefined : p));
      finish(outcome);
    }
  }

  // An entry can start from cache. An interrupted jump without any window
  // still needs a first page, but an empty page or a failed read is definitive.
  const admitted = !!readable && intent.entry.ready && (!intent.unresolved || !!detail.replyHasMore);
  const missing = focused && !available && !pending && !failures.refresh;
  const enterWindow = useLatestCallback(() => {
    if (!admitted || !focused || pending || failures.refresh) return;
    if (intent.target) {
      if (missing && !client.getQueryData(repliesKey)) intent.forgetWindow();
      return;
    }
    if (fallback) publish.opening(fallback, seedUpdatedAt);
    if (needsStart && !fallback) void run({ kind: 'manual', silent: true });
    else if ((available ?? fallback)?.pages.some((p) => needsPartialReplyRead(source, p)))
      void run({ kind: 'partial', silent: true });
  });
  useEffect(() => {
    enterWindow();
  }, [visit.scope, order, admitted, missing, enterWindow]);
  const unreadReplyCount =
    reading.baseline?.replyCount === undefined
      ? 0
      : Math.max(0, (detail?.replyCount ?? 0) - reading.baseline.replyCount);
  function loadEdge(edge: ReplyWindowEdge, options?: { silent?: boolean }) {
    const position = cursors[edge];
    if (!position) return Promise.resolve<ReadResumeOutcome>('stale');
    // A deletion shifts the site's index. Rebuild that interval before
    // trusting either edge, whether paging came from a tap or a scroll.
    const retry = failures.refresh?.retry;
    if (retry?.kind === 'deleted') return run({ ...retry, ...options });
    return run({ kind: 'edge', edge, position, ...options });
  }
  return {
    ...quotes,
    foreground,
    ...(openingPage && { openingPage }),
    requestLocation: intent.requestLocation,
    cancelReplyLocation: intent.cancel,
    readingEntry: intent.entry,
    readingRuntime: source === 'linuxdo' && visibility === 'public' ? readGateway.reading : undefined,
    async openTopic(target: Topic) {
      if (owns() && topicKey(target) !== key) input.onOpenTopic(target);
    },
    refreshTopicReplies: (command: ReplyRefreshCommand = { kind: 'manual' }, trace?: DiagnosticTrace) =>
      run(command, undefined, trace),
    refreshWholeTopic: () => run({ kind: 'whole' }),
    refreshFromMenu: (section: 'topic' | 'replies', anchor?: RefreshAnchor) =>
      run({ kind: section === 'topic' ? 'whole' : 'manual', menu: { anchor } }),
    verifyOpening,
    ...(restricted?.loginRequired && {
      loginYaohuo: () => {
        if (foreground.isCurrent() && permits(access.topic)) input.showYaohuoLogin(restricted.message);
      }
    }),
    wholeTopicRevision,
    // A failed opening can also interrupt the initial reply lookup. Keep its
    // retry until there are readable replies to show under the opening error.
    repliesError:
      restricted || (topicReplies.length > 0 && topicError && failures.refresh?.retry.kind === 'whole')
        ? null
        : (failures.refresh?.error ?? repairError),
    replyStartError: restricted ? null : (failures.start?.error ?? null),
    replyEndError: restricted ? null : (failures.end?.error ?? null),
    replyView: window.view,
    repliesLoading:
      (!!pending && pending.kind !== 'edge' && !topicReplies.length) ||
      (!!readable && !visible && !failures.refresh && intent.entry.command?.kind === 'order'),
    loadingMoreReplies: pending?.kind === 'location' || (pending?.kind === 'edge' && pending.edge === 'end'),
    loadingPreviousReplies: pending?.kind === 'edge' && pending.edge === 'start',
    retryReplies: (edge?: ReplyWindowEdge) => {
      const failed = failures[edge ?? 'refresh']?.retry;
      if (failed) return run({ ...failed, silent: false });
      if (repairPages) return run({ kind: 'partial' });
      if (previewGap && cursors[previewGap]) return loadEdge(previewGap);
      return run({ kind: 'manual' });
    },
    replyRowsPartial: !!retained || partial,
    replyPreviousCursor: cursors.start,
    replyNextCursor: cursors.end,
    topicBusy: query.isFetching,
    topicDetail: detail,
    topicError,
    topicFavorite: !!input.readerData.favorites[key],
    topicQueryKey,
    topicReplies,
    unreadReplyCount,
    hasNewReplies: unreadReplyCount > 0,
    newReplyFloorStart:
      reading.baseline?.replyWatermark === undefined ? undefined : reading.baseline.replyWatermark + 1,
    continueReplySearch: position.continueReplySearch,
    loadPreviousReplies: (options?: { silent?: boolean }) => loadEdge('start', options),
    loadMoreReplies: (options?: { silent?: boolean }) => loadEdge('end', options),
    replyFloorMenuQuery
  };
}
