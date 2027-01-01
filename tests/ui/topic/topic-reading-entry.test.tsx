import { queryPlan } from '../../helpers/readPlans';
import {
  firstTopic,
  siteTopic,
  firstReply,
  firstDetail,
  replyAt,
  type TestGetTopic,
  type TestGetReplies,
  createAliceReadingRuntime,
  lastReplyPage,
  renderTopicController,
  waitForReplies,
  setupTopicReads
} from './topicReadFixture';
import { describe, expect, it, jest } from '@jest/globals';
import { act, renderHook, waitFor } from '@testing-library/react-native';
import { waitForState, actStart, actResolveAndWait, actAndWait } from '../../helpers/actAndWait';
import { appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { useTopicController } from '@/features/topic/useTopicController';
import {
  useTopicLocationRequest,
  useTopicReplyView,
  type LocationRecovery
} from '@/features/topic/useTopicLocationRequest';
import { createEmptyReaderState, projectReaderCommand } from '@/domain/reader/readerRecordState';
import { type ReadGateway } from '@/sources/readGateway';
import { parseForumTopicLink } from '@/domain/forum/links';
import type { RepliesResponse, Reply, TopicLocationTarget, TopicDetail } from '@/domain/forum/models';
import { createDiscourseReadingRuntime } from '../../../src/sources/discourseReadingRuntime';
import { RequestCanceledError } from '@/platform/network/request';
import { expectCalledOnce, expectNoCalls } from '../checks';

function observedReadingWindow(reading: ReturnType<typeof createAliceReadingRuntime>, lastReadPostNumber = 180) {
  const topic = siteTopic('linuxdo');
  reading.observe([{ topicId: '1', lastReadPostNumber, highestPostNumber: 200 }], reading.startRequest());
  return { ...firstDetail, ...topic, replies: [], replyCount: 199 };
}

function pendingVisit(
  reading: ReturnType<typeof createAliceReadingRuntime>,
  registration: Promise<void>,
  snapshot: { topicId: string; lastReadPostNumber: number; highestPostNumber: number }
) {
  return jest.fn<ReadGateway['getTopicReading']>(async () => {
    const request = reading.startRequest();
    await registration;
    reading.observe([snapshot], request);
    return snapshot;
  });
}
describe('topic reading entry', () => {
  setupTopicReads();

  it('keeps an unfocused location dormant and ignores the previous focus recovery for the same floor', async () => {
    const attempts: LocationRecovery[] = [];
    let focused = false;
    const hook = await renderHook(() =>
      useTopicLocationRequest({
        active: focused,
        focused,
        session: useTopicReplyView(),
        input: { scope: 'read' },
        ownsVisit: () => focused,
        detail: firstDetail,
        replies: firstDetail.replies,
        firstWindowReady: true,
        choose: () => ({ location: { kind: 'reply', target: { floor: 20 } }, waitFor: 'window' }),
        async load(_, recovery) {
          attempts.push(recovery);
          return 'verification-required';
        }
      })
    );
    expect(attempts).toHaveLength(0);
    focused = true;
    await hook.rerender(undefined);
    expect(attempts).toHaveLength(1);
    focused = false;
    await hook.rerender(undefined);
    focused = true;
    await hook.rerender(undefined);
    expect(attempts).toHaveLength(2);
    await act(() => attempts[0].settle('completed'));
    expect(hook.result.current.entry.canResolveTarget).toBe(false);
    await act(() => attempts[1].settle('completed'));
    expect(hook.result.current.entry.canResolveTarget).toBe(true);
    await act(() => hook.result.current.entry.onViewportConfirmed());
    expect(hook.result.current.target).toBeUndefined();
  });

  it.each([
    ['hidden', { hidden: true }, true],
    ['system action', { systemAction: true }, false],
    ['whisper', { postType: 4 }, true],
    ['floor conflict', { replyLocationConflict: 'floor' }, false],
    ['identity conflict', { replyLocationConflict: 'identity' }, true]
  ] as [string, Partial<Reply>, boolean][])(
    'resumes past an exact %s match without redirecting explicit jumps',
    async (_label, patch, cached) => {
      const reading = createAliceReadingRuntime();
      const topic = observedReadingWindow(reading, 9);
      const replies = [replyAt(9), { ...replyAt(10), ...patch }, replyAt(11)];
      const detail: TopicDetail = cached ? { ...topic, replies, replyCompleteness: 'complete' } : topic;
      const getReplies = jest.fn<TestGetReplies>(async () => lastReplyPage(replies, 1));
      const hook = await renderTopicController({
        topic,
        readGateway: { reading, getTopic: async () => detail, getReplies }
      });
      try {
        await waitForState(() =>
          expect(hook.result.current.controller.readingEntry.targetReplyKey).toBe('comment:111')
        );
        expect(getReplies).toHaveBeenCalledTimes(cached ? 0 : 1);
        if (patch.replyLocationConflict === 'identity') return;
        const target = patch.replyLocationConflict === 'floor' ? { commentId: 110 } : { floor: 10 };
        await actAndWait(() => hook.result.current.controller.requestLocation({ kind: 'reply', target }));
        expect(hook.result.current.controller.readingEntry.targetReplyKey).toBe('comment:110');
        expect(getReplies).toHaveBeenCalledTimes(cached ? 0 : 1);
      } finally {
        await hook.unmount();
        reading.dispose();
      }
    }
  );

  it.each([true, false])(
    'keeps private conversations outside new reading and resume behavior (known before entry: %s)',
    async (known) => {
      const link = parseForumTopicLink('https://linux.do/t/1')!;
      const privateTopic = { ...firstTopic, source: link.source, url: link.url, isPrivateMessage: true };
      const topic = known ? privateTopic : link;
      let library = createEmptyReaderState();
      const commit = jest.fn<Parameters<typeof useTopicController>[0]['commitReaderData']>((command) => {
        library = projectReaderCommand(library, command);
      });
      let account = 'alice';
      let epoch = 1;
      const getSessionEpochs = () => ({ ...initialForumSessionEpochs, linuxdo: epoch });
      const reading = createDiscourseReadingRuntime({
        onVerificationRequired: () => undefined,
        queryClient: appQueryClient,
        scope: () => account,
        send: async () => undefined
      });
      reading.observe([{ topicId: '1', lastReadPostNumber: 100, highestPostNumber: 200 }], reading.startRequest());
      let finish!: (detail: TopicDetail) => void;
      const getTopic = jest.fn<TestGetTopic>(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          })
      );
      const getTopicReading = jest.fn<ReadGateway['getTopicReading']>();
      const getReplies = jest.fn<TestGetReplies>(async () => lastReplyPage([{ ...firstReply, floor: 2 }], 1));
      const hook = await renderTopicController({
        topic,
        getSessionEpochs,
        commitReaderData: commit,
        readGateway: { reading, getTopic, getTopicReading, getReplies }
      });
      expect(commit).not.toHaveBeenCalled();
      if (known) expect(getTopic.mock.calls[0][0].trackVisit).toBe(false);
      await act(async () => finish({ ...firstDetail, ...privateTopic, replies: [], replyCount: 199 }));
      await waitForState(() => expect(hook.result.current.controller.topicReplies[0]?.floor).toBe(2));
      expect(hook.result.current.controller.readingRuntime).toBeUndefined();
      expect(hook.result.current.controller.readingEntry.location).toBeUndefined();
      expect(hook.result.current.controller.readingEntry.canShowTopic).toBe(true);
      expect(getReplies.mock.calls.map(([request]) => request.position.kind)).toEqual(['start']);
      expectNoCalls({ getTopicReading, commit });
      await act(async () => hook.unmount());
      if (!known) getTopic.mockResolvedValueOnce({ ...firstDetail, ...privateTopic, replies: [], replyCount: 199 });
      const cached = await renderTopicController({
        topic: privateTopic,
        getSessionEpochs,
        commitReaderData: commit,
        readGateway: { reading, getTopic, getTopicReading, getReplies }
      });
      await waitFor(() => expect(cached.result.current.controller.topicDetail).not.toBeNull());
      expect(cached.result.current.controller.readingRuntime).toBeUndefined();
      expect(cached.result.current.controller.readingEntry.location).toBeUndefined();
      expect(getTopicReading).not.toHaveBeenCalled();
      account = 'bob';
      epoch++;
      getTopic.mockRejectedValueOnce(new Error('No access for this account'));
      await cached.rerender(undefined);
      await waitFor(() => expect(cached.result.current.controller.topicError).toBeTruthy());
      expect(cached.result.current.controller.topicDetail).toBeNull();
      expect(library.history).toEqual({});
      expect(library.favorites).toEqual({});
      await act(async () => cached.unmount());
      reading.dispose();
    }
  );

  it('records a LinuxDo entry immediately even when content fails, and does not refetch when the retained route returns', async () => {
    const topic = siteTopic('linuxdo');
    const commit = jest.fn<Parameters<typeof useTopicController>[0]['commitReaderData']>();
    let reject!: (error: Error) => void;
    let active = true;
    const getTopic = jest.fn<TestGetTopic>(
      () =>
        new Promise((_, fail) => {
          reject = fail;
        })
    );
    const send = jest.fn(async () => undefined);
    const reading = createDiscourseReadingRuntime({
      onVerificationRequired: () => undefined,
      queryClient: appQueryClient,
      scope: () => 'alice',
      send
    });
    const hook = await renderTopicController({
      topic,
      commitReaderData: commit,
      getActive: () => active,
      readGateway: { getTopic, reading }
    });
    expect(commit).toHaveBeenCalledTimes(1);
    expect(commit).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'visit', topic: { ...topic, url: 'https://linux.do/t/1' } })
    );
    await act(async () => reject(new Error('offline')));
    await waitFor(() => expect(hook.result.current.controller.topicError).toBeTruthy());
    active = false;
    await act(async () => hook.rerender(undefined));
    active = true;
    await act(async () => hook.rerender(undefined));
    expectCalledOnce({ getTopic, commit });
    expect(send).not.toHaveBeenCalled();
    reading.dispose();
  });

  it.each([
    'known floor',
    'explicit opening',
    'no reading record',
    'leaves while pending',
    'changes account while pending',
    'backgrounds after detail',
    'prefetch is revoked after detail',
    'newer reading data while pending'
  ] as const)('only adopts an authorized LinuxDo prefetch for %s', async (entry) => {
    const topic = { ...siteTopic('linuxdo'), isPrivateMessage: false };
    let account = 'alice';
    let linuxdo = 0;
    let appActive = true;
    const reading = createDiscourseReadingRuntime({
      onVerificationRequired: () => undefined,
      queryClient: appQueryClient,
      scope: () => account,
      send: async () => undefined
    });
    if (entry !== 'no reading record') {
      reading.observe([{ topicId: topic.id, lastReadPostNumber: 180, highestPostNumber: 200 }], reading.startRequest());
    }
    const detail = Promise.withResolvers<TopicDetail>();
    const centeredPage = Promise.withResolvers<RepliesResponse>();
    const fallbackPage = Promise.withResolvers<RepliesResponse>();
    const targets = [centeredPage, fallbackPage];
    const getTopic = jest.fn<TestGetTopic>(() => detail.promise);
    const getReplies = jest.fn<TestGetReplies>(({ position }) =>
      position.kind === 'target' ? targets.shift()!.promise : Promise.resolve(lastReplyPage([], 1))
    );
    const hook = await renderTopicController({
      topic,
      getAppActive: () => appActive,
      getSessionEpochs: () => ({ ...initialForumSessionEpochs, linuxdo }),
      location: entry === 'explicit opening' ? { kind: 'opening' } : undefined,
      readGateway: { reading, getTopic, getReplies }
    });
    const adoptsPrefetch =
      entry === 'known floor' || entry === 'newer reading data while pending' || entry === 'backgrounds after detail';
    const usesFallback = entry === 'prefetch is revoked after detail';
    const shouldPrefetch =
      adoptsPrefetch || usesFallback || entry === 'leaves while pending' || entry === 'changes account while pending';
    try {
      await waitForState(() => expect(getTopic).toHaveBeenCalledTimes(1));
      if (shouldPrefetch) {
        await waitForState(() => expect(getReplies).toHaveBeenCalledTimes(1));
        expect(getReplies.mock.calls[0]?.[0].position).toEqual({
          kind: 'target',
          target: { floor: 181, readingResume: true }
        });
        expect(hook.result.current.controller.topicReplies).toEqual([]);
      } else {
        expect(getReplies).not.toHaveBeenCalled();
      }
      if (entry === 'leaves while pending') {
        await hook.unmount();
        expect(getReplies.mock.calls[0]?.[0].signal?.aborted).toBe(true);
        centeredPage.resolve(lastReplyPage([{ ...firstReply, floor: 181 }], 10));
        return;
      }
      if (entry === 'changes account while pending') {
        account = 'bob';
        linuxdo = 1;
        await hook.rerender(undefined);
        await waitForState(() => expect(getTopic).toHaveBeenCalledTimes(2));
        expect(getReplies.mock.calls[0]?.[0].signal?.aborted).toBe(true);
      }
      if (entry === 'newer reading data while pending') {
        reading.observe([{ topicId: topic.id, readPostNumbers: [182] }], reading.startRequest());
      }
      await act(async () => detail.resolve({ ...firstDetail, ...topic, replyCount: 199, replies: [] }));
      if (entry === 'backgrounds after detail' || usesFallback) {
        await waitForState(() =>
          expect(hook.result.current.controller.readingEntry.location).toMatchObject({
            kind: 'reply',
            target: { floor: 181 }
          })
        );
        expect(hook.result.current.controller.readingEntry.canResolveTarget).toBe(false);
      }
      if (entry === 'backgrounds after detail') {
        appActive = false;
        await hook.rerender(undefined);
        expect(getReplies.mock.calls[0]?.[0].signal?.aborted).toBe(false);
        appActive = true;
        await hook.rerender(undefined);
      }
      if (usesFallback) {
        await actAndWait(() =>
          appQueryClient.cancelQueries({ predicate: (query) => query.queryKey.includes('entry-resume') })
        );
        await waitForState(() => expect(getReplies).toHaveBeenCalledTimes(2));
        expect(getReplies.mock.calls[0]?.[0].signal?.aborted).toBe(true);
        expect(getReplies.mock.calls[1]?.[0].position).toMatchObject({ kind: 'target', target: { floor: 181 } });
      }
      await act(async () =>
        centeredPage.resolve({
          items: [{ ...firstReply, floor: 181, contentHtml: '<p>prefetched reply</p>' }],
          currentPage: 10,
          hasMore: false,
          nextPage: null,
          reading: { topicId: topic.id, readPostNumbers: [181] }
        })
      );
      if (usesFallback) {
        expect(hook.result.current.controller.topicReplies).toEqual([]);
        expect(reading.state()[topic.id]?.readPosts).toEqual({});
        await act(async () =>
          fallbackPage.resolve(lastReplyPage([{ ...firstReply, floor: 181, contentHtml: '<p>fallback reply</p>' }], 10))
        );
      }
      if (adoptsPrefetch || usesFallback) {
        await waitForState(() =>
          expect(hook.result.current.controller.topicReplies[0]).toMatchObject({
            floor: 181,
            contentHtml: usesFallback ? '<p>fallback reply</p>' : '<p>prefetched reply</p>'
          })
        );
        expect(hook.result.current.controller.readingEntry.canResolveTarget).toBe(true);
        expect(hook.result.current.controller.readingEntry.location?.kind).toBe('reply');
        expect(getReplies).toHaveBeenCalledTimes(usesFallback ? 2 : 1);
        if (usesFallback) {
          expect(getReplies.mock.calls[1]?.[1]).not.toHaveProperty('deferReadingObservation');
          expect(reading.state()[topic.id]?.readPosts).toEqual({});
        } else {
          expect(reading.state()[topic.id]?.readPosts).toEqual(
            entry === 'newer reading data while pending' ? { 182: true } : { 181: true }
          );
        }
      } else {
        await waitFor(() => expect(hook.result.current.controller.topicDetail).not.toBeNull());
        const targetRequests = getReplies.mock.calls.filter(([request]) => request.position.kind === 'target');
        expect(targetRequests).toHaveLength(entry === 'changes account while pending' ? 1 : 0);
        expect(hook.result.current.controller.topicReplies.some((reply) => reply.floor === 181)).toBe(false);
      }
      await hook.unmount();
    } finally {
      reading.dispose();
    }
  });

  it('releases reading entry when the current route target settles as stale', async () => {
    const topic = siteTopic('linuxdo');
    const reading = createAliceReadingRuntime();
    const getReplies = jest.fn<TestGetReplies>(async () => {
      throw new RequestCanceledError();
    });
    try {
      const hook = await renderTopicController({
        topic,
        readGateway: { reading, getTopic: async () => observedReadingWindow(reading), getReplies }
      });
      await waitForState(() => expect(getReplies).toHaveBeenCalledTimes(1));
      await waitForState(() => expect(hook.result.current.controller.readingEntry.canShowTopic).toBe(true));
      expect(hook.result.current.controller.readingEntry.canResolveTarget).toBe(true);
      expect(getReplies).toHaveBeenCalledTimes(1);
      await hook.unmount();
    } finally {
      reading.dispose();
    }
  });

  it.each(['implicit', 'explicit'] as const)(
    'resumes only an unfinished %s reading target after the retained route becomes active',
    async (entry) => {
      const topic = siteTopic('linuxdo');
      const reading = createAliceReadingRuntime();
      const getTopic = jest.fn<TestGetTopic>(async () => observedReadingWindow(reading));
      const getTopicReading = jest.fn<ReadGateway['getTopicReading']>();
      const requests: { signal?: AbortSignal; finish: (page: RepliesResponse) => void }[] = [];
      const getReplies = jest.fn<TestGetReplies>(
        ({ signal }) => new Promise((finish) => requests.push({ signal, finish }))
      );
      let active = true;
      const hook = await renderTopicController({
        topic,
        getActive: () => active,
        ...(entry === 'explicit' ? { location: { kind: 'reply', target: { floor: 181 } } as TopicLocationTarget } : {}),
        readGateway: { reading, getTopic, getTopicReading, getReplies }
      });
      const target = { floor: 181, ...(entry === 'implicit' ? { readingResume: true } : {}) };
      const page: RepliesResponse = lastReplyPage([{ ...firstReply, floor: 181 }], 10);
      await waitForState(() => expect(getReplies).toHaveBeenCalledTimes(1));
      expect(hook.result.current.controller.readingEntry.location).toEqual({ kind: 'reply', target });
      expect(hook.result.current.controller.readingEntry.canResolveTarget).toBe(entry === 'explicit');
      active = false;
      await act(async () => hook.rerender(undefined));
      expect(requests[0].signal?.aborted).toBe(true);
      await act(async () => requests[0].finish(page));
      expect(hook.result.current.controller.readingEntry.location).toEqual({ kind: 'reply', target });
      expect(hook.result.current.controller.readingEntry.canShowTopic).toBe(false);
      active = true;
      await act(async () => hook.rerender(undefined));
      await waitForState(() => expect(getReplies).toHaveBeenCalledTimes(2));
      expect(getReplies.mock.calls.map(([request]) => request.position)).toEqual([
        { kind: 'target', target },
        { kind: 'target', target }
      ]);
      await act(async () => requests[1].finish(page));
      await waitForState(() => expect(hook.result.current.controller.topicReplies[0]?.floor).toBe(181));
      expect(hook.result.current.controller.readingEntry.canResolveTarget).toBe(true);
      expect(hook.result.current.controller.readingEntry.canShowTopic).toBe(false);
      active = false;
      await act(async () => hook.rerender(undefined));
      active = true;
      await act(async () => hook.rerender(undefined));
      expect(getReplies).toHaveBeenCalledTimes(2);
      expect(getTopic).toHaveBeenCalledTimes(1);
      expect(getTopicReading).not.toHaveBeenCalled();
      await act(async () => hook.unmount());
      reading.dispose();
    }
  );

  it('accepts viewport feedback only for the current jump, even to the same floor (TOPIC-03)', async () => {
    const topic = siteTopic('linuxdo');
    const reading = createAliceReadingRuntime();
    const location = { kind: 'reply', target: { floor: 58 } } as const;
    const getReplies = jest.fn<TestGetReplies>(async () => lastReplyPage([replyAt(58)], 3));
    const hook = await renderTopicController({
      topic,
      location,
      readGateway: { reading, getTopic: async () => ({ ...firstDetail, ...topic }), getReplies }
    });
    try {
      await waitForReplies(hook, [replyAt(58)]);
      const previous = hook.result.current.controller.readingEntry;
      await actAndWait(() => hook.result.current.controller.requestLocation(location));
      await act(() => previous.onViewportConfirmed());
      expect(hook.result.current.controller.readingEntry.canShowTopic).toBe(false);
      await act(() => previous.failed());
      expect(hook.result.current.controller.readingEntry.location).toEqual(location);
      await act(() => hook.result.current.controller.readingEntry.onViewportConfirmed());
      expect(hook.result.current.controller.readingEntry.location).toBeUndefined();
      expect(hook.result.current.controller.readingEntry.canShowTopic).toBe(true);
      expect(getReplies).toHaveBeenCalledTimes(1);
    } finally {
      await hook.unmount();
      reading.dispose();
    }
  });

  it('lets the latest jump publish a shared in-flight read of the same floor (TOPIC-03)', async () => {
    const topic = { ...siteTopic('linuxdo'), replyCount: 100 };
    const reading = createAliceReadingRuntime();
    const page = Promise.withResolvers<RepliesResponse>();
    const getReplies = jest.fn<TestGetReplies>(() => page.promise);
    const hook = await renderTopicController({
      topic,
      readGateway: {
        reading,
        getTopic: async () => ({ ...firstDetail, ...topic, replies: [replyAt(2)], replyCompleteness: 'complete' }),
        getReplies
      }
    });
    try {
      await waitForReplies(hook, [replyAt(2)]);
      const jump = () => hook.result.current.controller.requestLocation({ kind: 'reply', target: { floor: 58 } });
      const first = await actStart(jump);
      await waitForState(() => expect(getReplies).toHaveBeenCalledTimes(1));
      const second = await actStart(jump);
      const outcomes = Promise.all([first.pending, second.pending]);
      await actResolveAndWait(page, () => outcomes, lastReplyPage([replyAt(58)], 3));
      expect(await outcomes).toEqual(['stale', 'window-ready']);
      await waitForReplies(hook, [replyAt(58)]);
      expect(getReplies).toHaveBeenCalledTimes(1);
      expect(hook.result.current.controller.readingEntry.location).toMatchObject({ target: { floor: 58 } });
    } finally {
      page.resolve(lastReplyPage([replyAt(58)], 3));
      await hook.unmount();
      reading.dispose();
    }
  });

  it('keeps a replacement reading target pending when the obsolete window finishes', async () => {
    const topic = siteTopic('linuxdo');
    const reading = createAliceReadingRuntime();
    const requests: ((page: RepliesResponse) => void)[] = [];
    const getReplies = jest.fn<TestGetReplies>(() => new Promise((finish) => requests.push(finish)));
    const hook = await renderTopicController({
      topic,
      readGateway: { reading, getTopic: async () => observedReadingWindow(reading), getReplies }
    });
    await waitForState(() => expect(getReplies).toHaveBeenCalledTimes(1));
    const location = { kind: 'reply', target: { floor: 195 } } as const;
    const replacement = await actStart(() => hook.result.current.controller.requestLocation(location));
    await waitForState(() => expect(getReplies).toHaveBeenCalledTimes(2));
    const page = (floor: number): RepliesResponse => lastReplyPage([{ ...firstReply, floor }], 10);
    await act(async () => requests[0](page(181)));
    expect(hook.result.current.controller.readingEntry.location).toEqual(location);
    expect(hook.result.current.controller.readingEntry.canShowTopic).toBe(false);
    expect(hook.result.current.controller.readingEntry.canResolveTarget).toBe(false);
    expect(hook.result.current.controller.topicReplies).toEqual([]);
    await act(async () => {
      requests[1](page(195));
      await expect(replacement.pending).resolves.toBe('window-ready');
    });
    await waitForState(() => expect(hook.result.current.controller.topicReplies[0]?.floor).toBe(195));
    expect(hook.result.current.controller.readingEntry.canResolveTarget).toBe(true);
    expect(getReplies.mock.calls.map(([request]) => request.position.kind)).toEqual(['target', 'target']);
    await act(async () => hook.unmount());
    reading.dispose();
  });

  it.each(['completed', 'failed'] as const)(
    'releases initial reading positioning after a current whole-topic refresh is %s',
    async (outcome) => {
      const topic = siteTopic('linuxdo');
      const reading = createAliceReadingRuntime();
      const pending = Promise.withResolvers<RepliesResponse>();
      const getReplies = jest.fn<TestGetReplies>(() => pending.promise);
      const getTopic: jest.Mock<TestGetTopic> = jest.fn<TestGetTopic>(async () => {
        if (outcome === 'failed' && getTopic.mock.calls.length === 2) throw new Error('offline');
        return {
          ...observedReadingWindow(reading),
          replies: getTopic.mock.calls.length === 1 ? [] : [{ ...firstReply, floor: 2 }],
          replyCompleteness: 'complete'
        };
      });
      const hook = await renderTopicController({ topic, readGateway: { reading, getTopic, getReplies } });
      await waitForState(() => expect(getReplies).toHaveBeenCalledTimes(1));
      await actAndWait(() => expect(hook.result.current.controller.refreshWholeTopic()).resolves.toBe(outcome));
      await act(async () => pending.resolve(lastReplyPage([{ ...firstReply, floor: 181 }], 10)));
      expect(hook.result.current.controller.topicReplies[0]?.floor).toBe(outcome === 'failed' ? undefined : 2);
      expect(hook.result.current.controller.readingEntry.canShowTopic).toBe(true);
      expect(hook.result.current.controller.readingEntry.location).toBeUndefined();
      expect(hook.result.current.controller.topicDetail?.contentHtml).toBe(firstDetail.contentHtml);
      expect(getReplies).toHaveBeenCalledTimes(1);
      if (outcome === 'failed') {
        expect(hook.result.current.controller.repliesError).toBeTruthy();
        expect(hook.result.current.controller.repliesError?.retryable).not.toBe(false);
        await actAndWait(() => expect(hook.result.current.controller.retryReplies()).resolves.toBe('completed'));
        expect(hook.result.current.controller.topicReplies[0]?.floor).toBe(2);
        expect(hook.result.current.controller.repliesError).toBeNull();
        expect(getTopic).toHaveBeenCalledTimes(3);
        expect(getReplies).toHaveBeenCalledTimes(1);
      }
      await act(async () => hook.unmount());
      reading.dispose();
    }
  );

  it.each(['completed', 'failed'] as const)(
    'releases pending reading positioning when a manual reply refresh is %s',
    async (outcome) => {
      const topic = siteTopic('linuxdo');
      const reading = createAliceReadingRuntime();
      const pending = Promise.withResolvers<RepliesResponse>();
      const page = lastReplyPage([{ ...firstReply, floor: 2 }], 1);
      const getReplies = jest.fn<TestGetReplies>(async ({ position }) => {
        if (position.kind === 'target') return pending.promise;
        if (outcome === 'failed') throw new Error('offline');
        return page;
      });
      const getTopic = jest.fn<TestGetTopic>(async () => observedReadingWindow(reading));
      const hook = await renderTopicController({ topic, readGateway: { reading, getTopic, getReplies } });
      try {
        await waitForState(() => expect(getReplies).toHaveBeenCalledTimes(1));
        expect(hook.result.current.controller.readingEntry.canShowTopic).toBe(false);
        await actAndWait(() => expect(hook.result.current.controller.refreshTopicReplies()).resolves.toBe(outcome));
        expect(hook.result.current.controller.readingEntry.canShowTopic).toBe(true);
        await act(async () => pending.resolve({ ...page, items: [{ ...firstReply, floor: 181 }] }));
        expect(hook.result.current.controller.readingEntry.location).toBeUndefined();
        expect(hook.result.current.controller.topicReplies[0]?.floor).toBe(outcome === 'completed' ? 2 : undefined);
      } finally {
        await act(async () => hook.unmount());
        reading.dispose();
      }
    }
  );

  it('opens a confirmed local floor from its cached window while visit registration is pending', async () => {
    const topic = siteTopic('linuxdo');
    let now = 0;
    const reading = createDiscourseReadingRuntime({
      onVerificationRequired: () => undefined,
      queryClient: appQueryClient,
      scope: () => 'alice',
      send: async () => undefined,
      now: () => now
    });
    const registration = Promise.withResolvers<void>();
    const getTopic = jest.fn<TestGetTopic>(async () => ({
      ...firstDetail,
      ...topic,
      replies: [{ ...firstReply, floor: 12 }],
      replyCompleteness: 'complete'
    }));
    const getTopicReading = pendingVisit(reading, registration.promise, {
      topicId: topic.id,
      lastReadPostNumber: 30,
      highestPostNumber: 40
    });
    const getReplies = jest.fn<TestGetReplies>();
    const gateway = { reading, getTopic, getTopicReading, getReplies };
    const first = await renderTopicController({ topic, readGateway: gateway });
    await waitFor(() => expect(first.result.current.controller.topicReplies[0]?.floor).toBe(12));
    const session = reading.begin(topic.id);
    session.active(true);
    const anchor = { floor: 12, rowKey: 'seen-row', revision: 'v1', offset: 23 };
    session.visible([12], anchor);
    now = 1200;
    session.end();
    expect(reading.state()[topic.id].anchor).toEqual(anchor);
    await act(async () => first.unmount());
    const second = await renderTopicController({ topic, readGateway: gateway });
    try {
      expect(getTopicReading).toHaveBeenCalledTimes(1);
      expect(second.result.current.controller.readingEntry).toMatchObject({
        ready: true,
        canResolveTarget: true,
        canShowTopic: false,
        anchor
      });
      await act(async () => registration.resolve());
      expect(second.result.current.controller.readingEntry.anchor).toEqual(anchor);
      expect(reading.state()[topic.id].server.lastReadPostNumber).toBe(30);
      expect(getTopic).toHaveBeenCalledTimes(1);
      expect(getReplies).not.toHaveBeenCalled();
    } finally {
      registration.resolve();
      await act(async () => second.unmount());
      reading.dispose();
    }
  });

  it.each([true, false])(
    'preserves the right reading window after a manual jump with a sole topic route=%s',
    async (sole) => {
      let now = 0;
      const topic = { ...siteTopic('linuxdo'), replyCount: 100 };
      const openingReply = { ...firstReply, floor: 2 };
      const reading = createDiscourseReadingRuntime({
        onVerificationRequired: () => undefined,
        queryClient: appQueryClient,
        scope: () => 'alice',
        send: async () => undefined,
        now: () => now
      });
      const getTopic = jest.fn<TestGetTopic>(async () => ({
        ...firstDetail,
        ...topic,
        replies: [openingReply],
        replyCompleteness: 'complete'
      }));
      const getReplies = jest.fn<TestGetReplies>(async ({ position }) => {
        if (position.kind === 'start') return lastReplyPage([openingReply], 1);
        return {
          items: [{ ...firstReply, floor: 58 }],
          currentPage: 3,
          previousPage: 2,
          previousOffset: 30,
          currentOffset: 50,
          nextPage: null,
          hasMore: false
        };
      });
      const registration = Promise.withResolvers<undefined>();
      const gateway = {
        reading,
        getTopic,
        getReplies,
        getTopicReading: jest.fn<ReadGateway['getTopicReading']>().mockReturnValue(registration.promise)
      };
      const first = await renderTopicController({ topic, readGateway: gateway, isSoleTopicRoute: () => sole });
      await waitFor(() => expect(first.result.current.controller.topicReplies[0]?.floor).toBe(2));
      const key = forumQueryKeys.replies(first.result.current.controller.topicQueryKey, 'oldest', 'authenticated:0');
      await actAndWait(() =>
        expect(first.result.current.controller.requestLocation({ kind: 'reply', target: { floor: 58 } })).resolves.toBe(
          'window-ready'
        )
      );
      await waitForState(() => expect(first.result.current.controller.topicReplies[0]?.floor).toBe(58));
      expect(getReplies.mock.calls.map(([request]) => request.position)).toEqual([
        { kind: 'target', target: { floor: 58 } }
      ]);
      const session = reading.begin(topic.id);
      session.active(true);
      session.visible([58], { floor: 58 });
      now = 1200;
      session.end();
      await act(async () => first.unmount());
      try {
        // The shared opening or resume page is the only window that survives this route.
        expect(appQueryClient.getQueriesData({ queryKey: key })).toHaveLength(1);
        expect(appQueryClient.getQueryData(key)).toMatchObject({
          pages: [{ items: [{ floor: sole ? 58 : 2 }] }]
        });
        if (sole) {
          const second = await renderTopicController({ topic, readGateway: gateway, isSoleTopicRoute: () => true });
          try {
            expect(second.result.current.controller.readingEntry).toMatchObject({
              ready: true,
              canResolveTarget: true,
              anchor: { floor: 58 }
            });
            expect(second.result.current.controller.topicReplies[0]?.floor).toBe(58);
            expect(getReplies).toHaveBeenCalledTimes(1);
          } finally {
            await act(async () => second.unmount());
          }
        }
      } finally {
        registration.resolve(undefined);
        reading.dispose();
      }
    }
  );

  it('shows the cached opening immediately when there is no signed-in reading identity', async () => {
    const topic = siteTopic('linuxdo');
    const reading = createDiscourseReadingRuntime({
      onVerificationRequired: () => undefined,
      queryClient: appQueryClient,
      scope: () => null,
      send: async () => undefined
    });
    const registration = Promise.withResolvers<undefined>();
    const gateway = {
      reading,
      getTopic: jest.fn<TestGetTopic>(async () => ({ ...firstDetail, ...topic, replyCompleteness: 'complete' })),
      getTopicReading: jest.fn<ReadGateway['getTopicReading']>().mockReturnValue(registration.promise)
    };
    const first = await renderTopicController({ topic, readGateway: gateway });
    await waitFor(() => expect(first.result.current.controller.topicDetail).toBeTruthy());
    await act(async () => first.unmount());
    const second = await renderTopicController({ topic, readGateway: gateway });
    try {
      expect(second.result.current.controller.readingEntry).toMatchObject({ ready: true, canShowTopic: true });
      expectCalledOnce({ getTopicReading: gateway.getTopicReading, getTopic: gateway.getTopic });
    } finally {
      registration.resolve(undefined);
      await act(async () => second.unmount());
      reading.dispose();
    }
  });

  it('retries an interrupted cached visit on focus without reloading the topic', async () => {
    const topic = siteTopic('linuxdo');
    let focused = true;
    const reading = createAliceReadingRuntime();
    const getTopic = jest.fn<TestGetTopic>(async () => ({ ...firstDetail, ...topic, replyCompleteness: 'complete' }));
    const registration = Promise.withResolvers<Awaited<ReturnType<ReadGateway['getTopicReading']>>>();
    const getTopicReading = jest.fn<ReadGateway['getTopicReading']>().mockReturnValue(registration.promise);
    const gateway = { reading, getTopic, getTopicReading };
    const first = await renderTopicController({ topic, readGateway: gateway });
    await waitFor(() => expect(first.result.current.controller.readingEntry.ready).toBe(true));
    await act(async () => first.unmount());
    const second = await renderTopicController({ topic, readGateway: gateway, getActive: () => focused });
    try {
      expect(getTopicReading).toHaveBeenCalledTimes(1);
      focused = false;
      await second.rerender(undefined);
      expect(getTopicReading.mock.calls[0][1]?.signal?.aborted).toBe(true);
      focused = true;
      await second.rerender(undefined);
      expect(getTopicReading).toHaveBeenCalledTimes(2);
      await act(async () => registration.resolve(undefined));
      expect(second.result.current.controller.readingEntry.ready).toBe(true);
      focused = false;
      await second.rerender(undefined);
      focused = true;
      await second.rerender(undefined);
      expect(getTopicReading).toHaveBeenCalledTimes(2);
      expect(getTopic).toHaveBeenCalledTimes(1);
    } finally {
      registration.resolve(undefined);
      await act(async () => second.unmount());
      reading.dispose();
    }
  });

  it.each(['topic', 'replies'] as const)(
    'keeps a manual %s refresh in control when the initial server decision arrives',
    async (section) => {
      const topic = siteTopic('linuxdo');
      const detail = {
        ...firstDetail,
        ...topic,
        replies: [{ ...firstReply, floor: 2 }],
        replyCompleteness: 'complete' as const
      };
      const reading = createAliceReadingRuntime();
      const registration = Promise.withResolvers<void>();
      const refreshed = Promise.withResolvers<void>();
      const getTopic = jest
        .fn<TestGetTopic>()
        .mockResolvedValueOnce(detail)
        .mockImplementation(async () => {
          await refreshed.promise;
          return detail;
        });
      const getTopicReading = pendingVisit(reading, registration.promise, {
        topicId: topic.id,
        lastReadPostNumber: 19,
        highestPostNumber: 25
      });
      const getReplies = jest.fn<TestGetReplies>(async ({ position }) => {
        if (position.kind !== 'target') await refreshed.promise;
        return {
          items: [{ ...firstReply, floor: position.kind === 'target' ? 20 : 2 }],
          currentPage: 1,
          nextPage: null,
          hasMore: false
        };
      });
      const gateway = { reading, getTopic, getTopicReading, getReplies };
      const first = await renderTopicController({ topic, readGateway: gateway });
      await waitFor(() => expect(first.result.current.controller.readingEntry.ready).toBe(true));
      await act(async () => first.unmount());
      const second = await renderTopicController({ topic, readGateway: gateway });
      try {
        expect(second.result.current.controller.readingEntry.ready).toBe(false);
        const controller = second.result.current.controller;
        const { pending: refresh } = await actStart(() =>
          section === 'topic' ? controller.refreshWholeTopic() : controller.refreshTopicReplies()
        );
        await act(async () => registration.resolve());
        expect(getReplies.mock.calls.map(([request]) => request.position.kind)).not.toContain('target');
        await actResolveAndWait(refreshed, () => expect(refresh).resolves.toBe('completed'));
        expect(second.result.current.controller.readingEntry.location).toBeUndefined();
        expect(second.result.current.controller.topicReplies[0]?.floor).toBe(2);
        expect(reading.state()[topic.id].server.lastReadPostNumber).toBe(19);
      } finally {
        refreshed.resolve();
        registration.resolve();
        await act(async () => second.unmount());
        reading.dispose();
      }
    }
  );

  it('[TOPIC-01, TOPIC-03] keeps the filtered window if the resume page only has a hidden successor', async () => {
    const topic = siteTopic('linuxdo');
    const reading = createAliceReadingRuntime();
    const opening = replyAt(2);
    const successor = { ...replyAt(182), contentHtml: '<p>later</p>' };
    const getReplies = jest.fn<TestGetReplies>(async () => lastReplyPage([successor], 6));
    let epoch = 0;
    let focused = true;
    const hook = await renderTopicController({
      topic,
      getActive: () => focused,
      getSessionEpochs: () => ({ ...initialForumSessionEpochs, linuxdo: epoch }),
      readGateway: {
        reading,
        getReplies,
        getTopic: async () => ({
          ...firstDetail,
          ...topic,
          replies: [opening],
          replyCount: 199,
          replyHasMore: true,
          replyNextPage: 1,
          replyNextOffset: 1
        })
      }
    });
    try {
      await waitForReplies(hook, [opening]);
      await act(() => hook.result.current.session.commands.view.changeCommentQuery('first'));
      observedReadingWindow(reading);
      epoch++;
      await hook.rerender(undefined);
      await waitForState(() => expect(getReplies).toHaveBeenCalledTimes(1));
      expect(getReplies.mock.calls[0][0].position).toEqual({
        kind: 'target',
        target: { floor: 181, readingResume: true }
      });
      await waitForState(() => expect(hook.result.current.controller.readingEntry.canShowTopic).toBe(true));
      await waitForReplies(hook, [opening]);
      focused = false;
      await hook.rerender(undefined);
      focused = true;
      await hook.rerender(undefined);
      expect(hook.result.current.session.state.filters.commentQuery).toBe('first');
      await act(() => hook.result.current.session.commands.view.clearReplyFilters());
      expect(hook.result.current.controller.readingEntry.location).toBeUndefined();
      expect(reading.state()[topic.id].server.lastReadPostNumber).toBe(180);
      expect(getReplies).toHaveBeenCalledTimes(1);
    } finally {
      await hook.unmount();
      reading.dispose();
    }
  });

  it('reuses a cached reading window and loads only a new cross-device target on re-entry', async () => {
    const topic = siteTopic('linuxdo');
    const reading = createAliceReadingRuntime();
    const getTopic = jest.fn<TestGetTopic>(async () => observedReadingWindow(reading, 20));
    let lastReadPostNumber = 20;
    let registration = Promise.withResolvers<void>();
    const getTopicReading = jest.fn<ReadGateway['getTopicReading']>(async () => {
      await registration.promise;
      const snapshot = { topicId: '1', lastReadPostNumber, highestPostNumber: 200 };
      reading.observe([snapshot], reading.startRequest());
      return snapshot;
    });
    let replyRead = Promise.withResolvers<void>();
    const getReplies = jest.fn<TestGetReplies>(async ({ position }) => {
      await replyRead.promise;
      return lastReplyPage([{ ...firstReply, floor: position.kind === 'target' ? position.target.floor : 2 }], 1);
    });
    const gateway = { reading, getTopic, getTopicReading, getReplies };
    const first = await renderTopicController({ topic, readGateway: gateway });
    await waitForState(() => expect(getReplies).toHaveBeenCalledTimes(1));
    await act(async () => replyRead.resolve());
    await waitFor(() => expect(first.result.current.controller.readingEntry.canResolveTarget).toBe(true));
    await waitFor(() => expect(first.result.current.controller.topicReplies[0]?.floor).toBe(21));
    await act(async () => first.unmount());
    const second = await renderTopicController({ topic, readGateway: gateway });
    await waitFor(() => expect(getTopicReading).toHaveBeenCalledTimes(1));
    await act(async () => registration.resolve());
    await waitFor(() => expect(second.result.current.controller.readingEntry.canResolveTarget).toBe(true));
    expect(second.result.current.controller.topicReplies[0]?.floor).toBe(21);
    expectCalledOnce({ getReplies, getTopicReading });
    await act(async () => second.unmount());

    lastReadPostNumber = 180;
    registration = Promise.withResolvers<void>();
    replyRead = Promise.withResolvers<void>();
    const third = await renderTopicController({ topic, readGateway: gateway });
    await waitFor(() => expect(getTopicReading).toHaveBeenCalledTimes(2));
    await act(async () => registration.resolve());
    await waitForState(() => expect(getReplies).toHaveBeenCalledTimes(2));
    expect(third.result.current.controller.topicReplies.some((reply) => reply.floor === 181)).toBe(false);
    await act(async () => replyRead.resolve());
    await waitFor(() => expect(third.result.current.controller.readingEntry.canResolveTarget).toBe(true));
    await waitFor(() => expect(third.result.current.controller.topicReplies[0]?.floor).toBe(181));
    expect(getTopic).toHaveBeenCalledTimes(1);
    expect(getTopic.mock.calls[0][0].trackVisit).toBe(true);
    expect(getTopicReading).toHaveBeenCalledTimes(2);
    expect(getReplies.mock.calls.map(([request]) => request.position.kind)).toEqual(['target', 'target']);
    await act(async () => third.unmount());
    reading.dispose();
  });

  it('registers an entry that joins an untracked in-flight topic query before choosing its reply window', async () => {
    const topic = siteTopic('linuxdo');
    const reading = createAliceReadingRuntime();
    const { resolve: finishDetail, promise } = Promise.withResolvers<TopicDetail>();
    const registration = Promise.withResolvers<void>();
    const getTopic = jest.fn<TestGetTopic>(() => promise);
    const getTopicReading = pendingVisit(reading, registration.promise, {
      topicId: '1',
      lastReadPostNumber: 180,
      highestPostNumber: 200
    });
    const getReplies = jest.fn<TestGetReplies>(async ({ position }) =>
      lastReplyPage([{ ...firstReply, floor: position.kind === 'target' ? position.target.floor : 2 }], 1)
    );
    const pendingDetail = appQueryClient.query({
      queryKey: forumQueryKeys.topic(queryPlan(topic.source, 'topic', 'authenticated:0'), topic.id),
      queryFn: ({ signal }) => getTopic({ source: topic.source, id: topic.id, signal })
    });
    const hook = await renderTopicController({
      topic,
      readGateway: { reading, getTopic, getTopicReading, getReplies }
    });
    expect(getTopic).toHaveBeenCalledTimes(1);
    expect(getTopic.mock.calls[0][0].trackVisit).toBeUndefined();
    expectNoCalls({ getTopicReading, getReplies });

    await act(async () => {
      finishDetail({ ...firstDetail, ...topic, replies: [], replyCount: 199 });
      await pendingDetail;
    });
    await waitFor(() => expect(getTopicReading).toHaveBeenCalledTimes(1));
    expect(getTopicReading.mock.calls[0]).toEqual([topic.id, { signal: expect.any(AbortSignal), trackVisit: true }]);
    expect(hook.result.current.controller.readingEntry.ready).toBe(false);
    expect(getReplies).not.toHaveBeenCalled();
    await act(async () => registration.resolve());
    await waitForState(() => expect(hook.result.current.controller.topicReplies[0]?.floor).toBe(181));
    expect(getReplies.mock.calls.map(([request]) => request.position)).toEqual([
      { kind: 'target', target: { floor: 181, readingResume: true } }
    ]);
    expectCalledOnce({ getTopicReading, getTopic });
    await act(async () => hook.unmount());
    reading.dispose();
  });

  it.each(['opening', 'server-reset', 'invalidated', 'failed-target'] as const)(
    'rebuilds an unsuitable retained reading window on %s re-entry',
    async (entry) => {
      const topic = siteTopic('linuxdo');
      const reading = createAliceReadingRuntime();
      const getTopic = jest.fn<TestGetTopic>(async () => {
        reading.observe([{ topicId: '1', lastReadPostNumber: 80, highestPostNumber: 100 }], reading.startRequest());
        return {
          ...firstDetail,
          ...topic,
          replies: [{ ...firstReply, floor: 2, contentHtml: '<p>old embedded reply</p>' }],
          replyCount: 99,
          replyCompleteness: 'complete',
          replyHasMore: true,
          replyNextOffset: 1
        };
      });
      const getTopicReading = jest.fn<ReadGateway['getTopicReading']>(async () => {
        const snapshot = {
          topicId: '1',
          lastReadPostNumber: entry === 'server-reset' ? 0 : 80,
          highestPostNumber: 100
        };
        reading.observe([snapshot], reading.startRequest());
        return snapshot;
      });
      let replyRead = Promise.withResolvers<void>();
      const getReplies: jest.Mock<TestGetReplies> = jest.fn<TestGetReplies>(async ({ position }) => {
        await replyRead.promise;
        if (entry === 'failed-target' && getReplies.mock.calls.length > 1) throw new Error('offline');
        return {
          items: [
            {
              ...firstReply,
              floor: position.kind === 'target' ? position.target.floor : 2,
              contentHtml: `<p>response ${getReplies.mock.calls.length}</p>`
            }
          ],
          currentPage: position.kind === 'target' ? 5 : 1,
          currentOffset: position.kind === 'target' ? 80 : 0,
          previousPage: position.kind === 'target' ? 4 : null,
          previousOffset: position.kind === 'target' ? 60 : null,
          hasMore: false,
          nextPage: null,
          completeness: 'complete',
          totalCount: 99
        };
      });
      const gateway = { reading, getTopic, getTopicReading, getReplies };
      const first = await renderTopicController({ topic, readGateway: gateway });
      await waitForState(() => expect(getReplies).toHaveBeenCalledTimes(1));
      await act(async () => replyRead.resolve());
      await waitFor(() => expect(first.result.current.controller.topicReplies[0]?.floor).toBe(81));
      const queryKey = first.result.current.controller.topicQueryKey;
      await act(async () => first.unmount());
      if (entry === 'invalidated' || entry === 'failed-target') {
        await appQueryClient.invalidateQueries({ queryKey, refetchType: 'none' });
      }
      replyRead = Promise.withResolvers<void>();
      const second = await renderTopicController({
        topic,
        readGateway: gateway,
        ...(entry === 'opening' ? { location: { kind: 'opening' } as TopicLocationTarget } : {})
      });
      await waitForState(() => expect(getReplies).toHaveBeenCalledTimes(2));
      await act(async () => replyRead.resolve());
      if (entry === 'failed-target') {
        await waitFor(() => expect(second.result.current.controller.readingEntry.canShowTopic).toBe(true));
        expect(second.result.current.controller.topicReplies[0]?.contentHtml).toBe('<p>response 1</p>');
        expect(getReplies.mock.calls.map(([request]) => request.position.kind)).toEqual(['target', 'target']);
        await act(async () => second.unmount());
        reading.dispose();
        return;
      }
      await waitFor(() =>
        expect(second.result.current.controller.topicReplies[0]?.contentHtml).toBe('<p>response 2</p>')
      );
      expect(second.result.current.controller.topicReplies[0]?.floor).toBe(entry === 'invalidated' ? 81 : 2);
      expect(getReplies.mock.calls.map(([request]) => request.position.kind)).toEqual([
        'target',
        entry === 'invalidated' ? 'target' : 'start'
      ]);
      expectCalledOnce({ getTopic, getTopicReading });
      await act(async () => second.unmount());
      reading.dispose();
    }
  );

  it('opens cached content after the decision window and ignores a late resume target', async () => {
    const topic = siteTopic('linuxdo');
    const reading = createAliceReadingRuntime();
    let finish!: () => void;
    const gateway = {
      reading,
      getTopic: jest.fn<TestGetTopic>(async () => ({ ...firstDetail, ...topic, replyCompleteness: 'complete' })),
      getTopicReading: jest.fn<ReadGateway['getTopicReading']>(
        () =>
          new Promise((resolve) => {
            finish = () => {
              const snapshot = { topicId: '1', lastReadPostNumber: 100, highestPostNumber: 200 };
              reading.observe([snapshot], reading.startRequest());
              resolve(snapshot);
            };
          })
      )
    };
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      const first = await renderTopicController({ topic, readGateway: gateway });
      await waitFor(() => expect(first.result.current.controller.readingEntry.ready).toBe(true));
      await act(async () => first.unmount());
      const second = await renderTopicController({ topic, readGateway: gateway });
      expect(second.result.current.controller.readingEntry.ready).toBe(false);
      await waitFor(() => expect(second.result.current.controller.readingEntry.ready).toBe(true), { timeout: 1800 });
      await act(async () => finish());
      expect(second.result.current.controller.readingEntry.location).toBeUndefined();
      expect(reading.state()['1'].server.lastReadPostNumber).toBe(100);
      expect(gateway.getTopicReading).toHaveBeenCalledTimes(1);
      await act(async () => second.unmount());
    } finally {
      jest.useRealTimers();
      reading.dispose();
    }
  });

  it('loads the new order normally after consuming a route reply location', async () => {
    const target = replyAt(9);
    const tail = replyAt(40);
    const detail = { ...firstDetail, replies: [], replyCount: 40 };
    const getReplies = jest.fn<TestGetReplies>(async (request) =>
      lastReplyPage([request.position.kind === 'target' ? target : tail], request.position.kind === 'target' ? 1 : 4)
    );
    const hook = await renderTopicController({
      location: { kind: 'reply', target: { floor: 9 } },
      readGateway: { getTopic: async () => detail, getReplies }
    });
    await waitForReplies(hook, [target]);
    await act(async () => hook.result.current.session.commands.view.changeReplyOrder('newest'));
    await waitForReplies(hook, [tail]);
    expect(getReplies.mock.calls.map(([request]) => [request.order, request.position.kind])).toEqual([
      ['oldest', 'target'],
      ['newest', 'start']
    ]);
  });

  it('starts at the first page after switching back to an order previously opened at a target', async () => {
    const target = replyAt(9);
    const tail = replyAt(40);
    const start = replyAt(2);
    const detail = { ...firstDetail, replies: [], replyCount: 40 };
    const getReplies = jest.fn<TestGetReplies>(async (request) => {
      if (request.position.kind === 'target') return lastReplyPage([target], 2);
      return request.order === 'newest' ? lastReplyPage([tail], 4) : lastReplyPage([start], 1);
    });
    const hook = await renderTopicController({
      location: { kind: 'reply', target: { floor: 9 } },
      readGateway: { getTopic: async () => detail, getReplies }
    });
    await waitForReplies(hook, [target]);
    await act(async () => hook.result.current.session.commands.view.changeReplyOrder('newest'));
    await waitForReplies(hook, [tail]);
    await act(async () => hook.result.current.session.commands.view.changeReplyOrder('oldest'));
    await waitForReplies(hook, [start]);
  });

  it('restores the reading anchor after two order changes from the middle of a linux.do topic', async () => {
    let now = 0;
    const topic = { ...siteTopic('linuxdo'), replyCount: 100 };
    const middle = replyAt(58);
    const tail = replyAt(101);
    const start = replyAt(2);
    const reading = createDiscourseReadingRuntime({
      onVerificationRequired: () => undefined,
      queryClient: appQueryClient,
      scope: () => 'alice',
      send: async () => undefined,
      now: () => now
    });
    const detail = { ...observedReadingWindow(reading, 57), ...topic };
    const getReplies = jest.fn<TestGetReplies>(async ({ position, order }) => {
      if (position.kind === 'target')
        return { ...lastReplyPage([middle], 3), previousPage: 2, previousOffset: 30, currentOffset: 50 };
      return lastReplyPage([order === 'newest' ? tail : start], 1);
    });
    const gateway = { reading, getTopic: async () => detail, getReplies, getTopicReading: async () => undefined };
    const first = await renderTopicController({ topic, readGateway: gateway, isSoleTopicRoute: () => true });
    try {
      await waitForReplies(first, [middle]);
      const anchor = { floor: 58, rowKey: 'seen-row', offset: 23, revision: 'v1' };
      const session = reading.begin(topic.id);
      session.active(true);
      session.visible([58], anchor);
      now = 1200;
      session.end();
      await waitFor(() => expect(reading.state()[topic.id].server.lastReadPostNumber).toBe(58));
      const saved = reading.state()[topic.id];
      expect(saved.anchor).toEqual(anchor);
      await act(async () => first.result.current.controller.readingEntry.onViewportConfirmed());
      await act(async () => first.result.current.session.commands.view.changeReplyOrder('newest'));
      await waitForReplies(first, [tail]);
      await act(async () => first.result.current.session.commands.view.changeReplyOrder('oldest'));
      await waitForReplies(first, [start]);
      expect(reading.state()[topic.id]).toEqual(saved);
      await act(async () => first.unmount());
      const returned = await renderTopicController({ topic, readGateway: gateway, isSoleTopicRoute: () => true });
      await waitForReplies(returned, [middle]);
      expect(returned.result.current.controller.readingEntry.anchor).toEqual(anchor);
      await act(async () => returned.unmount());
    } finally {
      reading.dispose();
    }
  });

  it.each(['embedded', 'separate'] as const)(
    'keeps the %s Yaohuo replies readable after opening a missing floor link (TOPIC-03)',
    async (seed) => {
      const topic = siteTopic('yaohuo');
      const visible = replyAt(2);
      const detail: TopicDetail = {
        ...firstDetail,
        ...topic,
        replyCount: 1,
        replies: seed === 'embedded' ? [visible] : [],
        replyHasMore: seed === 'separate',
        replyCompleteness: seed === 'embedded' ? 'complete' : 'partial'
      };
      const notify = jest.fn();
      const getReplies = jest.fn<TestGetReplies>(async ({ position }) => {
        if (position.kind === 'target') throw new Error('目标楼层未找到');
        return lastReplyPage([visible], 1);
      });
      const hook = await renderTopicController({
        topic,
        location: { kind: 'reply', target: { floor: 99 } },
        notify,
        readGateway: { getTopic: async () => detail, getReplies }
      });
      await waitFor(() => expect(notify).toHaveBeenCalled());
      await waitForReplies(hook, [visible]);
      const read = hook.result.current.controller;
      expect(read.readingEntry.targetReplyKey).toBeUndefined();
      expect(read.repliesError).toBeNull();
      expect(read.topicDetail?.replyCount).toBe(1);
      expect(getReplies.mock.calls.map(([request]) => request.position.kind)).toEqual(
        seed === 'embedded' ? ['target'] : ['target', 'start']
      );
    }
  );

  it.each(['immediate', 'delayed'])(
    'settles the loading indicator when an explicit missing reply has no seeded window (%s)',
    async (timing) => {
      const notify = jest.fn();
      const failure = Promise.withResolvers<void>();
      const getReplies = jest.fn<TestGetReplies>(async () => {
        if (timing === 'delayed') await failure.promise;
        throw new Error('目标楼层未找到');
      });
      const hook = await renderTopicController({
        location: { kind: 'reply', target: { floor: 90 } },
        notify,
        readGateway: { getTopic: async () => ({ ...firstDetail, replies: [] }), getReplies }
      });
      await waitForState(() => expect(getReplies).toHaveBeenCalled());
      await act(() => failure.resolve());
      await waitFor(() => expect(notify).toHaveBeenCalled());
      await waitFor(() => expect(hook.result.current.controller.repliesLoading).toBe(false));
      expect(hook.result.current.controller.topicDetail).not.toBeNull();
      expect(hook.result.current.controller.topicReplies).toEqual([]);
      expect(getReplies.mock.calls.map(([request]) => request.position.kind)).toEqual(['target']);
    }
  );

  it.each<TopicLocationTarget>([{ kind: 'opening' }, { kind: 'reply', target: { commentId: 100 } }])(
    'keeps the opening authoritative when a previous reply location finishes late: %j',
    async (opening) => {
      const { resolve: finish, promise } = Promise.withResolvers<RepliesResponse>();
      const getReplies = jest.fn<TestGetReplies>(() => promise);
      const hook = await renderTopicController({
        location: { kind: 'reply', target: { floor: 90 } },
        readGateway: { getTopic: async () => ({ ...firstDetail, commentId: 100 }), getReplies }
      });
      await waitForState(() => expect(getReplies).toHaveBeenCalledTimes(1));
      await actAndWait(() => hook.result.current.controller.requestLocation(opening));
      await act(async () => finish({ ...lastReplyPage([replyAt(90, 900)], 9), completeness: 'complete' }));
      expect(hook.result.current.controller.topicReplies).toEqual([firstReply]);
    }
  );
});
