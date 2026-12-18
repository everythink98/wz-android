import { jsonTextResponse } from '../../helpers/jsonResponse';
import type { DiagnosticEvent } from '@/platform/diagnostics/diagnosticPolicy';
import { projectTestAccountSessions, testAccountUser, createSiteSessionStates } from '../../helpers/accountSessions';
import { testPostInteractionReads } from '../topicInteractionFixture';
import { afterEach, beforeEach, expect, jest } from '@jest/globals';
import { AppDialog } from '@/ui/controls/appDialog';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { act, renderHook as renderNativeHook } from '@testing-library/react-native';
import { waitForState, actAndWait } from '../../helpers/actAndWait';
import * as DocumentPicker from 'expo-document-picker';
import type { DatabaseSync } from 'node:sqlite';
import { fetchNodeSeekVoteInfo, runNodeSeekAction } from '@/sources/nodeseek/actionClient';
import { runYaohuoAction } from '@/sources/yaohuo/actionClient';
import { runLinuxDoAction } from '@/sources/linuxdo/actionClient';
import { mockUploadReceipt } from '../../helpers/uploadReceipt';
import { useTopicActionsController } from '@/features/topic/actions/useTopicActionsController';
import { useTopicSessionController } from '@/features/topic/useTopicSessionController';
import { appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import { initialForumSessionEpochs, type ForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { currentNodeImageApiKeyGeneration } from '@/platform/storage/nodeImageCredentials';
import { uploadNodeSeekReplyImage } from '@/sources/nodeimage/upload';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
import { type SiteSessionStates, type SiteSessionViewModels } from '@/domain/session/siteSessionState';
import type { Reply, Source, TopicDetail, TopicPoll } from '@/domain/forum/models';
import { QueryObserver, type QueryKey } from '@tanstack/react-query';
import {
  nodeSeekPendingPollToken,
  normalizePendingNodeSeekPoll,
  type ComposerSnapshot
} from '@/domain/forum/structuredComposer';
import { type WritableSessionTicket } from '@/domain/session/writableSessionGate';
import { prepareRequestToSend } from '@/platform/network/request';
import { QueryTestWrapper } from '../QueryTestWrapper';
import type { NetworkProxyState } from '@/platform/network/networkProxy';
import { testForumUser } from '../../helpers/topicFixtures';

let mockPollDatabase: DatabaseSync | undefined;

export const mockPollSql = { failure: '' };

jest.mock('expo-sqlite', () => ({
  openDatabaseAsync: async () => {
    const { DatabaseSync } = jest.requireActual<typeof import('node:sqlite')>('node:sqlite');
    const db = (mockPollDatabase ??= new DatabaseSync(':memory:'));
    return require('../../helpers/fileBackedSqlite').wrapSqliteDatabaseSync(db, {
      beforeStatement: (sql: string) => {
        if (mockPollSql.failure && sql.includes(mockPollSql.failure)) {
          mockPollSql.failure = '';
          throw new Error('storage unavailable');
        }
      },
      onClose: () => undefined
    });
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

export const mockLoadProxy = jest.fn<() => Promise<NetworkProxyState>>();

jest.mock('@/platform/network/networkProxy', () => ({
  ...jest.requireActual<typeof import('@/platform/network/networkProxy')>('@/platform/network/networkProxy'),
  loadNetworkProxyState: () => mockLoadProxy(),
  applyNetworkProxy: async () => ({ ok: true })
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

export const mockGetDocument = jest.mocked(DocumentPicker.getDocumentAsync);

export const mockUploadNodeSeekReplyImage = jest.mocked(uploadNodeSeekReplyImage);

export const mockCurrentNodeImageGeneration = jest.mocked(currentNodeImageApiKeyGeneration);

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

export function pickedFileResult(
  overrides: Partial<DocumentPicker.DocumentPickerAsset> = {}
): DocumentPicker.DocumentPickerResult {
  return {
    canceled: false,
    assets: [
      {
        uri: 'file:///cache/test.png',
        name: 'test.png',
        mimeType: 'image/png',
        size: 128,
        lastModified: 0,
        ...overrides
      }
    ]
  };
}

export function mockNextPngPick(overrides?: Partial<DocumentPicker.DocumentPickerAsset>) {
  mockGetDocument.mockResolvedValueOnce(pickedFileResult(overrides));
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
  isRouteFocused,
  sessionEpochs = initialForumSessionEpochs,
  openLogin = jest.fn(),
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
  openLogin?: (site: ActionSource, message?: string) => void;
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

export type RenderActionsOptions = Parameters<typeof renderActions>[0];

export type ActionsHook = Awaited<ReturnType<typeof renderActions>>;

export async function seedAndRender(options: RenderActionsOptions = {}) {
  const topicDetail = options.topicDetail ?? detail;
  const topicReplies = options.topicReplies ?? [];
  const cache = seedTopicCache(
    topicDetail,
    topicReplies,
    options.sessionEpochs ?? initialForumSessionEpochs,
    options.readPlanScope ?? ''
  );
  const hook = await renderActions(options);
  return { hook, ...cache };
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

export function setupTopicActions() {
  beforeEach(async () => {
    mockPollSql.failure = '';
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
    await actAndWait(() => new Promise((resolve) => setTimeout(resolve, 0)));
    setDiagnosticWriter(null);
    jest.restoreAllMocks();
  });
}
