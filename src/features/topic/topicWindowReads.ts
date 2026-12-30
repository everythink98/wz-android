import type { QueryClient, QueryKey } from '@tanstack/react-query';
import type { ReplyLocationTarget, ReplyOrder, TopicDetail } from '@/domain/forum/models';
import { isDiscourseSource } from '@/domain/forum/sourceCatalog';
import {
  firstReplyData,
  refreshMessage,
  nextReplyPage,
  replyCursor,
  pageCursor,
  refreshedTargetWindow,
  pageHasAllReplies,
  REPLY_PAGE_SIZE,
  needsPartialReplyRead,
  completeWindowCursor,
  type ReplyWindow,
  type RefreshAnchor,
  type ReplyPage,
  type ReplyWindowEdge,
  type ReplyCursorPosition,
  type ReplyPageParam
} from './model/replyPagination';
import type { useTopicReplyWindow, RefreshRequest } from './useTopicReplyWindow';
import { readAfterReplyWrite, replyCursorFor, type ReplyWrite } from './actions/replyWriteRefresh';
import {
  replyDeletionsFromError,
  RestrictedTopicError,
  sourceErrorFromUnknown,
  sourceReadAction,
  sourceReadRecoveryOutcome
} from '@/sources/sourceErrors';
import { fillNodeSeekReplyPolls, indexNodeSeekPolls } from '@/sources/replyContent';
import { forumQueryKeys } from '@/platform/query/serverState';
import { projectQueryData, markQueryStale } from '@/platform/query/queryEntry';
import type { DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import type { Visit } from './topicAccess';
import { RequestCanceledError } from '@/platform/network/request';
import { resumeExactQuery, samePageParam } from '@/platform/query/useFirstPageInfiniteQuery';
import { pageReader } from './topicPages';
import { checkedTopic } from './model/topicEntryQuery';
import { findReplyLocation } from '@/domain/forum/replyLocation';
import { filterTopicReplies } from './model/topicDerivedData';

export type TopicReadRun = {
  isCurrent: () => boolean;
  recovery?: { owns: () => boolean; signal?: AbortSignal };
  pending?: Set<QueryKey>;
};

type Receipt = { page?: ReplyPage; feedback?: { message: string; anchor?: RefreshAnchor } };

function retainIndexedReplies(page: ReplyPage, live?: ReplyWindow) {
  if (!page.partialReplyIds) return page;
  // Only exact unresolved IDs from this reader's topic, account and order can survive.
  const rows = new Map(live?.pages.flatMap((p) => p.items.map((row) => [row.commentId, row] as const)));
  for (const row of page.items) rows.set(row.commentId, row);
  return { ...page, items: page.partialReplyIds.flatMap((id) => rows.get(id) ?? []) };
}

// The opening always refreshes. Spend the one follow-up read on the visible tail
// or on the old anchor's interval, never on the gap between two windows.
function planRefresh(page: ReplyPage, live: ReplyWindow | undefined, order: ReplyOrder, anchor?: RefreshAnchor) {
  if (!anchor) return;
  const match = findReplyLocation(page.items, anchor);
  if (match) {
    const tail = anchor.lastVisible;
    const cursor = tail && !page.preview && !findReplyLocation(page.items, tail) ? nextReplyPage(page) : undefined;
    return { match, follow: cursor && { cursor, adjacent: true } };
  }
  const prior = live?.pages.find((p) => findReplyLocation(p.items, anchor));
  if (!prior) return;
  if (prior.currentPage !== page.currentPage || (prior.currentOffset ?? 0) !== (page.currentOffset ?? 0)) {
    if (pageHasAllReplies(page)) return;
    const cursor = replyCursor(prior.currentPage, prior.currentOffset, prior.streamEndOffset);
    return { follow: { cursor, adjacent: false } };
  }
  // A shorter first Discourse interval can move the old anchor into the next interval.
  if (
    !page.preview &&
    order === 'oldest' &&
    prior.streamEndOffset != null &&
    page.streamEndOffset != null &&
    page.streamEndOffset < prior.streamEndOffset
  ) {
    const cursor = nextReplyPage(page);
    if (cursor) return { follow: { cursor, adjacent: true } };
  }
}

export function topicWindowReads(
  client: QueryClient,
  visit: Visit,
  window: ReturnType<typeof useTopicReplyWindow>,
  task: TopicReadRun,
  trace: DiagnosticTrace
) {
  const { reads, publish } = window;
  const { detailKey, repliesKey, access } = window.view;
  const { topic, input } = visit;
  const { source } = topic;
  const { replyOrder: order } = input.topicSession.state;
  const { isCurrent: current, recovery } = task;
  const read = pageReader(client, visit);
  const readDetail = async (signal: AbortSignal) => {
    const loaded = await input.readGateway.getTopic(
      {
        source,
        id: topic.id,
        topic,
        signal,
        trackVisit: false,
        pendingReplyDeletions: client.getQueryData<TopicDetail>(detailKey)?.pendingReplyDeletions
      },
      { plan: access.topic, trace }
    );
    return checkedTopic(loaded, topic, !!client.getQueryData(detailKey));
  };

  async function stage<T>(queryKey: QueryKey, request: (signal: AbortSignal) => Promise<T>) {
    if (client.getQueryState(queryKey)?.fetchStatus === 'idle') markQueryStale(client, queryKey);
    const query = { queryKey, queryFn: ({ signal }: { signal: AbortSignal }) => request(signal) };
    if (recovery) {
      const result = await resumeExactQuery(client, query, current, recovery.signal);
      if (result.kind === 'failed') throw result.error;
      if (result.kind === 'stale') throw new RequestCanceledError();
    } else await client.query(query);
    // Read at publication time. A confirmed edit can arrive after the response.
    return () => {
      const data = current() ? client.getQueryData<T>(queryKey) : undefined;
      if (data === undefined) throw new RequestCanceledError();
      return data;
    };
  }
  async function stageWindow(queryKey: QueryKey, work: TopicDetail, position: ReplyPageParam, pending?: ReplyPage) {
    task.pending?.add(queryKey);
    try {
      const result = await stage<ReplyWindow>(queryKey, async (signal) => ({
        pages: [await read(work, order, position, signal, trace, pending)]
      }));
      return () => result().pages[0];
    } catch (error) {
      const deletions = replyDeletionsFromError(error);
      if (current() && deletions?.size) publish.deletions(deletions);
      throw error;
    } finally {
      task.pending?.delete(queryKey);
    }
  }

  function target(detail: TopicDetail, target: ReplyLocationTarget) {
    return stageWindow([...reads.target, target], detail, { kind: 'target', target });
  }

  async function extend(
    detail: TopicDetail,
    edge: ReplyWindowEdge,
    position: ReplyCursorPosition
  ): Promise<Receipt | undefined> {
    const result = await stageWindow(
      forumQueryKeys.replyRefresh(repliesKey, position, REPLY_PAGE_SIZE),
      detail,
      position
    );
    if (!current()) return;
    const cache = client.getQueryData<ReplyWindow>(repliesKey);
    const cursor = pageCursor(edge, cache);
    if (!cache || !cursor || !samePageParam(position, cursor)) return;
    const page = result();
    const pages = edge === 'start' ? [page, ...cache.pages] : [...cache.pages, page];
    client.setQueryData(repliesKey, { pages });
    publish.commitPage(detail, page);
    return { page };
  }

  async function afterWrite(
    command: ReplyWrite,
    detail: TopicDetail,
    matching?: ReplyCursorPosition
  ): Promise<Receipt | undefined> {
    let position: ReplyPageParam = matching ?? { kind: 'start' };
    let refreshed = detail;
    if (command.kind === 'deleted') {
      // Discourse returns the entire index with the window. A separate detail
      // request can describe a different point in time. Yaohuo needs its count for an empty page.
      if (isDiscourseSource(detail.source) && command.target.kind === 'comment-id') {
        if (position.kind === 'cursor') position = { ...position, afterDeletion: true };
      } else {
        const result = await stage([...detailKey, 'delete-readback'], readDetail);
        refreshed = result();
        if (refreshed.replyCount === 0) position = { kind: 'start' };
      }
    }
    if (!current()) return;
    await reads.cancelRefresh();
    if (!current()) return;
    const readResult = await stage(reads.afterWrite(command, position, !!recovery), (signal) =>
      readAfterReplyWrite(command, refreshed.replyCount, order, position, trace, (order, cursor) =>
        read(refreshed, order, cursor, signal, trace)
      )
    );
    const result = readResult();
    const page = result.pages[0];
    if (!publish.afterWrite(refreshed, page, command, position, current)) return;
    if (result.createdTarget) input.onReplyLocationResolved({ kind: 'reply', target: result.createdTarget });
    return { page };
  }

  async function repair(work: TopicDetail, previous: ReplyWindow) {
    const results = await Promise.allSettled(
      previous.pages.map((old) => {
        if (!needsPartialReplyRead(source, old)) return;
        const position = completeWindowCursor(old);
        return stageWindow(forumQueryKeys.replyRefresh(repliesKey, position, REPLY_PAGE_SIZE), work, position, old);
      })
    );
    if (!current()) return;
    for (const result of results) {
      if (result.status === 'rejected' && result.reason instanceof RestrictedTopicError) throw result.reason;
    }
    const active = client.getQueryData<ReplyWindow>(repliesKey);
    if (
      !active ||
      previous.pages.length !== active.pages.length ||
      previous.pages.some((old, i) => !samePageParam(old.position, active.pages[i].position))
    )
      return;
    let failure: PromiseRejectedResult | undefined;
    // Only the requested gaps belong to this read. Other pages and confirmed
    // edits/reactions in the same interval belong to the live window.
    const nextPages = active.pages.map((page, i) => {
      const result = results[i];
      if (result.status === 'rejected') {
        const error = result.reason;
        if (
          sourceReadRecoveryOutcome(source, error) !== 'failed' ||
          sourceReadAction(source, sourceErrorFromUnknown(source, error))
        )
          throw error;
        failure ??= result;
        return page;
      }
      const old = previous.pages[i];
      if (
        !result.value ||
        !needsPartialReplyRead(source, page) ||
        !samePageParam(completeWindowCursor(old), completeWindowCursor(page))
      )
        return page;
      const filled = result.value();
      if (old === page || source === 'nodeseek') return filled;
      const rows = new Map(page.items.map((row) => [row.commentId, row]));
      if (old.items.some((row) => !rows.has(row.commentId))) return page;
      return { ...filled, items: filled.items.map((row) => rows.get(row.commentId) ?? row) };
    });
    if (source === 'nodeseek') {
      const ids = previous.pages.flatMap((page) => page.nodeSeekPendingPollIds ?? []);
      const polls = indexNodeSeekPolls(
        nextPages.flatMap((page) => page.items.flatMap((row) => row.polls ?? [])),
        ids
      );
      const rows = nextPages.map((page, index) => ({
        ...page,
        items: fillNodeSeekReplyPolls(active.pages[index].items, polls)
      }));
      publish.partial(active, rows);
      if (polls.size)
        projectQueryData<TopicDetail>(client, detailKey, (current) => {
          const pending = current.nodeSeekReplyPollIds;
          if (!pending?.some((id) => polls.has(id))) return current;
          const unresolved = pending.filter((id) => !polls.has(id));
          return {
            ...current,
            replies: fillNodeSeekReplyPolls(current.replies, polls),
            nodeSeekReplyPollIds: unresolved.length ? unresolved : undefined
          };
        });
    } else publish.partial(active, nextPages);
    if (failure) throw failure.reason;
    if (nextPages.some((p) => p.nodeSeekPendingPollIds?.length))
      throw Object.assign(new Error('部分投票暂时无法读取'), { retryable: true });
    return {};
  }

  async function refresh(command: RefreshRequest, detail: TopicDetail | null): Promise<Receipt | undefined> {
    if (command.kind === 'created' || command.kind === 'deleted' || command.kind === 'edited') {
      if (!detail) return;
      publish.invalidateOther();
      const matching =
        command.kind === 'created'
          ? undefined
          : ((command.kind === 'deleted' ? command.position : undefined) ??
            replyCursorFor(client.getQueryData<ReplyWindow>(repliesKey), command.target));
      if (matching || command.kind !== 'edited') return afterWrite(command, detail, matching);
    }
    const whole = command.kind === 'whole';
    const menu = whole || command.kind === 'manual' ? command.menu : undefined;
    const before = menu && detail ? reads.beforeRefresh() : undefined;
    const updatedDetail = whole ? await stage(detailKey, readDetail) : undefined;
    if (!current()) return;
    const work = updatedDetail?.() ?? detail;
    if (!work) return;
    if (work.accessRequirement) {
      publish.restricted();
      return {};
    }
    if (command.kind === 'partial') {
      const live = client.getQueryData<ReplyWindow>(repliesKey);
      if (!live || !live.pages.some((p) => needsPartialReplyRead(source, p))) return;
      return repair(work, live);
    }
    const seed = whole ? firstReplyData(work, order)?.pages[0] : undefined;
    // Sparse embedded rows have no authoritative deletion or gap index.
    // Never use them to replace a readable interval on a whole-topic refresh.
    const needsIndex = source === 'linuxdo' && seed?.completeness === 'partial' && !!client.getQueryData(repliesKey);
    const firstPage =
      seed && !needsIndex
        ? (detail: TopicDetail) => firstReplyData(detail, order)?.pages[0]
        : await stageWindow(reads.rebuild, work, { kind: 'start' });
    const anchor = menu?.anchor;
    function snapshot() {
      if (!current()) return;
      const topic = updatedDetail?.() ?? client.getQueryData<TopicDetail>(detailKey);
      if (!topic) return;
      if (topic.accessRequirement) {
        publish.restricted();
        return;
      }
      const live = client.getQueryData<ReplyWindow>(repliesKey);
      const opening = firstPage(topic);
      if (!opening) throw new Error('回复窗口已变化，仍显示上次内容，请重试');
      const page = retainIndexedReplies(opening, live);
      const { match, follow } = planRefresh(page, live, order, anchor) ?? {};
      return { topic, live, page, match, follow };
    }
    const initial = snapshot();
    if (!initial) return;
    const { follow } = initial;
    const extra = follow && (await stageWindow([...reads.rebuild, follow.cursor], initial.topic, follow.cursor));
    // A confirmed change during the second read updates this visit's staged
    // opening. Publish that version only if it still requests the same window.
    const final = extra ? snapshot() : initial;
    if (!final) return;
    const { page, live, topic: topicNow, match: inOpening } = final;
    let visible: ReplyWindow | undefined;
    let second: ReplyPage | undefined;
    if (anchor && follow && extra) {
      const { cursor, adjacent } = follow;
      const result = extra();
      // A shifted index can reveal a deletion even when its pages no longer join.
      const removed = [...(page.deletedReplyIds ?? []), ...(result.deletedReplyIds ?? [])];
      if (removed.length) publish.deletions(new Map(removed.map((id) => [id, null])));
      if (
        !samePageParam(follow, final.follow) ||
        result.currentPage !== cursor.page ||
        (cursor.offset != null && result.currentOffset !== cursor.offset)
      )
        throw new Error('原站未确认回复窗口，仍显示上次内容，请重试');
      const retained = removed.length ? client.getQueryData<ReplyWindow>(repliesKey) : live;
      second = retainIndexedReplies(result, retained);
      visible = adjacent ? { pages: [page, second] } : refreshedTargetWindow(retained, second, anchor);
      if (!visible) throw new Error('当前窗口未能完整更新，仍显示上次内容，请重试');
    }
    function menuFeedback(): Receipt['feedback'] {
      if (!before || !detail) return;
      const message = refreshMessage(before, second ? [page, second] : [page], detail, whole ? topicNow : undefined);
      if (!anchor) return { message };
      const displayed = inOpening || !second ? page : second;
      const { replyFilter, commentQuery } = input.topicSession.state;
      const rows = filterTopicReplies({
        source,
        topicDetail: topicNow,
        topicReplies: displayed.items,
        replyFilter,
        commentQuery
      });
      const match = findReplyLocation(rows, anchor);
      if (match) return { message, anchor: { ...anchor, commentId: match.commentId, floor: match.floor } };
      // A filter or a gap alone cannot prove deletion.
      const confirmed =
        (anchor.commentId != null && displayed.deletedReplyIds?.includes(anchor.commentId)) ||
        (pageHasAllReplies(displayed) && !findReplyLocation(displayed.items, anchor));
      if (!confirmed) throw new Error('当前楼层未能更新，仍显示上次内容，请重试');
      const distance = (floor?: number) => Math.abs((floor ?? Infinity) - (anchor.floor ?? 0));
      const nearest = rows.reduce((best, row) => (distance(row.floor) < distance(best?.floor) ? row : best), rows[0]);
      return {
        message:
          (second ?? page).completeness === 'partial'
            ? '原回复已删除，部分评论未更新，请重试'
            : nearest
              ? '原回复已删除，已定位到相邻回复'
              : '原回复已删除',
        anchor: nearest && { floor: nearest.floor, commentId: nearest.commentId, offset: 0 }
      };
    }
    const feedback = menuFeedback();
    publish.rebuild(page, topicNow, whole, visible);
    return { page, feedback };
  }
  return { target, extend, refresh };
}
