import { useCallback, useEffect, useMemo, useState } from 'react';
import { hashKey, skipToken, useQueryClient, useQuery, type Query, type QueryKey } from '@tanstack/react-query';
import type { ReplyLocationTarget, TopicDetail, Topic } from '@/domain/forum/models';
import { samePageParam } from '@/platform/query/useFirstPageInfiniteQuery';
import { topicKey } from '@/domain/forum/entityKeys';
import { NodeSeekReplySearchIncomplete } from '@/domain/forum/replySearchContinuation';
import type { ReadResumeOutcome } from '@/domain/session/sessionContracts';
import type { ReplyRefreshCommand } from './model/types';
import {
  firstReplyData,
  mergedReplyPages,
  needsPartialReplyRead,
  refreshMessage,
  pageCursor,
  createReplyPageProjection,
  reverseCompleteWindow,
  type ReplyWindow,
  type RefreshAnchor,
  type ReplyPage,
  type ReplyWindowEdge
} from './model/replyPagination';
import { topicEntryVisibility } from './model/topicEntryVisit';
import { useTopicReadingEntry } from './useTopicReadingEntry';
import {
  useTopicLocationRequest,
  resolveReplyTarget,
  cachedReplyTarget,
  type LocationRecovery
} from './useTopicLocationRequest';
import {
  useTopicReplyWindow,
  type TopicReadRun,
  type ReplyWindowRun,
  type ReplyFailure,
  type RefreshRequest
} from './useTopicReplyWindow';
import { useTopicExtras } from './useTopicExtras';
import { useYaohuoOpeningPage } from './useYaohuoOpeningPage';
import { topicWindowReads } from './topicWindowReads';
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

type Move = { kind: 'location'; target: ReplyLocationTarget; silent: boolean; recovery: LocationRecovery };
type Read = RefreshRequest | Move | (Extract<ReplyFailure['retry'], { kind: 'edge' }> & { silent?: boolean });
type Recovery = { owns: () => boolean; original?: ReplyWindowRun };
type Progress = { read: Read; run: TopicReadRun; owner: string; pending: Set<QueryKey> };

export type TopicScreenRead = Omit<ReturnType<typeof useTopicController>, 'replyView'>;

export function useTopicController(input: TopicAccess) {
  const visit = useTopicAccess(input);
  const { topic, key, owns, access, permits } = visit;
  const { focused, appActive, readGateway, topicSession, location } = input;
  const { source } = topic;
  const { replyOrder: order, commentQuery, replyFilter } = topicSession.state;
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
  const { reads, lifecycle, publish, failures } = window;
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
  const previousOrder = available ? undefined : reads.previous();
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
  const retained = readable && failures.refresh && source === 'linuxdo' ? previousOrder?.data : undefined;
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
  const quotes = useTopicQuotes(visit, admission.owner, readable ? detail : null, topicReplies, restrictCurrentTopic);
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
    hasCachedFloor: (floor) => !!cachedReplyTarget(topicReplies, { floor, readingResume: true })
  });
  const selection = JSON.stringify([admission.owner, location, input.locationRequestId]);
  const selectionVisit = useScopedVisit(focused ? selection : null);
  const menuVisit = useScopedVisit(
    focused && appActive ? JSON.stringify([selection, order, replyFilter, commentQuery]) : null
  );
  const foreground = useScopedVisit(focused && appActive ? JSON.stringify([key, access.topic.sessionEpoch]) : null);
  const orderVisit = useScopedVisit(focused ? JSON.stringify([key, access.topic.sessionEpoch, order]) : null);
  const owner = hashKey(repliesKey);
  const stopPages = useCallback(
    (task: Progress) => {
      for (const queryKey of task.pending) void client.cancelQueries({ queryKey, exact: true });
      task.pending.clear();
    },
    [client]
  );
  useEffect(() => {
    if (!progress || (progress.read.kind !== 'edge' && progress.read.kind !== 'partial')) return;
    if (!focused || owner !== progress.owner) stopPages(progress);
    return () => stopPages(progress);
  }, [progress, owner, focused, stopPages]);
  const intent = useTopicLocationRequest({
    input: selection,
    order,
    filters: JSON.stringify([replyFilter, commentQuery]),
    active: focused && appActive,
    focused,
    detail,
    replies: topicReplies,
    ownsVisit: owns,
    choose: reading.choose,
    clearFilters: topicSession.commands.view.clearReplyFilters,
    load: (target, silent, recovery) => run({ kind: 'location', target, silent, recovery })
  });

  function cancelReplyLocation() {
    lifecycle.cancelLocation();
    intent.cancel();
  }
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
              isCurrent() ? run({ kind: 'whole' }, signal, { owns: isCurrent }) : Promise.resolve('stale')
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
        resume: (signal) => (owns() ? run({ kind: 'whole' }, signal, { owns }) : Promise.resolve('stale'))
      },
      true
    );
  }
  useEffect(() => {
    if (focused && appActive && query.error && claimReadError(client, handled, topicQueryKey, query.error))
      offerOpening();
  });

  async function run(
    command: Read,
    signal?: AbortSignal,
    resuming?: Recovery,
    incoming?: DiagnosticTrace
  ): Promise<ReadResumeOutcome> {
    const whole = command.kind === 'whole';
    const edge = command.kind === 'edge';
    const moving = command.kind === 'location';
    const menu = (whole || command.kind === 'manual') && command.menu;
    const opening = menu && window.owner ? reads.opening() : undefined;
    const slot = edge ? command.edge : 'refresh';
    const plan = whole ? access.topic : access.replies;
    if (!owns() || signal?.aborted) return 'stale';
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
      if (progress?.owner === owner && progress.run.isCurrent()) return 'stale';
      const cursor = pageCursor(command.edge, client.getQueryData<ReplyWindow>(repliesKey));
      if (!cursor || !samePageParam(command.position, cursor)) return 'stale';
    }
    const targetKey = moving ? [...reads.target, command.target] : undefined;
    function startRead(): TopicReadRun {
      if (resuming) return { isCurrent: () => resuming.owns() && !signal?.aborted && ownsRead(), signal };
      const run = menu
        ? lifecycle.beginRead(() => ownsRead() && menuVisit.isCurrent(), reads.rebuild)
        : lifecycle.beginRead(moving ? () => ownsRead() && selectionVisit.isCurrent() : ownsRead, targetKey);
      return signal ? { isCurrent: () => run.isCurrent() && !signal.aborted, signal } : run;
    }
    const ticket = startRead();
    const token: Progress = { read: command, run: ticket, owner, pending: new Set() };
    if (progress?.read.kind === 'edge' || progress?.read.kind === 'partial') stopPages(progress);
    const current = ticket.isCurrent;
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
    if (!moving && !edge && command.kind !== 'partial') {
      if (command.kind !== 'manual' || !command.silent) intent.cancel();
    }
    setProgress(token);
    try {
      if (moving) {
        if (!detail) return outcome;
        window.setEntrySettled(true);
        if (!client.getQueryState(repliesKey)?.isInvalidated && cachedReplyTarget(topicReplies, command.target))
          return commit();
        if (!available && fallback) {
          publish.opening(fallback, seedUpdatedAt);
          if (cachedReplyTarget(mergedReplyPages(fallback), command.target)) return commit();
        }
        const staged = readMenuWindow(client, replyFloorMenuQuery, order);
        if (staged && cachedReplyTarget(staged.items, command.target)) page = staged;
        let target = command.target;
        if (!page && target.readingResume && !resuming) page = await preview(target, current);
        while (!page && current()) {
          try {
            const result = await requests.target(detail, target);
            page = result();
          } catch (error) {
            if (!(error instanceof NodeSeekReplySearchIncomplete)) throw error;
            const continuation = 'ownsIntent' in ticket ? ticket : resuming?.original;
            const abort = () => {
              if (resuming?.owns()) lifecycle.dismissContinuation();
            };
            signal?.addEventListener('abort', abort, { once: true });
            try {
              if (!continuation || !current() || !(await lifecycle.waitForContinuation(continuation)) || !current())
                return outcome;
            } finally {
              signal?.removeEventListener('abort', abort);
            }
            target = { ...target, nodeSeekScan: error.cursor };
            retry = { ...command, target };
          }
        }
        if (!current() || !page) return outcome;
        if (!resolveReplyTarget(page.items, command.target)) throw new Error('目标楼层未找到');
        publish.location(detail, page, entry.ordinaryLinuxDoTopic && !location && !!readGateway.reading.scope());
        return commit();
      }
      const receipt = edge
        ? detail && command.position.kind === 'cursor'
          ? await requests.extend(detail, command.edge, command.position)
          : undefined
        : await requests.refresh(command, detail);
      if (!receipt) return outcome;
      page = receipt.page;
      if (menu && !resuming && detail && page && current() && menuVisit.isCurrent()) {
        const refreshed = whole ? client.getQueryData<TopicDetail>(topicQueryKey) : undefined;
        if (receipt.anchor) intent.restoreRefreshPosition(receipt.anchor);
        if (receipt.removed && (receipt.visible ?? page).completeness === 'partial')
          input.notify('原回复已删除，部分评论未更新，请重试');
        else if (receipt.removed) input.notify(receipt.anchor ? '原回复已删除，已定位到相邻回复' : '原回复已删除');
        else
          input.notify(
            refreshMessage(
              [...(available?.pages ?? []), ...(opening?.pages ?? [])],
              receipt.visible ? [page, receipt.visible] : [page],
              detail,
              refreshed
            )
          );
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
      if (moving && !available) {
        if (fallback) publish.opening(fallback, seedUpdatedAt);
        else if (detail?.replyHasMore) window.setEntrySettled(false);
      }
      if (incoming && command.kind === 'created')
        markDiagnosticStage(incoming, 'apply', {
          state: 'refresh-unconfirmed',
          reason: 'unconfirmed',
          hasTarget: typeof command.createdTarget === 'object'
        });
      if (!resuming) {
        const isCurrent = () => owns() && ('ownsIntent' in ticket ? ticket.ownsIntent() : current());
        const show = () =>
          visit.failure(
            error,
            {
              queryKey,
              plans: [plan],
              isCurrent,
              cancel: () => {
                if (moving && isCurrent()) {
                  lifecycle.cancelLocation();
                  command.recovery.settle('stale');
                }
              },
              async resume(signal) {
                if (!isCurrent()) return 'stale';
                const status = await run(retry, signal, {
                  owns: isCurrent,
                  original: 'ownsIntent' in ticket ? ticket : undefined
                });
                if (moving && isCurrent()) command.recovery.settle(status);
                return status;
              }
            },
            moving ? !!command.target.readingResume : command.silent
          );
        if (menu && whole && info.kind === 'ordinary' && !client.getQueryState(topicQueryKey)?.error)
          input.notify('正文已刷新，评论未更新');
        else if (moving && outcome === 'verification-required') command.recovery.defer(show);
        else show();
      }
      return outcome;
    } finally {
      setProgress((p) => (p === token ? undefined : p));
      finish(outcome);
    }
  }

  // A route may stay focused while the cached window disappears. Restore only
  // on that transition or re-entry, never on each failed attempt to load it.
  const needsWindow = focused && !!detail && !available;
  const restoreWindow = useLatestCallback(() => {
    if (!window.entrySettled || client.getQueryData(repliesKey)) return;
    window.setEntrySettled(false);
    if (intent.target) intent.forgetWindow();
  });
  useEffect(() => {
    if (needsWindow) restoreWindow();
  }, [needsWindow, owner, restoreWindow]);
  const enter =
    focused &&
    !!detail &&
    !window.entrySettled &&
    !intent.resolvingTarget &&
    intent.entry.ready &&
    !intent.target &&
    !(progress?.owner === owner && progress.run.isCurrent());
  const enterWindow = useLatestCallback(() => {
    if (!detail) return;
    window.setEntrySettled(true);
    const previous = client.getQueryState<ReplyWindow>(repliesKey);
    const opposite = reads.previous();
    const seed = previous?.data ?? fallback;
    if (!previous?.data && seed) publish.opening(seed, seedUpdatedAt);
    const staleOrder =
      !!opposite?.data &&
      !!previous?.data &&
      (opposite.dataUpdatedAt > previous.dataUpdatedAt || progress?.read.kind === 'created');
    if (
      (!seed ||
        previous?.isInvalidated ||
        staleOrder ||
        (entry.ordinaryLinuxDoTopic && !!previous?.data?.pages[0]?.previousPage)) &&
      !detail.accessRequirement
    ) {
      void run({ kind: 'manual', silent: true });
    } else if (seed?.pages.some((p) => needsPartialReplyRead(source, p))) {
      void run({ kind: 'partial', silent: true });
    }
  });
  useEffect(() => {
    if (enter) enterWindow();
  }, [enter, owner, enterWindow]);
  const unreadReplyCount =
    reading.baseline?.replyCount === undefined
      ? 0
      : Math.max(0, (detail?.replyCount ?? 0) - reading.baseline.replyCount);
  const pending = progress?.run.isCurrent() ? progress.read : undefined;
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
    ...(openingPage && { openingPage }),
    requestReplyLocation: intent.requestReplyLocation,
    cancelReplyLocation,
    readingEntry: intent.entry,
    readingRuntime:
      source === 'linuxdo' && topicEntryVisibility(topic, detail).kind === 'public' ? readGateway.reading : undefined,
    async openTopic(target: Topic) {
      if (owns() && topicKey(target) !== key) input.onOpenTopic(target);
    },
    refreshTopicReplies: (command: ReplyRefreshCommand = { kind: 'manual' }, trace?: DiagnosticTrace) =>
      run(command, undefined, undefined, trace),
    refreshWholeTopic: (signal?: AbortSignal) => run({ kind: 'whole' }, signal),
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
    continueReplySearch: window.searchChoice?.proceed,
    loadPreviousReplies: (options?: { silent?: boolean }) => loadEdge('start', options),
    loadMoreReplies: (options?: { silent?: boolean }) => loadEdge('end', options),
    replyFloorMenuQuery
  };
}
