import { queryPlan } from '../../helpers/readPlans';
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
  setupTopicReads
} from './topicReadFixture';
import { describe, expect, it, jest } from '@jest/globals';
import { act, waitFor } from '@testing-library/react-native';
import { waitForState, actStart, actResolveAndWait, actAndWait } from '../../helpers/actAndWait';
import { appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { commitReplyDeletion, commitReplyEdit } from '@/features/topic/model/topicReplyViews';
import type { RequestReadVerification } from '@/forum/readRecovery';
import { LinuxDoCloudflareError } from '@/platform/network/cloudflareChallenge';
import { type ReadGateway } from '@/sources/readGateway';
import {
  quotedPostReferenceKey,
  topicQuotedPostInstanceKey,
  replyQuotedPostInstanceKey
} from '@/domain/forum/quotedPosts';
import { replyKey } from '@/domain/forum/feed';
import type { Reply, Topic, TopicDetail } from '@/domain/forum/models';
import { prepareReplyContent } from '@/domain/forum/topicContentSplit';
import { createTestReply } from '../../helpers/topicFixtures';
import { expectNoCalls } from '../checks';

function singleReplyGateway(detail: TopicDetail, getReply: TestGetReply): TestReadGateway {
  return { getTopic: jest.fn<TestGetTopic>(async () => detail), getReply };
}

function acceptedAnswer(commentId: number, contentHtml: string): Reply {
  return { ...firstReply, acceptedAnswer: true, commentId, contentHtml, floor: 9 };
}

async function prefetchAnswer(
  topicId: string,
  getReply: TestGetReply,
  {
    detail = { replyCompleteness: 'complete', replyCount: 0, replyHasMore: false },
    getReplies,
    requestReadVerification
  }: {
    detail?: Partial<TopicDetail>;
    getReplies?: TestGetReplies;
    requestReadVerification?: RequestReadVerification;
  } = {}
) {
  const topic: Topic = { ...firstTopic, source: 'linuxdo', id: topicId, url: 'https://linux.do/t/topic/' + topicId };
  const solved: TopicDetail = { ...firstDetail, ...topic, replies: [], solved: true, ...detail };
  const notify = jest.fn();
  const readGateway = singleReplyGateway(solved, getReply);
  if (getReplies) readGateway.getReplies = getReplies;
  const hook = await renderTopicController({ topic, notify, readGateway, requestReadVerification });
  const instanceKey = 'accepted-answer';
  const reference = { source: 'linuxdo' as const, topicId, postNumber: 9 };
  await waitForTopicDetail(hook, solved);
  notify.mockClear();
  await actAndWait(() =>
    hook.result.current.controller.toggleTopicBodyQuote({ instanceKey, prefetch: 'accepted-answer', reference })
  );
  return { hook, notify, instanceKey, reference };
}
const secondPost = { source: 'linuxdo', topicId: '1', postNumber: 2 } as const;
async function openLinuxDoQuote(getReply: TestGetReply, requestReadVerification?: RequestReadVerification) {
  const linuxTopic = siteTopic('linuxdo');
  const linuxDetail = { ...firstDetail, ...linuxTopic };
  const hook = await renderTopicController({
    requestReadVerification,
    topic: linuxTopic,
    readGateway: singleReplyGateway(linuxDetail, getReply)
  });

  await waitForTopicDetail(hook, linuxDetail);
  await actAndWait(() =>
    hook.result.current.controller.toggleTopicBodyQuote({
      instanceKey: topicQuotedPostInstanceKey('1', secondPost),
      reference: secondPost
    })
  );
  return hook;
}

describe('topic quote reads', () => {
  setupTopicReads();

  it('opens a delayed quote with the latest confirmed body and its own reactions (WRITE-02)', async () => {
    const old = { ...createTestReply(2, 'carol', '<p>old</p>'), commentId: 101, likeCount: 9 };
    const response = Promise.withResolvers<Reply>();
    const getReply = jest.fn<TestGetReply>(() => response.promise);
    const hook = await openLinuxDoQuote(getReply);
    await waitFor(() => expect(getReply).toHaveBeenCalledTimes(1));
    const plan = queryPlan('linuxdo', 'reply', 'authenticated:0');
    const scope = {
      detailKey: hook.result.current.controller.topicQueryKey,
      repliesReadPlanScope: plan.cacheScope,
      quotedReplyKey: forumQueryKeys.reply(plan, '1', 2)
    };
    await act(async () => {
      response.resolve({ ...old, quotedPosts: [], polls: [] });
      for (const contentMarkdown of ['first', 'second']) {
        const reply = { ...old, contentMarkdown, contentHtml: '<p>' + contentMarkdown + '</p>', likeCount: 1 };
        commitReplyEdit(appQueryClient, scope, { submitted: reply, reply }, () => true);
      }
    });
    const key = quotedPostReferenceKey(secondPost);
    await waitFor(() => expect(hook.result.current.controller.loadedQuotedReplies[key]).toBeDefined());
    expect(hook.result.current.controller.loadedQuotedReplies[key]).toEqual({
      ...old,
      contentMarkdown: 'second',
      contentHtml: '<p>second</p>'
    });
    expect(getReply).toHaveBeenCalledTimes(1);
  });

  it('clears an expanded quote without leaving a spinner or starting another read after deletion (WRITE-02)', async () => {
    const quoted = { ...createTestReply(2, 'carol', '<p>quoted</p>'), commentId: 101 };
    const getReply = jest.fn<TestGetReply>(async () => quoted);
    const hook = await openLinuxDoQuote(getReply);
    await waitForState(() =>
      expect(hook.result.current.controller.loadedQuotedReplies[quotedPostReferenceKey(secondPost)]).toEqual(quoted)
    );
    const plan = queryPlan('linuxdo', 'reply', 'authenticated:0');
    const detailKey = forumQueryKeys.topic(queryPlan('linuxdo', 'topic', plan.cacheScope), '1');
    const scope = {
      detailKey,
      repliesKey: forumQueryKeys.replies(detailKey, 'oldest', plan.cacheScope),
      repliesReadPlanScope: plan.cacheScope,
      quotedReplyKey: forumQueryKeys.reply(plan, '1', 2)
    };
    expect(appQueryClient.getQueryData(scope.quotedReplyKey)).toEqual(quoted);
    await actAndWait(() =>
      commitReplyDeletion(appQueryClient, scope, {
        target: { kind: 'comment-id', commentId: 101 },
        countAtSend: undefined
      })
    );
    await waitForState(() => expect(hook.result.current.controller.loadedQuotedReplies).toEqual({}));
    expect(hook.result.current.controller.loadingQuotedFloors).toEqual({});
    expect(getReply).toHaveBeenCalledTimes(1);
  });

  it.each(['manual', 'accepted-answer'] as const)(
    'retains a %s quote on a child visit but discards it on an account change',
    async (mode) => {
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
          getReply,
          getTopic: async () => {
            if (epochs.linuxdo === 1) throw new Error('主题不可见');
            return detail;
          }
        }
      });
      await waitForTopicDetail(hook, detail);
      const topicId = mode === 'manual' ? '200' : topic.id;
      const reference = { source: 'linuxdo' as const, topicId, postNumber: 9 };
      const key = quotedPostReferenceKey(reference);
      const request = {
        instanceKey: mode === 'manual' ? topicQuotedPostInstanceKey(topic.id, reference) : 'answer',
        prefetch: mode === 'manual' ? undefined : mode,
        reference
      };
      const load = () => hook.result.current.controller.toggleTopicBodyQuote(request);
      await actAndWait(load);
      await waitFor(() => expect(hook.result.current.controller.loadedQuotedReplies[key]).toBeDefined());
      active = false;
      await hook.rerender(undefined);
      active = true;
      await hook.rerender(undefined);
      expect(hook.result.current.controller.loadedQuotedReplies[key]).toBeDefined();
      if (mode === 'manual') expect(hook.result.current.controller.expandedQuotes[request.instanceKey]).toBe(true);
      const previous = hook.result.current.controller.toggleTopicBodyQuote;
      active = false;
      await hook.rerender(undefined);
      epochs = { ...epochs, linuxdo: 1 };
      await hook.rerender(undefined);
      active = true;
      await hook.rerender(undefined);
      await waitFor(() => expect(hook.result.current.controller.topicError).toBeTruthy());
      expect(hook.result.current.controller.expandedQuotes).toEqual({});
      expect(hook.result.current.controller.loadedQuotedReplies).toEqual({});
      await expect(load()).resolves.toBe('stale');
      expect(getReply).toHaveBeenCalledTimes(1);
      epochs = { ...epochs, linuxdo: 2 };
      await hook.rerender(undefined);
      await waitForTopicDetail(hook, detail);
      await expect(previous(request)).resolves.toBe('stale');
      expect(getReply).toHaveBeenCalledTimes(1);
      await actAndWait(load);
      await waitFor(() => expect(hook.result.current.controller.loadedQuotedReplies[key]).toBeDefined());
      expect(getReply.mock.calls.map(([, context]) => context?.plan?.cacheScope)).toEqual([
        'authenticated:0',
        'authenticated:2'
      ]);
    }
  );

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
    const author = (postNumber: number) => ({ source: 'linuxdo' as const, topicId: '200', postNumber });
    await waitForTopicDetail(hook, detail);
    const earlierViewport = hook.result.current.controller.showVisibleQuoteAuthors;
    const earlierToggle = hook.result.current.controller.toggleReplyQuote;
    await act(() => {
      expect(earlierViewport([2, 3, 4].map(author))).toBe(true);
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
    await act(() => {
      expect(hook.result.current.controller.showVisibleQuoteAuthors([author(4)])).toBe(true);
    });
    await waitFor(() =>
      expect(Object.keys(hook.result.current.controller.loadedQuotedReplies)).toEqual([
        quotedPostReferenceKey(author(4))
      ])
    );
    expect(earlierViewport([author(5)])).toBe(false);
    await actAndWait(() =>
      earlierToggle({
        replyKey: 'comment:10',
        reference: author(3),
        quotedReply: createTestReply(3, '甲', '<p>甲</p>')
      })
    );
    expect(Object.keys(hook.result.current.controller.loadedQuotedReplies)).toEqual([
      quotedPostReferenceKey(author(4))
    ]);
    expect(getReply).toHaveBeenCalledTimes(4);
  });

  it('releases offscreen authors, keeps opened quotes and answers, and reuses cached authors on return', async () => {
    const topic = siteTopic('linuxdo');
    const detail = { ...firstDetail, ...topic, acceptedAnswerFloor: 9 };
    const getReply = jest.fn<TestGetReply>(async ({ floor }) => createTestReply(floor, '昵称', '<p>正文</p>'));
    const hook = await renderTopicController({ topic, readGateway: singleReplyGateway(detail, getReply) });
    await waitForTopicDetail(hook, detail);
    const reference = (postNumber: number) => ({ source: 'linuxdo' as const, topicId: topic.id, postNumber });
    const visible = (...floors: number[]) =>
      act(() => {
        expect(hook.result.current.controller.showVisibleQuoteAuthors(floors.map(reference))).toBe(true);
      });
    const plan = queryPlan('linuxdo', 'reply', 'authenticated:0');
    const key = (floor: number) => forumQueryKeys.reply(plan, topic.id, floor);
    const observers = (floor: number) =>
      appQueryClient
        .getQueryCache()
        .find({ queryKey: key(floor) })
        ?.getObserversCount();
    const toggle = () =>
      hook.result.current.controller.toggleTopicBodyQuote({ instanceKey: 'open', reference: reference(3) });
    await visible(2, 2, 3);
    await waitFor(() => expect(Object.keys(hook.result.current.controller.loadedQuotedReplies)).toHaveLength(2));
    await actAndWait(toggle);
    await actAndWait(() =>
      hook.result.current.controller.toggleTopicBodyQuote({
        instanceKey: 'answer',
        reference: reference(9),
        prefetch: 'accepted-answer'
      })
    );
    await visible(4);
    await waitFor(() =>
      expect(new Set(Object.keys(hook.result.current.controller.loadedQuotedReplies))).toEqual(
        new Set([3, 4, 9].map(reference).map(quotedPostReferenceKey))
      )
    );
    expect([2, 3, 4, 9].map(observers)).toEqual([0, 1, 1, 1]);
    expect(appQueryClient.getQueryData(key(2))).toMatchObject({ floor: 2 });
    await actAndWait(toggle);
    await visible();
    expect([2, 3, 4, 9].map(observers)).toEqual([0, 0, 0, 1]);
    await visible(2, 2);
    await waitFor(() =>
      expect(hook.result.current.controller.loadedQuotedReplies[quotedPostReferenceKey(reference(2))]).toBeDefined()
    );
    expect([2, 3, 4, 9].map(observers)).toEqual([1, 0, 0, 1]);
    expect(getReply.mock.calls.map(([request]) => request.floor).sort()).toEqual([2, 3, 4, 9]);
  });

  it('keeps a nickname-only floor out of image previews until the reader opens its quote', async () => {
    const linuxTopic = siteTopic('linuxdo');
    const linuxDetail = { ...firstDetail, ...linuxTopic };
    const reference = { source: 'linuxdo' as const, topicId: '200', postNumber: 7 };
    const referenceKey = quotedPostReferenceKey(reference);
    const quoted: Reply = createTestReply(7, '昵称', '<img src="https://img.example/foreign.png">');
    const getReply = jest.fn<TestGetReply>(async () => quoted);
    const hook = await renderTopicController({
      topic: linuxTopic,
      readGateway: singleReplyGateway(linuxDetail, getReply)
    });
    await waitForTopicDetail(hook, linuxDetail);
    await act(() => {
      expect(hook.result.current.controller.showVisibleQuoteAuthors([reference])).toBe(true);
    });
    await waitForState(() => expect(hook.result.current.controller.loadedQuotedReplies[referenceKey]).toEqual(quoted));
    expect(hook.result.current.controller.authorOnlyQuotedReferences?.has(referenceKey)).toBe(true);
    const openQuote = () => hook.result.current.controller.toggleTopicBodyQuote({ instanceKey: 'opening', reference });
    await act(openQuote);
    expect(hook.result.current.controller.authorOnlyQuotedReferences?.has(referenceKey)).toBeFalsy();
    await act(openQuote);
    expect(hook.result.current.controller.authorOnlyQuotedReferences?.has(referenceKey)).toBeFalsy();
    expect(getReply).toHaveBeenCalledTimes(1);
  });

  it('prefetches an accepted answer without expanding a quote or notifying', async () => {
    const acceptedReply = acceptedAnswer(99, '<p>解决方案</p>');
    const getReply = jest.fn<TestGetReply>(async () => acceptedReply);
    const { hook, notify, instanceKey, reference } = await prefetchAnswer('206', getReply, {
      detail: { acceptedAnswerFloor: 9 },
      getReplies: jest.fn<TestGetReplies>(async () => ({ ...lastReplyPage([], 1), completeness: 'partial' }))
    });

    await waitForState(() =>
      expect(hook.result.current.controller.loadedQuotedReplies[quotedPostReferenceKey(reference)]).toEqual(
        acceptedReply
      )
    );
    expect(getReply).toHaveBeenCalledTimes(1);
    expect(hook.result.current.controller.expandedQuotes[instanceKey]).toBeUndefined();
    expect(notify).not.toHaveBeenCalled();
  });

  it('keeps a failed accepted-answer prefetch silent', async () => {
    const requestReadVerification = jest.fn<RequestReadVerification>().mockResolvedValue(true);
    const getReply = jest.fn<TestGetReply>(async () => {
      throw new LinuxDoCloudflareError();
    });
    const { hook, notify, instanceKey } = await prefetchAnswer('207', getReply, { requestReadVerification });
    await waitFor(() => expect(getReply).toHaveBeenCalledTimes(1));
    await actAndWait(() => Promise.resolve());

    expect(hook.result.current.controller.expandedQuotes[instanceKey]).toBeUndefined();
    expectNoCalls({ notify, requestReadVerification });
  });

  it.each([
    ['without a local post', false, 2],
    ['with a paged local post', true, 1]
  ] as [string, boolean, number][])(
    'recovers a failed prefetch interactively %s',
    async (_case, withLocalPost, expectedCalls) => {
      const acceptedReply = acceptedAnswer(100, '<p>恢复后的解决方案</p>');
      let replyAttempt = 0;
      const getReply = jest.fn<TestGetReply>(async () => {
        replyAttempt += 1;
        if (replyAttempt === 1) {
          throw new Error('prefetch failed');
        }
        return prepareReplyContent(acceptedReply, 'linuxdo', 'quoted-reply');
      });
      const { hook, notify, reference } = await prefetchAnswer('208', getReply);
      const quoteInstanceKey = topicQuotedPostInstanceKey('208', reference);
      await waitFor(() => expect(getReply).toHaveBeenCalledTimes(1));

      await actAndWait(() =>
        hook.result.current.controller.toggleTopicBodyQuote({
          instanceKey: quoteInstanceKey,
          quotedPost: withLocalPost ? acceptedReply : undefined,
          reference
        })
      );

      await waitFor(() =>
        expect(hook.result.current.controller.loadedQuotedReplies[quotedPostReferenceKey(reference)]).toMatchObject({
          ...acceptedReply,
          preparedContent: { contentHtml: acceptedReply.contentHtml }
        })
      );
      await actAndWait(() => new Promise((resolve) => setTimeout(resolve, 0)));
      expect(getReply).toHaveBeenCalledTimes(expectedCalls);
      expect(hook.result.current.controller.expandedQuotes[quoteInstanceKey]).toBe(true);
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

    await waitForTopicDetail(hook, firstDetail);
    await act(async () => {
      await hook.result.current.controller.toggleTopicBodyQuote({
        instanceKey: topicQuotedPostInstanceKey('1', secondPost),
        reference: secondPost
      });
      void hook.result.current.controller.refreshWholeTopic();
      void hook.result.current.controller.refreshTopicReplies();
    });
    await waitFor(() => {
      expect(detailSignal).toBeDefined();
      expect(repliesSignal).toBeDefined();
      expect(quoteSignal).toBeDefined();
    });

    const unrelatedKey = forumQueryKeys.topic(queryPlan('nodeseek', 'topic'), '99');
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
    const firstPage = { ...firstDetail, ...linuxTopic };
    const secondPage = { ...firstDetail, ...child };
    const getTopic = jest.fn<TestGetTopic>(async ({ id }) => (id === child.id ? secondPage : firstPage));
    const first = await renderTopicController({
      getActive: () => focused,
      topic: linuxTopic,
      readGateway: { getTopic, getReply }
    });
    const second = await renderTopicController({ topic: child, readGateway: { getTopic, getReply } });
    try {
      await waitForTopicDetail(first, firstPage);
      await waitForTopicDetail(second, secondPage);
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
        expect(second.result.current.controller.loadedQuotedReplies[quotedPostReferenceKey(reference)]?.author).toBe(
          'carol'
        )
      );
    } finally {
      await act(() => pending.resolve(quoted));
      await second.unmount();
      await first.unmount();
    }
  });

  it('opens the second occurrence independently while another target is already open', async () => {
    const topic = siteTopic('linuxdo');
    const reference = { source: 'linuxdo' as const, topicId: '100', postNumber: 7 };
    const restored = { ...reference, postNumber: 9 };
    const replies = [
      {
        ...firstReply,
        floor: 2,
        commentId: 10,
        quotedPosts: [{ reference }, { reference: restored }, { reference: restored }]
      }
    ];
    const detail = { ...firstDetail, ...topic, replyCount: replies.length, replies };
    const getReply = jest.fn<TestGetReply>(async ({ floor }) => ({ ...firstReply, floor }));
    const key = replyKey(replies[0]);
    const hook = await renderTopicController({ topic, readGateway: { getTopic: async () => detail, getReply } });
    await waitForState(() => expect(hook.result.current.controller.topicReplies).toHaveLength(replies.length));
    await act(() => hook.result.current.controller.toggleReplyQuote({ replyKey: key, reference }));
    await waitForState(() =>
      expect(hook.result.current.controller.loadedQuotedReplies[quotedPostReferenceKey(reference)]).toBeDefined()
    );

    await act(() =>
      hook.result.current.controller.toggleReplyQuote({ replyKey: key, reference: restored, occurrence: 1 })
    );
    await waitForState(() =>
      expect(hook.result.current.controller.loadedQuotedReplies[quotedPostReferenceKey(restored)]).toBeDefined()
    );
    expect(hook.result.current.controller.expandedQuotes[replyQuotedPostInstanceKey(key, restored, 1)]).toBe(true);
    expect(hook.result.current.controller.expandedQuotes[replyQuotedPostInstanceKey(key, restored)]).toBeUndefined();
    expect(getReply.mock.calls.map(([request]) => request.floor)).toEqual([7, 9]);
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
      expect(hook.result.current.controller.loadedQuotedReplies[quotedPostReferenceKey(reference)]).toEqual(quoted)
    );
    expect(hook.result.current.controller.expandedQuotes).toMatchObject({
      [replyQuotedPostInstanceKey('comment:30', reference)]: true,
      [replyQuotedPostInstanceKey('comment:80', reference)]: true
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
    const targetTopicKey = forumQueryKeys.topic(queryPlan('linuxdo', 'topic', 'authenticated:0'), cachedTarget.id);
    appQueryClient.setQueryData(targetTopicKey, cachedTarget);
    const hook = await renderTopicController({
      topic: linuxTopic,
      readGateway: singleReplyGateway(linuxDetail, getReply)
    });
    const reference = { source: 'linuxdo' as const, topicId: cachedTarget.id, postNumber: 1 };

    await waitForTopicDetail(hook, linuxDetail);
    await actAndWait(() => hook.result.current.controller.toggleReplyQuote({ replyKey: 'comment:22', reference }));

    await waitForState(() =>
      expect(hook.result.current.controller.loadedQuotedReplies[quotedPostReferenceKey(reference)]).toMatchObject({
        author: 'Jenhy',
        authorAvatar: cachedTarget.authorAvatar,
        contentHtml: cachedTarget.contentHtml,
        floor: 1
      })
    );
    expect(hook.result.current.controller.expandedQuotes[replyQuotedPostInstanceKey('comment:22', reference)]).toBe(
      true
    );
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

    await waitForTopicDetail(hook, parentDetail);
    await actAndWait(() =>
      hook.result.current.controller.toggleReplyQuote({
        replyKey: replyKey(quotingReply),
        reference
      })
    );
    await waitForState(() =>
      expect(hook.result.current.controller.loadedQuotedReplies[quotedPostReferenceKey(reference)]).toEqual(quoted)
    );
    await actAndWait(() => hook.result.current.controller.openTopic(targetTopic));

    await waitForTopicDetail(hook, parentDetail);
    await waitForState(() =>
      expect(hook.result.current.controller.loadedQuotedReplies[quotedPostReferenceKey(reference)]).toEqual(quoted)
    );
    expect(
      hook.result.current.controller.expandedQuotes[replyQuotedPostInstanceKey(replyKey(quotingReply), reference)]
    ).toBe(true);
    expect(onOpenTopic).toHaveBeenCalledWith(targetTopic);
    expect(getReply).toHaveBeenCalledTimes(1);
  });

  it('only retries and prompts for a failed manual quote while a reference is expanded', async () => {
    let focused = true;
    const linuxTopic = siteTopic('linuxdo');
    const linuxDetail = { ...firstDetail, ...linuxTopic };
    const reference = { source: 'linuxdo', topicId: '2', postNumber: 9 } as const;
    const quote = { instanceKey: topicQuotedPostInstanceKey(linuxTopic.id, reference), reference };
    const notify = jest.fn();
    const requestReadVerification = jest.fn<RequestReadVerification>().mockResolvedValue(true);
    const getReply = jest
      .fn<TestGetReply>()
      .mockRejectedValueOnce(new Error('引用读取失败'))
      .mockRejectedValue(new LinuxDoCloudflareError());
    const hook = await renderTopicController({
      getActive: () => focused,
      notify,
      requestReadVerification,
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
    expect(hook.result.current.controller.expandedQuotes[quote.instanceKey]).toBeFalsy();

    focused = false;
    await act(() => hook.rerender(undefined));
    focused = true;
    await act(() => hook.rerender(undefined));
    expect(getReply).toHaveBeenCalledTimes(1);
    expect(requestReadVerification).not.toHaveBeenCalled();

    await toggle();
    await waitFor(() => expect(requestReadVerification).toHaveBeenCalledTimes(1));
    const [site, , recovery] = requestReadVerification.mock.calls[0];
    expect(site).toBe('linuxdo');
    expect(recovery.isCurrent()).toBe(true);
    await toggle();
    expect(recovery?.isCurrent?.()).toBe(false);
    await expect(recovery?.resume()).resolves.toBe('stale');
    expect(getReply).toHaveBeenCalledTimes(2);
    await toggle();
    await waitForState(() => expect(requestReadVerification).toHaveBeenCalledTimes(2));
    await expect(recovery?.resume()).resolves.toBe('stale');
    expect(getReply).toHaveBeenCalledTimes(3);
  });

  it('does not retry a failed collapsed quote on author scroll-back before an explicit reopen', async () => {
    const topic = siteTopic('linuxdo');
    const detail = { ...firstDetail, ...topic };
    const reference = { source: 'linuxdo' as const, topicId: '200', postNumber: 7 };
    const quote = { instanceKey: topicQuotedPostInstanceKey(topic.id, reference), reference };
    const reply = createTestReply(7, '昵称', '<p>正文</p>');
    const getReply = jest.fn<TestGetReply>().mockRejectedValueOnce(new Error('引用读取失败')).mockResolvedValue(reply);
    const notify = jest.fn();
    const hook = await renderTopicController({ topic, notify, readGateway: singleReplyGateway(detail, getReply) });
    await waitForTopicDetail(hook, detail);
    const toggle = () => actAndWait(() => hook.result.current.controller.toggleTopicBodyQuote(quote));
    const visible = (show: boolean) =>
      act(() => {
        hook.result.current.controller.showVisibleQuoteAuthors(show ? [reference] : []);
      });
    await toggle();
    await waitFor(() => expect(notify).toHaveBeenCalledWith('引用读取失败'));
    await toggle();
    await visible(true);
    await visible(false);
    await visible(true);
    expect(getReply).toHaveBeenCalledTimes(1);
    await toggle();
    await waitFor(() =>
      expect(hook.result.current.controller.loadedQuotedReplies[quotedPostReferenceKey(reference)]).toEqual(reply)
    );
    expect(getReply).toHaveBeenCalledTimes(2);
  });

  it('discards a quote returned after verification was canceled (ACCOUNT-02)', async () => {
    const page = Promise.withResolvers<Reply>();
    const getReply = jest
      .fn<TestGetReply>()
      .mockRejectedValueOnce(new LinuxDoCloudflareError())
      .mockReturnValueOnce(page.promise);
    const verify = jest.fn<RequestReadVerification>().mockResolvedValue(true);
    const hook = await openLinuxDoQuote(getReply, verify);
    await waitForState(() => expect(verify).toHaveBeenCalledTimes(1));
    const gate = new AbortController();
    const [site, , recovery] = verify.mock.calls[0];
    expect(site).toBe('linuxdo');
    const { pending } = await actStart(() => recovery.resume(gate.signal));
    await waitForState(() => expect(getReply).toHaveBeenCalledTimes(2));
    await act(() => gate.abort());
    await actResolveAndWait(page, () => pending, createTestReply(2, '甲', '<p>迟到</p>'));
    expect(await pending).toBe('stale');
    expect(getReply.mock.calls[1][0].signal?.aborted).toBe(true);
    expect(hook.result.current.controller.loadedQuotedReplies).toEqual({});
  });

  it('keeps a confirmed edit when a delayed quote tap carries the old row (WRITE-02)', async () => {
    const topic = siteTopic('linuxdo');
    const getReply = jest.fn<TestGetReply>();
    const hook = await renderTopicController({
      topic,
      readGateway: singleReplyGateway({ ...firstDetail, ...topic }, getReply)
    });
    await waitForTopicDetail(hook, { ...firstDetail, ...topic });
    const toggle = hook.result.current.controller.toggleReplyQuote;
    const reference = { source: 'linuxdo' as const, topicId: '2', postNumber: 9 };
    const old = { ...createTestReply(9, '甲', '<p>旧</p>'), commentId: 109 };
    const edited = { ...old, contentHtml: '<p>新</p>', contentMarkdown: '新' };
    const plan = queryPlan('linuxdo', 'reply', 'authenticated:0');
    const detailKey = forumQueryKeys.topic(queryPlan('linuxdo', 'topic', plan.cacheScope), '2');
    const quotedReplyKey = forumQueryKeys.reply(plan, '2', 9);
    const scope = { detailKey, repliesReadPlanScope: plan.cacheScope, quotedReplyKey };
    appQueryClient.setQueryData(quotedReplyKey, old);
    expect(commitReplyEdit(appQueryClient, scope, { submitted: edited, reply: edited }, () => true)).toBe(true);
    await actAndWait(() => toggle({ replyKey: 'comment:10', reference, quotedReply: old }));
    expect(hook.result.current.controller.loadedQuotedReplies[quotedPostReferenceKey(reference)]?.contentHtml).toBe(
      edited.contentHtml
    );
    expect(appQueryClient.getQueryData<Reply>(quotedReplyKey)?.contentHtml).toBe(edited.contentHtml);
  });

  it('reports an ordinary exact-quote recovery failure', async () => {
    const getReply = jest
      .fn<TestGetReply>()
      .mockRejectedValueOnce(new LinuxDoCloudflareError())
      .mockRejectedValueOnce(new LinuxDoCloudflareError())
      .mockRejectedValueOnce(new Error('引用恢复网络失败'));
    const requestReadVerification = jest.fn<RequestReadVerification>().mockResolvedValue(true);
    await openLinuxDoQuote(getReply, requestReadVerification);
    await waitFor(() => expect(requestReadVerification).toHaveBeenCalledTimes(1));
    const [site, , recovery] = requestReadVerification.mock.calls[0];
    expect(site).toBe('linuxdo');

    await actAndWait(() => expect(recovery?.resume()).resolves.toBe('verification-required'));
    expect(requestReadVerification).toHaveBeenCalledTimes(1);
    await actAndWait(() => expect(recovery?.resume()).resolves.toBe('failed'));
    expect(requestReadVerification).toHaveBeenCalledTimes(1);
    expect(getReply).toHaveBeenCalledTimes(3);
  });
});
