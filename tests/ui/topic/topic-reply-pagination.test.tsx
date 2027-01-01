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
import { commitReplyEdit } from '@/features/topic/model/topicReplyViews';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import type { RequestReadVerification } from '@/forum/readRecovery';
import type { RepliesResponse, Topic, TopicDetail } from '@/domain/forum/models';
import { expectCalledOnce } from '../checks';
import { parseYaohuoTopicHtml, yaohuoOpeningPageHtml } from '../../helpers/yaohuoHtml';
import { getYaohuoOpeningPage } from '@/sources/yaohuo/reader';
import { orientReplyWindow } from '@/sources/replyWindows';
import { RestrictedTopicError } from '@/sources/sourceErrors';

function replyRange(firstFloor: number, lastFloor: number) {
  return Array.from({ length: lastFloor - firstFloor + 1 }, (_, index) => replyAt(firstFloor + index));
}

function renderPagedTopic(detail: TopicDetail, getReplies: TestGetReplies, topic?: Topic) {
  return renderTopicController({ readGateway: replyPageGateway(detail, getReplies), topic });
}
describe('topic reply pagination', () => {
  setupTopicReads();

  function yaohuoOpening(topic: Topic, text: string) {
    return { ...parseYaohuoTopicHtml(yaohuoOpeningPageHtml(1, text, topic.id), topic), replies: [firstReply] };
  }

  it('[TOPIC-01] retries an incomplete article page without replacing the opening or reloading comments', async () => {
    const topic = siteTopic('yaohuo');
    const detail = yaohuoOpening(topic, '首段');
    const getTopic = jest.fn<TestGetTopic>(async () => detail);
    const getReplies = jest.fn<TestGetReplies>();
    const fetcher = jest
      .fn<() => Promise<Response>>()
      .mockResolvedValueOnce(new Response('<html></html>'))
      .mockResolvedValue(new Response(yaohuoOpeningPageHtml(2, '后文', topic.id)));
    const hook = await renderTopicController({
      topic,
      readGateway: {
        getTopic,
        getReplies,
        getYaohuoOpeningPage: (current, signal) => getYaohuoOpeningPage(current, { signal, yaohuoFetcher: fetcher })
      }
    });
    await waitForReplies(hook, [firstReply]);
    const open = hook.result.current.controller.openingPage!;
    await actAndWait(() => Promise.all([open.load(), open.load()]));
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(hook.result.current.controller.openingPage?.error).toBeDefined();
    await waitForTopicDetail(hook, detail);
    await actAndWait(() => hook.result.current.controller.openingPage!.load());
    await waitForState(() =>
      expect(hook.result.current.controller.topicDetail?.contentHtml).toMatch(/首段[\s\S]+后文[\s\S]+下载附件/)
    );
    expect(hook.result.current.controller.openingPage).toBeUndefined();
    expect(hook.result.current.controller.topicReplies).toEqual([firstReply]);
    await actAndWait(() => open.load());
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(getTopic).toHaveBeenCalledTimes(1);
    expect(getReplies).not.toHaveBeenCalled();
  });

  it.each(['refresh', 'leave', 'account change'])(
    '[TOPIC-01] discards a delayed article page after %s',
    async (action) => {
      const topic = siteTopic('yaohuo');
      const detail = yaohuoOpening(topic, '原文');
      const updated = yaohuoOpening(topic, '已刷新');
      const getTopic = jest.fn<TestGetTopic>().mockResolvedValueOnce(detail).mockResolvedValue(updated);
      const gate = Promise.withResolvers<Awaited<ReturnType<typeof getYaohuoOpeningPage>>>();
      const page = await getYaohuoOpeningPage(detail, {
        yaohuoFetcher: async () => new Response(yaohuoOpeningPageHtml(2, '旧页', topic.id))
      });
      let active = true;
      let session = initialForumSessionEpochs;
      let request: AbortSignal | undefined;
      const hook = await renderTopicController({
        topic,
        getSessionEpochs: () => session,
        getActive: () => active,
        readGateway: {
          getTopic,
          getYaohuoOpeningPage: (_, signal) => {
            request = signal;
            return gate.promise;
          }
        }
      });
      await waitForReplies(hook, [firstReply]);
      const original = hook.result.current.controller.topicQueryKey;
      const { pending } = await actStart(() => hook.result.current.controller.openingPage!.load());
      expect(hook.result.current.controller.openingPage?.loading).toBe(true);
      if (action === 'refresh') {
        await actAndWait(() => hook.result.current.controller.refreshWholeTopic());
        await waitForTopicDetail(hook, updated);
      } else if (action === 'leave') {
        active = false;
        await hook.rerender(undefined);
      } else {
        session = { ...session, yaohuo: session.yaohuo + 1 };
      }
      if (action !== 'account change') expect(request?.aborted).toBe(true);
      await actResolveAndWait(gate, () => pending, page);
      expect(appQueryClient.getQueryData(original)).toEqual(action === 'refresh' ? updated : detail);
      if (action === 'account change') await waitForTopicDetail(hook, updated);
    }
  );

  it('[TOPIC-01] revokes a Yaohuo opening and comments on an explicit article page access notice', async () => {
    const topic = siteTopic('yaohuo');
    const detail = yaohuoOpening(topic, '先前可读');
    const hook = await renderTopicController({
      topic,
      readGateway: {
        getTopic: async () => detail,
        getYaohuoOpeningPage: (current, signal) =>
          getYaohuoOpeningPage(current, {
            signal,
            yaohuoFetcher: async () => new Response('<div class="notice">当前用户组不可查看该主题</div>')
          })
      }
    });
    await waitForReplies(hook, [firstReply]);
    await actAndWait(() => hook.result.current.controller.openingPage!.load());
    await waitForState(() =>
      expect(hook.result.current.controller.topicDetail).toMatchObject({
        accessRequirement: { type: 'permission' },
        contentHtml: '',
        replies: []
      })
    );
    expect(hook.result.current.controller.openingPage).toBeUndefined();
    expect(hook.result.current.controller.topicReplies).toEqual([]);
  });

  it('[TOPIC-01] resumes only the requested article page once after Yaohuo verification', async () => {
    const topic = siteTopic('yaohuo');
    const detail = yaohuoOpening(topic, '原文');
    const requestReadVerification = jest.fn<RequestReadVerification>().mockResolvedValue(true);
    const fetcher = jest
      .fn<() => Promise<Response>>()
      .mockResolvedValueOnce(new Response('<title>访问验证</title>'))
      .mockResolvedValue(new Response(yaohuoOpeningPageHtml(2, '后文', topic.id)));
    const hook = await renderTopicController({
      topic,
      requestReadVerification,
      readGateway: {
        getTopic: async () => detail,
        getYaohuoOpeningPage: (current, signal) => getYaohuoOpeningPage(current, { signal, yaohuoFetcher: fetcher })
      }
    });
    await waitForReplies(hook, [firstReply]);
    await actAndWait(() => hook.result.current.controller.openingPage!.load());
    expect(requestReadVerification).toHaveBeenCalledTimes(1);
    const [site, , recovery] = requestReadVerification.mock.calls[0];
    expect(site).toBe('yaohuo');
    await actAndWait(() => expect(recovery.resume()).resolves.toBe('completed'));
    await waitForState(() => expect(hook.result.current.controller.topicDetail?.contentHtml).toContain('后文'));
    await expect(recovery.resume()).resolves.toBe('stale');
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  function nodeSeekRefresh() {
    const before = { ...pagedFirstDetail(85, 10), replies: replyRange(1, 10) };
    const replies = [{ ...before.replies[0], contentHtml: '<p>updated</p>' }, ...before.replies.slice(1)];
    function page(current: number) {
      return tenReplyPage(current === 1 ? replies : replyRange(current * 10 - 9, Math.min(85, current * 10)), {
        current,
        previous: current > 1 ? current - 1 : undefined,
        next: current < 9 ? current + 1 : null,
        totalCount: before.replyCount
      });
    }
    const getTopic = jest
      .fn<TestGetTopic>()
      .mockResolvedValueOnce(before)
      .mockResolvedValue({ ...before, replies });
    const getReplies = jest.fn<TestGetReplies>(async ({ position, order }) => {
      const number =
        position.kind === 'target'
          ? Math.ceil(position.target.floor! / 10)
          : position.kind === 'cursor'
            ? position.page
            : order === 'newest'
              ? 9
              : 1;
      return orientReplyWindow(page(number), order);
    });
    return { before, replies, target: page(4), page, readGateway: { getTopic, getReplies } };
  }

  it.each(['whole', 'replies'] as const)(
    '[TOPIC-04] reopening keeps the refreshed first reply after a jump and %s refresh',
    async (mode) => {
      const { before, replies, target, readGateway } = nodeSeekRefresh();
      const first = await renderTopicController({ routeKey: 'first', readGateway });
      await waitForReplies(first, before.replies);
      await actAndWait(() =>
        expect(first.result.current.controller.requestLocation({ kind: 'reply', target: { floor: 36 } })).resolves.toBe(
          'window-ready'
        )
      );
      await waitForReplies(first, target.items);
      await actAndWait(() => first.result.current.controller.readingEntry.onViewportConfirmed());
      const current = first.result.current.controller;
      readGateway.getReplies.mockClear();
      readGateway.getTopic.mockClear();
      const anchor = { floor: 36, commentId: 136, offset: 15 };
      await actAndWait(() =>
        expect(current.refreshFromMenu(mode === 'whole' ? 'topic' : mode, anchor)).resolves.toBe('completed')
      );
      await waitForReplies(first, target.items);
      expect(first.result.current.controller.readingEntry.location).toMatchObject({
        kind: 'reply',
        target: { commentId: 136, floor: 36 }
      });
      expect(first.result.current.controller.replyPreviousCursor).toMatchObject({ page: 3, offset: 20 });
      expect(first.result.current.controller.replyNextCursor).toMatchObject({ page: 5, offset: 40 });
      expect(readGateway.getReplies.mock.calls.length).toBeLessThanOrEqual(mode === 'whole' ? 1 : 2);
      expect(readGateway.getTopic).toHaveBeenCalledTimes(mode === 'whole' ? 1 : 0);
      await act(async () => first.unmount());
      const reopened = await renderTopicController({ routeKey: 'second', readGateway });
      await waitForReplies(reopened, replies);
    }
  );

  async function readAcrossNodeSeekPages(floor: number, newest = false) {
    const fixture = nodeSeekRefresh();
    const notify = jest.fn();
    const visit = { active: true, epochs: initialForumSessionEpochs };
    const hook = await renderTopicController({
      readGateway: fixture.readGateway,
      notify,
      getAppActive: () => visit.active,
      getSessionEpochs: () => visit.epochs
    });
    const read = () => hook.result.current.controller;
    await waitForReplies(hook, fixture.before.replies);
    if (newest) {
      await act(() => hook.result.current.session.commands.view.changeReplyOrder('newest'));
      await waitFor(() => expect(read().topicReplies[0]?.floor).toBe(85));
    }
    await actAndWait(() => read().requestLocation({ kind: 'reply', target: { floor } }));
    await actAndWait(() => read().readingEntry.onViewportConfirmed());
    await actAndWait(() => read().loadMoreReplies());
    const end = floor + (newest ? -3 : 3);
    const anchor = { floor, commentId: floor + 100, offset: 17, lastVisible: { floor: end, commentId: end + 100 } };
    await waitFor(() => expect(read().topicReplies.map((row) => row.floor)).toContain(end));
    return { ...fixture, notify, hook, read, anchor, visit };
  }

  it.each([
    ['replies', 30],
    ['topic', 30],
    ['replies', 70],
    ['topic', 70]
  ] as const)('[TOPIC-04] keeps the NodeSeek viewport across two %s refreshes at floor %i', async (section, floor) => {
    const { hook, read, anchor, readGateway, replies, notify } = await readAcrossNodeSeekPages(floor);
    const prior = read().topicReplies.map((row) => row.floor);
    for (let count = 0; count < 2; count++) {
      readGateway.getReplies.mockClear();
      readGateway.getTopic.mockClear();
      notify.mockClear();
      await actAndWait(() => expect(read().refreshFromMenu(section, anchor)).resolves.toBe('completed'));
      expect(read().topicReplies.map((row) => row.floor)).toEqual(prior);
      expect(read().readingEntry.command).toMatchObject({ anchor: { floor, offset: 17 } });
      expect(readGateway.getReplies.mock.calls.length).toBeLessThanOrEqual(section === 'topic' ? 1 : 2);
      expect(readGateway.getTopic).toHaveBeenCalledTimes(section === 'topic' ? 1 : 0);
      expect(notify).toHaveBeenCalledTimes(1);
      await actAndWait(() => read().readingEntry.onViewportConfirmed());
    }
    await actAndWait(() => read().loadMoreReplies());
    await actAndWait(() => read().loadPreviousReplies());
    await waitForReplies(hook, replyRange(floor - 19, Math.min(85, floor + 20)));
    await hook.unmount();
    const reopened = await renderTopicController({ readGateway });
    await waitForReplies(reopened, replies);
  });

  it('[TOPIC-04] follows the descending cursor across a refreshed page boundary', async () => {
    const { hook, read, anchor } = await readAcrossNodeSeekPages(31, true);
    await actAndWait(() => expect(read().refreshFromMenu('replies', anchor)).resolves.toBe('completed'));
    await waitForReplies(hook, replyRange(21, 40).reverse());
    await actAndWait(() => read().loadMoreReplies());
    await waitForReplies(hook, replyRange(11, 40).reverse());
  });

  it.each(['gap', 'partial', 'moved target'] as const)(
    '[TOPIC-04] keeps the readable window on an unconfirmed refresh (%s)',
    async (failure) => {
      const { hook, read, anchor, readGateway, page } = await readAcrossNodeSeekPages(30);
      const target = page(3);
      if (failure === 'gap') target.nextOffset = 31;
      if (failure === 'moved target') target.currentOffset = 21;
      if (failure === 'partial') {
        target.items = target.items.filter((row) => row.floor !== 29);
        target.completeness = 'partial';
      }
      readGateway.getReplies.mockResolvedValueOnce(target);
      await actAndWait(() => expect(read().refreshFromMenu('topic', anchor)).resolves.toBe('failed'));
      await waitForReplies(hook, replyRange(21, 40));
      expect(read().repliesError?.message).toContain('仍显示上次内容');
      expect(read().readingEntry.location).toBeUndefined();
    }
  );

  it('[TOPIC-04] keeps a repeated pinned reply only once when retaining the visible tail', async () => {
    const { hook, read, anchor, readGateway, page } = await readAcrossNodeSeekPages(30);
    const fresh = page(3);
    const updated = { ...replyAt(30), contentHtml: '<p>updated</p>' };
    readGateway.getReplies.mockResolvedValueOnce({
      ...fresh,
      items: [...fresh.items.slice(0, -1), updated, { ...replyAt(31), pinned: true }]
    });
    await actAndWait(() => expect(read().refreshFromMenu('topic', anchor)).resolves.toBe('completed'));
    await waitForFloors(
      hook,
      replyRange(21, 40).map((row) => row.floor)
    );
    expect(read().topicReplies.find((row) => row.floor === 30)).toEqual(updated);
  });

  it('[TOPIC-04] a promoted copy of the last visible reply cannot replace the intervening replies', async () => {
    const { read, anchor, readGateway, page } = await readAcrossNodeSeekPages(30);
    const fresh = page(3);
    readGateway.getReplies.mockResolvedValueOnce({
      ...fresh,
      items: [{ ...replyAt(33), pinned: true }, ...fresh.items]
    });
    await actAndWait(() => read().refreshFromMenu('topic', anchor));
    expect(read().topicReplies.map((row) => row.floor)).toEqual(replyRange(21, 40).map((row) => row.floor));
  });

  async function readLinuxDoWindow(floor: number, targetStart: number) {
    const topic = siteTopic('linuxdo');
    const detail: TopicDetail = {
      ...firstDetail,
      ...topic,
      replies: replyRange(2, 21),
      replyCompleteness: 'complete',
      replyCount: 80,
      replyHasMore: true,
      replyNextOffset: 20,
      replyNextPage: 1
    };
    function page(start: number, end: number): RepliesResponse {
      return {
        items: replyRange(start + 2, end + 1),
        currentPage: Math.floor(start / 30) + 1,
        currentOffset: start,
        streamEndOffset: end,
        previousPage: start ? Math.floor(Math.max(0, start - 30) / 30) + 1 : null,
        previousOffset: start ? Math.max(0, start - 30) : null,
        hasMore: end < 80,
        nextPage: end < 80 ? Math.floor(end / 30) + 1 : null,
        nextOffset: end < 80 ? end : null,
        totalCount: 80,
        completeness: 'complete'
      };
    }
    const getReplies = jest.fn<TestGetReplies>(async ({ position }) => {
      if (position.kind === 'target') return page(targetStart, targetStart + 20);
      const start = position.kind === 'start' ? 0 : position.offset!;
      const end = position.kind === 'cursor' ? position.endOffset : undefined;
      return page(start, Math.min(start + 30, end ?? 80));
    });
    const readGateway = replyPageGateway(detail, getReplies);
    const hook = await renderTopicController({ topic, readGateway });
    await waitForReplies(hook, detail.replies);
    const read = () => hook.result.current.controller;
    await actAndWait(() => read().requestLocation({ kind: 'reply', target: { floor } }));
    await waitForReplies(hook, replyRange(targetStart + 2, targetStart + 21));
    await actAndWait(() => read().readingEntry.onViewportConfirmed());
    return { topic, detail, page, getReplies, hook, read, readGateway };
  }

  it('[TOPIC-03, WRITE-02] keeps both failed edges through an edit readback and retries each separately', async () => {
    const { read, getReplies, page } = await readLinuxDoWindow(30, 17);
    getReplies.mockRejectedValueOnce(new Error('previous failed')).mockRejectedValueOnce(new Error('next failed'));
    await actAndWait(() => read().loadPreviousReplies());
    await actAndWait(() => read().loadMoreReplies());
    const errors = () => [read().replyStartError?.message, read().replyEndError?.message];
    expect(errors()).toEqual(['previous failed', 'next failed']);
    const current = page(17, 37);
    const edit = { ...replyAt(30), contentMarkdown: 'edited', contentHtml: '<p>edited</p>' };
    getReplies.mockResolvedValueOnce({
      ...current,
      items: current.items.map((row) => (row.floor === 30 ? edit : row))
    });
    await actAndWait(() =>
      read().refreshTopicReplies({
        kind: 'edited',
        silent: true,
        target: { kind: 'comment-id', commentId: edit.commentId! },
        contentMarkdown: edit.contentMarkdown
      })
    );
    await waitForState(() => expect(read().topicReplies).toContainEqual(expect.objectContaining(edit)));
    expect(errors()).toEqual(['previous failed', 'next failed']);
    getReplies.mockClear().mockResolvedValueOnce(page(37, 67)).mockResolvedValueOnce(page(0, 17));
    await actAndWait(() => read().retryReplies('end'));
    expect(errors()).toEqual(['previous failed', undefined]);
    await actAndWait(() => read().retryReplies('start'));
    expect(errors()).toEqual([undefined, undefined]);
    expect(getReplies.mock.calls.map(([{ position }]) => position)).toEqual([
      expect.objectContaining({ kind: 'cursor', offset: 37 }),
      expect.objectContaining({ kind: 'cursor', offset: 0 })
    ]);
    await waitForState(() => expect(read().topicReplies).toEqual([...replyRange(2, 29), edit, ...replyRange(31, 68)]));
  });

  it('[TOPIC-03, WRITE-02] accepts a confirmed edit while a second gap is pending and retries only that gap', async () => {
    const { read, getReplies, page } = await readLinuxDoWindow(30, 17);
    const older = page(0, 17);
    const later = page(37, 67);
    for (const part of [older, later]) {
      getReplies.mockResolvedValueOnce({ ...part, completeness: 'partial', items: part.items.slice(1) });
    }
    await actAndWait(() => read().loadPreviousReplies());
    await actAndWait(() => read().loadMoreReplies());
    const last = Promise.withResolvers<RepliesResponse>();
    getReplies.mockClear().mockResolvedValueOnce(older).mockReturnValueOnce(last.promise);
    const { pending } = await actStart(() => read().retryReplies());
    await waitFor(() => expect(getReplies).toHaveBeenCalledTimes(2));
    const edit = { ...replyAt(2), contentMarkdown: 'edited', contentHtml: '<p>edited</p>' };
    // The missing row is only in the newly read interval, not in the visible window.
    await act(() => {
      commitReplyEdit(
        appQueryClient,
        {
          detailKey: read().topicQueryKey,
          repliesReadPlanScope: 'authenticated:0'
        },
        { submitted: edit, reply: edit },
        () => true
      );
    });
    await actAndWait(() => {
      last.reject(new Error('offline'));
      return expect(pending).resolves.toBe('failed');
    });
    expect(read().topicReplies[0]).toMatchObject(edit);
    expect(read().repliesError?.message).toBe('offline');
    await actAndWait(() => read().retryReplies());
    expect(getReplies.mock.calls.map(([{ position }]) => position)).toEqual([
      { kind: 'cursor', page: 1, offset: 0, endOffset: 17, requireComplete: true },
      { kind: 'cursor', page: 2, offset: 37, endOffset: 67, requireComplete: true },
      { kind: 'cursor', page: 2, offset: 37, endOffset: 67, requireComplete: true }
    ]);
    expect(read().topicReplies).toEqual([edit, ...replyRange(3, 68)]);
    expect(read().repliesError).toBeNull();
  });

  it('[TOPIC-04] keeps the visible linux.do tail across the first 30-reply boundary and two menu refreshes', async () => {
    const { topic, detail, getReplies, hook, read, readGateway } = await readLinuxDoWindow(30, 17);
    const anchor = { floor: 30, commentId: 130, offset: 0, lastVisible: { floor: 33, commentId: 133 } };
    for (const action of ['replies', 'topic'] as const) {
      getReplies.mockClear();
      await actAndWait(() => expect(read().refreshFromMenu(action, anchor)).resolves.toBe('completed'));
      expect(read().topicReplies.map((row) => row.floor)).toEqual(expect.arrayContaining([30, 31, 32, 33]));
      expect(read().readingEntry.location).toMatchObject({ kind: 'reply', target: { commentId: 130 } });
      expect(getReplies.mock.calls.length).toBeLessThanOrEqual(action === 'replies' ? 2 : 1);
      expect(read().replyNextCursor?.offset).toBe(action === 'replies' ? 60 : 50);
      await actAndWait(() => read().readingEntry.onViewportConfirmed());
    }
    await hook.unmount();
    const reopened = await renderTopicController({ topic, readGateway });
    await waitForReplies(reopened, detail.replies);
    expect(reopened.result.current.controller.replyNextCursor?.offset).toBe(20);
  });

  it.each(['revoked', 'deleted', 'shifted'] as const)(
    '[TOPIC-04] never restores a superseded linux.do tail (%s)',
    async (change) => {
      const { read, hook, getReplies, page, detail } = await readLinuxDoWindow(60, 40);
      await actAndWait(() => read().loadMoreReplies());
      await waitForReplies(hook, replyRange(42, 81));
      if (change === 'revoked') {
        const restricted = {
          ...detail,
          replies: [],
          contentHtml: '',
          accessRequirement: { type: 'permission' as const, label: '需权限' }
        };
        getReplies.mockRejectedValueOnce(new RestrictedTopicError(restricted, new Error('无权读取')));
      } else {
        const target = page(40, 60);
        if (change === 'shifted') target.streamEndOffset = 59;
        else {
          // An earlier reply disappeared. The refreshed interval now covers the
          // first row in the cached next page and confirms that row was deleted.
          target.items = replyRange(43, 61);
          target.deletedReplyIds = [162];
        }
        getReplies.mockResolvedValueOnce(target);
      }
      const anchor = { floor: 60, commentId: 160, offset: 17, lastVisible: { floor: 63, commentId: 163 } };
      await actAndWait(() => read().refreshFromMenu('topic', anchor));
      if (change === 'revoked') {
        expect(read().topicDetail?.accessRequirement?.type).toBe('permission');
        expect(read().topicReplies).toEqual([]);
      } else if (change === 'shifted') {
        expect(read().repliesError).toBeTruthy();
        await waitForReplies(hook, replyRange(42, 81));
      } else {
        const floors = read().topicReplies.map((row) => row.floor);
        expect(floors).not.toContain(62);
        expect(floors).toEqual(expect.arrayContaining([60, 61, 63]));
      }
    }
  );

  it.each(['drag', 'background', 'account change', 'order change'] as const)(
    '[TOPIC-04] does not reposition or notify after a %s while refreshing the visible window',
    async (event) => {
      const { notify, hook, read, visit, anchor, readGateway, page } = await readAcrossNodeSeekPages(30);
      const pending = Promise.withResolvers<RepliesResponse>();
      readGateway.getReplies.mockClear().mockImplementationOnce(() => pending.promise);
      notify.mockClear();
      const action = await actStart(() => read().refreshFromMenu('topic', anchor));
      await waitFor(() => expect(readGateway.getReplies).toHaveBeenCalledTimes(1));
      if (event === 'drag') await act(() => read().cancelReplyLocation());
      else if (event === 'order change')
        await act(() => hook.result.current.session.commands.view.changeReplyOrder('newest'));
      else if (event === 'account change') {
        visit.epochs = { ...visit.epochs, nodeseek: visit.epochs.nodeseek + 1 };
        await hook.rerender(undefined);
      } else {
        visit.active = false;
        await hook.rerender(undefined);
        visit.active = true;
        await hook.rerender(undefined);
      }
      pending.resolve(page(3));
      await actAndWait(() => expect(action.pending).resolves.toBe('stale'));
      expect(read().readingEntry.location).toBeUndefined();
      if (event === 'drag' || event === 'background') await waitForReplies(hook, replyRange(21, 40));
      if (event === 'order change') await waitFor(() => expect(read().topicReplies[0]?.floor).toBe(85));
      if (event === 'account change') expect(read().topicReplies.some((row) => row.floor === 30)).toBe(false);
      expect(notify).not.toHaveBeenCalled();
    }
  );

  it('[TOPIC-04] keeps a confirmed neighbour when the refreshed collection no longer contains the anchor', async () => {
    const replies = replyRange(1, 3);
    const { topic, detail } = v2exOpeningPage(replies, replies.length);
    const notify = jest.fn();
    const getReplies = jest.fn<TestGetReplies>(async () => ({
      items: [replyAt(1), replyAt(3)],
      completeness: 'complete',
      currentPage: 1,
      hasMore: false,
      nextPage: null,
      totalCount: 2
    }));
    const hook = await renderTopicController({ topic, notify, readGateway: replyPageGateway(detail, getReplies) });
    await waitForReplies(hook, replies);
    await actAndWait(() =>
      expect(
        hook.result.current.controller.refreshFromMenu('replies', { floor: 2, commentId: 102, offset: 20 })
      ).resolves.toBe('completed')
    );
    await waitForFloors(hook, [1, 3]);
    expect(hook.result.current.controller.readingEntry.location).toMatchObject({
      kind: 'reply',
      target: { commentId: 101 }
    });
    expect(notify.mock.calls).toEqual([['原回复已删除，已定位到相邻回复']]);
    expect(getReplies).toHaveBeenCalledTimes(1);
  });

  it('[TOPIC-04] retains the old position when a refreshed page cannot prove an anchor was deleted', async () => {
    const { before, target, readGateway } = nodeSeekRefresh();
    const hook = await renderTopicController({ readGateway });
    await waitForReplies(hook, before.replies);
    await actAndWait(() => hook.result.current.controller.requestLocation({ kind: 'reply', target: { floor: 36 } }));
    await waitForReplies(hook, target.items);
    await actAndWait(() => hook.result.current.controller.readingEntry.onViewportConfirmed());
    readGateway.getReplies.mockResolvedValueOnce({
      ...target,
      items: target.items.filter((row) => row.commentId !== 136)
    });
    await actAndWait(() =>
      expect(
        hook.result.current.controller.refreshFromMenu('replies', { floor: 36, commentId: 136, offset: 7 })
      ).resolves.toBe('failed')
    );
    await waitForReplies(hook, target.items);
    expect(hook.result.current.controller.readingEntry.location).toBeUndefined();
    expect(hook.result.current.controller.repliesError?.message).toContain('仍显示上次内容');
  });

  it('[TOPIC-04] preserves the parent page during a child refresh and revalidates on re-entry', async () => {
    const { before, replies, target, readGateway } = nodeSeekRefresh();
    let focused = true;
    const parent = await renderTopicController({ readGateway, getActive: () => focused });
    await waitForReplies(parent, before.replies);
    await actAndWait(() => parent.result.current.controller.loadMoreReplies());
    await waitForReplies(parent, replyRange(1, 20));
    focused = false;
    await parent.rerender(undefined);
    const child = await renderTopicController({
      readGateway,
      isSoleTopicRoute: () => false,
      location: { kind: 'reply', target: { floor: 36 } }
    });
    await waitForReplies(child, target.items);
    await actAndWait(() => child.result.current.controller.refreshTopicReplies());
    await waitForReplies(child, replies);
    await child.unmount();
    focused = true;
    await parent.rerender(undefined);
    expect(parent.result.current.controller.topicReplies.at(-1)?.floor).toBe(20);
    await parent.unmount();
    const reopened = await renderTopicController({ readGateway });
    await waitForReplies(reopened, replies);
  });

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
    const hook = await renderPagedTopic(detail, getReplies);

    await waitForReplies(hook, [firstReply]);
    expect(hook.result.current.controller.replyRowsPartial).toBe(true);
    expect(getReplies).not.toHaveBeenCalled();
  });

  it('uses one transport for repeated opens of the same key', async () => {
    const pending = Promise.withResolvers<TopicDetail>();
    const getTopic = jest.fn<TestGetTopic>(async () => pending.promise);
    const onOpenTopic = jest.fn();
    const hook = await renderTopicController({ readGateway: { getTopic }, onOpenTopic });

    await act(async () => {
      await hook.result.current.controller.openTopic(firstTopic);
      await hook.result.current.controller.openTopic(firstTopic);
    });
    await waitForState(() => expect(getTopic).toHaveBeenCalledTimes(1));
    expect(onOpenTopic).not.toHaveBeenCalled();
    await actResolveAndWait(pending, () => pending.promise, firstDetail);
    await waitForTopicDetail(hook, firstDetail);
    expect(getTopic).toHaveBeenCalledTimes(1);
    const other = siteTopic('linuxdo');
    await actAndWait(() => hook.result.current.controller.openTopic(other));
    expect(onOpenTopic).toHaveBeenCalledTimes(1);
    expect(onOpenTopic).toHaveBeenCalledWith(other);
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
    await waitForState(() => expect(hook.result.current.controller.replyNextCursor?.page).toBe(2));
    const loadSecondPage = hook.result.current.controller.loadMoreReplies;

    await actAndWait(async () => {
      await loadSecondPage();
      await loadSecondPage();
    });
    expect(getReplies.mock.calls.map(([request]) => replyRequestPage(request))).toEqual([2]);
    await waitForState(() => expect(hook.result.current.controller.replyNextCursor?.page).toBe(3));
    await actAndWait(() => hook.result.current.controller.loadMoreReplies());
    expect(getReplies.mock.calls.map(([request]) => replyRequestPage(request))).toEqual([2, 3]);
    await waitForFloors(hook, floors);
  });

  it('converts a linux.do embedded seed offset into the real stream window once', async () => {
    const topic = siteTopic('linuxdo');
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
    const hook = await renderPagedTopic(detail, getReplies, topic);

    await waitForFloors(hook, [1, 2]);
    await actAndWait(() => hook.result.current.controller.loadMoreReplies({ silent: true }));

    await waitForFloors(hook, [1, 2, 3]);
    expect(getReplies.mock.calls.map(([{ order, position }]) => ({ order, position }))).toEqual([
      { order: 'oldest', position: { kind: 'cursor', page: 1, offset: 2 } }
    ]);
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
    const hook = await renderPagedTopic(detail, getReplies);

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
    const topic = { ...siteTopic('v2ex'), replyCount: 3 };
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
    const hook = await renderTopicController({ readGateway: { getTopic, getReplies }, topic });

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
      const prefix = replyRange(1, 100);
      const nextReplies = replyRange(101, 147);
      const { topic, detail } = v2exOpeningPage(prefix, 147, '<p>V2EX body</p>');
      const pendingReplies = Promise.withResolvers<RepliesResponse>();
      const getReplies = jest.fn<TestGetReplies>(() => pendingReplies.promise);
      const hook = await renderPagedTopic(detail, getReplies, topic);

      await waitFor(() => expect(hook.result.current.controller.topicDetail?.contentHtml).toContain('V2EX body'));
      expect(getReplies).not.toHaveBeenCalled();
      expect(hook.result.current.controller.topicReplies).toHaveLength(100);
      expect(hook.result.current.controller.topicReplies.at(-1)?.floor).toBe(100);
      const cursor = { kind: 'cursor', page: 2, offset: null };
      expect(hook.result.current.controller.replyNextCursor).toEqual(cursor);
      expect(hook.result.current.controller.replyRowsPartial).toBe(false);

      const { pending: loadMore } = await actStart(() =>
        hook.result.current.controller.loadMoreReplies({ silent: true })
      );
      await waitFor(() => expect(getReplies).toHaveBeenCalledTimes(1));
      expect(getReplies).toHaveBeenCalledWith(expect.objectContaining({ position: cursor }), expect.anything());

      await actResolveAndWait(pendingReplies, () => loadMore, v2exLastPage(nextReplies, 147));
      await waitFor(() => expect(hook.result.current.controller.topicReplies).toHaveLength(147));
      expect(hook.result.current.controller.topicReplies.at(-1)?.floor).toBe(147);
      expect(hook.result.current.controller.replyNextCursor).toBeUndefined();
      expect(hook.result.current.controller.replyRowsPartial).toBe(false);

      await actAndWait(() => jest.advanceTimersByTimeAsync(60_000));
      expect(getReplies).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps all 146 valid V2EX replies when one later-page row is malformed', async () => {
    const prefix = replyRange(1, 100);
    const partialReplies = replyRange(101, 146);
    const { topic, detail } = v2exOpeningPage(prefix, 147);
    const getReplies = jest.fn<TestGetReplies>(async () => v2exLastPage(partialReplies, 147, 'partial'));
    const hook = await renderPagedTopic(detail, getReplies, topic);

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
      const prefix = replyRange(1, 100);
      const { topic, detail } = v2exOpeningPage(prefix, 147, '<p>V2EX body</p>');
      const getReplies = jest.fn<TestGetReplies>(async () => {
        throw new Error('V2EX 回复总数已变化，无法确认完整集合');
      });
      const hook = await renderPagedTopic(detail, getReplies, topic);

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
      const topic = { ...siteTopic('v2ex'), replyCount: 2 };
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
      const hook = await renderPagedTopic(detail, getReplies, topic);

      await waitForReplies(hook, [recovered]);
      expect(getReplies).toHaveBeenCalledTimes(1);
      expect(hook.result.current.controller.repliesLoading).toBe(false);

      await actAndWait(() => jest.advanceTimersByTimeAsync(60_000));
      expect(getReplies).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('publishes the latest of two overlapping reply refreshes (TOPIC-03)', async () => {
    const { topic, detail } = v2exOpeningPage(replyRange(1, 100), 147);
    const page = Promise.withResolvers<RepliesResponse>();
    const getReplies = jest.fn<TestGetReplies>(() => page.promise);
    let appActive = true;
    const hook = await renderTopicController({
      topic,
      readGateway: replyPageGateway(detail, getReplies),
      getAppActive: () => appActive
    });
    const updated = { ...detail.replies[0], contentHtml: '<p>refreshed</p>' };
    const result = {
      items: [updated, ...detail.replies.slice(1)],
      currentPage: 1,
      hasMore: true,
      nextPage: 2,
      totalCount: 147
    };
    try {
      await waitForReplies(hook, detail.replies);
      const refresh = () => hook.result.current.controller.refreshTopicReplies();
      const first = await actStart(refresh);
      await waitForState(() => expect(getReplies).toHaveBeenCalledTimes(1));
      // The refresh button is available again after the app regains focus.
      appActive = false;
      await hook.rerender(undefined);
      appActive = true;
      await hook.rerender(undefined);
      const second = await actStart(refresh);
      const outcomes = Promise.all([first.pending, second.pending]);
      await actResolveAndWait(page, () => outcomes, result);
      expect(await outcomes).toEqual(['stale', 'completed']);
      await waitForReplies(hook, result.items);
      expect(hook.result.current.controller.repliesError).toBeNull();
    } finally {
      page.resolve(result);
      await hook.unmount();
    }
  });

  it('refreshes the V2EX opening and visible window after loading a later page and keeps both on failure', async () => {
    const replies = replyRange(1, 147);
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

    await actAndWait(() =>
      expect(
        hook.result.current.controller.refreshFromMenu('replies', { floor: 127, commentId: 227, offset: 11 })
      ).resolves.toBe('failed')
    );
    expect(hook.result.current.controller.topicReplies).toEqual(replies);
    expect(hook.result.current.controller.repliesError?.message).toBe('offline');
    await actAndWait(() => expect(hook.result.current.controller.retryReplies()).resolves.toBe('completed'));
    expect(getReplies.mock.calls.map(([request]) => request.position)).toEqual([
      { kind: 'start' },
      { kind: 'start' },
      { kind: 'cursor', page: 2, offset: null }
    ]);
    await waitForReplies(hook, replies.slice(100));
    expect(hook.result.current.controller.readingEntry.location).toMatchObject({
      kind: 'reply',
      target: { commentId: 227 }
    });
    expect(hook.result.current.controller.topicDetail?.contentHtml).toBe(detail.contentHtml);
    expect(hook.result.current.controller.repliesError).toBeNull();
    expect(hook.result.current.controller.replyPreviousCursor).toEqual({ kind: 'cursor', page: 1, offset: null });
    expect(hook.result.current.controller.replyNextCursor).toBeUndefined();
    await hook.unmount();
    const reopened = await renderTopicController({ readGateway: { getTopic, getReplies }, topic });
    await waitForState(() => expect(reopened.result.current.controller.topicReplies).toHaveLength(100));
    expect(reopened.result.current.controller.topicReplies[0].contentHtml).toBe('<p>fresh</p>');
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
      expect(hook.result.current.controller.requestLocation({ kind: 'reply', target: { floor: 35 } })).resolves.toBe(
        'window-ready'
      )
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
    expect(hook.result.current.controller.replyNextCursor).toEqual({ kind: 'cursor', page: 8, offset: null });
    expect(hook.result.current.controller.replyPreviousCursor).toBeUndefined();
    expect(getTopic).toHaveBeenCalledTimes(1);
  });

  it('keeps an explicit full refresh on the refreshed V2EX page window', async () => {
    const prefix = [replyAt(1)];
    const refreshed = [{ ...replyAt(1), contentHtml: '<p>refreshed first reply</p>' }];
    const topic = { ...siteTopic('v2ex'), replyCount: 2 };
    const detail: TopicDetail = {
      ...firstDetail,
      ...topic,
      replies: prefix,
      replyCompleteness: 'partial',
      replyHasMore: true,
      replyNextPage: null
    };
    const getTopic = jest
      .fn<TestGetTopic>()
      .mockResolvedValueOnce(detail)
      .mockResolvedValueOnce({ ...detail, replies: refreshed });
    const getReplies = jest.fn<TestGetReplies>();
    const hook = await renderTopicController({ readGateway: { getTopic, getReplies }, topic });

    await waitForReplies(hook, prefix);
    expect(getTopic).toHaveBeenCalledTimes(1);
    expect(getReplies).not.toHaveBeenCalled();

    await actAndWait(() => expect(hook.result.current.controller.refreshWholeTopic()).resolves.toBe('completed'));

    expect(getTopic).toHaveBeenCalledTimes(2);
    expect(getReplies).not.toHaveBeenCalled();
    await waitForReplies(hook, refreshed);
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
    const hook = await renderPagedTopic(detail, getReplies);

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

  it('aborts an adjacent page when its only route unmounts (TOPIC-03)', async () => {
    const page = Promise.withResolvers<RepliesResponse>();
    const getReplies = jest.fn<TestGetReplies>(() => page.promise);
    const hook = await renderPagedTopic(pagedFirstDetail(30, 10), getReplies);
    await waitForReplies(hook, [firstReply]);
    const { pending } = await actStart(() => hook.result.current.controller.loadMoreReplies());
    await waitForState(() => expect(getReplies).toHaveBeenCalledTimes(1));
    await hook.unmount();
    expect(getReplies.mock.calls[0][0].signal?.aborted).toBe(true);
    await actResolveAndWait(page, () => pending, tenReplyPage([replyAt(20)], { current: 2, next: null }));
    expect(await pending).toBe('stale');
  });

  it('preserves loaded pages and cursor when the next reply page fails', async () => {
    const detail = { ...firstDetail, replyHasMore: true, replyNextPage: 2, replyNextOffset: 1 };
    const getReplies = jest.fn<TestGetReplies>(async () => {
      throw new Error('offline');
    });
    const hook = await renderPagedTopic(detail, getReplies);

    const cursor = { kind: 'cursor', page: 2, offset: 1 };
    await waitForState(() => expect(hook.result.current.controller.replyNextCursor).toEqual(cursor));
    await actAndWait(() => hook.result.current.controller.loadMoreReplies());

    expect(hook.result.current.controller.topicReplies).toEqual([firstReply]);
    expect(hook.result.current.controller.replyNextCursor).toEqual(cursor);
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

      const cursor = { kind: 'cursor', page: source === 'yaohuo' ? 2 : 1, offset: 10 };
      await waitForState(() => expect(hook.result.current.controller.replyNextCursor).toEqual(cursor));
      await actAndWait(() => hook.result.current.controller.loadMoreReplies());
      await waitFor(() => expect(hook.result.current.controller.replyEndError?.message).toBe('ordinary edge failure'));
      await actAndWait(() => expect(hook.result.current.controller.retryReplies('end')).resolves.toBe('completed'));

      expect(getTopic).toHaveBeenCalledTimes(1);
      expect(getReplies.mock.calls.map(([request]) => [request.position, request.replyCount])).toEqual([
        [cursor, 20],
        [cursor, 20]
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
    const hook = await renderPagedTopic(detail, getReplies);

    await waitForState(() => expect(hook.result.current.controller.replyNextCursor).toBeDefined());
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

    const { pending: retryPromise } = await actStart(() => hook.result.current.controller.retryReplies('start'));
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
