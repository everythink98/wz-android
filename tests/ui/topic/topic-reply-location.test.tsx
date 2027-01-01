import {
  firstTopic,
  firstReply,
  firstDetail,
  siteTopic,
  replyAt,
  type TestGetTopic,
  type TestGetReplies,
  type ReplyRequest,
  pagedFirstDetail,
  lastReplyPage,
  tenReplyPage,
  v2exOpeningPage,
  v2exLastPage,
  replyPageGateway,
  replyRequestPage,
  renderTopicController,
  waitForReplies,
  waitForTopicDetail,
  setupTopicReads
} from './topicReadFixture';
import { describe, expect, it, jest } from '@jest/globals';
import { act, waitFor } from '@testing-library/react-native';
import { waitForState, actStart, actResolveAndWait, actAndWait } from '../../helpers/actAndWait';
import { appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import type { ReplyLocationRequestOutcome } from '@/features/topic/useTopicLocationRequest';
import type { ReadResumeOutcome } from '@/domain/session/sessionContracts';
import type { RequestReadVerification } from '@/forum/readRecovery';
import { LinuxDoCloudflareError } from '@/platform/network/cloudflareChallenge';
import type { RepliesResponse, Reply, TopicLocationTarget, Topic, TopicDetail } from '@/domain/forum/models';
import { NodeSeekReplySearchIncomplete } from '@/domain/forum/replySearchContinuation';
import { createTestReply } from '../../helpers/topicFixtures';

function replyRequestTarget(request: ReplyRequest) {
  return request.position.kind === 'target' ? request.position.target : undefined;
}

function paginatedV2exTopic() {
  const topic: Topic = { ...siteTopic('v2ex'), replyCount: 101 };
  const detail: TopicDetail = {
    ...firstDetail,
    ...topic,
    replyCompleteness: 'partial',
    replyHasMore: true,
    replyNextPage: 2
  };
  const target = replyAt(101, 1101);
  const page = { items: [target], currentPage: 2, hasMore: false, nextPage: null, nextOffset: null };
  return { topic, detail, target, page };
}

function pendingRefresh(detail: TopicDetail) {
  const pendingDetail = Promise.withResolvers<TopicDetail>();
  const getTopic = jest
    .fn<TestGetTopic>()
    .mockResolvedValueOnce(detail)
    .mockImplementationOnce(async () => pendingDetail.promise);
  return { getTopic, pendingDetail };
}

function nodeSeekMenuDetail(replyCount?: number): TopicDetail {
  return {
    ...pagedFirstDetail(32, 10),
    replies: Array.from({ length: 10 }, (_, index) => replyAt(index + 1)),
    replyCount,
    nodeSeekLastPage: 4,
    replyCompleteness: 'complete'
  };
}

function nodeSeekMenuTail() {
  return {
    ...tenReplyPage([replyAt(31), replyAt(32)], { current: 4, previous: 3, next: null }),
    replyWatermark: 32
  };
}

function refreshedWindow(detail: TopicDetail, reply: Reply): TopicDetail {
  return {
    ...detail,
    replies: [reply],
    replyCount: 1,
    replyHasMore: false,
    replyNextPage: null,
    replyNextOffset: null
  };
}

describe('topic reply location', () => {
  setupTopicReads();

  it.each([undefined, 15, 96])(
    'stages only the confirmed NodeSeek tail for a missing or inconsistent count (%s) and reuses a matching jump',
    async (count) => {
      const detail = nodeSeekMenuDetail(count);
      const page = nodeSeekMenuTail();
      const getReplies = jest.fn<TestGetReplies>(async () => page);
      const hook = await renderTopicController({
        topic: { ...firstTopic, replyCount: 85 },
        readGateway: replyPageGateway(detail, getReplies)
      });
      await waitForReplies(hook, detail.replies);
      expect(getReplies).not.toHaveBeenCalled();
      const query = hook.result.current.controller.replyFloorMenuQuery!;
      await actAndWait(() => appQueryClient.query(query));
      await actAndWait(() => appQueryClient.query(query));
      expect(getReplies).toHaveBeenCalledTimes(1);
      expect(getReplies.mock.calls[0][0]).toMatchObject({
        order: 'oldest',
        position: { kind: 'cursor', page: 4, offset: null }
      });
      expect(hook.result.current.controller.topicReplies).toEqual(detail.replies);
      expect(hook.result.current.controller.topicDetail).toEqual(detail);
      expect(hook.result.current.controller.readingEntry.location).toBeUndefined();
      expect(hook.result.current.session.state.replyOrder).toBe('oldest');
      await actAndWait(() => hook.result.current.controller.requestLocation({ kind: 'reply', target: { floor: 32 } }));
      await waitForReplies(hook, page.items);
      expect(hook.result.current.controller.readingEntry.targetReplyKey).toBe('comment:132');
      expect(getReplies).toHaveBeenCalledTimes(1);
    }
  );

  it.each(['ready', 'pending'])('discards a %s NodeSeek menu read after a comments refresh', async (stage) => {
    const detail = nodeSeekMenuDetail();
    const opening = tenReplyPage([{ ...replyAt(1), contentHtml: '<p>更新首页</p>' }, ...detail.replies.slice(1)], {
      current: 1,
      next: 2
    });
    const tail = {
      ...nodeSeekMenuTail(),
      items: [replyAt(31), { ...replyAt(32), contentHtml: '<p>更新末页</p>' }, replyAt(33)],
      replyWatermark: 33
    };
    const previous = Promise.withResolvers<RepliesResponse>();
    const getReplies = jest
      .fn<TestGetReplies>()
      .mockImplementationOnce(() => previous.promise)
      .mockImplementation(async ({ position }) => (position.kind === 'start' ? opening : tail));
    const hook = await renderTopicController({ readGateway: replyPageGateway(detail, getReplies) });
    await waitForReplies(hook, detail.replies);
    const menu = () => appQueryClient.query(hook.result.current.controller.replyFloorMenuQuery!);
    const { pending } = await actStart(() => menu().catch(() => undefined));
    await waitForState(() => expect(getReplies).toHaveBeenCalledTimes(1));
    const finishPrevious = () => actResolveAndWait(previous, () => pending, nodeSeekMenuTail());
    if (stage === 'ready') {
      await finishPrevious();
      await expect(pending).resolves.toMatchObject({ pages: [{ replyWatermark: 32 }] });
    }
    await actAndWait(() => expect(hook.result.current.controller.refreshTopicReplies()).resolves.toBe('completed'));
    await waitForReplies(hook, opening.items);
    if (stage === 'pending') await finishPrevious();
    await actAndWait(() => expect(menu()).resolves.toMatchObject({ pages: [{ replyWatermark: 33 }] }));
    await actAndWait(() => hook.result.current.controller.requestLocation({ kind: 'reply', target: { floor: 32 } }));
    await waitForReplies(hook, tail.items);
    expect(hook.result.current.controller.readingEntry.targetReplyKey).toBe('comment:132');
    expect(getReplies).toHaveBeenCalledTimes(3);
  });

  it('finds the new NodeSeek tail on retry when the former last page now links to another page', async () => {
    const detail = nodeSeekMenuDetail();
    const fourth = tenReplyPage(
      Array.from({ length: 10 }, (_, i) => replyAt(31 + i)),
      {
        current: 4,
        previous: 3,
        next: 5
      }
    );
    const getReplies = jest
      .fn<TestGetReplies>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockImplementation(async ({ order, position }) => {
        if (position.kind === 'cursor' && position.page === 4) return fourth;
        if ((position.kind === 'cursor' && position.page === 5) || (order === 'newest' && position.kind === 'start')) {
          const adjacent = order === 'newest' ? { next: 4 } : { previous: 4, next: null };
          return { ...tenReplyPage([replyAt(41)], { current: 5, ...adjacent }), replyWatermark: 41 };
        }
        throw new Error('Unexpected NodeSeek window');
      });
    const hook = await renderTopicController({ readGateway: replyPageGateway(detail, getReplies) });
    await waitForReplies(hook, detail.replies);
    const menu = () => appQueryClient.query(hook.result.current.controller.replyFloorMenuQuery!);
    await actAndWait(() => expect(menu()).rejects.toThrow('offline'));
    await actAndWait(() => expect(menu()).resolves.toMatchObject({ pages: [{ currentPage: 5, replyWatermark: 41 }] }));
    expect(hook.result.current.controller.topicReplies).toEqual(detail.replies);
    expect(hook.result.current.session.state.replyOrder).toBe('oldest');
  });

  it('keeps a consistent NodeSeek total and does not prepare a terminal read', async () => {
    const detail = nodeSeekMenuDetail(32);
    const getReplies = jest.fn<TestGetReplies>();
    const hook = await renderTopicController({ readGateway: replyPageGateway(detail, getReplies) });
    await waitForReplies(hook, detail.replies);
    expect(hook.result.current.controller.replyFloorMenuQuery).toBeUndefined();
    expect(getReplies).not.toHaveBeenCalled();
  });

  it('uses a cached newest NodeSeek window for the menu without replacing the oldest window', async () => {
    const detail = nodeSeekMenuDetail();
    const getReplies = jest.fn<TestGetReplies>(async () => nodeSeekMenuTail());
    const hook = await renderTopicController({ readGateway: replyPageGateway(detail, getReplies) });
    await waitForReplies(hook, detail.replies);
    const newest = forumQueryKeys.replies(hook.result.current.controller.topicQueryKey, 'newest', 'authenticated:0');
    const page = {
      ...tenReplyPage([replyAt(32), replyAt(31)], { current: 4, next: 3 }),
      replyWatermark: 32
    };
    appQueryClient.setQueryData(newest, { pages: [{ ...page, position: { kind: 'start' } }] });
    const query = hook.result.current.controller.replyFloorMenuQuery!;
    await actAndWait(() =>
      expect(appQueryClient.query(query)).resolves.toMatchObject({ order: 'newest', pages: [page] })
    );
    expect(hook.result.current.controller.topicReplies).toEqual(detail.replies);
    expect(hook.result.current.session.state.replyOrder).toBe('oldest');
    expect(getReplies).not.toHaveBeenCalled();
    await actAndWait(() => hook.result.current.controller.requestLocation({ kind: 'reply', target: { floor: 32 } }));
    await waitForReplies(hook, nodeSeekMenuTail().items);
    expect(getReplies.mock.calls.map(([request]) => request.position)).toEqual([
      { kind: 'target', target: { floor: 32 } }
    ]);
  });

  it('discards a pending menu tail after a NodeSeek account change', async () => {
    let epoch = 0;
    const detail = nodeSeekMenuDetail();
    const first = Promise.withResolvers<RepliesResponse>();
    const getReplies = jest
      .fn<TestGetReplies>()
      .mockImplementationOnce(() => first.promise)
      .mockResolvedValueOnce(nodeSeekMenuTail());
    const hook = await renderTopicController({
      readGateway: replyPageGateway(detail, getReplies),
      getSessionEpochs: () => ({ ...initialForumSessionEpochs, nodeseek: epoch })
    });
    await waitForReplies(hook, detail.replies);
    const query = hook.result.current.controller.replyFloorMenuQuery!;
    const { pending } = await actStart(() => appQueryClient.query(query).catch((error: Error) => error));
    await waitForState(() => expect(getReplies).toHaveBeenCalledTimes(1));
    epoch++;
    await hook.rerender(undefined);
    await waitForReplies(hook, detail.replies);
    await actResolveAndWait(first, () => pending, nodeSeekMenuTail());
    await expect(pending).resolves.toBeInstanceOf(Error);
    expect(hook.result.current.controller.replyFloorMenuQuery?.queryKey).not.toEqual(query.queryKey);
    await actAndWait(() => hook.result.current.controller.requestLocation({ kind: 'reply', target: { floor: 32 } }));
    await waitForReplies(hook, nodeSeekMenuTail().items);
    expect(
      getReplies.mock.calls.map(([request, context]) => [request.position.kind, context?.plan?.cacheScope])
    ).toEqual([
      ['cursor', 'authenticated:0'],
      ['target', 'authenticated:1']
    ]);
  });

  it('does not substitute another reply when the selected NodeSeek floor is missing from the staged tail', async () => {
    const detail = nodeSeekMenuDetail();
    const page = nodeSeekMenuTail();
    const getReplies = jest
      .fn<TestGetReplies>()
      .mockResolvedValueOnce({ ...page, items: [replyAt(32)] })
      .mockResolvedValueOnce(page);
    const hook = await renderTopicController({ readGateway: replyPageGateway(detail, getReplies) });
    await waitForReplies(hook, detail.replies);
    await actAndWait(() => appQueryClient.query(hook.result.current.controller.replyFloorMenuQuery!));
    await actAndWait(() => hook.result.current.controller.requestLocation({ kind: 'reply', target: { floor: 31 } }));
    await waitForReplies(hook, page.items);
    expect(getReplies.mock.calls[1][0].position).toEqual({ kind: 'target', target: { floor: 31 } });
    expect(hook.result.current.controller.readingEntry.targetReplyKey).toBe('comment:131');
  });

  it('uses the source newest window if no final NodeSeek page was confirmed', async () => {
    const detail = { ...nodeSeekMenuDetail(), nodeSeekLastPage: undefined };
    const getReplies = jest.fn<TestGetReplies>(async () => ({
      ...tenReplyPage([replyAt(32), replyAt(31)], { current: 4, next: 3 }),
      replyWatermark: 32
    }));
    const hook = await renderTopicController({ readGateway: replyPageGateway(detail, getReplies) });
    await waitForReplies(hook, detail.replies);
    await actAndWait(() => appQueryClient.query(hook.result.current.controller.replyFloorMenuQuery!));
    expect(getReplies.mock.calls[0][0]).toMatchObject({ position: { kind: 'start' }, order: 'newest' });
    expect(hook.result.current.controller.topicReplies).toEqual(detail.replies);
    expect(hook.result.current.session.state.replyOrder).toBe('oldest');
  });

  it('requires a confirmed tail before reusing a page for a NodeSeek floor jump', async () => {
    const detail = nodeSeekMenuDetail();
    const page = nodeSeekMenuTail();
    const getReplies = jest
      .fn<TestGetReplies>()
      .mockResolvedValueOnce({ ...page, replyWatermark: undefined })
      .mockResolvedValueOnce(page);
    const hook = await renderTopicController({ readGateway: replyPageGateway(detail, getReplies) });
    await waitForReplies(hook, detail.replies);
    const query = hook.result.current.controller.replyFloorMenuQuery!;
    await actAndWait(() => expect(appQueryClient.query(query)).rejects.toThrow('原站未确认末楼'));
    expect(hook.result.current.controller.topicReplies).toEqual(detail.replies);
    await actAndWait(() => hook.result.current.controller.requestLocation({ kind: 'reply', target: { floor: 32 } }));
    await waitForReplies(hook, page.items);
    expect(getReplies.mock.calls.map(([request]) => request.position.kind)).toEqual(['cursor', 'target']);
  });

  it('anchors a distant reply once and loads only its adjacent windows', async () => {
    const target: Reply = createTestReply(155, 'target', '<p>target</p>', {
      commentId: 155,
      createdAt: '2026-08-05T00:00:00.000Z'
    });
    const previous: Reply = createTestReply(145, 'previous', '<p>previous</p>', {
      commentId: 145,
      createdAt: '2026-08-04T23:00:00.000Z'
    });
    const next: Reply = createTestReply(165, 'next', '<p>next</p>', {
      commentId: 165,
      createdAt: '2026-08-05T01:00:00.000Z'
    });
    const detail = pagedFirstDetail(500, 10);
    const getReplies = jest.fn<TestGetReplies>(async (request) => {
      const page = replyRequestPage(request);
      if (replyRequestTarget(request)?.floor === 155 || page === 16) {
        return tenReplyPage([target], { current: 16, previous: 15, next: 17 });
      }
      if (page === 15) {
        return tenReplyPage([previous], { current: 15, previous: 16, next: 16 });
      }
      if (page === 17) {
        return tenReplyPage([next], { current: 17, previous: 16, next: 16 });
      }
      throw new Error(`unexpected page ${page}`);
    });
    const hook = await renderTopicController({
      readGateway: replyPageGateway(detail, getReplies),
      location: { kind: 'reply', target: { floor: 155 } }
    });

    await waitForTopicDetail(hook, detail);
    await actAndWait(() => hook.result.current.controller.requestLocation({ kind: 'reply', target: { floor: 155 } }));
    await waitForReplies(hook, [target]);

    expect(hook.result.current.controller.replyPreviousCursor).toEqual({ kind: 'cursor', page: 15, offset: 140 });
    await actAndWait(() => hook.result.current.controller.loadPreviousReplies({ silent: true }));
    await waitForReplies(hook, [previous, target]);

    await actAndWait(() => hook.result.current.controller.loadMoreReplies({ silent: true }));

    expect(
      getReplies.mock.calls.map(([request]) => replyRequestTarget(request)?.floor ?? replyRequestPage(request))
    ).toEqual([155, 15, 17]);
    expect(getReplies.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        limit: 30,
        order: 'oldest',
        position: { kind: 'target', target: { floor: 155 } }
      })
    );
    await waitForReplies(hook, [previous, target, next]);
    expect(hook.result.current.controller.replyPreviousCursor).toBeUndefined();
    expect(hook.result.current.controller.replyNextCursor).toBeUndefined();

    await act(async () => {
      await hook.result.current.controller.loadPreviousReplies({ silent: true });
      await hook.result.current.controller.loadMoreReplies({ silent: true });
    });
    expect(
      getReplies.mock.calls.map(([request]) => replyRequestTarget(request)?.floor ?? replyRequestPage(request))
    ).toEqual([155, 15, 17]);

    await actAndWait(() =>
      expect(
        hook.result.current.controller.refreshTopicReplies({
          kind: 'edited',
          silent: true,
          target: { kind: 'comment-id', commentId: 155 },
          contentMarkdown: 'edited'
        })
      ).resolves.toBe('completed')
    );

    expect(getReplies.mock.calls[3]?.[0]).toEqual(
      expect.objectContaining({
        order: 'oldest',
        position: { kind: 'cursor', page: 16, offset: 150 },
        source: 'nodeseek'
      })
    );

    await act(async () => {
      await expect(hook.result.current.controller.refreshWholeTopic()).resolves.toBe('completed');
      await Promise.resolve();
    });
    expect(getReplies.mock.calls.filter(([request]) => replyRequestTarget(request)?.floor === 155)).toHaveLength(1);
    await waitForReplies(hook, [firstReply]);
  });

  it.each(['none', 'drag', 'query', 'filter', 'round trip'])(
    'keeps a late target window subordinate to %s',
    async (action) => {
      const target = { ...firstReply, floor: 50, commentId: 150, author: 'late-target' };
      const detail: TopicDetail = pagedFirstDetail(50, 10);
      const targetPage: RepliesResponse = tenReplyPage([target], { current: 5, previous: 4, next: null });
      const pending = Promise.withResolvers<RepliesResponse>();
      const getReplies = jest.fn<TestGetReplies>(async (request) => {
        if (replyRequestTarget(request)?.floor === 50) return pending.promise;
        return { items: [firstReply], currentPage: 1, hasMore: true, nextPage: 2, nextOffset: 10 };
      });
      const hook = await renderTopicController({
        readGateway: replyPageGateway(detail, getReplies)
      });
      let request: Promise<ReplyLocationRequestOutcome> | undefined;
      try {
        await waitForReplies(hook, [firstReply]);
        const originalReplies = hook.result.current.controller.topicReplies;
        ({ pending: request } = await actStart(() =>
          hook.result.current.controller.requestLocation({ kind: 'reply', target: { floor: 50 } })
        ));
        await waitFor(() =>
          expect(getReplies.mock.calls.some(([value]) => replyRequestTarget(value)?.floor === 50)).toBe(true)
        );
        await waitForState(() => expect(hook.result.current.controller.loadingMoreReplies).toBe(true));
        const cancelled = action !== 'none';
        await act(() => {
          const { session, controller } = hook.result.current;
          if (action === 'drag') controller.cancelReplyLocation();
          if (action === 'filter') session.commands.view.changeReplyFilter('images');
          if (action === 'query' || action === 'round trip') session.commands.view.changeCommentQuery('new');
          if (action === 'round trip') session.commands.view.changeCommentQuery('');
        });
        expect(hook.result.current.controller.loadingMoreReplies).toBe(!cancelled);
        await actResolveAndWait(pending, () => request, targetPage);
        if (cancelled) expect(hook.result.current.controller.topicReplies).toBe(originalReplies);
        else await waitForReplies(hook, [target]);
        await expect(request).resolves.toBe(cancelled ? 'stale' : 'window-ready');
      } finally {
        await actResolveAndWait(pending, () => request, targetPage);
        await hook.unmount();
      }
    }
  );

  it('[TOPIC-03] a new filter retires a jump waiting for verification, even if changed back', async () => {
    const topic = siteTopic('linuxdo');
    const verify = jest.fn<RequestReadVerification>().mockResolvedValue(true);
    const getReplies = jest.fn<TestGetReplies>().mockRejectedValueOnce(new LinuxDoCloudflareError());
    const hook = await renderTopicController({
      topic,
      requestReadVerification: verify,
      readGateway: replyPageGateway({ ...firstDetail, ...topic }, getReplies)
    });
    await waitForReplies(hook, [firstReply]);
    await actAndWait(() => hook.result.current.controller.requestLocation({ kind: 'reply', target: { floor: 90 } }));
    await waitForState(() => expect(verify).toHaveBeenCalledTimes(1));
    const [, , recovery] = verify.mock.calls[0];
    await act(async () => {
      const { view } = hook.result.current.session.commands;
      view.changeReplyFilter('author');
      view.changeReplyFilter('all');
      await expect(recovery.resume()).resolves.toBe('stale');
    });
    expect(getReplies).toHaveBeenCalledTimes(1);
    expect(hook.result.current.controller.readingEntry.location).toBeUndefined();
  });

  it('rejects a queued floor tap from a previous visit to the same topic (TOPIC-03)', async () => {
    const { topic, detail, page } = paginatedV2exTopic();
    let focused = true;
    const getReplies = jest.fn<TestGetReplies>(async () => page);
    const hook = await renderTopicController({
      topic,
      getActive: () => focused,
      readGateway: replyPageGateway(detail, getReplies)
    });
    try {
      await waitForReplies(hook, detail.replies);
      const retired = hook.result.current.controller.requestLocation;
      focused = false;
      await hook.rerender(undefined);
      focused = true;
      await hook.rerender(undefined);
      await actAndWait(() => expect(retired({ kind: 'reply', target: { floor: 101 } })).resolves.toBe('stale'));
      expect(getReplies).not.toHaveBeenCalled();
      await actAndWait(() =>
        expect(hook.result.current.controller.requestLocation({ kind: 'reply', target: { floor: 101 } })).resolves.toBe(
          'window-ready'
        )
      );
      expect(getReplies).toHaveBeenCalledTimes(1);
    } finally {
      await hook.unmount();
    }
  });

  it('stops showing loading when a pending jump is replaced by an already visible floor (TOPIC-03)', async () => {
    const page = Promise.withResolvers<RepliesResponse>();
    const getReplies = jest.fn<TestGetReplies>(() => page.promise);
    const hook = await renderTopicController({ readGateway: replyPageGateway(pagedFirstDetail(50, 10), getReplies) });
    const result = lastReplyPage([replyAt(50)], 5);
    try {
      await waitForReplies(hook, [firstReply]);
      const { pending } = await actStart(() =>
        hook.result.current.controller.requestLocation({ kind: 'reply', target: { floor: 50 } })
      );
      await waitForState(() => expect(hook.result.current.controller.loadingMoreReplies).toBe(true));
      await actAndWait(() =>
        expect(
          hook.result.current.controller.requestLocation({ kind: 'reply', target: { floor: firstReply.floor } })
        ).resolves.toBe('window-ready')
      );
      expect(hook.result.current.controller.loadingMoreReplies).toBe(false);
      await actResolveAndWait(page, () => pending, result);
      expect(await pending).toBe('stale');
      expect(hook.result.current.controller.topicReplies).toEqual([firstReply]);
    } finally {
      page.resolve(result);
      await hook.unmount();
    }
  });

  it('preserves a newer ordinary refresh when the reader cancels an older location', async () => {
    const target = { ...firstReply, floor: 50, commentId: 150, author: 'old-target' };
    const refreshed = { ...firstReply, author: 'current-refresh' };
    const detail: TopicDetail = pagedFirstDetail(50, 10);
    const refreshedDetail = refreshedWindow(firstDetail, refreshed);
    const pendingTarget = Promise.withResolvers<RepliesResponse>();
    const { pendingDetail, getTopic } = pendingRefresh(detail);
    const getReplies = jest.fn<TestGetReplies>(async (request) => {
      if (replyRequestTarget(request)?.floor === 50) return pendingTarget.promise;
      return lastReplyPage([refreshed], 1);
    });
    const targetPage: RepliesResponse = lastReplyPage([target], 5);
    const hook = await renderTopicController({ readGateway: { getTopic, getReplies } });
    let locationRequest: Promise<ReplyLocationRequestOutcome> | undefined;
    let refreshRequest: Promise<ReadResumeOutcome> | undefined;
    const finishBoth = () =>
      act(async () => {
        pendingTarget.resolve(targetPage);
        pendingDetail.resolve(refreshedDetail);
        await Promise.all([locationRequest, refreshRequest]);
      });
    try {
      await waitForReplies(hook, [firstReply]);
      ({ pending: locationRequest } = await actStart(() =>
        hook.result.current.controller.requestLocation({ kind: 'reply', target: { floor: 50 } })
      ));
      await waitForState(() => expect(getReplies).toHaveBeenCalledTimes(1));
      ({ pending: refreshRequest } = await actStart(() => hook.result.current.controller.refreshWholeTopic()));
      await waitForState(() => expect(getTopic).toHaveBeenCalledTimes(2));
      hook.result.current.controller.cancelReplyLocation();
      await waitFor(() => expect(hook.result.current.controller.loadingMoreReplies).toBe(false));
      await finishBoth();
      await expect(locationRequest).resolves.toBe('stale');
      await expect(refreshRequest).resolves.toBe('completed');
      expect(hook.result.current.controller.topicReplies).toEqual([refreshed]);
    } finally {
      await finishBoth();
      await hook.unmount();
    }
  });

  it('keeps a later target authoritative over an earlier whole-topic refresh', async () => {
    const target = { ...firstReply, floor: 50, commentId: 150, author: 'target' };
    const refreshed = { ...firstReply, floor: 1, commentId: 11, author: 'refreshed' };
    const detail: TopicDetail = pagedFirstDetail(50, 10);
    const refreshedDetail = refreshedWindow(detail, refreshed);
    const { pendingDetail, getTopic } = pendingRefresh(detail);
    const getReplies = jest.fn<TestGetReplies>(async () =>
      tenReplyPage([target], { current: 5, previous: 4, next: null })
    );
    const hook = await renderTopicController({ readGateway: { getReplies, getTopic } });

    await waitForReplies(hook, [firstReply]);
    const { pending: refreshRequest } = await actStart(() => hook.result.current.controller.refreshWholeTopic());
    await waitForState(() => expect(getTopic).toHaveBeenCalledTimes(2));
    await actAndWait(() =>
      expect(hook.result.current.controller.requestLocation({ kind: 'reply', target: { floor: 50 } })).resolves.toBe(
        'window-ready'
      )
    );
    await waitForReplies(hook, [target]);
    const pendingEntry = hook.result.current.controller.readingEntry;
    expect(pendingEntry.command).toMatchObject({ kind: 'manual' });
    await actAndWait(() => pendingEntry.onViewportConfirmed());
    expect(hook.result.current.controller.readingEntry.command).toBeUndefined();

    await actResolveAndWait(pendingDetail, () => refreshRequest, refreshedDetail);

    expect(await refreshRequest).toBe('stale');
    expect(hook.result.current.controller.topicReplies).toEqual([target]);
  });

  it('does not apply or locate an old-order write tail after the order changes', async () => {
    const topic = siteTopic('linuxdo');
    const oldest = { ...firstReply, floor: 2, commentId: 12, author: 'oldest-preserved' };
    const newest = { ...firstReply, floor: 20, commentId: 120, author: 'newest-preserved' };
    const submitted = { ...firstReply, floor: 21, commentId: 121, author: 'submitted' };
    const detail: TopicDetail = {
      ...firstDetail,
      ...topic,
      replyCount: 20,
      replyHasMore: true,
      replyNextPage: 2,
      replyNextOffset: 10
    };
    const pendingTail = Promise.withResolvers<RepliesResponse>();
    const getTopic = jest
      .fn<TestGetTopic>()
      .mockResolvedValueOnce(detail)
      .mockResolvedValueOnce({ ...detail, replyCount: 21 });
    const getReplies = jest.fn<TestGetReplies>(async (request) =>
      request.order === 'oldest'
        ? {
            items: [oldest],
            currentPage: 1,
            currentOffset: 0,
            hasMore: false,
            nextPage: null,
            totalCount: 21
          }
        : request.position.kind === 'target'
          ? pendingTail.promise
          : tenReplyPage([newest], { current: 2, next: 1, totalCount: 20 })
    );
    const hook = await renderTopicController({ readGateway: { getReplies, getTopic }, topic });
    await waitForTopicDetail(hook, detail);
    const oldestKey = forumQueryKeys.replies(hook.result.current.controller.topicQueryKey, 'oldest', 'authenticated:0');
    appQueryClient.setQueryData(oldestKey, {
      pages: [
        {
          items: [oldest],
          currentPage: 1,
          currentOffset: 0,
          hasMore: false,
          nextPage: null,
          position: { kind: 'start' }
        }
      ]
    });
    await act(async () => hook.result.current.session.commands.view.changeReplyOrder('newest'));
    await waitForReplies(hook, [newest]);
    const { pending: refresh } = await actStart(() =>
      hook.result.current.controller.refreshTopicReplies({
        kind: 'created',
        createdTarget: { commentId: 121, floor: 21 },
        silent: true
      })
    );
    await waitForState(() => expect(getReplies).toHaveBeenCalledTimes(2));
    await act(async () => hook.result.current.session.commands.view.changeReplyOrder('oldest'));
    await waitForReplies(hook, [oldest]);
    await waitForState(() => expect(getReplies).toHaveBeenCalledTimes(3));
    await actResolveAndWait(pendingTail, () => refresh, {
      items: [submitted],
      currentPage: 3,
      currentOffset: 20,
      previousPage: null,
      previousOffset: null,
      hasMore: true,
      nextPage: 2,
      nextOffset: 10,
      totalCount: 21
    });

    expect(await refresh).toBe('stale');
    expect(hook.result.current.controller.topicReplies).toEqual([oldest]);
    expect(hook.result.current.controller.readingEntry.location).toBeUndefined();
  });

  it('keeps a new reply receipt separate from a pending retry of the previous reply (WRITE-01)', async () => {
    const older = Promise.withResolvers<RepliesResponse>();
    const previous = lastReplyPage([replyAt(31, 131)], 4);
    const newest = lastReplyPage([replyAt(32, 132)], 4);
    const getReplies = jest
      .fn<TestGetReplies>(async (request) => (replyRequestTarget(request)?.floor === 31 ? older.promise : newest))
      .mockRejectedValueOnce(new Error('offline'));
    const hook = await renderTopicController({
      readGateway: replyPageGateway(pagedFirstDetail(30, 10), getReplies)
    });
    const readBack = (floor: number) =>
      hook.result.current.controller.refreshTopicReplies({
        kind: 'created',
        createdTarget: { floor, pageHint: 4 },
        silent: true
      });
    try {
      await waitForReplies(hook, [firstReply]);
      await actAndWait(() => expect(readBack(31)).resolves.toBe('failed'));
      const retry = await actStart(() => hook.result.current.controller.retryReplies());
      await waitForState(() => expect(getReplies).toHaveBeenCalledTimes(2));
      const fresh = await actStart(() => readBack(32));
      const outcomes = Promise.all([retry.pending, fresh.pending]);
      await actResolveAndWait(older, () => outcomes, previous);
      expect(await outcomes).toEqual(['stale', 'completed']);
      expect(hook.result.current.controller.readingEntry.location).toMatchObject({ target: { floor: 32 } });
      await waitForReplies(hook, newest.items);
    } finally {
      older.resolve(previous);
      await hook.unmount();
    }
  });

  it('passes a comment-only notification target through the shared reply gateway', async () => {
    const target = replyAt(25, 31);
    const detail = { ...firstDetail, replies: [firstReply], replyCount: 30 };
    const getReplies = jest.fn<TestGetReplies>(async () =>
      tenReplyPage([target], { current: 3, previous: 2, next: null })
    );
    const hook = await renderTopicController({
      readGateway: replyPageGateway(detail, getReplies),
      location: { kind: 'reply', target: { commentId: 31 } }
    });

    await waitForReplies(hook, [target]);
    await waitFor(() => expect(hook.result.current.controller.loadingMoreReplies).toBe(false));
    expect(getReplies).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'nodeseek',
        id: '1',
        order: 'oldest',
        position: { kind: 'target', target: { commentId: 31 } },
        replyCount: 30
      }),
      expect.any(Object)
    );
  });

  it.each(['continue', 'cancel', 'replace'] as const)(
    'waits for the current NodeSeek location to receive its own continuation (%s)',
    async (action) => {
      const cursor = { topicId: firstTopic.id, commentId: 31, nextPage: 9, lastPage: 14, seedPage: 1 };
      const detail = { ...firstDetail, replyCount: 30, replies: [firstReply] };
      const getReplies = jest.fn<TestGetReplies>(async ({ position }) => {
        const commentId = position.kind === 'target' ? (position.target.commentId ?? 31) : 31;
        if (position.kind === 'target' && !position.target.nodeSeekScan)
          throw new NodeSeekReplySearchIncomplete({ ...cursor, commentId });
        return tenReplyPage([{ ...firstReply, commentId, floor: 101 }], { current: 11, next: null });
      });
      const hook = await renderTopicController({
        readGateway: replyPageGateway(detail, getReplies)
      });
      await waitForTopicDetail(hook, detail);
      const { pending } = await actStart(() =>
        hook.result.current.controller.requestLocation({ kind: 'reply', target: { commentId: 31 } })
      );
      await waitForState(() => expect(hook.result.current.controller.continueReplySearch).toBeInstanceOf(Function));
      const targets = () =>
        getReplies.mock.calls.filter(([args]) => args.position.kind === 'target').map(([args]) => args.position);
      expect(targets()).toHaveLength(1);
      const proceed = hook.result.current.controller.continueReplySearch!;
      if (action === 'replace') {
        const { pending: replacement } = await actStart(() =>
          hook.result.current.controller.requestLocation({ kind: 'reply', target: { commentId: 32 } })
        );
        await waitFor(() => {
          expect(hook.result.current.controller.continueReplySearch).toBeInstanceOf(Function);
          expect(hook.result.current.controller.continueReplySearch).not.toBe(proceed);
        });
        await act(async () => {
          proceed();
          await pending;
        });
        expect(await pending).toBe('stale');
        expect(targets()).toHaveLength(2);
        await act(async () => {
          hook.result.current.controller.continueReplySearch!();
          await replacement;
        });
        expect(await replacement).toBe('window-ready');
        expect(targets()[2]).toMatchObject({ target: { commentId: 32, nodeSeekScan: { ...cursor, commentId: 32 } } });
        return;
      }
      const cancel = action === 'cancel';
      await act(async () => {
        if (cancel) hook.result.current.controller.cancelReplyLocation();
        proceed();
        await pending;
      });
      expect(targets()).toHaveLength(cancel ? 1 : 2);
      if (!cancel) expect(targets()[1]).toMatchObject({ target: { commentId: 31, nodeSeekScan: cursor } });
      expect(await pending).toBe(cancel ? 'stale' : 'window-ready');
    }
  );

  it('rejects an explicit target window without a matching identity and retains the readable replies', async () => {
    const topic: Topic = siteTopic('yaohuo');
    const detail: TopicDetail = {
      ...firstDetail,
      ...topic,
      replies: [firstReply],
      replyCompleteness: 'partial'
    };
    const sourceOwnedTarget: Reply = {
      author: 'source-owned-target',
      contentHtml: '<p>adapter confirmed this row</p>',
      createdAt: '2026-08-10T00:00:00.000Z'
    };
    const getReplies = jest.fn<TestGetReplies>(async () => ({
      items: [sourceOwnedTarget],
      completeness: 'partial',
      currentPage: 16,
      currentOffset: 150,
      previousPage: 15,
      previousOffset: 140,
      hasMore: true,
      nextPage: 17,
      nextOffset: 160
    }));
    const hook = await renderTopicController({
      readGateway: replyPageGateway(detail, getReplies),
      topic
    });

    await waitForTopicDetail(hook, detail);
    await actAndWait(() =>
      expect(hook.result.current.controller.requestLocation({ kind: 'reply', target: { floor: 90 } })).resolves.toBe(
        'failed'
      )
    );

    expect(getReplies).toHaveBeenCalledWith(
      expect.objectContaining({ position: { kind: 'target', target: { floor: 90 } } }),
      expect.any(Object)
    );
    expect(hook.result.current.controller.topicReplies).toEqual([firstReply]);
  });

  it.each(['wrong-author', 'duplicate-floor', 'missing'] as const)(
    'does not commit a V2EX %s window for an explicit reference',
    async (failure) => {
      const topic: Topic = siteTopic('v2ex');
      const detail: TopicDetail = { ...firstDetail, ...topic, replyHasMore: true, replyNextPage: 2 };
      const target = { ...firstReply, floor: 101, author: 'alice', commentId: 1101 };
      const wrong = { ...target, author: 'bob', commentId: 1102 };
      const getReplies = jest.fn<TestGetReplies>(async () => ({
        items: failure === 'missing' ? [] : failure === 'duplicate-floor' ? [target, wrong] : [wrong],
        currentPage: 2,
        previousPage: 1,
        hasMore: false,
        nextPage: null,
        nextOffset: null
      }));
      const hook = await renderTopicController({ topic, readGateway: { getTopic: async () => detail, getReplies } });
      await waitForReplies(hook, [firstReply]);
      await actAndWait(() =>
        expect(
          hook.result.current.controller.requestLocation({
            kind: 'reply',
            target: { floor: 101, expectedAuthorUsername: 'alice' }
          })
        ).resolves.toBe('failed')
      );
      expect(hook.result.current.controller.topicReplies).toEqual([firstReply]);
      expect(getReplies).toHaveBeenCalledTimes(1);
    }
  );

  it('reuses a loaded V2EX target and queries an unloaded target window', async () => {
    const reply = replyAt(12, 120);
    const topic = siteTopic('v2ex');
    const detail = {
      ...firstDetail,
      ...topic,
      replies: [reply],
      replyCompleteness: 'complete' as const,
      replyCount: 1,
      replyHasMore: false
    };
    const getReplies = jest.fn<TestGetReplies>(async () => {
      throw new Error('V2EX 目标楼层未找到');
    });
    const hook = await renderTopicController({
      readGateway: replyPageGateway(detail, getReplies),
      location: { kind: 'reply', target: { floor: 12 } },
      topic
    });

    await waitForReplies(hook, [reply]);
    await expect(
      hook.result.current.controller.requestLocation({ kind: 'reply', target: { floor: 12 } })
    ).resolves.toBe('window-ready');
    await expect(
      hook.result.current.controller.requestLocation({
        kind: 'reply',
        target: { floor: 12, expectedAuthorUsername: 'BOB' }
      })
    ).resolves.toBe('window-ready');
    expect(getReplies).not.toHaveBeenCalled();
    await expect(
      hook.result.current.controller.requestLocation({ kind: 'reply', target: { floor: 99 } })
    ).resolves.toBe('failed');
    expect(getReplies).toHaveBeenCalledTimes(1);
    expect(getReplies).toHaveBeenCalledWith(
      expect.objectContaining({ position: { kind: 'target', target: { floor: 99 } } }),
      expect.anything()
    );
  });

  it('consumes a failed route target even if ordinary pagination finds it later', async () => {
    const { topic, detail, target, page } = paginatedV2exTopic();
    const getReplies = jest.fn<TestGetReplies>(async ({ position }) => {
      if (position?.kind === 'target') throw new Error('目标楼层读取失败');
      return page;
    });
    const hook = await renderTopicController({
      topic,
      location: { kind: 'reply', target: { floor: 101 } },
      readGateway: { getTopic: async () => detail, getReplies }
    });
    await waitForState(() => expect(getReplies).toHaveBeenCalled());
    await act(async () => {});
    expect(hook.result.current.controller.readingEntry.location).toBeUndefined();
    await actAndWait(() => hook.result.current.controller.loadMoreReplies());
    await waitForState(() => expect(hook.result.current.controller.topicReplies).toContainEqual(target));
    expect(hook.result.current.controller.readingEntry.location).toBeUndefined();
  });

  it('consumes a dragged-away route target until the reader explicitly jumps there again', async () => {
    const { topic, detail, target, page } = paginatedV2exTopic();
    const pendingTarget = Promise.withResolvers<RepliesResponse>();
    const location: TopicLocationTarget = { kind: 'reply', target: { floor: target.floor } };
    let focused = true;
    const getReplies = jest.fn<TestGetReplies>(async ({ position }) =>
      position.kind === 'target' ? pendingTarget.promise : page
    );
    const hook = await renderTopicController({
      topic,
      location,
      getActive: () => focused,
      readGateway: { getTopic: async () => detail, getReplies }
    });
    await waitForState(() => expect(getReplies).toHaveBeenCalledTimes(1));
    await act(async () => hook.result.current.controller.cancelReplyLocation());
    await actResolveAndWait(pendingTarget, () => hook.result.current.controller.loadMoreReplies(), page);
    await waitForState(() => expect(hook.result.current.controller.topicReplies).toContainEqual(target));
    expect(getReplies.mock.calls.map(([request]) => request.position.kind)).toEqual(['target', 'cursor']);
    expect(hook.result.current.controller.readingEntry.location).toBeUndefined();

    const { topicQueryKey } = hook.result.current.controller;
    const repliesKey = forumQueryKeys.replies(topicQueryKey, 'oldest', 'public:omit');
    expect(appQueryClient.getQueryData(repliesKey)).toBeDefined();
    focused = false;
    await hook.rerender(undefined);
    appQueryClient.removeQueries({ queryKey: repliesKey, exact: true });
    focused = true;
    await hook.rerender(undefined);
    await act(async () => {});
    expect(getReplies.mock.calls.filter(([request]) => request.position.kind === 'target')).toHaveLength(1);

    await actAndWait(() => hook.result.current.controller.requestLocation(location));
    expect(hook.result.current.controller.readingEntry.location).toEqual(location);
  });

  it('reads a V2EX route target once without a duplicate start read', async () => {
    const prefixReply = replyAt(1);
    const target = replyAt(2);
    const { topic, detail } = v2exOpeningPage([prefixReply], 2);
    const pendingReplies = Promise.withResolvers<RepliesResponse>();
    const getReplies = jest.fn<TestGetReplies>(() => pendingReplies.promise);
    const hook = await renderTopicController({
      readGateway: replyPageGateway(detail, getReplies),
      location: { kind: 'reply', target: { floor: 2 } },
      topic
    });

    await waitForReplies(hook, [prefixReply]);
    await waitForState(() => expect(getReplies).toHaveBeenCalledTimes(1));
    expect(getReplies).toHaveBeenCalledWith(
      expect.objectContaining({ position: { kind: 'target', target: { floor: 2 } } }),
      expect.anything()
    );
    await actResolveAndWait(pendingReplies, () => pendingReplies.promise, v2exLastPage([target], 2));
    await waitForReplies(hook, [target]);
    expect(getReplies).toHaveBeenCalledTimes(1);
  });

  it('preserves the current window when a source cannot confirm the target floor', async () => {
    const getReplies = jest.fn<TestGetReplies>(async () => {
      throw new Error('来源未确认目标楼层');
    });
    const hook = await renderTopicController({
      readGateway: replyPageGateway(firstDetail, getReplies)
    });

    await waitForReplies(hook, [firstReply]);
    await actAndWait(() =>
      expect(hook.result.current.controller.requestLocation({ kind: 'reply', target: { floor: 99 } })).resolves.toBe(
        'failed'
      )
    );
    expect(hook.result.current.controller.topicReplies).toEqual([firstReply]);
  });

  it('retries an unloaded route target when a new request command arrives', async () => {
    const getReplies = jest.fn<TestGetReplies>(async () => {
      throw new Error('来源未确认目标楼层');
    });
    const hook = await renderTopicController({
      readGateway: replyPageGateway(firstDetail, getReplies),
      location: { kind: 'reply', target: { floor: 99 } }
    });

    await waitForState(() => expect(getReplies).toHaveBeenCalledTimes(1));
    await actAndWait(() => hook.result.current.controller.requestLocation({ kind: 'reply', target: { floor: 99 } }));
    await waitForState(() => expect(getReplies).toHaveBeenCalledTimes(2));
    expect(getReplies.mock.calls.map(([request]) => request.position)).toEqual([
      { kind: 'target', target: { floor: 99 } },
      { kind: 'target', target: { floor: 99 } }
    ]);
  });

  it('requires a matching comment id when the target supplies one', async () => {
    const decoy = replyAt(99, 998);
    const detail = { ...firstDetail, replies: [decoy] };
    const getReplies = jest.fn<TestGetReplies>(async () => {
      throw new Error('来源未确认目标评论');
    });
    const hook = await renderTopicController({
      readGateway: replyPageGateway(detail, getReplies),
      location: { kind: 'reply', target: { floor: 99, commentId: 999 } }
    });

    await waitForState(() => expect(getReplies).toHaveBeenCalledTimes(1));
    expect(getReplies.mock.calls[0]![0].position).toMatchObject({
      kind: 'target',
      target: { floor: 99, commentId: 999 }
    });
    await waitForState(() => expect(hook.result.current.controller.readingEntry.location).toBeUndefined());
    expect(hook.result.current.controller.topicReplies).toEqual([decoy]);
  });

  it.each(['before', 'after'])(
    'preserves a NodeSeek scan when verification comes %s continuation (TOPIC-03)',
    async (when) => {
      const cursor = { topicId: firstTopic.id, commentId: 31, nextPage: 9, lastPage: 14, seedPage: 1 };
      const scan = new NodeSeekReplySearchIncomplete(cursor);
      const challenge = Object.assign(new Error('验证'), { source: 'nodeseek', reason: 'cloudflare' });
      const target = replyAt(101, 31);
      const getReplies = jest
        .fn<TestGetReplies>()
        .mockRejectedValueOnce(when === 'before' ? challenge : scan)
        .mockRejectedValueOnce(when === 'before' ? scan : challenge)
        .mockResolvedValueOnce(tenReplyPage([target], { current: 11, next: null }));
      const verify = jest.fn<RequestReadVerification>().mockResolvedValue(true);
      const hook = await renderTopicController({
        requestReadVerification: verify,
        readGateway: replyPageGateway(pagedFirstDetail(140, 10), getReplies),
        location: { kind: 'reply', target: { commentId: 31 } }
      });
      async function proceed() {
        await waitForState(() => expect(hook.result.current.controller.continueReplySearch).toBeInstanceOf(Function));
        await act(() => hook.result.current.controller.continueReplySearch!());
      }
      if (when === 'after') await proceed();
      await waitForState(() => expect(verify).toHaveBeenCalledTimes(1));
      const [site, , recovery] = verify.mock.calls[0];
      expect(site).toBe('nodeseek');
      const { pending } = await actStart(() => recovery.resume());
      if (when === 'before') await proceed();
      await actAndWait(() => expect(pending).resolves.toBe('completed'));
      expect(getReplies).toHaveBeenCalledTimes(3);
      expect(replyRequestTarget(getReplies.mock.calls[2][0])?.nodeSeekScan).toEqual(cursor);
      await waitForReplies(hook, [target]);
    }
  );

  it.each(['result', 'cancel'])('ignores the late %s of a superseded verified jump (TOPIC-03)', async (event) => {
    const topic = siteTopic('linuxdo');
    const old = Promise.withResolvers<RepliesResponse>();
    const next = Promise.withResolvers<RepliesResponse>();
    const getReplies = jest
      .fn<TestGetReplies>()
      .mockRejectedValueOnce(new LinuxDoCloudflareError())
      .mockReturnValueOnce(old.promise)
      .mockReturnValueOnce(next.promise);
    const verify = jest.fn<RequestReadVerification>().mockResolvedValue(true);
    const hook = await renderTopicController({
      topic,
      requestReadVerification: verify,
      readGateway: replyPageGateway({ ...firstDetail, ...topic }, getReplies)
    });
    await waitForReplies(hook, [firstReply]);
    const jump = (floor: number) =>
      hook.result.current.controller.requestLocation({ kind: 'reply', target: { floor } });
    await actAndWait(() => jump(90));
    await waitForState(() => expect(verify).toHaveBeenCalledTimes(1));
    const [site, , recovery] = verify.mock.calls[0];
    expect(site).toBe('linuxdo');
    const resumed = await actStart(() => recovery.resume(new AbortController().signal));
    await waitForState(() => expect(getReplies).toHaveBeenCalledTimes(2));
    const current = await actStart(() => jump(91));
    await waitForState(() => expect(getReplies).toHaveBeenCalledTimes(3));
    if (event === 'cancel') await act(() => recovery.cancel?.());
    await actResolveAndWait(next, () => current.pending, lastReplyPage([replyAt(91)], 10));
    await waitForReplies(hook, [replyAt(91)]);
    await actResolveAndWait(old, () => resumed.pending, lastReplyPage([replyAt(90)], 9));
    expect(await resumed.pending).toBe('stale');
    expect(hook.result.current.controller.topicReplies).toEqual([replyAt(91)]);
  });

  it('retries the exact NodeSeek target after verification', async () => {
    const target = replyAt(90, 900);
    const verificationError = Object.assign(new Error('NodeSeek 需要验证'), {
      source: 'nodeseek' as const,
      reason: 'cloudflare'
    });
    const getReplies = jest
      .fn<TestGetReplies>()
      .mockRejectedValueOnce(verificationError)
      .mockResolvedValueOnce({
        items: [target],
        currentPage: 9,
        currentOffset: 80,
        hasMore: false,
        nextPage: null
      });
    const requestReadVerification = jest.fn<RequestReadVerification>().mockResolvedValue(true);
    const hook = await renderTopicController({
      requestReadVerification,
      readGateway: replyPageGateway(firstDetail, getReplies),
      location: { kind: 'reply', target: { floor: 90, commentId: 900 } }
    });

    await waitFor(() => expect(requestReadVerification).toHaveBeenCalledTimes(1));
    const [site, , recovery] = requestReadVerification.mock.calls[0];
    expect(site).toBe('nodeseek');
    await actAndWait(() => expect(recovery?.resume()).resolves.toBe('completed'));

    const expected = { kind: 'target', target: { floor: 90, commentId: 900 } };
    expect(getReplies.mock.calls.map(([request]) => request.position)).toEqual([expected, expected]);
    await waitForReplies(hook, [target]);
  });

  it.each(['route', 'manual'])('retires the %s jump when verification is dismissed (TOPIC-03)', async (origin) => {
    const topic = siteTopic('linuxdo');
    const location = { kind: 'reply', target: { floor: 90 } } as const;
    const getReplies = jest
      .fn<TestGetReplies>()
      .mockRejectedValueOnce(new LinuxDoCloudflareError())
      .mockResolvedValueOnce(lastReplyPage([replyAt(90)], 9));
    const verify = jest.fn<RequestReadVerification>().mockResolvedValue(true);
    const hook = await renderTopicController({
      topic,
      location: origin === 'route' ? location : undefined,
      requestReadVerification: verify,
      readGateway: { getTopic: async () => ({ ...firstDetail, ...topic }), getReplies }
    });
    try {
      if (origin === 'manual') {
        await waitForReplies(hook, firstDetail.replies);
        await actAndWait(() => hook.result.current.controller.requestLocation(location));
      }
      await waitFor(() => expect(verify).toHaveBeenCalledTimes(1));
      const [site, , recovery] = verify.mock.calls[0];
      expect(site).toBe('linuxdo');
      expect(recovery.isCurrent?.()).toBe(true);
      await act(() => recovery.cancel?.());
      expect(hook.result.current.controller.readingEntry.location).toBeUndefined();
      await actAndWait(() => expect(recovery.resume()).resolves.toBe('stale'));
      expect(getReplies).toHaveBeenCalledTimes(1);
    } finally {
      await hook.unmount();
    }
  });

  it.each(['false', 'rejection', 'throw', 'cancellation'] as const)(
    'settles a route target when verification entry returns a %s',
    async (result) => {
      const topic = siteTopic('linuxdo');
      const detail = { ...firstDetail, ...topic };
      const requestReadVerification = jest.fn<RequestReadVerification>((_site, _message, recovery) => {
        if (result === 'cancellation') recovery.cancel?.();
        if (result === 'throw') throw new Error('Verification entry unavailable');
        if (result === 'rejection') return Promise.reject(new Error('Verification entry failed'));
        return Promise.resolve(false);
      });
      const getReplies = jest.fn<TestGetReplies>().mockRejectedValue(new LinuxDoCloudflareError());
      const hook = await renderTopicController({
        topic,
        location: { kind: 'reply', target: { floor: 90 } },
        requestReadVerification,
        readGateway: { getTopic: async () => detail, getReplies }
      });
      await waitFor(() => expect(requestReadVerification).toHaveBeenCalledTimes(1));
      const [site, , recovery] = requestReadVerification.mock.calls[0];
      expect(site).toBe('linuxdo');
      await waitFor(() => expect(hook.result.current.controller.readingEntry.location).toBeUndefined());
      expect(recovery.isCurrent()).toBe(false);
      await expect(recovery.resume()).resolves.toBe('stale');
      expect(getReplies).toHaveBeenCalledTimes(1);
    }
  );

  it.each(['account', 'blur', 'target', 'order'] as const)(
    'drops deferred target verification after a %s change',
    async (changed) => {
      const topic = { ...siteTopic('linuxdo'), isPrivateMessage: false };
      const detail = { ...firstDetail, ...topic };
      const pending = Promise.withResolvers<RepliesResponse>();
      const getReplies = jest
        .fn<TestGetReplies>(async ({ position }) =>
          lastReplyPage(
            position.kind === 'target' && position.target.floor ? [replyAt(position.target.floor)] : detail.replies,
            1
          )
        )
        .mockReturnValueOnce(pending.promise);
      const requestReadVerification = jest.fn<RequestReadVerification>().mockResolvedValue(true);
      let appActive = true;
      let focused = true;
      let epoch = 0;
      let floor = 90;
      const hook = await renderTopicController({
        topic,
        getAppActive: () => appActive,
        getActive: () => focused,
        getLocation: () => ({ kind: 'reply', target: { floor } }),
        getSessionEpochs: () => ({ ...initialForumSessionEpochs, linuxdo: epoch }),
        requestReadVerification,
        readGateway: { getTopic: async () => detail, getReplies }
      });
      await waitForState(() => expect(getReplies).toHaveBeenCalledTimes(1));
      appActive = false;
      await hook.rerender(undefined);
      await act(() => pending.reject(new LinuxDoCloudflareError()));
      expect(requestReadVerification).not.toHaveBeenCalled();

      if (changed === 'account') epoch++;
      if (changed === 'blur') focused = false;
      if (changed === 'target') floor = 91;
      if (changed === 'order') await act(() => hook.result.current.session.commands.view.changeReplyOrder('newest'));
      await hook.rerender(undefined);
      appActive = true;
      focused = true;
      await hook.rerender(undefined);
      if (changed === 'order') {
        await waitFor(() => expect(hook.result.current.controller.readingEntry.location).toBeUndefined());
        expect(getReplies.mock.calls.filter(([request]) => request.position.kind === 'target')).toHaveLength(1);
      } else {
        await waitForState(() => expect(hook.result.current.controller.topicReplies).toEqual([replyAt(floor)]));
        expect(getReplies.mock.calls.flatMap(([request]) => replyRequestTarget(request)?.floor ?? [])).toEqual([
          90,
          floor
        ]);
      }
      expect(requestReadVerification).not.toHaveBeenCalled();
    }
  );

  it('retries a route target after its source session epoch advances', async () => {
    const topic = {
      ...firstTopic,
      source: 'yaohuo' as const,
      url: 'https://www.yaohuo.me/bbs/book_view.aspx?id=1'
    };
    const detail = { ...firstDetail, ...topic };
    const target = replyAt(90, 900);
    const loginError = Object.assign(new Error('妖火登录已失效'), {
      source: 'yaohuo' as const,
      loginRequired: true
    });
    const getReplies = jest
      .fn<TestGetReplies>()
      .mockRejectedValueOnce(loginError)
      .mockResolvedValueOnce({
        items: [target],
        currentPage: 16,
        currentOffset: null,
        hasMore: false,
        nextPage: null
      });
    let sessionEpochs = initialForumSessionEpochs;
    const hook = await renderTopicController({
      getSessionEpochs: () => sessionEpochs,
      readGateway: replyPageGateway(detail, getReplies),
      location: { kind: 'reply', target: { floor: 90, commentId: 900 } },
      topic
    });

    await waitForState(() => expect(getReplies).toHaveBeenCalledTimes(1));
    sessionEpochs = { ...sessionEpochs, yaohuo: sessionEpochs.yaohuo + 1 };
    await act(async () => hook.rerender(undefined));

    await waitForReplies(hook, [target]);
    const expected = { kind: 'target', target: { floor: 90, commentId: 900 } };
    expect(getReplies.mock.calls.map(([request]) => request.position)).toEqual([expected, expected]);
  });
});
