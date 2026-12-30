import {
  firstTopic,
  firstReply,
  firstDetail,
  siteTopic,
  replyAt,
  tenReplyPage,
  type TestGetTopic,
  type TestGetReplies,
  pagedFirstDetail,
  lastReplyPage,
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
import { waitForState, actStart, actAndWait } from '../../helpers/actAndWait';
import type { RequestReadVerification } from '@/forum/readRecovery';
import { LinuxDoCloudflareError } from '@/platform/network/cloudflareChallenge';
import type { RepliesResponse, Reply, TopicLocationTarget, TopicDetail } from '@/domain/forum/models';
import { prepareReplyContent, requirePreparedForumContent } from '@/domain/forum/topicContentSplit';
import { getNodeSeekReplies } from '@/sources/nodeseek/reader';
import { getTopic as readTopic } from '@/sources/readGateway';
import { appQueryClient } from '@/platform/query/serverState';
import { createTestReply } from '../../helpers/topicFixtures';
import { expectCalledOnce } from '../checks';

type TopicHook = Awaited<ReturnType<typeof renderTopicController>>;
type Refresh = TopicHook['result']['current']['controller']['refreshTopicReplies'];

function expectChangeRefresh(hook: TopicHook, change: Parameters<Refresh>[0], outcome: 'completed' | 'failed') {
  return actAndWait(() => expect(hook.result.current.controller.refreshTopicReplies(change)).resolves.toBe(outcome));
}

function lastPageAtOffsetOne(reply: Reply, page: number) {
  return { ...lastReplyPage([reply], page), currentOffset: 1, nextOffset: null };
}
describe('topic reply refresh', () => {
  setupTopicReads();

  it.each(['', '<head><title>示例 - 妖火网</title></head>'])(
    '[TOPIC-04] keeps a readable Yaohuo opening and replies after a malformed whole refresh (%s)',
    async (head) => {
      const topic = siteTopic('yaohuo');
      const before = { ...firstDetail, ...topic, replyCount: 2, replies: [replyAt(1), replyAt(2)] };
      const getTopic = jest
        .fn<TestGetTopic>()
        .mockResolvedValueOnce(before)
        .mockImplementationOnce((input) =>
          readTopic({ ...input, fetcher: async () => new Response(`<html>${head}<body></body></html>`) })
        )
        .mockResolvedValue(before);
      const getReplies = jest.fn<TestGetReplies>(async () => lastReplyPage(before.replies, 1));
      const hook = await renderTopicController({ topic, readGateway: { getTopic, getReplies } });
      await waitForReplies(hook, before.replies);
      await actAndWait(() => expect(hook.result.current.controller.refreshWholeTopic()).resolves.toBe('failed'));
      await waitForTopicDetail(hook, before);
      expect(hook.result.current.controller.topicReplies).toEqual(before.replies);
      expect(hook.result.current.controller.topicError?.message).toContain('解析');
      expect(hook.result.current.controller.repliesError).toBeNull();
      expect(appQueryClient.getQueryData(hook.result.current.controller.topicQueryKey)).toMatchObject(before);
      expect(getReplies).not.toHaveBeenCalled();
      await actAndWait(() => expect(hook.result.current.controller.retryReplies()).resolves.toBe('completed'));
      await waitFor(() => expect(hook.result.current.controller.topicError).toBeNull());
      expect(getTopic).toHaveBeenCalledTimes(3);
    }
  );

  it('resets stale reply pages and cursors after a whole-topic refresh', async () => {
    const oldSecondReply: Reply = createTestReply(2, 'carol', '<p>old second</p>', {
      commentId: 11,
      createdAt: '2026-07-20T00:02:00.000Z'
    });
    const refreshedFirstReply: Reply = createTestReply(1, 'bob', '<p>refreshed first</p>', {
      commentId: 20,
      createdAt: '2026-07-20T01:01:00.000Z'
    });
    const refreshedSecondReply: Reply = createTestReply(2, 'dave', '<p>refreshed second</p>', {
      commentId: 21,
      createdAt: '2026-07-20T01:02:00.000Z'
    });
    const initialDetail = {
      ...firstDetail,
      replyHasMore: true,
      replyNextPage: 2,
      replyNextOffset: 1
    };
    const refreshedDetail = {
      ...firstDetail,
      replies: [refreshedFirstReply],
      replyHasMore: true,
      replyNextPage: 5,
      replyNextOffset: 1
    };
    const getTopic = jest
      .fn<TestGetTopic>()
      .mockResolvedValueOnce(initialDetail)
      .mockResolvedValueOnce(refreshedDetail);
    const getReplies = jest.fn<TestGetReplies>(async (request) =>
      replyRequestPage(request) === 2
        ? lastPageAtOffsetOne(oldSecondReply, 2)
        : lastPageAtOffsetOne(refreshedSecondReply, 5)
    );
    const hook = await renderTopicController({ readGateway: { getReplies, getTopic } });

    await waitForState(() =>
      expect(hook.result.current.controller.replyNextCursor).toEqual({ kind: 'cursor', page: 2, offset: 1 })
    );
    await actAndWait(() => hook.result.current.controller.loadMoreReplies());
    await waitForReplies(hook, [firstReply, oldSecondReply]);

    await actAndWait(() => expect(hook.result.current.controller.refreshWholeTopic()).resolves.toBe('completed'));
    await waitFor(() => {
      expect(hook.result.current.controller.topicReplies).toEqual([refreshedFirstReply]);
      expect(hook.result.current.controller.replyNextCursor).toEqual({ kind: 'cursor', page: 5, offset: 1 });
    });

    await actAndWait(() => hook.result.current.controller.loadMoreReplies());
    expect(getReplies.mock.calls.map(([request]) => replyRequestPage(request))).toEqual([2, 5]);
    await waitForReplies(hook, [refreshedFirstReply, refreshedSecondReply]);
  });

  it('retries the exact failed reply page after linux.do verification', async () => {
    const linuxTopic = siteTopic('linuxdo');
    const linuxDetail = {
      ...firstDetail,
      ...linuxTopic,
      replyHasMore: true,
      replyNextPage: 2,
      replyNextOffset: 1
    };
    const secondReply: Reply = createTestReply(2, 'carol', '<p>second</p>', {
      commentId: 11,
      createdAt: '2026-07-20T00:02:00.000Z'
    });
    const getReplies = jest
      .fn<TestGetReplies>()
      .mockRejectedValueOnce(new LinuxDoCloudflareError())
      .mockResolvedValueOnce(lastPageAtOffsetOne(secondReply, 1));
    const requestReadVerification = jest.fn<RequestReadVerification>().mockResolvedValue(true);
    const hook = await renderTopicController({
      requestReadVerification,
      topic: linuxTopic,
      readGateway: replyPageGateway(linuxDetail, getReplies)
    });

    const cursor = { kind: 'cursor', page: 1, offset: 1 };
    await waitForState(() => expect(hook.result.current.controller.replyNextCursor).toEqual(cursor));
    await actAndWait(() =>
      expect(hook.result.current.controller.loadMoreReplies()).resolves.toBe('verification-required')
    );
    await waitFor(() => expect(requestReadVerification).toHaveBeenCalledTimes(1));
    const [site, , recovery] = requestReadVerification.mock.calls[0];
    expect(site).toBe('linuxdo');

    await actAndWait(() => expect(recovery?.resume()).resolves.toBe('completed'));

    expect(getReplies.mock.calls.map(([request]) => request.position)).toEqual([cursor, cursor]);
    await waitFor(() => {
      expect(hook.result.current.controller.topicReplies).toEqual([firstReply, secondReply]);
      expect(hook.result.current.controller.replyNextCursor).toBeUndefined();
    });
  });

  it('finishes the pending refresh trace as stale without notifying after the route loses focus', async () => {
    let focused = true;
    const pending = Promise.withResolvers<RepliesResponse>();
    const getReplies = jest.fn<TestGetReplies>(() => pending.promise);
    const notify = jest.fn();
    const hook = await renderTopicController({
      getActive: () => focused,
      notify,
      readGateway: { getTopic: async () => firstDetail, getReplies }
    });
    await waitForReplies(hook, [firstReply]);
    const events = captureDiagnosticEvents();
    const { pending: refresh } = await actStart(() => hook.result.current.controller.refreshTopicReplies());
    await waitForState(() => expect(getReplies).toHaveBeenCalledTimes(1));
    const starts = events.filter(
      (event) => event.area === 'reply' && event.operation === 'refresh' && event.phase === 'intent'
    );
    expect(starts).toHaveLength(1);

    focused = false;
    await hook.rerender(undefined);
    expect(getReplies.mock.calls[0][0].signal?.aborted).toBe(true);
    pending.reject(new Error('late page failure'));
    await actAndWait(() => expect(refresh).resolves.toBe('stale'));
    expect(events.filter((event) => event.traceId === starts[0].traceId && event.phase === 'finish')).toEqual([
      expect.objectContaining({ outcome: 'stale', reason: 'stale' })
    ]);
    expect(notify).not.toHaveBeenCalled();
  });

  it('keeps the current reply window when a linux.do comments refresh is canceled during verification', async () => {
    const linuxTopic = siteTopic('linuxdo');
    const pending = Promise.withResolvers<RepliesResponse>();
    const oldReply = { ...firstReply, floor: 2, commentId: 11, contentHtml: '<p>canceled refresh</p>' };
    const freshReply = { ...firstReply, floor: 3, commentId: 12, contentHtml: '<p>fresh refresh</p>' };
    const page = (reply: Reply): RepliesResponse => lastReplyPage([reply], 1);
    const getReplies = jest
      .fn<TestGetReplies>()
      .mockRejectedValueOnce(new LinuxDoCloudflareError())
      .mockReturnValueOnce(pending.promise)
      .mockRejectedValueOnce(new LinuxDoCloudflareError())
      .mockResolvedValueOnce(page(freshReply));
    const requestReadVerification = jest.fn<RequestReadVerification>().mockResolvedValue(true);
    const hook = await renderTopicController({
      topic: linuxTopic,
      requestReadVerification,
      readGateway: { getTopic: async () => ({ ...firstDetail, ...linuxTopic }), getReplies }
    });
    try {
      await waitForReplies(hook, [firstReply]);
      const refresh = async () => {
        await actAndWait(() =>
          expect(hook.result.current.controller.refreshTopicReplies()).resolves.toBe('verification-required')
        );
      };
      await refresh();
      expect(requestReadVerification.mock.lastCall?.[0]).toBe('linuxdo');
      const verification = new AbortController();
      const { pending: recovering } = await actStart(() =>
        requestReadVerification.mock.lastCall?.[2]?.resume(verification.signal)
      );
      await waitForState(() => expect(getReplies).toHaveBeenCalledTimes(2));
      const resumedSignal = getReplies.mock.lastCall?.[0].signal;
      await act(async () => {
        verification.abort();
        pending.resolve(page(oldReply));
        await expect(recovering).resolves.toBe('stale');
      });
      expect(resumedSignal?.aborted).toBe(true);
      expect(hook.result.current.controller.topicReplies).toEqual([firstReply]);

      await refresh();
      await actAndWait(() =>
        expect(requestReadVerification.mock.lastCall?.[2]?.resume(new AbortController().signal)).resolves.toBe(
          'completed'
        )
      );
      await waitForReplies(hook, [freshReply]);
      expect(getReplies.mock.calls.map(([request]) => request.position.kind)).toEqual([
        'start',
        'start',
        'start',
        'start'
      ]);
    } finally {
      pending.resolve(page(oldReply));
      await act(() => hook.unmount());
    }
  });

  it.each(['oldest', 'newest'] as const)(
    'anchors the created NodeSeek reply and retains loaded content through adjacent pages in %s order',
    async (order) => {
      const topic = { ...firstTopic, replyCount: undefined };
      const initial = Array.from({ length: 10 }, (_, i) => replyAt(i + 1));
      const detail: TopicDetail = {
        ...firstDetail,
        ...topic,
        replies: initial,
        replyHasMore: true,
        replyNextPage: 2,
        replyNextOffset: 10
      };
      const getTopic = jest.fn<TestGetTopic>(async () => detail);
      const requestedPages: number[] = [];
      const fetcher = jest.fn(async (input: string) => {
        const page = Number(input.match(/post-1-(\d+)/)?.[1]);
        requestedPages.push(page);
        const floors = page === 4 ? [31, 32, 33] : Array.from({ length: 10 }, (_, i) => (page - 1) * 10 + i + 1);
        const payload = Buffer.from(
          JSON.stringify({
            postData: {
              postId: 1,
              postPage: page,
              postPageCount: 4,
              title: 'First',
              comments: [...(page === 1 ? [0] : []), ...floors].map((floor) => ({
                commentId: 100 + floor,
                floorIndex: floor,
                poster: { name: floor === 33 ? 'other' : 'alice', uid: floor === 33 ? 8 : 7 },
                markdown: `测试 ${floor}`,
                time: { createdDate: '2026-09-18T10:00:00Z' }
              }))
            }
          })
        ).toString('base64');
        return new Response(`<script>window.payload="${payload}"</script>`);
      });
      const getReplies = jest.fn<TestGetReplies>((request) => getNodeSeekReplies(request.id, { ...request, fetcher }));
      let location: TopicLocationTarget | undefined;
      const onReplyLocationResolved = jest.fn((target: TopicLocationTarget) => {
        location = target;
      });
      const hook = await renderTopicController({
        topic,
        getLocation: () => location,
        onReplyLocationResolved,
        readGateway: { getReplies, getTopic }
      });
      await waitForTopicDetail(hook, detail);
      await act(async () => hook.result.current.session.commands.view.changeReplyOrder(order));
      await waitForState(() =>
        expect(hook.result.current.controller.topicReplies[0]?.floor).toBe(order === 'newest' ? 33 : 1)
      );
      requestedPages.length = 0;
      getReplies.mockClear();
      getTopic.mockClear();
      await expectChangeRefresh(
        hook,
        {
          kind: 'created',
          silent: true,
          createdTarget: { floor: 32, pageHint: 4 }
        },
        'completed'
      );
      await hook.rerender(undefined);
      expect(requestedPages).toEqual([4]);
      expect(getTopic).not.toHaveBeenCalled();
      expect(onReplyLocationResolved).toHaveBeenCalledTimes(1);
      expect(onReplyLocationResolved).toHaveBeenCalledWith({
        kind: 'reply',
        target: { commentId: 132, floor: 32, pageHint: 4 }
      });
      expect(hook.result.current.controller.topicReplies.map((r) => r.floor)).toEqual(
        order === 'oldest' ? [31, 32, 33] : [33, 32, 31]
      );
      expect(hook.result.current.session.state.replyOrder).toBe(order);
      for (const page of [3, 2, 1]) {
        const retainedReplies = hook.result.current.controller.topicReplies;
        const retainedRows = retainedReplies.map(
          (reply) => requirePreparedForumContent(reply.preparedContent, reply.contentHtml).rows
        );
        await actAndWait(() =>
          order === 'oldest'
            ? hook.result.current.controller.loadPreviousReplies()
            : hook.result.current.controller.loadMoreReplies()
        );
        const expected = Array.from({ length: 34 - ((page - 1) * 10 + 1) }, (_, i) => (page - 1) * 10 + 1 + i);
        expect(hook.result.current.controller.topicReplies.map((r) => r.floor)).toEqual(
          order === 'oldest' ? expected : expected.reverse()
        );
        const currentReplies = new Map(
          hook.result.current.controller.topicReplies.map((reply) => [reply.commentId, reply])
        );
        retainedReplies.forEach((reply, index) => {
          const current = currentReplies.get(reply.commentId);
          expect(current).toBe(reply);
          expect(requirePreparedForumContent(current?.preparedContent, current?.contentHtml).rows).toBe(
            retainedRows[index]
          );
        });
      }
      expect(requestedPages).toEqual([4, 3, 2, 1]);
      expect(onReplyLocationResolved).toHaveBeenCalledTimes(1);
      expect(
        order === 'oldest'
          ? hook.result.current.controller.replyPreviousCursor
          : hook.result.current.controller.replyNextCursor
      ).toBeUndefined();
    }
  );

  it('replaces the complete body after edit readback without losing per-window values (TOPIC-01/03, WRITE-01)', async () => {
    const topic = siteTopic('linuxdo');
    const reply = replyAt(2);
    const original = prepareReplyContent(
      {
        ...reply,
        likeCount: 7,
        contentHtml: '<forum-discourse-poll name="choice"></forum-discourse-poll>',
        polls: [{ name: 'choice', options: [{ id: 'a', label: 'A' }] }]
      },
      'linuxdo',
      'reply',
      topic.id
    );
    const changed = prepareReplyContent(
      { ...reply, likeCount: 1, contentHtml: '<p>edited without poll</p>' },
      'linuxdo',
      'reply',
      topic.id
    );
    const getReplies = jest.fn<TestGetReplies>(async () =>
      tenReplyPage([changed], { current: 1, next: null, totalCount: 1 })
    );
    const detail = { ...firstDetail, ...topic, replies: [original], replyCount: 1, replyHasMore: false };
    const hook = await renderTopicController({ topic, readGateway: replyPageGateway(detail, getReplies) });
    await waitForFloors(hook, [2]);
    await expectChangeRefresh(
      hook,
      {
        kind: 'edited',
        target: { kind: 'comment-id', commentId: reply.commentId! },
        contentMarkdown: 'edited without poll'
      },
      'completed'
    );
    await waitForState(() => {
      const view = hook.result.current.controller;
      for (const item of [view.topicReplies[0], view.topicDetail!.replies[0]]) {
        expect(item.likeCount).toBe(7);
        expect(item.contentHtml).toBe(changed.contentHtml);
        expect(item.polls).toBeUndefined();
        const plan = requirePreparedForumContent(item.preparedContent, item.contentHtml, {
          source: 'linuxdo',
          role: 'reply',
          polls: item.polls
        });
        expect(plan.rows.map((row) => row.type)).toEqual(['richText']);
      }
    });
    expect(getReplies).toHaveBeenCalledTimes(1);
  });

  it('reads the initial empty Yaohuo window after the last deletion', async () => {
    const topic = siteTopic('yaohuo');
    const detail = { ...firstDetail, ...topic, replyCount: 1 };
    const getTopic = jest
      .fn<TestGetTopic>()
      .mockResolvedValueOnce(detail)
      .mockResolvedValue({ ...detail, replies: [], replyCount: 0 });
    const getReplies = jest.fn<TestGetReplies>(async (request) => {
      if (request.position.kind !== 'start' || request.replyCount !== 0) throw new Error('no numbered page');
      return { ...lastReplyPage([], 1), totalCount: 0 };
    });
    const hook = await renderTopicController({ topic, readGateway: { getTopic, getReplies } });
    await waitForTopicDetail(hook, detail);
    await expectChangeRefresh(
      hook,
      {
        kind: 'deleted',
        target: { kind: 'delete-path', deletePath: '/delete' },
        countAtSend: 1,
        position: { kind: 'cursor', page: 1, offset: null }
      },
      'completed'
    );
    await waitForReplies(hook, []);
  });

  it('keeps a failed write refresh visible and retries its exact tail window', async () => {
    const topic = siteTopic('linuxdo');
    const detail = {
      ...firstDetail,
      ...topic,
      replyCount: 20,
      replyHasMore: true,
      replyNextPage: 2,
      replyNextOffset: 10
    };
    const refreshedDetail = { ...detail, replyCount: 21 };
    const getTopic = jest.fn<TestGetTopic>().mockResolvedValueOnce(detail).mockResolvedValue(refreshedDetail);
    let attempts = 0;
    const getReplies = jest.fn<TestGetReplies>(async (request) => {
      attempts += 1;
      const latestFloor = request.position.kind === 'target' ? 21 : 20;
      return {
        items: [replyAt(latestFloor)],
        ...(attempts === 2 ? {} : { currentPage: latestFloor === 21 ? 3 : 2 }),
        currentOffset: latestFloor === 21 ? 20 : 10,
        hasMore: true,
        nextPage: latestFloor === 21 ? 2 : 1,
        nextOffset: latestFloor === 21 ? 10 : 0,
        totalCount: latestFloor
      };
    });
    const hook = await renderTopicController({ readGateway: { getReplies, getTopic }, topic });

    await act(async () => hook.result.current.session.commands.view.changeReplyOrder('newest'));
    await waitForFloors(hook, [20]);
    await expectChangeRefresh(
      hook,
      {
        kind: 'created',
        createdTarget: { commentId: 121, floor: 21 },
        silent: true
      },
      'failed'
    );

    expect(hook.result.current.controller.topicReplies.map(({ floor }) => floor)).toEqual([20]);
    await waitFor(() => expect(hook.result.current.controller.repliesError?.message).toContain('未确认回复窗口页码'));
    await actAndWait(() => expect(hook.result.current.controller.retryReplies()).resolves.toBe('completed'));

    await waitForFloors(hook, [21]);
    expect(hook.result.current.controller.repliesError).toBeNull();
    expect(getReplies.mock.calls.map(([request]) => request.replyCount)).toEqual([20, 20, 20]);
    const tail = { order: 'newest', position: { kind: 'target', target: { floor: 21 } } };
    expect(getReplies.mock.calls.slice(1).map(([{ order, position }]) => ({ order, position }))).toEqual([tail, tail]);
  });

  it('retries a missing edit page from the start without replacing the readable window on failure (TOPIC-03)', async () => {
    const detail = pagedFirstDetail(90, 10);
    const getTopic = jest.fn<TestGetTopic>().mockResolvedValue(detail);
    const target = replyAt(80);
    const getReplies = jest
      .fn<TestGetReplies>()
      .mockResolvedValueOnce(lastReplyPage([target], 8))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(lastReplyPage([firstReply], 1));
    const hook = await renderTopicController({ readGateway: { getTopic, getReplies } });
    await waitForReplies(hook, [firstReply]);
    await actAndWait(() => hook.result.current.controller.requestReplyLocation({ floor: 80 }));
    await waitForReplies(hook, [target]);
    await expectChangeRefresh(
      hook,
      {
        kind: 'edited',
        target: { kind: 'comment-id', commentId: firstReply.commentId! },
        contentMarkdown: 'edited',
        silent: true
      },
      'failed'
    );
    expect(hook.result.current.controller.topicReplies).toEqual([target]);
    await actAndWait(() => expect(hook.result.current.controller.retryReplies()).resolves.toBe('completed'));
    await waitForReplies(hook, [firstReply]);
    expect(getReplies.mock.calls.map(([request]) => request.position)).toEqual([
      { kind: 'target', target: { floor: 80 } },
      { kind: 'start' },
      { kind: 'start' }
    ]);
    expect(getTopic).toHaveBeenCalledTimes(1);
  });

  it('retries a failed whole-topic rebuild from a fresh authoritative start', async () => {
    const detail = pagedFirstDetail(20, 10);
    const notify = jest.fn();
    const getTopic = jest
      .fn<TestGetTopic>()
      .mockResolvedValueOnce(detail)
      .mockResolvedValueOnce({ ...detail, replyCount: 21 })
      .mockResolvedValueOnce({ ...detail, replyCount: 22 });
    const getReplies = jest.fn<TestGetReplies>(async (request) => {
      if (request.position.kind === 'target') {
        return {
          items: [replyAt(50)],
          currentPage: 5,
          currentOffset: 40,
          previousPage: 4,
          previousOffset: 30,
          hasMore: false,
          nextPage: null,
          totalCount: 50
        };
      }
      if (request.replyCount === 21) throw new Error('offline');
      const floor = request.replyCount || 0;
      return {
        items: [replyAt(floor)],
        currentPage: floor === 22 ? 3 : 2,
        currentOffset: floor === 22 ? 20 : 10,
        hasMore: true,
        nextPage: floor === 22 ? 2 : 1,
        nextOffset: floor === 22 ? 10 : 0,
        totalCount: floor
      };
    });
    const hook = await renderTopicController({ readGateway: { getReplies, getTopic }, notify });

    await act(async () => hook.result.current.session.commands.view.changeReplyOrder('newest'));
    await waitForFloors(hook, [20]);
    await actAndWait(() =>
      expect(hook.result.current.controller.requestReplyLocation({ floor: 50 }, { silent: true })).resolves.toBe(
        'window-ready'
      )
    );
    await actAndWait(() => expect(hook.result.current.controller.refreshFromMenu('topic')).resolves.toBe('failed'));
    expect(notify.mock.calls).toEqual([['正文已刷新，评论未更新']]);
    expect(hook.result.current.controller.topicReplies.map(({ floor }) => floor)).toEqual([50]);
    await waitFor(() => expect(hook.result.current.controller.repliesError?.message).toBe('offline'));
    await actAndWait(() => expect(hook.result.current.controller.retryReplies()).resolves.toBe('completed'));

    await waitForFloors(hook, [22]);
    expect(getTopic).toHaveBeenCalledTimes(3);
    expect(
      getReplies.mock.calls.map(([request]) =>
        request.position.kind === 'target'
          ? `target:${request.position.target.floor}`
          : `${request.position.kind}:${request.replyCount}`
      )
    ).toEqual(['start:20', 'target:50', 'start:21', 'start:22']);
  });

  it('records a failed V2EX comments refresh as failure and keeps the trusted detail', async () => {
    const v2exTopic = siteTopic('v2ex');
    const v2exDetail = {
      ...firstDetail,
      ...v2exTopic,
      replyCount: 1,
      replyCompleteness: 'complete' as const,
      replyHasMore: false,
      replyNextPage: null,
      replyNextOffset: null
    };
    const getTopic = jest.fn<TestGetTopic>(async () => v2exDetail);
    const getReplies = jest.fn<TestGetReplies>(async () => {
      throw new Error('V2EX refresh failed');
    });
    const recordedEvents = captureDiagnosticEvents();
    const hook = await renderTopicController({ readGateway: { getTopic, getReplies }, topic: v2exTopic });

    await waitForTopicDetail(hook, v2exDetail);
    await actAndWait(() => expect(hook.result.current.controller.refreshTopicReplies()).resolves.toBe('failed'));

    expect(hook.result.current.controller.topicDetail).toEqual(v2exDetail);
    expectCalledOnce({ getTopic, getReplies });
    expect(recordedEvents).toContainEqual(
      expect.objectContaining({ area: 'reply', operation: 'refresh', phase: 'finish', outcome: 'failure' })
    );
  });
});
