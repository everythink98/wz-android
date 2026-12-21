import { queryPlan, testReadAccess } from '../../helpers/readPlans';
import { jsonTextResponse } from '../../helpers/jsonResponse';
import type { DiagnosticEvent } from '@/platform/diagnostics/diagnosticPolicy';
import { projectTestAccountSessions, testAccountUser, createSiteSessionStates } from '../../helpers/accountSessions';
import { testPostInteractionReads } from '../topicInteractionFixture';
import { afterEach, beforeEach, expect, jest } from '@jest/globals';
import { AppDialog } from '@/ui/controls/appDialog';

import { act, renderHook as renderNativeHook } from '@testing-library/react-native';
import { waitForState, actAndWait } from '../../helpers/actAndWait';

import { fetchNodeSeekVoteInfo, runNodeSeekAction } from '@/sources/nodeseek/actionClient';
import { runYaohuoAction } from '@/sources/yaohuo/actionClient';
import { runLinuxDoAction } from '@/sources/linuxdo/actionClient';
import { mockUploadReceipt } from '../../helpers/uploadReceipt';
import type { TopicActionsRuntime } from '@/features/topic/actions/topicActionRuntime';
import { useTopicActionsController } from '@/features/topic/actions/useTopicActionsController';
import { useTopicSessionController } from '@/features/topic/useTopicSessionController';
import { appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import { initialForumSessionEpochs, type ForumSessionEpochs } from '@/platform/query/sessionEpochs';

import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
import { type SiteSessionStates, type SiteSessionViewModels } from '@/domain/session/siteSessionState';
import type { Reply, Source, TopicDetail, TopicPoll } from '@/domain/forum/models';
import { QueryObserver, type QueryKey } from '@tanstack/react-query';
import {
  nodeSeekPendingPollToken,
  normalizePendingNodeSeekPoll,
  type ComposerSnapshot
} from '@/domain/forum/structuredComposer';
import { prepareRequestToSend } from '@/platform/network/request';
import { QueryTestWrapper } from '../QueryTestWrapper';

import { testForumUser } from '../../helpers/topicFixtures';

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

jest.mock('@/platform/network/managedCookies', () => ({
  readManagedCookieHeader: jest.fn(async () => ({
    status: 'ok',
    header: 'sidyaohuo=test'
  }))
}));

export const mockRunNodeSeekAction = jest.mocked(runNodeSeekAction);

export const runNodeSeekActionActual = jest.requireActual<typeof import('@/sources/nodeseek/actionClient')>(
  '@/sources/nodeseek/actionClient'
).runNodeSeekAction;

export const mockFetchNodeSeekVoteInfo = jest.mocked(fetchNodeSeekVoteInfo);

export const mockRunYaohuoAction = jest.mocked(runYaohuoAction);

export const runYaohuoActionActual = jest.requireActual<typeof import('@/sources/yaohuo/actionClient')>(
  '@/sources/yaohuo/actionClient'
).runYaohuoAction;

export const mockRunLinuxDoAction = jest.mocked(runLinuxDoAction);

export const runLinuxDoActionActual = jest.requireActual<typeof import('@/sources/linuxdo/actionClient')>(
  '@/sources/linuxdo/actionClient'
).runLinuxDoAction;

export const poll: TopicPoll = {
  id: '81',
  title: 'Choose',
  options: [
    { id: '1', label: 'One', count: 2 },
    { id: '2', label: 'Two', count: 3 }
  ]
};

export const ownedNodeSeekPoll: TopicPoll = { ...poll, ownerId: '7' };

export const detail: TopicDetail = {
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

export const editableReply: Reply = {
  author: 'alice',
  canEdit: true,
  commentId: 101,
  contentHtml: '<p>old</p>',
  contentMarkdown: 'old',
  createdAt: '2026-07-20T00:01:00.000Z',
  floor: 2
};

export const discourseReplyPost = { id: 121, post_number: 21, topic_id: 42 };

export type ActionSource = Exclude<Source, 'v2ex'>;

export function loggedInStates(source: ActionSource = 'nodeseek') {
  const states = createSiteSessionStates();
  return createSiteSessionStates({
    [source]: { ...states[source], status: 'logged-in' as const, currentUser: testAccountUser(source) }
  } as Partial<SiteSessionStates>);
}

export function nodeSeekLoggedInViewModels() {
  const states = loggedInStates('nodeseek');
  states.nodeseek = {
    ...states.nodeseek,
    currentUser: testForumUser('nodeseek', '7', 'payer')
  };
  return projectTestAccountSessions(states);
}

export function plainSnapshot(markdown: string): ComposerSnapshot {
  return { revision: 1, markdown, mode: 'rich', isEmpty: false, validationIssues: [], pendingNodeSeekPolls: [] };
}

export function snapshotWithNodeSeekPoll(localId: string): ComposerSnapshot {
  const poll = normalizePendingNodeSeekPoll({
    localId,
    title: '测试投票',
    multiple: false,
    isPublic: true,
    options: ['A', 'B']
  });
  return { ...plainSnapshot(`正文前\n\n${nodeSeekPendingPollToken(localId)}\n\n正文后`), pendingNodeSeekPolls: [poll] };
}

export function mockAlertPress(text: string) {
  return jest.spyOn(AppDialog, 'show').mockImplementation((_title, _message, buttons) => {
    buttons?.find((button) => button.text === text)?.onPress?.();
  });
}

export function mockAlertCancel() {
  return jest.spyOn(AppDialog, 'show').mockImplementation((_title, _message, buttons) => {
    buttons?.find((button) => button.style === 'cancel')?.onPress?.();
  });
}

export function captureAlert() {
  const spy = jest.spyOn(AppDialog, 'show').mockImplementation(() => undefined);
  const buttons = (callIndex = -1) => spy.mock.calls.at(callIndex)?.[2] || [];
  return {
    spy,
    buttons,
    button: (match: { text?: string; style?: string }, callIndex = -1) =>
      buttons(callIndex).find((button) => (match.text ? button.text === match.text : button.style === match.style))
        ?.onPress,
    dismiss: (callIndex = -1) => spy.mock.calls.at(callIndex)?.[3]?.onDismiss
  };
}

export function epochsWith(patch: Partial<ForumSessionEpochs>): ForumSessionEpochs {
  return { ...initialForumSessionEpochs, ...patch };
}

export function preparedFetcher(
  onRequest: (input: RequestInfo | URL, init?: RequestInit) => Response | Promise<Response>
) {
  return jest.fn<typeof fetch>(async (input, init) => {
    prepareRequestToSend(init);
    return onRequest(input, init);
  });
}

export const nodeSeekActionPaths = () => mockRunNodeSeekAction.mock.calls.map(([call]) => call.request.path);

export function linuxDoCsrfFetcher(
  onRequest: (input: RequestInfo | URL, init?: RequestInit) => Response | Promise<Response>,
  { prepare = true, csrf = 'fixture' }: { prepare?: boolean; csrf?: string } = {}
) {
  mockRunLinuxDoAction.mockImplementation(runLinuxDoActionActual);
  return jest.fn<typeof fetch>(async (input, init) => {
    if (prepare) prepareRequestToSend(init);
    if (String(input).endsWith('/session/csrf')) return jsonTextResponse({ csrf });
    return onRequest(input, init);
  });
}

export const cachedTopic = (key: QueryKey) => appQueryClient.getQueryData<TopicDetail>(key);

export const cachedReplyItems = (key: QueryKey) =>
  appQueryClient.getQueryData<{ pages: { items: Reply[] }[] }>(key)?.pages[0]?.items;

export const cachedFirstReply = (key: QueryKey) => cachedReplyItems(key)?.[0];

export const fetchCallsByMethod = (fetcher: jest.Mock<typeof fetch>, method: string) =>
  fetcher.mock.calls.filter(([, init]) => init?.method === method);

export const fetchPathnames = (fetcher: jest.Mock<typeof fetch>) =>
  fetcher.mock.calls.map(([input]) => new URL(String(input)).pathname);

export function detailFor(source: ActionSource, patch: Partial<TopicDetail> = {}): TopicDetail {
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

export async function renderActions({
  active = true,
  sessionEpochs = initialForumSessionEpochs,
  openLogin = jest.fn(),
  showLinuxDoVerification = jest.fn(),
  ensureNodeImageApiKey = jest.fn(async () => null),
  ensureWritableSession,
  fetcher = jest.fn(async () => new Response('{}')),
  isWritableSessionTicketCurrent,
  notify = jest.fn(),
  onSessionExpired = jest.fn(),
  requestAccountRecheck = jest.fn<TopicActionsRuntime['requestAccountRecheck']>(),
  readPlanScope = '',
  refreshTopicReplies = jest.fn(async () => 'completed' as const),
  refreshWholeTopic = jest.fn(async () => 'completed' as const),
  siteSessionViewModels,
  siteSessionStates,
  topicDetail = detail,
  topicReplies = [],
  interactionReads = {},
  ...runtime
}: Partial<Omit<TopicActionsRuntime, 'topicDetail' | 'readGateway' | 'topicSession'>> & {
  readPlanScope?: string;
  siteSessionStates?: SiteSessionStates;
  topicDetail?: TopicDetail;
  interactionReads?: Partial<ReturnType<typeof testPostInteractionReads>>;
} = {}) {
  return renderNativeHook(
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
        isRouteFocused: () => props.active ?? active,
        active: props.active ?? active,
        sessionEpochs: props.sessionEpochs,
        linuxDoUserAgent: () => 'safe-agent',
        openLogin,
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
        ...runtime,
        notify,
        onSessionExpired,
        requestAccountRecheck,
        readGateway: {
          ...testPostInteractionReads(),
          ...interactionReads,
          ...testReadAccess((source, operation) =>
            queryPlan(source, operation, readPlanScope, source === 'v2ex' ? 0 : props.sessionEpochs[source])
          )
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
}

export type RenderActionsOptions = Parameters<typeof renderActions>[0];

export type ActionsHook = Awaited<ReturnType<typeof renderActions>>;

export async function renderReplyActions(options: RenderActionsOptions = {}) {
  const hook = await renderActions(options);
  await act(() => hook.result.current.topicSession.commands.composer.toggle(true));
  return hook;
}

export function seedAndRenderReply(options: RenderActionsOptions = {}) {
  return seedAndRender(options, renderReplyActions);
}

export async function seedAndRender(options: RenderActionsOptions = {}, render = renderActions) {
  const topicDetail = options.topicDetail ?? detail;
  const topicReplies = options.topicReplies ?? [];
  const cache = seedTopicCache(
    topicDetail,
    topicReplies,
    options.sessionEpochs ?? initialForumSessionEpochs,
    options.readPlanScope ?? ''
  );
  return { hook: await render(options), ...cache };
}

export function rerenderActive(hook: ActionsHook, active: boolean) {
  return hook.rerender({ active, sessionEpochs: initialForumSessionEpochs });
}

export function changeReplyDraft(hook: ActionsHook, content: string) {
  return act(async () => {
    hook.result.current.topicSession.commands.composer.changeContent(content);
  });
}

export function editReplyDraft(hook: ActionsHook, reply: Reply, content: string) {
  return act(async () => {
    await hook.result.current.actions.editReply(reply);
    hook.result.current.topicSession.commands.composer.changeContent(content);
  });
}

export function submitReplyDraft(hook: ActionsHook, snapshot?: ComposerSnapshot) {
  return actAndWait(() => hook.result.current.actions.submitReply(snapshot));
}

export function expectLikeVerification(hook: ActionsHook, target: Reply | TopicDetail, interaction?: 'upvote') {
  return waitForState(() =>
    expect(hook.result.current.actions.decisionFor({ action: 'like', target, interaction })).toEqual({
      allowed: true,
      reason: 'verify'
    })
  );
}

export function seedTopicCache(
  topicDetail: TopicDetail = detail,
  topicReplies: Reply[] = [],
  scope = initialForumSessionEpochs,
  readPlanScope = ''
) {
  const detailKey = forumQueryKeys.topic(
    queryPlan(
      topicDetail.source,
      'topic',
      readPlanScope,
      topicDetail.source === 'v2ex' ? 0 : scope[topicDetail.source]
    ),
    topicDetail.id,
    topicDetail.isPrivateMessage
  );
  const repliesKey = forumQueryKeys.replies(detailKey, 'oldest', readPlanScope);
  appQueryClient.setQueryData(detailKey, topicDetail);
  appQueryClient.setQueryData(repliesKey, {
    pages: [{ items: topicReplies, hasMore: false, nextPage: null }],
    pageParams: [null]
  });
  return { detailKey, repliesKey };
}

export function observeWriteCaches(...keys: QueryKey[]) {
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

export function expectConfirmedStaleWrite(
  events: DiagnosticEvent[],
  area: DiagnosticEvent['area'],
  operation: DiagnosticEvent['operation']
) {
  const finishes = events.filter(
    (event) => event.area === area && event.operation === operation && event.phase === 'finish'
  );
  expect(finishes).toEqual([expect.objectContaining({ outcome: 'stale', reason: 'stale', serverConfirmed: true })]);
}

export function setupTopicActions(...sites: ActionSource[]) {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRunNodeSeekAction.mockReset();
    if (sites.includes('nodeseek'))
      mockRunNodeSeekAction.mockImplementation(async ({ request }) => {
        if (/collection/.test(request.path)) return { success: true, message: 'added', postCollectionCount: 1 };
        return { success: true };
      });
    mockFetchNodeSeekVoteInfo.mockReset();
    mockRunYaohuoAction.mockReset();
    if (sites.includes('yaohuo')) mockRunYaohuoAction.mockResolvedValue({ status: 'confirmed', message: '操作已提交' });
    mockRunLinuxDoAction.mockReset();
    if (sites.includes('linuxdo'))
      mockRunLinuxDoAction.mockImplementation((options) => {
        const path = options.request.path;
        if (path === '/posts.json' && options.request.method === 'POST') return Promise.resolve(discourseReplyPost);
        return path === '/site.json' || path === '/session/current.json' || path.startsWith('/discourse_templates')
          ? runLinuxDoActionActual(options)
          : Promise.resolve({ success: true });
      });
  });

  afterEach(async () => {
    await actAndWait(() => new Promise((resolve) => setTimeout(resolve, 0)));
    setDiagnosticWriter(null);
    jest.restoreAllMocks();
  });
}
