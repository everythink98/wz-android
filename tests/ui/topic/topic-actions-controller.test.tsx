import { captureDiagnosticEvents } from '../../helpers/diagnosticEvents';
import type { DiagnosticEvent } from '@/platform/diagnostics/diagnosticPolicy';
import { sqliteParameters as mockSqliteParameters } from '../../helpers/sqliteParameters';
import { projectTestAccountSessions, testAccountUser } from '../../helpers/accountSessions';
import { testPostInteractionReads } from '../topicInteractionFixture';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { Alert } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { act, renderHook as renderNativeHook, waitFor } from '@testing-library/react-native';
import * as DocumentPicker from 'expo-document-picker';
import type { DatabaseSync } from 'node:sqlite';

let mockPollDatabase: DatabaseSync | undefined;
let mockPollSqlFailure = '';
jest.mock('expo-sqlite', () => ({
  openDatabaseAsync: async () => {
    const { DatabaseSync } = jest.requireActual<typeof import('node:sqlite')>('node:sqlite');
    const db = (mockPollDatabase ??= new DatabaseSync(':memory:'));
    const check = (sql: string) => {
      if (mockPollSqlFailure && sql.includes(mockPollSqlFailure)) {
        mockPollSqlFailure = '';
        throw new Error('storage unavailable');
      }
    };
    return {
      execAsync: async (sql: string) => {
        check(sql);
        db.exec(sql);
      },
      runAsync: async (sql: string, ...args: unknown[]) => {
        check(sql);
        return db.prepare(sql).run(...mockSqliteParameters(args));
      },
      getFirstAsync: async (sql: string, ...args: unknown[]) => {
        check(sql);
        return db.prepare(sql).get(...mockSqliteParameters(args)) ?? null;
      },
      getAllAsync: async (sql: string, ...args: unknown[]) => {
        check(sql);
        return db.prepare(sql).all(...mockSqliteParameters(args));
      },
      closeAsync: async () => undefined
    };
  }
}));

jest.mock('@/sources/nodeseek/actionClient', () => ({
  ...jest.requireActual<typeof import('@/sources/nodeseek/actionClient')>('@/sources/nodeseek/actionClient'),
  fetchNodeSeekVoteInfo: jest.fn(),
  runNodeSeekAction: jest.fn()
}));

jest.mock('@/sources/yaohuo/actionClient', () => ({
  runYaohuoAction: jest.fn()
}));

jest.mock('@/sources/linuxdo/actionClient', () => ({
  ...jest.requireActual<typeof import('@/sources/linuxdo/actionClient')>('@/sources/linuxdo/actionClient'),
  runLinuxDoAction: jest.fn()
}));

jest.mock('expo-document-picker', () => ({
  getDocumentAsync: jest.fn()
}));

jest.mock('@/sources/nodeimage/upload', () => ({
  ...jest.requireActual<typeof import('@/sources/nodeimage/upload')>('@/sources/nodeimage/upload'),
  uploadNodeSeekReplyImage: jest.fn()
}));

jest.mock('@/platform/media/prepareUploadImage', () => ({
  prepareUploadImage: async (file: unknown) => ({ file, cleanup: () => undefined })
}));
jest.mock('@/sources/linuxdo/imageUpload', () => ({
  loadLinuxDoUploadRules: async () => ({ allowedExtensions: ['png'], maxImageBytes: 4 * 1024 * 1024 }),
  prepareLinuxDoUploadImage: async (file: unknown) => ({ file, cleanup: () => undefined })
}));
jest.mock('@/platform/media/boundedUploadImage', () => ({
  validateUploadArtifact: () => 128
}));

jest.mock('@/platform/storage/nodeImageCredentials', () => ({
  currentNodeImageApiKeyGeneration: jest.fn()
}));

jest.mock('@/platform/network/managedCookies', () => ({
  readManagedCookieHeader: jest.fn(async () => ({
    status: 'ok',
    header: 'sidyaohuo=test'
  }))
}));

import { fetchNodeSeekVoteInfo, runNodeSeekAction } from '@/sources/nodeseek/actionClient';
import { runYaohuoAction, type YaohuoActionResult } from '@/sources/yaohuo/actionClient';
import type { ReadGateway } from '@/sources/readGateway';
import { runLinuxDoAction } from '@/sources/linuxdo/actionClient';
import { mockUploadReceipt, mockYaohuoUploadCapability } from '../../helpers/uploadReceipt';
import { getLinuxDoCategories } from '@/sources/linuxdo/reader';
import { useTopicActionsController } from '@/features/topic/actions/useTopicActionsController';
import { useTopicSessionController } from '@/features/topic/useTopicSessionController';
import * as replyAttachmentFiles from '@/features/topic/replyAttachmentFiles';
import { cleanupContentSourceQueries } from '@/app/useContentSourceQueryCleanup';
import { removeUnconfirmedForumSourceQueries, resetForumSourceQueries } from '@/features/account/sessionQueryOwnership';
import { appQueryClient, forumQueryKeys, forumWriteReceiptKeys } from '@/platform/query/serverState';
import { prepareForumReplySubmission } from '@/platform/query/forumReplySubmission';
import { captureDiscoursePolicyRead, recordDiscoursePolicyReceipt } from '@/platform/query/discoursePolicyCache';
import { initialForumSessionEpochs, type ForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { currentNodeImageApiKeyGeneration } from '@/platform/storage/nodeImageCredentials';
import { uploadNodeSeekReplyImage } from '@/sources/nodeimage/upload';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
import {
  createSiteSessionStates,
  type SiteSessionStates,
  type SiteSessionViewModels
} from '@/domain/session/siteSessionState';
import type { Reply, Source, TopicDetail, TopicPoll } from '@/domain/forum/models';
import type { DiscoursePostPolicy } from '@/domain/forum/discoursePolicy';
import { focusManager, QueryObserver, type QueryKey } from '@tanstack/react-query';
import {
  prepareReplyContent,
  prepareTopicContent,
  requirePreparedForumContent,
  type PreparedReply
} from '@/domain/forum/topicContentSplit';
import {
  nodeSeekPendingPollToken,
  normalizePendingNodeSeekPoll,
  type ComposerSnapshot
} from '@/domain/forum/structuredComposer';
import {
  WritableSessionBlockedError,
  validateWritableSessionTicket,
  type WritableSessionSnapshot,
  type WritableSessionTicket
} from '@/domain/session/writableSessionGate';
import { readNodeSeekPollJournalEntry, saveNodeSeekPollJournalEntry } from '@/platform/persistence/nodeSeekPollJournal';
import { prepareRequestToSend, RequestCanceledError, RequestTimeoutError } from '@/platform/network/request';
import { LinuxDoCloudflareError } from '@/platform/network/cloudflareChallenge';
import { QueryTestWrapper } from '../QueryTestWrapper';
import { readManagedCookieHeader } from '@/platform/network/managedCookies';
import { useNetworkProxyRuntime } from '@/platform/network/useNetworkProxyRuntime';
import type { NetworkProxyState } from '@/platform/network/networkProxy';

const mockLoadProxy = jest.fn<() => Promise<NetworkProxyState>>();
jest.mock('@/platform/network/networkProxy', () => ({
  ...jest.requireActual<typeof import('@/platform/network/networkProxy')>('@/platform/network/networkProxy'),
  loadNetworkProxyState: () => mockLoadProxy(),
  applyNetworkProxy: async () => ({ ok: true })
}));

const mockRunNodeSeekAction = jest.mocked(runNodeSeekAction);
const runNodeSeekActionActual = jest.requireActual<typeof import('@/sources/nodeseek/actionClient')>(
  '@/sources/nodeseek/actionClient'
).runNodeSeekAction;
const mockFetchNodeSeekVoteInfo = jest.mocked(fetchNodeSeekVoteInfo);
const mockRunYaohuoAction = jest.mocked(runYaohuoAction);
const runYaohuoActionActual = jest.requireActual<typeof import('@/sources/yaohuo/actionClient')>(
  '@/sources/yaohuo/actionClient'
).runYaohuoAction;
const mockRunLinuxDoAction = jest.mocked(runLinuxDoAction);
const runLinuxDoActionActual = jest.requireActual<typeof import('@/sources/linuxdo/actionClient')>(
  '@/sources/linuxdo/actionClient'
).runLinuxDoAction;
const mockGetDocument = jest.mocked(DocumentPicker.getDocumentAsync);
const mockUploadNodeSeekReplyImage = jest.mocked(uploadNodeSeekReplyImage);
const mockCurrentNodeImageGeneration = jest.mocked(currentNodeImageApiKeyGeneration);

const poll: TopicPoll = {
  id: '81',
  title: 'Choose',
  options: [
    { id: '1', label: 'One', count: 2 },
    { id: '2', label: 'Two', count: 3 }
  ]
};

const ownedNodeSeekPoll: TopicPoll = { ...poll, ownerId: '7' };
const pollGroup = { id: 81, name: 'fixture_group' };

function restrictedPollFixture(postId: string, groups?: (typeof pollGroup)[]) {
  const restricted: TopicPoll = { ...poll, name: 'poll', postId, restrictedGroups: [pollGroup.name] };
  const fetcher = jest.fn<typeof fetch>(async (input, init) => {
    prepareRequestToSend(init);
    const url = String(input);
    const pathname = new URL(url).pathname;
    const withUrl = (response: Response) => {
      Object.defineProperty(response, 'url', { value: url, configurable: true });
      return response;
    };
    if (pathname === '/session/current.json')
      return withUrl(Response.json({ current_user: { username: '123', groups } }));
    if (pathname === '/site.json') return withUrl(Response.json({ groups: [pollGroup] }));
    if (pathname === '/latest') return withUrl(new Response('<html></html>'));
    if (pathname === '/session/csrf') return Response.json({ csrf: 'fixture' });
    if (pathname === '/polls/vote') return Response.json({ poll: restricted, vote: ['1'] });
    throw new Error(`Unexpected ${pathname}`);
  });
  mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
  return { restricted, fetcher };
}

const detail: TopicDetail = {
  source: 'nodeseek',
  id: '42',
  title: 'Query mutation',
  author: 'alice',
  url: 'https://www.nodeseek.com/post-42-1',
  createdAt: '2026-07-20T00:00:00.000Z',
  replyCount: 0,
  canCreatePost: true,
  commentId: 420,
  upvoted: false,
  collected: false,
  contentHtml: '<p>body</p>',
  replies: [],
  polls: [poll]
};

const editableReply: Reply = {
  author: 'alice',
  canEdit: true,
  commentId: 101,
  contentHtml: '<p>old</p>',
  contentMarkdown: 'old',
  createdAt: '2026-07-20T00:01:00.000Z',
  floor: 2
};
const discourseReplyPost = { id: 121, post_number: 21, topic_id: 42 };

const ownYaohuoReply = {
  ...editableReply,
  commentId: 9,
  authorId: '123',
  canDelete: true,
  yaohuoDeleteQuote: { userId: '123', money: 60, experience: 20, currency: '妖晶', attachments: 0 }
};

type ActionSource = Exclude<Source, 'v2ex'>;

function loggedInStates(source: ActionSource = 'nodeseek') {
  const states = createSiteSessionStates();
  return createSiteSessionStates({
    [source]: { ...states[source], status: 'logged-in' as const, currentUser: testAccountUser(source) }
  } as Partial<SiteSessionStates>);
}

function nodeSeekLoggedInViewModels() {
  const states = loggedInStates('nodeseek');
  states.nodeseek = {
    ...states.nodeseek,
    currentUser: {
      source: 'nodeseek',
      id: '7',
      username: 'payer',
      url: 'https://www.nodeseek.com/space/7'
    }
  };
  return projectTestAccountSessions(states);
}

function stardustStatusResponse(records: Record<string, unknown>[] = []) {
  return new Response(JSON.stringify({ success: true, records, exist_more: false }));
}

function snapshotWithNodeSeekPoll(localId: string): ComposerSnapshot {
  const poll = normalizePendingNodeSeekPoll({
    localId,
    title: '测试投票',
    multiple: false,
    isPublic: true,
    options: ['A', 'B']
  });
  return {
    revision: 1,
    markdown: `正文前\n\n${nodeSeekPendingPollToken(localId)}\n\n正文后`,
    mode: 'rich',
    isEmpty: false,
    validationIssues: [],
    pendingNodeSeekPolls: [poll]
  };
}

function snapshotWithNodeSeekPolls(markdownLocalIds: string[], sidecarLocalIds = markdownLocalIds): ComposerSnapshot {
  const polls = sidecarLocalIds.map((localId) =>
    normalizePendingNodeSeekPoll({
      localId,
      title: `测试投票 ${localId}`,
      multiple: false,
      isPublic: true,
      options: ['A', 'B']
    })
  );
  return {
    revision: 1,
    markdown: markdownLocalIds.map((localId) => nodeSeekPendingPollToken(localId)).join('\n\n'),
    mode: 'rich',
    isEmpty: false,
    validationIssues: [],
    pendingNodeSeekPolls: polls
  };
}

function detailFor(source: ActionSource, patch: Partial<TopicDetail> = {}): TopicDetail {
  return {
    ...detail,
    source,
    url:
      source === 'linuxdo'
        ? 'https://linux.do/t/query-mutation/42'
        : source === 'yaohuo'
          ? 'https://www.yaohuo.me/bbs/book_view.aspx?id=42&classid=177'
          : detail.url,
    ...patch
  };
}

async function renderActions({
  active = true,
  isRouteFocused,
  sessionEpochs = initialForumSessionEpochs,
  showLinuxDoVerification = jest.fn(),
  ensureNodeImageApiKey = jest.fn(async () => null),
  ensureWritableSession,
  fetcher = jest.fn(async () => new Response('{}')),
  isWritableSessionTicketCurrent,
  notify = jest.fn(),
  onSessionExpired = jest.fn(),
  requestAccountRecheck = jest.fn(),
  readPlanScope = '',
  refreshTopicReplies = jest.fn(async () => 'completed'),
  refreshWholeTopic = jest.fn(async () => 'completed'),
  siteSessionViewModels,
  siteSessionStates,
  topicDetail = detail,
  topicReplies = [],
  interactionReads = {}
}: {
  active?: boolean;
  isRouteFocused?: () => boolean;
  sessionEpochs?: ForumSessionEpochs;
  showLinuxDoVerification?: (message?: string) => void;
  ensureNodeImageApiKey?: () => Promise<string | null>;
  ensureWritableSession?: (source: ActionSource) => Promise<WritableSessionTicket>;
  fetcher?: typeof fetch;
  isWritableSessionTicketCurrent?: (ticket: WritableSessionTicket) => boolean;
  notify?: (message: string) => void;
  onSessionExpired?: (source: ActionSource, requestSessionEpoch: number) => void;
  requestAccountRecheck?: (source: ActionSource, requestSessionEpoch: number, parentTraceId?: string) => void;
  readPlanScope?: string;
  refreshTopicReplies?: () => Promise<unknown>;
  refreshWholeTopic?: () => Promise<unknown>;
  siteSessionViewModels?: SiteSessionViewModels;
  siteSessionStates?: SiteSessionStates;
  topicDetail?: TopicDetail;
  topicReplies?: Reply[];
  interactionReads?: Partial<ReturnType<typeof testPostInteractionReads>>;
} = {}) {
  const hook = await renderNativeHook(
    (props: {
      active?: boolean;
      sessionEpochs: ForumSessionEpochs;
      siteSessionViewModels?: SiteSessionViewModels;
      topicReplies?: Reply[];
      topicDetail?: TopicDetail;
    }) => {
      const sessionViews =
        props.siteSessionViewModels ||
        siteSessionViewModels ||
        projectTestAccountSessions(siteSessionStates || loggedInStates(topicDetail.source as ActionSource));
      const accountScope =
        topicDetail.source === 'v2ex'
          ? ''
          : JSON.stringify([sessionViews[topicDetail.source].currentUser?.id, props.sessionEpochs[topicDetail.source]]);
      const topicSession = useTopicSessionController({ notify, topic: topicDetail, accountScope });
      const actions = useTopicActionsController({
        active: props.active ?? active,
        isRouteFocused,
        sessionEpochs: props.sessionEpochs,
        linuxDoUserAgent: () => 'safe-agent',
        showLinuxDoVerification,
        ensureNodeImageApiKey,
        ensureWritableSession:
          ensureWritableSession ||
          (async (source) => ({
            source,
            identityKey: `${source}:${sessionViews[source].currentUser?.id}`,
            sessionEpoch: props.sessionEpochs[source]
          })),
        fetcher: async (url, init) => {
          const preflightPath = /^https:\/\/linux\.do\/t\/42(?:\/(\d+|posts))?\.json(?:\?|$)/.exec(String(url));
          if (!topicDetail.isPrivateMessage && preflightPath && (!init?.method || init.method === 'GET')) {
            prepareRequestToSend(init);
            return Response.json({
              id: 42,
              archetype: 'regular',
              details: { can_create_post: (props.topicDetail ?? topicDetail).canCreatePost === true },
              post_stream: {
                posts: (props.topicReplies ?? topicReplies).map((reply) => ({
                  id: reply.commentId,
                  topic_id: 42,
                  post_number: reply.floor,
                  can_edit: reply.canEdit
                }))
              }
            });
          }
          const response = await fetcher(url, init);
          return init?.method === 'POST' && /\/(?:uploads\.json|api\/upload|upload\.php|uploadmt)$/.test(url)
            ? mockUploadReceipt(response, url)
            : response;
        },
        isWritableSessionTicketCurrent:
          isWritableSessionTicketCurrent || ((ticket) => ticket.sessionEpoch === props.sessionEpochs[ticket.source]),
        getNodeSeekUserAgent: () => 'safe-agent',
        notify,
        onSessionExpired,
        requestAccountRecheck,
        readGateway: {
          ...testPostInteractionReads(),
          ...interactionReads,
          getReadPlan: (source, operation) => ({
            source,
            operation,
            state: 'ready',
            lane: 'authenticated',
            authenticated: true,
            transport: 'managed-session',
            cacheScope: readPlanScope
          })
        },
        refreshTopicReplies,
        refreshWholeTopic,
        siteSessionViewModels: sessionViews,
        topicDetail: props.topicDetail ?? topicDetail,
        topicReplies: props.topicReplies ?? topicReplies,
        topicSession
      });
      return { actions, topicSession, canReplyAtRender: actions.decisionFor({ action: 'reply' }).allowed };
    },
    {
      initialProps: { sessionEpochs },
      wrapper: QueryTestWrapper
    }
  );
  await act(async () => {
    hook.result.current.topicSession.commands.composer.toggle(true);
  });
  return hook;
}

function seedTopicCache(
  topicDetail: TopicDetail = detail,
  topicReplies: Reply[] = [],
  scope = initialForumSessionEpochs,
  readPlanScope = ''
) {
  const detailKey = forumQueryKeys.topic({
    source: topicDetail.source,
    topicId: topicDetail.id,
    scope,
    readPlanScope,
    expectPrivateMessage: topicDetail.isPrivateMessage
  });
  const repliesKey = forumQueryKeys.replies(detailKey, 'oldest', readPlanScope);
  appQueryClient.setQueryData(detailKey, topicDetail);
  appQueryClient.setQueryData(repliesKey, {
    pages: [{ items: topicReplies, hasMore: false, nextPage: null }],
    pageParams: [null]
  });
  return { detailKey, repliesKey };
}

function observeWriteCaches(...keys: QueryKey[]) {
  const refetch = jest.fn(async () => null);
  const sibling = [...keys[0], 'unrelated'];
  appQueryClient.setQueryData(sibling, 'keep');
  const unsubscribe = keys.map((queryKey) =>
    new QueryObserver(appQueryClient, { queryKey, queryFn: refetch }).subscribe(() => {})
  );
  return () => {
    unsubscribe.forEach((stop) => stop());
    for (const key of keys) expect(appQueryClient.getQueryState(key)?.isInvalidated).toBe(true);
    expect(appQueryClient.getQueryState(sibling)?.isInvalidated).toBe(false);
    expect(refetch).not.toHaveBeenCalled();
  };
}

function expectConfirmedStaleWrite(
  events: DiagnosticEvent[],
  area: DiagnosticEvent['area'],
  operation: DiagnosticEvent['operation']
) {
  const finishes = events.filter(
    (event) => event.area === area && event.operation === operation && event.phase === 'finish'
  );
  expect(finishes).toEqual([expect.objectContaining({ outcome: 'stale', reason: 'stale', serverConfirmed: true })]);
}

describe('topic action query mutations', () => {
  it('opens and submits a verified NodeSeek author reply when cached ownership is implicit', async () => {
    const reply: Reply = { ...editableReply, authorId: '123', canEdit: undefined };
    const topic = detailFor('nodeseek', { replies: [reply] });
    seedTopicCache(topic, [reply]);
    const hook = await renderActions({ topicDetail: topic, topicReplies: [reply] });
    await act(async () => hook.result.current.actions.editReply({ ...reply, canEdit: true }));
    expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe('edit');
    await act(async () => hook.result.current.topicSession.commands.composer.changeContent('修改后的本人回复'));
    await act(async () => hook.result.current.actions.submitReply());
    expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(1);
  });

  function reactionPost(postId: number, id: string | null, count: number) {
    return {
      id: postId,
      post_number: 2,
      username: 'alice',
      cooked: '<p>body</p>',
      created_at: '2026-07-20T00:00:00.000Z',
      actions_summary: [{ id: 2, count, can_act: true, acted: id === 'heart' }],
      like_count: count,
      reactions: id ? [{ id, type: 'emoji', count }] : [],
      current_user_reaction: id ? { id, can_undo: true } : null
    };
  }

  it.each([false, true])(
    'reconciles the confirmed reaction when the route resumes before its receipt: %s',
    async (resume) => {
      const opening = detailFor('linuxdo', { canLike: true, currentUserReaction: null, reactionSummary: [] });
      const { detailKey } = seedTopicCache(opening);
      const receipt = Promise.withResolvers<ReturnType<typeof reactionPost>>();
      mockRunLinuxDoAction.mockImplementationOnce(async (...args) => {
        const input = args[0] as Parameters<typeof runLinuxDoActionActual>[0];
        await input.fetcher!('https://fixture.invalid/reaction', { method: 'PUT' });
        return receipt.promise;
      });
      const fetcher = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        prepareRequestToSend(init);
        return new Response('{}');
      });
      const hook = await renderActions({ topicDetail: opening, fetcher });
      let writing!: Promise<boolean>;
      await act(async () => {
        writing = hook.result.current.actions.reactToPost(opening.commentId!, 'laughing');
      });
      await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
      await hook.rerender({ active: false, sessionEpochs: initialForumSessionEpochs });
      if (resume) await hook.rerender({ active: true, sessionEpochs: initialForumSessionEpochs });
      await act(async () => {
        receipt.resolve(reactionPost(opening.commentId!, 'laughing', 7));
        await writing;
      });
      expect(appQueryClient.getQueryData<TopicDetail>(detailKey)?.reactionSummary).toEqual([
        { id: 'laughing', count: 7 }
      ]);
      expect(appQueryClient.getQueryData<TopicDetail>(detailKey)?.siteExtension?.interactionUnconfirmed).not.toBe(true);
    }
  );

  it('switches and cancels custom reactions on a comment using one request and the returned counts', async () => {
    const events = captureDiagnosticEvents();
    mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
    const reply: Reply = {
      ...editableReply,
      canLike: true,
      currentUserReaction: { id: 'heart', canUndo: true },
      reactionSummary: [{ id: 'heart', count: 3 }]
    };
    const opening = detailFor('linuxdo', { replies: [reply] });
    const { detailKey, repliesKey } = seedTopicCache(opening, [reply]);
    const sameAccountWindows = [
      forumQueryKeys.replies(detailKey, 'oldest', '', 'parent'),
      forumQueryKeys.replies(detailKey, 'newest', '', 'child')
    ];
    const differentEpoch = forumQueryKeys.topic({
      source: 'linuxdo',
      topicId: opening.id,
      scope: { ...initialForumSessionEpochs, linuxdo: initialForumSessionEpochs.linuxdo + 1 }
    });
    const differentReadPlan = forumQueryKeys.topic({
      source: 'linuxdo',
      topicId: opening.id,
      readPlanScope: 'public-only',
      scope: initialForumSessionEpochs
    });
    const unrelatedWindows = [
      forumQueryKeys.replies(differentEpoch, 'oldest', '', 'old-account'),
      forumQueryKeys.replies(differentReadPlan, 'oldest', '', 'other-topic-plan'),
      forumQueryKeys.replies(detailKey, 'oldest', 'public-only', 'other-reply-plan')
    ];
    for (const key of [...sameAccountWindows, ...unrelatedWindows]) {
      appQueryClient.setQueryData(key, appQueryClient.getQueryData(repliesKey));
    }
    let selected: string | null = 'bili_057';
    const fetcher = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      prepareRequestToSend(init);
      return new Response(
        JSON.stringify(String(input).endsWith('/session/csrf') ? { csrf: 'token' } : reactionPost(101, selected, 7))
      );
    });
    const hook = await renderActions({ topicDetail: opening, topicReplies: [reply], fetcher });
    await act(async () => {
      expect(await hook.result.current.actions.reactToPost(101, 'bili_057')).toBe(true);
    });
    const cache = (key = repliesKey) =>
      appQueryClient.getQueryData<{ pages: { items: Reply[] }[] }>(key)?.pages[0].items[0];
    expect(cache()).toMatchObject({
      currentUserReaction: { id: 'bili_057', canUndo: true },
      reactionSummary: [{ id: 'bili_057', count: 7 }]
    });
    for (const key of sameAccountWindows) expect(cache(key)).toEqual(cache());
    for (const key of unrelatedWindows) expect(cache(key)).toEqual(reply);
    expect(appQueryClient.getQueryData<TopicDetail>(detailKey)?.replies[0].currentUserReaction?.id).toBe('bili_057');
    selected = null;
    await act(async () => {
      await hook.result.current.actions.reactToPost(101);
    });
    expect(cache()?.currentUserReaction).toBeNull();
    for (const key of sameAccountWindows) expect(cache(key)).toEqual(cache());
    for (const key of unrelatedWindows) expect(cache(key)).toEqual(reply);
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ phase: 'apply', requestType: 'toggle-reaction', mode: 'add', localApplied: true }),
        expect.objectContaining({ phase: 'apply', requestType: 'toggle-reaction', mode: 'remove', localApplied: true }),
        expect.objectContaining({ phase: 'parse', requestType: 'toggle-reaction', state: 'confirmed' })
      ])
    );
    expect(JSON.stringify(events)).not.toMatch(/bili_057|token|alice/);
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'PUT').map(([url]) => String(url))).toEqual([
      'https://linux.do/discourse-reactions/posts/101/custom-reactions/bili_057/toggle.json',
      'https://linux.do/discourse-reactions/posts/101/custom-reactions/bili_057/toggle.json'
    ]);
  });

  it('blocks concurrent reactions and boosts on one post and rolls back an explicit rejection', async () => {
    const events = captureDiagnosticEvents();
    mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
    const opening = detailFor('linuxdo', {
      canLike: true,
      currentUserReaction: null,
      reactionSummary: [],
      siteExtension: { boosts: [], canBoost: true }
    });
    const { detailKey } = seedTopicCache(opening);
    const pendingResponse = Promise.withResolvers<Response>();
    const fetcher = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      prepareRequestToSend(init);
      return String(input).endsWith('/session/csrf') ? new Response('{"csrf":"token"}') : pendingResponse.promise;
    });
    const hook = await renderActions({ topicDetail: opening, fetcher });
    let first!: Promise<boolean>;
    await act(async () => {
      first = hook.result.current.actions.reactToPost(opening.commentId!, 'laughing');
    });
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    expect(appQueryClient.getQueryData<TopicDetail>(detailKey)?.currentUserReaction?.id).toBe('laughing');
    try {
      await act(async () => {
        expect(await hook.result.current.actions.reactToPost(opening.commentId!, 'heart')).toBe(false);
        hook.result.current.actions.openBoostComposer(opening.commentId!);
      });
      await act(async () => hook.result.current.actions.changeBoostContent('合影'));
      expect(hook.result.current.actions.decisionFor({ action: 'boost', target: opening }).reason).toBe('pending');
      await act(async () => {
        expect(await hook.result.current.actions.submitBoost()).toBe(false);
      });
    } finally {
      await act(async () => {
        pendingResponse.resolve(new Response('{"errors":["too many"]}', { status: 429 }));
        await first;
      });
    }
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(appQueryClient.getQueryData<TopicDetail>(detailKey)?.currentUserReaction).toBeNull();
    expect(appQueryClient.getQueryData<TopicDetail>(detailKey)?.siteExtension?.interactionUnconfirmed).not.toBe(true);
    expect(events).toContainEqual(
      expect.objectContaining({
        phase: 'rollback',
        state: 'local',
        requestType: 'toggle-reaction',
        isServerRejected: true
      })
    );
  });

  it.each([
    { stage: 'token', challenge: true, writes: 0 },
    { stage: 'reaction', challenge: true, writes: 1 },
    { stage: 'reaction', challenge: false, writes: 1 }
  ])(
    'routes a $stage rejection to website verification only for CF ($challenge)',
    async ({ stage, challenge, writes }) => {
      mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
      const opening = detailFor('linuxdo', { canLike: true, currentUserReaction: null });
      const { detailKey } = seedTopicCache(opening);
      const showLinuxDoVerification = jest.fn();
      const fetcher = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        prepareRequestToSend(init);
        if (String(input).endsWith('/session/csrf') && stage !== 'token') return Response.json({ csrf: 'fixture' });
        return challenge
          ? new Response('<title>Just a moment...</title>', {
              status: 403,
              headers: { 'cf-mitigated': 'challenge', 'content-type': 'text/html' }
            })
          : Response.json({ errors: ['permission denied'] }, { status: 403 });
      });
      const hook = await renderActions({ topicDetail: opening, showLinuxDoVerification, fetcher });
      await act(async () => {
        await expect(hook.result.current.actions.reactToPost(opening.commentId!)).resolves.toBe(false);
      });
      expect(showLinuxDoVerification).toHaveBeenCalledTimes(Number(challenge));
      expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(writes);
      expect(appQueryClient.getQueryData<TopicDetail>(detailKey)?.siteExtension?.interactionUnconfirmed === true).toBe(
        stage === 'reaction' && challenge
      );
      if (challenge) {
        expect(showLinuxDoVerification).toHaveBeenCalledWith(
          'linux.do 需要完成 Cloudflare 验证',
          expect.objectContaining({ kind: 'website', isCurrent: expect.any(Function) })
        );
      }
    }
  );

  it('adds short text and custom emoji to the target comment without creating a floor', async () => {
    const events = captureDiagnosticEvents();
    mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
    const reply: Reply = { ...editableReply, siteExtension: { boosts: [], canBoost: true } };
    const opening = detailFor('linuxdo', { replies: [reply], replyCount: 1 });
    const { detailKey, repliesKey } = seedTopicCache(opening, [reply]);
    const created = {
      id: 99,
      cooked: '<p>合影 <img class="emoji" alt=":bili_057:" src="/bili.png"></p>',
      can_delete: true,
      user: { id: 7, username: 'alice' }
    };
    const fetcher = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      prepareRequestToSend(init);
      if (init?.method === 'POST') {
        appQueryClient.setQueryData<{ pages: { items: Reply[] }[] }>(
          repliesKey,
          (current) =>
            current && {
              ...current,
              pages: current.pages.map((page) => ({
                ...page,
                items: page.items.map((item) => ({ ...item, siteExtension: { ...item.siteExtension, boostCount: 4 } }))
              }))
            }
        );
      }
      return new Response(JSON.stringify(String(input).endsWith('/session/csrf') ? { csrf: 'token' } : created));
    });
    const hook = await renderActions({ topicDetail: opening, topicReplies: [reply], fetcher });
    await act(async () => hook.result.current.actions.openBoostComposer(opening.commentId!));
    await act(async () => hook.result.current.actions.changeBoostContent('主楼草稿'));
    await act(async () => hook.result.current.actions.openBoostComposer(101));
    await act(async () => hook.result.current.actions.changeBoostContent('合影 :bili_057:'));
    await act(async () => {
      expect(await hook.result.current.actions.submitBoost()).toBe(true);
    });
    const target = appQueryClient.getQueryData<{ pages: { items: Reply[] }[] }>(repliesKey)?.pages[0].items[0];
    expect(target?.siteExtension).toMatchObject({
      boostCount: 5,
      boosts: [
        { id: 99, content: [{ text: '合影 ' }, { emoji: ':bili_057:', imageUrl: 'https://linux.do/bili.png' }] }
      ],
      canBoost: false
    });
    expect(appQueryClient.getQueryData<TopicDetail>(detailKey)?.replyCount).toBe(1);
    expect(hook.result.current.actions.boostComposer).toBeNull();
    await act(async () => hook.result.current.actions.openBoostComposer(opening.commentId!));
    expect(hook.result.current.actions.boostComposer?.content).toBe('主楼草稿');
    const writes = fetcher.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(writes).toHaveLength(1);
    expect(String(writes[0][0])).toBe('https://linux.do/discourse-boosts/posts/101/boosts.json');
    expect(new URLSearchParams(String(writes[0][1]?.body)).get('raw')).toBe('合影 :bili_057:');
    const intent = events.find((event) => event.phase === 'intent' && event.requestType === 'create-boost');
    expect(intent).toMatchObject({ topicRef: expect.stringMatching(/^topic-\d+$/), floor: 2 });
    const reconciliation = events.find(
      (event) => event.operation === 'interaction-reconcile' && event.phase === 'intent'
    );
    expect(reconciliation).toMatchObject({ parentTraceId: intent?.traceId });
    expect(events).toContainEqual(
      expect.objectContaining({
        operation: 'interaction-reconcile',
        phase: 'finish',
        traceId: reconciliation?.traceId,
        outcome: 'failure'
      })
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        traceId: intent?.traceId,
        phase: 'finish',
        outcome: 'partial',
        reason: 'refresh_failed'
      })
    );
    expect(JSON.stringify(events)).not.toMatch(/合影|bili_057|alice|token/);
  });

  it.each(['lost response', 'HTTP 503'])(
    'preserves a boost draft after %s and only reads on retry',
    async (failure) => {
      const events = captureDiagnosticEvents();
      mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
      const opening = detailFor('linuxdo', { siteExtension: { boosts: [], canBoost: true } });
      const { detailKey } = seedTopicCache(opening);
      const fetcher = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        prepareRequestToSend(init);
        if (String(input).endsWith('/session/csrf')) return new Response('{"csrf":"token"}');
        if (failure === 'HTTP 503') return new Response('{"errors":["结果未能返回"]}', { status: 503 });
        throw new Error('response lost');
      });
      const hook = await renderActions({ topicDetail: opening, fetcher });
      await act(async () => hook.result.current.actions.openBoostComposer(opening.commentId!));
      await act(async () => hook.result.current.actions.changeBoostContent('合影'));
      await act(async () => {
        expect(await hook.result.current.actions.submitBoost()).toBe(false);
      });
      expect(hook.result.current.actions.boostComposer?.content).toBe('合影');
      expect(appQueryClient.getQueryData<TopicDetail>(detailKey)?.siteExtension?.interactionUnconfirmed).toBe(true);
      await act(async () => {
        await hook.result.current.actions.submitBoost();
      });
      await hook.unmount();
      const reopened = await renderActions({ topicDetail: opening, fetcher });
      await act(async () => reopened.result.current.actions.openBoostComposer(opening.commentId!));
      await act(async () => reopened.result.current.actions.changeBoostContent('合影'));
      await act(async () => {
        await reopened.result.current.actions.submitBoost();
      });
      expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
      expect(events).toContainEqual(
        expect.objectContaining({
          phase: 'apply',
          state: 'unconfirmed',
          didDispatch: true,
          serverConfirmed: false,
          requestType: 'create-boost',
          reason: 'unconfirmed'
        })
      );
      expect(events).toContainEqual(
        expect.objectContaining({ operation: 'interaction-reconcile', phase: 'finish', outcome: 'failure' })
      );
    }
  );

  it('links a boost deletion to its authoritative post reconciliation without logging private fields', async () => {
    const events = captureDiagnosticEvents();
    mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
    const boost = {
      id: 91827,
      user: { source: 'linuxdo' as const, username: 'PRIVATE_USER', url: 'https://linux.do/u/private' },
      content: [{ text: 'PRIVATE_BOOST' }],
      canDelete: true
    };
    const reply: Reply = { ...editableReply, siteExtension: { boosts: [boost], boostCount: 1 } };
    const opening = detailFor('linuxdo', { replies: [reply] });
    const { repliesKey } = seedTopicCache(opening, [reply]);
    const getReply = jest.fn<ReturnType<typeof testPostInteractionReads>['getReply']>(async () =>
      prepareReplyContent({ ...reply, siteExtension: { boosts: [], boostCount: 0, canBoost: true } }, 'linuxdo')
    );
    const fetcher = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      prepareRequestToSend(init);
      return new Response(String(input).endsWith('/session/csrf') ? '{"csrf":"PRIVATE_CSRF"}' : '{}');
    });
    jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
      buttons?.find((button) => button.text === '删除')?.onPress?.();
    });
    const hook = await renderActions({
      topicDetail: opening,
      topicReplies: [reply],
      fetcher,
      interactionReads: { getReply }
    });
    await act(async () => hook.result.current.actions.deleteBoost(101, boost.id));
    await waitFor(() => expect(getReply).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(hook.result.current.actions.actionBusy).toBe(false));
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(1);
    expect(
      appQueryClient.getQueryData<{ pages: { items: Reply[] }[] }>(repliesKey)?.pages[0].items[0].siteExtension
    ).toMatchObject({ boosts: [], boostCount: 0, canBoost: true });
    const intent = events.find((event) => event.phase === 'intent' && event.requestType === 'delete-boost');
    expect(intent).toBeDefined();
    const reconciliation = events.find(
      (event) => event.phase === 'intent' && event.operation === 'interaction-reconcile'
    );
    expect(reconciliation).toMatchObject({ parentTraceId: intent?.traceId });
    expect(events).toContainEqual(
      expect.objectContaining({
        traceId: reconciliation?.traceId,
        phase: 'finish',
        outcome: 'success',
        state: 'confirmed'
      })
    );
    expect(events).toContainEqual(
      expect.objectContaining({ traceId: intent?.traceId, phase: 'finish', outcome: 'success' })
    );
    expect(JSON.stringify(events)).not.toMatch(/PRIVATE_|91827/);
  });

  it('keeps an incomplete reaction response unconfirmed and records its parse failure', async () => {
    const events = captureDiagnosticEvents();
    mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
    const opening = detailFor('linuxdo', { canLike: true, currentUserReaction: null });
    const { detailKey } = seedTopicCache(opening);
    const fetcher = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      prepareRequestToSend(init);
      return new Response(String(input).endsWith('/session/csrf') ? '{"csrf":"PRIVATE_CSRF"}' : '{}');
    });
    const hook = await renderActions({ topicDetail: opening, fetcher });
    await act(async () => {
      expect(await hook.result.current.actions.reactToPost(opening.commentId!, 'heart')).toBe(false);
    });
    expect(appQueryClient.getQueryData<TopicDetail>(detailKey)?.siteExtension?.interactionUnconfirmed).toBe(true);
    expect(events).toContainEqual(
      expect.objectContaining({ phase: 'finish', outcome: 'failure', reason: 'invalid_response' })
    );
    expect(events.some((event) => event.serverConfirmed === true)).toBe(false);
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain('PRIVATE_CSRF');
  });

  it('records a stale post reconciliation without reading through a changed identity', async () => {
    const events = captureDiagnosticEvents();
    const opening = detailFor('linuxdo');
    seedTopicCache(opening);
    const getReply = jest.fn<ReturnType<typeof testPostInteractionReads>['getReply']>();
    const hook = await renderActions({
      topicDetail: opening,
      isWritableSessionTicketCurrent: () => false,
      interactionReads: { getReply }
    });
    await act(async () => {
      expect(await hook.result.current.actions.recheckLinuxDoPost(opening.commentId!)).toBe(false);
    });
    expect(getReply).not.toHaveBeenCalled();
    expect(events).toContainEqual(
      expect.objectContaining({
        operation: 'interaction-reconcile',
        phase: 'finish',
        outcome: 'stale',
        reason: 'stale'
      })
    );
  });

  it.each(['config loaded', 'verification required'])(
    'stops a reaction after leaving the route while settings are loading (%s)',
    async (result) => {
      const opening = detailFor('linuxdo', { canLike: true, currentUserReaction: null });
      seedTopicCache(opening);
      const showLinuxDoVerification = jest.fn();
      const loading =
        Promise.withResolvers<
          Awaited<ReturnType<ReturnType<typeof testPostInteractionReads>['getLinuxDoInteractionConfig']>>
        >();
      const hook = await renderActions({
        showLinuxDoVerification,
        topicDetail: opening,
        interactionReads: { getLinuxDoInteractionConfig: () => loading.promise }
      });
      let pending!: Promise<boolean>;
      await act(async () => {
        pending = hook.result.current.actions.reactToPost(opening.commentId!, 'heart');
      });
      await hook.rerender({ active: false, sessionEpochs: initialForumSessionEpochs });
      await act(async () => {
        if (result === 'config loaded') loading.resolve(await testPostInteractionReads().getLinuxDoInteractionConfig());
        else loading.reject(new LinuxDoCloudflareError());
        await expect(pending).resolves.toBe(false);
      });
      expect(mockRunLinuxDoAction).not.toHaveBeenCalled();
      expect(showLinuxDoVerification).not.toHaveBeenCalled();
    }
  );

  it.each(['opening', 'reply'] as const)(
    'shares an in-flight %s interaction recheck and permits a later read',
    async (target) => {
      const reply: Reply = { ...editableReply, canLike: true, currentUserReaction: null };
      const opening = detailFor('linuxdo', { canLike: true, currentUserReaction: null, replies: [reply] });
      seedTopicCache(opening, [reply]);
      const postId = target === 'opening' ? opening.commentId! : reply.commentId!;
      const result = prepareReplyContent(
        { ...reply, commentId: postId, floor: target === 'opening' ? 1 : 2 },
        'linuxdo'
      );
      const response = Promise.withResolvers<PreparedReply>();
      const getReply = jest.fn<ReturnType<typeof testPostInteractionReads>['getReply']>(() => response.promise);
      const hook = await renderActions({ topicDetail: opening, topicReplies: [reply], interactionReads: { getReply } });
      let first!: Promise<boolean>;
      let second!: Promise<boolean>;
      await act(async () => {
        first = hook.result.current.actions.recheckLinuxDoPost(postId);
        second = hook.result.current.actions.recheckLinuxDoPost(postId);
      });
      const concurrentRequests = getReply.mock.calls.length;
      await act(async () => {
        response.resolve(result);
        expect(await first).toBe(true);
        expect(await second).toBe(true);
      });
      await act(async () => {
        expect(await hook.result.current.actions.recheckLinuxDoPost(postId)).toBe(true);
      });
      await hook.unmount();
      expect(concurrentRequests).toBe(1);
      expect(getReply).toHaveBeenCalledTimes(2);
    }
  );

  it('keeps a confirmed reaction when an earlier interaction recheck ignores cancellation', async () => {
    mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
    const opening = detailFor('linuxdo', { canLike: true, currentUserReaction: null, reactionSummary: [] });
    const { detailKey } = seedTopicCache(opening);
    const response = Promise.withResolvers<PreparedReply>();
    const getReply = jest.fn<ReturnType<typeof testPostInteractionReads>['getReply']>(() => response.promise);
    const fetcher = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      prepareRequestToSend(init);
      return new Response(
        JSON.stringify(
          String(input).endsWith('/session/csrf') ? { csrf: 'token' } : reactionPost(opening.commentId!, 'laughing', 1)
        )
      );
    });
    const hook = await renderActions({ topicDetail: opening, fetcher, interactionReads: { getReply } });
    let pending!: Promise<boolean>;
    await act(async () => {
      pending = hook.result.current.actions.recheckLinuxDoPost(opening.commentId!);
    });
    await act(async () => {
      expect(await hook.result.current.actions.reactToPost(opening.commentId!, 'laughing')).toBe(true);
    });
    expect(appQueryClient.getQueryData<TopicDetail>(detailKey)?.currentUserReaction?.id).toBe('laughing');
    const aborted = getReply.mock.calls[0][0].signal?.aborted;
    let reconciled: boolean | undefined;
    await act(async () => {
      response.resolve(
        prepareReplyContent(
          {
            ...editableReply,
            commentId: opening.commentId!,
            floor: 1,
            canLike: true,
            currentUserReaction: null,
            reactionSummary: []
          },
          'linuxdo'
        )
      );
      reconciled = await pending;
    });
    const current = appQueryClient.getQueryData<TopicDetail>(detailKey)?.currentUserReaction;
    await hook.unmount();
    expect(current?.id).toBe('laughing');
    expect(aborted).toBe(true);
    expect(reconciled).toBe(false);
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(1);
  });

  it('blocks manual interaction reads while a post mutation is pending', async () => {
    mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
    const opening = detailFor('linuxdo', { canLike: true, currentUserReaction: null, reactionSummary: [] });
    const { detailKey } = seedTopicCache(opening);
    const writeResponse = Promise.withResolvers<Response>();
    const readResponse = Promise.withResolvers<PreparedReply>();
    const getReply = jest.fn<ReturnType<typeof testPostInteractionReads>['getReply']>(() => readResponse.promise);
    const fetcher = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      prepareRequestToSend(init);
      return String(input).endsWith('/session/csrf') ? new Response('{"csrf":"token"}') : writeResponse.promise;
    });
    const hook = await renderActions({ topicDetail: opening, fetcher, interactionReads: { getReply } });
    let mutation!: Promise<boolean>;
    let recheck!: Promise<boolean>;
    await act(async () => {
      mutation = hook.result.current.actions.reactToPost(opening.commentId!, 'laughing');
    });
    await waitFor(() => expect(fetcher.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(true));
    await act(async () => {
      recheck = hook.result.current.actions.recheckLinuxDoPost(opening.commentId!);
    });
    const readsDuringWrite = getReply.mock.calls.length;
    await act(async () => {
      writeResponse.resolve(new Response(JSON.stringify(reactionPost(opening.commentId!, 'laughing', 1))));
      expect(await mutation).toBe(true);
    });
    let reconciled: boolean | undefined;
    await act(async () => {
      readResponse.resolve(
        prepareReplyContent(
          {
            ...editableReply,
            commentId: opening.commentId!,
            floor: 1,
            canLike: true,
            currentUserReaction: null,
            reactionSummary: []
          },
          'linuxdo'
        )
      );
      reconciled = await recheck;
    });
    const current = appQueryClient.getQueryData<TopicDetail>(detailKey)?.currentUserReaction;
    await hook.unmount();
    expect(current?.id).toBe('laughing');
    expect(readsDuringWrite).toBe(0);
    expect(reconciled).toBe(false);
  });

  it('keeps a replacement recheck reserved after a canceled route read finishes late', async () => {
    const opening = detailFor('linuxdo', { canLike: true });
    seedTopicCache(opening);
    const obsolete = Promise.withResolvers<PreparedReply>();
    const replacement = Promise.withResolvers<PreparedReply>();
    const getReply = jest
      .fn<ReturnType<typeof testPostInteractionReads>['getReply']>()
      .mockImplementationOnce(() => obsolete.promise)
      .mockImplementation(() => replacement.promise);
    const result = prepareReplyContent({ ...editableReply, commentId: opening.commentId!, floor: 1 }, 'linuxdo');
    const hook = await renderActions({ topicDetail: opening, interactionReads: { getReply } });
    let first!: Promise<boolean>;
    let second!: Promise<boolean>;
    let shared!: Promise<boolean>;
    await act(async () => {
      first = hook.result.current.actions.recheckLinuxDoPost(opening.commentId!);
    });
    await hook.rerender({ active: false, sessionEpochs: initialForumSessionEpochs });
    await hook.rerender({ active: true, sessionEpochs: initialForumSessionEpochs });
    await act(async () => {
      second = hook.result.current.actions.recheckLinuxDoPost(opening.commentId!);
    });
    await act(async () => {
      obsolete.resolve(result);
      expect(await first).toBe(false);
    });
    await act(async () => {
      shared = hook.result.current.actions.recheckLinuxDoPost(opening.commentId!);
    });
    await act(async () => {
      replacement.resolve(result);
      expect(await second).toBe(true);
      expect(await shared).toBe(true);
    });
    await hook.unmount();
    expect(getReply).toHaveBeenCalledTimes(2);
  });

  const policy: DiscoursePostPolicy = {
    postId: '121',
    version: '1',
    acceptLabel: '我已知晓此更新内容',
    revokeLabel: '等我再仔细阅读一番',
    accepted: false,
    revoked: false,
    canAccept: true,
    canRevoke: false
  };

  it('reuses the reply window while typing and checks new replies for restricted polls', async () => {
    const reads = { polls: 0, policies: 0 };
    const replies = Array.from({ length: 1000 }, (_, index): Reply => ({
      author: 'reader',
      contentHtml: '<p>body</p>',
      createdAt: '',
      commentId: index + 1,
      get polls() {
        reads.polls++;
        return undefined;
      },
      get policy() {
        reads.policies++;
        return undefined;
      }
    }));
    const topic = detailFor('linuxdo', { polls: [] });
    const { restricted, fetcher } = restrictedPollFixture('1001', [pollGroup]);
    const hook = await renderActions({ topicDetail: topic, topicReplies: replies, fetcher });
    expect(reads).toEqual({ polls: replies.length, policies: 0 });
    for (const draft of ['one', 'two', 'three']) {
      await act(async () => hook.result.current.topicSession.commands.composer.changeContent(draft));
    }
    expect(hook.result.current.topicSession.state.replyContent).toBe('three');
    expect(reads).toEqual({ polls: replies.length, policies: 0 });
    expect(fetcher).not.toHaveBeenCalled();

    await hook.rerender({
      sessionEpochs: initialForumSessionEpochs,
      topicReplies: [...replies, { ...editableReply, commentId: 1001, polls: [restricted] }]
    });
    await waitFor(() =>
      expect(hook.result.current.actions.decisionFor({ action: 'vote', poll: restricted }).allowed).toBe(true)
    );
    expect(reads).toEqual({ polls: replies.length * 2, policies: 0 });
  });

  it('submits a policy once and explicitly rereads a topic whose automatic query is disabled', async () => {
    mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
    const opening = detailFor('linuxdo', { policy });
    const { detailKey } = seedTopicCache(opening);
    const transport = Promise.withResolvers<Response>();
    const fetcher = jest.fn(async (input: RequestInfo | URL) =>
      String(input).endsWith('/session/csrf') ? new Response('{"csrf":"token"}') : transport.promise
    );
    const read = jest.fn(async () => ({
      ...opening,
      policy: { ...policy, accepted: true, canAccept: false, canRevoke: true }
    }));
    const observer = new QueryObserver(appQueryClient, {
      queryKey: detailKey,
      queryFn: read,
      staleTime: Infinity,
      enabled: false
    });
    const unsubscribe = observer.subscribe(() => {});
    const refreshWholeTopic = jest.fn(async () => ((await observer.refetch()).isError ? 'failed' : 'completed'));
    const hook = await renderActions({ topicDetail: opening, fetcher, refreshWholeTopic });
    let pending!: Promise<void>;
    await act(async () => {
      pending = hook.result.current.actions.setPolicyAcceptance(policy, true);
      await hook.result.current.actions.setPolicyAcceptance(policy, true);
    });
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    expect(appQueryClient.getQueryData<TopicDetail>(detailKey)?.policy?.accepted).toBe(false);
    expect(hook.result.current.actions.actionBusy).toBe(true);
    await act(async () => {
      transport.resolve(new Response('{"success":"OK"}'));
      await pending;
    });
    expect(fetcher.mock.calls.map(([input]) => String(input))).toEqual([
      'https://linux.do/session/csrf',
      'https://linux.do/policy/accept'
    ]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(refreshWholeTopic).toHaveBeenCalledTimes(1);
    expect(appQueryClient.getQueryData<TopicDetail>(detailKey)?.policy?.accepted).toBe(true);
    unsubscribe();
  });

  it('keeps an unknown policy response unconfirmed without an optimistic cache change', async () => {
    mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
    const opening = detailFor('linuxdo', { policy });
    const { detailKey } = seedTopicCache(opening);
    const notify = jest.fn();
    const fetcher = jest.fn(
      async (input: RequestInfo | URL) =>
        new Response(String(input).endsWith('/session/csrf') ? '{"csrf":"token"}' : '{}')
    );
    const hook = await renderActions({ topicDetail: opening, fetcher, notify });
    await act(async () => {
      await hook.result.current.actions.setPolicyAcceptance(policy, true);
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(appQueryClient.getQueryData<TopicDetail>(detailKey)?.policy?.accepted).toBe(false);
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('核对'));
    expect(notify).not.toHaveBeenCalledWith(expect.stringContaining('已确认阅读'));
  });

  it('blocks resubmitting a confirmed policy until a later server read matches the submitted acceptance', async () => {
    mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
    const opening = detailFor('linuxdo', { policy });
    const { detailKey } = seedTopicCache(opening);
    const read = jest.fn(async (): Promise<TopicDetail> => {
      throw new Error('refresh offline');
    });
    const observer = new QueryObserver(appQueryClient, {
      queryKey: detailKey,
      queryFn: read,
      staleTime: Infinity,
      retry: false,
      enabled: false
    });
    const unsubscribe = observer.subscribe(() => {});
    const fetcher = jest.fn(
      async (input: RequestInfo | URL) =>
        new Response(String(input).endsWith('/session/csrf') ? '{"csrf":"token"}' : '{"success":true}')
    );
    const refreshWholeTopic = jest.fn(async () => ((await observer.refetch()).isError ? 'failed' : 'completed'));
    const hook = await renderActions({ topicDetail: opening, fetcher, refreshWholeTopic });
    await act(async () => {
      await hook.result.current.actions.setPolicyAcceptance(policy, true);
    });
    expect(hook.result.current.actions.policySubmissions[policy.postId]).toMatchObject({
      postId: policy.postId,
      accepted: true
    });
    expect(appQueryClient.getQueryData<TopicDetail>(detailKey)?.policy?.accepted).toBe(false);
    for (const active of [false, true]) {
      await hook.rerender({ active, sessionEpochs: initialForumSessionEpochs });
      expect(hook.result.current.actions.policySubmissions[policy.postId]).toMatchObject({ accepted: true });
    }
    await hook.rerender({
      sessionEpochs: initialForumSessionEpochs,
      topicDetail: { ...opening, policy: { ...policy } }
    });
    await act(async () => {
      await hook.result.current.actions.setPolicyAcceptance(policy, true);
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
    const refreshed = { ...opening, policy: { ...policy, accepted: true, canAccept: false, canRevoke: true } };
    await hook.rerender({ sessionEpochs: initialForumSessionEpochs, topicDetail: refreshed });
    expect(hook.result.current.actions.policySubmissions[policy.postId]).toMatchObject({ accepted: true });
    read.mockImplementation(async () => {
      const observe = captureDiscoursePolicyRead(
        appQueryClient,
        { identityKey: `linuxdo:${testAccountUser('linuxdo').id}`, sessionEpoch: 0 },
        opening.id
      );
      return observe(refreshed);
    });
    await act(async () => {
      await observer.refetch();
    });
    await hook.rerender({ sessionEpochs: initialForumSessionEpochs, topicDetail: refreshed });
    expect(hook.result.current.actions.policySubmissions).toEqual({});
    unsubscribe();
  });

  it('blocks an announcement whose acknowledgement was recorded outside the topic route', async () => {
    const opening = detailFor('linuxdo', { policy });
    seedTopicCache(opening);
    const account = { identityKey: `linuxdo:${testAccountUser('linuxdo').id}`, sessionEpoch: 0 };
    const fetcher = jest.fn<typeof fetch>();
    await act(async () => {
      recordDiscoursePolicyReceipt(appQueryClient, account, {
        postId: policy.postId,
        version: policy.version,
        accepted: true
      });
    });
    const hook = await renderActions({ topicDetail: opening, fetcher });
    expect(hook.result.current.actions.policySubmissions[policy.postId]).toMatchObject({ accepted: true });
    await act(async () => {
      await hook.result.current.actions.setPolicyAcceptance(policy, true);
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('rechecks the writable policy ticket after CSRF before sending the PUT', async () => {
    mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
    const opening = detailFor('linuxdo', { policy });
    seedTopicCache(opening);
    let current = true;
    const fetcher = jest.fn(async (input: RequestInfo | URL) => {
      current = false;
      return new Response(String(input).endsWith('/session/csrf') ? '{"csrf":"token"}' : '{"success":true}');
    });
    const hook = await renderActions({ topicDetail: opening, fetcher, isWritableSessionTicketCurrent: () => current });
    await act(async () => {
      await hook.result.current.actions.setPolicyAcceptance(policy, true);
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(hook.result.current.actions.policySubmissions).toEqual({});
  });

  it.each(['background', 'account', 'topic', 'unmount'] as const)(
    'cancels policy transport during CSRF after %s and sends no late PUT',
    async (change) => {
      mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
      const opening = detailFor('linuxdo', { policy });
      seedTopicCache(opening);
      const csrf = Promise.withResolvers<Response>();
      let signal: AbortSignal | null | undefined;
      const fetcher = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        signal = init?.signal;
        return csrf.promise;
      });
      const notify = jest.fn();
      const hook = await renderActions({ topicDetail: opening, fetcher, notify });
      let pending!: Promise<void>;
      await act(async () => {
        pending = hook.result.current.actions.setPolicyAcceptance(policy, true);
      });
      await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
      await act(async () => {
        if (change === 'unmount') await hook.unmount();
        else
          await hook.rerender({
            active: change !== 'background',
            sessionEpochs: { ...initialForumSessionEpochs, linuxdo: change === 'account' ? 1 : 0 },
            topicDetail: change === 'topic' ? { ...opening, id: '43' } : opening
          });
      });
      expect(signal?.aborted).toBe(true);
      await act(async () => {
        csrf.resolve(new Response('{"csrf":"token"}'));
        await pending;
      });
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(notify).not.toHaveBeenCalled();
    }
  );

  it('ignores a late policy PUT success after the account changes', async () => {
    mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
    const opening = detailFor('linuxdo', { policy });
    seedTopicCache(opening);
    const response = Promise.withResolvers<Response>();
    const fetcher = jest.fn(async (input: RequestInfo | URL) =>
      String(input).endsWith('/session/csrf') ? new Response('{"csrf":"token"}') : response.promise
    );
    const notify = jest.fn();
    const hook = await renderActions({ topicDetail: opening, fetcher, notify });
    let pending!: Promise<void>;
    await act(async () => {
      pending = hook.result.current.actions.setPolicyAcceptance(policy, true);
    });
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    await hook.rerender({ sessionEpochs: { ...initialForumSessionEpochs, linuxdo: 1 } });
    await act(async () => {
      response.resolve(new Response('{"success":true}'));
      await pending;
    });
    expect(hook.result.current.actions.policySubmissions).toEqual({});
    expect(notify).not.toHaveBeenCalled();
  });

  it('keeps independent submitted policy markers for the opening and a reply', async () => {
    mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
    const replyPolicy = { ...policy, postId: '122' };
    const opening = detailFor('linuxdo', { policy });
    const reply = { ...editableReply, policy: replyPolicy, commentId: 122 };
    seedTopicCache(opening, [reply]);
    const fetcher = jest.fn(
      async (input: RequestInfo | URL) =>
        new Response(String(input).endsWith('/session/csrf') ? '{"csrf":"token"}' : '{"success":true}')
    );
    const hook = await renderActions({ topicDetail: opening, topicReplies: [reply], fetcher });
    await act(async () => {
      await hook.result.current.actions.setPolicyAcceptance(policy, true);
    });
    await act(async () => {
      await hook.result.current.actions.setPolicyAcceptance(replyPolicy, true);
    });
    await act(async () => {
      await hook.result.current.actions.setPolicyAcceptance(policy, true);
    });
    expect(fetcher).toHaveBeenCalledTimes(4);
    expect(Object.keys(hook.result.current.actions.policySubmissions)).toEqual(['121', '122']);
    await hook.rerender({ sessionEpochs: { ...initialForumSessionEpochs, linuxdo: 1 } });
    expect(hook.result.current.actions.policySubmissions).toEqual({});
  });

  it('invalidates a pending policy revoke confirmation when the route leaves the foreground', async () => {
    const acceptedPolicy = { ...policy, accepted: true, canAccept: false, canRevoke: true };
    const opening = detailFor('linuxdo', { policy: acceptedPolicy });
    seedTopicCache(opening);
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    const hook = await renderActions({ topicDetail: opening });
    let pending!: Promise<void>;
    await act(async () => {
      pending = hook.result.current.actions.setPolicyAcceptance(acceptedPolicy, false);
    });
    expect(alert).toHaveBeenCalledTimes(1);
    const confirm = alert.mock.calls[0]?.[2]?.find((button) => button.style === 'destructive')?.onPress;
    await hook.rerender({ active: false, sessionEpochs: initialForumSessionEpochs });
    await act(async () => {
      confirm?.();
      await pending;
    });
    expect(mockRunLinuxDoAction).not.toHaveBeenCalled();
  });

  it.each(['yaohuo', 'linuxdo'] as const)(
    'updates reply permission in the same render that receives a closed %s topic',
    async (source) => {
      const opening = detailFor(source, { closed: false, polls: [] });
      const hook = await renderActions({ topicDetail: opening });
      await act(async () => hook.result.current.topicSession.commands.composer.toggle(false));
      expect(hook.result.current.canReplyAtRender).toBe(true);
      await act(async () =>
        hook.rerender({
          sessionEpochs: initialForumSessionEpochs,
          topicDetail: { ...opening, closed: true, canCreatePost: false }
        })
      );
      expect(hook.result.current.canReplyAtRender).toBe(false);
    }
  );
  it.each(['cookie', 'picker'] as const)(
    'blocks Yaohuo transport when the topic ends during %s preparation',
    async (stage) => {
      const gate = Promise.withResolvers<void>();
      const entered = jest.fn();
      if (stage === 'cookie') {
        jest.mocked(readManagedCookieHeader).mockImplementationOnce(async () => {
          entered();
          await gate.promise;
          return { status: 'ok', header: 'sidyaohuo=test' };
        });
      } else {
        mockGetDocument.mockImplementationOnce(async () => {
          entered();
          await gate.promise;
          return {
            canceled: false,
            assets: [{ uri: 'file:///image.png', name: 'image.png', mimeType: 'image/png', lastModified: 0 }]
          };
        });
      }
      const opening = detailFor('yaohuo', { closed: false, polls: [], categoryId: '177' });
      const fetcher = jest.fn(async () => new Response(''));
      const hook = await renderActions({ topicDetail: opening, fetcher });
      await act(async () => hook.result.current.topicSession.commands.composer.changeContent('仍在等待的草稿'));
      let pending!: Promise<unknown>;
      await act(async () => {
        pending =
          stage === 'cookie'
            ? hook.result.current.actions.submitReply()
            : hook.result.current.actions.uploadReplyImageMarkup();
      });
      await waitFor(() => expect(entered).toHaveBeenCalled());
      await act(async () =>
        hook.rerender({
          sessionEpochs: initialForumSessionEpochs,
          topicDetail: { ...opening, closed: true, canCreatePost: false }
        })
      );
      await act(async () => {
        gate.resolve();
        await pending;
      });
      expect(mockRunYaohuoAction).not.toHaveBeenCalled();
      expect(fetcher).not.toHaveBeenCalled();
      expect(hook.result.current.topicSession.state.replyContent).toBe('仍在等待的草稿');
    }
  );
  it.each([
    ['yaohuo', '本帖已结束，无法回复'],
    ['linuxdo', '本帖已关闭，无法回复']
  ] satisfies [ActionSource, string][])(
    'closes a closed %s composer without losing its draft and blocks stale submission and upload',
    async (source, message) => {
      const opening = detailFor(source, { closed: false, polls: [] });
      const notify = jest.fn();
      const fetcher = jest.fn(async () => new Response(''));
      const hook = await renderActions({ topicDetail: opening, notify, fetcher });
      await act(async () => hook.result.current.topicSession.commands.composer.changeContent('结束后保留的草稿'));
      const staleSubmit = hook.result.current.actions.submitReply;
      const staleUpload = hook.result.current.actions.uploadReplyImageMarkup;
      await act(async () =>
        hook.rerender({
          sessionEpochs: initialForumSessionEpochs,
          topicDetail: { ...opening, closed: true, canCreatePost: false }
        })
      );
      expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe('closed');
      expect(hook.result.current.topicSession.state.replyContent).toBe('结束后保留的草稿');
      expect(notify).toHaveBeenCalledWith(message);
      await act(async () => {
        await staleSubmit();
        await staleUpload();
        hook.result.current.topicSession.commands.composer.toggle(true);
      });
      expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe('closed');
      expect(mockRunYaohuoAction).not.toHaveBeenCalled();
      expect(mockRunLinuxDoAction).not.toHaveBeenCalled();
      expect(mockGetDocument).not.toHaveBeenCalled();
      expect(fetcher).not.toHaveBeenCalled();
    }
  );
  it.each([
    ['picker', 'upload', true],
    ['picker', 'upload', false],
    ['csrf', 'reply', true],
    ['csrf', 'reply', false],
    ['proxy', 'reply', true],
    ['proxy', 'reply', false],
    ['csrf', 'upload', true],
    ['csrf', 'upload', false],
    ['proxy', 'upload', true],
    ['proxy', 'upload', false]
  ] satisfies ['picker' | 'csrf' | 'proxy', 'reply' | 'upload', boolean][])(
    'rechecks LinuxDo transport after %s preparation (%s, closed: %s)',
    async (stage, action, closed) => {
      const gate = Promise.withResolvers<void>();
      const entered = jest.fn();
      mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
      mockLoadProxy.mockImplementation(async () => {
        if (stage === 'proxy') {
          entered();
          await gate.promise;
        }
        return { enabled: false, activeId: null, profiles: [] };
      });
      const baseFetcher = jest.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
        const csrf = String(input).endsWith('/session/csrf');
        if (csrf && stage === 'csrf') {
          entered();
          await gate.promise;
        }
        return new Response(JSON.stringify(csrf ? { csrf: 'fixture' } : { id: 421, url: '/image.png' }));
      });
      const proxy = await renderNativeHook(() => useNetworkProxyRuntime({ notify: jest.fn(), baseFetcher }));
      mockGetDocument.mockImplementationOnce(async () => {
        if (stage === 'picker') {
          entered();
          await gate.promise;
        }
        return {
          canceled: false,
          assets: [{ uri: 'file:///image.png', name: 'image.png', mimeType: 'image/png', lastModified: 0 }]
        };
      });
      const opening = detailFor('linuxdo', { closed: false, polls: [] });
      const hook = await renderActions({
        topicDetail: opening,
        fetcher: (input, init) => proxy.result.current.networkProxyFetcher(String(input), init)
      });
      await act(async () => hook.result.current.topicSession.commands.composer.changeContent('preserved draft'));
      let pending!: Promise<unknown>;
      await act(async () => {
        pending =
          action === 'upload'
            ? hook.result.current.actions.uploadReplyImageMarkup()
            : hook.result.current.actions.submitReply();
      });
      await waitFor(() => expect(entered).toHaveBeenCalled());
      await act(async () =>
        hook.rerender({
          sessionEpochs: initialForumSessionEpochs,
          topicDetail: { ...opening, closed, canCreatePost: !closed }
        })
      );
      await act(async () => {
        gate.resolve();
        await pending;
      });
      expect(baseFetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(closed ? 0 : 1);
      if (closed) expect(hook.result.current.topicSession.state.replyContent).toBe('preserved draft');
    }
  );
  it('keeps authorized LinuxDo edits and their uploads available when the topic closes', async () => {
    const opening = detailFor('linuxdo', { closed: false, polls: [], replies: [editableReply] });
    mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
    const fetcher = jest.fn(
      async (input: RequestInfo | URL) =>
        new Response(
          JSON.stringify(
            String(input).endsWith('/session/csrf') ? { csrf: 'fixture' } : { short_url: 'upload://edit.png' }
          )
        )
    );
    mockGetDocument.mockResolvedValueOnce({
      canceled: false,
      assets: [{ uri: 'file:///image.png', name: 'image.png', mimeType: 'image/png', lastModified: 0 }]
    });
    seedTopicCache(opening, [editableReply]);
    const hook = await renderActions({ topicDetail: opening, topicReplies: [editableReply], fetcher });
    await act(async () => hook.result.current.actions.editReply(editableReply));
    await act(async () =>
      hook.rerender({
        sessionEpochs: initialForumSessionEpochs,
        topicDetail: { ...opening, closed: true, canCreatePost: false }
      })
    );
    expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe('edit');
    expect(hook.result.current.canReplyAtRender).toBe(false);
    await act(async () => {
      const markup = await hook.result.current.actions.uploadReplyImageMarkup();
      expect(markup).toContain('upload://edit.png');
      hook.result.current.topicSession.commands.composer.changeContent('edited reply ' + markup);
    });
    expect(mockGetDocument).toHaveBeenCalledTimes(1);

    expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe('edit');
    await act(async () => hook.result.current.actions.submitReply());
    expect(mockRunLinuxDoAction).toHaveBeenCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({ method: 'PUT', path: '/posts/101.json' })
      })
    );
  });
  beforeEach(async () => {
    mockPollSqlFailure = '';
    mockPollDatabase?.exec('DELETE FROM nodeseek_poll_journal; DELETE FROM nodeseek_poll_migration;');
    await AsyncStorage.clear();
    appQueryClient.clear();
    jest.clearAllMocks();
    mockRunNodeSeekAction.mockReset().mockImplementation(async ({ request }) => {
      if (/collection/.test(request.path)) return { success: true, message: 'added', postCollectionCount: 1 };
      return { success: true };
    });
    mockFetchNodeSeekVoteInfo.mockReset();
    mockRunYaohuoAction.mockReset().mockResolvedValue({ status: 'confirmed', message: '操作已提交' });
    mockRunLinuxDoAction.mockReset().mockImplementation((options) => {
      const path = options.request.path;
      if (path === '/posts.json' && options.request.method === 'POST') return Promise.resolve(discourseReplyPost);
      return path === '/site.json' || path === '/session/current.json' || path.startsWith('/discourse_templates')
        ? runLinuxDoActionActual(options)
        : Promise.resolve({ success: true });
    });
    mockGetDocument.mockReset().mockResolvedValue({ canceled: true, assets: null });
    mockUploadNodeSeekReplyImage.mockReset().mockResolvedValue('https://nodeimage.com/test.png');
    mockCurrentNodeImageGeneration.mockReset().mockReturnValue(0);
  });

  afterEach(async () => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    setDiagnosticWriter(null);
    jest.restoreAllMocks();
  });

  it('uses refreshed account status for the current Topic action decision', async () => {
    const workflowStates = loggedInStates('linuxdo');
    const accountStates = createSiteSessionStates({
      linuxdo: { ...workflowStates.linuxdo, status: 'verifying', isVerifying: true }
    });
    const hook = await renderActions({
      siteSessionStates: workflowStates,
      siteSessionViewModels: projectTestAccountSessions(accountStates),
      topicDetail: detailFor('linuxdo')
    });

    expect(hook.result.current.actions.decisionFor({ action: 'reply' })).toEqual({
      allowed: false,
      reason: 'identity-unavailable'
    });
  });

  it('loads LinuxDo poll capabilities within the ticket and refreshes the composer after five minutes', async () => {
    let groupName = 'trust_level_1';
    const fetcher = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const response = new Response(
        JSON.stringify(
          url.endsWith('/site.json')
            ? {
                groups: [
                  { id: 10, name: groupName, display_name: '信任级别 1' },
                  { id: 0, name: 'everyone' }
                ]
              }
            : { current_user: { staff: false, username: '123' } }
        )
      );
      Object.defineProperty(response, 'url', { value: url, configurable: true });
      return response;
    });
    const ensureWritableSession = jest.fn(async () => ({
      source: 'linuxdo' as const,
      identityKey: 'linuxdo:123',
      sessionEpoch: 3
    }));
    const isWritableSessionTicketCurrent = jest.fn(() => true);
    const hook = await renderActions({
      ensureWritableSession,
      fetcher,
      isWritableSessionTicketCurrent,
      sessionEpochs: { ...initialForumSessionEpochs, linuxdo: 3 },
      topicDetail: detailFor('linuxdo')
    });

    let capabilities: Awaited<ReturnType<typeof hook.result.current.actions.loadLinuxDoPollCapabilities>> | undefined;
    await act(async () => {
      capabilities = await hook.result.current.actions.loadLinuxDoPollCapabilities();
    });

    expect(capabilities).toEqual({
      groups: [{ id: 10, name: 'trust_level_1', displayName: '信任级别 1' }],
      canUseStaffResults: false
    });
    expect(ensureWritableSession).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls.map(([url]) => new URL(String(url)).pathname).sort()).toEqual([
      '/latest',
      '/session/current.json',
      '/site.json'
    ]);
    expect(isWritableSessionTicketCurrent).toHaveBeenCalled();
    const key = forumQueryKeys.linuxDoPollCapabilities('linuxdo:123', 3);
    groupName = 'trust_level_2';
    appQueryClient.setQueryData(key, capabilities, { updatedAt: Date.now() - 4 * 60_000 });
    await act(async () => {
      expect(await hook.result.current.actions.loadLinuxDoPollCapabilities()).toEqual(capabilities);
    });
    expect(fetcher).toHaveBeenCalledTimes(3);
    appQueryClient.setQueryData(key, capabilities, { updatedAt: Date.now() - 6 * 60_000 });
    await act(async () => {
      expect(await hook.result.current.actions.loadLinuxDoPollCapabilities()).toMatchObject({
        groups: [{ name: 'trust_level_2' }]
      });
    });
    expect(fetcher).toHaveBeenCalledTimes(6);
  });

  it.each([
    { groups: [pollGroup], voteAllowed: true },
    { groups: [{ id: 82, name: 'another_group' }], voteAllowed: false },
    { groups: undefined, voteAllowed: false }
  ])('only allows a restricted LinuxDo vote for the confirmed group ($groups)', async ({ groups, voteAllowed }) => {
    const { restricted, fetcher } = restrictedPollFixture('420', groups);
    const topic = detailFor('linuxdo', { polls: [restricted] });
    const hook = await renderActions({ topicDetail: topic, fetcher });
    await act(async () => {
      await hook.result.current.actions.loadLinuxDoPollCapabilities();
    });
    await waitFor(() =>
      expect(hook.result.current.actions.decisionFor({ action: 'vote', poll: restricted }).allowed).toBe(voteAllowed)
    );
    await act(async () => hook.result.current.actions.votePoll(restricted, ['1']));
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(voteAllowed ? 1 : 0);
  });

  it.each([
    ['templates', 401],
    ['templates', 403],
    ['templates', 404],
    ['poll-capabilities', 401],
    ['poll-capabilities', 403],
    ['poll-capabilities', 404],
    ['template-use', 401],
    ['template-use', 403],
    ['template-use', 404],
    ['upload-url', 401],
    ['upload-url', 403],
    ['upload-url', 404]
  ] satisfies [string, number][])(
    'reports %s login HTTP %s failures to Account without replaying',
    async (operation, status) => {
      mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
      const onSessionExpired = jest.fn();
      const requestAccountRecheck = jest.fn();
      const fetcher = jest.fn(async (input: RequestInfo | URL) => {
        if (String(input).endsWith('/session/csrf')) return new Response('{"csrf":"fixture"}');
        return new Response('{"errors":["您需要登录才能执行此操作。"]}', { status });
      });
      const hook = await renderActions({
        fetcher,
        onSessionExpired,
        requestAccountRecheck,
        topicDetail: detailFor('linuxdo')
      });
      let failure: unknown;
      await act(async () => {
        try {
          if (operation === 'templates') await hook.result.current.actions.loadLinuxDoTemplates();
          else if (operation === 'poll-capabilities') await hook.result.current.actions.loadLinuxDoPollCapabilities();
          else if (operation === 'template-use') await hook.result.current.actions.useLinuxDoTemplate('7');
          else await hook.result.current.actions.resolveLinuxDoUpload('upload://fixture.png');
        } catch (error) {
          failure = error;
        }
      });
      expect(failure).toMatchObject(
        status === 401
          ? { reason: 'http-401', status }
          : { reason: 'account-recheck-required', kind: 'login-required', status }
      );
      if (status === 401) expect(onSessionExpired).toHaveBeenCalledWith('linuxdo', initialForumSessionEpochs.linuxdo);
      else
        expect(requestAccountRecheck).toHaveBeenCalledWith(
          'linuxdo',
          initialForumSessionEpochs.linuxdo,
          expect.any(String)
        );
      expect(fetcher).toHaveBeenCalledTimes(operation === 'poll-capabilities' ? 3 : operation === 'templates' ? 1 : 2);
      await hook.unmount();
    }
  );

  it.each(['templates', 'poll-capabilities', 'template-use', 'upload-url'] as const)(
    'ignores stale %s login responses without invalidating the replacement account',
    async (operation) => {
      mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
      let current = true;
      const onSessionExpired = jest.fn();
      const requestAccountRecheck = jest.fn();
      const fetcher = jest.fn(async (input: RequestInfo | URL) => {
        if (String(input).endsWith('/session/csrf')) return new Response('{"csrf":"fixture"}');
        current = false;
        return new Response('{"errors":["请先登录"]}', { status: 401 });
      });
      const hook = await renderActions({
        fetcher,
        onSessionExpired,
        requestAccountRecheck,
        isWritableSessionTicketCurrent: () => current,
        topicDetail: detailFor('linuxdo')
      });
      await act(async () => {
        const operationResult =
          operation === 'templates'
            ? hook.result.current.actions.loadLinuxDoTemplates()
            : operation === 'poll-capabilities'
              ? hook.result.current.actions.loadLinuxDoPollCapabilities()
              : operation === 'template-use'
                ? hook.result.current.actions.useLinuxDoTemplate('7')
                : hook.result.current.actions.resolveLinuxDoUpload('upload://fixture.png');
        await expect(operationResult).rejects.toBeInstanceOf(Error);
      });
      expect(onSessionExpired).not.toHaveBeenCalled();
      expect(requestAccountRecheck).not.toHaveBeenCalled();
      await hook.unmount();
    }
  );

  it('stops LinuxDo template accounting when the writable ticket changes after CSRF', async () => {
    let ticketCurrent = true;
    const fetcher = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/session/csrf')) ticketCurrent = false;
      return new Response(JSON.stringify(url.endsWith('/session/csrf') ? { csrf: 'token' } : { usage_count: 1 }));
    });
    const hook = await renderActions({
      ensureWritableSession: jest.fn(async () => ({
        source: 'linuxdo' as const,
        identityKey: 'linuxdo:account-a',
        sessionEpoch: 3
      })),
      fetcher,
      isWritableSessionTicketCurrent: jest.fn(() => ticketCurrent),
      sessionEpochs: { ...initialForumSessionEpochs, linuxdo: 3 },
      topicDetail: detailFor('linuxdo')
    });
    let failure: unknown;

    await act(async () => {
      try {
        await hook.result.current.actions.useLinuxDoTemplate('7');
      } catch (error) {
        failure = error;
      }
    });

    expect(failure).toBeInstanceOf(Error);
    expect(fetcher.mock.calls.map(([input]) => String(input))).toEqual(['https://linux.do/session/csrf']);
  });

  it.each(['identity', 'epoch', 'source-disabled', 'auth-surface', 'returned', 'unchanged'])(
    'rechecks NodeSeek replies after proxy preparation (%s)',
    async (change) => {
      mockRunNodeSeekAction.mockImplementation(
        jest.requireActual<typeof import('@/sources/nodeseek/actionClient')>('@/sources/nodeseek/actionClient')
          .runNodeSeekAction
      );
      const loaded = Promise.withResolvers<NetworkProxyState>();
      mockLoadProxy.mockReturnValue(loaded.promise);
      const snapshot: WritableSessionSnapshot = {
        source: 'nodeseek',
        identityKey: 'nodeseek:123',
        sessionEpoch: 0,
        authenticated: true,
        authSurfaceOpen: false,
        identityTrust: 'confirmed',
        sourceEnabled: true
      };
      const ticket: WritableSessionTicket = { source: 'nodeseek', identityKey: snapshot.identityKey, sessionEpoch: 0 };
      const baseFetcher = jest.fn(async () => new Response('{"success":true}'));
      const proxy = await renderNativeHook(() => useNetworkProxyRuntime({ notify: jest.fn(), baseFetcher }));
      const hook = await renderActions({
        fetcher: (input, init) => proxy.result.current.networkProxyFetcher(String(input), init),
        ensureWritableSession: async () => ticket,
        isWritableSessionTicketCurrent: (candidate) => validateWritableSessionTicket(candidate, snapshot)
      });
      await act(async () => {
        hook.result.current.topicSession.commands.composer.changeContent('preserved draft');
      });
      let pending!: Promise<unknown>;
      await act(async () => {
        pending = hook.result.current.actions.submitReply();
      });
      await waitFor(() => expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(1));
      if (change === 'returned') {
        await hook.rerender({ active: false, sessionEpochs: initialForumSessionEpochs });
        await hook.rerender({ active: true, sessionEpochs: initialForumSessionEpochs });
      }
      if (change === 'identity') snapshot.identityKey = 'nodeseek:8';
      if (change === 'epoch') snapshot.sessionEpoch++;
      if (change === 'source-disabled') snapshot.sourceEnabled = false;
      if (change === 'auth-surface') snapshot.authSurfaceOpen = true;
      await act(async () => {
        loaded.resolve({ enabled: false, activeId: null, profiles: [] });
        await pending;
      });
      expect(baseFetcher).toHaveBeenCalledTimes(change === 'unchanged' ? 1 : 0);
    }
  );

  it.each(['identity', 'epoch', 'source-disabled', 'auth-surface'])(
    'does not send an edit when the ticket becomes stale during CSRF (%s)',
    async (change) => {
      const snapshot: WritableSessionSnapshot = {
        source: 'linuxdo',
        authenticated: true,
        authSurfaceOpen: false,
        identityKey: 'linuxdo:123',
        identityTrust: 'confirmed',
        sessionEpoch: 0,
        sourceEnabled: true
      };
      const ticket: WritableSessionTicket = {
        source: snapshot.source,
        identityKey: snapshot.identityKey,
        sessionEpoch: snapshot.sessionEpoch
      };
      mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
      const fetcher = jest.fn(async (input: RequestInfo | URL) => {
        const csrf = String(input).endsWith('/session/csrf');
        if (csrf) {
          if (change === 'identity') snapshot.identityKey = 'linuxdo:8';
          if (change === 'epoch') snapshot.sessionEpoch += 1;
          if (change === 'source-disabled') snapshot.sourceEnabled = false;
          if (change === 'auth-surface') snapshot.authSurfaceOpen = true;
        }
        return new Response(JSON.stringify(csrf ? { csrf: 'fixture' } : {}));
      });
      const topic = detailFor('linuxdo', { polls: [], replies: [editableReply] });
      seedTopicCache(topic, [editableReply]);
      const hook = await renderActions({
        topicDetail: topic,
        topicReplies: [editableReply],
        fetcher,
        ensureWritableSession: async () => ticket,
        isWritableSessionTicketCurrent: (candidate) => validateWritableSessionTicket(candidate, snapshot)
      });
      await act(async () => {
        await hook.result.current.actions.editReply(editableReply);
        hook.result.current.topicSession.commands.composer.changeContent('preserved draft');
      });
      await act(async () => {
        await hook.result.current.actions.submitReply();
      });
      expect(fetcher.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual(['/session/csrf']);
    }
  );

  it('checks an unconfirmed NodeSeek reaction by exact reply without dispatching a second write', async () => {
    mockRunNodeSeekAction.mockImplementationOnce(
      jest.requireActual<typeof import('@/sources/nodeseek/actionClient')>('@/sources/nodeseek/actionClient')
        .runNodeSeekAction
    );
    const reply = { ...editableReply, floor: 35, upvoted: false, upvoteCount: 2 };
    const readPlanScope = 'authenticated:0';
    const { repliesKey } = seedTopicCache(detail, [reply], initialForumSessionEpochs, readPlanScope);
    const getReplies = jest.fn<ReadGateway['getReplies']>(async () => ({
      items: [prepareReplyContent({ ...reply, upvoted: true, upvoteCount: 37 }, 'nodeseek')],
      hasMore: false,
      nextPage: null
    }));
    const fetcher = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      prepareRequestToSend(init);
      return Response.json({});
    });
    const hook = await renderActions({
      topicReplies: [reply],
      fetcher,
      readPlanScope,
      interactionReads: { getReplies }
    });
    await act(async () => {
      await hook.result.current.actions.interact('upvote', reply.commentId);
    });
    await waitFor(() =>
      expect(hook.result.current.actions.decisionFor({ action: 'like', interaction: 'upvote', target: reply })).toEqual(
        { allowed: true, reason: 'verify' }
      )
    );
    expect(appQueryClient.getQueryData<{ pages: [{ items: Reply[] }] }>(repliesKey)?.pages[0].items[0]).toMatchObject({
      upvoted: false,
      upvoteCount: 2
    });
    expect(hook.result.current.actions.decisionFor({ action: 'like', interaction: 'like', target: reply }).reason).toBe(
      'allowed'
    );
    await hook.rerender({
      sessionEpochs: initialForumSessionEpochs,
      siteSessionViewModels: nodeSeekLoggedInViewModels()
    });
    expect(
      hook.result.current.actions.decisionFor({ action: 'like', interaction: 'upvote', target: reply }).reason
    ).toBe('allowed');
    await hook.rerender({ sessionEpochs: initialForumSessionEpochs, topicDetail: { ...detail, id: '43' } });
    expect(
      hook.result.current.actions.decisionFor({ action: 'like', interaction: 'upvote', target: reply }).reason
    ).toBe('allowed');
    await hook.unmount();
    const enabled = { enabledSources: ['nodeseek'] as const, enabledSourcesKey: 'nodeseek' };
    const disabled = { enabledSources: [], enabledSourcesKey: '' };
    cleanupContentSourceQueries(appQueryClient, enabled, disabled);
    cleanupContentSourceQueries(appQueryClient, disabled, enabled);
    resetForumSourceQueries('nodeseek', appQueryClient);
    const nextEpochs = { ...initialForumSessionEpochs, nodeseek: initialForumSessionEpochs.nodeseek + 1 };
    const nextScope = `authenticated:${nextEpochs.nodeseek}`;
    const nextCache = seedTopicCache(detail, [reply], nextEpochs, nextScope);
    const returned = await renderActions({
      topicReplies: [reply],
      fetcher,
      sessionEpochs: nextEpochs,
      readPlanScope: nextScope,
      interactionReads: { getReplies }
    });
    await act(async () => {
      await returned.result.current.actions.interact('upvote', reply.commentId);
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(getReplies).toHaveBeenCalledWith({
      source: 'nodeseek',
      id: detail.id,
      order: 'oldest',
      nodeSeekVerification: {
        identityKey: 'nodeseek:123',
        sessionEpoch: nextEpochs.nodeseek,
        commentId: reply.commentId
      },
      position: { kind: 'target', target: { commentId: reply.commentId, floor: 35 } }
    });
    expect(
      appQueryClient.getQueryData<{ pages: [{ items: Reply[] }] }>(nextCache.repliesKey)?.pages[0].items[0]
    ).toMatchObject({
      upvoted: true,
      upvoteCount: 37
    });
  });

  it.each([
    { message: 'removed', count: 0, active: false },
    { message: 'added', count: undefined, active: true }
  ])(
    'settles NodeSeek collection from the receipt direction and count ($message)',
    async ({ message, count, active }) => {
      const topic = detailFor('nodeseek', { collected: false, collectionCount: 8 });
      const { detailKey } = seedTopicCache(topic);
      mockRunNodeSeekAction.mockResolvedValueOnce({ success: true, message, postCollectionCount: count });
      const hook = await renderActions({ topicDetail: topic });
      await act(async () => hook.result.current.actions.collectOnNodeSeekSite());
      expect(appQueryClient.getQueryData(detailKey)).toMatchObject({ collected: active, collectionCount: count });
      expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(1);
    }
  );

  it('treats a completed NodeSeek target as the same decision-chain outcome', async () => {
    const completed = { ...detail, upvoted: true };
    const hook = await renderActions({ topicDetail: completed });

    expect(
      hook.result.current.actions.decisionFor({ action: 'like', interaction: 'upvote', target: completed })
    ).toEqual({
      allowed: false,
      reason: 'already-complete'
    });

    await act(async () => {
      await hook.result.current.actions.interact('upvote', completed.commentId);
    });
    expect(mockRunNodeSeekAction).not.toHaveBeenCalled();
  });

  it('blocks before optimistic state and transport when identity is unknown', async () => {
    const { detailKey } = seedTopicCache();
    const ensureWritableSession = jest.fn<Parameters<typeof useTopicActionsController>[0]['ensureWritableSession']>(
      async () => {
        throw new WritableSessionBlockedError('登录状态暂时无法确认，请重试', 'identity_pending');
      }
    );
    const hook = await renderActions({ ensureWritableSession });

    await act(async () => {
      await hook.result.current.actions.collectOnNodeSeekSite();
    });

    expect(ensureWritableSession).toHaveBeenCalledWith('nodeseek');
    expect(appQueryClient.getQueryData<TopicDetail>(detailKey)?.collected).toBe(false);
    expect(mockRunNodeSeekAction).not.toHaveBeenCalled();
  });

  it('applies optimistic writes only to the current read-plan cache scope', async () => {
    const readPlanScope = 'authenticated:nodeseek:0';
    const { detailKey } = seedTopicCache(detail, [], initialForumSessionEpochs, readPlanScope);
    const legacyKey = forumQueryKeys.topic({
      source: detail.source,
      topicId: detail.id,
      scope: initialForumSessionEpochs
    });
    appQueryClient.setQueryData(legacyKey, detail);
    const hook = await renderActions({ readPlanScope });

    await act(async () => {
      await hook.result.current.actions.collectOnNodeSeekSite();
    });

    expect(appQueryClient.getQueryData<TopicDetail>(detailKey)?.collected).toBe(true);
    expect(appQueryClient.getQueryData<TopicDetail>(legacyKey)?.collected).toBe(false);
  });

  it('blocks before optimistic state when identity changes during query cancellation', async () => {
    const { detailKey } = seedTopicCache();
    let ticketCurrent = true;
    const cancellation = Promise.withResolvers<void>();
    const cancelQueries = jest
      .spyOn(appQueryClient, 'cancelQueries')
      .mockImplementation(async () => cancellation.promise);
    const hook = await renderActions({
      isWritableSessionTicketCurrent: () => ticketCurrent
    });
    let collection!: Promise<void>;

    await act(async () => {
      collection = hook.result.current.actions.collectOnNodeSeekSite();
      await Promise.resolve();
    });
    await waitFor(() => expect(cancelQueries).toHaveBeenCalledTimes(3));

    ticketCurrent = false;
    await act(async () => {
      cancellation.resolve();
      await collection;
    });

    expect(appQueryClient.getQueryData<TopicDetail>(detailKey)?.collected).toBe(false);
    expect(mockRunNodeSeekAction).not.toHaveBeenCalled();
  });

  it.each(['yaohuo', 'nodeseek', 'linuxdo'] as const)(
    'rolls back a failed %s bookmark only in the initiating identity',
    async (source) => {
      const transport = Promise.withResolvers<never>();
      const mock = { yaohuo: mockRunYaohuoAction, nodeseek: mockRunNodeSeekAction, linuxdo: mockRunLinuxDoAction }[
        source
      ];
      mock.mockImplementationOnce(async () => transport.promise);
      const original = detailFor(source, { collected: false, bookmarked: false, categoryId: '177' });
      const key = source === 'nodeseek' ? 'collected' : 'bookmarked';
      const previous = seedTopicCache(original).detailKey;
      const nextScope = { ...initialForumSessionEpochs, [source]: initialForumSessionEpochs[source] + 1 };
      const replacement = seedTopicCache({ ...original, [key]: true, bookmarkId: 902 }, [], nextScope).detailKey;
      const hook = await renderActions({ topicDetail: original });
      const action = {
        yaohuo: hook.result.current.actions.favoriteOnYaohuoSite,
        nodeseek: hook.result.current.actions.collectOnNodeSeekSite,
        linuxdo: hook.result.current.actions.bookmarkOnDiscourseSite
      }[source];
      let pending!: Promise<void>;
      await act(async () => {
        pending = action();
      });
      await waitFor(() => expect(appQueryClient.getQueryData<TopicDetail>(previous)?.[key]).toBe(true));
      await hook.rerender({ sessionEpochs: nextScope });
      await act(async () => {
        transport.reject(new Error('offline'));
        await pending;
      });
      expect(appQueryClient.getQueryData<TopicDetail>(previous)?.[key]).toBe(false);
      expect(appQueryClient.getQueryData<TopicDetail>(replacement)).toMatchObject({ [key]: true, bookmarkId: 902 });
    }
  );

  it('blocks before file selection and upload when identity is dirty', async () => {
    const ensureWritableSession = jest.fn(async () => {
      throw new WritableSessionBlockedError('登录状态暂时无法确认，请重试', 'identity_pending');
    });
    const hook = await renderActions({ ensureWritableSession });

    await act(async () => {
      await hook.result.current.actions.uploadReplyImageMarkup();
    });

    expect(mockGetDocument).not.toHaveBeenCalled();
    expect(mockUploadNodeSeekReplyImage).not.toHaveBeenCalled();
    expect(mockRunNodeSeekAction).not.toHaveBeenCalled();
  });

  it('rejects a duplicate reply submit before a second scoped transport is queued', async () => {
    const transport = Promise.withResolvers<unknown>();
    mockRunNodeSeekAction.mockImplementationOnce(async () => transport.promise);
    seedTopicCache();
    const hook = await renderActions();
    let first!: Promise<void>;
    let duplicate!: Promise<void>;

    await act(async () => {
      hook.result.current.topicSession.commands.composer.changeContent('one reply');
    });
    await act(async () => {
      first = hook.result.current.actions.submitReply();
      duplicate = hook.result.current.actions.submitReply();
      await Promise.resolve();
    });
    await waitFor(() => expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(1));

    await act(async () => {
      transport.resolve({ success: true });
      await Promise.all([first, duplicate]);
    });

    expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(1);
  });

  it('preserves a native reply draft changed and restored while its request is pending', async () => {
    const transport = Promise.withResolvers<YaohuoActionResult>();
    mockRunYaohuoAction.mockImplementationOnce(async () => transport.promise);
    const yaohuoTopic = detailFor('yaohuo');
    seedTopicCache(yaohuoTopic);
    const hook = await renderActions({ topicDetail: yaohuoTopic });
    let pending!: Promise<void>;
    await act(async () => hook.result.current.topicSession.commands.composer.changeContent('original draft'));
    await act(async () => {
      pending = hook.result.current.actions.submitReply();
    });
    await waitFor(() => expect(mockRunYaohuoAction).toHaveBeenCalledTimes(1));
    await act(async () => {
      hook.result.current.topicSession.commands.composer.changeContent('changed draft');
      hook.result.current.topicSession.commands.composer.changeContent('original draft');
      transport.resolve({ status: 'confirmed', message: '评论成功' });
      await pending;
    });
    expect(hook.result.current.topicSession.state.replyContent).toBe('original draft');
    expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe('new');
    expect(mockRunYaohuoAction).toHaveBeenCalledTimes(1);
  });

  it('reports an unexpected credential preparation failure to the user', async () => {
    const notify = jest.fn();
    seedTopicCache();
    const hook = await renderActions({
      ensureWritableSession: jest.fn(async () => {
        throw new Error('身份复核失败');
      }),
      notify
    });

    await act(async () => {
      await hook.result.current.actions.collectOnNodeSeekSite();
    });

    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith('身份复核失败');
    expect(notify).not.toHaveBeenCalledWith('收藏已提交');
  });

  it('rejects a reply when the runtime already serves another account before the screen updates', async () => {
    seedTopicCache();
    const next = { source: 'nodeseek', identityKey: 'nodeseek:7', sessionEpoch: 0 } as const;
    const ensureWritableSession = jest.fn(async () => next);
    const hook = await renderActions({
      ensureWritableSession,
      isWritableSessionTicketCurrent: (ticket) => ticket.identityKey === next.identityKey
    });
    await act(() => hook.result.current.topicSession.commands.composer.changeContent('原账号草稿'));
    await act(async () => hook.result.current.actions.submitReply());
    expect(ensureWritableSession).not.toHaveBeenCalled();
    expect(mockRunNodeSeekAction).not.toHaveBeenCalled();
    expect(hook.result.current.topicSession.state.replyContent).toBe('原账号草稿');
  });

  it.each(['queued', 'authorizing'] as const)(
    'discards a reply from an earlier visit to the same topic while %s',
    async (stage) => {
      seedTopicCache();
      const ticket = Promise.withResolvers<WritableSessionTicket>();
      const ensureWritableSession = jest.fn(() => ticket.promise);
      const hook = await renderActions({ ensureWritableSession });
      await act(() => hook.result.current.topicSession.commands.composer.changeContent('保留这份草稿'));
      const submit = hook.result.current.actions.submitReply;
      let result: Promise<void> | undefined;
      if (stage === 'authorizing') {
        await act(async () => {
          result = submit();
        });
        expect(ensureWritableSession).toHaveBeenCalledTimes(1);
      }
      await hook.rerender({ active: false, sessionEpochs: initialForumSessionEpochs });
      await hook.rerender({ active: true, sessionEpochs: initialForumSessionEpochs });
      await act(async () => {
        ticket.resolve({ source: 'nodeseek', identityKey: 'nodeseek:123', sessionEpoch: 0 });
        await (result ?? submit());
      });
      expect(mockRunNodeSeekAction).not.toHaveBeenCalled();
      expect(hook.result.current.topicSession.state.replyContent).toBe('保留这份草稿');
      await act(async () => hook.result.current.actions.submitReply());
      expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(1);
    }
  );

  it('settles a confirmed reply without refreshing an inactive Topic route', async () => {
    let active = true;
    const transport = Promise.withResolvers<unknown>();
    mockRunNodeSeekAction.mockImplementationOnce(async () => transport.promise);
    const refreshTopicReplies = jest.fn(async () => 'completed');
    const { detailKey, repliesKey } = seedTopicCache();
    const newestKey = forumQueryKeys.replies(detailKey, 'newest');
    appQueryClient.setQueryData(newestKey, {
      pages: [{ items: [], hasMore: false, nextPage: null }],
      pageParams: [{ kind: 'start' }]
    });
    const hook = await renderActions({ active, refreshTopicReplies });
    let submission!: Promise<void>;

    await act(async () => {
      hook.result.current.topicSession.commands.composer.changeContent('reply after navigation');
    });
    await act(async () => {
      submission = hook.result.current.actions.submitReply();
      await Promise.resolve();
    });
    await waitFor(() => expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(1));

    active = false;
    await hook.rerender({ active, sessionEpochs: initialForumSessionEpochs });
    await act(async () => {
      transport.resolve({ success: true });
      await submission;
    });

    expect(refreshTopicReplies).not.toHaveBeenCalled();
    expect(appQueryClient.getQueryData(detailKey)).toBeDefined();
    expect(appQueryClient.getQueryData(repliesKey)).toBeDefined();
    expect(appQueryClient.getQueryData(newestKey)).toBeDefined();
    expect(appQueryClient.getQueryState(repliesKey)?.isInvalidated).toBe(true);
    expect(appQueryClient.getQueryState(newestKey)?.isInvalidated).toBe(true);
    expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe('closed');
  });

  it('marks write caches stale without a competing refetch', async () => {
    mockRunLinuxDoAction.mockResolvedValueOnce(discourseReplyPost);
    const recordedEvents = captureDiagnosticEvents();
    const refreshTopicReplies = jest.fn<Parameters<typeof useTopicActionsController>[0]['refreshTopicReplies']>(
      async () => 'failed'
    );
    const notify = jest.fn();
    const linuxDetail = detailFor('linuxdo', { canCreatePost: true, polls: [] });
    const { detailKey, repliesKey } = seedTopicCache(linuxDetail);
    const expectStaleOnly = observeWriteCaches(detailKey, repliesKey);
    const hook = await renderActions({ notify, refreshTopicReplies, topicDetail: linuxDetail });
    await act(async () => {
      hook.result.current.topicSession.commands.composer.changeContent('confirmed reply');
    });

    await act(async () => {
      await hook.result.current.actions.submitReply();
    });

    expect(mockRunLinuxDoAction).toHaveBeenCalledTimes(1);
    expect(refreshTopicReplies).toHaveBeenCalledWith(
      { kind: 'created', createdTarget: { commentId: 121, floor: 21 }, silent: true },
      expect.any(Object)
    );
    expectStaleOnly();
    expect(notify).toHaveBeenCalledWith('回复已提交，但暂未能显示；请手动刷新，勿重复发送');
    expect(recordedEvents).toContainEqual(
      expect.objectContaining({
        area: 'reply',
        operation: 'submit',
        phase: 'finish',
        outcome: 'partial',
        reason: 'refresh_failed'
      })
    );
  });

  it.each([true, false])('refreshes a confirmed NodeSeek reply without resending it (located: %s)', async (located) => {
    const refreshTopicReplies = jest.fn<Parameters<typeof useTopicActionsController>[0]['refreshTopicReplies']>(
      async () => (located ? 'completed' : 'failed')
    );
    const notify = jest.fn();
    mockRunNodeSeekAction.mockResolvedValueOnce(
      located ? { success: true, redirect: '/post-42-4', redirectHash: '#32' } : { success: true }
    );
    seedTopicCache();
    const hook = await renderActions({
      notify,
      refreshTopicReplies,
      siteSessionViewModels: nodeSeekLoggedInViewModels()
    });
    await act(async () => {
      hook.result.current.topicSession.commands.composer.changeContent('same reply');
    });

    await act(async () => {
      await hook.result.current.actions.submitReply();
    });

    expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(1);
    expect(refreshTopicReplies).toHaveBeenCalledWith(
      {
        kind: 'created',
        silent: true,
        createdTarget: located ? { floor: 32, pageHint: 4 } : undefined
      },
      expect.any(Object)
    );
    expect(notify).toHaveBeenCalledWith(located ? '回复已提交' : '回复已提交，但暂未能显示；请手动刷新，勿重复发送');
  });

  it('settles a server-confirmed write as stale when its ticket changes during refresh', async () => {
    const recordedEvents = captureDiagnosticEvents();
    const refresh = Promise.withResolvers<'completed'>();
    const refreshTopicReplies = jest.fn(async () => refresh.promise);
    let ticketCurrent = true;
    const notify = jest.fn();
    const linuxDetail = detailFor('linuxdo', { canCreatePost: true, polls: [] });
    seedTopicCache(linuxDetail);
    const hook = await renderActions({
      isWritableSessionTicketCurrent: () => ticketCurrent,
      notify,
      refreshTopicReplies,
      topicDetail: linuxDetail
    });
    await act(async () => {
      hook.result.current.topicSession.commands.composer.changeContent('confirmed reply');
    });
    let submission!: Promise<void>;

    await act(async () => {
      submission = hook.result.current.actions.submitReply();
      await Promise.resolve();
    });
    await waitFor(() => expect(refreshTopicReplies).toHaveBeenCalledTimes(1));
    const nextScope = { ...initialForumSessionEpochs, linuxdo: 1 };
    const nextDetail = detailFor('linuxdo', { title: 'new epoch canary' });
    const { detailKey: nextDetailKey } = seedTopicCache(nextDetail, [], nextScope);
    await hook.rerender({ sessionEpochs: nextScope });
    ticketCurrent = false;
    await act(async () => {
      refresh.resolve('completed');
      await submission;
    });

    expect(mockRunLinuxDoAction).toHaveBeenCalledTimes(1);
    expect(notify).not.toHaveBeenCalled();
    expect(appQueryClient.getQueryData<TopicDetail>(nextDetailKey)).toEqual(nextDetail);
    expectConfirmedStaleWrite(recordedEvents, 'reply', 'submit');
  });

  it('preserves server confirmation without writing a newer epoch cache', async () => {
    const recordedEvents = captureDiagnosticEvents();
    const transport = Promise.withResolvers<{ success: true }>();
    mockRunNodeSeekAction.mockImplementationOnce(async () => transport.promise);
    let ticketCurrent = true;
    const notify = jest.fn();
    const { detailKey } = seedTopicCache();
    const hook = await renderActions({
      isWritableSessionTicketCurrent: () => ticketCurrent,
      notify
    });
    let collection!: Promise<void>;

    await act(async () => {
      collection = hook.result.current.actions.collectOnNodeSeekSite();
      await Promise.resolve();
    });
    await waitFor(() => expect(appQueryClient.getQueryData<TopicDetail>(detailKey)?.collected).toBe(true));

    const nextScope = { ...initialForumSessionEpochs, nodeseek: 1 };
    const nextDetail = detailFor('nodeseek', { collected: false, title: 'new epoch canary' });
    const { detailKey: nextDetailKey } = seedTopicCache(nextDetail, [], nextScope);
    await hook.rerender({ sessionEpochs: nextScope });
    ticketCurrent = false;
    await act(async () => {
      transport.resolve({ success: true });
      await collection;
    });

    expect(notify).not.toHaveBeenCalledWith('收藏已提交');
    expect(appQueryClient.getQueryData<TopicDetail>(nextDetailKey)).toEqual(nextDetail);
    expectConfirmedStaleWrite(recordedEvents, 'topic', 'collection');
  });

  it('preserves a confirmed Yaohuo result when its ticket expires before apply', async () => {
    const recordedEvents = captureDiagnosticEvents();
    let ticketCurrent = true;
    mockRunYaohuoAction.mockImplementationOnce(async () => {
      ticketCurrent = false;
      return {
        status: 'confirmed',
        message: '收藏成功',
        favoriteId: 987
      };
    });
    const notify = jest.fn();
    const yaohuoDetail = detailFor('yaohuo', {
      bookmarked: false,
      categoryId: '177',
      polls: []
    });
    const { detailKey } = seedTopicCache(yaohuoDetail);
    const hook = await renderActions({
      isWritableSessionTicketCurrent: () => ticketCurrent,
      notify,
      topicDetail: yaohuoDetail
    });

    await act(async () => {
      await hook.result.current.actions.favoriteOnYaohuoSite();
    });

    expect(appQueryClient.getQueryData<TopicDetail>(detailKey)).toMatchObject({
      bookmarked: true,
      bookmarkId: undefined
    });
    expect(notify).not.toHaveBeenCalled();
    expectConfirmedStaleWrite(recordedEvents, 'topic', 'favorite');
  });

  it('preserves a confirmed Discourse result when its ticket expires before apply', async () => {
    const recordedEvents = captureDiagnosticEvents();
    let ticketCurrent = true;
    mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
    const fetcher = jest.fn(async (input: RequestInfo | URL) => {
      const csrf = String(input).endsWith('/session/csrf');
      if (!csrf) ticketCurrent = false;
      return Response.json(csrf ? { csrf: 'fixture' } : discourseReplyPost);
    });
    const notify = jest.fn();
    const linuxDetail = detailFor('linuxdo', { canCreatePost: true, polls: [] });
    seedTopicCache(linuxDetail);
    const hook = await renderActions({
      isWritableSessionTicketCurrent: () => ticketCurrent,
      fetcher,
      notify,
      topicDetail: linuxDetail
    });
    await act(async () => {
      hook.result.current.topicSession.commands.composer.changeContent('confirmed reply');
    });

    await act(async () => {
      await hook.result.current.actions.submitReply();
    });

    expect(hook.result.current.topicSession.state.replyContent).toBe('confirmed reply');
    expect(notify).not.toHaveBeenCalled();
    expectConfirmedStaleWrite(recordedEvents, 'reply', 'submit');
  });

  it('rolls an optimistic interaction back when its transport fails', async () => {
    const transport = Promise.withResolvers<unknown>();
    mockRunNodeSeekAction.mockImplementationOnce(async () => transport.promise);
    const { detailKey } = seedTopicCache();
    const hook = await renderActions();
    let interaction!: Promise<void>;

    await act(async () => {
      interaction = hook.result.current.actions.interact('upvote', detail.commentId);
      await Promise.resolve();
    });
    await waitFor(() => expect(appQueryClient.getQueryData<TopicDetail>(detailKey)?.upvoted).toBe(true));
    await waitFor(() =>
      expect(
        hook.result.current.actions.decisionFor({
          action: 'like',
          interaction: 'upvote',
          target: appQueryClient.getQueryData<TopicDetail>(detailKey)
        })
      ).toEqual({
        allowed: false,
        reason: 'pending'
      })
    );

    await act(async () => {
      transport.reject(new Error('network failed'));
      await interaction;
    });
    expect(appQueryClient.getQueryData<TopicDetail>(detailKey)?.upvoted).toBe(false);
  });

  it('does not roll an old reply snapshot over a newer target window', async () => {
    const transport = Promise.withResolvers<unknown>();
    mockRunNodeSeekAction.mockImplementationOnce(async () => transport.promise);
    const original = { ...editableReply, canLike: true, upvoted: false };
    const target = { ...editableReply, commentId: 150, floor: 50, author: 'target' };
    const { repliesKey } = seedTopicCache({ ...detail, replyCount: 1 }, [original]);
    const hook = await renderActions({ topicDetail: { ...detail, replyCount: 1 }, topicReplies: [original] });
    let interaction!: Promise<void>;

    await act(async () => {
      interaction = hook.result.current.actions.interact('upvote', original.commentId);
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(
        (appQueryClient.getQueryData<{ pages: { items: Reply[] }[] }>(repliesKey)?.pages[0]?.items[0] as Reply).upvoted
      ).toBe(true)
    );
    appQueryClient.setQueryData(repliesKey, {
      pages: [{ items: [target], currentPage: 5, currentOffset: 40, hasMore: false, nextPage: null }],
      pageParams: [{ kind: 'cursor', page: 5, offset: 40 }]
    });

    await act(async () => {
      transport.reject(new Error('network failed'));
      await interaction;
    });

    expect(appQueryClient.getQueryData<{ pages: { items: Reply[] }[] }>(repliesKey)?.pages[0]?.items).toEqual([target]);
  });

  it('projects an interaction into both loaded reply orders', async () => {
    const transport = Promise.withResolvers<unknown>();
    mockRunNodeSeekAction.mockImplementationOnce(async () => transport.promise);
    const reply = { ...editableReply, canLike: true, upvoted: false };
    const actionDetail = { ...detail, replyCount: 1 };
    const { detailKey, repliesKey } = seedTopicCache(actionDetail, [reply]);
    const newestKey = forumQueryKeys.replies(detailKey, 'newest');
    appQueryClient.setQueryData(newestKey, {
      pages: [{ items: [reply], hasMore: false, nextPage: null }],
      pageParams: [{ kind: 'start' }]
    });
    const hook = await renderActions({ topicDetail: actionDetail, topicReplies: [reply] });
    const cancelQueries = jest.spyOn(appQueryClient, 'cancelQueries');
    let interaction!: Promise<void>;

    await act(async () => {
      interaction = hook.result.current.actions.interact('upvote', reply.commentId);
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(appQueryClient.getQueryData<{ pages: { items: Reply[] }[] }>(newestKey)?.pages[0]?.items[0]).toMatchObject(
        {
          upvoted: true
        }
      )
    );
    appQueryClient.setQueryData(newestKey, {
      pages: [{ items: [reply], hasMore: false, nextPage: null }],
      pageParams: [{ kind: 'start' }]
    });
    await act(async () => {
      transport.resolve({ success: true, current: 37 });
      await interaction;
    });

    for (const key of [repliesKey, newestKey]) {
      expect(appQueryClient.getQueryData<{ pages: { items: Reply[] }[] }>(key)?.pages[0]?.items[0]).toMatchObject({
        commentId: reply.commentId,
        upvoted: true,
        upvoteCount: 37
      });
    }
    expect(cancelQueries).toHaveBeenCalledWith({ queryKey: newestKey, exact: true });
  });

  it('keeps the current order cache when a pending submit crosses an order change', async () => {
    const transport = Promise.withResolvers<unknown>();
    mockRunNodeSeekAction.mockImplementationOnce(async () => transport.promise);
    const { detailKey, repliesKey } = seedTopicCache();
    const newestKey = forumQueryKeys.replies(detailKey, 'newest');
    appQueryClient.setQueryData(newestKey, {
      pages: [{ items: [{ ...editableReply, floor: 50 }], hasMore: false, nextPage: null }],
      pageParams: [{ kind: 'start' }]
    });
    const refresh = Promise.withResolvers<'completed'>();
    const refreshTopicReplies = jest.fn(async () => refresh.promise);
    const hook = await renderActions({ refreshTopicReplies });
    await act(async () => {
      hook.result.current.topicSession.commands.composer.changeContent('submitted after order change');
    });
    let submission!: Promise<void>;
    await act(async () => {
      submission = hook.result.current.actions.submitReply();
      await Promise.resolve();
    });

    await act(async () => {
      transport.resolve({ success: true });
      await Promise.resolve();
    });
    await waitFor(() => expect(refreshTopicReplies).toHaveBeenCalledTimes(1));
    await act(async () => {
      hook.result.current.topicSession.commands.view.changeReplyOrder('newest');
      refresh.resolve('completed');
      await submission;
    });

    expect(refreshTopicReplies).toHaveBeenCalledTimes(1);
    expect(appQueryClient.getQueryData(newestKey)).toBeDefined();
    expect(appQueryClient.getQueryData(repliesKey)).toBeDefined();
    expect(appQueryClient.getQueryState(newestKey)?.isInvalidated).toBe(true);
    expect(appQueryClient.getQueryState(repliesKey)?.isInvalidated).toBe(true);
  });

  it('snapshots optimistic mutations only when their scoped transport starts', async () => {
    const firstTransport = Promise.withResolvers<unknown>();
    const secondTransport = Promise.withResolvers<unknown>();
    mockRunNodeSeekAction
      .mockImplementationOnce(async () => firstTransport.promise)
      .mockImplementationOnce(async () => secondTransport.promise);
    const { detailKey } = seedTopicCache();
    const hook = await renderActions();
    let interaction!: Promise<void>;
    let collection!: Promise<void>;

    await act(async () => {
      interaction = hook.result.current.actions.interact('upvote', detail.commentId);
      collection = hook.result.current.actions.collectOnNodeSeekSite();
      await Promise.resolve();
    });

    await waitFor(() => expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(1));
    expect(appQueryClient.getQueryData<TopicDetail>(detailKey)).toMatchObject({
      upvoted: true,
      collected: false
    });

    await act(async () => {
      firstTransport.reject(new Error('first failed'));
      await interaction;
    });
    await waitFor(() => expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(2));
    expect(appQueryClient.getQueryData<TopicDetail>(detailKey)).toMatchObject({
      upvoted: false,
      collected: true
    });

    await act(async () => {
      secondTransport.reject(new Error('second failed'));
      await collection;
    });
    expect(appQueryClient.getQueryData<TopicDetail>(detailKey)).toMatchObject({
      upvoted: false,
      collected: false
    });
  });

  it('does not repopulate a cleared old scope after an unconfirmed stale failure', async () => {
    const recordedEvents = captureDiagnosticEvents();
    const transport = Promise.withResolvers<unknown>();
    mockRunNodeSeekAction.mockImplementationOnce(async () => transport.promise);
    let ticketCurrent = true;
    const notify = jest.fn();
    const { detailKey } = seedTopicCache();
    const hook = await renderActions({
      isWritableSessionTicketCurrent: () => ticketCurrent,
      notify
    });
    let collection!: Promise<void>;

    await act(async () => {
      collection = hook.result.current.actions.collectOnNodeSeekSite();
      await Promise.resolve();
    });
    await waitFor(() => expect(appQueryClient.getQueryData<TopicDetail>(detailKey)?.collected).toBe(true));

    const nextScope = { ...initialForumSessionEpochs, nodeseek: 1 };
    const nextDetail = detailFor('nodeseek', { collected: false, title: 'new epoch canary' });
    const { detailKey: nextDetailKey } = seedTopicCache(nextDetail, [], nextScope);
    await hook.rerender({ sessionEpochs: nextScope });
    ticketCurrent = false;
    appQueryClient.removeQueries({ queryKey: detailKey, exact: true });
    await act(async () => {
      transport.reject(new Error('old scope failed'));
      await collection;
    });

    expect(appQueryClient.getQueryData(detailKey)).toBeUndefined();
    expect(appQueryClient.getQueryData<TopicDetail>(nextDetailKey)).toEqual(nextDetail);
    expect(notify).not.toHaveBeenCalled();
    const finishes = recordedEvents.filter(
      (event) => event.area === 'topic' && event.operation === 'collection' && event.phase === 'finish'
    );
    expect(finishes).toEqual([
      expect.objectContaining({
        outcome: 'stale',
        reason: 'stale'
      })
    ]);
    expect(finishes[0]).not.toHaveProperty('serverConfirmed');
  });

  it('cancels an existing like when canLike reflects can_undo=true and blocks when expired (P3-LD-1)', async () => {
    mockRunLinuxDoAction.mockResolvedValueOnce({ id: 987654, actions_summary: [{ id: 2, can_act: true }] });
    const linuxDoDetail = detailFor('linuxdo', {
      canLike: true,
      commentId: 987654,
      liked: true,
      likeCount: 4,
      polls: []
    });
    const notify = jest.fn();
    const { detailKey } = seedTopicCache(linuxDoDetail);
    const hook = await renderActions({ notify, topicDetail: linuxDoDetail });

    await act(async () => {
      await hook.result.current.actions.interact('like', 987654);
    });

    expect(mockRunLinuxDoAction).toHaveBeenCalledWith(
      expect.objectContaining({
        request: {
          path: '/post_actions/987654?post_action_type_id=2',
          method: 'DELETE',
          headers: {},
          body: undefined
        }
      })
    );
    expect(appQueryClient.getQueryData<TopicDetail>(detailKey)).toMatchObject({
      liked: false,
      likeCount: 3
    });
    expect(hook.result.current.actions.actionBusy).toBe(false);
    expect(notify).not.toHaveBeenCalledWith('当前帖子不能点赞');

    mockRunLinuxDoAction.mockClear();
    const expiredLike = detailFor('linuxdo', {
      canLike: false,
      commentId: 987654,
      liked: true,
      likeCount: 4,
      polls: []
    });
    seedTopicCache(expiredLike);
    const expiredNotify = jest.fn();
    const expiredHook = await renderActions({ notify: expiredNotify, topicDetail: expiredLike });
    await act(async () => {
      await expiredHook.result.current.actions.interact('like', 987654);
    });
    expect(mockRunLinuxDoAction).not.toHaveBeenCalled();
    expect(expiredNotify).toHaveBeenCalledWith('当前帖子不能点赞');
  });

  it('restores an existing like when cancellation fails', async () => {
    mockRunLinuxDoAction.mockRejectedValueOnce(new Error('temporary failure'));
    const linuxDoDetail = detailFor('linuxdo', {
      canLike: true,
      commentId: 987654,
      liked: true,
      likeCount: 4,
      polls: []
    });
    const { detailKey } = seedTopicCache(linuxDoDetail);
    const hook = await renderActions({ topicDetail: linuxDoDetail });

    await act(async () => {
      await hook.result.current.actions.interact('like', 987654);
    });

    expect(appQueryClient.getQueryData<TopicDetail>(detailKey)).toMatchObject({
      liked: true,
      likeCount: 4
    });
  });

  it('applies a confirmed like only to the exact topic cache', async () => {
    mockRunLinuxDoAction.mockResolvedValueOnce({ id: 987654, actions_summary: [{ id: 2, acted: true }] });
    const linuxDoDetail = detailFor('linuxdo', {
      canLike: true,
      commentId: 987654,
      liked: false,
      likeCount: 3,
      polls: []
    });
    const { detailKey } = seedTopicCache(linuxDoDetail);
    const hook = await renderActions({ topicDetail: linuxDoDetail });

    await act(async () => {
      await hook.result.current.actions.interact('like', 987654);
    });

    expect(mockRunLinuxDoAction).toHaveBeenCalledWith(
      expect.objectContaining({
        request: {
          path: '/post_actions',
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: 'id=987654&post_action_type_id=2'
        }
      })
    );
    expect(appQueryClient.getQueryData<TopicDetail>(detailKey)).toMatchObject({
      liked: true,
      likeCount: 4
    });
    expect(appQueryClient.getQueryState(detailKey)?.isInvalidated).toBe(false);
    expect(hook.result.current.actions.actionBusy).toBe(false);
  });

  it.each([
    {
      caseLabel: 'the account identity and epoch change',
      draft: '保留给新账号的草稿',
      nextIdentityKey: 'nodeseek:account-b'
    },
    {
      caseLabel: 'only the session epoch changes',
      draft: 'epoch 变化后保留的草稿',
      nextIdentityKey: 'nodeseek:account-a'
    }
  ])(
    'detaches an edit after $caseLabel and keeps its text out of every write path',
    async ({ draft, nextIdentityKey }) => {
      const nodeSeekDetail = detailFor('nodeseek', {
        canCreatePost: true,
        polls: [],
        replies: [editableReply]
      });
      const nextEpochs = { ...initialForumSessionEpochs, nodeseek: 1 };
      const ensureNodeImageApiKey = jest.fn(async () => 'must-not-be-read');
      let identityKey = 'nodeseek:account-a';
      let sessionEpoch = 0;
      const ensureWritableSession = jest.fn(async () => ({
        source: 'nodeseek' as const,
        identityKey,
        sessionEpoch
      }));
      const isWritableSessionTicketCurrent = jest.fn(
        (ticket: WritableSessionTicket) => ticket.identityKey === identityKey && ticket.sessionEpoch === sessionEpoch
      );
      seedTopicCache(nodeSeekDetail, [editableReply]);
      const hook = await renderActions({
        ensureNodeImageApiKey,
        ensureWritableSession,
        isWritableSessionTicketCurrent,
        topicDetail: nodeSeekDetail,
        topicReplies: [editableReply]
      });

      await act(async () => {
        await hook.result.current.actions.editReply(editableReply);
        hook.result.current.topicSession.commands.composer.changeContent(draft);
      });
      expect(hook.result.current.topicSession.state.replyComposerIntent).toMatchObject({
        kind: 'edit',
        target: { ticket: { identityKey } }
      });
      const staleSubmitReply = hook.result.current.actions.submitReply;
      const staleUploadReplyImage = hook.result.current.actions.uploadReplyImageMarkup;

      identityKey = nextIdentityKey;
      sessionEpoch = 1;
      await hook.rerender({ sessionEpochs: nextEpochs });

      expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe('closed');
      expect(hook.result.current.topicSession.state.replyContent).toBe('');
      expect(hook.result.current.topicSession.state.replyEditRecovery).toBeNull();

      await act(async () => {
        await staleSubmitReply();
        await staleUploadReplyImage();
        await hook.result.current.actions.submitReply();
        await hook.result.current.actions.uploadReplyImageMarkup();
      });

      expect(ensureNodeImageApiKey).not.toHaveBeenCalled();
      expect(mockCurrentNodeImageGeneration).not.toHaveBeenCalled();
      expect(mockGetDocument).not.toHaveBeenCalled();
      expect(mockUploadNodeSeekReplyImage).not.toHaveBeenCalled();
      expect(mockRunNodeSeekAction).not.toHaveBeenCalled();
      expect(ensureWritableSession).toHaveBeenCalledTimes(1);
    }
  );

  it('closes an inactive edit draft when its account epoch changes', async () => {
    let active = true;
    const nodeSeekDetail = detailFor('nodeseek', {
      canCreatePost: true,
      polls: [],
      replies: [editableReply]
    });
    const ensureNodeImageApiKey = jest.fn(async () => 'must-not-be-read');
    const ensureWritableSession = jest.fn(async () => ({
      source: 'nodeseek' as const,
      identityKey: 'nodeseek:account-a',
      sessionEpoch: 0
    }));
    seedTopicCache(nodeSeekDetail, [editableReply]);
    const hook = await renderActions({
      ensureNodeImageApiKey,
      ensureWritableSession,
      active,
      topicDetail: nodeSeekDetail,
      topicReplies: [editableReply]
    });

    await act(async () => {
      await hook.result.current.actions.editReply(editableReply);
      hook.result.current.topicSession.commands.composer.changeContent('同账号返回后保留的草稿');
    });
    const staleSubmitReply = hook.result.current.actions.submitReply;
    const staleUploadReplyImage = hook.result.current.actions.uploadReplyImageMarkup;

    active = false;
    await hook.rerender({
      active,
      sessionEpochs: { ...initialForumSessionEpochs, nodeseek: 1 },
      topicReplies: [editableReply]
    });
    expect(hook.result.current.topicSession.state.selectedTopic?.id).toBe(nodeSeekDetail.id);
    expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe('closed');
    expect(hook.result.current.topicSession.state.replyContent).toBe('');
    expect(hook.result.current.topicSession.state.replyEditRecovery).toBeNull();

    await act(async () => {
      await staleSubmitReply();
      await staleUploadReplyImage();
      await hook.result.current.actions.submitReply();
      await hook.result.current.actions.uploadReplyImageMarkup();
    });

    expect(ensureNodeImageApiKey).not.toHaveBeenCalled();
    expect(mockCurrentNodeImageGeneration).not.toHaveBeenCalled();
    expect(mockGetDocument).not.toHaveBeenCalled();
    expect(mockUploadNodeSeekReplyImage).not.toHaveBeenCalled();
    expect(mockRunNodeSeekAction).not.toHaveBeenCalled();
    expect(ensureWritableSession).toHaveBeenCalledTimes(1);
  });

  it.each([
    { matchTopic: true, hidden: true },
    { matchTopic: false, hidden: true },
    { matchTopic: true, hidden: false },
    { matchTopic: false, hidden: false }
  ])(
    'applies only the matching reply confirmation (match $matchTopic, hidden $hidden)',
    async ({ matchTopic, hidden }) => {
      const original = { ...editableReply, likeCount: 7 };
      const topic = detailFor('linuxdo', { polls: [], replies: [original] });
      const { repliesKey, detailKey } = seedTopicCache(topic, [original]);
      const otherScope = forumQueryKeys.replies(detailKey, 'oldest', 'public:omit', 'public-route');
      const initial = appQueryClient.getQueryData(repliesKey);
      appQueryClient.setQueryData(otherScope, initial);
      const quote = {
        source: 'linuxdo' as const,
        topicId: topic.id,
        postNumber: original.floor!,
        scope: initialForumSessionEpochs
      };
      const quoteKey = forumQueryKeys.reply(quote);
      const publicQuoteKey = forumQueryKeys.reply({ ...quote, readPlanScope: 'public:omit' });
      const quoteReadAt = 234_567;
      appQueryClient.setQueryData(quoteKey, { ...original, likeCount: 9 }, { updatedAt: quoteReadAt });
      appQueryClient.setQueryData(publicQuoteKey, original);
      const patch = Promise.withResolvers<Record<string, unknown>>();
      mockRunLinuxDoAction.mockReturnValueOnce(patch.promise);
      const refreshTopicReplies = jest.fn(async () => 'completed');
      const hook = await renderActions({ topicDetail: topic, topicReplies: [original], refreshTopicReplies });
      await act(async () => {
        await hook.result.current.actions.editReply(original);
        hook.result.current.topicSession.commands.composer.changeContent('new edited reply');
      });
      let sending: Promise<unknown> | undefined;
      await act(async () => {
        sending = hook.result.current.actions.submitReply();
      });
      await waitFor(() => expect(mockRunLinuxDoAction).toHaveBeenCalledTimes(1));
      if (hidden) {
        await act(async () => hook.rerender({ active: false, sessionEpochs: initialForumSessionEpochs }));
      } else {
        await act(async () => {
          hook.result.current.topicSession.commands.composer.toggle(true);
          hook.result.current.topicSession.commands.composer.changeContent('new reply started during save');
        });
      }

      const parent = forumQueryKeys.replies(detailKey, 'oldest', '', 'parent-route');
      const readAt = 123_456;
      appQueryClient.setQueryData(parent, initial, { updatedAt: readAt });
      await appQueryClient.invalidateQueries({ queryKey: parent, exact: true, refetchType: 'none' });
      const olderRead = Promise.withResolvers<unknown>();
      const olderReplyRequest = appQueryClient
        .fetchQuery({ queryKey: parent, queryFn: () => olderRead.promise, staleTime: 0 })
        .catch(() => undefined);
      const unrelated = forumQueryKeys.replies(detailKey, 'oldest', '', 'another-window');
      const unrelatedCache = { pages: [{ items: [{ ...original, commentId: 123 }] }], pageParams: [null] };
      appQueryClient.setQueryData(unrelated, unrelatedCache, { updatedAt: readAt });
      const laterPage = Promise.withResolvers<typeof unrelatedCache>();
      const unrelatedRequest = appQueryClient.fetchQuery({
        queryKey: unrelated,
        queryFn: () => laterPage.promise,
        staleTime: 0
      });
      expect(appQueryClient.getQueryState(parent)?.fetchStatus).toBe('fetching');
      expect(appQueryClient.getQueryState(unrelated)?.fetchStatus).toBe('fetching');

      await act(async () => {
        patch.resolve({
          post: {
            id: original.commentId,
            topic_id: matchTopic ? Number(topic.id) : 1234,
            post_number: original.floor,
            cooked: '<p>new <strong>edited</strong> reply</p>',
            raw: 'new **edited** reply'
          }
        });
        await sending;
        olderRead.resolve(initial);
        await olderReplyRequest;
      });
      const unrelatedFetchStatus = appQueryClient.getQueryState(unrelated)?.fetchStatus;
      laterPage.resolve(unrelatedCache);
      await unrelatedRequest;

      expect(refreshTopicReplies).not.toHaveBeenCalled();
      expect(mockRunLinuxDoAction).toHaveBeenCalledTimes(1);
      if (!hidden) expect(hook.result.current.topicSession.state.replyContent).toBe('new reply started during save');
      expect(unrelatedFetchStatus).toBe('fetching');
      const expected = matchTopic
        ? {
            ...original,
            contentHtml: '<p>new <strong>edited</strong> reply</p>',
            contentMarkdown: 'new **edited** reply'
          }
        : original;
      expect(appQueryClient.getQueryData(parent)).toMatchObject({ pages: [{ items: [expected] }] });
      if (matchTopic) {
        expect(appQueryClient.getQueryState(parent)).toMatchObject({ dataUpdatedAt: readAt, isInvalidated: true });
        expect(appQueryClient.getQueryData(detailKey)).toMatchObject({ replies: [expected] });
      }
      expect(appQueryClient.getQueryData(otherScope)).toEqual(initial);
      expect(appQueryClient.getQueryState(quoteKey)).toMatchObject({
        data: { ...expected, likeCount: 9 },
        dataUpdatedAt: quoteReadAt
      });
      expect(appQueryClient.getQueryData(publicQuoteKey)).toEqual(original);
    }
  );

  it.each(['ready', 'changed account', 'changed reply', 'revoked permission', 'verification'] as const)(
    'reads only the selected linux.do reply before opening its editor: %s',
    async (outcome) => {
      const opening = Promise.withResolvers<Response>();
      const reply = { ...editableReply, contentMarkdown: undefined };
      const topic = detailFor('linuxdo', { polls: [], replies: [reply] });
      const fetcher = jest.fn<typeof fetch>(() => opening.promise);
      const showLinuxDoVerification = jest.fn();
      seedTopicCache(topic, [reply]);
      const hook = await renderActions({ topicDetail: topic, topicReplies: [reply], fetcher, showLinuxDoVerification });
      expect(fetcher).not.toHaveBeenCalled();
      await act(async () => hook.result.current.topicSession.commands.composer.toggle(false));
      let editing!: Promise<void>;
      await act(async () => {
        editing = hook.result.current.actions.editReply(reply);
      });
      await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
      expect(fetcher.mock.calls[0]?.[0]).toBe(`https://linux.do/posts/${reply.commentId}.json`);
      expect(fetcher.mock.calls[0]?.[1]?.method).toBe('GET');
      await act(async () => hook.result.current.actions.editReply(reply));
      if (outcome === 'changed account') {
        await hook.rerender({ sessionEpochs: { ...initialForumSessionEpochs, linuxdo: 1 } });
      } else if (outcome === 'changed reply') {
        seedTopicCache(topic, [{ ...reply, contentHtml: '<p>Changed while loading</p>' }]);
      } else if (outcome === 'revoked permission') {
        seedTopicCache(topic, [{ ...reply, canEdit: false }]);
      }
      await act(async () => {
        opening.resolve(
          outcome === 'verification'
            ? new Response('<html>verification</html>', { status: 403, headers: { 'cf-mitigated': 'challenge' } })
            : new Response(
                JSON.stringify({
                  id: reply.commentId,
                  topic_id: Number(topic.id),
                  post_number: reply.floor,
                  can_edit: true,
                  raw: 'selected raw reply'
                })
              )
        );
        await editing;
      });
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(showLinuxDoVerification).toHaveBeenCalledTimes(outcome === 'verification' ? 1 : 0);
      expect(hook.result.current.topicSession.state.replyContent).toBe(outcome === 'ready' ? 'selected raw reply' : '');
      expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe(
        outcome === 'ready' ? 'edit' : 'closed'
      );
    }
  );

  it('uploads and submits once after loading the selected reply original on demand', async () => {
    const reply = { ...editableReply, contentMarkdown: undefined };
    const opening = detailFor('linuxdo', { polls: [], replies: [reply] });
    const post = {
      id: reply.commentId,
      topic_id: Number(opening.id),
      post_number: reply.floor,
      username: reply.author,
      created_at: reply.createdAt,
      can_edit: true,
      raw: 'old'
    };
    const fetcher = jest.fn<typeof fetch>(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === '/session/csrf') return Response.json({ csrf: 'fixture' });
      if (path === '/uploads.json') return Response.json({ short_url: 'upload://edit.png' });
      if (init?.method === 'PUT') return Response.json({ post: { ...post, raw: 'edited', cooked: '<p>edited</p>' } });
      return Response.json(post);
    });
    mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
    mockGetDocument.mockResolvedValueOnce({
      canceled: false,
      assets: [{ uri: 'file:///image.png', name: 'image.png', mimeType: 'image/png', lastModified: 0 }]
    });
    seedTopicCache(opening, [reply]);
    const hook = await renderActions({ topicDetail: opening, topicReplies: [reply], fetcher });
    expect(fetcher).not.toHaveBeenCalled();
    await act(async () => hook.result.current.actions.editReply(reply));
    expect(hook.result.current.topicSession.state.replyContent).toBe('old');
    await act(async () => {
      const markup = await hook.result.current.actions.uploadReplyImageMarkup();
      expect(markup).toContain('upload://edit.png');
      hook.result.current.topicSession.commands.composer.changeContent('edited reply ' + markup);
    });

    await act(async () => hook.result.current.actions.submitReply());
    const requests = fetcher.mock.calls
      .map(([input, init]) => [init?.method, new URL(String(input)).pathname])
      .filter(([, path]) => path !== '/session/csrf');
    expect(requests).toEqual([
      ['GET', '/posts/101.json'],
      ['POST', '/uploads.json'],
      ['PUT', '/posts/101.json']
    ]);
  });

  it.each(['valid', 'public', 'revoked', 'other post', 'other topic', 'other session'] as const)(
    'preflights the actual private-message reply before uploading or saving: %s',
    async (outcome) => {
      const scope = { identityKey: 'linuxdo:123', sessionEpoch: 0 };
      const opening = detailFor('linuxdo', {
        canCreatePost: false,
        isPrivateMessage: true,
        privateMessageScope: scope,
        polls: [],
        replies: [editableReply]
      });
      seedTopicCache(opening, [editableReply]);
      let sessionCurrent = true;
      const post = { id: editableReply.commentId, topic_id: 42, post_number: editableReply.floor, can_edit: true };
      const fetcher = jest.fn<typeof fetch>(async (url, init) => {
        prepareRequestToSend(init);
        const path = new URL(String(url)).pathname;
        if (path === '/t/42/2.json') {
          if (outcome === 'other session') sessionCurrent = false;
          return Response.json({
            id: outcome === 'other topic' ? 43 : 42,
            archetype: outcome === 'public' ? 'regular' : 'private_message',
            details: {},
            post_stream: {
              posts: [{ ...post, id: outcome === 'other post' ? 102 : post.id, can_edit: outcome !== 'revoked' }]
            }
          });
        }
        if (path === '/session/csrf') return Response.json({ csrf: 'fixture' });
        if (path === '/uploads.json') return Response.json({ short_url: 'upload://edit.png' });
        if (path === '/posts/101.json' && init?.method === 'PUT')
          return Response.json({ post: { ...post, raw: 'edited', cooked: '<p>edited</p>' } });
        throw new Error(`Unexpected ${path}`);
      });
      mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
      mockGetDocument.mockResolvedValueOnce({
        canceled: false,
        assets: [{ uri: 'file:///image.png', name: 'image.png', mimeType: 'image/png', lastModified: 0 }]
      });
      const hook = await renderActions({
        topicDetail: opening,
        topicReplies: [editableReply],
        fetcher,
        isWritableSessionTicketCurrent: () => sessionCurrent
      });
      await act(async () => {
        await hook.result.current.actions.editReply(editableReply);
      });
      expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe('edit');
      await act(async () => hook.result.current.topicSession.commands.composer.changeContent('private edit draft'));
      expect(hook.result.current.topicSession.state.replyContent).toBe('private edit draft');
      await act(async () => hook.result.current.actions.uploadReplyImageMarkup());
      if (outcome === 'other session') {
        const sessions = projectTestAccountSessions(loggedInStates('linuxdo'));
        await hook.rerender({
          sessionEpochs: initialForumSessionEpochs,
          siteSessionViewModels: { ...sessions, linuxdo: { ...sessions.linuxdo, canWrite: false } }
        });
        await waitFor(() =>
          expect(hook.result.current.topicSession.state.replyEditRecovery).toBe('private edit draft')
        );
      }
      await act(async () => hook.result.current.actions.submitReply());
      expect(fetcher.mock.calls.some(([url]) => new URL(String(url)).pathname === '/t/42/2.json')).toBe(true);
      const writes = fetcher.mock.calls.filter(([, init]) => init?.method === 'POST' || init?.method === 'PUT');
      expect(writes.map(([url]) => new URL(String(url)).pathname)).toEqual(
        outcome === 'valid' ? ['/uploads.json', '/posts/101.json'] : []
      );
      if (outcome === 'valid') {
        const upload = writes[0]?.[1]?.body;
        expect(upload instanceof FormData && upload.get('for_private_message')).toBe('true');
      } else if (outcome === 'other session') {
        expect(hook.result.current.topicSession.state.replyEditRecovery).toBe('private edit draft');
      } else {
        expect(hook.result.current.topicSession.state.replyContent).toBe('private edit draft');
      }
    }
  );

  it.each(['revoked permission', 'newer raw'] as const)(
    'blocks an upload for a lazily loaded edit when the picker outlives %s',
    async (change) => {
      const reply = { ...editableReply, contentMarkdown: undefined };
      const opening = detailFor('linuxdo', { polls: [], replies: [reply] });
      const fetcher = jest.fn<typeof fetch>(async () =>
        Response.json({
          id: reply.commentId,
          topic_id: Number(opening.id),
          post_number: reply.floor,
          can_edit: true,
          raw: 'old'
        })
      );
      const picker = Promise.withResolvers<Awaited<ReturnType<typeof DocumentPicker.getDocumentAsync>>>();
      mockGetDocument.mockReturnValueOnce(picker.promise);
      seedTopicCache(opening, [reply]);
      const hook = await renderActions({ topicDetail: opening, topicReplies: [reply], fetcher });
      await act(async () => hook.result.current.actions.editReply(reply));
      let upload!: Promise<string | undefined>;
      await act(async () => {
        upload = hook.result.current.actions.uploadReplyImageMarkup();
      });
      await waitFor(() => expect(mockGetDocument).toHaveBeenCalledTimes(1));
      seedTopicCache(opening, [
        change === 'newer raw' ? { ...reply, contentMarkdown: 'newer raw' } : { ...reply, canEdit: false }
      ]);
      await act(async () => {
        picker.resolve({
          canceled: false,
          assets: [{ uri: 'file:///image.png', name: 'image.png', mimeType: 'image/png', lastModified: 0 }]
        });
        await upload;
      });
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(mockRunLinuxDoAction).not.toHaveBeenCalled();
      expect(hook.result.current.topicSession.state.replyEditRecovery).toBeNull();
    }
  );

  it.each(['new draft', 'closed sheet', 'focus round trip', 'account change'] as const)(
    'ignores delayed editor authorization after a %s',
    async (change) => {
      const reply = { ...editableReply, authorId: 'alice-id' };
      const topic = detailFor('linuxdo', { polls: [], replies: [reply] });
      seedTopicCache(topic, [reply]);
      const answer = Promise.withResolvers<WritableSessionTicket>();
      const ensureWritableSession = jest.fn(() => answer.promise);
      const hook = await renderActions({ topicDetail: topic, topicReplies: [reply], ensureWritableSession });
      let opening: Promise<unknown> | undefined;
      await act(async () => {
        hook.result.current.topicSession.commands.composer.toggle(false);
        opening = hook.result.current.actions.editReply(reply);
      });
      await waitFor(() => expect(ensureWritableSession).toHaveBeenCalledTimes(1));
      if (change === 'focus round trip') {
        await act(async () => hook.rerender({ active: false, sessionEpochs: initialForumSessionEpochs }));
        await act(async () => hook.rerender({ active: true, sessionEpochs: initialForumSessionEpochs }));
      } else if (change === 'account change') {
        await act(async () => hook.rerender({ sessionEpochs: { ...initialForumSessionEpochs, linuxdo: 1 } }));
      } else {
        await act(async () => {
          const composer = hook.result.current.topicSession.commands.composer;
          composer.toggle(true);
          composer.changeContent('my newer unsaved reply');
          if (change === 'closed sheet') composer.toggle(false);
        });
      }
      await act(async () => {
        answer.resolve({ source: 'linuxdo', identityKey: 'linuxdo:alice-id', sessionEpoch: 0 });
        await opening;
      });
      expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe(
        change === 'new draft' ? 'new' : 'closed'
      );
      expect(hook.result.current.topicSession.state.replyContent).toBe(
        change === 'new draft' || change === 'closed sheet' ? 'my newer unsaved reply' : ''
      );
    }
  );

  it('opens the last requested reply editor even when the older request resolves first', async () => {
    const other = { ...editableReply, commentId: 102, floor: 3, contentMarkdown: 'different original' };
    const replies = [editableReply, other];
    const topic = detailFor('linuxdo', { polls: [], replies });
    seedTopicCache(topic, replies);
    const older = Promise.withResolvers<WritableSessionTicket>();
    const newer = Promise.withResolvers<WritableSessionTicket>();
    const ensureWritableSession = jest
      .fn<() => Promise<WritableSessionTicket>>()
      .mockReturnValueOnce(older.promise)
      .mockReturnValueOnce(newer.promise);
    const hook = await renderActions({ topicDetail: topic, topicReplies: replies, ensureWritableSession });
    let first: Promise<unknown> | undefined;
    let last: Promise<unknown> | undefined;
    await act(async () => {
      hook.result.current.topicSession.commands.composer.toggle(false);
      first = hook.result.current.actions.editReply(editableReply);
      last = hook.result.current.actions.editReply(other);
    });
    const ticket = { source: 'linuxdo' as const, identityKey: 'linuxdo:alice-id', sessionEpoch: 0 };
    await act(async () => {
      older.resolve(ticket);
      await first;
    });
    expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe('closed');
    await act(async () => {
      newer.resolve(ticket);
      await last;
    });
    expect(hook.result.current.topicSession.state.replyComposerIntent).toMatchObject({
      kind: 'edit',
      target: { commentId: other.commentId }
    });
    expect(hook.result.current.topicSession.state.replyContent).toBe(other.contentMarkdown);
  });

  it('admits one write for the same reply and drops its confirmation after an account change', async () => {
    const reply = { ...editableReply, likeCount: 7 };
    const topic = detailFor('linuxdo', { polls: [], replies: [reply] });
    const { repliesKey } = seedTopicCache(topic, [reply]);
    const response = Promise.withResolvers<Record<string, unknown>>();
    mockRunLinuxDoAction.mockReturnValueOnce(response.promise);
    const first = await renderActions({ topicDetail: topic, topicReplies: [reply] });
    const second = await renderActions({ topicDetail: topic, topicReplies: [reply] });
    await act(async () => {
      await first.result.current.actions.editReply(reply);
      first.result.current.topicSession.commands.composer.changeContent('first edit');
      await second.result.current.actions.editReply(reply);
      second.result.current.topicSession.commands.composer.changeContent('second edit');
    });
    let firstSave: Promise<unknown> | undefined;
    await act(async () => {
      firstSave = first.result.current.actions.submitReply();
    });
    await waitFor(() => expect(mockRunLinuxDoAction).toHaveBeenCalledTimes(1));
    await act(async () => {
      await first.rerender({ active: false, sessionEpochs: initialForumSessionEpochs });
      await second.result.current.actions.submitReply();
    });
    expect(mockRunLinuxDoAction).toHaveBeenCalledTimes(1);
    const sessionEpochs = { ...initialForumSessionEpochs, linuxdo: 1 };
    const current = { ...reply, contentHtml: '<p>new account read</p>', contentMarkdown: 'new account read' };
    const { repliesKey: currentKey } = seedTopicCache(topic, [current], sessionEpochs);
    await act(async () => first.rerender({ active: false, sessionEpochs }));
    await act(async () => {
      response.resolve({
        post: {
          id: reply.commentId,
          topic_id: Number(topic.id),
          post_number: reply.floor,
          cooked: '<p>first edit</p>',
          raw: 'first edit'
        }
      });
      await firstSave;
    });
    expect(appQueryClient.getQueryData(repliesKey)).toMatchObject({ pages: [{ items: [reply] }] });
    expect(appQueryClient.getQueryData(currentKey)).toMatchObject({ pages: [{ items: [current] }] });
    expect(second.result.current.topicSession.state.replyContent).toBe('second edit');
  });

  it('preserves the second editor draft when its original reply has changed', async () => {
    const reply = { ...editableReply, likeCount: 7 };
    const topic = detailFor('linuxdo', { polls: [], replies: [reply] });
    const { repliesKey } = seedTopicCache(topic, [reply]);
    const first = await renderActions({ topicDetail: topic, topicReplies: [reply] });
    const second = await renderActions({ topicDetail: topic, topicReplies: [reply] });
    await act(async () => {
      await first.result.current.actions.editReply(reply);
      first.result.current.topicSession.commands.composer.changeContent('first newer version');
      await second.result.current.actions.editReply(reply);
      second.result.current.topicSession.commands.composer.changeContent('draft from the older version');
    });
    mockRunLinuxDoAction.mockResolvedValueOnce({
      post: {
        id: reply.commentId,
        topic_id: Number(topic.id),
        post_number: reply.floor,
        cooked: '<p>first newer version</p>',
        raw: 'first newer version'
      }
    });
    await act(async () => {
      await first.result.current.actions.submitReply();
    });
    expect(appQueryClient.getQueryData(repliesKey)).toMatchObject({
      pages: [
        { items: [{ ...reply, contentHtml: '<p>first newer version</p>', contentMarkdown: 'first newer version' }] }
      ]
    });
    await act(async () => {
      await second.result.current.actions.submitReply();
    });
    expect(mockRunLinuxDoAction).toHaveBeenCalledTimes(1);
    expect(second.result.current.topicSession.state.replyEditRecovery).toBe('draft from the older version');
  });

  it('rechecks the exact cached reply permission before editing', async () => {
    const reply = { ...editableReply };
    const linuxDoDetail = detailFor('linuxdo', { canCreatePost: false, polls: [], replies: [reply] });
    seedTopicCache(linuxDoDetail, [reply]);
    const hook = await renderActions({ topicDetail: linuxDoDetail, topicReplies: [reply] });

    await act(async () => {
      await hook.result.current.actions.editReply(reply);
      hook.result.current.topicSession.commands.composer.changeContent('不能以旧权限提交的正文');
    });
    seedTopicCache(linuxDoDetail, [{ ...reply, canEdit: false }]);

    await act(async () => {
      await hook.result.current.actions.submitReply();
    });

    expect(mockRunLinuxDoAction).not.toHaveBeenCalled();
    expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe('closed');
    expect(hook.result.current.topicSession.state.replyEditRecovery).toBe('不能以旧权限提交的正文');

    seedTopicCache(linuxDoDetail, [reply]);
    await act(async () => {
      await hook.result.current.actions.editReply(reply);
      hook.result.current.topicSession.commands.composer.changeContent('缓存已不存在的正文');
    });
    seedTopicCache(linuxDoDetail, []);
    await act(async () => {
      await hook.result.current.actions.submitReply();
    });

    expect(mockRunLinuxDoAction).not.toHaveBeenCalled();
    expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe('closed');
    expect(hook.result.current.topicSession.state.replyEditRecovery).toBe('缓存已不存在的正文');
  });

  it('fails closed on conflicting duplicate edit permissions across cached pages', async () => {
    const reply = { ...editableReply };
    const linuxDoDetail = detailFor('linuxdo', { canCreatePost: false, polls: [], replies: [reply] });
    const { repliesKey } = seedTopicCache(linuxDoDetail, [reply]);
    const hook = await renderActions({ topicDetail: linuxDoDetail, topicReplies: [reply] });
    await act(async () => {
      await hook.result.current.actions.editReply(reply);
      hook.result.current.topicSession.commands.composer.changeContent('跨页权限冲突时保留的正文');
    });
    const current = appQueryClient.getQueryData<{
      pages: { items: Reply[]; [key: string]: unknown }[];
      pageParams: unknown[];
    }>(repliesKey);
    appQueryClient.setQueryData(repliesKey, {
      ...current,
      pages: [
        { ...current?.pages[0], items: [reply] },
        { ...current?.pages[0], items: [{ ...reply, canEdit: false }] }
      ],
      pageParams: [null, 2]
    });

    await act(async () => {
      await hook.result.current.actions.submitReply();
    });

    expect(mockRunLinuxDoAction).not.toHaveBeenCalled();
    expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe('closed');
    expect(hook.result.current.topicSession.state.replyEditRecovery).toBe('跨页权限冲突时保留的正文');
  });

  it.each([
    { name: 'identical observations', patch: {}, allowed: true },
    { name: 'unknown permission', patch: { canEdit: undefined }, allowed: false },
    { name: 'conflicting content', patch: { contentMarkdown: 'changed' }, allowed: false },
    { name: 'conflicting author', patch: { authorId: 'another-author' }, allowed: false },
    { name: 'ambiguous identity', patch: { replyLocationConflict: 'identity' as const }, allowed: false }
  ])('checks overlapping edit observations with $name', async ({ patch, allowed }) => {
    const reply: Reply = { ...editableReply, authorId: 'alice-id' };
    const topic = detailFor('linuxdo', { polls: [], replies: [reply] });
    const { repliesKey } = seedTopicCache(topic, [reply]);
    const hook = await renderActions({ topicDetail: topic, topicReplies: [reply] });
    await act(async () => {
      await hook.result.current.actions.editReply(reply);
      hook.result.current.topicSession.commands.composer.changeContent('updated draft');
    });
    appQueryClient.setQueryData(repliesKey, {
      pages: [{ items: [reply] }, { items: [{ ...reply, ...patch }] }],
      pageParams: [null, 2]
    });
    mockGetDocument.mockResolvedValueOnce({ canceled: true, assets: null });
    await act(async () => {
      await hook.result.current.actions.uploadReplyImageMarkup();
    });
    expect(mockGetDocument).toHaveBeenCalledTimes(allowed ? 1 : 0);
    await act(async () => {
      await hook.result.current.actions.submitReply();
    });
    expect(mockRunLinuxDoAction).toHaveBeenCalledTimes(allowed ? 1 : 0);
  });

  it('immediately detaches an edit when refreshed replies revoke or remove it', async () => {
    const reply = { ...editableReply };
    const linuxDoDetail = detailFor('linuxdo', { canCreatePost: true, polls: [], replies: [reply] });
    seedTopicCache(linuxDoDetail, [reply]);
    const hook = await renderActions({ topicDetail: linuxDoDetail, topicReplies: [reply] });

    await act(async () => {
      await hook.result.current.actions.editReply(reply);
      hook.result.current.topicSession.commands.composer.changeContent('权限撤回后保留的草稿');
    });
    await hook.rerender({
      sessionEpochs: initialForumSessionEpochs,
      topicReplies: [{ ...reply, canEdit: false }]
    });

    expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe('closed');
    expect(hook.result.current.topicSession.state.replyEditRecovery).toBe('权限撤回后保留的草稿');

    await hook.rerender({ sessionEpochs: initialForumSessionEpochs, topicReplies: [reply] });
    await act(async () => {
      await hook.result.current.actions.editReply(reply);
      hook.result.current.topicSession.commands.composer.changeContent('回复消失后保留的草稿');
    });
    await hook.rerender({ sessionEpochs: initialForumSessionEpochs, topicReplies: [] });

    expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe('closed');
    expect(hook.result.current.topicSession.state.replyEditRecovery).toBe('回复消失后保留的草稿');
    expect(mockRunLinuxDoAction).not.toHaveBeenCalled();
    expect(mockGetDocument).not.toHaveBeenCalled();
  });

  it('rechecks edit permission after query cancellation and before transport', async () => {
    const reply = { ...editableReply };
    const linuxDoDetail = detailFor('linuxdo', { canCreatePost: false, polls: [], replies: [reply] });
    const cancellation = Promise.withResolvers<void>();
    const cancelQueries = jest
      .spyOn(appQueryClient, 'cancelQueries')
      .mockImplementation(async () => cancellation.promise);
    seedTopicCache(linuxDoDetail, [reply]);
    const hook = await renderActions({ topicDetail: linuxDoDetail, topicReplies: [reply] });
    await act(async () => {
      await hook.result.current.actions.editReply(reply);
      hook.result.current.topicSession.commands.composer.changeContent('取消查询期间失效的正文');
    });
    let submission!: Promise<void>;

    await act(async () => {
      submission = hook.result.current.actions.submitReply();
      await Promise.resolve();
    });
    await waitFor(() => expect(cancelQueries).toHaveBeenCalledTimes(3));
    seedTopicCache(linuxDoDetail, [{ ...reply, canEdit: false }]);
    await act(async () => {
      cancellation.resolve();
      await submission;
    });

    expect(mockRunLinuxDoAction).not.toHaveBeenCalled();
    expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe('closed');
    expect(hook.result.current.topicSession.state.replyEditRecovery).toBe('取消查询期间失效的正文');
  });

  it.each([
    { caseLabel: 'permission revoked', invalidation: 'revoked' as const },
    { caseLabel: 'reply missing', invalidation: 'missing' as const }
  ])('rejects a stale edit before NodeImage credentials and file selection ($caseLabel)', async ({ invalidation }) => {
    const reply = { ...editableReply };
    const nodeSeekDetail = detailFor('nodeseek', { canCreatePost: true, polls: [], replies: [reply] });
    const ensureNodeImageApiKey = jest.fn(async () => 'must-not-be-read');
    seedTopicCache(nodeSeekDetail, [reply]);
    const hook = await renderActions({
      ensureNodeImageApiKey,
      topicDetail: nodeSeekDetail,
      topicReplies: [reply]
    });

    await act(async () => {
      await hook.result.current.actions.editReply(reply);
    });
    seedTopicCache(nodeSeekDetail, invalidation === 'missing' ? [] : [{ ...reply, canEdit: false }]);
    await act(async () => {
      await hook.result.current.actions.uploadReplyImageMarkup();
    });

    expect(ensureNodeImageApiKey).not.toHaveBeenCalled();
    expect(mockCurrentNodeImageGeneration).not.toHaveBeenCalled();
    expect(mockGetDocument).not.toHaveBeenCalled();
    expect(mockUploadNodeSeekReplyImage).not.toHaveBeenCalled();
    expect(mockRunNodeSeekAction).not.toHaveBeenCalled();
    expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe('closed');
    expect(hook.result.current.topicSession.state.replyEditRecovery).toBeNull();
  });

  it('rechecks edit permission after NodeImage credentials and before file selection', async () => {
    const reply = { ...editableReply };
    const nodeSeekDetail = detailFor('nodeseek', { canCreatePost: true, polls: [], replies: [reply] });
    const apiKey = Promise.withResolvers<string | null>();
    const ensureNodeImageApiKey = jest.fn(() => apiKey.promise);
    seedTopicCache(nodeSeekDetail, [reply]);
    const hook = await renderActions({
      ensureNodeImageApiKey,
      topicDetail: nodeSeekDetail,
      topicReplies: [reply]
    });

    await act(async () => {
      await hook.result.current.actions.editReply(reply);
    });
    let upload!: Promise<unknown>;
    await act(async () => {
      upload = hook.result.current.actions.uploadReplyImageMarkup();
      await Promise.resolve();
    });
    await waitFor(() => expect(ensureNodeImageApiKey).toHaveBeenCalledTimes(1));
    seedTopicCache(nodeSeekDetail, [{ ...reply, canEdit: false }]);
    await act(async () => {
      apiKey.resolve('must-not-authorize-picker');
      await upload;
    });

    expect(mockGetDocument).not.toHaveBeenCalled();
    expect(mockUploadNodeSeekReplyImage).not.toHaveBeenCalled();
    expect(mockRunNodeSeekAction).not.toHaveBeenCalled();
    expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe('closed');
    expect(hook.result.current.topicSession.state.replyEditRecovery).toBeNull();
  });

  it('derives edit cache keys without a competing refetch', async () => {
    const reply = { ...editableReply };
    const linuxDoDetail = detailFor('linuxdo', { canCreatePost: false, polls: [], replies: [reply] });
    const ticketEpochs = { ...initialForumSessionEpochs, linuxdo: 7 };
    const { repliesKey } = seedTopicCache(linuxDoDetail, [reply], ticketEpochs);
    const expectStaleOnly = observeWriteCaches(repliesKey);
    const hook = await renderActions({
      ensureWritableSession: async () => ({
        source: 'linuxdo',
        identityKey: 'linuxdo:account-a',
        sessionEpoch: 7
      }),
      isWritableSessionTicketCurrent: () => true,
      topicDetail: linuxDoDetail,
      topicReplies: [reply]
    });

    await act(async () => {
      await hook.result.current.actions.editReply(reply);
      hook.result.current.topicSession.commands.composer.changeContent('ticket epoch body');
    });
    await act(async () => {
      await hook.result.current.actions.submitReply();
    });

    expect(mockRunLinuxDoAction).toHaveBeenCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({
          path: '/posts/101.json',
          method: 'PUT'
        })
      })
    );
    expectStaleOnly();
  });

  it('removes deleted NodeSeek polls from both cached reply orders immediately after a confirmed edit', async () => {
    const reply: Reply = {
      ...editableReply,
      contentMarkdown: '旧正文\n\nnsapp://vote?id=3199\n\nnsapp://vote?id=3200',
      polls: ['3199', '3200'].map((id) => ({ id, options: [{ id: '1', label: 'A' }] }))
    };
    const { detailKey, repliesKey } = seedTopicCache(detail, [reply]);
    const newestKey = forumQueryKeys.replies(detailKey, 'newest');
    appQueryClient.setQueryData(newestKey, appQueryClient.getQueryData(repliesKey));
    mockRunNodeSeekAction.mockImplementation(runNodeSeekActionActual);
    const fetcher = jest.fn(async () => new Response('{"success":true}'));
    const hook = await renderActions({ fetcher, topicReplies: [reply] });
    await act(async () => {
      await hook.result.current.actions.editReply(reply);
      hook.result.current.topicSession.commands.composer.changeContent('编辑后纯文本');
    });
    await act(async () => hook.result.current.actions.submitReply());

    expect(fetcher).toHaveBeenCalledTimes(1);
    for (const key of [repliesKey, newestKey]) {
      const updated = appQueryClient.getQueryData<{ pages: { items: Reply[] }[] }>(key)?.pages[0]?.items[0];
      expect(updated?.contentMarkdown).toBe('编辑后纯文本');
      expect(updated?.polls || []).toEqual([]);
      const plan = requirePreparedForumContent(updated?.preparedContent, updated?.contentHtml, {
        polls: updated?.polls,
        role: 'reply',
        source: 'nodeseek'
      });
      expect(plan.rows.some((row) => row.type === 'poll')).toBe(false);
    }
  });

  it('closes an edit composer, keeps unconfirmed content out of cache, and refreshes only replies', async () => {
    const reply = { ...editableReply };
    const linuxDoDetail = detailFor('linuxdo', { canCreatePost: false, polls: [], replies: [reply] });
    const { detailKey, repliesKey } = seedTopicCache(linuxDoDetail, [reply]);
    const hook = await renderActions({ topicDetail: linuxDoDetail, topicReplies: [reply] });
    await act(async () => {
      await hook.result.current.actions.editReply(reply);
      hook.result.current.topicSession.commands.composer.changeContent('server must confirm this body');
    });

    await act(async () => {
      await hook.result.current.actions.submitReply();
    });

    expect(mockRunLinuxDoAction).toHaveBeenCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({
          path: '/posts/101.json',
          method: 'PUT'
        })
      })
    );
    expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe('closed');
    expect(hook.result.current.topicSession.state.replyContent).toBe('');
    expect(appQueryClient.getQueryData<TopicDetail>(detailKey)?.replies[0]?.contentHtml).toBe('<p>old</p>');
    expect(appQueryClient.getQueryState(repliesKey)?.isInvalidated).toBe(true);
    expect(appQueryClient.getQueryState(detailKey)?.isInvalidated).toBe(false);
  });

  it.each([
    ['linuxdo', '{"success":false,"errors":["编辑被拒绝"]}', 2],
    ['linuxdo', '{}', 1],
    ['nodeseek', '{}', 1]
  ] as const)('keeps the %s reply edit draft after %s', async (source, body, attempts) => {
    mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
    mockRunNodeSeekAction.mockImplementation(runNodeSeekActionActual);
    const topic = detailFor(source, { replies: [editableReply], replyCount: 1 });
    const { detailKey } = seedTopicCache(topic, [editableReply]);
    const writes = jest.fn(() => new Response(body));
    const fetcher: typeof fetch = async (input, init) => {
      prepareRequestToSend(init);
      return String(input).endsWith('/session/csrf') ? new Response('{"csrf":"fixture"}') : writes();
    };
    const confirmedRetry = jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
      buttons?.find((button) => button.style === 'cancel')?.onPress?.();
    });
    const refreshTopicReplies = jest.fn(async () => 'completed' as const);
    const hook = await renderActions({
      fetcher,
      refreshTopicReplies,
      topicDetail: topic,
      topicReplies: [editableReply]
    });
    await act(async () => {
      await hook.result.current.actions.editReply(editableReply);
      hook.result.current.topicSession.commands.composer.changeContent('保留这份编辑草稿');
    });
    await act(async () => hook.result.current.actions.submitReply());
    expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe('edit');
    expect(hook.result.current.topicSession.state.replyContent).toBe('保留这份编辑草稿');
    await act(async () => hook.result.current.actions.submitReply());

    expect(writes).toHaveBeenCalledTimes(attempts);
    expect(confirmedRetry).toHaveBeenCalledTimes(attempts === 1 ? 1 : 0);
    expect(refreshTopicReplies).not.toHaveBeenCalled();
    expect(appQueryClient.getQueryData<TopicDetail>(detailKey)).toMatchObject({
      replyCount: 1,
      replies: [editableReply]
    });
  });

  it.each([
    ['{"success":false}', 2, false],
    ['{}', 1, false],
    ['', 1, true]
  ] as const)('settles LinuxDo reply deletion from its HTTP receipt %j', async (body, attempts, confirmed) => {
    mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
    const reply: Reply = { ...editableReply, canDelete: true };
    const topic = detailFor('linuxdo', { replies: [reply], replyCount: 1 });
    const { detailKey, repliesKey } = seedTopicCache(topic, [reply]);
    const writes = jest.fn(() => new Response(body));
    const fetcher: typeof fetch = async (input, init) => {
      prepareRequestToSend(init);
      return String(input).endsWith('/session/csrf') ? new Response('{"csrf":"fixture"}') : writes();
    };
    const refreshTopicReplies = jest.fn(async () => 'failed' as const);
    jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
      const confirm = buttons?.find((button) => button.text === '删除');
      (confirm ?? buttons?.find((button) => button.style === 'cancel'))?.onPress?.();
    });
    const hook = await renderActions({ fetcher, refreshTopicReplies, topicDetail: topic, topicReplies: [reply] });
    await act(async () => hook.result.current.actions.deleteReply(reply));
    if (!confirmed) await act(async () => hook.result.current.actions.deleteReply(reply));

    expect(writes).toHaveBeenCalledTimes(attempts);
    const expected = confirmed ? [] : [reply];
    expect(appQueryClient.getQueryData<TopicDetail>(detailKey)).toMatchObject({
      replyCount: expected.length,
      replies: expected
    });
    expect(appQueryClient.getQueryData<{ pages: { items: Reply[] }[] }>(repliesKey)?.pages[0]?.items).toEqual(expected);
    expect(refreshTopicReplies).toHaveBeenCalledTimes(confirmed ? 1 : 0);
  });

  it.each([
    'preflight timeout',
    'preflight HTTP 503',
    'missing confirmation',
    'canceled after preflight',
    'commit disconnect',
    'direct commit disconnect',
    'commit confirmed'
  ] as const)('tracks delivery only for the Yaohuo delete commit on %s', async (scenario) => {
    mockRunYaohuoAction.mockImplementation(runYaohuoActionActual);
    const direct = scenario === 'direct commit disconnect';
    const confirmed = scenario === 'commit confirmed';
    const unconfirmed = direct || scenario === 'commit disconnect';
    let focused = true;
    const topic = detailFor('yaohuo');
    const target = `siteid=1000&classid=177&reid=9&id=${topic.id}`;
    const commitPath = `/bbs/book_re_del.aspx?action=godel&${target}`;
    const reply: Reply = {
      ...ownYaohuoReply,
      canDelete: true,
      deletePath: direct ? commitPath : `/bbs/book_re_del.aspx?action=go&${target}`
    };
    const topicDetail = { ...topic, replies: [reply], replyCount: 1 };
    const { repliesKey } = seedTopicCache(topicDetail, [reply]);
    const requests: (string | null)[] = [];
    const fetcher: typeof fetch = async (input, init) => {
      prepareRequestToSend(init);
      const action = new URL(String(input)).searchParams.get('action');
      requests.push(action);
      if (action === 'go') {
        if (scenario === 'preflight timeout') throw new RequestTimeoutError();
        if (scenario === 'preflight HTTP 503') return new Response('', { status: 503 });
        if (scenario === 'missing confirmation') return new Response('<p>删除操作</p>');
        if (scenario === 'canceled after preflight') focused = false;
        return new Response(`<a href="${commitPath}">确定删除</a>`);
      }
      if (!confirmed) throw new Error('Transport disconnected');
      return new Response('<div class="tip">删除成功</div>');
    };
    const refreshTopicReplies = jest.fn(async () => 'completed');
    const notify = jest.fn();
    jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
      buttons?.find((button) => button.text === '删除')?.onPress?.();
    });
    const hook = await renderActions({
      fetcher,
      refreshTopicReplies,
      isRouteFocused: () => focused,
      notify,
      topicDetail,
      topicReplies: [reply]
    });
    await act(async () => hook.result.current.actions.deleteReply(reply));

    expect(requests).toEqual([...(direct ? [] : ['go']), ...(unconfirmed || confirmed ? ['godel'] : [])]);
    const receipts = appQueryClient.getQueriesData({ queryKey: forumWriteReceiptKeys.source('yaohuo') });
    expect(receipts.map(([, receipt]) => receipt)).toEqual(unconfirmed ? ['unconfirmed'] : []);
    expect(refreshTopicReplies).toHaveBeenCalledTimes(confirmed ? 1 : 0);
    expect(appQueryClient.getQueryData<{ pages: { items: Reply[] }[] }>(repliesKey)?.pages[0]?.items).toEqual(
      confirmed ? [] : [reply]
    );
  });

  it.each(['pagination', 'query order', 'confirmation link'] as const)(
    'shares the uncertain Yaohuo delete receipt across refreshed %s for the same reply',
    async (change) => {
      mockRunYaohuoAction.mockImplementation(runYaohuoActionActual);
      const topic = detailFor('yaohuo');
      const endpoint = '/bbs/book_re_del.aspx';
      const common = `classid=177&id=${topic.id}&siteid=1000`;
      const original: Reply = {
        ...ownYaohuoReply,
        canDelete: true,
        deletePath: `${endpoint}?action=godel&reid=9&page=1&lpage=2&${common}`
      };
      const refreshed: Reply = {
        ...original,
        deletePath:
          change === 'query order'
            ? `${endpoint}?${common}&lpage=2&page=1&reid=9&action=godel`
            : `${endpoint}?action=${change === 'confirmation link' ? 'go' : 'godel'}&reid=9&page=6&lpage=5&${common}`
      };
      const other = { ...original, commentId: 10, floor: 10, deletePath: `${endpoint}?action=godel&reid=10&${common}` };
      const requests: { action: string | null; reid: string | null; page: string | null; lpage: string | null }[] = [];
      const fetcher: typeof fetch = async (input, init) => {
        prepareRequestToSend(init);
        const url = new URL(String(input));
        expect(url.pathname).toBe(endpoint);
        const action = url.searchParams.get('action');
        const reid = url.searchParams.get('reid');
        requests.push({ action, reid, page: url.searchParams.get('page'), lpage: url.searchParams.get('lpage') });
        if (requests.length === 1) throw new Error('Transport disconnected after delete dispatch');
        if (action === 'go') {
          url.searchParams.set('action', 'godel');
          return new Response(`<a href="${url.pathname}${url.search}">确定删除</a>`);
        }
        return new Response('<div class="tip">删除成功</div>');
      };
      const topicDetail = { ...topic, replies: [original, other], replyCount: 2 };
      seedTopicCache(topicDetail, topicDetail.replies);
      const refreshTopicReplies = jest.fn(async () => 'completed');
      const hook = await renderActions({
        fetcher,
        refreshTopicReplies,
        topicDetail,
        topicReplies: topicDetail.replies
      });
      const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
      const press = async (label: string) => {
        const button = alert.mock.lastCall?.[2]?.find(({ text }) => text === label);
        if (!button?.onPress) throw new Error(`Missing alert action ${label}`);
        await act(() => button.onPress?.());
      };
      const deleteReply = async (reply: Reply) => {
        await act(() => hook.result.current.actions.deleteReply(reply));
        await press('删除');
      };
      const receipts = () => appQueryClient.getQueriesData({ queryKey: forumWriteReceiptKeys.source('yaohuo') });

      await deleteReply(original);
      await waitFor(() => expect(receipts().map(([, receipt]) => receipt)).toEqual(['unconfirmed']));
      expect(requests).toHaveLength(1);

      const refreshedDetail = { ...topicDetail, replies: [refreshed, other] };
      const { detailKey } = seedTopicCache(refreshedDetail, refreshedDetail.replies);
      await hook.rerender({
        sessionEpochs: initialForumSessionEpochs,
        topicDetail: refreshedDetail,
        topicReplies: refreshedDetail.replies
      });
      await deleteReply(other);
      await waitFor(() => expect(refreshTopicReplies).toHaveBeenCalledTimes(1));
      expect(requests[1]).toMatchObject({ action: 'godel', reid: '10' });
      expect(receipts().map(([, receipt]) => receipt)).toEqual(['unconfirmed']);
      expect(appQueryClient.getQueryData<TopicDetail>(detailKey)?.replies).toEqual([refreshed]);

      await deleteReply(refreshed);
      expect(alert.mock.lastCall?.[0]).toBe('上次回复操作结果未知');
      expect(requests).toHaveLength(2);
      await press('核对后重试');
      await waitFor(() => expect(refreshTopicReplies).toHaveBeenCalledTimes(2));
      expect(requests.slice(2).map(({ action, reid }) => [action, reid])).toEqual(
        change === 'confirmation link'
          ? [
              ['go', '9'],
              ['godel', '9']
            ]
          : [['godel', '9']]
      );
      expect(requests.at(-1)).toMatchObject({
        page: change === 'query order' ? '1' : '6',
        lpage: change === 'query order' ? '2' : '5'
      });
      expect(receipts()).toEqual([]);
      expect(appQueryClient.getQueryData<TopicDetail>(detailKey)?.replies).toEqual([]);
    }
  );

  it.each(['reply', 'delete'] as const)(
    'blocks a Yaohuo %s when managed cookies identify conflicting accounts',
    async (action) => {
      const topic = detailFor('yaohuo', { categoryId: '177' });
      const reply = {
        ...ownYaohuoReply,
        canDelete: true,
        deletePath: '/bbs/book_re_del.aspx?action=godel&siteid=1000&classid=177&reid=9&id=' + topic.id
      };
      const opening = { ...topic, replies: [reply], replyCount: 1 };
      seedTopicCache(opening, [reply]);
      const fetcher = jest.fn<typeof fetch>();
      const notify = jest.fn();
      jest.mocked(readManagedCookieHeader).mockResolvedValueOnce({
        status: 'ok',
        header: 'sidyaohuo=first-session; SIDYAOHUO=second-session'
      });
      jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
        buttons?.find(({ text }) => text === '删除')?.onPress?.();
      });
      const hook = await renderActions({ fetcher, notify, topicDetail: opening, topicReplies: [reply] });
      await act(() => hook.result.current.topicSession.commands.composer.changeContent('受保护的回复草稿'));
      await act(async () => {
        if (action === 'reply') await hook.result.current.actions.submitReply();
        else await hook.result.current.actions.deleteReply(reply);
      });
      expect(readManagedCookieHeader).toHaveBeenCalledTimes(1);
      expect(mockRunYaohuoAction).not.toHaveBeenCalled();
      expect(fetcher).not.toHaveBeenCalled();
      expect(notify).toHaveBeenCalledWith('妖火登录状态存在冲突，请重新检测登录状态');
      expect(hook.result.current.topicSession.state.replyContent).toBe('受保护的回复草稿');
    }
  );

  it('reports a malformed Yaohuo delete link through the write diagnostic path without sending it', async () => {
    const events = captureDiagnosticEvents();
    const topic = detailFor('yaohuo');
    const reply = {
      ...ownYaohuoReply,
      deletePath: `/bbs/book_re_del.aspx?action=godel&id=${topic.id}&reid=x&classid=177`
    };
    const notify = jest.fn();
    const fetcher = jest.fn<typeof fetch>();
    const ensureWritableSession = jest.fn(async () => ({
      source: 'yaohuo' as const,
      identityKey: 'yaohuo:7',
      sessionEpoch: 0
    }));
    jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
      buttons?.find(({ text }) => text === '删除')?.onPress?.();
    });
    const hook = await renderActions({
      fetcher,
      ensureWritableSession,
      notify,
      topicDetail: topic,
      topicReplies: [reply]
    });

    await act(() => hook.result.current.actions.deleteReply(reply));
    await waitFor(() =>
      expect(events).toContainEqual(
        expect.objectContaining({ operation: 'delete', phase: 'finish', outcome: 'failure' })
      )
    );
    expect(ensureWritableSession).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('回复 id 不正确'));
    expect(fetcher).not.toHaveBeenCalled();
    expect(appQueryClient.getQueriesData({ queryKey: forumWriteReceiptKeys.source('yaohuo') })).toEqual([]);
  });

  it('settles a confirmed LinuxDo edit even if the reply refresh fails', async () => {
    mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
    const topic = detailFor('linuxdo', { replies: [editableReply], replyCount: 1 });
    seedTopicCache(topic, [editableReply]);
    const fetcher = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      prepareRequestToSend(init);
      return Response.json(String(input).endsWith('/session/csrf') ? { csrf: 'fixture' } : { success: 'OK' });
    });
    const refreshTopicReplies = jest.fn(async () => 'failed' as const);
    const hook = await renderActions({
      fetcher,
      refreshTopicReplies,
      topicDetail: topic,
      topicReplies: [editableReply]
    });
    await act(async () => {
      await hook.result.current.actions.editReply(editableReply);
      hook.result.current.topicSession.commands.composer.changeContent('已成功修改的回复');
    });
    await act(async () => hook.result.current.actions.submitReply());
    expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe('closed');
    expect(hook.result.current.topicSession.state.replyContent).toBe('');
    expect(fetcher.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(['GET', 'PUT']);
    expect(refreshTopicReplies).toHaveBeenCalledTimes(1);
  });

  it('removes a reply without a competing refetch', async () => {
    const reply: Reply = {
      author: 'alice',
      canDelete: true,
      commentId: 101,
      contentHtml: '<p>reply</p>',
      createdAt: '2026-07-20T00:01:00.000Z',
      floor: 2
    };
    const linuxDoDetail = detailFor('linuxdo', { polls: [], replies: [reply], replyCount: 1 });
    const { detailKey, repliesKey } = seedTopicCache(linuxDoDetail, [reply]);
    appQueryClient.setQueryData(repliesKey, {
      pages: [{ items: [reply], currentPage: 2, currentOffset: 30, hasMore: false, nextPage: null }],
      pageParams: [{ kind: 'cursor', page: 2, offset: 30 }]
    });
    const refreshTopicReplies = jest.fn<Parameters<typeof useTopicActionsController>[0]['refreshTopicReplies']>(
      async () => 'completed'
    );
    const expectStaleOnly = observeWriteCaches(repliesKey);
    const alert = jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
      buttons?.find((button) => button.text === '删除')?.onPress?.();
    });
    const hook = await renderActions({ refreshTopicReplies, topicDetail: linuxDoDetail, topicReplies: [reply] });

    await act(async () => {
      hook.result.current.actions.deleteReply(reply);
    });
    await waitFor(() => expect(mockRunLinuxDoAction).toHaveBeenCalledTimes(1));

    const replyCache = appQueryClient.getQueryData<{ pages: { items: Reply[] }[] }>(repliesKey);
    expect(replyCache?.pages[0]?.items).toEqual([]);
    expect(appQueryClient.getQueryData<TopicDetail>(detailKey)).toMatchObject({ replyCount: 0, replies: [] });
    expectStaleOnly();
    expect(appQueryClient.getQueryState(detailKey)?.isInvalidated).toBe(false);
    expect(refreshTopicReplies).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'deleted',
        target: { kind: 'comment-id', commentId: 101 },
        position: { kind: 'cursor', page: 2, offset: 30 }
      }),
      expect.any(Object)
    );
    alert.mockRestore();
  });

  it.each(['revoked', 'granted', 'outside the window'] as const)(
    'checks a reply deletion against the refreshed window (%s)',
    async (permission) => {
      const reply: Reply = { ...editableReply, canDelete: true };
      const opening = detailFor('linuxdo', { replies: [reply] });
      const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
      const hook = await renderActions({ topicDetail: opening, topicReplies: [reply] });
      await act(() => hook.result.current.actions.deleteReply(reply));
      const confirm = alert.mock.calls.at(-1)?.[2]?.find((button) => button.text === '删除')?.onPress;
      expect(confirm).toBeDefined();
      expect(mockRunLinuxDoAction).not.toHaveBeenCalled();

      const refreshedReplies =
        permission === 'outside the window' ? [] : [{ ...reply, canDelete: permission === 'granted' }];
      await hook.rerender({ sessionEpochs: initialForumSessionEpochs, topicReplies: refreshedReplies });
      await act(async () => confirm?.());

      expect(mockRunLinuxDoAction).toHaveBeenCalledTimes(permission === 'revoked' ? 0 : 1);
    }
  );

  it.each([
    ['ordinary', new Error('删除请求失败')],
    ['permission-denied', Object.assign(new Error('没有权限删除回复'), { status: 403 })]
  ])('leaves identity unchanged for %s linux.do delete failure', async (_kind, error) => {
    mockRunLinuxDoAction.mockRejectedValueOnce(error);
    const reply: Reply = {
      author: 'alice',
      canDelete: true,
      commentId: 101,
      contentHtml: '<p>reply</p>',
      createdAt: '2026-07-20T00:01:00.000Z',
      floor: 2
    };
    const linuxDetail = detailFor('linuxdo', {
      polls: [],
      replies: [reply],
      replyCount: 1
    });
    const { detailKey } = seedTopicCache(linuxDetail, [reply]);
    const onSessionExpired = jest.fn();
    const notify = jest.fn();
    jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
      buttons?.find((button) => button.text === '删除')?.onPress?.();
    });
    const hook = await renderActions({
      notify,
      onSessionExpired,
      topicDetail: linuxDetail,
      topicReplies: [reply]
    });

    await act(async () => {
      hook.result.current.actions.deleteReply(reply);
    });
    await waitFor(() => expect(notify).toHaveBeenCalledTimes(1));

    expect(mockRunLinuxDoAction).toHaveBeenCalledTimes(1);
    expect(onSessionExpired).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(error.message);
    expect(appQueryClient.getQueryData<TopicDetail>(detailKey)?.replies).toEqual([reply]);
  });

  it('applies a Yaohuo favorite without global busy state', async () => {
    const transport = Promise.withResolvers<YaohuoActionResult>();
    mockRunYaohuoAction.mockImplementationOnce(async () => transport.promise);
    const yaohuoDetail = detailFor('yaohuo', {
      bookmarked: false,
      categoryId: '177',
      polls: []
    });
    const { detailKey } = seedTopicCache(yaohuoDetail);
    const notify = jest.fn();
    const hook = await renderActions({ notify, topicDetail: yaohuoDetail });
    let favorite!: Promise<void>;

    await act(async () => {
      favorite = hook.result.current.actions.favoriteOnYaohuoSite();
      await Promise.resolve();
    });
    await waitFor(() => expect(mockRunYaohuoAction).toHaveBeenCalledTimes(1));
    expect(hook.result.current.actions.actionBusy).toBe(false);
    expect(appQueryClient.getQueryData<TopicDetail>(detailKey)?.bookmarked).toBe(true);

    await act(async () => {
      transport.resolve({ status: 'confirmed', message: '收藏成功', favoriteId: 987 });
      await favorite;
    });
    expect(mockRunYaohuoAction).toHaveBeenCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({
          method: 'POST',
          path: '/bbs/Share.aspx?format=json',
          body: 'action=fav&siteid=1000&classid=177&id=42'
        })
      })
    );
    expect(appQueryClient.getQueryData<TopicDetail>(detailKey)).toMatchObject({
      bookmarked: true,
      bookmarkId: 987
    });
    expect(notify).toHaveBeenCalledWith('收藏已提交');
    expect(readManagedCookieHeader).not.toHaveBeenCalled();
  });

  it('rechecks an unconfirmed Yaohuo favorite without sending another write', async () => {
    const receipt = Promise.withResolvers<YaohuoActionResult>();
    const fetcher = jest.fn<typeof fetch>(async (_input, init) => {
      prepareRequestToSend(init);
      return new Response('{}');
    });
    mockRunYaohuoAction.mockImplementationOnce(async ({ fetcher: actionFetcher }) => {
      await actionFetcher!('https://www.yaohuo.me/bbs/Share.aspx?format=json', {
        method: 'POST',
        body: 'action=fav&siteid=1000&classid=177&id=42'
      });
      return receipt.promise;
    });
    const yaohuoDetail = detailFor('yaohuo', {
      bookmarked: false,
      categoryId: '177',
      polls: []
    });
    const { detailKey } = seedTopicCache(yaohuoDetail);
    const notify = jest.fn();
    const getTopic = jest
      .fn<ReadGateway['getTopic']>()
      .mockResolvedValueOnce(
        prepareTopicContent({ ...yaohuoDetail, source: 'linuxdo', bookmarked: true, bookmarkId: 88 })
      )
      .mockResolvedValue(prepareTopicContent({ ...yaohuoDetail, bookmarked: true, bookmarkId: 987 }));
    const hook = await renderActions({ fetcher, notify, topicDetail: yaohuoDetail, interactionReads: { getTopic } });
    let first!: Promise<void>;
    await act(async () => {
      first = hook.result.current.actions.favoriteOnYaohuoSite();
    });
    await waitFor(() => expect(hook.result.current.actions.decisionFor({ action: 'bookmark' }).reason).toBe('pending'));
    await act(async () => {
      receipt.resolve({ status: 'unknown', message: '操作结果无法确认，请刷新原帖核对' });
      await first;
      expect(notify).toHaveBeenCalledWith('收藏结果待核对。再次点击可读取原站状态。');
      expect(appQueryClient.getQueryData<TopicDetail>(detailKey)?.bookmarked).toBe(false);
      await hook.result.current.actions.favoriteOnYaohuoSite();
    });

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(getTopic).toHaveBeenCalledTimes(1);
    expect(getTopic).toHaveBeenCalledWith({ source: 'yaohuo', id: yaohuoDetail.id, topic: yaohuoDetail });
    expect(notify).toHaveBeenCalledWith('妖火仍未确认原站收藏状态');
    expect(appQueryClient.getQueryData<TopicDetail>(detailKey)?.bookmarked).toBe(false);
    await act(() => hook.result.current.actions.favoriteOnYaohuoSite());
    expect(getTopic).toHaveBeenCalledTimes(2);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(mockRunYaohuoAction).toHaveBeenCalledTimes(1);
    expect(appQueryClient.getQueryData<TopicDetail>(detailKey)).toMatchObject({ bookmarked: true, bookmarkId: 987 });
    expect(notify).toHaveBeenCalledWith('已核对原站收藏状态');
  });

  it('cancels a Yaohuo favorite and clears the visible state', async () => {
    mockRunYaohuoAction.mockResolvedValueOnce({ status: 'confirmed', message: '已取消收藏' });
    const yaohuoDetail = detailFor('yaohuo', {
      bookmarked: true,
      bookmarkId: 987,
      categoryId: '177',
      polls: []
    });
    const { detailKey } = seedTopicCache(yaohuoDetail);
    const notify = jest.fn();
    const hook = await renderActions({ notify, topicDetail: yaohuoDetail });

    await act(async () => {
      await hook.result.current.actions.favoriteOnYaohuoSite();
    });

    expect(mockRunYaohuoAction).toHaveBeenCalledWith(
      expect.objectContaining({
        request: {
          method: 'POST',
          path: '/bbs/favlist.aspx',
          headers: { accept: '*/*', 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8' },
          body: 'action=delete&siteid=1000&favtypeid=0&id=987&ajax=1'
        }
      })
    );
    expect(appQueryClient.getQueryData<TopicDetail>(detailKey)).toMatchObject({ bookmarked: false });
    expect(appQueryClient.getQueryData<TopicDetail>(detailKey)?.bookmarkId).toBeUndefined();
    expect(notify).toHaveBeenCalledWith('已取消收藏');
    expect(readManagedCookieHeader).not.toHaveBeenCalled();
  });

  it('rolls back an unknown Yaohuo result without depending on its message', async () => {
    mockRunYaohuoAction.mockResolvedValueOnce({
      status: 'unknown',
      message: '请刷新原帖确认最新状态'
    });
    const onSessionExpired = jest.fn();
    const notify = jest.fn();
    const yaohuoDetail = detailFor('yaohuo', {
      bookmarked: false,
      categoryId: '177',
      polls: []
    });
    const { detailKey } = seedTopicCache(yaohuoDetail);
    const hook = await renderActions({
      notify,
      onSessionExpired,
      topicDetail: yaohuoDetail
    });

    await act(async () => {
      await hook.result.current.actions.favoriteOnYaohuoSite();
    });

    expect(onSessionExpired).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith('请刷新原帖确认最新状态');
    expect(appQueryClient.getQueryData<TopicDetail>(detailKey)?.bookmarked).toBe(false);
  });

  it.each(['server rejection', 'identity changes during form read', 'original success response'])(
    'settles the Yaohuo reply draft and list for %s',
    async (scenario) => {
      mockRunYaohuoAction.mockImplementationOnce(
        jest.requireActual<typeof import('@/sources/yaohuo/actionClient')>('@/sources/yaohuo/actionClient')
          .runYaohuoAction
      );
      let ticketCurrent = true;
      const topic = detailFor('yaohuo', { categoryId: '177', polls: [] });
      const fetcher = jest.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === 'GET') {
          if (scenario === 'identity changes during form read') ticketCurrent = false;
          return new Response(
            `<form action="/bbs/book_re.aspx" method="post"><input type="hidden" name="id" value="${topic.id}"><input type="hidden" name="classid" value="177"><input type="hidden" name="__CSRFToken" value="test-token"><textarea name="content"></textarea></form>`
          );
        }
        return new Response(
          `<div class="tip">${scenario === 'original success response' ? '回复成功！ 获得妖晶:30，获得经验:0 跳转中...返回' : '页面已过期，请刷新后重试'}</div>`
        );
      });
      const refreshTopicReplies = jest.fn(async () => 'refreshed');
      const notify = jest.fn();
      const { detailKey } = seedTopicCache(topic);
      const hook = await renderActions({
        topicDetail: topic,
        fetcher,
        refreshTopicReplies,
        notify,
        isWritableSessionTicketCurrent: () => ticketCurrent
      });
      await act(async () => {
        hook.result.current.topicSession.commands.composer.changeContent('生日快乐');
      });
      await act(async () => {
        await hook.result.current.actions.submitReply();
      });
      expect(fetcher.mock.calls.map(([, init]) => init?.method)).toEqual(
        scenario === 'identity changes during form read' ? ['GET'] : ['GET', 'POST']
      );
      if (scenario === 'original success response') {
        expect(hook.result.current.topicSession.state.replyContent).toBe('');
        expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe('closed');
        expect(refreshTopicReplies).toHaveBeenCalledTimes(1);
        expect(notify).toHaveBeenCalledWith('回复已提交');
        return;
      }
      expect(hook.result.current.topicSession.state.replyContent).toBe('生日快乐');
      expect(hook.result.current.topicSession.state.replyComposerIntent.kind).not.toBe('closed');
      expect(refreshTopicReplies).not.toHaveBeenCalled();
      expect(appQueryClient.getQueryState(detailKey)?.isInvalidated).toBe(false);
      if (scenario === 'server rejection') expect(notify).toHaveBeenCalledWith('页面已过期，请刷新后重试');
      expect(notify).not.toHaveBeenCalledWith('回复已提交');
    }
  );

  it('rechecks a parsed linux.do reply login failure once and preserves the failed draft', async () => {
    mockRunLinuxDoAction.mockImplementationOnce(runLinuxDoActionActual);
    const fetcher = jest.fn(async (input: RequestInfo | URL) =>
      String(input).endsWith('/session/csrf')
        ? new Response(JSON.stringify({ csrf: 'token' }))
        : new Response(JSON.stringify({ errors: ['您需要登录才能执行此操作。'] }), { status: 403 })
    );
    const requestAccountRecheck = jest.fn();
    const onSessionExpired = jest.fn();
    const showLinuxDoVerification = jest.fn();
    const notify = jest.fn();
    const linuxDetail = detailFor('linuxdo', { polls: [] });
    seedTopicCache(linuxDetail);
    const hook = await renderActions({
      fetcher,
      requestAccountRecheck,
      onSessionExpired,
      showLinuxDoVerification,
      notify,
      topicDetail: linuxDetail
    });
    await act(async () => {
      hook.result.current.topicSession.commands.composer.changeContent('reply draft');
    });
    await act(async () => {
      await hook.result.current.actions.submitReply();
    });
    expect(requestAccountRecheck).toHaveBeenCalledTimes(1);
    expect(requestAccountRecheck).toHaveBeenCalledWith(
      'linuxdo',
      initialForumSessionEpochs.linuxdo,
      expect.stringMatching(/^trace-/)
    );
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(onSessionExpired).not.toHaveBeenCalled();
    expect(showLinuxDoVerification).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith('您需要登录才能执行此操作。');
    expect(hook.result.current.canReplyAtRender).toBe(true);
    expect(hook.result.current.topicSession.state.replyContent).toBe('reply draft');
  });

  it('expires a write ticket once on raw HTTP 401 without replaying the write', async () => {
    const fetcher = jest.fn(async () => new Response('<html>login</html>', { status: 401 }));
    mockRunNodeSeekAction.mockImplementationOnce(async ({ fetcher: request }) => {
      await request!('https://www.nodeseek.com/api/attendance');
      return { success: true };
    });
    const onSessionExpired = jest.fn();
    seedTopicCache();
    const hook = await renderActions({ fetcher, onSessionExpired });
    await act(async () => {
      hook.result.current.topicSession.commands.composer.changeContent('reply body');
    });

    await act(async () => {
      await hook.result.current.actions.submitReply();
    });

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(1);
    expect(onSessionExpired).toHaveBeenCalledTimes(1);
    expect(onSessionExpired).toHaveBeenCalledWith('nodeseek', initialForumSessionEpochs.nodeseek);
  });

  it('does not expire a write ticket on raw HTTP 403', async () => {
    const fetcher = jest.fn(async () => new Response('<html>forbidden</html>', { status: 403 }));
    mockRunNodeSeekAction.mockImplementationOnce(async ({ fetcher: request }) => {
      const response = await request!('https://www.nodeseek.com/api/attendance');
      throw Object.assign(new Error('没有权限执行该操作'), { status: response.status });
    });
    const onSessionExpired = jest.fn();
    seedTopicCache();
    const hook = await renderActions({ fetcher, onSessionExpired });
    await act(async () => {
      hook.result.current.topicSession.commands.composer.changeContent('reply body');
    });
    await act(async () => {
      await hook.result.current.actions.submitReply();
    });

    expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(1);
    expect(onSessionExpired).not.toHaveBeenCalled();
  });

  it('keeps identity for a typed NodeSeek login hint', async () => {
    mockRunNodeSeekAction.mockRejectedValueOnce(
      Object.assign(new Error('NodeSeek 登录已失效'), {
        loginRequired: true,
        source: 'nodeseek'
      })
    );
    const onSessionExpired = jest.fn();
    const notify = jest.fn();
    seedTopicCache();
    const hook = await renderActions({ notify, onSessionExpired });
    await act(async () => {
      hook.result.current.topicSession.commands.composer.changeContent('reply body');
    });

    await act(async () => {
      await expect(hook.result.current.actions.submitReply()).resolves.toBeUndefined();
    });

    expect(onSessionExpired).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith('NodeSeek 登录已失效');
  });

  it('rolls back an unknown Yaohuo result that arrives after ticket expiry', async () => {
    let ticketCurrent = true;
    mockRunYaohuoAction.mockImplementationOnce(async () => {
      ticketCurrent = false;
      return {
        status: 'unknown',
        message: '请刷新原帖确认最新状态'
      };
    });
    const notify = jest.fn();
    const yaohuoDetail = detailFor('yaohuo', {
      bookmarked: false,
      categoryId: '177',
      polls: []
    });
    const { detailKey } = seedTopicCache(yaohuoDetail);
    const hook = await renderActions({
      isWritableSessionTicketCurrent: () => ticketCurrent,
      notify,
      topicDetail: yaohuoDetail
    });

    await act(async () => {
      await hook.result.current.actions.favoriteOnYaohuoSite();
    });

    expect(appQueryClient.getQueryData<TopicDetail>(detailKey)?.bookmarked).toBe(false);
    expect(notify).not.toHaveBeenCalled();
  });

  it.each([
    ['ordinary', new Error('网络请求失败')],
    ['permission-denied', Object.assign(new Error('没有权限执行该操作'), { status: 403 })]
  ])('leaves identity unchanged for %s NodeSeek failure', async (_kind, error) => {
    mockRunNodeSeekAction.mockRejectedValueOnce(error);
    const onSessionExpired = jest.fn();
    const notify = jest.fn();
    seedTopicCache();
    const hook = await renderActions({ notify, onSessionExpired });
    await act(async () => {
      hook.result.current.topicSession.commands.composer.changeContent('reply body');
    });

    await act(async () => {
      await expect(hook.result.current.actions.submitReply()).resolves.toBeUndefined();
    });

    expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(1);
    expect(onSessionExpired).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(error.message);
  });

  it.each([
    ['ordinary', new Error('网络请求失败')],
    ['permission-denied', Object.assign(new Error('没有权限执行该操作'), { status: 403 })],
    [
      'expiry hint',
      Object.assign(new Error('妖火登录已失效'), { loginRequired: true, reason: 'expired', source: 'yaohuo' })
    ],
    [
      'verification hint',
      Object.assign(new Error('请回到妖火原站完成登录确认'), {
        loginRequired: true,
        reason: 'verification',
        source: 'yaohuo'
      })
    ]
  ])('leaves identity unchanged for %s Yaohuo failure', async (_kind, error) => {
    mockRunYaohuoAction.mockRejectedValueOnce(error);
    const onSessionExpired = jest.fn();
    const notify = jest.fn();
    const yaohuoDetail = detailFor('yaohuo', { bookmarked: false, categoryId: '177', polls: [] });
    const { detailKey } = seedTopicCache(yaohuoDetail);
    const hook = await renderActions({ notify, onSessionExpired, topicDetail: yaohuoDetail });

    await act(async () => {
      await hook.result.current.actions.favoriteOnYaohuoSite();
    });

    expect(mockRunYaohuoAction).toHaveBeenCalledTimes(1);
    expect(onSessionExpired).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(error.message);
    expect(appQueryClient.getQueryData<TopicDetail>(detailKey)?.bookmarked).toBe(false);
  });

  it.each([
    ['ordinary', new Error('网络请求失败')],
    ['permission-denied', Object.assign(new Error('没有权限执行该操作'), { status: 403 })]
  ])('leaves identity unchanged for %s linux.do failure', async (_kind, error) => {
    mockRunLinuxDoAction.mockRejectedValueOnce(error);
    const onSessionExpired = jest.fn();
    const notify = jest.fn();
    const linuxDetail = detailFor('linuxdo', { canCreatePost: true, polls: [] });
    seedTopicCache(linuxDetail);
    const hook = await renderActions({ notify, onSessionExpired, topicDetail: linuxDetail });
    await act(async () => {
      hook.result.current.topicSession.commands.composer.changeContent('reply body');
    });

    await act(async () => {
      await hook.result.current.actions.submitReply();
    });

    expect(mockRunLinuxDoAction).toHaveBeenCalledTimes(1);
    expect(onSessionExpired).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(error.message);
  });

  it('leaves identity unchanged for a typed linux.do login hint', async () => {
    mockRunLinuxDoAction.mockRejectedValueOnce(
      Object.assign(new Error('linux.do 登录已失效'), {
        loginRequired: true,
        source: 'linuxdo'
      })
    );
    const onSessionExpired = jest.fn();
    const showLinuxDoLogin = jest.fn();
    const linuxDetail = detailFor('linuxdo', { canCreatePost: true, polls: [] });
    seedTopicCache(linuxDetail);
    const hook = await renderActions({
      showLinuxDoVerification: showLinuxDoLogin,
      onSessionExpired,
      topicDetail: linuxDetail
    });
    await act(async () => {
      hook.result.current.topicSession.commands.composer.changeContent('reply body');
    });

    await act(async () => {
      await expect(hook.result.current.actions.submitReply()).resolves.toBeUndefined();
    });

    expect(onSessionExpired).not.toHaveBeenCalled();
    expect(showLinuxDoLogin).toHaveBeenCalledWith('linux.do 登录已失效');
  });

  it('opens website verification for a blocked linux.do reply without expiring the identity', async () => {
    mockRunLinuxDoAction.mockRejectedValueOnce(
      Object.assign(new Error('linux.do 需要完成 Cloudflare 验证'), {
        reason: 'cloudflare',
        source: 'linuxdo'
      })
    );
    const onSessionExpired = jest.fn();
    const showLinuxDoLogin = jest.fn();
    const notify = jest.fn();
    const linuxDetail = detailFor('linuxdo', { canCreatePost: true, polls: [] });
    seedTopicCache(linuxDetail);
    const hook = await renderActions({
      showLinuxDoVerification: showLinuxDoLogin,
      notify,
      onSessionExpired,
      topicDetail: linuxDetail
    });
    await act(async () => {
      hook.result.current.topicSession.commands.composer.changeContent('reply body');
    });

    await act(async () => {
      await hook.result.current.actions.submitReply();
    });

    expect(mockRunLinuxDoAction).toHaveBeenCalledTimes(1);
    expect(onSessionExpired).not.toHaveBeenCalled();
    expect(showLinuxDoLogin).toHaveBeenCalledTimes(1);
    expect(showLinuxDoLogin).toHaveBeenCalledWith(
      'linux.do 需要完成 Cloudflare 验证',
      expect.objectContaining({ kind: 'website', isCurrent: expect.any(Function) })
    );
    expect(notify).not.toHaveBeenCalled();
  });

  describe.each(['nodeseek', 'yaohuo'] as const)('%s write failure ownership', (source) => {
    it.each([
      { stale: false, reason: 'http-401' },
      { stale: true, reason: 'http-401' },
      { stale: true, reason: 'expired' }
    ])('handles $reason with stale=$stale', async ({ stale, reason }) => {
      let ticketCurrent = true;
      const transport = Promise.withResolvers<never>();
      const run = source === 'nodeseek' ? mockRunNodeSeekAction : mockRunYaohuoAction;
      run.mockImplementationOnce(() => transport.promise);
      const onSessionExpired = jest.fn();
      const notify = jest.fn();
      const topic =
        source === 'nodeseek' ? detail : detailFor('yaohuo', { bookmarked: false, categoryId: '177', polls: [] });
      const { detailKey } = seedTopicCache(topic);
      const hook = await renderActions({
        topicDetail: topic,
        isWritableSessionTicketCurrent: () => ticketCurrent,
        onSessionExpired,
        notify
      });
      if (source === 'nodeseek') {
        await act(() => hook.result.current.topicSession.commands.composer.changeContent('reply body'));
      }
      let action!: Promise<void>;
      await act(async () => {
        const { actions } = hook.result.current;
        action = source === 'nodeseek' ? actions.submitReply() : actions.favoriteOnYaohuoSite();
      });
      await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
      ticketCurrent = !stale;
      await act(async () => {
        transport.reject(Object.assign(new Error('登录已失效'), { loginRequired: true, source, reason }));
        await action;
      });
      if (stale) {
        expect(onSessionExpired).not.toHaveBeenCalled();
        expect(notify).not.toHaveBeenCalled();
      } else {
        expect(onSessionExpired).toHaveBeenCalledTimes(1);
        expect(onSessionExpired).toHaveBeenCalledWith(source, initialForumSessionEpochs[source]);
        expect(notify).toHaveBeenCalledWith('登录已失效');
      }
      if (source === 'yaohuo') expect(appQueryClient.getQueryData<TopicDetail>(detailKey)?.bookmarked).toBe(false);
      else expect(hook.result.current.topicSession.state.replyContent).toBe('reply body');
    });
  });

  it.each([false, true])('rechecks the Yaohuo account at dispatch when bookmarked is %s', async (bookmarked) => {
    mockRunYaohuoAction.mockImplementationOnce(runYaohuoActionActual);
    const queued = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const send = jest.fn();
    let ticketCurrent = true;
    const fetcher = jest.fn<typeof fetch>(async (_input, init) => {
      queued.resolve();
      await resume.promise;
      prepareRequestToSend(init);
      send();
      return new Response('{}');
    });
    const topic = detailFor('yaohuo', { bookmarked, bookmarkId: bookmarked ? 987 : undefined, categoryId: '177' });
    seedTopicCache(topic);
    const hook = await renderActions({
      topicDetail: topic,
      fetcher,
      isWritableSessionTicketCurrent: () => ticketCurrent
    });
    let action!: Promise<void>;
    await act(async () => {
      action = hook.result.current.actions.favoriteOnYaohuoSite();
      await queued.promise;
    });
    ticketCurrent = false;
    await act(async () => {
      resume.resolve();
      await action;
    });
    expect(send).not.toHaveBeenCalled();
    expect(readManagedCookieHeader).not.toHaveBeenCalled();
  });

  it.each(['identity', 'key-generation'] as const)(
    'blocks NodeImage transport when %s changes during file preparation',
    async (change) => {
      let ticketCurrent = true;
      let generation = 0;
      mockCurrentNodeImageGeneration.mockImplementation(() => generation);
      const prepared = Promise.withResolvers<void>();
      const authenticatedFetcher = jest.fn(async () => new Response('{}'));
      mockUploadNodeSeekReplyImage.mockImplementationOnce(async ({ fetcher }) => {
        await prepared.promise;
        await fetcher!('https://api.nodeimage.com/api/upload', { method: 'POST' });
        return 'https://nodeimage.com/image.webp';
      });
      mockGetDocument.mockResolvedValueOnce({
        canceled: false,
        assets: [{ uri: 'file:///cache/test.png', name: 'test.png', mimeType: 'image/png', lastModified: 0 }]
      });
      seedTopicCache();
      const hook = await renderActions({
        fetcher: authenticatedFetcher,
        ensureNodeImageApiKey: async () => 'key',
        isWritableSessionTicketCurrent: () => ticketCurrent
      });
      let pending!: Promise<unknown>;
      await act(async () => {
        pending = hook.result.current.actions.uploadReplyImageMarkup();
      });
      await waitFor(() => expect(mockUploadNodeSeekReplyImage).toHaveBeenCalledTimes(1));
      if (change === 'identity') ticketCurrent = false;
      else generation++;
      await act(async () => {
        prepared.resolve();
        await expect(pending).resolves.toBeUndefined();
      });
      expect(authenticatedFetcher).not.toHaveBeenCalled();
      expect(hook.result.current.topicSession.state.replyContent).toBe('');
    }
  );

  it.each(['cancel', 'close', 'change-target', 'transport-error'] as const)(
    'settles a dispatched reply image once on %s',
    async (outcome) => {
      const events = captureDiagnosticEvents();
      const receipt = Promise.withResolvers<string>();
      const sent = Promise.withResolvers<void>();
      mockUploadNodeSeekReplyImage.mockImplementationOnce(async ({ fetcher }) => {
        await fetcher!('https://api.nodeimage.com/api/upload', { method: 'POST' });
        sent.resolve();
        return receipt.promise;
      });
      mockGetDocument.mockResolvedValueOnce({
        canceled: false,
        assets: [{ uri: 'file:///cache/test.png', name: 'test.png', mimeType: 'image/png', lastModified: 0 }]
      });
      const notify = jest.fn();
      seedTopicCache();
      const hook = await renderActions({
        notify,
        ensureNodeImageApiKey: async () => 'key',
        fetcher: async (_url, init) => {
          prepareRequestToSend(init);
          return Response.json({});
        }
      });
      let pending!: Promise<unknown>;
      await act(async () => {
        pending = hook.result.current.actions.uploadReplyImageMarkup();
        await sent.promise;
      });
      const snapshot = Promise.withResolvers<void>();
      if (outcome !== 'transport-error') {
        await act(() => {
          if (outcome === 'cancel') hook.result.current.actions.cancelReplyUpload();
          else if (outcome === 'close')
            hook.result.current.topicSession.commands.composer.dismissal.close(
              () => snapshot.promise,
              () => undefined
            );
          else hook.result.current.topicSession.commands.composer.replyToFloor(editableReply);
        });
        if (outcome !== 'close') expect(hook.result.current.actions.replyUploadUncertain).toBe(true);
      }
      await act(async () => {
        if (outcome === 'transport-error') receipt.reject(new Error('图片连接中断'));
        else receipt.resolve('https://nodeimage.com/late.png');
        await expect(pending).resolves.toBeUndefined();
      });
      await act(() => snapshot.resolve());
      expect(hook.result.current.topicSession.state.replyContent).toBe('');
      expect(notify.mock.calls).toEqual(outcome === 'transport-error' ? [['图片连接中断']] : []);
      expect(events.filter((event) => event.operation === 'image-upload' && event.phase === 'finish')).toEqual([
        expect.objectContaining({ outcome: outcome === 'transport-error' ? 'failure' : 'canceled' })
      ]);
    }
  );

  it('releases a canceled verification prompt for a shared private upload without opening the picker', async () => {
    const scope = { identityKey: 'linuxdo:123', sessionEpoch: 0 };
    const topic = detailFor('linuxdo', { canCreatePost: true, isPrivateMessage: true, privateMessageScope: scope });
    seedTopicCache(topic);
    appQueryClient.setQueryData(
      forumWriteReceiptKeys.uploadUncertain('linuxdo', { ...scope, targetKey: 'linuxdo-pm:42' }),
      true
    );
    const hook = await renderActions({ topicDetail: topic });
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    let pending!: Promise<unknown>;
    await act(() => {
      pending = hook.result.current.actions.uploadReplyImageMarkup();
    });
    await waitFor(() => expect(alert.mock.calls[0]?.[0]).toBe('核对上次上传结果'));
    await act(() => hook.result.current.actions.cancelReplyUpload());
    await waitFor(() => expect(hook.result.current.actions.actionBusy).toBe(false));
    await act(async () => {
      alert.mock.calls[0]?.[2]?.find((button) => button.text === '已核对，重新上传')?.onPress?.();
      await pending;
    });
    expect(mockGetDocument).not.toHaveBeenCalled();
    expect(hook.result.current.actions.replyUploadUncertain).toBe(true);
  });

  it('honors the conversation receipt when the same linux.do private reply is reopened as a topic', async () => {
    const scope = { identityKey: 'linuxdo:123', sessionEpoch: 0 };
    const topic = detailFor('linuxdo', { canCreatePost: true, isPrivateMessage: true, privateMessageScope: scope });
    seedTopicCache(topic);
    const body = '同一私信会话的回复';
    const inConversation = prepareForumReplySubmission(
      appQueryClient,
      'linuxdo',
      { ...scope, targetKey: 'linuxdo-pm:42' },
      body
    );
    inConversation.begin()!('uncertain');
    const fetcher = jest.fn<typeof fetch>();
    const hook = await renderActions({ topicDetail: topic, fetcher });
    const alert = jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
      buttons?.find((button) => button.style === 'cancel')?.onPress?.();
    });
    await act(() => hook.result.current.topicSession.commands.composer.changeContent(body));
    await act(() => hook.result.current.actions.submitReply());
    expect(alert).toHaveBeenCalledWith('上次回复可能已发送', expect.any(String), expect.any(Array), expect.anything());
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('does not insert a NodeImage upload completed by a cleared API key', async () => {
    const recordedEvents = captureDiagnosticEvents();
    let generation = 5;
    const upload = Promise.withResolvers<string>();
    mockCurrentNodeImageGeneration.mockImplementation(() => generation);
    mockUploadNodeSeekReplyImage.mockImplementationOnce(async () => upload.promise);
    mockGetDocument.mockResolvedValueOnce({
      canceled: false,
      assets: [{ uri: 'file:///cache/test.png', name: 'test.png', mimeType: 'image/png', lastModified: 0 }]
    });
    const notify = jest.fn();
    seedTopicCache();
    const hook = await renderActions({
      ensureNodeImageApiKey: jest.fn(async () => 'old-key'),
      notify
    });
    await act(async () => {
      hook.result.current.topicSession.commands.composer.changeContent('existing draft');
    });
    let pending!: Promise<unknown>;

    await act(async () => {
      pending = hook.result.current.actions.uploadReplyImageMarkup();
      await Promise.resolve();
    });
    await waitFor(() => expect(mockUploadNodeSeekReplyImage).toHaveBeenCalledTimes(1));
    generation += 1;
    await act(async () => {
      upload.resolve('https://nodeimage.com/late.png');
      await expect(pending).resolves.toBeUndefined();
    });

    expect(hook.result.current.topicSession.state.replyContent).toBe('existing draft');
    expect(notify).not.toHaveBeenCalledWith('图片已插入');
    expectConfirmedStaleWrite(recordedEvents, 'reply', 'image-upload');
  });

  it('returns a playable-link UBB tag after one Yaohuo video upload', async () => {
    const topic = detailFor('yaohuo', { categoryId: '177', polls: [] });
    const media = 'https://media.example.com/clip.mp4';
    const fetcher = jest.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      expect(String(url)).toBe('https://tc.qdqqd.com/uploadmt');
      expect(init?.method).toBe('POST');
      expect(init?.body).toBeInstanceOf(FormData);
      return Response.json({ data: media });
    });
    mockGetDocument.mockResolvedValueOnce({
      canceled: false,
      assets: [{ uri: 'file:///cache/clip.mp4', name: 'clip.mp4', mimeType: 'video/mp4', size: 512, lastModified: 0 }]
    });
    seedTopicCache(topic);
    const hook = await renderActions({ topicDetail: topic, fetcher });
    await act(async () => {
      await expect(hook.result.current.actions.uploadReplyVideoMarkup()).resolves.toBe('[movie]' + media + '[/movie]');
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(hook.result.current.topicSession.state.replyContent).toBe('');
  });

  it('waits for the app to resume after the Android picker returns a Yaohuo reply image', async () => {
    const selection = Promise.withResolvers<DocumentPicker.DocumentPickerResult>();
    const topic = detailFor('yaohuo', { categoryId: '177', polls: [] });
    const fetcher = jest.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      prepareRequestToSend(init);
      return init?.method === 'OPTIONS'
        ? mockYaohuoUploadCapability(String(url))
        : Response.json({ code: 200, data: { url: 'https://images.example.com/photo.png' } });
    });
    mockGetDocument.mockReturnValueOnce(selection.promise);
    seedTopicCache(topic);
    const hook = await renderActions({ topicDetail: topic, fetcher, isRouteFocused: () => true });
    let pending!: Promise<unknown>;
    try {
      await act(async () => {
        pending = hook.result.current.actions.uploadReplyImageMarkup();
      });
      await waitFor(() => expect(mockGetDocument).toHaveBeenCalledTimes(1));
      focusManager.setFocused(false);
      await hook.rerender({ active: false, sessionEpochs: initialForumSessionEpochs });
      await act(async () => {
        selection.resolve({
          canceled: false,
          assets: [
            { uri: 'file:///cache/test.png', name: 'test.png', mimeType: 'image/png', size: 128, lastModified: 0 }
          ]
        });
      });
      expect(fetcher).not.toHaveBeenCalled();
      await hook.rerender({ active: true, sessionEpochs: initialForumSessionEpochs });
      await act(async () => {
        focusManager.setFocused(true);
        await pending;
      });
      expect(fetcher.mock.calls.map(([, init]) => init?.method)).toEqual(['OPTIONS', 'POST']);
      await expect(pending).resolves.toBe('[img]https://images.example.com/photo.png[/img]');
      expect(hook.result.current.topicSession.state.replyContent).toBe('');
    } finally {
      focusManager.setFocused(undefined);
    }
  });

  it.each(['current', 'changed'] as const)(
    'guards the Yaohuo image transport after proxy readiness for a %s owner',
    async (owner) => {
      const prepared = Promise.withResolvers<void>();
      let current = true;
      const transport = jest.fn(
        async () => new Response(JSON.stringify({ code: 200, data: { url: 'https://images.example.com/photo.png' } }))
      );
      const fetcher = jest.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === 'OPTIONS') {
          prepareRequestToSend(init);
          return mockYaohuoUploadCapability(String(url));
        }
        await prepared.promise;
        prepareRequestToSend(init);
        expect(String(url)).toBe('https://aapi.helioho.st/upload.php');
        expect(init?.body).toBeInstanceOf(FormData);
        return transport();
      });
      mockGetDocument.mockResolvedValueOnce({
        canceled: false,
        assets: [{ uri: 'file:///cache/test.png', name: 'test.png', mimeType: 'image/png', size: 128, lastModified: 0 }]
      });
      const topic = detailFor('yaohuo', { categoryId: '177', polls: [] });
      seedTopicCache(topic);
      const hook = await renderActions({ topicDetail: topic, fetcher, isWritableSessionTicketCurrent: () => current });
      let pending!: Promise<unknown>;
      await act(async () => {
        pending = hook.result.current.actions.uploadReplyImageMarkup();
      });
      await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(hook.result.current.actions.replyImageUploading).toBe(true));
      current = owner === 'current';
      await act(async () => {
        prepared.resolve();
        await pending;
      });
      expect(transport).toHaveBeenCalledTimes(owner === 'current' ? 1 : 0);
      await waitFor(() => expect(hook.result.current.actions.replyImageUploading).toBe(false));
      await expect(pending).resolves.toBe(
        owner === 'current' ? '[img]https://images.example.com/photo.png[/img]' : undefined
      );
      expect(hook.result.current.topicSession.state.replyContent).toBe('');
    }
  );

  it('keeps the Yaohuo session and draft when the independent image host returns 401', async () => {
    const onSessionExpired = jest.fn();
    const notify = jest.fn();
    const fetcher = jest.fn(async (url: RequestInfo | URL, init?: RequestInit) =>
      init?.method === 'OPTIONS'
        ? mockYaohuoUploadCapability(String(url))
        : new Response(JSON.stringify({ msg: '图床拒绝请求' }), { status: 401 })
    );
    const topic = detailFor('yaohuo', { categoryId: '177', polls: [] });
    seedTopicCache(topic);
    mockGetDocument.mockResolvedValueOnce({
      canceled: false,
      assets: [{ uri: 'file:///cache/test.png', name: 'test.png', mimeType: 'image/png', size: 128, lastModified: 0 }]
    });
    const hook = await renderActions({ topicDetail: topic, fetcher, notify, onSessionExpired });
    await act(async () => hook.result.current.topicSession.commands.composer.changeContent('保留原稿'));
    await act(async () => {
      await hook.result.current.actions.uploadReplyImageMarkup();
    });
    expect(fetcher.mock.calls.map(([, init]) => init?.method)).toEqual(['OPTIONS', 'POST']);
    expect(onSessionExpired).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith('图床上传失败：图床拒绝请求');
    expect(hook.result.current.topicSession.state.replyContent).toBe('保留原稿');
  });

  it.each([
    ['ordinary', new Error('图片上传网络失败')],
    ['permission-denied', Object.assign(new Error('当前账号不能上传图片'), { status: 403 })]
  ])('leaves identity unchanged for %s linux.do upload failure', async (_kind, error) => {
    mockRunLinuxDoAction.mockRejectedValueOnce(error);
    mockGetDocument.mockResolvedValueOnce({
      canceled: false,
      assets: [{ uri: 'file:///cache/test.png', name: 'test.png', mimeType: 'image/png', lastModified: 0 }]
    });
    const onSessionExpired = jest.fn();
    const notify = jest.fn();
    const linuxDetail = detailFor('linuxdo', { canCreatePost: true, polls: [] });
    seedTopicCache(linuxDetail);
    const hook = await renderActions({
      notify,
      onSessionExpired,
      topicDetail: linuxDetail
    });
    await act(async () => {
      hook.result.current.topicSession.commands.composer.changeContent('existing draft');
    });

    await act(async () => {
      await hook.result.current.actions.uploadReplyImageMarkup();
    });

    expect(mockGetDocument).toHaveBeenCalledTimes(1);
    expect(mockRunLinuxDoAction).toHaveBeenCalledTimes(1);
    expect(onSessionExpired).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(error.message);
    expect(hook.result.current.topicSession.state.replyContent).toBe('existing draft');
  });

  it.each(['rejected', 'missing-receipt', 'server-error', 'challenge'] as const)(
    'classifies a dispatched linux.do upload %s',
    async (kind) => {
      mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
      mockGetDocument.mockResolvedValueOnce({
        canceled: false,
        assets: [{ uri: 'file:///cache/test.png', name: 'test.png', mimeType: 'image/png', lastModified: 0 }]
      });
      const fetcher = jest.fn<typeof fetch>(async (url, init) => {
        prepareRequestToSend(init);
        if (new URL(String(url)).pathname === '/session/csrf') return Response.json({ csrf: 'csrf' });
        expect(new URL(String(url)).pathname).toBe('/uploads.json');
        if (kind === 'challenge')
          return new Response('<html>Just a moment...</html>', {
            status: 403,
            headers: { 'cf-mitigated': 'challenge' }
          });
        if (kind === 'missing-receipt') return new Response(null, { status: 422 });
        return Response.json({ errors: ['该文件类型不允许上传'] }, { status: kind === 'rejected' ? 422 : 503 });
      });
      let focused = true;
      const notify = jest.fn<(message: string) => void>(() => {
        if (kind === 'rejected') focused = false;
      });
      const showLinuxDoVerification = jest.fn();
      const topic = detailFor('linuxdo', { canCreatePost: true });
      seedTopicCache(topic);
      const hook = await renderActions({
        topicDetail: topic,
        fetcher,
        notify,
        showLinuxDoVerification,
        isRouteFocused: () => focused
      });
      await act(() => hook.result.current.actions.uploadReplyImageMarkup());
      expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
      if (kind === 'rejected') expect(notify).toHaveBeenCalledWith('该文件类型不允许上传');
      if (kind === 'challenge') expect(showLinuxDoVerification).toHaveBeenCalledTimes(1);
      expect(hook.result.current.actions.replyUploadUncertain).toBe(kind !== 'rejected');
    }
  );

  it.each(['same identity and key', 'rotated key', 'changed identity'] as const)(
    'keeps a dispatched reply image pending on route blur for %s',
    async (owner) => {
      let focused = true;
      let ticketCurrent = true;
      let generation = 0;
      mockCurrentNodeImageGeneration.mockImplementation(() => generation);
      const receipt = Promise.withResolvers<string>();
      const sent = Promise.withResolvers<void>();
      mockUploadNodeSeekReplyImage.mockImplementationOnce(async ({ fetcher }) => {
        await fetcher!('https://api.nodeimage.com/api/upload', { method: 'POST' });
        sent.resolve();
        return receipt.promise;
      });
      mockGetDocument.mockResolvedValueOnce({
        canceled: false,
        assets: [{ uri: 'file:///cache/test.png', name: 'test.png', mimeType: 'image/png', lastModified: 0 }]
      });
      const notify = jest.fn();
      seedTopicCache();
      const hook = await renderActions({
        notify,
        ensureNodeImageApiKey: async () => 'key',
        isRouteFocused: () => focused,
        isWritableSessionTicketCurrent: () => ticketCurrent,
        fetcher: async (_url, init) => {
          prepareRequestToSend(init);
          return Response.json({});
        }
      });

      let pending!: Promise<unknown>;
      await act(async () => {
        pending = hook.result.current.actions.uploadReplyImageMarkup();
        await sent.promise;
      });
      focused = false;
      if (owner === 'rotated key') generation++;
      if (owner === 'changed identity') ticketCurrent = false;
      await act(async () => {
        receipt.resolve('https://nodeimage.com/late.png');
        await expect(pending).resolves.toBeUndefined();
      });

      expect(hook.result.current.actions.replyUploadUncertain).toBe(owner === 'same identity and key');
      expect(hook.result.current.topicSession.state.replyContent).toBe('');
      expect(notify).not.toHaveBeenCalledWith('图片已插入');
    }
  );

  it('does not lock a new reply upload after a confirmed receipt and immediate route exit', async () => {
    mockGetDocument.mockResolvedValueOnce({
      canceled: false,
      assets: [{ uri: 'file:///cache/test.png', name: 'test.png', mimeType: 'image/png', lastModified: 0 }]
    });
    mockUploadNodeSeekReplyImage.mockImplementationOnce(async ({ fetcher }) => {
      await fetcher!('https://api.nodeimage.com/api/upload', { method: 'POST' });
      return 'https://nodeimage.com/confirmed.png';
    });
    let focused = true;
    const notify = jest.fn<(message: string) => void>(() => {
      focused = false;
    });
    seedTopicCache();
    const hook = await renderActions({
      fetcher: async (_url, init) => {
        prepareRequestToSend(init);
        return Response.json({});
      },
      isRouteFocused: () => focused,
      ensureNodeImageApiKey: async () => 'key',
      notify
    });
    await act(() => hook.result.current.actions.uploadReplyImageMarkup());
    expect(notify).toHaveBeenCalledWith('图片已插入');
    expect(hook.result.current.actions.replyUploadUncertain).toBe(false);
  });

  it('stops before file selection when the saved NodeImage key is unavailable', async () => {
    const ensureNodeImageApiKey = jest.fn(async () => null);
    const notify = jest.fn();
    seedTopicCache();
    const hook = await renderActions({ ensureNodeImageApiKey, notify });
    await act(async () => {
      hook.result.current.topicSession.commands.composer.changeContent('existing draft');
      await hook.result.current.actions.uploadReplyImageMarkup();
    });

    expect(ensureNodeImageApiKey).toHaveBeenCalledTimes(1);
    expect(mockGetDocument).not.toHaveBeenCalled();
    expect(mockUploadNodeSeekReplyImage).not.toHaveBeenCalled();
    expect(hook.result.current.topicSession.state.replyContent).toBe('existing draft');
    expect(notify).toHaveBeenCalledWith('NodeImage API Key 不可用，请到账号中心重新获取授权或手动粘贴');
  });

  it.each([
    { intent: 'new', status: 401 },
    { intent: 'new', status: 403 },
    { intent: 'edit', status: 401 }
  ])('keeps the NodeSeek session after $intent image upload returns HTTP $status', async ({ intent, status }) => {
    mockCurrentNodeImageGeneration.mockReturnValue(5);
    mockUploadNodeSeekReplyImage.mockImplementationOnce(
      jest.requireActual<typeof import('@/sources/nodeimage/upload')>('@/sources/nodeimage/upload')
        .uploadNodeSeekReplyImage
    );
    mockGetDocument.mockResolvedValueOnce({
      canceled: false,
      assets: [{ uri: 'file:///cache/test.png', name: 'test.png', mimeType: 'image/png', lastModified: 0 }]
    });
    const fetcher = jest.fn<typeof fetch>(async () => new Response('{"error":"Invalid API Key"}', { status }));
    const ensureNodeImageApiKey = jest.fn(async () => 'old-key');
    const notify = jest.fn();
    const onSessionExpired = jest.fn();
    const requestAccountRecheck = jest.fn();
    const topicReplies = [editableReply];
    const topicDetail = detailFor('nodeseek', { replies: topicReplies });
    seedTopicCache(topicDetail, topicReplies);
    const hook = await renderActions({
      ensureNodeImageApiKey,
      fetcher,
      notify,
      onSessionExpired,
      requestAccountRecheck,
      topicDetail,
      topicReplies
    });
    if (intent === 'edit') await act(async () => hook.result.current.actions.editReply(editableReply));
    expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe(intent);
    await act(async () => {
      hook.result.current.topicSession.commands.composer.changeContent('existing draft');
    });

    await act(async () => {
      await expect(hook.result.current.actions.uploadReplyImageMarkup()).resolves.toBeUndefined();
    });

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith(
      'https://api.nodeimage.com/api/upload',
      expect.objectContaining({ method: 'POST' })
    );
    expect(mockGetDocument).toHaveBeenCalledTimes(1);
    expect(ensureNodeImageApiKey).toHaveBeenCalledTimes(1);
    expect(onSessionExpired).not.toHaveBeenCalled();
    expect(requestAccountRecheck).not.toHaveBeenCalled();
    expect(hook.result.current.topicSession.state.replyContent).toBe('existing draft');
    expect(notify).toHaveBeenCalledWith('Invalid API Key');
    expect(hook.result.current.actions.replyUploadUncertain).toBe(false);
    expect(notify).not.toHaveBeenCalledWith('图片已插入');
  });

  it('releases image-upload busy state after returning Markdown to the editor', async () => {
    const upload = Promise.withResolvers<Record<string, unknown>>();
    mockRunLinuxDoAction.mockImplementationOnce(async () => upload.promise);
    mockGetDocument.mockResolvedValueOnce({
      canceled: false,
      assets: [{ uri: 'file:///cache/test.png', name: 'test.png', mimeType: 'image/png', lastModified: 0 }]
    });
    const linuxDoDetail = detailFor('linuxdo', { canCreatePost: true, polls: [] });
    seedTopicCache(linuxDoDetail);
    const receiptKey = forumWriteReceiptKeys.uploadUncertain('linuxdo', {
      identityKey: 'linuxdo:123',
      sessionEpoch: 0,
      targetKey: `topic-reply:linuxdo:${linuxDoDetail.id}`
    });
    appQueryClient.setQueryData(receiptKey, true);
    const alert = jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
      buttons?.find((button) => button.text === '已核对，重新上传')?.onPress?.();
    });
    const hook = await renderActions({ topicDetail: linuxDoDetail });
    let pending!: Promise<unknown>;

    await act(async () => {
      pending = hook.result.current.actions.uploadReplyImageMarkup();
      await Promise.resolve();
    });
    await waitFor(() => expect(mockRunLinuxDoAction).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(hook.result.current.actions.actionBusy).toBe(true));
    await act(async () => {
      upload.resolve({ short_url: 'upload://test.jpeg' });
      await pending;
    });

    await expect(pending).resolves.toContain('upload://test.jpeg');
    expect(hook.result.current.topicSession.state.replyContent).toBe('');
    expect(hook.result.current.actions.actionBusy).toBe(false);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(appQueryClient.getQueryState(receiptKey)).toBeUndefined();
    expect(hook.result.current.actions.replyUploadUncertain).toBe(false);
  });

  it('does not let a queued delete open a new confirmation after returning to the topic', async () => {
    const reply = { ...editableReply, canDelete: true };
    const topic = detailFor('linuxdo', { replies: [reply] });
    seedTopicCache(topic, [reply]);
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    const hook = await renderActions({ topicDetail: topic, topicReplies: [reply] });
    const queued = hook.result.current.actions.deleteReply;
    await hook.rerender({ active: false, sessionEpochs: initialForumSessionEpochs });
    await hook.rerender({ active: true, sessionEpochs: initialForumSessionEpochs });
    await act(() => queued(reply));
    expect(alert).not.toHaveBeenCalled();
    await act(() => hook.result.current.actions.deleteReply(reply));
    expect(alert).toHaveBeenCalledTimes(1);
    await act(() => alert.mock.calls[0]?.[3]?.onDismiss?.());
    expect(mockRunLinuxDoAction).not.toHaveBeenCalled();
  });

  it('settles each delete dialog once and reserves the pending delete across distinct dialogs', async () => {
    const reply = { ...editableReply, canDelete: true };
    const topic = detailFor('linuxdo', { replies: [reply] });
    seedTopicCache(topic, [reply]);
    const events = captureDiagnosticEvents();
    const outcomes = () =>
      events
        .filter((event) => event.area === 'reply' && event.operation === 'delete' && event.phase === 'finish')
        .map((event) => event.outcome);
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    const receipt = Promise.withResolvers<Record<string, unknown>>();
    mockRunLinuxDoAction.mockImplementationOnce(async () => receipt.promise);
    const hook = await renderActions({ topicDetail: topic, topicReplies: [reply] });
    const open = () => {
      hook.result.current.actions.deleteReply(reply);
      const dialog = alert.mock.calls.at(-1)!;
      return {
        confirm: dialog[2]!.find((button) => button.text === '删除')!.onPress!,
        dismiss: dialog[3]!.onDismiss!
      };
    };
    try {
      await act(async () => {
        const canceled = open();
        canceled.dismiss();
        canceled.confirm();
        const first = open();
        const second = open();
        first.confirm();
        first.dismiss();
        first.confirm();
        second.confirm();
      });
      expect(outcomes()).toEqual(['canceled', 'blocked']);
      expect(mockRunLinuxDoAction).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => receipt.resolve({ success: true }));
    }
    expect(outcomes()).toEqual(['canceled', 'blocked', 'success']);
    expect(mockRunLinuxDoAction).toHaveBeenCalledTimes(1);
  });

  it.each([
    { action: 'vote', change: 'account' },
    { action: 'delete reply', change: 'account' },
    { action: 'delete boost', change: 'account' },
    { action: 'delete reply', change: 'stack has moved' },
    { action: 'lock', change: 'reauthenticated' },
    { action: 'vote', change: 'left and returned' },
    { action: 'vote', change: 'unmounted' },
    { action: 'delete reply', change: 'dismissed' },
    { action: 'vote', change: 'other source account' }
  ] as const)('revalidates the $action confirmation after $change', async ({ action, change }) => {
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    const source = action === 'vote' || action === 'lock' ? 'nodeseek' : 'linuxdo';
    const boostId = 44;
    const reply: Reply = {
      ...editableReply,
      canDelete: true,
      siteExtension: {
        boostCount: 1,
        boosts: [
          {
            id: boostId,
            user: { source: 'linuxdo', username: 'fixture', url: 'https://linux.do/u/fixture' },
            content: [{ text: 'fixture boost' }],
            canDelete: true
          }
        ]
      }
    };
    const topic = detailFor(source, {
      polls: action === 'vote' ? [poll] : action === 'lock' ? [ownedNodeSeekPoll] : [],
      replies: [reply]
    });
    const initialViews =
      action === 'lock' ? nodeSeekLoggedInViewModels() : projectTestAccountSessions(loggedInStates(source));
    let sessionEpochs = initialForumSessionEpochs;
    let identityKey = `${source}:${initialViews[source].currentUser!.id}`;
    let stackFocused = true;
    const ensureWritableSession = jest.fn(async (requested: ActionSource) => ({
      source: requested,
      identityKey,
      sessionEpoch: sessionEpochs[requested]
    }));
    seedTopicCache(topic, [reply]);
    const hook = await renderActions({
      ensureWritableSession,
      isRouteFocused: () => stackFocused,
      isWritableSessionTicketCurrent: (ticket) =>
        ticket.sessionEpoch === sessionEpochs[ticket.source] && ticket.identityKey === identityKey,
      topicDetail: topic,
      topicReplies: [reply],
      siteSessionViewModels: initialViews
    });
    let unmounted = false;
    try {
      await act(async () => {
        const actions = hook.result.current.actions;
        if (action === 'vote') await actions.votePoll(poll, ['1']);
        else if (action === 'lock') await actions.lockNodeSeekPoll(ownedNodeSeekPoll);
        else if (action === 'delete reply') actions.deleteReply(reply);
        else actions.deleteBoost(reply.commentId!, boostId);
      });
      const confirm = alert.mock.calls[0]?.[2]?.find((button) => button.style === 'destructive')?.onPress;
      expect(confirm).toBeDefined();
      expect(ensureWritableSession).not.toHaveBeenCalled();

      if (change === 'unmounted') {
        await hook.unmount();
        unmounted = true;
      } else if (change === 'left and returned') {
        await hook.rerender({ active: false, sessionEpochs });
        await hook.rerender({ active: true, sessionEpochs });
      } else if (change === 'stack has moved') {
        stackFocused = false;
      } else if (change === 'dismissed') {
        await act(() => alert.mock.calls[0]?.[3]?.onDismiss?.());
      } else {
        const changedSource = change === 'other source account' ? 'linuxdo' : source;
        sessionEpochs = { ...sessionEpochs, [changedSource]: 1 };
        const siteSessionViewModels =
          change === 'account'
            ? {
                ...initialViews,
                [source]: { ...initialViews[source], currentUser: { ...initialViews[source].currentUser!, id: '456' } }
              }
            : initialViews;
        if (change === 'account') identityKey = `${source}:456`;
        seedTopicCache(topic, [reply], sessionEpochs);
        await hook.rerender({ sessionEpochs, siteSessionViewModels, topicDetail: { ...topic } });
      }
      await act(async () => confirm?.());

      const allowed = change === 'other source account';
      expect({
        ticketRequests: ensureWritableSession.mock.calls.length,
        nodeSeekWrites: mockRunNodeSeekAction.mock.calls.length,
        linuxDoWrites: mockRunLinuxDoAction.mock.calls.length
      }).toEqual({ ticketRequests: allowed ? 1 : 0, nodeSeekWrites: allowed ? 1 : 0, linuxDoWrites: 0 });
    } finally {
      if (!unmounted) await hook.unmount();
      alert.mockRestore();
    }
  });

  it('sends no NodeSeek request when vote confirmation is canceled', async () => {
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    const ensureWritableSession = jest.fn(async () => {
      throw new Error('Canceled confirmation must not request a writable session');
    });
    const { detailKey } = seedTopicCache();
    const hook = await renderActions({ ensureWritableSession });
    expect(hook.result.current.actions.decisionFor({ action: 'vote', poll }).allowed).toBe(true);

    await act(async () => {
      await hook.result.current.actions.votePoll(poll, ['1']);
    });
    const buttons = alert.mock.calls[0]?.[2] || [];
    const submit = buttons.find((button) => button.style === 'destructive')?.onPress;
    expect(submit).toBeDefined();
    await act(async () => {
      buttons.find((button) => button.text === '取消')?.onPress?.();
      submit?.();
    });

    expect(ensureWritableSession).not.toHaveBeenCalled();
    expect(mockRunNodeSeekAction).not.toHaveBeenCalled();
    expect(mockFetchNodeSeekVoteInfo).not.toHaveBeenCalled();
    expect(appQueryClient.getQueryData<TopicDetail>(detailKey)?.polls?.[0]?.voted).not.toBe(true);
  });

  it('grants NodeSeek poll management only to the matching owner before lock', async () => {
    const hook = await renderActions({
      siteSessionViewModels: nodeSeekLoggedInViewModels(),
      topicDetail: detailFor('nodeseek', { polls: [ownedNodeSeekPoll] })
    });

    expect(hook.result.current.actions.decisionFor({ action: 'manage-poll', poll: ownedNodeSeekPoll })).toEqual({
      allowed: true,
      reason: 'allowed'
    });
    expect(
      hook.result.current.actions.decisionFor({ action: 'manage-poll', poll: { ...ownedNodeSeekPoll, ownerId: '8' } })
    ).toEqual({ allowed: false, reason: 'object-forbidden' });
    expect(
      hook.result.current.actions.decisionFor({ action: 'manage-poll', poll: { ...ownedNodeSeekPoll, closed: true } })
    ).toEqual({ allowed: false, reason: 'already-complete' });
  });

  it('sends no request when the poll owner cancels locking', async () => {
    const topic = detailFor('nodeseek', { polls: [ownedNodeSeekPoll] });
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    const ensureWritableSession = jest.fn(async () => {
      throw new Error('Canceled confirmation must not request a writable session');
    });
    const { detailKey } = seedTopicCache(topic);
    const hook = await renderActions({
      ensureWritableSession,
      siteSessionViewModels: nodeSeekLoggedInViewModels(),
      topicDetail: topic
    });

    await act(async () => {
      await hook.result.current.actions.lockNodeSeekPoll(ownedNodeSeekPoll);
    });
    const buttons = alert.mock.calls[0]?.[2] || [];
    const submit = buttons.find((button) => button.style === 'destructive')?.onPress;
    expect(submit).toBeDefined();
    await act(async () => {
      buttons.find((button) => button.style === 'cancel')?.onPress?.();
      submit?.();
    });

    expect(ensureWritableSession).not.toHaveBeenCalled();
    expect(mockRunNodeSeekAction).not.toHaveBeenCalled();
    expect(mockFetchNodeSeekVoteInfo).not.toHaveBeenCalled();
    expect(appQueryClient.getQueryData<TopicDetail>(detailKey)?.polls?.[0]?.closed).not.toBe(true);
  });

  it('refuses an already locked poll before opening confirmation', async () => {
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    const hook = await renderActions({
      siteSessionViewModels: nodeSeekLoggedInViewModels(),
      topicDetail: detailFor('nodeseek', { polls: [{ ...ownedNodeSeekPoll, closed: true }] })
    });

    await act(async () => {
      await hook.result.current.actions.lockNodeSeekPoll({ ...ownedNodeSeekPoll, closed: true });
    });

    expect(alert).not.toHaveBeenCalled();
    expect(mockRunNodeSeekAction).not.toHaveBeenCalled();
  });

  it.each([
    { action: 'vote', closed: true },
    { action: 'lock', closed: true },
    { action: 'vote', closed: false },
    { action: 'lock', closed: false }
  ] as const)('checks refreshed NodeSeek poll before $action (closed: $closed)', async ({ action, closed }) => {
    const target = action === 'lock' ? ownedNodeSeekPoll : poll;
    const opening = detailFor('nodeseek', { polls: [target] });
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    const hook = await renderActions({
      siteSessionViewModels: nodeSeekLoggedInViewModels(),
      topicDetail: opening
    });
    mockFetchNodeSeekVoteInfo.mockResolvedValueOnce({ ...target, closed: true });
    await act(async () => {
      if (action === 'lock') await hook.result.current.actions.lockNodeSeekPoll(target);
      else await hook.result.current.actions.votePoll(target, ['1']);
    });
    const confirm = alert.mock.calls.at(-1)?.[2]?.find((button) => button.style === 'destructive')?.onPress;
    expect(confirm).toBeDefined();
    expect(mockRunNodeSeekAction).not.toHaveBeenCalled();

    await hook.rerender({
      sessionEpochs: initialForumSessionEpochs,
      topicDetail: { ...opening, polls: [{ ...target, closed }] }
    });
    await act(async () => confirm?.());

    expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(closed ? 0 : 1);
    expect(mockFetchNodeSeekVoteInfo).toHaveBeenCalledTimes(closed ? 0 : 1);
  });

  it('locks once, refreshes once, and projects the authoritative poll to topic and replies', async () => {
    const topic = detailFor('nodeseek', { polls: [ownedNodeSeekPoll] });
    const pollReply: Reply = { ...editableReply, polls: [ownedNodeSeekPoll] };
    mockRunNodeSeekAction.mockResolvedValueOnce({ success: true });
    mockFetchNodeSeekVoteInfo.mockResolvedValueOnce({ ...ownedNodeSeekPoll, closed: true });
    jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
      const lock = buttons?.find((button) => button.text === '锁定');
      lock?.onPress?.();
      lock?.onPress?.();
    });
    const { detailKey, repliesKey } = seedTopicCache(topic, [pollReply]);
    const hook = await renderActions({
      siteSessionViewModels: nodeSeekLoggedInViewModels(),
      topicDetail: topic,
      topicReplies: [pollReply]
    });

    await act(async () => {
      await hook.result.current.actions.lockNodeSeekPoll(ownedNodeSeekPoll);
    });
    await waitFor(() => expect(mockFetchNodeSeekVoteInfo).toHaveBeenCalledTimes(1));

    expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(1);
    expect(mockRunNodeSeekAction.mock.calls[0]?.[0].request).toMatchObject({
      path: '/api/vote/lock/81',
      body: JSON.stringify({ locked: true })
    });
    expect(mockRunNodeSeekAction.mock.invocationCallOrder[0]).toBeLessThan(
      mockFetchNodeSeekVoteInfo.mock.invocationCallOrder[0] || 0
    );
    expect(appQueryClient.getQueryData<TopicDetail>(detailKey)?.polls?.[0]?.closed).toBe(true);
    expect(
      appQueryClient.getQueryData<{ pages: { items: Reply[] }[] }>(repliesKey)?.pages[0]?.items[0]?.polls?.[0]?.closed
    ).toBe(true);
  });

  it('keeps a confirmed lock locally when only the result refresh fails', async () => {
    const topic = detailFor('nodeseek', { polls: [ownedNodeSeekPoll] });
    const notify = jest.fn();
    mockRunNodeSeekAction.mockResolvedValueOnce({ success: true });
    mockFetchNodeSeekVoteInfo.mockRejectedValueOnce(new Error('refresh failed'));
    jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
      buttons?.find((button) => button.text === '锁定')?.onPress?.();
    });
    const { detailKey } = seedTopicCache(topic);
    const hook = await renderActions({
      notify,
      siteSessionViewModels: nodeSeekLoggedInViewModels(),
      topicDetail: topic
    });

    await act(async () => {
      await hook.result.current.actions.lockNodeSeekPoll(ownedNodeSeekPoll);
    });
    await waitFor(() => expect(notify).toHaveBeenCalledWith('锁定成功但结果刷新失败，请手动刷新。'));

    expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(1);
    expect(mockFetchNodeSeekVoteInfo).toHaveBeenCalledTimes(1);
    expect(appQueryClient.getQueryData<TopicDetail>(detailKey)?.polls?.[0]?.closed).toBe(true);
  });

  function toggleNodeSeekSource() {
    const enabled = { enabledSources: ['nodeseek', 'linuxdo'] as const, enabledSourcesKey: 'nodeseek|linuxdo' };
    const disabled = { enabledSources: ['linuxdo'] as const, enabledSourcesKey: 'linuxdo' };
    cleanupContentSourceQueries(appQueryClient, enabled, disabled);
    cleanupContentSourceQueries(appQueryClient, disabled, enabled);
  }

  it.each(['lost response', 'HTTP 409'] as const)(
    'reconciles an ambiguous lock after %s and re-enabling NodeSeek',
    async (failure) => {
      const topic = detailFor('nodeseek', { polls: [ownedNodeSeekPoll] });
      mockRunNodeSeekAction.mockImplementation(runNodeSeekActionActual);
      const fetcher = jest.fn<typeof fetch>(async (url, init) => {
        expect(String(url)).toMatch(/\/api\/vote\/lock\/81$/);
        expect(prepareRequestToSend(init)?.method).toBe('POST');
        if (failure === 'lost response') throw new Error('response lost');
        return new Response('', { status: 409 });
      });
      mockFetchNodeSeekVoteInfo
        .mockResolvedValueOnce({ ...ownedNodeSeekPoll, closed: false })
        .mockResolvedValueOnce({ ...ownedNodeSeekPoll, closed: true });
      jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
        buttons?.find((button) => button.text === '锁定')?.onPress?.();
      });
      const { detailKey } = seedTopicCache(topic);
      const hook = await renderActions({
        fetcher,
        siteSessionViewModels: nodeSeekLoggedInViewModels(),
        topicDetail: topic
      });

      await act(async () => {
        await hook.result.current.actions.lockNodeSeekPoll(ownedNodeSeekPoll);
      });
      expect(mockFetchNodeSeekVoteInfo).toHaveBeenCalledTimes(1);
      expect(appQueryClient.getQueryData<TopicDetail>(detailKey)?.polls?.[0]?.closed).not.toBe(true);
      await hook.unmount();
      toggleNodeSeekSource();
      seedTopicCache(topic);
      const reopened = await renderActions({
        fetcher,
        siteSessionViewModels: nodeSeekLoggedInViewModels(),
        topicDetail: topic
      });
      await act(async () => {
        await reopened.result.current.actions.lockNodeSeekPoll(ownedNodeSeekPoll);
      });
      await waitFor(() => expect(appQueryClient.getQueryData<TopicDetail>(detailKey)?.polls?.[0]?.closed).toBe(true));

      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(mockFetchNodeSeekVoteInfo).toHaveBeenCalledTimes(2);
    }
  );

  it('reconciles an unconfirmed NodeSeek vote after re-enabling the source instead of resending different options', async () => {
    const topic = detailFor('nodeseek', { polls: [poll] });
    mockRunNodeSeekAction.mockImplementation(runNodeSeekActionActual);
    const fetcher = jest.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toMatch(/\/api\/vote\/voteforitem$/);
      expect(prepareRequestToSend(init)?.method).toBe('POST');
      return new Response('', { status: 408 });
    });
    mockFetchNodeSeekVoteInfo.mockResolvedValueOnce({ ...poll, voted: false }).mockResolvedValueOnce({
      ...poll,
      voted: true,
      options: [{ ...poll.options[0]!, selected: true }, poll.options[1]!]
    });
    jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
      buttons?.find((button) => button.text === '提交')?.onPress?.();
    });
    const { detailKey } = seedTopicCache(topic);
    const hook = await renderActions({ fetcher, topicDetail: topic });
    await act(async () => hook.result.current.actions.votePoll(poll, ['1']));
    expect(mockFetchNodeSeekVoteInfo).toHaveBeenCalledTimes(1);
    await hook.unmount();
    toggleNodeSeekSource();
    seedTopicCache(topic);
    const reopened = await renderActions({ fetcher, topicDetail: topic });
    await act(async () => reopened.result.current.actions.votePoll(poll, ['2']));
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(mockFetchNodeSeekVoteInfo).toHaveBeenCalledTimes(2);
    expect(appQueryClient.getQueryData<TopicDetail>(detailKey)?.polls?.[0]?.options[0]?.selected).toBe(true);
  });

  it('does not restore a NodeSeek poll receipt when the original POST resolves after a session reset', async () => {
    const topic = detailFor('nodeseek', { polls: [poll] });
    let epoch = initialForumSessionEpochs.nodeseek;
    const response = Promise.withResolvers<Response>();
    const fetcher = jest.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toMatch(/\/api\/vote\/voteforitem$/);
      expect(prepareRequestToSend(init)?.method).toBe('POST');
      return response.promise;
    });
    mockRunNodeSeekAction.mockImplementation(runNodeSeekActionActual);
    jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
      buttons?.find((button) => button.text === '提交')?.onPress?.();
    });
    seedTopicCache(topic);
    const hook = await renderActions({
      fetcher,
      isWritableSessionTicketCurrent: (ticket) => ticket.sessionEpoch === epoch,
      topicDetail: topic
    });
    const receipts = { queryKey: forumWriteReceiptKeys.source('nodeseek') };
    let pending!: Promise<void>;
    await act(async () => {
      pending = hook.result.current.actions.votePoll(poll, ['1']);
    });
    try {
      await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
      expect(appQueryClient.getQueriesData(receipts)).toHaveLength(1);
      await act(async () => {
        resetForumSourceQueries('nodeseek', appQueryClient);
        epoch += 1;
        await hook.rerender({ sessionEpochs: { ...initialForumSessionEpochs, nodeseek: epoch } });
      });
    } finally {
      await act(async () => {
        response.resolve(Response.json({ success: true }));
        await pending;
      });
    }
    expect(appQueryClient.getQueriesData(receipts)).toEqual([]);
    expect(mockFetchNodeSeekVoteInfo).not.toHaveBeenCalled();
  });

  it('keeps NodeSeek voting at exactly one POST followed by one result GET', async () => {
    mockRunNodeSeekAction.mockResolvedValueOnce({ success: true });
    mockFetchNodeSeekVoteInfo.mockResolvedValueOnce({
      ...poll,
      voted: true,
      options: poll.options.map((option) => ({ ...option, selected: option.id === '1' }))
    });
    const alert = jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
      const submit = buttons?.find((button) => button.text === '提交');
      submit?.onPress?.();
      submit?.onPress?.();
    });
    seedTopicCache();
    const hook = await renderActions();

    await act(async () => {
      await hook.result.current.actions.votePoll(poll, ['1']);
    });
    await waitFor(() => expect(mockFetchNodeSeekVoteInfo).toHaveBeenCalledTimes(1));

    expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(1);
    expect(mockRunNodeSeekAction.mock.calls[0]?.[0].request.method).toBe('POST');
    expect(mockFetchNodeSeekVoteInfo).toHaveBeenCalledTimes(1);
    expect(mockRunNodeSeekAction.mock.invocationCallOrder[0]).toBeLessThan(
      mockFetchNodeSeekVoteInfo.mock.invocationCallOrder[0] || 0
    );
    alert.mockRestore();
  });

  it('keeps a submitted NodeSeek selection without inventing unknown counts when result GET fails', async () => {
    const unknownPoll: TopicPoll = {
      id: '2443',
      title: 'NodeSeek poll',
      options: [
        { id: '71', label: 'A', count: 2 },
        { id: '72', label: 'B' }
      ]
    };
    const topic = detailFor('nodeseek', { polls: [unknownPoll] });
    const recordedEvents = captureDiagnosticEvents();
    mockRunNodeSeekAction.mockResolvedValueOnce({ success: true });
    mockFetchNodeSeekVoteInfo.mockRejectedValueOnce(new Error('result refresh failed'));
    const notify = jest.fn();
    const alert = jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
      buttons?.find((button) => button.text === '提交')?.onPress?.();
    });
    const { detailKey } = seedTopicCache(topic);
    const hook = await renderActions({ notify, topicDetail: topic });

    await act(async () => {
      await hook.result.current.actions.votePoll(unknownPoll, ['72']);
    });
    await waitFor(() => expect(notify).toHaveBeenCalledWith('提交成功但结果刷新失败，请手动刷新。'));

    const updatedPoll = appQueryClient.getQueryData<TopicDetail>(detailKey)?.polls?.[0];
    expect(updatedPoll).toMatchObject({
      id: '2443',
      voted: true,
      options: [
        { id: '71', count: 2, selected: false },
        { id: '72', selected: true }
      ]
    });
    expect(updatedPoll?.options[1]).not.toHaveProperty('count');
    expect(recordedEvents).toContainEqual(
      expect.objectContaining({ phase: 'finish', outcome: 'partial', reason: 'refresh_failed' })
    );
    alert.mockRestore();
  });

  it('does not add NodeSeek confirmation to LinuxDo or Yaohuo polls', async () => {
    const discoursePoll: TopicPoll = {
      id: 'linuxdo-poll',
      name: 'poll_name',
      postId: '42',
      options: [{ id: '1', label: 'A' }]
    };
    const yaohuoPoll: TopicPoll = {
      id: 'yaohuo-poll',
      options: [{ id: '1', label: 'A' }]
    };
    const linuxDetail = detailFor('linuxdo', { polls: [discoursePoll] });
    const yaohuoDetail = detailFor('yaohuo', { categoryId: '177', polls: [yaohuoPoll] });
    seedTopicCache(linuxDetail);
    seedTopicCache(yaohuoDetail);
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    const linuxHook = await renderActions({ topicDetail: linuxDetail });
    const yaohuoHook = await renderActions({ topicDetail: yaohuoDetail });

    await act(async () => {
      await linuxHook.result.current.actions.votePoll(discoursePoll, ['1']);
      await yaohuoHook.result.current.actions.votePoll(yaohuoPoll, ['1']);
    });

    expect(alert).not.toHaveBeenCalled();
    expect(mockRunLinuxDoAction).toHaveBeenCalledTimes(1);
    expect(mockRunYaohuoAction).toHaveBeenCalledTimes(1);
  });

  it.each([
    { results: 'on_vote', counts: [8, 3] },
    { results: 'on_close', counts: [] }
  ])('applies the authoritative LinuxDo vote with $results results', async ({ results, counts }) => {
    const linuxDoPoll: TopicPoll = {
      id: '18',
      name: 'poll_name',
      postId: '42',
      options: [
        { id: '1', label: 'A' },
        { id: '2', label: 'B' }
      ]
    };
    const receipt = {
      poll: {
        id: 18,
        name: 'poll_name',
        type: 'regular',
        status: 'open',
        results,
        voters: 11,
        options: linuxDoPoll.options.map(({ id, label }, index) => ({
          id,
          html: label,
          ...(counts[index] !== undefined ? { votes: counts[index] } : {})
        }))
      },
      vote: ['1']
    };
    mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
    const requests: string[] = [];
    const fetcher = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const { pathname } = new URL(String(input));
      requests.push(`${init?.method || 'GET'} ${pathname}`);
      if (pathname === '/session/csrf') return Response.json({ csrf: 'fixture' });
      if (pathname === '/polls/vote') return Response.json(receipt);
      throw new Error(`Unexpected request: ${pathname}`);
    });
    const linuxDoDetail = detailFor('linuxdo', { polls: [linuxDoPoll] });
    const { detailKey } = seedTopicCache(linuxDoDetail);
    const hook = await renderActions({ topicDetail: linuxDoDetail, fetcher });

    await act(async () => {
      await hook.result.current.actions.votePoll(linuxDoPoll, ['1']);
    });

    expect(mockRunLinuxDoAction).toHaveBeenCalledTimes(1);
    expect(requests).toEqual(['GET /session/csrf', 'PUT /polls/vote']);
    const updated = appQueryClient.getQueryData<TopicDetail>(detailKey)?.polls?.[0];
    expect(updated).toMatchObject({ id: '18', postId: '42', voted: true, participantCount: 11 });
    expect(updated?.options.map(({ count, selected }) => ({ count, selected }))).toEqual([
      { count: counts[0], selected: true },
      { count: counts[1], selected: false }
    ]);
  });

  it('cancels Stardust status transport when the card releases its read', async () => {
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const signals: AbortSignal[] = [];
    const fetcher: typeof fetch = async (_input, init) => {
      if (init?.signal) signals.push(init.signal);
      started.resolve();
      await finish.promise;
      return stardustStatusResponse();
    };
    const hook = await renderActions({ topicDetail: detailFor('nodeseek'), fetcher });
    const controller = new AbortController();
    const receive = { receiverMemberId: '42', amount: 5, refId: 1001, description: '', oneTime: false };
    const result = hook.result.current.actions.loadNodeSeekStardustStatus(receive, controller.signal);
    try {
      await started.promise;
      controller.abort();
      expect(signals).not.toHaveLength(0);
      expect(signals.every((signal) => signal.aborted)).toBe(true);
      await expect(result).rejects.toThrow('已取消');
    } finally {
      finish.resolve();
      await result.catch(() => undefined);
    }
  });

  it('prepares Stardust but sends nothing when the confirmation is canceled', async () => {
    const fetcher = jest.fn(async () => stardustStatusResponse());
    mockRunNodeSeekAction.mockResolvedValue({
      success: true,
      allowedOrigin: true,
      receiver_name: '真实收款人'
    });
    const alert = jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
      buttons?.find((button) => button.style === 'cancel')?.onPress?.();
    });
    const hook = await renderActions({ fetcher, siteSessionViewModels: nodeSeekLoggedInViewModels() });
    let result: Awaited<ReturnType<typeof hook.result.current.actions.payNodeSeekStardust>> | undefined;

    await act(async () => {
      result = await hook.result.current.actions.payNodeSeekStardust({
        receiverMemberId: '42',
        amount: 3,
        refId: 100,
        description: 'test',
        oneTime: false
      });
    });

    expect(result).toBe('canceled');
    expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(1);
    expect(fetcher).not.toHaveBeenCalled();
    expect(mockRunNodeSeekAction.mock.calls[0]?.[0].request.path).toBe('/api/stardust/payment-prepare');
    expect(JSON.parse(mockRunNodeSeekAction.mock.calls[0]?.[0].request.body || '{}')).toEqual({
      receiver_id: 42,
      origin: 'https://www.nodeseek.com'
    });
    expect(alert.mock.calls[0]?.[1]).toContain('真实收款人');
  });

  it.each([
    [
      'unauthorized origin',
      { success: true, allowedOrigin: false, receiver_name: '真实收款人' },
      '调用支付的网站未被授权'
    ],
    ['missing receiver', { success: true, allowedOrigin: true, receiver_name: '' }, '获取支付基础信息失败'],
    ['malformed receiver', { success: true, allowedOrigin: true, receiver_name: 42 }, '获取支付基础信息失败']
  ])('rejects %s before Stardust confirmation or send', async (_case, prepareResult, message) => {
    const fetcher = jest.fn(async () => stardustStatusResponse());
    const notify = jest.fn();
    mockRunNodeSeekAction.mockResolvedValueOnce(prepareResult);
    const alert = jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
      buttons?.find((button) => button.style === 'cancel')?.onPress?.();
    });
    const hook = await renderActions({ fetcher, notify, siteSessionViewModels: nodeSeekLoggedInViewModels() });
    let result: Awaited<ReturnType<typeof hook.result.current.actions.payNodeSeekStardust>> | undefined;

    await act(async () => {
      result = await hook.result.current.actions.payNodeSeekStardust({
        receiverMemberId: '42',
        amount: 3,
        refId: 100,
        description: 'test',
        oneTime: false
      });
    });

    expect(result).toBe('failed');
    expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(1);
    expect(fetcher).not.toHaveBeenCalled();
    expect(alert).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(message);
  });

  it('reuses one materialized NodeSeek poll when the reply is manually retried', async () => {
    const snapshot = snapshotWithNodeSeekPoll('poll_retry_0001');
    mockRunNodeSeekAction
      .mockResolvedValueOnce({ id: 3023 })
      .mockRejectedValueOnce(new Error('reply failed'))
      .mockResolvedValueOnce({ success: true });
    const hook = await renderActions();

    await act(async () => {
      await hook.result.current.actions.submitReply(snapshot);
      await hook.result.current.actions.submitReply(snapshot);
    });

    const requests = mockRunNodeSeekAction.mock.calls.map(([call]) => call.request);
    expect(requests.map((request) => request.path)).toEqual([
      '/api/vote/info',
      '/api/content/new-comment',
      '/api/content/new-comment'
    ]);
    expect(JSON.parse(requests[2]!.body || '{}').content).toContain('nsapp://vote?id=3023');
    expect(JSON.parse(requests[2]!.body || '{}').content).not.toContain('wz:nodeseek-poll');
  });

  it('blocks a second poll-create attempt after an ambiguous result', async () => {
    const snapshot = snapshotWithNodeSeekPoll('poll_unknown_01');
    const notify = jest.fn();
    mockRunNodeSeekAction.mockImplementation(runNodeSeekActionActual);
    const fetcher = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      prepareRequestToSend(init);
      throw new Error('timeout');
    });
    const firstHook = await renderActions({ notify, fetcher });

    await act(async () => {
      await firstHook.result.current.actions.submitReply(snapshot);
    });
    const secondHook = await renderActions({ notify, fetcher });
    await act(async () => {
      await secondHook.result.current.actions.submitReply(snapshot);
    });

    expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('结果未知'));
  });

  it('blocks remote poll creation when the durable claim cannot be saved', async () => {
    const snapshot = snapshotWithNodeSeekPoll('poll_storage_01');
    const notify = jest.fn();
    mockRunNodeSeekAction.mockImplementation(runNodeSeekActionActual);
    const fetcher = jest.fn(async () => new Response('{"id":3023}'));
    const hook = await renderActions({ notify, fetcher });
    await act(() => hook.result.current.topicSession.commands.composer.changeContent(snapshot.markdown));
    mockPollSqlFailure = 'INSERT INTO nodeseek_poll_journal';
    await act(async () => {
      await hook.result.current.actions.submitReply(snapshot);
    });
    expect(mockPollSqlFailure).toBe('');
    expect(fetcher).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith('storage unavailable');
    expect(hook.result.current.topicSession.state.replyContent).toBe(snapshot.markdown);
    const poll = snapshot.pendingNodeSeekPolls[0]!;
    await expect(readNodeSeekPollJournalEntry('nodeseek:123', poll.localId, poll.fingerprint)).resolves.toBeNull();
  });

  it.each([
    ['reply', 'unknown'],
    ['edit', 'unknown'],
    ['reply', 'canceled replacement'],
    ['edit', 'canceled replacement']
  ])('checks every poll before sending a %s with a later %s', async (mode, outcome) => {
    const snapshot = snapshotWithNodeSeekPolls(['poll_preflight_a', 'poll_preflight_b']);
    snapshot.markdown = `正文\n\n${snapshot.markdown}`;
    const later = snapshot.pendingNodeSeekPolls[1]!;
    const previous = outcome === 'unknown' ? later : normalizePendingNodeSeekPoll({ ...later, title: '旧投票' });
    await saveNodeSeekPollJournalEntry('nodeseek:123', {
      localId: previous.localId,
      fingerprint: previous.fingerprint,
      remoteId: outcome === 'unknown' ? null : '600'
    });
    mockRunNodeSeekAction.mockImplementation(runNodeSeekActionActual);
    const fetcher = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      prepareRequestToSend(init);
      return new Response('{"id":701}');
    });
    const notify = jest.fn();
    const confirmation = jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
      buttons?.find((button) => button.style === 'cancel')?.onPress?.();
    });
    seedTopicCache(detail, [editableReply]);
    const hook = await renderActions({ fetcher, notify, topicReplies: [editableReply] });
    if (mode === 'edit') await act(async () => hook.result.current.actions.editReply(editableReply));
    await act(async () => hook.result.current.actions.submitReply(snapshot));

    if (outcome === 'unknown') expect(notify).toHaveBeenCalledWith(expect.stringContaining('结果未知'));
    else expect(confirmation).toHaveBeenCalledTimes(1);
    expect(fetcher).not.toHaveBeenCalled();
    await expect(
      readNodeSeekPollJournalEntry('nodeseek:123', snapshot.pendingNodeSeekPolls[0]!.localId)
    ).resolves.toBeNull();
  });

  it('confirms a later poll replacement once before creating any poll', async () => {
    const snapshot = snapshotWithNodeSeekPolls(['poll_confirm_a', 'poll_confirm_b']);
    snapshot.markdown = `正文\n\n${snapshot.markdown}`;
    const previous = normalizePendingNodeSeekPoll({ ...snapshot.pendingNodeSeekPolls[1]!, title: '旧投票' });
    await saveNodeSeekPollJournalEntry('nodeseek:123', {
      localId: previous.localId,
      fingerprint: previous.fingerprint,
      remoteId: '600'
    });
    mockRunNodeSeekAction.mockImplementation(runNodeSeekActionActual);
    const fetcher = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      prepareRequestToSend(init);
      return new Response(String(input).endsWith('/api/vote/info') ? '{"id":701}' : '{"success":true}');
    });
    const confirmation = jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
      expect(fetcher).not.toHaveBeenCalled();
      buttons?.find((button) => button.text === '创建新投票')?.onPress?.();
    });
    const hook = await renderActions({ fetcher });
    await act(async () => hook.result.current.actions.submitReply(snapshot));

    expect(confirmation).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
      '/api/vote/info',
      '/api/vote/info',
      '/api/content/new-comment'
    ]);
  });

  it('retires a poll replacement confirmation after leaving the Topic', async () => {
    const snapshot = snapshotWithNodeSeekPoll('poll_retired_route');
    const previous = normalizePendingNodeSeekPoll({ ...snapshot.pendingNodeSeekPolls[0]!, title: '旧投票' });
    await saveNodeSeekPollJournalEntry('nodeseek:123', {
      localId: previous.localId,
      fingerprint: previous.fingerprint,
      remoteId: '600'
    });
    mockRunNodeSeekAction.mockImplementation(runNodeSeekActionActual);
    const fetcher = jest.fn(async () => Response.json({ id: 701 }));
    let focused = true;
    const hook = await renderActions({ fetcher, isRouteFocused: () => focused });
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    let submitting!: Promise<void>;
    await act(() => {
      submitting = hook.result.current.actions.submitReply(snapshot);
    });
    await waitFor(() => expect(alert).toHaveBeenCalledTimes(1));
    const confirm = alert.mock.calls[0]?.[2]?.find((button) => button.text === '创建新投票')?.onPress;
    expect(confirm).toBeDefined();
    focused = false;
    await hook.rerender({ active: false, sessionEpochs: initialForumSessionEpochs });
    await act(async () => {
      confirm?.();
      await submitting;
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each(['shared', 'distinct'] as const)(
    'materializes %s poll intents through concurrent retained Topics without losing either result',
    async (kind) => {
      mockRunNodeSeekAction.mockImplementation(runNodeSeekActionActual);
      const first = snapshotWithNodeSeekPoll('poll_parallel_01');
      const second = kind === 'shared' ? first : snapshotWithNodeSeekPoll('poll_parallel_02');
      const responses: ReturnType<typeof Promise.withResolvers<Response>>[] = [];
      const fetcher = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        prepareRequestToSend(init);
        if (!String(input).endsWith('/api/vote/info')) return new Response('{"success":true}');
        const response = Promise.withResolvers<Response>();
        responses.push(response);
        return response.promise;
      });
      const firstHook = await renderActions({ fetcher });
      const secondHook = await renderActions({ fetcher, topicDetail: { ...detail, id: '43' } });
      let firstSubmit!: Promise<unknown>;
      let secondSubmit!: Promise<unknown>;
      await act(async () => {
        firstSubmit = firstHook.result.current.actions.submitReply(first);
        secondSubmit = secondHook.result.current.actions.submitReply(second);
      });
      await waitFor(() => expect(responses).toHaveLength(kind === 'shared' ? 1 : 2));
      await act(async () => {
        responses.forEach((response, index) => response.resolve(new Response(JSON.stringify({ id: 700 + index }))));
        await Promise.all([firstSubmit, secondSubmit]);
      });
      expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith('/api/vote/info'))).toHaveLength(
        kind === 'shared' ? 1 : 2
      );
      expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith('/api/content/new-comment'))).toHaveLength(2);
      for (const snapshot of [first, second]) {
        const poll = snapshot.pendingNodeSeekPolls[0]!;
        await expect(
          readNodeSeekPollJournalEntry('nodeseek:123', poll.localId, poll.fingerprint)
        ).resolves.toMatchObject({
          remoteId: expect.stringMatching(/^70[01]$/)
        });
      }
    }
  );

  it('releases an unsent poll claim when the final guard rejects after proxy waiting', async () => {
    mockRunNodeSeekAction.mockImplementation(runNodeSeekActionActual);
    const loaded = Promise.withResolvers<NetworkProxyState>();
    mockLoadProxy.mockReturnValue(loaded.promise);
    const snapshot = snapshotWithNodeSeekPoll('poll_proxy_0001');
    const poll = snapshot.pendingNodeSeekPolls[0]!;
    let current = true;
    const baseFetcher = jest.fn(
      async (input: string) =>
        new Response(String(input).endsWith('/api/vote/info') ? '{"id":703}' : '{"success":true}')
    );
    const proxy = await renderNativeHook(() => useNetworkProxyRuntime({ notify: jest.fn(), baseFetcher }));
    const hook = await renderActions({
      fetcher: (input, init) => proxy.result.current.networkProxyFetcher(String(input), init),
      isWritableSessionTicketCurrent: () => current
    });
    let pending!: Promise<unknown>;
    await act(async () => {
      pending = hook.result.current.actions.submitReply(snapshot);
    });
    await waitFor(() => expect(mockRunNodeSeekAction).toHaveBeenCalledTimes(1));
    await expect(readNodeSeekPollJournalEntry('nodeseek:123', poll.localId, poll.fingerprint)).resolves.toMatchObject({
      remoteId: null
    });
    current = false;
    await act(async () => {
      loaded.resolve({ enabled: false, activeId: null, profiles: [] });
      await pending;
    });
    expect(baseFetcher).not.toHaveBeenCalled();
    await expect(readNodeSeekPollJournalEntry('nodeseek:123', poll.localId, poll.fingerprint)).resolves.toBeNull();
    current = true;
    await act(async () => {
      await hook.result.current.actions.submitReply(snapshot);
    });
    expect(baseFetcher.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      '/api/vote/info',
      '/api/content/new-comment'
    ]);
  });

  it.each(['confirmed', 'unknown', 'rejected', 'unauthorized'] as const)(
    'retains the original account poll result after its ticket changes in flight (%s)',
    async (outcome) => {
      mockRunNodeSeekAction.mockImplementation(runNodeSeekActionActual);
      const response = Promise.withResolvers<Response>();
      const snapshot = snapshotWithNodeSeekPoll('poll_stale_0001');
      const poll = snapshot.pendingNodeSeekPolls[0]!;
      let current = true;
      const fetcher = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        prepareRequestToSend(init);
        if (String(input).endsWith('/api/vote/info')) return response.promise;
        return new Response('{"success":true}');
      });
      const hook = await renderActions({ fetcher, isWritableSessionTicketCurrent: () => current });
      let pending!: Promise<unknown>;
      await act(async () => {
        pending = hook.result.current.actions.submitReply(snapshot);
      });
      await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
      current = false;
      await act(async () => {
        if (outcome === 'unknown') response.reject(new Error('connection lost'));
        else
          response.resolve(
            new Response(outcome === 'confirmed' ? '{"id":704}' : '{"success":false}', {
              status: outcome === 'confirmed' ? 200 : outcome === 'unauthorized' ? 401 : 400
            })
          );
        await pending;
      });
      const saved = await readNodeSeekPollJournalEntry('nodeseek:123', poll.localId, poll.fingerprint);
      expect(saved).toEqual(
        outcome === 'rejected' || outcome === 'unauthorized'
          ? null
          : {
              localId: poll.localId,
              fingerprint: poll.fingerprint,
              remoteId: outcome === 'confirmed' ? '704' : null
            }
      );
      await expect(readNodeSeekPollJournalEntry('nodeseek:other', poll.localId, poll.fingerprint)).resolves.toBeNull();
      expect(fetcher).toHaveBeenCalledTimes(1);
      current = true;
      fetcher.mockImplementation(async (input, init) => {
        prepareRequestToSend(init);
        return new Response(String(input).endsWith('/api/vote/info') ? '{"id":705}' : '{"success":true}');
      });
      await act(async () => {
        await hook.result.current.actions.submitReply(snapshot);
      });
      expect(fetcher.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(
        outcome === 'unknown'
          ? ['/api/vote/info']
          : outcome === 'confirmed'
            ? ['/api/vote/info', '/api/content/new-comment']
            : ['/api/vote/info', '/api/vote/info', '/api/content/new-comment']
      );
    }
  );

  it.each([
    ['missing sidecar', snapshotWithNodeSeekPolls(['poll_match_0001', 'poll_missing_01'], ['poll_match_0001'])],
    ['extra sidecar', snapshotWithNodeSeekPolls(['poll_match_0001'], ['poll_match_0001', 'poll_extra_0001'])],
    ['duplicate token', snapshotWithNodeSeekPolls(['poll_match_0001', 'poll_match_0001'])]
  ])('rejects %s before creating a remote poll', async (_name, snapshot) => {
    const notify = jest.fn();
    const hook = await renderActions({ notify });

    await act(async () => {
      await hook.result.current.actions.submitReply(snapshot);
    });

    expect(mockRunNodeSeekAction).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('投票'));
  });

  it('allows distinct local polls with identical content', async () => {
    const polls = ['poll_same_0001', 'poll_same_0002'].map((localId) =>
      normalizePendingNodeSeekPoll({
        localId,
        title: '相同投票',
        multiple: false,
        isPublic: true,
        options: ['A', 'B']
      })
    );
    const snapshot: ComposerSnapshot = {
      revision: 1,
      markdown: polls.map((poll) => nodeSeekPendingPollToken(poll.localId)).join('\n\n'),
      mode: 'rich',
      isEmpty: false,
      validationIssues: [],
      pendingNodeSeekPolls: polls
    };
    mockRunNodeSeekAction
      .mockResolvedValueOnce({ id: 3026 })
      .mockResolvedValueOnce({ id: 3027 })
      .mockResolvedValueOnce({ success: true });
    const hook = await renderActions();

    await act(async () => {
      await hook.result.current.actions.submitReply(snapshot);
    });

    expect(mockRunNodeSeekAction.mock.calls.map(([call]) => call.request.path)).toEqual([
      '/api/vote/info',
      '/api/vote/info',
      '/api/content/new-comment'
    ]);
  });

  it('allows manual poll-create retry after an explicit server rejection', async () => {
    const snapshot = snapshotWithNodeSeekPoll('poll_reject_0001');
    const rejected = Object.assign(new Error('invalid poll'), { serverRejected: true });
    mockRunNodeSeekAction
      .mockRejectedValueOnce(rejected)
      .mockResolvedValueOnce({ id: 3024 })
      .mockResolvedValueOnce({ success: true });
    const hook = await renderActions();

    await act(async () => {
      await hook.result.current.actions.submitReply(snapshot);
      await hook.result.current.actions.submitReply(snapshot);
    });

    expect(mockRunNodeSeekAction.mock.calls.map(([call]) => call.request.path)).toEqual([
      '/api/vote/info',
      '/api/vote/info',
      '/api/content/new-comment'
    ]);
  });

  it.each(['active', 'code', 'own'] as const)('checks a Stardust card in a submitted %s reply', async (kind) => {
    const member = kind === 'own' ? '7' : '42';
    const card = `nsapp://stardust-receive?member_id=${member}&ref_id=123&description=example&diff=1&onetime=false`;
    const markdown = kind === 'code' ? ['```text', card, '```'].join('\n') : card;
    const snapshot = { ...snapshotWithNodeSeekPoll('card-example'), markdown, pendingNodeSeekPolls: [] };
    const notify = jest.fn();
    const hook = await renderActions({
      topicDetail: detailFor('nodeseek'),
      siteSessionViewModels: nodeSeekLoggedInViewModels(),
      notify
    });
    mockRunNodeSeekAction.mockResolvedValue({ success: true });
    await act(() => hook.result.current.topicSession.commands.composer.changeSnapshot(snapshot));
    await act(() => hook.result.current.actions.submitReply(snapshot));
    const writes = mockRunNodeSeekAction.mock.calls.filter(
      ([call]) => call.request.path === '/api/content/new-comment'
    );
    expect(writes).toHaveLength(kind === 'active' ? 0 : 1);
    if (kind === 'active') expect(notify).toHaveBeenCalledWith(expect.stringContaining('其他账号'));
  });

  it.each([
    { source: 'nodeseek', first: 'lost-response' },
    { source: 'linuxdo', first: 'lost-response' },
    { source: 'yaohuo', first: 'lost-response' },
    { source: 'linuxdo', first: 'gateway-failure' },
    { source: 'nodeseek', first: 'rejected' },
    { source: 'linuxdo', first: 'rejected' },
    { source: 'yaohuo', first: 'rejected' }
  ] as const)(
    'distinguishes an unconfirmed $source reply from a clear rejection ($first)',
    async ({ source, first }) => {
      mockRunNodeSeekAction.mockImplementation(runNodeSeekActionActual);
      mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
      mockRunYaohuoAction.mockImplementation(
        jest.requireActual<typeof import('@/sources/yaohuo/actionClient')>('@/sources/yaohuo/actionClient')
          .runYaohuoAction
      );
      const messages: string[] = [];
      const postPath = { nodeseek: '/api/content/new-comment', linuxdo: '/posts.json', yaohuo: '/bbs/book_re.aspx' }[
        source
      ];
      const fetcher = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = new URL(String(input)).pathname;
        prepareRequestToSend(init);
        if (path === '/session/csrf') return Response.json({ csrf: 'fixture-csrf' });
        if (path === '/bbs-42.html') {
          return new Response(
            '<form method="post" action="/bbs/book_re.aspx"><input type="hidden" name="id" value="42"><input type="hidden" name="classid" value="177"><input type="hidden" name="__CSRFToken" value="fixture-csrf"><textarea name="content"></textarea></form>'
          );
        }
        expect(path).toBe(postPath);
        expect(init?.method).toBe('POST');
        messages.push(String(init?.body));
        if (messages.length === 1) {
          if (first === 'lost-response') throw new Error('response lost after send');
          if (first === 'gateway-failure') return Response.json({ errors: ['gateway unavailable'] }, { status: 503 });
          return Response.json({ success: false, errors: ['rate limited'] }, { status: 429 });
        }
        return source === 'yaohuo'
          ? new Response('评论成功')
          : Response.json(source === 'linuxdo' ? discourseReplyPost : { success: true });
      });
      const snapshot = {
        ...snapshotWithNodeSeekPoll('reply_recovery'),
        markdown: '保留的回复',
        pendingNodeSeekPolls: []
      };
      const notify = jest.fn();
      const hook = await renderActions({ topicDetail: detailFor(source), fetcher, notify });
      let allowResend = false;
      const alert = jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
        buttons?.find((button) => button.text === (allowResend ? '仍要重发' : '取消'))?.onPress?.();
      });
      await act(() => hook.result.current.topicSession.commands.composer.changeSnapshot(snapshot));
      await act(() => hook.result.current.actions.submitReply(snapshot));
      expect(hook.result.current.topicSession.state.replyContent).toBe(snapshot.markdown);
      const retry =
        first !== 'rejected' && source !== 'yaohuo'
          ? { ...snapshot, markdown: `    ${snapshot.markdown}  \n` }
          : snapshot;
      await act(() => hook.result.current.topicSession.commands.composer.changeSnapshot(retry));
      await act(() => hook.result.current.actions.submitReply(retry));
      if (first !== 'rejected') {
        expect(notify).toHaveBeenCalledWith(expect.stringContaining('回复可能已发送'));
        expect(messages).toHaveLength(1);
        expect(alert).toHaveBeenCalledTimes(1);
        expect(hook.result.current.topicSession.state.replyContent).toBe(retry.markdown);
        allowResend = true;
        await act(() => hook.result.current.actions.submitReply(retry));
        expect(alert).toHaveBeenCalledTimes(2);
      } else {
        expect(alert).not.toHaveBeenCalled();
      }
      expect(messages).toHaveLength(2);
      if (retry === snapshot) expect(messages[1]).toBe(messages[0]);
      else {
        const sent =
          source === 'nodeseek' ? JSON.parse(messages[1]!).content : new URLSearchParams(messages[1]).get('raw');
        expect(sent).toBe(retry.markdown);
      }
    }
  );

  it('requires confirmation when reopening a topic after losing a dispatched reply receipt', async () => {
    mockRunNodeSeekAction.mockImplementation(runNodeSeekActionActual);
    const fetcher = jest.fn<typeof fetch>(async (_url, init) => {
      prepareRequestToSend(init);
      throw new Error('response lost after dispatch');
    });
    const alert = jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
      buttons?.find((button) => button.style === 'cancel')?.onPress?.();
    });
    const snapshot = {
      ...snapshotWithNodeSeekPoll('reply_reopen_0001'),
      markdown: '跨页面重复回复',
      pendingNodeSeekPolls: []
    };
    const first = await renderActions({ fetcher });
    await act(() => first.result.current.actions.submitReply(snapshot));
    await first.unmount();
    const reopened = await renderActions({ fetcher });
    await act(() => reopened.result.current.actions.submitReply(snapshot));
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(alert).toHaveBeenCalledTimes(1);
  });

  it.each(['attachment', 'notify author'] as const)(
    'distinguishes a changed Yaohuo reply %s after a lost receipt',
    async (change) => {
      const fetcher = jest.fn<typeof fetch>(async (_url, init) => {
        prepareRequestToSend(init);
        throw new Error('response lost');
      });
      mockRunYaohuoAction
        .mockImplementationOnce(async ({ fetcher, request }) => {
          if (!fetcher) throw new Error('缺少写入请求的 fetcher');
          await fetcher('https://www.yaohuo.me' + request.path, { method: 'POST' });
          throw new Error('expected a lost response');
        })
        .mockResolvedValueOnce({ status: 'confirmed', message: '已回复' });
      const alert = jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
        buttons?.find((button) => button.style === 'cancel')?.onPress?.();
      });
      const hook = await renderActions({ topicDetail: detailFor('yaohuo'), fetcher });
      await act(() => hook.result.current.topicSession.commands.composer.changeContent('相同正文'));
      await act(() => hook.result.current.actions.submitReply());
      await act(() => {
        const editor = hook.result.current.topicSession.commands.composer;
        if (change === 'attachment')
          editor.changeFiles([{ uri: 'file:///selected.txt', name: 'selected.txt', size: 4, mimeType: 'text/plain' }]);
        else editor.changeNotifyAuthor(true);
      });
      await act(() => hook.result.current.actions.submitReply());
      expect(alert).not.toHaveBeenCalled();
      expect(mockRunYaohuoAction).toHaveBeenCalledTimes(2);
    }
  );

  it.each([false, true])('silently cancels a Yaohuo file reply and guards a dispatched retry (%s)', async (sent) => {
    const events = captureDiagnosticEvents();
    const notify = jest.fn();
    jest.spyOn(replyAttachmentFiles, 'assertReplyAttachmentFiles').mockImplementation(() => {});
    mockRunYaohuoAction.mockImplementation(async ({ fetcher, request }) => {
      if (!fetcher) throw new Error('缺少写入请求的 fetcher');
      await fetcher('https://www.yaohuo.me' + request.path, { method: 'POST' });
      throw new Error('expected a canceled request');
    });
    const hook = await renderActions({
      topicDetail: detailFor('yaohuo'),
      notify,
      fetcher: async (_url, init) => {
        if (sent) prepareRequestToSend(init);
        throw new RequestCanceledError();
      }
    });
    const alert = jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
      buttons?.find((button) => button.style === 'cancel')?.onPress?.();
    });
    await act(() => {
      const editor = hook.result.current.topicSession.commands.composer;
      editor.changeContent('带附件的回复');
      editor.changeFiles([{ uri: 'file:///selected.txt', name: 'selected.txt', size: 4, mimeType: 'text/plain' }]);
    });
    await act(() => hook.result.current.actions.submitReply());
    expect(notify).not.toHaveBeenCalled();
    expect(events.filter((event) => event.phase === 'finish' && event.operation === 'submit')).toEqual([
      expect.objectContaining({ outcome: 'canceled' })
    ]);
    await act(() => hook.result.current.actions.submitReply());
    expect(alert).toHaveBeenCalledTimes(sent ? 1 : 0);
  });

  it.each(['reply target', 'account'] as const)(
    'does not carry an unconfirmed reply across a new %s',
    async (change) => {
      mockRunNodeSeekAction.mockImplementation(runNodeSeekActionActual);
      const fetcher = jest.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        prepareRequestToSend(init);
        return Response.json({ success: true });
      });
      fetcher.mockImplementationOnce(async (_url, init) => {
        prepareRequestToSend(init);
        throw new Error('response lost after send');
      });
      const hook = await renderActions({ fetcher, siteSessionViewModels: nodeSeekLoggedInViewModels() });
      const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
      const snapshot = { ...snapshotWithNodeSeekPoll('reply_scope'), markdown: '相同正文', pendingNodeSeekPolls: [] };
      await act(() => hook.result.current.actions.submitReply(snapshot));
      if (change === 'reply target') {
        await act(() =>
          hook.result.current.topicSession.commands.composer.replyToFloor({ ...editableReply, floor: 3 })
        );
      } else {
        await hook.rerender({
          sessionEpochs: { ...initialForumSessionEpochs, nodeseek: 1 },
          siteSessionViewModels: projectTestAccountSessions(loggedInStates())
        });
      }
      await act(() => hook.result.current.actions.submitReply(snapshot));
      expect(alert).not.toHaveBeenCalled();
      expect(fetcher).toHaveBeenCalledTimes(change === 'account' ? 1 : 2);
    }
  );

  it.each([
    { source: 'nodeseek', body: '{}', outcome: 'unconfirmed' },
    { source: 'linuxdo', body: '{}', outcome: 'unconfirmed' },
    { source: 'linuxdo', body: '{"success":true}', outcome: 'unconfirmed' },
    { source: 'linuxdo', body: '{"success":false,"errors":["回复被原站拒绝"]}', outcome: 'rejected' },
    { source: 'linuxdo', body: '{"action":"enqueued","success":true}', outcome: 'enqueued' }
  ] as const)('settles the $source reply draft as $outcome for body $body', async ({ source, body, outcome }) => {
    mockRunNodeSeekAction.mockImplementation(runNodeSeekActionActual);
    mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
    const topic = detailFor(source, { polls: [], canCreatePost: true });
    seedTopicCache(topic);
    const post = jest.fn();
    const fetcher = jest.fn<typeof fetch>(async (input, init) => {
      if (String(input) === 'https://linux.do/session/csrf') return new Response('{"csrf":"fixture"}');
      expect(prepareRequestToSend(init)?.method).toBe('POST');
      post();
      return new Response(body);
    });
    const notify = jest.fn();
    const refreshTopicReplies = jest.fn(async () => 'completed');
    const hook = await renderActions({ topicDetail: topic, fetcher, notify, refreshTopicReplies });
    await act(async () => hook.result.current.topicSession.commands.composer.changeContent('待提交的回复'));
    await act(async () => hook.result.current.actions.submitReply());

    expect(post).toHaveBeenCalledTimes(1);
    expect(refreshTopicReplies).not.toHaveBeenCalled();
    expect(hook.result.current.topicSession.state.replyContent).toBe(outcome === 'enqueued' ? '' : '待提交的回复');
    expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe(
      outcome === 'enqueued' ? 'closed' : 'new'
    );
    expect(notify).toHaveBeenCalledWith(
      outcome === 'enqueued'
        ? '回复已提交，正在等待审核'
        : outcome === 'rejected'
          ? '回复被原站拒绝'
          : expect.stringContaining('回复可能已发送')
    );
  });

  it.each([
    { failure: 'HTTP 408', respond: () => new Response('', { status: 408 }) },
    { failure: 'HTTP 409', respond: () => new Response('', { status: 409 }) },
    { failure: 'HTTP 503', respond: () => new Response('', { status: 503 }) },
    {
      failure: 'a lost response',
      respond: () => {
        throw new Error('response lost');
      }
    },
    { failure: 'a success status without a receipt', respond: () => Response.json({}) }
  ])('never sends Stardust twice after $failure', async ({ respond }) => {
    mockRunNodeSeekAction.mockImplementation(runNodeSeekActionActual);
    const send = jest.fn();
    const fetcher = jest.fn<typeof fetch>(async (input, init) => {
      expect(prepareRequestToSend(init)?.method).toBe('POST');
      if (String(input).endsWith('/api/stardust/payment-prepare')) {
        return Response.json({ success: true, allowedOrigin: true, receiver_name: '测试收款人' });
      }
      expect(String(input)).toMatch(/\/api\/stardust\/send$/);
      send();
      return respond();
    });
    jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
      buttons?.find((button) => button.text === '确认付款')?.onPress?.();
    });
    const notify = jest.fn();
    const hook = await renderActions({ fetcher, notify, siteSessionViewModels: nodeSeekLoggedInViewModels() });
    const pay = () => {
      const actions = hook.result.current.actions;
      return actions.stardustPayments.pay('fixture-receive', false, () =>
        actions.payNodeSeekStardust({ receiverMemberId: '42', amount: 3, refId: 100, description: '', oneTime: false })
      );
    };
    await act(async () => expect(await pay()).toBe('unknown'));
    await act(async () => expect(await pay()).toBeUndefined());
    expect(send).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('付款结果未知'));
  });

  it('sends once without status preflight and trusts an explicit success', async () => {
    const fetcher = jest.fn(async () => {
      throw new Error('每天最多进行500次星辰记录查询');
    });
    mockRunNodeSeekAction
      .mockResolvedValueOnce({
        success: true,
        allowedOrigin: true,
        receiver_name: '真实收款人'
      })
      .mockResolvedValueOnce({ success: true });
    jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
      buttons?.find((button) => button.text === '确认付款')?.onPress?.();
    });
    const hook = await renderActions({ fetcher, siteSessionViewModels: nodeSeekLoggedInViewModels() });
    let result: Awaited<ReturnType<typeof hook.result.current.actions.payNodeSeekStardust>> | undefined;

    await act(async () => {
      result = await hook.result.current.actions.payNodeSeekStardust({
        receiverMemberId: '42',
        amount: 3,
        refId: 100,
        description: 'test',
        oneTime: false
      });
    });

    expect(result).toBe('submitted');
    expect(mockRunNodeSeekAction.mock.calls.map(([call]) => call.request.path)).toEqual([
      '/api/stardust/payment-prepare',
      '/api/stardust/send'
    ]);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each(['left', 'left and returned', 'already sent'] as const)(
    'retires the payment confirmation without discarding an authorized response when %s',
    async (change) => {
      mockRunNodeSeekAction.mockImplementation(runNodeSeekActionActual);
      const sent = Promise.withResolvers<Response>();
      const fetcher = jest.fn(async (input: RequestInfo | URL) =>
        String(input).endsWith('/payment-prepare')
          ? Response.json({ success: true, allowedOrigin: true, receiver_name: '测试收款人' })
          : sent.promise
      );
      let focused = true;
      const hook = await renderActions({
        fetcher,
        siteSessionViewModels: nodeSeekLoggedInViewModels(),
        isRouteFocused: () => focused
      });
      const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
      let pending!: ReturnType<typeof hook.result.current.actions.payNodeSeekStardust>;
      await act(() => {
        pending = hook.result.current.actions.payNodeSeekStardust({
          receiverMemberId: '42',
          amount: 3,
          refId: 100,
          description: 'fixture',
          oneTime: false
        });
      });
      await waitFor(() => expect(alert).toHaveBeenCalledTimes(1));
      const confirm = alert.mock.calls[0]?.[2]?.find((button) => button.text === '确认付款')?.onPress;
      expect(confirm).toBeDefined();
      if (change === 'already sent') {
        await act(() => {
          confirm?.();
        });
        await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
      }
      focused = false;
      await hook.rerender({ active: false, sessionEpochs: initialForumSessionEpochs });
      if (change === 'left and returned') {
        focused = true;
        await hook.rerender({ active: true, sessionEpochs: initialForumSessionEpochs });
      }
      await act(async () => {
        if (change !== 'already sent') confirm?.();
        sent.resolve(Response.json({ success: true }));
        expect(await pending).toBe(change === 'already sent' ? 'submitted' : 'canceled');
      });
      expect(fetcher.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(
        change === 'already sent'
          ? ['/api/stardust/payment-prepare', '/api/stardust/send']
          : ['/api/stardust/payment-prepare']
      );
    }
  );

  it('rejects a legacy Stardust Ref before every remote request', async () => {
    const fetcher = jest.fn(async () => stardustStatusResponse());
    const notify = jest.fn();
    const hook = await renderActions({ fetcher, notify, siteSessionViewModels: nodeSeekLoggedInViewModels() });
    let result: Awaited<ReturnType<typeof hook.result.current.actions.payNodeSeekStardust>> | undefined;

    await act(async () => {
      result = await hook.result.current.actions.payNodeSeekStardust({
        receiverMemberId: '42',
        amount: 3,
        refId: 1,
        description: 'legacy',
        oneTime: false
      });
    });

    expect(result).toBe('failed');
    expect(mockRunNodeSeekAction).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith('Ref ID 必须为大于等于 100 的安全整数');
  });

  it.each(['bookmark', 'like', 'vote'] as const)(
    'requires a matching linux.do %s receipt and reconciles an empty response without another write',
    async (action) => {
      mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
      const targetPoll = { ...poll, name: 'choice', postId: '987654', voted: false };
      const topic = detailFor('linuxdo', {
        commentId: 987654,
        canLike: true,
        liked: false,
        likeCount: 3,
        bookmarked: false,
        polls: [targetPoll]
      });
      const { detailKey } = seedTopicCache(topic);
      const notify = jest.fn();
      const getTopic = jest.fn<ReadGateway['getTopic']>().mockResolvedValue(prepareTopicContent(topic));
      let writes = 0;
      let reads = 0;
      const fetcher = jest.fn<typeof fetch>(async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (path === '/session/csrf') return Response.json({ csrf: 'local-test' });
        if (path === '/posts/987654.json' && init?.method === 'GET') {
          reads++;
          return Response.json({
            id: 987654,
            topic_id: 42,
            like_count: 3,
            actions_summary: [{ id: 2, can_act: true }],
            polls: [
              {
                id: 81,
                name: 'choice',
                options: [
                  { id: '1', html: 'One' },
                  { id: '2', html: 'Two' }
                ]
              }
            ]
          });
        }
        if (init?.method === 'POST' || init?.method === 'PUT') {
          writes++;
          return writes === 1 ? Response.json({ success: false, errors: ['原站已拒绝'] }) : new Response('');
        }
        throw new Error('unexpected request');
      });
      const options = { topicDetail: topic, notify, fetcher, interactionReads: { getTopic } };
      let hook = await renderActions(options);
      const submit = (choices = ['1']) => {
        const actions = hook.result.current.actions;
        if (action === 'like') return actions.interact('like', 987654);
        if (action === 'bookmark') return actions.bookmarkOnDiscourseSite();
        return actions.votePoll(targetPoll, choices);
      };
      const expectUnchanged = () =>
        expect(appQueryClient.getQueryData<TopicDetail>(detailKey)).toMatchObject({
          bookmarked: false,
          liked: false,
          likeCount: 3,
          polls: [{ voted: false }]
        });
      await act(async () => {
        await submit();
      });
      expect(writes).toBe(1);
      expectUnchanged();
      expect(notify).toHaveBeenCalledWith('原站已拒绝');
      await act(async () => {
        await submit();
      });
      expect(writes).toBe(2);
      expectUnchanged();
      expect(notify).toHaveBeenCalledWith(expect.stringContaining('待核对'));
      const decision = () =>
        hook.result.current.actions.decisionFor({
          action,
          ...(action === 'vote' ? { poll: targetPoll } : action === 'like' ? { target: topic } : {})
        }).reason;
      await waitFor(() => expect(decision()).toBe('verify'));
      await hook.unmount();
      await act(async () => {
        removeUnconfirmedForumSourceQueries('linuxdo', appQueryClient);
        seedTopicCache(topic);
      });
      const views = projectTestAccountSessions(loggedInStates('linuxdo'));
      for (const scope of [
        { topicDetail: { ...topic, id: '43' } },
        { sessionEpochs: { ...initialForumSessionEpochs, linuxdo: initialForumSessionEpochs.linuxdo + 1 } },
        {
          siteSessionViewModels: {
            ...views,
            linuxdo: { ...views.linuxdo, currentUser: { ...views.linuxdo.currentUser!, id: 'other' } }
          }
        }
      ]) {
        hook = await renderActions({ ...options, ...scope });
        expect(decision()).not.toBe('verify');
        await hook.unmount();
      }
      hook = await renderActions(options);
      expect(decision()).toBe('verify');
      await act(async () => {
        await submit([]);
      });
      expect(writes).toBe(2);
      expect(action === 'bookmark' ? getTopic.mock.calls.length : reads).toBe(1);
      expectUnchanged();
      await waitFor(() => expect(decision()).not.toBe('verify'));
    }
  );

  it('handles linux.do Post-only, valid Topic, and incomplete Topic bookmarks without unsafe writes (#5)', async () => {
    // 1) Post-only bookmark -> Topic is unbookmarked, allows POST /bookmarks.json
    const unbookmarked = detailFor('linuxdo', { bookmarked: false, bookmarkId: undefined });
    const unbookmarkedKey = seedTopicCache(unbookmarked).detailKey;
    mockRunLinuxDoAction.mockResolvedValueOnce({ id: 777 });
    const hookAdd = await renderActions({ topicDetail: unbookmarked });
    expect(hookAdd.result.current.actions.decisionFor({ action: 'bookmark' })).toEqual({
      allowed: true,
      reason: 'allowed'
    });
    await act(async () => {
      await hookAdd.result.current.actions.bookmarkOnDiscourseSite();
    });
    expect(mockRunLinuxDoAction).toHaveBeenCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({ path: '/bookmarks.json', method: 'POST' })
      })
    );
    expect(appQueryClient.getQueryData<TopicDetail>(unbookmarkedKey)).toMatchObject({
      bookmarked: true,
      bookmarkId: 777
    });

    // 2) Valid Topic bookmark -> allows DELETE /bookmarks/:id.json
    mockRunLinuxDoAction.mockClear();
    const withId = detailFor('linuxdo', { bookmarked: true, bookmarkId: 777 });
    const withIdKey = seedTopicCache(withId).detailKey;
    mockRunLinuxDoAction.mockResolvedValueOnce({ success: 'OK' });
    const hookWithId = await renderActions({ topicDetail: withId });
    expect(hookWithId.result.current.actions.decisionFor({ action: 'bookmark' })).toEqual({
      allowed: true,
      reason: 'allowed'
    });
    await act(async () => {
      await hookWithId.result.current.actions.bookmarkOnDiscourseSite();
    });
    expect(mockRunLinuxDoAction).toHaveBeenCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({ path: '/bookmarks/777.json', method: 'DELETE' })
      })
    );
    expect(appQueryClient.getQueryData<TopicDetail>(withIdKey)).toMatchObject({
      bookmarked: false,
      bookmarkId: undefined
    });

    // 3) Incomplete Topic bookmark (bookmarked=true without bookmarkId) -> verify state, 0 writes, read-only reconcile
    mockRunLinuxDoAction.mockClear();
    const missingId = detailFor('linuxdo', { bookmarked: true, bookmarkId: undefined });
    const missingIdKey = seedTopicCache(missingId).detailKey;
    const notify = jest.fn();
    const getTopic = jest
      .fn<ReadGateway['getTopic']>()
      .mockResolvedValueOnce(prepareTopicContent(detailFor('linuxdo', { bookmarked: true, bookmarkId: undefined })))
      .mockResolvedValueOnce(prepareTopicContent(detailFor('linuxdo', { bookmarked: true, bookmarkId: 777 })));
    const hookMissingId = await renderActions({
      topicDetail: missingId,
      notify,
      interactionReads: { getTopic }
    });
    expect(hookMissingId.result.current.actions.decisionFor({ action: 'bookmark' })).toEqual({
      allowed: true,
      reason: 'verify'
    });

    await act(async () => {
      await hookMissingId.result.current.actions.bookmarkOnDiscourseSite();
    });
    expect(mockRunLinuxDoAction).not.toHaveBeenCalled();
    expect(getTopic).toHaveBeenCalledTimes(1);
    expect(appQueryClient.getQueryData<TopicDetail>(missingIdKey)).toMatchObject({
      bookmarked: true,
      bookmarkId: undefined
    });

    await act(async () => {
      await hookMissingId.result.current.actions.bookmarkOnDiscourseSite();
    });
    expect(mockRunLinuxDoAction).not.toHaveBeenCalled();
    expect(getTopic).toHaveBeenCalledTimes(2);
    expect(appQueryClient.getQueryData<TopicDetail>(missingIdKey)).toMatchObject({
      bookmarked: true,
      bookmarkId: 777
    });
    expect(notify).toHaveBeenCalledWith('已核对原站收藏状态');
  });

  it('enforces cached category warden_min_post_length before dispatching a linux.do reply (P3-LD-2)', async () => {
    await getLinuxDoCategories({
      linuxDoAccess: { categoryCacheScope: `authenticated:${initialForumSessionEpochs.linuxdo}` },
      fetcher: async () =>
        Response.json({
          categories: [{ id: 4, name: '技术', custom_fields: { warden_min_post_length: '12' } }]
        })
    });
    const linuxDoTopic = detailFor('linuxdo', {
      categoryId: '4',
      canCreatePost: true,
      isPrivateMessage: false
    });
    seedTopicCache(linuxDoTopic);
    const notify = jest.fn();
    mockRunLinuxDoAction.mockClear();
    const hook = await renderActions({ topicDetail: linuxDoTopic, notify });
    await act(async () => {
      hook.result.current.topicSession.commands.composer.changeContent('太短了');
    });
    await act(async () => {
      await hook.result.current.actions.submitReply();
    });
    expect(notify).toHaveBeenCalledWith('此版块回复至少需要 12 个字符');
    expect(mockRunLinuxDoAction).not.toHaveBeenCalled();
    expect(hook.result.current.topicSession.state.replyContent).toBe('太短了');
  });

  it('finishes the diagnostic trace with blocked/busy when a reply media upload is already active', async () => {
    const events = captureDiagnosticEvents();
    const upload = Promise.withResolvers<Record<string, unknown>>();
    mockRunLinuxDoAction.mockImplementationOnce(async () => upload.promise);
    mockGetDocument.mockResolvedValueOnce({
      canceled: false,
      assets: [{ uri: 'file:///cache/test.png', name: 'test.png', mimeType: 'image/png', size: 128, lastModified: 0 }]
    });
    const linuxDoDetail = detailFor('linuxdo', { canCreatePost: true, polls: [] });
    seedTopicCache(linuxDoDetail);
    const hook = await renderActions({ topicDetail: linuxDoDetail });
    let pending!: Promise<unknown>;
    await act(async () => {
      pending = hook.result.current.actions.uploadReplyImageMarkup();
      await Promise.resolve();
    });
    await waitFor(() => expect(mockRunLinuxDoAction).toHaveBeenCalledTimes(1));

    await act(async () => {
      await expect(hook.result.current.actions.uploadReplyImageMarkup()).resolves.toBeUndefined();
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        area: 'reply',
        operation: 'image-upload',
        phase: 'finish',
        outcome: 'blocked',
        source: 'linuxdo',
        reason: 'busy'
      })
    );

    await act(async () => {
      upload.resolve({ short_url: 'upload://busy-test.png' });
      await pending;
    });
    expect(mockGetDocument).toHaveBeenCalledTimes(1);
    expect(hook.result.current.actions.replyImageUploading).toBe(false);
  });

  it('notifies the user when a reply image upload resolves an empty image URL', async () => {
    const events = captureDiagnosticEvents();
    mockCurrentNodeImageGeneration.mockReturnValue(1);
    mockUploadNodeSeekReplyImage.mockResolvedValueOnce('');
    mockGetDocument.mockResolvedValueOnce({
      canceled: false,
      assets: [{ uri: 'file:///cache/empty.png', name: 'empty.png', mimeType: 'image/png', size: 128, lastModified: 0 }]
    });
    const notify = jest.fn();
    seedTopicCache();
    const hook = await renderActions({
      ensureNodeImageApiKey: jest.fn(async () => 'valid-key'),
      notify
    });

    await act(async () => {
      await expect(hook.result.current.actions.uploadReplyImageMarkup()).resolves.toBeUndefined();
    });

    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith('图片上传结果不正确');
    expect(events).toContainEqual(
      expect.objectContaining({
        area: 'reply',
        operation: 'image-upload',
        phase: 'finish',
        outcome: 'failure',
        source: 'nodeseek',
        reason: 'invalid_response'
      })
    );
  });

  it('reports Yaohuo session expiration on HTTP 401 in searchReplyMentions without expiring on login HTML or stale tickets', async () => {
    const onSessionExpired = jest.fn();
    const deferred = Promise.withResolvers<Response>();
    const fetcher = jest
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ success: false, error: '请先登录' }, { status: 401 }))
      .mockResolvedValueOnce(
        new Response('<title>访问验证</title>', { status: 200, headers: { 'content-type': 'text/html' } })
      )
      .mockImplementationOnce(async () => deferred.promise);
    const yaohuoDetail = detailFor('yaohuo', { categoryId: '177', polls: [] });
    const sessionEpochs = { ...initialForumSessionEpochs, yaohuo: 3 };
    const hook = await renderActions({
      fetcher,
      onSessionExpired,
      sessionEpochs,
      topicDetail: yaohuoDetail
    });

    await act(async () => {
      await expect(hook.result.current.actions.searchReplyMentions('alice')).rejects.toMatchObject({
        status: 401,
        reason: 'http-401'
      });
    });
    expect(onSessionExpired).toHaveBeenCalledTimes(1);
    expect(onSessionExpired).toHaveBeenCalledWith('yaohuo', 3);

    await act(async () => {
      await expect(hook.result.current.actions.searchReplyMentions('alice')).rejects.toMatchObject({
        source: 'yaohuo',
        loginRequired: true
      });
    });
    expect(onSessionExpired).toHaveBeenCalledTimes(1);

    let stalePending!: Promise<unknown>;
    await act(async () => {
      stalePending = hook.result.current.actions.searchReplyMentions('alice');
      await Promise.resolve();
    });
    await hook.rerender({
      sessionEpochs: { ...initialForumSessionEpochs, yaohuo: 4 }
    });
    await act(async () => {
      deferred.resolve(Response.json({ success: false, error: '请先登录' }, { status: 401 }));
      await expect(stalePending).rejects.toMatchObject({ status: 401, reason: 'http-401' });
    });
    expect(onSessionExpired).toHaveBeenCalledTimes(1);
  });

  it('preserves the Yaohuo login hint and uncertain lock on a held 302 login redirect for a file reply', async () => {
    const notify = jest.fn();
    jest.spyOn(replyAttachmentFiles, 'assertReplyAttachmentFiles').mockImplementation(() => {});
    mockRunYaohuoAction.mockImplementation(runYaohuoActionActual);
    const htmlWithUrl = (body: string, url: string, status = 200, headers: Record<string, string> = {}) => {
      const response = new Response(body, {
        status,
        headers: { 'content-type': 'text/html', ...headers }
      });
      Object.defineProperty(response, 'url', { value: url, configurable: true });
      return response;
    };
    const fetcher = jest.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (init?.method === 'POST') {
        prepareRequestToSend(init);
        return htmlWithUrl('', url, 302, { location: '/waplogin.aspx?siteid=1000' });
      }
      if (url.endsWith('/bbs-42.html')) {
        return htmlWithUrl(
          `<form action="/bbs/book_re.aspx" method="post">
            <input name="id" value="42" type="hidden" />
            <input name="classid" value="177" type="hidden" />
            <textarea name="content"></textarea>
          </form>
          <a href="/bbs/book_re_addfile.aspx?action=class&amp;siteid=1000&amp;id=42">文件回复</a>`,
          url
        );
      }
      return htmlWithUrl(
        `<form id="uploadForm" name="f" action="/bbs/book_re_addfile.aspx" method="post" enctype="multipart/form-data">
          <input type="hidden" name="action" value="gomod">
          <input type="hidden" name="classid" value="177">
          <input type="hidden" name="siteid" value="1000">
          <input type="hidden" name="lpage" value="1">
          <input type="hidden" name="id" value="42">
          <input type="hidden" name="request_id" value="fresh-request">
          <input type="hidden" name="__CSRFToken" value="fresh-file-token">
          <select name="face"><option value="">无表情</option></select>
          <textarea name="book_content" required></textarea>
          <input id="multiFileSelect" type="file" accept=".txt" multiple>
          <input type="hidden" name="num" value="1">
        </form>`,
        url
      );
    });
    const alert = jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
      buttons?.find((button) => button.style === 'cancel')?.onPress?.();
    });
    const yaohuoDetail = detailFor('yaohuo', { categoryId: '177', polls: [] });
    const hook = await renderActions({ fetcher, notify, topicDetail: yaohuoDetail });
    await act(() => {
      const editor = hook.result.current.topicSession.commands.composer;
      editor.changeContent('带附件回复内容');
      editor.changeFiles([{ uri: 'file:///selected.txt', name: 'selected.txt', size: 4, mimeType: 'text/plain' }]);
    });

    await act(() => hook.result.current.actions.submitReply());
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('登录或访问验证页'));
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('回复可能已发送'));
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);

    await act(() => hook.result.current.actions.submitReply());
    expect(alert).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
  });

  it('preserves a prior uncertain Linux.do reply upload lock after a later HTTP 422 explicit rejection', async () => {
    mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
    mockGetDocument.mockResolvedValue({
      canceled: false,
      assets: [{ uri: 'file:///cache/test.png', name: 'test.png', mimeType: 'image/png', size: 128, lastModified: 0 }]
    });
    let uploadPosts = 0;
    const fetcher = jest.fn<typeof fetch>(async (url, init) => {
      prepareRequestToSend(init);
      if (new URL(String(url)).pathname === '/session/csrf') return Response.json({ csrf: 'csrf' });
      expect(new URL(String(url)).pathname).toBe('/uploads.json');
      uploadPosts += 1;
      if (uploadPosts === 1) return Response.json({ errors: ['服务暂时不可用'] }, { status: 503 });
      return Response.json({ errors: ['该文件类型不允许上传'] }, { status: 422 });
    });
    const notify = jest.fn();
    const alert = jest
      .spyOn(Alert, 'alert')
      .mockImplementationOnce((_title, _message, buttons) => {
        buttons?.find((button) => button.text === '已核对，重新上传')?.onPress?.();
      })
      .mockImplementationOnce((_title, _message, buttons) => {
        buttons?.find((button) => button.style === 'cancel')?.onPress?.();
      });
    const topic = detailFor('linuxdo', { canCreatePost: true });
    seedTopicCache(topic);
    const hook = await renderActions({ topicDetail: topic, fetcher, notify });

    await act(() => hook.result.current.actions.uploadReplyImageMarkup());
    expect(uploadPosts).toBe(1);
    expect(hook.result.current.actions.replyUploadUncertain).toBe(true);

    await act(() => hook.result.current.actions.uploadReplyImageMarkup());
    expect(alert).toHaveBeenCalledTimes(1);
    expect(uploadPosts).toBe(2);
    expect(notify).toHaveBeenCalledWith('该文件类型不允许上传');
    expect(hook.result.current.actions.replyUploadUncertain).toBe(true);

    await act(() => hook.result.current.actions.uploadReplyImageMarkup());
    expect(alert).toHaveBeenCalledTimes(2);
    expect(uploadPosts).toBe(2);
  });
});
