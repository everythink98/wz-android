import {
  firstTopic,
  firstReply,
  firstDetail,
  siteTopic,
  type TestGetTopic,
  type TestGetReplies,
  type TestGetReply,
  type TestReadGateway,
  createAliceReadingRuntime,
  lastReplyPage,
  renderTopicController,
  waitForTopicDetail,
  expectStableQuotesAfterRerender,
  setupTopicReads
} from './topicReadFixture';
import { describe, expect, it, jest } from '@jest/globals';
import { act, waitFor } from '@testing-library/react-native';
import { waitForState, actResolveAndWait, actAndWait } from '../../helpers/actAndWait';
import { appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { useTopicController } from '@/features/topic/useTopicController';
import type { ReadRecovery } from '@/platform/query/readRecovery';
import { LinuxDoCloudflareError } from '@/platform/network/cloudflareChallenge';
import { type ReadGateway } from '@/sources/readGateway';
import * as quotedPosts from '@/domain/forum/quotedPosts';
import type { Reply, Topic, TopicDetail } from '@/domain/forum/models';
import { prepareReplyContent } from '@/domain/forum/topicContentSplit';
import { createTestReply } from '../../helpers/topicFixtures';
import { expectNoCalls } from '../checks';

function singleReplyGateway(detail: TopicDetail, getReply: TestGetReply): TestReadGateway {
  return { getTopic: jest.fn<TestGetTopic>(async () => detail), getReply };
}

async function openLinuxDoQuote(
  getReply: TestGetReply,
  showLinuxDoVerification?: Parameters<typeof useTopicController>[0]['showLinuxDoVerification']
) {
  const linuxTopic = siteTopic('linuxdo');
  const linuxDetail = { ...firstDetail, ...linuxTopic };
  const hook = await renderTopicController({
    showLinuxDoVerification,
    topic: linuxTopic,
    readGateway: singleReplyGateway(linuxDetail, getReply)
  });

  await actAndWait(() => hook.result.current.controller.openTopic(linuxTopic));
  await waitForTopicDetail(hook, linuxDetail);
  await actAndWait(() =>
    hook.result.current.controller.toggleTopicBodyQuote({
      instanceKey: 'topic:1:linuxdo:1:2',
      reference: { source: 'linuxdo', topicId: '1', postNumber: 2 }
    })
  );
  return hook;
}

describe('topic quote reads', () => {
  setupTopicReads();

  it('keeps a loaded quoted post stable across an unrelated rerender', async () => {
    const quoted: Reply = createTestReply(2, 'carol', '<p>quoted</p>');
    const getReply = jest.fn<TestGetReply>(async () => quoted);
    const hook = await openLinuxDoQuote(getReply);
    await waitForState(() => expect(hook.result.current.controller.loadedQuotedReplies['linuxdo:1:2']).toEqual(quoted));
    await expectStableQuotesAfterRerender(hook);
    expect(getReply).toHaveBeenCalledTimes(1);
  });

  it('only prefetches currently visible quote authors after an account change', async () => {
    let epochs = initialForumSessionEpochs;
    let active = true;
    const topic = siteTopic('linuxdo');
    const detail = { ...firstDetail, ...topic };
    const getReply = jest.fn<TestGetReply>(async ({ floor }) => createTestReply(floor, '昵称', '<p>正文</p>'));
    const hook = await renderTopicController({
      topic,
      getActive: () => active,
      getSessionEpochs: () => epochs,
      readGateway: {
        getTopic: jest.fn<TestGetTopic>(async () => {
          if (epochs.linuxdo === 1) throw new Error('主题不可见');
          return detail;
        }),
        getReply
      }
    });
    const readAuthor = (postNumber: number) =>
      hook.result.current.controller.toggleTopicBodyQuote({
        instanceKey: 'author:linuxdo:200:' + postNumber,
        prefetch: 'author',
        reference: { source: 'linuxdo', topicId: '200', postNumber }
      });
    await waitForTopicDetail(hook, detail);
    const earlierViewport = hook.result.current.controller.toggleTopicBodyQuote;
    await act(async () => {
      for (const floor of [2, 3, 4]) await readAuthor(floor);
    });
    await waitFor(() => expect(Object.keys(hook.result.current.controller.loadedQuotedReplies)).toHaveLength(3));
    active = false;
    await hook.rerender(undefined);
    epochs = { ...epochs, linuxdo: epochs.linuxdo + 1 };
    await hook.rerender(undefined);
    active = true;
    await hook.rerender(undefined);
    await waitFor(() => expect(hook.result.current.controller.topicError).toBeTruthy());
    expect(getReply).toHaveBeenCalledTimes(3);
    expect(hook.result.current.controller.loadedQuotedReplies).toEqual({});
    epochs = { ...epochs, linuxdo: epochs.linuxdo + 1 };
    await hook.rerender(undefined);
    await waitForTopicDetail(hook, detail);
    await act(() => readAuthor(4));
    await waitFor(() =>
      expect(Object.keys(hook.result.current.controller.loadedQuotedReplies)).toEqual(['linuxdo:200:4'])
    );
    await actAndWait(() =>
      earlierViewport({
        instanceKey: 'author:linuxdo:200:5',
        prefetch: 'author',
        reference: { source: 'linuxdo', topicId: '200', postNumber: 5 }
      })
    );
    expect(Object.keys(hook.result.current.controller.loadedQuotedReplies)).toEqual(['linuxdo:200:4']);
    expect(getReply).toHaveBeenCalledTimes(4);
  });

  it('keeps a nickname-only floor out of image previews until the reader opens its quote', async () => {
    const linuxTopic = siteTopic('linuxdo');
    const linuxDetail = { ...firstDetail, ...linuxTopic };
    const reference = { source: 'linuxdo' as const, topicId: '200', postNumber: 7 };
    const referenceKey = 'linuxdo:200:7';
    const quoted: Reply = createTestReply(7, '昵称', '<img src="https://img.example/foreign.png">');
    const getReply = jest.fn<TestGetReply>(async () => quoted);
    const hook = await renderTopicController({
      topic: linuxTopic,
      readGateway: singleReplyGateway(linuxDetail, getReply)
    });
    await waitForTopicDetail(hook, linuxDetail);
    await act(() =>
      hook.result.current.controller.toggleTopicBodyQuote({
        instanceKey: 'author:' + referenceKey,
        prefetch: 'author',
        reference
      })
    );
    await waitForState(() => expect(hook.result.current.controller.loadedQuotedReplies[referenceKey]).toEqual(quoted));
    expect(hook.result.current.controller.authorOnlyQuotedReferences?.has(referenceKey)).toBe(true);
    const openQuote = () =>
      hook.result.current.controller.toggleTopicBodyQuote({ instanceKey: 'reply:1:' + referenceKey, reference });
    await act(openQuote);
    expect(hook.result.current.controller.authorOnlyQuotedReferences?.has(referenceKey)).toBeFalsy();
    await act(openQuote);
    expect(hook.result.current.controller.authorOnlyQuotedReferences?.has(referenceKey)).toBeFalsy();
    expect(getReply).toHaveBeenCalledTimes(1);
  });

  it('prefetches an accepted answer without expanding a quote or notifying', async () => {
    const solvedTopic: Topic = {
      ...firstTopic,
      source: 'linuxdo',
      id: '206',
      url: 'https://linux.do/t/topic/206'
    };
    const solvedDetail: TopicDetail = {
      ...firstDetail,
      ...solvedTopic,
      acceptedAnswerFloor: 9,
      replies: [],
      solved: true
    };
    const acceptedReply: Reply = {
      acceptedAnswer: true,
      author: 'bob',
      commentId: 99,
      contentHtml: '<p>解决方案</p>',
      createdAt: '2026-07-20T00:01:00.000Z',
      floor: 9
    };
    const notify = jest.fn();
    const getReply = jest.fn<TestGetReply>(async () => acceptedReply);
    const hook = await renderTopicController({
      notify,
      topic: solvedTopic,
      readGateway: {
        getTopic: jest.fn<TestGetTopic>(async () => solvedDetail),
        getReplies: jest.fn<TestGetReplies>(async () => ({
          items: [],
          completeness: 'partial',
          currentPage: 1,
          hasMore: false,
          nextPage: null
        })),
        getReply
      }
    });
    const instanceKey = 'accepted-answer:linuxdo:206:9';

    await actAndWait(() => hook.result.current.controller.openTopic(solvedTopic));
    await waitForTopicDetail(hook, solvedDetail);
    notify.mockClear();
    await actAndWait(() =>
      hook.result.current.controller.toggleTopicBodyQuote({
        instanceKey,
        prefetch: 'accepted-answer',
        reference: { source: 'linuxdo', topicId: '206', postNumber: 9 }
      })
    );

    await waitForState(() =>
      expect(hook.result.current.controller.loadedQuotedReplies['linuxdo:206:9']).toEqual(acceptedReply)
    );
    expect(getReply).toHaveBeenCalledTimes(1);
    expect(hook.result.current.session.state.expandedQuotes[instanceKey]).toBeUndefined();
    expect(notify).not.toHaveBeenCalled();
  });

  it('keeps a failed accepted-answer prefetch silent', async () => {
    const solvedTopic: Topic = {
      ...firstTopic,
      source: 'linuxdo',
      id: '207',
      url: 'https://linux.do/t/topic/207'
    };
    const solvedDetail: TopicDetail = {
      ...firstDetail,
      ...solvedTopic,
      replies: [],
      replyCompleteness: 'complete',
      replyCount: 0,
      replyHasMore: false,
      solved: true
    };
    const notify = jest.fn();
    const showLinuxDoVerification = jest.fn<(message?: string, recovery?: ReadRecovery) => void>();
    const getReply = jest.fn<TestGetReply>(async () => {
      throw new LinuxDoCloudflareError();
    });
    const hook = await renderTopicController({
      notify,
      showLinuxDoVerification,
      topic: solvedTopic,
      readGateway: singleReplyGateway(solvedDetail, getReply)
    });
    const instanceKey = 'accepted-answer:linuxdo:207:9';

    await actAndWait(() => hook.result.current.controller.openTopic(solvedTopic));
    await waitForTopicDetail(hook, solvedDetail);
    notify.mockClear();
    await actAndWait(() =>
      hook.result.current.controller.toggleTopicBodyQuote({
        instanceKey,
        prefetch: 'accepted-answer',
        reference: { source: 'linuxdo', topicId: '207', postNumber: 9 }
      })
    );
    await waitFor(() => expect(getReply).toHaveBeenCalledTimes(1));
    await actAndWait(() => Promise.resolve());

    expect(hook.result.current.session.state.expandedQuotes[instanceKey]).toBeUndefined();
    expectNoCalls({ notify, showLinuxDoVerification });
  });

  it.each([
    ['without a local post', false, 2],
    ['with a paged local post', true, 1]
  ] as [string, boolean, number][])(
    'recovers a failed prefetch interactively %s',
    async (_case, withLocalPost, expectedCalls) => {
      const solvedTopic: Topic = {
        ...firstTopic,
        source: 'linuxdo',
        id: '208',
        url: 'https://linux.do/t/topic/208'
      };
      const solvedDetail: TopicDetail = {
        ...firstDetail,
        ...solvedTopic,
        replies: [],
        replyCompleteness: 'complete',
        replyCount: 0,
        replyHasMore: false,
        solved: true
      };
      const acceptedReply: Reply = {
        acceptedAnswer: true,
        author: 'bob',
        commentId: 100,
        contentHtml: '<p>恢复后的解决方案</p>',
        createdAt: '2026-07-20T00:01:00.000Z',
        floor: 9
      };
      const notify = jest.fn();
      let replyAttempt = 0;
      const getReply = jest.fn<TestGetReply>(async () => {
        replyAttempt += 1;
        if (replyAttempt === 1) {
          throw new Error('prefetch failed');
        }
        return prepareReplyContent(acceptedReply, 'linuxdo', 'quoted-reply');
      });
      const hook = await renderTopicController({
        notify,
        topic: solvedTopic,
        readGateway: singleReplyGateway(solvedDetail, getReply)
      });
      const reference = { source: 'linuxdo' as const, topicId: '208', postNumber: 9 };
      const acceptedInstanceKey = 'accepted-answer:linuxdo:208:9';
      const quoteInstanceKey = 'topic:208:linuxdo:208:9';

      await actAndWait(() => hook.result.current.controller.openTopic(solvedTopic));
      await waitForTopicDetail(hook, solvedDetail);
      notify.mockClear();
      await actAndWait(() =>
        hook.result.current.controller.toggleTopicBodyQuote({
          instanceKey: acceptedInstanceKey,
          prefetch: 'accepted-answer',
          reference
        })
      );
      await waitFor(() => expect(getReply).toHaveBeenCalledTimes(1));

      await actAndWait(() =>
        hook.result.current.controller.toggleTopicBodyQuote({
          instanceKey: quoteInstanceKey,
          quotedPost: withLocalPost ? acceptedReply : undefined,
          reference
        })
      );

      await waitFor(() =>
        expect(hook.result.current.controller.loadedQuotedReplies['linuxdo:208:9']).toMatchObject({
          ...acceptedReply,
          preparedContent: { contentHtml: acceptedReply.contentHtml }
        })
      );
      await actAndWait(() => new Promise((resolve) => setTimeout(resolve, 0)));
      expect(getReply).toHaveBeenCalledTimes(expectedCalls);
      expect(hook.result.current.session.state.expandedQuotes[quoteInstanceKey]).toBe(true);
      expect(notify).not.toHaveBeenCalled();
    }
  );

  it('preserves background reads and cancels only its Topic detail, replies, and quotes when leaving the route', async () => {
    let active = true;
    let appActive = true;
    let detailSignal: AbortSignal | undefined;
    let repliesSignal: AbortSignal | undefined;
    let quoteSignal: AbortSignal | undefined;
    let unrelatedSignal: AbortSignal | undefined;
    const getTopic = jest
      .fn<TestGetTopic>()
      .mockResolvedValueOnce(firstDetail)
      .mockImplementationOnce(
        async ({ signal }) =>
          new Promise<TopicDetail>((_resolve, reject) => {
            detailSignal = signal;
            signal?.addEventListener('abort', () => reject(new Error('detail canceled')), { once: true });
          })
      );
    const getReplies = jest.fn<TestGetReplies>(
      async ({ signal }) =>
        new Promise((_resolve, reject) => {
          repliesSignal = signal;
          signal?.addEventListener('abort', () => reject(new Error('replies canceled')), { once: true });
        })
    );
    const getReply = jest.fn<TestGetReply>(
      async ({ signal }) =>
        new Promise((_resolve, reject) => {
          quoteSignal = signal;
          signal?.addEventListener('abort', () => reject(new Error('quote canceled')), { once: true });
        })
    );
    const hook = await renderTopicController({
      getActive: () => active,
      getAppActive: () => appActive,
      readGateway: { getReply, getReplies, getTopic }
    });

    await actAndWait(() => hook.result.current.controller.openTopic(firstTopic));
    await waitForTopicDetail(hook, firstDetail);
    await act(async () => {
      await hook.result.current.controller.toggleTopicBodyQuote({
        instanceKey: 'topic:1:linuxdo:1:2',
        reference: { source: 'linuxdo', topicId: '1', postNumber: 2 }
      });
      void hook.result.current.controller.refreshWholeTopic();
      void hook.result.current.controller.refreshTopicReplies();
    });
    await waitFor(() => {
      expect(detailSignal).toBeDefined();
      expect(repliesSignal).toBeDefined();
      expect(quoteSignal).toBeDefined();
    });

    const unrelatedKey = forumQueryKeys.topic({
      source: 'nodeseek',
      topicId: '99',
      scope: initialForumSessionEpochs
    });
    void appQueryClient
      .query({
        queryKey: unrelatedKey,
        queryFn: ({ signal }) =>
          new Promise((_resolve, reject) => {
            unrelatedSignal = signal;
            signal.addEventListener('abort', () => reject(new Error('unrelated cleanup')), { once: true });
          })
      })
      .catch(() => undefined);
    await waitFor(() => expect(unrelatedSignal).toBeDefined());

    appActive = false;
    await hook.rerender(undefined);
    expect(detailSignal?.aborted).toBe(false);
    expect(repliesSignal?.aborted).toBe(false);
    expect(quoteSignal?.aborted).toBe(false);

    active = false;
    await hook.rerender(undefined);

    expect(detailSignal?.aborted).toBe(true);
    expect(repliesSignal?.aborted).toBe(true);
    expect(quoteSignal?.aborted).toBe(true);
    expect(unrelatedSignal?.aborted).toBe(false);
    await appQueryClient.cancelQueries({ queryKey: unrelatedKey, exact: true });
  });

  it('keeps an explicit refresh running when another route for the same topic loses focus', async () => {
    let focused = true;
    const topic = siteTopic('linuxdo');
    const detail = { ...firstDetail, ...topic };
    const updated = { ...detail, contentHtml: '<p>Updated opening</p>' };
    const pending = Promise.withResolvers<TopicDetail>();
    const reading = createAliceReadingRuntime();
    const getTopic = jest.fn<TestGetTopic>().mockResolvedValue(detail);
    const getTopicReading = jest.fn<ReadGateway['getTopicReading']>().mockResolvedValue({
      topicId: topic.id,
      lastReadPostNumber: 0,
      highestPostNumber: 0
    });
    const getReplies = jest.fn<TestGetReplies>().mockResolvedValue(lastReplyPage([], 1));
    const readGateway = { reading, getTopic, getTopicReading, getReplies };
    const first = await renderTopicController({ topic, getActive: () => focused, readGateway });
    await waitFor(() => expect(first.result.current.controller.readingEntry.ready).toBe(true));
    const second = await renderTopicController({ topic, readGateway });
    try {
      await waitFor(() => expect(second.result.current.controller.readingEntry.ready).toBe(true));
      let signal: AbortSignal | undefined;
      getTopic.mockImplementationOnce((request) => {
        signal = request.signal;
        return pending.promise;
      });
      await act(() => void second.result.current.controller.refreshWholeTopic());
      await waitFor(() => expect(signal).toBeDefined());

      focused = false;
      await first.rerender(undefined);
      expect(signal?.aborted).toBe(false);
      await act(() => pending.resolve(updated));
      await waitFor(() => expect(second.result.current.controller.topicDetail?.contentHtml).toBe(updated.contentHtml));
    } finally {
      await act(() => pending.resolve(updated));
      await second.unmount();
      await first.unmount();
      reading.dispose();
    }
  });

  it('preserves a shared quote read when another topic loses focus', async () => {
    let focused = true;
    const reference = { source: 'linuxdo' as const, topicId: '2679944', postNumber: 2 };
    const quoted: Reply = createTestReply(2, 'carol', '<p>quoted</p>');
    const pending = Promise.withResolvers<Reply>();
    const getReply = jest.fn<TestGetReply>(() => pending.promise);
    const linuxTopic = siteTopic('linuxdo');
    const child = { ...linuxTopic, id: '2', url: 'https://linux.do/t/2' };
    const getTopic = jest.fn<TestGetTopic>(async ({ id }) => ({
      ...firstDetail,
      ...(id === child.id ? child : linuxTopic)
    }));
    const first = await renderTopicController({
      getActive: () => focused,
      topic: linuxTopic,
      readGateway: { getTopic, getReply }
    });
    const second = await renderTopicController({ topic: child, readGateway: { getTopic, getReply } });
    try {
      await actAndWait(() => first.result.current.controller.toggleTopicBodyQuote({ instanceKey: 'first', reference }));
      await waitFor(() => expect(getReply).toHaveBeenCalledTimes(1));
      await actAndWait(() =>
        second.result.current.controller.toggleTopicBodyQuote({ instanceKey: 'second', reference })
      );
      expect(getReply).toHaveBeenCalledTimes(1);
      const signal = getReply.mock.calls[0][0].signal;
      focused = false;
      await first.rerender(undefined);
      expect(signal?.aborted).toBe(false);
      await act(() => pending.resolve(quoted));
      await waitFor(() =>
        expect(second.result.current.controller.loadedQuotedReplies['linuxdo:2679944:2']?.author).toBe('carol')
      );
    } finally {
      await act(() => pending.resolve(quoted));
      await second.unmount();
      await first.unmount();
    }
  });

  it('looks through replies only to recover an expanded quote missing its request', async () => {
    const topic = siteTopic('linuxdo');
    const reference = { source: 'linuxdo' as const, topicId: '100', postNumber: 7 };
    const restored = { ...reference, postNumber: 9 };
    const replies = Array.from({ length: 1000 }, (_, index) => ({
      ...firstReply,
      floor: index + 2,
      commentId: index + 10,
      ...(index === 0 ? { quotedPosts: [{ reference }, { reference: restored }, { reference: restored }] } : {})
    }));
    const detail = { ...firstDetail, ...topic, replyCount: replies.length, replies };
    const getReply = jest.fn<TestGetReply>(async ({ floor }) => ({ ...firstReply, floor }));
    const readQuotes = jest.spyOn(quotedPosts, 'quotedPostsForSource');
    try {
      const hook = await renderTopicController({ topic, readGateway: { getTopic: async () => detail, getReply } });
      await waitForState(() => expect(hook.result.current.controller.topicReplies).toHaveLength(replies.length));
      await act(() => hook.result.current.controller.toggleReplyQuote({ replyKey: 'comment:10', reference }));
      await waitForState(() =>
        expect(hook.result.current.controller.loadedQuotedReplies['linuxdo:100:7']).toBeDefined()
      );
      expect(readQuotes).not.toHaveBeenCalled();

      await act(() =>
        hook.result.current.session.commands.quotes.changeExpanded('reply:comment:10:linuxdo:100:9:occurrence-1', true)
      );
      await waitForState(() =>
        expect(hook.result.current.controller.loadedQuotedReplies['linuxdo:100:9']).toBeDefined()
      );
      expect(getReply.mock.calls.map(([request]) => request.floor)).toEqual([7, 9]);
    } finally {
      readQuotes.mockRestore();
    }
  });

  it('deduplicates cross-topic reply quotes by their complete reference', async () => {
    const linuxTopic = siteTopic('linuxdo');
    const linuxDetail = { ...firstDetail, ...linuxTopic };
    const quoted: Reply = createTestReply(2, 'carol', '<p>quoted</p>');
    const pending = Promise.withResolvers<Reply>();
    const getReply = jest.fn<TestGetReply>(async () => pending.promise);
    const hook = await renderTopicController({
      topic: linuxTopic,
      readGateway: singleReplyGateway(linuxDetail, getReply)
    });
    const reference = { source: 'linuxdo' as const, topicId: '2679944', postNumber: 2 };

    await actAndWait(() => hook.result.current.controller.openTopic(linuxTopic));
    await waitForTopicDetail(hook, linuxDetail);
    await actAndWait(() =>
      Promise.all([
        hook.result.current.controller.toggleReplyQuote({ replyKey: 'comment:30', reference }),
        hook.result.current.controller.toggleReplyQuote({ replyKey: 'comment:80', reference })
      ])
    );
    await waitFor(() => expect(getReply).toHaveBeenCalledTimes(1));
    expect(getReply).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'linuxdo',
        id: '2679944',
        floor: 2
      }),
      expect.any(Object)
    );
    await actResolveAndWait(pending, () => pending.promise, quoted);

    await waitForState(() =>
      expect(hook.result.current.controller.loadedQuotedReplies['linuxdo:2679944:2']).toEqual(quoted)
    );
    expect(hook.result.current.session.state.expandedQuotes).toMatchObject({
      'reply:comment:30:linuxdo:2679944:2': true,
      'reply:comment:80:linuxdo:2679944:2': true
    });
    expect(getReply).toHaveBeenCalledTimes(1);
  });

  it('reuses a cached target opening post when expanding its quote', async () => {
    const linuxTopic = { ...firstTopic, source: 'linuxdo' as const, url: 'https://linux.do/t/topic/2685882' };
    const linuxDetail = { ...firstDetail, ...linuxTopic };
    const cachedTarget: TopicDetail = {
      source: 'linuxdo',
      id: '342888',
      title: '盘点 L 站的徽章',
      author: 'Jenhy',
      authorAvatar: 'https://cdn.ldstatic.com/avatar.png',
      url: 'https://linux.do/t/topic/342888',
      createdAt: '2026-02-17T00:00:00.000Z',
      replyCount: 0,
      contentHtml: '<p>已访问主题的完整正文</p>',
      replies: []
    };
    const networkReply: Reply = createTestReply(1, 'network', '<p>不应重复请求</p>');
    const getReply = jest.fn<TestGetReply>(async () => networkReply);
    const targetTopicKey = forumQueryKeys.topic({
      source: 'linuxdo',
      topicId: cachedTarget.id,
      readPlanScope: 'authenticated:0',
      scope: initialForumSessionEpochs
    });
    appQueryClient.setQueryData(targetTopicKey, cachedTarget);
    const hook = await renderTopicController({
      topic: linuxTopic,
      readGateway: singleReplyGateway(linuxDetail, getReply)
    });
    const reference = { source: 'linuxdo' as const, topicId: cachedTarget.id, postNumber: 1 };

    await actAndWait(() => hook.result.current.controller.openTopic(linuxTopic));
    await waitForTopicDetail(hook, linuxDetail);
    await actAndWait(() => hook.result.current.controller.toggleReplyQuote({ replyKey: 'comment:22', reference }));

    await waitForState(() =>
      expect(hook.result.current.controller.loadedQuotedReplies['linuxdo:342888:1']).toMatchObject({
        author: 'Jenhy',
        authorAvatar: cachedTarget.authorAvatar,
        contentHtml: cachedTarget.contentHtml,
        floor: 1
      })
    );
    expect(hook.result.current.session.state.expandedQuotes['reply:comment:22:linuxdo:342888:1']).toBe(true);
    expect(getReply).not.toHaveBeenCalled();
  });

  it('keeps the parent quote state while a child Topic route opens', async () => {
    const parentTopic: Topic = {
      ...firstTopic,
      source: 'linuxdo',
      id: '2685882',
      url: 'https://linux.do/t/topic/2685882'
    };
    const reference = { source: 'linuxdo' as const, topicId: '342888', postNumber: 2 };
    const quotingReply: Reply = {
      ...firstReply,
      commentId: 44,
      floor: 2,
      quotedPosts: [{ reference }]
    };
    const parentDetail: TopicDetail = { ...firstDetail, ...parentTopic, replies: [quotingReply] };
    const targetTopic: Topic = {
      ...parentTopic,
      id: reference.topicId,
      title: 'Target',
      url: 'https://linux.do/t/topic/342888'
    };
    const quoted: Reply = createTestReply(reference.postNumber, 'quoted', '<p>cached complete quote</p>');
    const getReply = jest.fn<TestGetReply>(async () => quoted);
    const onOpenTopic = jest.fn();
    const hook = await renderTopicController({
      onOpenTopic,
      topic: parentTopic,
      readGateway: singleReplyGateway(parentDetail, getReply)
    });

    await actAndWait(() => hook.result.current.controller.openTopic(parentTopic));
    await waitForTopicDetail(hook, parentDetail);
    await actAndWait(() =>
      hook.result.current.controller.toggleReplyQuote({
        replyKey: 'comment:44',
        reference
      })
    );
    await waitForState(() =>
      expect(hook.result.current.controller.loadedQuotedReplies['linuxdo:342888:2']).toEqual(quoted)
    );
    await actAndWait(() => hook.result.current.controller.openTopic(targetTopic));

    await waitForTopicDetail(hook, parentDetail);
    await waitForState(() =>
      expect(hook.result.current.controller.loadedQuotedReplies['linuxdo:342888:2']).toEqual(quoted)
    );
    expect(hook.result.current.session.state.expandedQuotes['reply:comment:44:linuxdo:342888:2']).toBe(true);
    expect(onOpenTopic).toHaveBeenCalledWith(targetTopic);
    expect(getReply).toHaveBeenCalledTimes(1);
  });

  it('only retries and prompts for a failed manual quote while a reference is expanded', async () => {
    let focused = true;
    const linuxTopic = siteTopic('linuxdo');
    const linuxDetail = { ...firstDetail, ...linuxTopic };
    const quote = {
      instanceKey: 'topic:1:linuxdo:2:9',
      reference: { source: 'linuxdo' as const, topicId: '2', postNumber: 9 }
    };
    const notify = jest.fn();
    const showLinuxDoVerification = jest.fn<(message?: string, recovery?: ReadRecovery) => void>();
    const getReply = jest
      .fn<TestGetReply>()
      .mockRejectedValueOnce(new Error('引用读取失败'))
      .mockRejectedValue(new LinuxDoCloudflareError());
    const hook = await renderTopicController({
      getActive: () => focused,
      notify,
      showLinuxDoVerification,
      topic: linuxTopic,
      readGateway: { getTopic: async () => linuxDetail, getReply }
    });
    await waitForTopicDetail(hook, linuxDetail);
    const toggle = async () => {
      await actAndWait(() => hook.result.current.controller.toggleTopicBodyQuote(quote));
    };
    await toggle();
    await waitFor(() => expect(notify).toHaveBeenCalledWith('引用读取失败'));
    await toggle();
    expect(hook.result.current.session.state.expandedQuotes[quote.instanceKey]).toBeFalsy();

    focused = false;
    await act(() => hook.rerender(undefined));
    focused = true;
    await act(() => hook.rerender(undefined));
    expect(getReply).toHaveBeenCalledTimes(1);
    expect(showLinuxDoVerification).not.toHaveBeenCalled();

    await toggle();
    await waitFor(() => expect(showLinuxDoVerification).toHaveBeenCalledTimes(1));
    const recovery = showLinuxDoVerification.mock.calls[0]?.[1];
    expect(recovery?.isCurrent?.()).toBe(true);
    await toggle();
    expect(recovery?.isCurrent?.()).toBe(false);
    await expect(recovery?.resume()).resolves.toBe('stale');
    expect(getReply).toHaveBeenCalledTimes(2);
  });

  it('reports an ordinary exact-quote recovery failure', async () => {
    const getReply = jest
      .fn<TestGetReply>()
      .mockRejectedValueOnce(new LinuxDoCloudflareError())
      .mockRejectedValueOnce(new LinuxDoCloudflareError())
      .mockRejectedValueOnce(new Error('引用恢复网络失败'));
    const showLinuxDoVerification = jest.fn<(message?: string, recovery?: ReadRecovery) => void>();
    await openLinuxDoQuote(getReply, showLinuxDoVerification);
    await waitFor(() => expect(showLinuxDoVerification).toHaveBeenCalledTimes(1));
    const recovery = showLinuxDoVerification.mock.calls[0]?.[1];

    await actAndWait(() => expect(recovery?.resume()).resolves.toBe('verification-required'));
    expect(showLinuxDoVerification).toHaveBeenCalledTimes(1);
    await actAndWait(() => expect(recovery?.resume()).resolves.toBe('failed'));
    expect(showLinuxDoVerification).toHaveBeenCalledTimes(1);
    expect(getReply).toHaveBeenCalledTimes(3);
  });
});
