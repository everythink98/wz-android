import { inactiveReading } from '../../helpers/reading';
import { plansFor } from '../../helpers/readPlans';
import { afterEach, beforeEach, expect, jest } from '@jest/globals';
import { useMemo } from 'react';
import { act, cleanup, renderHook as renderNativeHook, waitFor } from '@testing-library/react-native';
import { appQueryClient } from '@/platform/query/serverState';
import { initialForumSessionEpochs, type ForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { useTopicController } from '@/features/topic/useTopicController';
import { type TopicEntryPrefetch } from '@/features/topic/model/topicEntryQuery';
import { useTopicSessionController } from '@/features/topic/useTopicSessionController';
import type { ReadRecovery } from '@/platform/query/readRecovery';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import { type ReadGateway } from '@/sources/readGateway';
import type { RepliesResponse, Reply, TopicLocationTarget, Source, Topic, TopicDetail } from '@/domain/forum/models';
import { createSessionReadPlan } from '../sessionReadPlan';
import type { SessionSource } from '@/domain/forum/sourceCatalog';
import type { SessionRuntimeSnapshot } from '@/domain/session/writableSessionGate';
import { QueryTestWrapper } from '../QueryTestWrapper';
import { createDiscourseReadingRuntime } from '@/platform/query/discourseReadingRuntime';
import { readHistoryReplyBaseline } from '@/platform/storage/readerDataStore';
import { createTestTopic, createTestReply } from '../../helpers/topicFixtures';

jest.mock('@/platform/storage/readerDataStore', () => ({
  readHistoryReplyBaseline: jest.fn(async () => undefined)
}));

export const firstTopic: Topic = createTestTopic('nodeseek', '1', {
  title: 'First',
  createdAt: '2026-07-20T00:00:00.000Z',
  replyCount: 1
});

export const firstReply: Reply = createTestReply(1, 'bob', '<p>first</p>', {
  commentId: 10,
  createdAt: '2026-07-20T00:01:00.000Z'
});

export const firstDetail: TopicDetail = {
  ...firstTopic,
  contentHtml: '<p>body</p>',
  replies: [firstReply]
};

const siteUrls = {
  linuxdo: 'https://linux.do/t/1',
  yaohuo: 'https://www.yaohuo.me/bbs-1.html',
  v2ex: 'https://www.v2ex.com/t/1'
};

export function siteTopic<S extends keyof typeof siteUrls>(source: S) {
  return { ...firstTopic, source, url: siteUrls[source] };
}

export function replyAt(floor: number, commentId = floor + 100) {
  return { ...firstReply, floor, commentId };
}

export type TestGetTopic = (...args: Parameters<ReadGateway['getTopic']>) => Promise<TopicDetail>;

export type TestGetReplies = (...args: Parameters<ReadGateway['getReplies']>) => Promise<RepliesResponse>;

export type TestGetReply = (...args: Parameters<ReadGateway['getReply']>) => Promise<Reply>;

export type TestReadGateway = Omit<Partial<ReadGateway>, 'getTopic' | 'getReplies' | 'getReply'> & {
  getTopic?: TestGetTopic;
  getReplies?: TestGetReplies;
  getReply?: TestGetReply;
};

export type ReplyRequest = Parameters<TestGetReplies>[0];

export function createAliceReadingRuntime() {
  return createDiscourseReadingRuntime({
    onVerificationRequired: () => undefined,
    queryClient: appQueryClient,
    scope: () => 'alice',
    send: async () => undefined
  });
}

export function pagedFirstDetail(replyCount: number, replyNextOffset: number) {
  return { ...firstDetail, replyCount, replyHasMore: true, replyNextPage: 2, replyNextOffset };
}

export function lastReplyPage(items: Reply[], currentPage: number) {
  return { items, currentPage, hasMore: false, nextPage: null };
}

export function tenReplyPage(
  items: Reply[],
  {
    current,
    previous,
    next,
    totalCount
  }: { current: number; previous?: number; next: number | null; totalCount?: number }
): RepliesResponse {
  return {
    items,
    currentPage: current,
    currentOffset: (current - 1) * 10,
    ...(previous === undefined ? {} : { previousPage: previous, previousOffset: (previous - 1) * 10 }),
    ...(totalCount === undefined ? {} : { totalCount }),
    hasMore: next !== null,
    nextPage: next,
    nextOffset: next === null ? null : (next - 1) * 10
  };
}

export function v2exOpeningPage(replies: Reply[], replyCount: number, contentHtml = firstDetail.contentHtml) {
  const topic = { ...firstTopic, source: 'v2ex' as const, url: 'https://www.v2ex.com/t/1', replyCount };
  const detail: TopicDetail = {
    ...firstDetail,
    ...topic,
    contentHtml,
    replies,
    replyCompleteness: 'complete',
    replyHasMore: true,
    replyNextPage: 2,
    replyNextOffset: null
  };
  return { topic, detail };
}

export function v2exLastPage(
  items: Reply[],
  totalCount: number,
  completeness: RepliesResponse['completeness'] = 'complete'
): RepliesResponse {
  return {
    items,
    completeness,
    currentPage: 2,
    currentOffset: null,
    previousPage: 1,
    previousOffset: null,
    hasMore: false,
    nextPage: null,
    nextOffset: null,
    totalCount
  };
}

export function replyPageGateway(detail: TopicDetail, getReplies: TestGetReplies): TestReadGateway {
  return { getTopic: jest.fn<TestGetTopic>(async () => detail), getReplies };
}

export function replyRequestPage(request: ReplyRequest) {
  return request.position.kind === 'cursor' ? request.position.page : undefined;
}

export function renderTopicController({
  commitReaderData = jest.fn(),
  entryPrefetch,
  routeKey,
  getActive = () => true,
  getAppActive = () => true,
  getIdentityBarriers = () => [],
  getIdentityTrust,
  getSourceEnabled = () => true,
  isSoleTopicRoute = () => true,
  getSessionEpochs = () => initialForumSessionEpochs,
  notify = jest.fn(),
  onRetryIdentityStatus = jest.fn(),
  onNodeSeekTopicVerificationRequired = jest.fn(),
  onOpenTopic = jest.fn(),
  onReplyLocationResolved = jest.fn(),
  readGateway,
  showLinuxDoVerification = jest.fn<(message?: string, recovery?: ReadRecovery) => void>(),
  requestYaohuoVerification = jest.fn(() => true),
  showYaohuoLogin = jest.fn<(message?: string) => void>(),
  location,
  getLocation = () => location,
  getLocationRequestId = () => undefined,
  topic = firstTopic,
  getTopicInput = () => topic
}: {
  commitReaderData?: Parameters<typeof useTopicController>[0]['commitReaderData'];
  entryPrefetch?: TopicEntryPrefetch;
  routeKey?: string;
  getActive?: () => boolean;
  getAppActive?: () => boolean;
  getIdentityBarriers?: () => SessionSource[];
  getIdentityTrust?: (source: SessionRuntimeSnapshot['source']) => SessionRuntimeSnapshot['identityTrust'];
  getSourceEnabled?: (source: Source) => boolean;
  isSoleTopicRoute?: () => boolean;
  getSessionEpochs?: () => ForumSessionEpochs;
  notify?: (message: string) => void;
  onRetryIdentityStatus?: (source: Source) => Promise<unknown> | unknown;
  onNodeSeekTopicVerificationRequired?: (message: string, recovery: ReadRecovery) => void;
  onOpenTopic?: (topic: Topic) => void;
  onReplyLocationResolved?: (location: TopicLocationTarget) => void;
  readGateway: TestReadGateway;
  showLinuxDoVerification?: Parameters<typeof useTopicController>[0]['showLinuxDoVerification'];
  requestYaohuoVerification?: Parameters<typeof useTopicController>[0]['requestYaohuoVerification'];
  showYaohuoLogin?: (message?: string) => void;
  location?: TopicLocationTarget;
  getLocation?: () => TopicLocationTarget | undefined;
  getLocationRequestId?: () => number | undefined;
  topic?: Topic;
  getTopicInput?: () => Topic;
}) {
  const readerData = createEmptyReaderData();
  return renderNativeHook(
    () => {
      const currentTopic = getTopicInput();
      const session = useTopicSessionController({ notify, topic: currentTopic });
      const gateway = useMemo(() => {
        const getReadPlan =
          readGateway.getReadPlan ??
          createSessionReadPlan({
            getIdentityBarriers,
            getIdentityTrust,
            getSessionEpochs,
            getSourceEnabled
          });
        return {
          reading: inactiveReading(),
          getTopicReading: async () => undefined,
          ...readGateway,
          getReadPlan,
          getReadPlans: readGateway.getReadPlans ?? plansFor(getReadPlan)
        } as ReadGateway;
      }, [readGateway, getIdentityBarriers, getIdentityTrust, getSourceEnabled, getSessionEpochs]);
      const controller = useTopicController({
        entryPrefetch,
        routeKey,
        focused: getActive(),
        isSoleTopicRoute,
        appActive: getAppActive(),
        commitReaderData,
        notify,
        onRetryIdentityStatus,
        onNodeSeekTopicVerificationRequired,
        onOpenTopic,
        onReplyLocationResolved,
        readerData,

        showLinuxDoVerification,
        requestYaohuoVerification,
        showYaohuoLogin,
        readGateway: gateway,
        location: getLocation(),
        locationRequestId: getLocationRequestId(),
        topic: currentTopic,
        topicSession: session
      });
      return { controller, session };
    },
    { wrapper: QueryTestWrapper }
  );
}

type TopicHook = Awaited<ReturnType<typeof renderTopicController>>;

export function waitForReplies(hook: TopicHook, expected: readonly Reply[]) {
  return waitFor(() => expect(hook.result.current.controller.topicReplies).toEqual(expected));
}

export function waitForFloors(hook: TopicHook, expected: number[]) {
  return waitFor(() => expect(hook.result.current.controller.topicReplies.map(({ floor }) => floor)).toEqual(expected));
}

export function waitForTopicDetail(hook: TopicHook, expected: TopicDetail) {
  return waitFor(() => expect(hook.result.current.controller.topicDetail).toEqual(expected));
}

export async function expectStableQuotesAfterRerender(hook: TopicHook) {
  const { loadedQuotedReplies, loadingQuotedFloors } = hook.result.current.controller;
  await act(async () => hook.rerender(undefined));

  expect(hook.result.current.controller.loadedQuotedReplies).toBe(loadedQuotedReplies);
  expect(hook.result.current.controller.loadingQuotedFloors).toBe(loadingQuotedFloors);
}

export function setupTopicReads() {
  beforeEach(() => {
    appQueryClient.clear();
    jest.mocked(readHistoryReplyBaseline).mockReset().mockResolvedValue(undefined);
  });

  afterEach(async () => {
    await cleanup();
    await act(async () => {
      await appQueryClient.cancelQueries();
      await Promise.resolve();
    });
    setDiagnosticWriter(null);
  });
}
