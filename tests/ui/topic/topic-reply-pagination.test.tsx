import {
  firstTopic,
  firstReply,
  firstDetail,
  siteTopic,
  replyAt,
  type TestGetTopic,
  type TestGetReplies,
  pagedFirstDetail,
  tenReplyPage,
  v2exOpeningPage,
  v2exLastPage,
  replyPageGateway,
  replyRequestPage,
  renderTopicController,
  waitForReplies,
  waitForFloors,
  waitForTopicDetail,
  setupTopicReads
} from './topicReadFixture';
import { captureDiagnosticEvents } from '../../helpers/diagnosticEvents';
import { describe, expect, it, jest } from '@jest/globals';
import { act, waitFor } from '@testing-library/react-native';
import { waitForState, actStart, actResolveAndWait, actAndWait } from '../../helpers/actAndWait';
import { appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import type { LinuxDoReadResumeOutcome } from '@/domain/session/sessionContracts';
import type { RepliesResponse, Topic, TopicDetail } from '@/domain/forum/models';
import { expectCalledOnce } from '../checks';

function v2exReplyRange(firstFloor: number, lastFloor: number) {
  return Array.from({ length: lastFloor - firstFloor + 1 }, (_, index) => replyAt(firstFloor + index));
}

describe('topic reply pagination', () => {
  setupTopicReads();

  it('replaces a partial Yaohuo reply seed with an authoritative start window', async () => {
    const topic: Topic = {
      ...firstTopic,
      source: 'yaohuo',
      url: 'https://www.yaohuo.me/bbs/book_view.aspx?id=1&classid=177'
    };
    const partialDetail: TopicDetail = {
      ...firstDetail,
      ...topic,
      replies: [],
      replyCompleteness: 'partial',
      replyHasMore: true,
      replyNextPage: null,
      replyNextOffset: null
    };
    const getTopic = jest.fn<TestGetTopic>(async () => partialDetail);
    const getReplies = jest.fn<TestGetReplies>(async () => ({
      items: [firstReply],
      currentPage: 1,
      currentOffset: 0,
      previousPage: null,
      previousOffset: null,
      hasMore: false,
      nextPage: null,
      nextOffset: null,
      totalCount: 1
    }));
    const hook = await renderTopicController({ readGateway: { getReplies, getTopic }, topic });

    await waitForState(() => expect(getReplies).toHaveBeenCalledTimes(1));
    expect(getReplies).toHaveBeenCalledWith(
      expect.objectContaining({ position: { kind: 'start' }, source: 'yaohuo' }),
      expect.objectContaining({
        plan: expect.objectContaining({ cacheScope: expect.stringContaining('authenticated:') })
      })
    );
    await waitForReplies(hook, [firstReply]);
  });

  it('exposes a non-V2EX partial reply window without another request', async () => {
    const detail: TopicDetail = {
      ...firstDetail,
      replyCount: 2,
      replies: [firstReply],
      replyCompleteness: 'partial',
      replyHasMore: false,
      replyNextPage: null,
      replyNextOffset: null
    };
    const getReplies = jest.fn<TestGetReplies>();
    const hook = await renderTopicController({
      readGateway: replyPageGateway(detail, getReplies)
    });

    await waitForReplies(hook, [firstReply]);
    expect(hook.result.current.controller.replyRowsPartial).toBe(true);
    expect(getReplies).not.toHaveBeenCalled();
  });

  it('uses one transport for repeated opens of the same key', async () => {
    const pending = Promise.withResolvers<TopicDetail>();
    const getTopic = jest.fn<TestGetTopic>(async () => pending.promise);
    const hook = await renderTopicController({ readGateway: { getTopic } });

    await act(async () => {
      await hook.result.current.controller.openTopic(firstTopic);
      await hook.result.current.controller.openTopic(firstTopic);
    });
    await waitForState(() => expect(getTopic).toHaveBeenCalledTimes(1));
    await actResolveAndWait(pending, () => pending.promise, firstDetail);
    await waitForTopicDetail(hook, firstDetail);
    expect(getTopic).toHaveBeenCalledTimes(1);
  });

  it('does not let a callback from the previous reply window load the next unseen page', async () => {
    const floors = Array.from({ length: 21 }, (_, i) => i + 1);
    const replies = floors.map((floor) => replyAt(floor));
    const detail = { ...pagedFirstDetail(21, 10), replies: replies.slice(0, 10) };
    const getReplies = jest
      .fn<TestGetReplies>()
      .mockResolvedValueOnce(tenReplyPage(replies.slice(10, 20), { current: 2, next: 3 }))
      .mockResolvedValueOnce(tenReplyPage(replies.slice(20), { current: 3, next: null }));
    const hook = await renderTopicController({ readGateway: replyPageGateway(detail, getReplies) });
    await waitForState(() => expect(hook.result.current.controller.replyNextPage).toBe(2));
    const loadSecondPage = hook.result.current.controller.loadMoreReplies;

    await actAndWait(async () => {
      await loadSecondPage();
      await loadSecondPage();
    });
    expect(getReplies.mock.calls.map(([request]) => replyRequestPage(request))).toEqual([2]);
    await waitForState(() => expect(hook.result.current.controller.replyNextPage).toBe(3));
    await actAndWait(() => hook.result.current.controller.loadMoreReplies());
    expect(getReplies.mock.calls.map(([request]) => replyRequestPage(request))).toEqual([2, 3]);
    await waitForFloors(hook, floors);
  });

  it('converts a linux.do embedded seed offset into the real stream window once', async () => {
    const source = 'linuxdo' as const;
    const topic: Topic = {
      ...firstTopic,
      source,
      url: 'https://linux.do/t/1'
    };
    const detail: TopicDetail = {
      ...firstDetail,
      ...topic,
      replies: [firstReply, replyAt(2, 11)],
      replyCount: 5,
      replyHasMore: true,
      replyNextPage: 2,
      replyNextOffset: 2
    };
    const getReplies = jest.fn<TestGetReplies>(async () => ({
      items: [replyAt(3, 12)],
      currentPage: 1,
      currentOffset: 2,
      previousPage: null,
      previousOffset: null,
      hasMore: false,
      nextPage: null,
      nextOffset: null,
      totalCount: 5
    }));
    const hook = await renderTopicController({
      readGateway: replyPageGateway(detail, getReplies),
      topic
    });

    await waitForState(() => expect(hook.result.current.controller.topicReplies).toHaveLength(2));
    await actAndWait(() => hook.result.current.controller.loadMoreReplies({ silent: true }));

    expect(getReplies).toHaveBeenCalledWith(
      expect.objectContaining({
        order: 'oldest',
        position: { kind: 'cursor', page: 1, offset: 2 }
      }),
      expect.anything()
    );
  });

  it('keeps ordered caches separate and loads the newest tail before its adjacent older window', async () => {
    const detail: TopicDetail = {
      ...firstDetail,
      replies: [firstReply, { ...firstReply, floor: 2, commentId: 11, author: 'head-2' }],
      replyCount: 45,
      replyHasMore: true,
      replyNextPage: 2,
      replyNextOffset: 2
    };
    const tailReplies = [
      { ...firstReply, floor: 45, commentId: 145, author: 'tail-45' },
      { ...firstReply, floor: 44, commentId: 144, author: 'tail-44' }
    ];
    const olderReplies = [
      { ...firstReply, floor: 40, commentId: 140, author: 'older-40' },
      { ...firstReply, floor: 39, commentId: 139, author: 'older-39' }
    ];
    const pendingTail = Promise.withResolvers<Awaited<ReturnType<TestGetReplies>>>();
    const getReplies = jest.fn<TestGetReplies>(async (request) => {
      if (request.position.kind === 'start') {
        if (request.order === 'newest') return pendingTail.promise;
        return { items: detail.replies, currentPage: 1, hasMore: true, nextPage: 2, totalCount: 45 };
      }
      if (request.position.kind === 'cursor' && request.position.page === 4) {
        return {
          items: olderReplies,
          currentPage: 4,
          currentOffset: 30,
          previousPage: 5,
          previousOffset: 40,
          hasMore: false,
          nextPage: null,
          totalCount: 45
        };
      }
      throw new Error(`unexpected reply position ${JSON.stringify(request.position)}`);
    });
    const recordedEvents = captureDiagnosticEvents();
    const hook = await renderTopicController({
      readGateway: replyPageGateway(detail, getReplies)
    });

    await waitForFloors(hook, [1, 2]);
    const oldestKey = forumQueryKeys.replies(hook.result.current.controller.topicQueryKey, 'oldest', 'authenticated:0');
    const newestKey = forumQueryKeys.replies(hook.result.current.controller.topicQueryKey, 'newest', 'authenticated:0');

    await act(async () => hook.result.current.session.commands.view.changeReplyOrder('newest'));
    await waitForState(() => expect(getReplies).toHaveBeenCalledTimes(1));
    expect(hook.result.current.controller.repliesLoading).toBe(true);
    expect(hook.result.current.controller.topicReplies).toEqual([]);
    expect(getReplies.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ order: 'newest', position: { kind: 'start' }, replyCount: 45 })
    );

    await actResolveAndWait(
      pendingTail,
      () => pendingTail.promise,
      tenReplyPage(tailReplies, { current: 5, next: 4, totalCount: 45 })
    );
    await waitForFloors(hook, [45, 44]);

    await actAndWait(() => hook.result.current.controller.loadMoreReplies({ silent: true }));
    expect(getReplies.mock.calls.map(([request]) => replyRequestPage(request))).toEqual([undefined, 4]);
    expect(getReplies.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({
        order: 'newest',
        position: { kind: 'cursor', page: 4, offset: 30 }
      })
    );
    await waitForFloors(hook, [45, 44, 40, 39]);
    expect(appQueryClient.getQueryData(oldestKey)).toBeDefined();
    expect(appQueryClient.getQueryData(newestKey)).toBeDefined();
    expect(recordedEvents).toContainEqual(
      expect.objectContaining({
        area: 'reply',
        operation: 'refresh',
        outcome: 'success',
        phase: 'finish',
        positionKind: 'start',
        replyOrder: 'newest',
        resolvedPage: 5
      })
    );

    await actAndWait(() => expect(hook.result.current.controller.refreshWholeTopic()).resolves.toBe('completed'));
    expect(appQueryClient.getQueryData(oldestKey)).toBeUndefined();
    expect(appQueryClient.getQueryData(newestKey)).toBeDefined();

    await act(async () => hook.result.current.session.commands.view.changeReplyOrder('oldest'));
    await waitForFloors(hook, [1, 2]);
    expect(getReplies).toHaveBeenCalledTimes(4);
  });

  it('reorders a complete V2EX collection locally and refreshes only replies', async () => {
    const replies = [replyAt(1), replyAt(2), replyAt(3)];
    const topic = { ...firstTopic, source: 'v2ex' as const, url: 'https://www.v2ex.com/t/1', replyCount: 3 };
    const detail = {
      ...firstDetail,
      ...topic,
      replies,
      replyCompleteness: 'complete' as const,
      replyHasMore: false,
      replyNextPage: null
    };
    const getTopic = jest.fn<TestGetTopic>(async () => detail);
    const getReplies = jest.fn<TestGetReplies>(async () => ({
      items: replies,
      completeness: 'complete',
      currentPage: 1,
      currentOffset: 0,
      previousPage: null,
      previousOffset: null,
      hasMore: false,
      nextPage: null,
      nextOffset: null,
      totalCount: 3
    }));
    const hook = await renderTopicController({
      readGateway: {
        getTopic,
        getReplies
      },
      topic
    });

    await waitForFloors(hook, [1, 2, 3]);
    await act(async () => hook.result.current.session.commands.view.changeReplyOrder('newest'));

    await waitForFloors(hook, [3, 2, 1]);
    await act(async () => hook.result.current.session.commands.view.changeReplyOrder('oldest'));
    await waitForFloors(hook, [1, 2, 3]);
    await actAndWait(() => expect(hook.result.current.controller.refreshTopicReplies()).resolves.toBe('completed'));

    expectCalledOnce({ getTopic, getReplies });
  });

  it('keeps the first 100 V2EX replies without transport until loading the linked next page', async () => {
    jest.useFakeTimers();
    try {
      const prefix = v2exReplyRange(1, 100);
      const nextReplies = v2exReplyRange(101, 147);
      const { topic, detail } = v2exOpeningPage(prefix, 147, '<p>V2EX body</p>');
      const pendingReplies = Promise.withResolvers<RepliesResponse>();
      const getReplies = jest.fn<TestGetReplies>(() => pendingReplies.promise);
      const hook = await renderTopicController({
        readGateway: replyPageGateway(detail, getReplies),
        topic
      });

      await waitFor(() => expect(hook.result.current.controller.topicDetail?.contentHtml).toContain('V2EX body'));
      expect(hook.result.current.controller.topicDetail?.contentHtml).toContain('V2EX body');
      expect(getReplies).not.toHaveBeenCalled();
      expect(hook.result.current.controller.topicReplies).toHaveLength(100);
      expect(hook.result.current.controller.topicReplies.at(-1)?.floor).toBe(100);
      expect(hook.result.current.controller.replyHasMore).toBe(true);
      expect(hook.result.current.controller.replyRowsPartial).toBe(false);

      let loadMore: ReturnType<typeof hook.result.current.controller.loadMoreReplies>;
      await act(async () => {
        loadMore = hook.result.current.controller.loadMoreReplies({ silent: true });
        await Promise.resolve();
      });
      await waitFor(() => expect(getReplies).toHaveBeenCalledTimes(1));
      expect(getReplies).toHaveBeenCalledWith(
        expect.objectContaining({ position: { kind: 'cursor', page: 2, offset: null } }),
        expect.anything()
      );

      await actResolveAndWait(pendingReplies, () => loadMore, v2exLastPage(nextReplies, 147));
      await waitFor(() => expect(hook.result.current.controller.topicReplies).toHaveLength(147));
      expect(hook.result.current.controller.topicReplies.at(-1)?.floor).toBe(147);
      expect(hook.result.current.controller.replyHasMore).toBe(false);
      expect(hook.result.current.controller.replyRowsPartial).toBe(false);

      await actAndWait(() => jest.advanceTimersByTimeAsync(60_000));
      expect(getReplies).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps all 146 valid V2EX replies when one later-page row is malformed', async () => {
    const prefix = v2exReplyRange(1, 100);
    const partialReplies = v2exReplyRange(101, 146);
    const { topic, detail } = v2exOpeningPage(prefix, 147);
    const getReplies = jest.fn<TestGetReplies>(async () => v2exLastPage(partialReplies, 147, 'partial'));
    const hook = await renderTopicController({
      readGateway: replyPageGateway(detail, getReplies),
      topic
    });

    await waitForState(() => expect(hook.result.current.controller.topicReplies).toHaveLength(100));
    expect(getReplies).not.toHaveBeenCalled();
    await actAndWait(() => hook.result.current.controller.loadMoreReplies({ silent: true }));
    await waitForState(() => expect(hook.result.current.controller.topicReplies).toHaveLength(146));
    expect(hook.result.current.controller.topicReplies.at(-1)?.floor).toBe(146);
    expect(hook.result.current.controller.replyRowsPartial).toBe(true);
    expect(hook.result.current.controller.topicDetail?.replyCount).toBe(147);
    expect(getReplies).toHaveBeenCalledTimes(1);
  });

  it('keeps a 100-reply V2EX prefix after an explicit next-page read fails', async () => {
    jest.useFakeTimers();
    try {
      const prefix = v2exReplyRange(1, 100);
      const { topic, detail } = v2exOpeningPage(prefix, 147, '<p>V2EX body</p>');
      const getReplies = jest.fn<TestGetReplies>(async () => {
        throw new Error('V2EX 回复总数已变化，无法确认完整集合');
      });
      const hook = await renderTopicController({
        readGateway: replyPageGateway(detail, getReplies),
        topic
      });

      await waitFor(() => expect(hook.result.current.controller.topicReplies).toHaveLength(100));
      expect(getReplies).not.toHaveBeenCalled();
      await actAndWait(() =>
        expect(hook.result.current.controller.loadMoreReplies({ silent: true })).resolves.toBe('failed')
      );
      await waitFor(() => expect(hook.result.current.controller.replyEndError?.message).toContain('回复总数已变化'));
      expect(hook.result.current.controller.topicDetail?.contentHtml).toContain('V2EX body');
      expect(hook.result.current.controller.topicReplies).toHaveLength(100);
      expect(hook.result.current.controller.topicReplies.at(-1)?.floor).toBe(100);
      expect(hook.result.current.controller.replyRowsPartial).toBe(false);

      await actAndWait(() => jest.advanceTimersByTimeAsync(60_000));
      expect(getReplies).toHaveBeenCalledTimes(1);
      expect(hook.result.current.controller.topicReplies).toHaveLength(100);
      expect(hook.result.current.controller.topicError).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it('reads an empty partial V2EX window once and then settles', async () => {
    jest.useFakeTimers();
    try {
      const recovered = replyAt(2);
      const topic = { ...firstTopic, source: 'v2ex' as const, url: 'https://www.v2ex.com/t/1', replyCount: 2 };
      const detail: TopicDetail = {
        ...firstDetail,
        ...topic,
        replies: [],
        replyCompleteness: 'partial',
        replyCount: undefined,
        replyHasMore: true,
        replyNextPage: null
      };
      const getReplies = jest.fn<TestGetReplies>(async () => ({
        items: [recovered],
        completeness: 'partial',
        currentPage: 1,
        currentOffset: 0,
        previousPage: null,
        previousOffset: null,
        hasMore: false,
        nextPage: null,
        nextOffset: null,
        totalCount: undefined
      }));
      const hook = await renderTopicController({
        readGateway: replyPageGateway(detail, getReplies),
        topic
      });

      await waitForReplies(hook, [recovered]);
      expect(getReplies).toHaveBeenCalledTimes(1);
      expect(hook.result.current.controller.repliesLoading).toBe(false);

      await actAndWait(() => jest.advanceTimersByTimeAsync(60_000));
      expect(getReplies).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('refreshes only the V2EX start window after loading a later page and keeps both on failure', async () => {
    const replies = v2exReplyRange(1, 147);
    const { topic, detail } = v2exOpeningPage(replies.slice(0, 100), 147);
    const getTopic = jest.fn<TestGetTopic>(async () => detail);
    const getReplies = jest.fn<TestGetReplies>(async ({ position }) => {
      const second = position.kind === 'cursor' && position.page === 2;
      return {
        items: second ? replies.slice(100) : detail.replies.map((reply) => ({ ...reply, contentHtml: '<p>fresh</p>' })),
        completeness: 'complete',
        currentPage: second ? 2 : 1,
        previousPage: second ? 1 : null,
        hasMore: !second,
        nextPage: second ? null : 2,
        totalCount: 147
      };
    });
    const hook = await renderTopicController({ readGateway: { getTopic, getReplies }, topic });
    await waitForState(() => expect(hook.result.current.controller.topicReplies).toHaveLength(100));
    await actAndWait(() =>
      expect(hook.result.current.controller.loadMoreReplies({ silent: true })).resolves.toBe('completed')
    );
    await waitForReplies(hook, replies);
    getReplies.mockClear();
    getReplies.mockRejectedValueOnce(new Error('offline'));

    await actAndWait(() => expect(hook.result.current.controller.refreshTopicReplies()).resolves.toBe('failed'));
    expect(hook.result.current.controller.topicReplies).toEqual(replies);
    expect(hook.result.current.controller.repliesError?.message).toBe('offline');
    await actAndWait(() => expect(hook.result.current.controller.retryReplies()).resolves.toBe('completed'));
    expect(getReplies.mock.calls.map(([request]) => request.position)).toEqual([{ kind: 'start' }, { kind: 'start' }]);
    await waitForState(() => expect(hook.result.current.controller.topicReplies).toHaveLength(100));
    expect(hook.result.current.controller.topicDetail?.contentHtml).toBe(detail.contentHtml);
    expect(hook.result.current.controller.topicReplies[0].contentHtml).toBe('<p>fresh</p>');
    expect(hook.result.current.controller.repliesError).toBeNull();
    expect(hook.result.current.controller.replyHasMore).toBe(true);
    expect(getTopic).toHaveBeenCalledTimes(1);
  });

  it('restarts a centered newest window and discards the outgoing adjacent read', async () => {
    const opening = { ...firstReply, floor: 1 };
    const target = replyAt(35, 35);
    const tail = replyAt(80, 80);
    const updatedTail = { ...tail, floor: 81, commentId: 81 };
    const getTopic = jest.fn<TestGetTopic>(async () => ({
      ...firstDetail,
      replies: [opening],
      replyCount: 80,
      replyCompleteness: 'complete',
      replyHasMore: true,
      replyNextPage: 2
    }));
    const adjacent = Promise.withResolvers<RepliesResponse>();
    const refresh = Promise.withResolvers<RepliesResponse>();
    const getReplies = jest
      .fn<TestGetReplies>()
      .mockResolvedValueOnce({ items: [tail], currentPage: 8, hasMore: true, nextPage: 7 })
      .mockResolvedValueOnce({ items: [target], currentPage: 4, previousPage: 5, hasMore: true, nextPage: 3 })
      .mockImplementationOnce(() => adjacent.promise)
      .mockImplementationOnce(() => refresh.promise);
    const notify = jest.fn();
    const hook = await renderTopicController({ notify, readGateway: { getTopic, getReplies } });
    await waitForReplies(hook, [opening]);
    await act(async () => hook.result.current.session.commands.view.changeReplyOrder('newest'));
    await waitForReplies(hook, [tail]);
    await actAndWait(() =>
      expect(hook.result.current.controller.locateReply({ floor: 35 }, { silent: true })).resolves.toBe('completed')
    );
    await waitForReplies(hook, [target]);

    const { pending: loadMore } = await actStart(() => hook.result.current.controller.loadMoreReplies());
    await waitForState(() => expect(getReplies).toHaveBeenCalledTimes(3));
    const adjacentSignal = getReplies.mock.calls[2][0].signal;
    const { pending: refreshWindow } = await actStart(() => hook.result.current.controller.refreshTopicReplies());
    await waitForState(() => expect(getReplies).toHaveBeenCalledTimes(4));
    expect(adjacentSignal?.aborted).toBe(true);
    expect(hook.result.current.controller.topicReplies).toEqual([target]);
    await act(async () => {
      await hook.result.current.controller.loadPreviousReplies({ silent: true });
      await hook.result.current.controller.loadMoreReplies({ silent: true });
    });
    expect(getReplies.mock.calls.map(([request]) => [request.order, request.position.kind])).toEqual([
      ['newest', 'start'],
      ['newest', 'target'],
      ['newest', 'cursor'],
      ['newest', 'start']
    ]);
    await act(async () => {
      refresh.resolve({ items: [updatedTail], currentPage: 9, hasMore: true, nextPage: 8 });
      await expect(refreshWindow).resolves.toBe('completed');
      adjacent.resolve({ items: [{ ...target, floor: 25 }], currentPage: 3, hasMore: true, nextPage: 2 });
      await expect(loadMore).resolves.toBe('stale');
    });
    await waitForReplies(hook, [updatedTail]);
    expect(notify).not.toHaveBeenCalledWith('已加载 1 条回复');
    expect(hook.result.current.controller.replyNextPage).toBe(8);
    expect(hook.result.current.controller.replyHasPrevious).toBe(false);
    expect(getTopic).toHaveBeenCalledTimes(1);
  });

  it('keeps an explicit full refresh on the refreshed V2EX page window', async () => {
    const prefix = [replyAt(1)];
    const topic = { ...firstTopic, source: 'v2ex' as const, url: 'https://www.v2ex.com/t/1', replyCount: 2 };
    const detail: TopicDetail = {
      ...firstDetail,
      ...topic,
      replies: prefix,
      replyCompleteness: 'partial',
      replyHasMore: true,
      replyNextPage: null
    };
    const getTopic = jest.fn<TestGetTopic>(async () => detail);
    const getReplies = jest.fn<TestGetReplies>();
    const hook = await renderTopicController({ readGateway: { getTopic, getReplies }, topic });

    await waitForReplies(hook, prefix);
    expect(getTopic).toHaveBeenCalledTimes(1);
    expect(getReplies).not.toHaveBeenCalled();

    await actAndWait(() => expect(hook.result.current.controller.refreshWholeTopic()).resolves.toBe('completed'));

    expect(getTopic).toHaveBeenCalledTimes(2);
    expect(getReplies).not.toHaveBeenCalled();
    expect(hook.result.current.controller.topicReplies).toEqual(prefix);
  });

  it('rejects an unconfirmed tail without applying it and retries the same order', async () => {
    const detail = pagedFirstDetail(45, 1);
    const tail = replyAt(45);
    const getReplies = jest
      .fn<TestGetReplies>()
      .mockResolvedValueOnce({ items: [tail], hasMore: false, nextPage: null })
      .mockResolvedValueOnce({
        items: [tail],
        currentPage: 5,
        currentOffset: 40,
        hasMore: false,
        nextPage: null,
        totalCount: 45
      });
    const hook = await renderTopicController({
      readGateway: replyPageGateway(detail, getReplies)
    });

    await waitForTopicDetail(hook, detail);
    await act(async () => hook.result.current.session.commands.view.changeReplyOrder('newest'));
    await waitFor(() => expect(hook.result.current.controller.repliesError?.message).toContain('未确认回复窗口页码'));
    expect(hook.result.current.controller.topicReplies).toEqual([]);

    // Flush the effect that registers the failed window for retry after the query reports its error.
    await act(async () => {});
    await actAndWait(() => expect(hook.result.current.controller.retryReplies()).resolves.toBe('completed'));
    expect(getReplies.mock.calls.map(([request]) => [request.order, request.position.kind])).toEqual([
      ['newest', 'start'],
      ['newest', 'start']
    ]);
    await waitForFloors(hook, [45]);
  });

  it('retries a failed reply read without a hidden topic-count refresh', async () => {
    const detail = pagedFirstDetail(45, 10);
    const getTopic = jest.fn<TestGetTopic>(async () => detail);
    const getReplies = jest
      .fn<TestGetReplies>()
      .mockRejectedValueOnce(new Error('NodeSeek 回复窗口暂时无法确认'))
      .mockResolvedValue(tenReplyPage([replyAt(45)], { current: 5, next: 4, totalCount: 45 }));
    const hook = await renderTopicController({ readGateway: { getReplies, getTopic } });

    await act(async () => hook.result.current.session.commands.view.changeReplyOrder('newest'));
    await waitFor(() => expect(hook.result.current.controller.repliesError?.message).toContain('暂时无法确认'));
    await actAndWait(() => expect(hook.result.current.controller.retryReplies()).resolves.toBe('completed'));

    await waitForFloors(hook, [45]);
    expect(hook.result.current.controller.repliesLoading).toBe(false);
    expect(getTopic).toHaveBeenCalledTimes(1);
    expect(getReplies).toHaveBeenCalledTimes(2);
    expect(getReplies.mock.calls.map(([request]) => request.replyCount)).toEqual([45, 45]);
  });

  it('preserves loaded pages and cursor when the next reply page fails', async () => {
    const detail = { ...firstDetail, replyHasMore: true, replyNextPage: 2, replyNextOffset: 1 };
    const getReplies = jest.fn<TestGetReplies>(async () => {
      throw new Error('offline');
    });
    const hook = await renderTopicController({
      readGateway: replyPageGateway(detail, getReplies)
    });

    await actAndWait(() => hook.result.current.controller.openTopic(firstTopic));
    await waitForState(() => expect(hook.result.current.controller.replyHasMore).toBe(true));
    await actAndWait(() => hook.result.current.controller.loadMoreReplies());

    expect(hook.result.current.controller.topicReplies).toEqual([firstReply]);
    expect(hook.result.current.controller.replyHasMore).toBe(true);
    await waitFor(() => expect(hook.result.current.controller.replyEndError?.message).toBe('offline'));
    expect(hook.result.current.controller.repliesError).toBeNull();
  });

  it.each(['linuxdo', 'yaohuo'] as const)(
    'retries an ordinary %s edge at the same cursor without refreshing the topic count',
    async (source) => {
      const topic: Topic = siteTopic(source);
      const detail: TopicDetail = {
        ...firstDetail,
        ...topic,
        replyCount: 20,
        replyHasMore: true,
        replyNextPage: 2,
        replyNextOffset: 10
      };
      const nextReply = replyAt(11);
      const getTopic = jest.fn<TestGetTopic>(async () => detail);
      const getReplies = jest
        .fn<TestGetReplies>()
        .mockRejectedValueOnce(new Error('ordinary edge failure'))
        .mockResolvedValueOnce(tenReplyPage([nextReply], { current: 2, next: null }));
      const hook = await renderTopicController({ readGateway: { getReplies, getTopic }, topic });

      await waitForState(() => expect(hook.result.current.controller.replyHasMore).toBe(true));
      await actAndWait(() => hook.result.current.controller.loadMoreReplies());
      await waitFor(() => expect(hook.result.current.controller.replyEndError?.message).toBe('ordinary edge failure'));
      await actAndWait(() => expect(hook.result.current.controller.retryReplies('end')).resolves.toBe('completed'));

      expect(getTopic).toHaveBeenCalledTimes(1);
      const expectedPage = source === 'yaohuo' ? 2 : 1;
      expect(getReplies.mock.calls.map(([request]) => [request.position, request.replyCount])).toEqual([
        [{ kind: 'cursor', page: expectedPage, offset: 10 }, 20],
        [{ kind: 'cursor', page: expectedPage, offset: 10 }, 20]
      ]);
      expect(hook.result.current.controller.topicReplies).toEqual([firstReply, nextReply]);
    }
  );

  it.each(['linuxdo', 'yaohuo'] as const)(
    'retries an ordinary %s previous edge at the same cursor without refreshing the topic count',
    async (source) => {
      const topic: Topic = siteTopic(source);
      const detail: TopicDetail = { ...firstDetail, ...topic, replies: [], replyCount: 20 };
      const anchor = replyAt(20);
      const previousReply = replyAt(10);
      const getTopic = jest.fn<TestGetTopic>(async () => detail);
      const getReplies = jest
        .fn<TestGetReplies>()
        .mockResolvedValueOnce({
          items: [anchor],
          currentPage: 2,
          currentOffset: 10,
          previousPage: 1,
          previousOffset: 0,
          hasMore: false,
          nextPage: null
        })
        .mockRejectedValueOnce(new Error('ordinary previous edge failure'))
        .mockResolvedValueOnce(tenReplyPage([previousReply], { current: 1, next: 2 }));
      const hook = await renderTopicController({
        readGateway: { getReplies, getTopic },
        location: { kind: 'reply', target: { floor: 20 } },
        topic
      });

      await waitForReplies(hook, [anchor]);
      await actAndWait(() => hook.result.current.controller.loadPreviousReplies());
      await waitFor(() =>
        expect(hook.result.current.controller.replyStartError?.message).toBe('ordinary previous edge failure')
      );
      await actAndWait(() => expect(hook.result.current.controller.retryReplies('start')).resolves.toBe('completed'));

      expect(getTopic).toHaveBeenCalledTimes(1);
      expect(getReplies.mock.calls.map(([request]) => [request.position, request.replyCount])).toEqual([
        [{ kind: 'target', target: { floor: 20 } }, 20],
        [{ kind: 'cursor', page: 1, offset: 0 }, 20],
        [{ kind: 'cursor', page: 1, offset: 0 }, 20]
      ]);
      expect(hook.result.current.controller.topicReplies).toEqual([previousReply, anchor]);
    }
  );

  it('keeps the NodeSeek total unavailable after loading a terminal adjacent page', async () => {
    const detail: TopicDetail = {
      ...firstDetail,
      replyCount: undefined,
      replyHasMore: true,
      replyNextPage: 2,
      replyNextOffset: 10
    };
    const terminalReplies = [11, 12, 13, 14].map((floor) => replyAt(floor));
    const getReplies = jest.fn<TestGetReplies>(async () =>
      tenReplyPage(terminalReplies, { current: 2, previous: 1, next: null })
    );
    const hook = await renderTopicController({
      readGateway: replyPageGateway(detail, getReplies)
    });

    await waitForState(() => expect(hook.result.current.controller.replyHasMore).toBe(true));
    await actAndWait(() => hook.result.current.controller.loadMoreReplies({ silent: true }));

    await waitFor(() => expect(hook.result.current.controller.topicDetail?.replyCount).toBeUndefined());
    expect(hook.result.current.controller.topicReplies.map((reply) => reply.floor)).toEqual([1, 11, 12, 13, 14]);
  });

  it('does not let opposite pagination replace a pending edge retry', async () => {
    const anchor = replyAt(20);
    const previous = replyAt(10);
    const next = replyAt(30);
    const pendingPrevious = Promise.withResolvers<RepliesResponse>();
    let previousAttempts = 0;
    const getReplies = jest.fn<TestGetReplies>(async (request) => {
      if (request.position.kind === 'target') {
        return tenReplyPage([anchor], { current: 2, previous: 1, next: 3 });
      }
      if (request.position.kind === 'cursor' && request.position.page === 1) {
        previousAttempts += 1;
        if (previousAttempts === 1) throw new Error('previous window failed');
        return pendingPrevious.promise;
      }
      return {
        items: [next],
        currentPage: 3,
        currentOffset: 20,
        previousPage: 2,
        previousOffset: 10,
        hasMore: false,
        nextPage: null
      };
    });
    const hook = await renderTopicController({
      readGateway: {
        getTopic: jest.fn<TestGetTopic>(async () => ({ ...firstDetail, replyCount: 30 })),
        getReplies
      },
      location: { kind: 'reply', target: { floor: 20 } }
    });

    await waitForReplies(hook, [anchor]);
    await actAndWait(() => hook.result.current.controller.loadPreviousReplies());
    await waitFor(() => expect(hook.result.current.controller.replyStartError).not.toBeNull());

    let retryPromise!: Promise<LinuxDoReadResumeOutcome>;
    await act(async () => {
      retryPromise = hook.result.current.controller.retryReplies('start');
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(getReplies.mock.calls.flatMap(([request]) => replyRequestPage(request) ?? [])).toEqual([1, 1])
    );
    await actAndWait(() => hook.result.current.controller.loadMoreReplies());

    expect(getReplies.mock.calls.flatMap(([request]) => replyRequestPage(request) ?? [])).toEqual([1, 1]);
    expect(hook.result.current.controller.replyStartError).not.toBeNull();

    await actResolveAndWait(pendingPrevious, () => retryPromise, tenReplyPage([previous], { current: 1, next: 2 }));
    await waitForReplies(hook, [previous, anchor]);

    await actAndWait(() => hook.result.current.controller.loadMoreReplies());
    await waitForReplies(hook, [previous, anchor, next]);
    expect(getReplies.mock.calls.flatMap(([request]) => replyRequestPage(request) ?? [])).toEqual([1, 1, 3]);
  });
});
