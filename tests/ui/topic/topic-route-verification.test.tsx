import { runInNewContext } from 'node:vm';
import { authenticatedMediaLanes } from '../../helpers/media';
import { testAccountNavigation } from '../account/testAccountNavigation';
import { plansFor } from '../../helpers/readPlans';
import { cdkReadyMessages, linuxDoWebViewMessage } from '../../helpers/linuxDoWebViewMessage';
import { settleLocalIdentityRestore } from '../settleLocalIdentityRestore';
import type { ComponentProps } from 'react';
import { Linking, Pressable, Text } from 'react-native';
import { NavigationContainer, createNavigationContainerRef } from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import * as WebBrowser from 'expo-web-browser';
import * as DocumentPicker from 'expo-document-picker';
import { AppDialog } from '@/ui/controls/appDialog';
import { TopicRoute } from '@/features/topic/TopicRoute';
import { TopicRouteRuntimeProvider, type TopicRouteRuntimeValue } from '@/features/topic/TopicRouteRuntime';
import type { TopicScreen } from '@/features/topic/TopicScreen';
import { refreshEditedTopic } from '@/features/topic-composer/refreshEditedTopic';
import { useAccountRuntime } from '@/features/account/useAccountRuntime';
import {
  linuxDoSnapshot,
  confirmFixtureAccounts,
  switchLinuxDoAccount,
  systemProxy
} from '../account/loginRuntimeFixture';
import { createAccountSurfaceOpener } from '@/features/account/openAccountSurface';
import * as SecureStore from 'expo-secure-store';
import { savePendingAccountMigrations, saveAccountSessionSnapshot } from '@/platform/storage/accountSessionStore';
import { createEmptyReaderState } from '@/domain/reader/readerRecordState';
import { saveLocalImageFileToLibrary } from '@/platform/media/imageSave';
import { ForumSessionEpochProvider } from '@/platform/media/mediaSessionEpoch';
import { captureLongTopicImage } from '@/platform/media/topicShareCapture';
import { setLinuxDoCookieResponseBarrier } from '@/platform/network/managedCookies';
import { appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import type { Fetcher } from '@/platform/network/request';
import type { RootStackParamList } from '@/ui/navigation/appRouteTypes';
import type { Topic, TopicDetail, UserReference } from '@/domain/forum/models';
import { topicQuotedPostInstanceKey } from '@/domain/forum/quotedPosts';
import { resolveForumReadPlan } from '@/domain/forum/readPlan';
import { prepareTopicContent } from '@/domain/forum/topicContentSplit';
import type { ReadGateway } from '@/sources/readGateway';
import { notificationAdapters } from '@/sources/notificationAdapters';
import type { RequestReadVerification } from '@/forum/readRecovery';
import { QueryTestWrapper } from '../QueryTestWrapper';
import { act, fireEvent, render, waitFor } from '../render';
import { actStart, actAndWait, actResolveAndWait } from '../../helpers/actAndWait';
import { mockUploadReceipt } from '../../helpers/uploadReceipt';
import { jsonTextResponse, withResponseUrl } from '../../helpers/jsonResponse';
import { createTestTopic, testForumUser } from '../../helpers/topicFixtures';
import { privateConversationMessage } from '../../helpers/notificationFixtures';
import { acceptSubmission, nonEmptyRichSnapshot } from './replySnapshot';

let mockStallHiddenRead = false;
const mockTopicScreenMount = jest.fn();
const mockVerificationInjectJavaScript = jest.fn();
let mockTopicScreenProps: ComponentProps<typeof TopicScreen> | undefined;

// Presentation and native WebView are boundaries; Route, Account, gateway and Query owners are real.
jest.mock('@/features/topic/TopicScreen', () => {
  const React = require('react');
  const { Text, Pressable } = require('react-native');
  return {
    TopicScreen: (props: ComponentProps<typeof TopicScreen>) => {
      mockTopicScreenProps = props;
      React.useEffect(() => {
        mockTopicScreenMount();
      }, []);
      return (
        <>
          <Text accessibilityLabel={props.article.error?.message} accessibilityState={{ busy: props.article.busy }}>
            {props.article.error ? 'topic-error' : props.article.topic?.title || 'topic-pending'}
          </Text>
          {props.read.verifyOpening && (
            <Pressable onPress={props.read.verifyOpening}>
              <Text>去验证</Text>
            </Pressable>
          )}
          <Pressable onPress={props.chrome.openReadingSettings}>
            <Text>离开详情</Text>
          </Pressable>
        </>
      );
    }
  };
});
jest.mock('@/ui/media/ImagePreviewModal', () => ({ ImagePreviewModal: () => null }));
jest.mock('expo-document-picker', () => ({ getDocumentAsync: jest.fn() }));
jest.mock('@/platform/media/boundedUploadImage', () => ({
  prepareBoundedUploadImage: async (file: unknown) => ({ file, cleanup: () => undefined }),
  validateUploadArtifact: () => 128
}));
jest.mock('@/platform/media/topicShareCapture', () => ({ captureLongTopicImage: jest.fn() }));
jest.mock('@/platform/media/imageSave', () => ({
  ...jest.requireActual('@/platform/media/imageSave'),
  saveLocalImageFileToLibrary: jest.fn(async () => undefined)
}));
jest.mock('expo-media-library', () => ({ requestPermissionsAsync: jest.fn(), saveToLibraryAsync: jest.fn() }));
jest.mock('react-native-safe-area-context', () => require('react-native-safe-area-context/jest/mock').default);
jest.mock('react-native-webview', () =>
  require('../webViewMock').createWebViewMock({
    handle: () => ({ stopLoading: jest.fn(), injectJavaScript: mockVerificationInjectJavaScript }),
    onMount: (props: {
      onError?: (event: { nativeEvent: { description: string } }) => void;
      source?: { uri?: string };
    }) => {
      if (!mockStallHiddenRead && /\/t\/42(?:\/\d+)?\.json/.test(props.source?.uri ?? ''))
        props.onError?.({ nativeEvent: { description: 'Fixture hidden browser unavailable' } });
    },
    testID: 'verification-webview'
  })
);
jest.mock('@/platform/network/managedCookies', () => ({
  ...jest.requireActual('@/platform/network/managedCookies'),
  setLinuxDoCookieResponseBarrier: jest.fn(async () => undefined),
  readManagedCookieHeader: jest.fn(async () => ({ status: 'ok', header: '_t=fixture-auth; _rt=fixture-runtime' }))
}));

const Stack = createNativeStackNavigator<RootStackParamList>();
const topic = createTestTopic('linuxdo', '42', { title: 'Fixture topic', createdAt: '2026-05-20T00:00:00.000Z' });
// Existing discourse.test.ts response shape; challenge is explicit fault injection.
const body = {
  id: 42,
  title: 'Recovered topic',
  slug: 'linux-detail-topic',
  created_at: topic.createdAt,
  posts_count: 1,
  details: { can_create_post: true },
  post_stream: {
    posts: [{ id: 100, post_number: 1, username: 'alice', cooked: '<p>body</p>', created_at: topic.createdAt }]
  }
};
beforeEach(() => {
  mockTopicScreenProps = undefined;
  jest
    .spyOn(SecureStore, 'getItemAsync')
    .mockImplementation(async (key) => (key.endsWith('-user-agent') ? 'Saved fixture browser UA' : null));
});
afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

async function mount(
  readTopic?: Fetcher,
  nodeSeek?: {
    topic: Topic;
    gateway: Pick<ReadGateway, 'getTopic' | 'getReadPlan'>;
    verify: RequestReadVerification;
  },
  readInteraction?: Fetcher,
  initialEntry?: RootStackParamList['Topic'],
  initialAccount: 'confirmed' | 'restored' = 'confirmed'
) {
  const navigationRef = createNavigationContainerRef<RootStackParamList>();
  const readerCommit = jest.fn<void, Parameters<TopicRouteRuntimeValue['reader']['commit']>>();
  // The stored account only supplies an identity to check, including after a pending handoff.
  await saveAccountSessionSnapshot(linuxDoSnapshot(), { isCurrent: () => true, completeHandoff: true });
  await savePendingAccountMigrations([]);
  let challenged = true;
  const requests: string[] = [];
  const fetcher: Fetcher = async (url, init) => {
    requests.push(url);
    if (url === 'https://linux.do/cdn-cgi/trace') return new Response('ip=192.0.2.17\nhttp=h2\n');
    if (
      readInteraction &&
      (url === 'https://linux.do/latest' ||
        url === 'https://linux.do/site.json' ||
        url === 'https://linux.do/session/current.json' ||
        url === 'https://linux.do/session/csrf' ||
        url.startsWith('https://linux.do/discourse-reactions/posts/') ||
        /^https:\/\/linux\.do\/(?:posts\/\d+|uploads)\.json$/.test(url))
    )
      return readInteraction(url, init);
    if (/\/t\/\d+(?:\/\d+)?(?:\.json|\/posts\.json)/.test(url) && readTopic) return readTopic(url, init);
    if (url.includes('/t/42.json'))
      return challenged
        ? new Response('<title>Just a moment...</title>', {
            status: 403,
            headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' }
          })
        : jsonTextResponse(body);
    throw new Error(`Unexpected fixture request ${url}`);
  };
  const data = createEmptyReaderState();
  const notify = jest.fn();
  let accountReady = false;
  let latestAccount!: ReturnType<typeof useAccountRuntime>;
  function Harness({
    active = true,
    enabled = true,
    holdTopic = false
  }: {
    active?: boolean;
    enabled?: boolean;
    holdTopic?: boolean;
  }) {
    const account = useAccountRuntime({
      ...systemProxy,
      appActive: active,
      ...testAccountNavigation,
      initialAuthDeepLinkSettled: true,
      visibleContentSources: enabled ? ['linuxdo'] : [],
      fetcher,
      loginNavigation: { linuxdo: () => true, nodeseek: () => true, yaohuo: () => true, nodeimage: () => true },
      notify,
      nodeSeekRecoveryThreshold: 1,
      openUser: async () => undefined,
      readerDataLoaded: true,
      hasCommittedSourceSettings: true,
      isMoreSectionActive: () => false,
      webViewBlockMessage: ''
    });
    latestAccount = account;
    accountReady = account.read.sessionsReady;
    const runtime: TopicRouteRuntimeValue = {
      enabledSources: ['linuxdo', 'nodeseek', 'yaohuo', 'v2ex'],
      account: {
        ...account.write,
        sessionEpochs: account.read.forumSessionEpochs,
        sessionViewModels: account.read.accountSessionViewModels,
        getLinuxDoUserAgent: account.read.getLinuxDoUserAgent,
        getNodeSeekUserAgent: account.read.getNodeSeekUserAgent,
        nodeSeekUserId: null,
        readGateway: nodeSeek
          ? { ...account.read.readGateway, ...nodeSeek.gateway, getReadPlans: plansFor(nodeSeek.gateway.getReadPlan) }
          : account.read.readGateway,
        reconcileAccountStatus: account.read.reconcileAccountStatus,
        requestReadVerification: nodeSeek?.verify ?? account.hosts.requestReadVerification,
        openLogin: createAccountSurfaceOpener(account),
        showLinuxDoVerification: account.hosts.showLinuxDoVerification,
        showYaohuoLogin: account.hosts.showYaohuoLogin
      },
      appActive: active,
      contentWidth: 360,
      ensureNetworkProxyReady: async () => undefined,
      getReadRouteSignal: async () => new AbortController().signal,
      fetcher,
      networkProxyWebViewBlockMessage: '',
      nodeSeekMediaUserAgent: '',
      notify,
      reader: { commit: readerCommit, data, dataRef: { current: data } }
    };
    if (!accountReady || holdTopic) return account.hosts.element;
    return (
      <ForumSessionEpochProvider
        readLanes={authenticatedMediaLanes}
        sessionEpochs={account.read.forumSessionEpochs}
        transportIdentity="applied"
      >
        <TopicRouteRuntimeProvider value={runtime}>
          <NavigationContainer ref={navigationRef}>
            <Stack.Navigator screenOptions={{ headerShown: false, animation: 'none', freezeOnBlur: true }}>
              <Stack.Screen
                name="Topic"
                component={TopicRoute}
                initialParams={initialEntry ?? { topic: nodeSeek?.topic ?? topic }}
              />
              <Stack.Screen name="User">
                {({ route }) => <Text>{`用户 ${route.params.user.username}`}</Text>}
              </Stack.Screen>
              <Stack.Screen name="TopicComposer">
                {({ route }) => (
                  <Text>{route.params.kind === 'edit' ? `编辑帖子 ${route.params.topicId}` : '发帖'}</Text>
                )}
              </Stack.Screen>
              <Stack.Screen name="ReadingSettings">
                {({ navigation }) => (
                  <Pressable onPress={navigation.goBack}>
                    <Text>返回详情</Text>
                  </Pressable>
                )}
              </Stack.Screen>
            </Stack.Navigator>
          </NavigationContainer>
          {account.hosts.element}
          <Pressable onPress={() => account.hosts.closeTopmostSurface()}>
            <Text>取消验证</Text>
          </Pressable>
        </TopicRouteRuntimeProvider>
      </ForumSessionEpochProvider>
    );
  }
  const view = await settleLocalIdentityRestore('linuxdo', () =>
    render(<Harness holdTopic={initialAccount === 'confirmed'} />, { wrapper: QueryTestWrapper })
  );
  await waitFor(() => expect(accountReady).toBe(true));
  if (initialAccount === 'confirmed') {
    await confirmFixtureAccounts(() => latestAccount, 'linuxdo');
    await view.rerender(<Harness />);
  }
  return {
    view,
    Harness,
    navigationRef,
    account: () => latestAccount,
    notify,
    readerCommit,
    requests,
    allow: () => {
      challenged = false;
    }
  };
}

it('reads a public topic before checking the restored account and never replays a write (ACCOUNT-01)', async () => {
  const check = jest.fn(async () => Response.json({ current_user: { id: 1, username: 'alice' } }));
  const { view, requests } = await mount(async () => Response.json(body), undefined, check, undefined, 'restored');
  await waitFor(() => expect(view.getByText(body.title)).toBeTruthy());
  const reply = () => mockTopicScreenProps!.actions.decisionFor({ action: 'reply' });
  expect(reply()).toEqual({ allowed: false, reason: 'identity-unavailable' });
  expect(check).not.toHaveBeenCalled();
  const checkAccount = mockTopicScreenProps!.chrome.accountCheck!;
  await act(async () => {
    await checkAccount.reconcile(checkAccount.session.site);
  });
  await waitFor(() => expect(reply()).toEqual({ allowed: true, reason: 'allowed' }));
  expect(check).toHaveBeenCalledTimes(1);
  expect(requests.some((url) => /\/session\/csrf|\/posts$/.test(url))).toBe(false);
});

function replyPost(id: number) {
  return {
    id,
    post_number: id - 99,
    username: 'reader',
    cooked: `<p>回复 ${id}</p>`,
    created_at: topic.createdAt
  };
}

const visibleReplyIds = () => mockTopicScreenProps?.read.topicReplies.map(({ commentId }) => commentId);

const read = () => mockTopicScreenProps!.read;
const loadNextReplies = () => act(() => read().loadMoreReplies({ silent: true }));
const replyStream = (length: number) => Array.from({ length }, (_, index) => 100 + index);
const deletedPost = (id: number) => ({ ...replyPost(id), deleted_at: '2026-05-20T00:03:00.000Z', user_deleted: true });

async function mountRestoredEntry(resume?: number, entry?: RootStackParamList['Topic']) {
  const posts = [body.post_stream.posts[0], replyPost(101), { ...replyPost(102), username: 'alice' }];
  const check = async () => Response.json({ current_user: { id: 1, username: 'alice' } });
  await mount(
    async () =>
      jsonTextResponse({
        ...body,
        archetype: 'regular',
        posts_count: posts.length,
        last_read_post_number: resume && resume - 1,
        highest_post_number: posts.length,
        post_stream: { stream: replyStream(posts.length), posts }
      }),
    undefined,
    check,
    entry,
    'restored'
  );
  await waitFor(() => expect(visibleReplyIds()).toEqual([101, 102]));
  const session = () => mockTopicScreenProps!.session;
  async function search() {
    await act(() => session().commands.view.changeCommentQuery('102'));
    await waitFor(() => expect(session().state.debouncedCommentQuery).toBe('102'));
  }
  async function confirm() {
    const account = mockTopicScreenProps!.chrome.accountCheck!;
    await act(async () => {
      await account.reconcile(account.session.site);
    });
    await waitFor(() => {
      expect(mockTopicScreenProps!.actions.decisionFor({ action: 'reply' }).allowed).toBe(true);
      expect(visibleReplyIds()).toEqual([101, 102]);
      expect(read().readingEntry.ready).toBe(true);
    });
  }
  return { session, search, confirm };
}

it.each([
  { filter: 'author', resume: 2, hidden: true },
  { filter: 'query', resume: 2, hidden: true },
  { filter: 'author', resume: 3, hidden: false },
  { filter: 'none', resume: 2, hidden: false }
])('[TOPIC-01, TOPIC-03] respects $filter on account recovery at floor $resume', async ({ filter, resume, hidden }) => {
  const { session, search, confirm } = await mountRestoredEntry(resume);
  const mounts = mockTopicScreenMount.mock.calls.length;
  if (filter === 'author') await act(() => session().commands.view.changeReplyFilter('author'));
  if (filter === 'query') await search();
  const filters = session().state.filters;
  await confirm();
  expect(read().readingRuntime?.state()[topic.id]?.server.lastReadPostNumber).toBe(resume - 1);
  if (!hidden) {
    await waitFor(() => expect(read().readingEntry.targetReplyKey).toBe('comment:' + (resume + 99)));
    expect(read().readingEntry.canShowTopic).toBe(false);
    await act(() => read().readingEntry.onViewportConfirmed());
  }
  expect(mockTopicScreenMount).toHaveBeenCalledTimes(mounts);
  expect(session().state.filters).toEqual(filters);
  expect(read().readingEntry.canShowTopic).toBe(true);
  await act(() => session().commands.view.clearReplyFilters());
  expect(read().readingEntry.location).toBeUndefined();
});

it.each([false, true])(
  '[TOPIC-03] continues a pending public link ahead of resume when the same account is confirmed (placeholder=%s)',
  async (placeholder) => {
    const stream = replyStream(86);
    const loading = Promise.withResolvers<void>();
    let attempts = 0;
    const { account } = await mount(
      async (input) => {
        const url = new URL(input);
        if (url.pathname === '/t/42/posts.json') {
          const posts = url.searchParams.getAll('post_ids[]').map(Number).map(replyPost);
          return jsonTextResponse({ post_stream: { posts } });
        }
        const centered = url.pathname === '/t/42/40.json';
        if (centered && ++attempts === 1) await loading.promise;
        const posts = (centered ? stream.slice(30, 50) : stream.slice(0, 20)).map(replyPost);
        return jsonTextResponse({
          ...body,
          archetype: 'regular',
          last_read_post_number: 5,
          posts_count: stream.length,
          highest_post_number: stream.length,
          post_stream: { stream, posts }
        });
      },
      undefined,
      async () => Response.json({ current_user: { id: 1, username: 'alice' } }),
      { topic: placeholder ? { ...topic, isSummaryPlaceholder: true } : topic },
      'restored'
    );
    await waitFor(() => expect(visibleReplyIds()?.[0]).toBe(101));
    await act(() => {
      mockTopicScreenProps!.html.htmlRenderersProps.a?.onPress?.(
        { stopPropagation: jest.fn() } as never,
        'https://linux.do/t/42/40',
        {} as never,
        {} as never
      );
    });
    await waitFor(() => expect(attempts).toBe(1));
    await confirmFixtureAccounts(account, 'linuxdo');
    await act(() => loading.resolve());
    await waitFor(() => expect(read().readingEntry.targetReplyKey).toBe('comment:139'));
    await act(() => read().readingEntry.onViewportConfirmed());
    expect(read().readingEntry.location).toBeUndefined();
  }
);

it.each(['link', 'entry'] as const)(
  '[TOPIC-01, TOPIC-03] keeps a completed %s jump consumed when the account is confirmed',
  async (origin) => {
    const location = { kind: 'reply', target: { floor: 2 } } as const;
    const { session, search, confirm } = await mountRestoredEntry(
      undefined,
      origin === 'entry' ? { topic, location } : undefined
    );
    if (origin === 'link') {
      await act(() => {
        mockTopicScreenProps!.html.htmlRenderersProps.a?.onPress?.(
          { stopPropagation: jest.fn() } as never,
          'https://linux.do/t/42/2',
          {} as never,
          {} as never
        );
      });
    }
    await waitFor(() => expect(read().readingEntry.targetReplyKey).toBe('comment:101'));
    await act(() => read().readingEntry.onViewportConfirmed());
    await search();
    await confirm();
    expect(session().state.filters.commentQuery).toBe('102');
    expect(read().readingEntry.location).toBeUndefined();
    expect(read().readingEntry.canShowTopic).toBe(true);
  }
);

it.each([false, undefined])(
  '[TOPIC-01, TOPIC-03] keeps descending rows and cursors on return with new reading data (private: %s)',
  async (isPrivateMessage) => {
    const stream = replyStream(86);
    const { account, navigationRef } = await mount(
      async (input) => {
        const url = new URL(input);
        if (url.pathname === '/t/42/posts.json') {
          const posts = url.searchParams.getAll('post_ids[]').map(Number).map(replyPost);
          return jsonTextResponse({ post_stream: { posts } });
        }
        const centered = url.pathname === '/t/42/40.json';
        const ids = centered ? stream.slice(30, 50) : stream.slice(0, 20);
        return jsonTextResponse({
          ...body,
          archetype: 'regular',
          posts_count: stream.length,
          highest_post_number: stream.length,
          post_stream: { stream, posts: ids.map(replyPost) }
        });
      },
      undefined,
      undefined,
      { topic: { ...topic, isPrivateMessage } },
      'restored'
    );
    await waitFor(() => expect(visibleReplyIds()?.[0]).toBe(101));
    await act(() => mockTopicScreenProps!.session.commands.view.changeReplyOrder('newest'));
    await waitFor(() => expect(visibleReplyIds()?.[0]).toBe(185));
    await act(() => read().readingEntry.onViewportConfirmed());
    // Fabric retains the screen immediately below the top. Cover Topic twice.
    await act(() => navigationRef.navigate('User', { user: testForumUser('linuxdo', '1', 'alice') }));
    await act(() => navigationRef.navigate('ReadingSettings'));
    // Let the native stack's deferred freeze run before the account changes.
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
    await confirmFixtureAccounts(account, 'linuxdo');
    const reading = account().read.readGateway.reading;
    reading.observe([{ topicId: topic.id, lastReadPostNumber: 39, highestPostNumber: 86 }], reading.startRequest());
    await act(() => navigationRef.goBack());
    await act(() => navigationRef.goBack());
    await waitFor(() => expect(read().readingEntry.targetReplyKey).toBe('comment:139'));
    await act(() => read().readingEntry.onViewportConfirmed());
    expect(visibleReplyIds()).toEqual(stream.slice(30, 50).reverse());
    await loadNextReplies();
    expect(visibleReplyIds()).toEqual(stream.slice(1, 50).reverse());
  }
);

function mountReplyWindow(
  stream: number[],
  initial: ReturnType<typeof replyPost>[],
  indexed: (ids: number[]) => ReturnType<typeof replyPost>[] | undefined,
  { jump, count = stream.length }: { jump?: { floor: number; ids: number[] }; count?: number } = {}
) {
  return mount(
    async (input) => {
      const url = new URL(input);
      if (url.pathname === '/t/42/posts.json') {
        const posts = indexed(url.searchParams.getAll('post_ids[]').map(Number));
        return posts === undefined
          ? jsonTextResponse({}, { status: 503 })
          : jsonTextResponse({ post_stream: { posts } });
      }
      const posts = jump && url.pathname === `/t/42/${jump.floor}.json` ? jump.ids.map(replyPost) : initial;
      return jsonTextResponse({ ...body, posts_count: count, post_stream: { stream, posts } });
    },
    undefined,
    undefined,
    jump ? { topic, location: { kind: 'reply', target: { floor: jump.floor } } } : undefined
  );
}

function mountSparseJump(stream: number[], floor: number, ids: number[], available: () => boolean) {
  return mountReplyWindow(
    stream,
    [100, 101].map(replyPost),
    (requested) => (available() ? requested.map(replyPost) : undefined),
    { jump: { floor, ids } }
  );
}

function fillReplyGap(ids: number[], gap: number, restored: boolean, deleted: boolean) {
  return ids
    .filter((id) => id !== gap || restored || deleted)
    .map((id) => (id === gap && deleted ? deletedPost(id) : replyPost(id)));
}

it.each([true, false])(
  'reaches linux.do floor 36 with a deleted third floor (indexed %s, TOPIC-03)',
  async (indexed) => {
    const ids = replyStream(36);
    const stream = indexed ? ids : ids.filter((id) => id !== 102);
    const post = (id: number) => (id === 102 ? deletedPost(id) : replyPost(id));
    await mountReplyWindow(stream, ids.slice(0, 20).map(post), (requested) => requested.map(post), {
      count: ids.length
    });
    await waitFor(() => expect(visibleReplyIds()).toContain(119));
    for (let i = 0; i < 3 && read().replyNextCursor; i++) await loadNextReplies();
    expect(visibleReplyIds()).toEqual(ids.slice(1).filter((id) => id !== 102));
    expect(read().replyNextCursor).toBeUndefined();
    expect(read().replyRowsPartial).toBe(false);
  }
);

it('restores a gap before a jumped linux.do floor and includes later replies after a failed read (TOPIC-03)', async () => {
  let available = false;
  const stream = [100, 101, 102, 103, 104, 105];
  await mountSparseJump(stream, 5, [102, 104], () => available);
  await waitFor(() => expect(visibleReplyIds()).toEqual([102, 104]));
  expect(read().replyRowsPartial).toBe(true);
  available = true;
  await loadNextReplies();
  expect(visibleReplyIds()).toEqual([102, 103, 104, 105]);
  expect(read().replyNextCursor).toBeUndefined();
  expect(read().replyRowsPartial).toBe(false);
});

it.each([
  { size: 66, deleted: false },
  { size: 36, deleted: true }
])(
  'keeps paging and retries just the missing linux.do window ($size floors, deleted $deleted, TOPIC-03)',
  async ({ size, deleted }) => {
    const stream = replyStream(size);
    let restored = false;
    const batches: number[][] = [];
    await mountReplyWindow(stream, stream.slice(0, 20).map(replyPost), (ids) => {
      batches.push(ids);
      return fillReplyGap(ids, 128, restored, deleted);
    });
    await waitFor(() => expect(visibleReplyIds()).toContain(119));
    await loadNextReplies();
    if (size > 50) {
      expect(read().replyNextCursor).toEqual({ kind: 'cursor', page: 2, offset: 49 });
      await loadNextReplies();
    }
    const subset = stream.slice(1).filter((id) => id !== 128);
    expect(visibleReplyIds()).toEqual(subset);
    expect(read().replyNextCursor).toBeUndefined();
    expect(read().replyRowsPartial).toBe(!deleted);
    if (!deleted) {
      expect(read().repliesError?.retryable).toBe(true);
      const missingBatch = batches[0];
      expect(missingBatch).toContain(128);
      const retryMissing = async () => {
        const before = batches.length;
        await act(() => read().retryReplies());
        expect(batches.slice(before)).toEqual([missingBatch]);
      };
      await retryMissing();
      expect(visibleReplyIds()).toEqual(subset);
      expect(read().replyRowsPartial).toBe(true);
      restored = true;
      await retryMissing();
      await waitFor(() => expect(visibleReplyIds()).toEqual(stream.slice(1)));
    }
    expect(read().repliesError).toBeNull();
    expect(read().replyRowsPartial).toBe(false);
    expect(read().replyNextCursor).toBeUndefined();
  }
);

it.each([128, 155])('publishes each repaired window even when %i is still missing (TOPIC-03)', async (pending) => {
  const stream = replyStream(66);
  const gaps = new Set([128, 155]);
  const batches: number[][] = [];
  await mountReplyWindow(stream, stream.slice(0, 20).map(replyPost), (ids) => {
    batches.push(ids);
    return ids.filter((id) => !gaps.has(id)).map(replyPost);
  });
  await waitFor(() => expect(visibleReplyIds()).toContain(119));
  await loadNextReplies();
  await loadNextReplies();
  expect(visibleReplyIds()).toEqual(stream.slice(1).filter((id) => !gaps.has(id)));
  expect(read().repliesError?.retryable).toBe(true);
  gaps.delete(pending === 128 ? 155 : 128);
  await act(() => read().retryReplies());
  expect(batches.slice(-2)).toEqual(batches.slice(0, 2));
  expect(visibleReplyIds()).toEqual(stream.slice(1).filter((id) => id !== pending));
  expect(read().replyRowsPartial).toBe(true);
  expect(read().repliesError).not.toBeNull();
  expect(read().repliesError?.retryable).not.toBe(false);
  gaps.clear();
  await act(() => read().retryReplies());
  expect(batches).toHaveLength(5);
  expect(batches.at(-1)).toContain(pending);
  expect(visibleReplyIds()).toEqual(stream.slice(1));
  expect(read().replyRowsPartial).toBe(false);
});

it.each([
  { target: 130, failed: false },
  { target: 131, failed: true }
])(
  'keeps jump target $target visible across the linux.do page boundary (initial fill failed $failed, TOPIC-03)',
  async ({ target, failed }) => {
    const stream = replyStream(36);
    const floor = target - 99;
    let available = !failed;
    await mountSparseJump(stream, floor, [101, target], () => available);
    await waitFor(() => expect(visibleReplyIds()).toContain(target));
    available = true;
    for (let attempt = 0; attempt < 3 && read().replyNextCursor; attempt++) {
      const observed = visibleReplyIds()!;
      await loadNextReplies();
      const visible = visibleReplyIds()!;
      expect(visible.filter((id) => observed.includes(id))).toEqual(observed);
      expect(visible).toEqual(stream.filter((id) => visible.includes(id)));
    }
    expect(visibleReplyIds()).toEqual(stream.slice(1));
    expect(read().replyNextCursor).toBeUndefined();
  }
);

it.each([false, true])(
  'retains a jumped linux.do floor until its own slot is confirmed (deleted %s, TOPIC-03)',
  async (deleted) => {
    const stream = replyStream(36);
    let available = false;
    await mountReplyWindow(stream, [100, 101].map(replyPost), (ids) => fillReplyGap(ids, 132, available, deleted), {
      jump: { floor: 33, ids: [101, 132] }
    });
    await waitFor(() => expect(visibleReplyIds()).toContain(132));
    await loadNextReplies();
    expect(visibleReplyIds()).toContain(132);
    await loadNextReplies();
    if (!deleted) {
      expect(visibleReplyIds()).toContain(132);
      available = true;
      await act(() => read().retryReplies('end'));
    }
    await waitFor(() => expect(visibleReplyIds()).toEqual(stream.slice(1).filter((id) => !deleted || id !== 132)));
    expect(read().replyRowsPartial).toBe(false);
    expect(read().replyNextCursor).toBeUndefined();
  }
);

it.each([
  { count: 2, readback: 'single page' },
  { count: 31, readback: 'only row on newest page' },
  { count: 61, readback: 'full last page' },
  { count: 62, readback: 'failed read' },
  { count: 62, readback: 'two stale deletions' },
  { count: 62, readback: 'concurrent arrival' }
])('keeps all remaining linux.do replies after deletion with $readback (WRITE-02)', async ({ count, readback }) => {
  const stream = replyStream(count + 1);
  const newest = readback === 'only row on newest page';
  const readFails = readback === 'failed read';
  const target = newest ? stream.at(-1)! : stream[1]!;
  let index = stream;
  let failOnce = false;
  const post = (id: number) => ({ ...replyPost(id), topic_id: 42, username: 'alice', can_delete: true });
  const writes: string[] = [];
  await mount(
    async (input) => {
      const url = new URL(input);
      if (failOnce) {
        failOnce = false;
        return jsonTextResponse({}, { status: 503 });
      }
      if (url.pathname === '/t/42/posts.json')
        return jsonTextResponse({
          post_stream: { posts: url.searchParams.getAll('post_ids[]').map(Number).map(post) }
        });
      return jsonTextResponse({
        ...body,
        posts_count: index.length,
        post_stream: { stream: index, posts: index.slice(0, 31).map(post) }
      });
    },
    undefined,
    async (url, init) => {
      if (url.endsWith('/csrf')) return Response.json({ csrf: 'fixture' });
      const { pathname } = new URL(url);
      const postPath = /^\/posts\/(\d+)\.json$/.exec(pathname);
      if (!postPath) throw new Error('Unexpected request ' + url);
      const id = Number(postPath[1]);
      if (init?.method === 'DELETE') {
        writes.push(pathname);
        failOnce = readFails;
        if (readback === 'two stale deletions' && writes.length === 1) index = stream.slice();
        if (!stream.includes(id)) throw new Error('Unknown post');
        stream.splice(stream.indexOf(id), 1);
        if (readback === 'concurrent arrival') stream.push(stream.at(-1)! + 1);
        return Response.json({ success: true });
      }
      return Response.json(post(id));
    }
  );
  await waitFor(() => expect(visibleReplyIds()).toEqual(stream.slice(1, 31)));
  if (newest) {
    await act(() => mockTopicScreenProps!.session.commands.view.changeReplyOrder('newest'));
    await waitFor(() => expect(visibleReplyIds()).toEqual([target]));
  } else if (count > 30 && !readFails) {
    await loadNextReplies();
    expect(visibleReplyIds()).toEqual(stream.slice(1, 61));
  }
  jest.spyOn(AppDialog, 'show').mockImplementation((_title, _message, buttons) => {
    buttons?.find((button) => button.text === '删除')?.onPress?.();
  });
  await actAndWait(() => mockTopicScreenProps!.actions.deleteReply(read().topicReplies[0]));
  await waitFor(() => expect(appQueryClient.isMutating()).toBe(0));
  expect(read().topicDetail?.replyCount).toBe(stream.length - 1);
  // An emptied tail must return to a populated window without a further scroll.
  if (!newest)
    for (let i = 0; i < 3 && read().replyNextCursor; i++) {
      await act(() => read().loadMoreReplies());
    }
  expect(read().repliesError).toBeNull();
  const remaining = stream.slice(1);
  expect(visibleReplyIds()).toEqual(newest ? remaining.reverse() : remaining);
  expect(read().replyPreviousCursor).toBeUndefined();
  expect(read().replyNextCursor).toBeUndefined();
  expect(read().topicDetail?.replyCount).toBe(stream.length - 1);
  expect(writes).toEqual([`/posts/${target}.json`]);
  if (readback !== 'two stale deletions') return;

  await actAndWait(() => mockTopicScreenProps!.actions.deleteReply(read().topicReplies[0]));
  await waitFor(() => expect(appQueryClient.isMutating()).toBe(0));
  expect(visibleReplyIds()).toEqual(stream.slice(1, 31));
  expect(read().topicDetail?.replyCount).toBe(stream.length - 1);
  // The server has caught up with only the first deletion when we change order.
  index = index.filter((id) => id !== target);
  await act(() => mockTopicScreenProps!.session.commands.view.changeReplyOrder('newest'));
  await waitFor(() => expect(visibleReplyIds()).toEqual(stream.slice(31).reverse()));
  expect(read().topicDetail?.replyCount).toBe(stream.length - 1);
  await loadNextReplies();
  expect(visibleReplyIds()).toEqual(stream.slice(1).reverse());
  expect(writes).toEqual(['/posts/101.json', '/posts/102.json']);
});

it('fills a missing linux.do reply without rolling back a confirmed edit on the first page', async () => {
  const stream = replyStream(60);
  const post = (id: number) => ({ ...replyPost(id), topic_id: 42, username: 'alice', can_edit: true, raw: 'Old text' });
  const pause = Promise.withResolvers<void>();
  const waiting = Promise.withResolvers<void>();
  let repair = false;
  await mount(
    async (input) => {
      const url = new URL(input);
      if (url.pathname === '/t/42/posts.json') {
        if (repair) {
          waiting.resolve();
          await pause.promise;
        }
        const ids = url.searchParams.getAll('post_ids[]').map(Number);
        return jsonTextResponse({ post_stream: { posts: ids.filter((id) => repair || id !== 128).map(post) } });
      }
      return jsonTextResponse({
        ...body,
        archetype: 'regular',
        posts_count: stream.length,
        post_stream: { stream, posts: stream.slice(0, 20).map(post) }
      });
    },
    undefined,
    async (url, init) => {
      if (url.endsWith('/csrf')) return Response.json({ csrf: 'fixture' });
      if (init?.method === 'PUT')
        return Response.json({ post: { ...post(101), raw: 'Revised text', cooked: '<p>Revised text</p>' } });
      return Response.json(post(101));
    }
  );
  await waitFor(() => expect(visibleReplyIds()).toContain(119));
  await loadNextReplies();
  expect(read().replyRowsPartial).toBe(true);
  repair = true;
  const { pending } = await actStart(() => read().retryReplies());
  await waiting.promise;
  try {
    await act(async () => mockTopicScreenProps!.actions.editReply(read().topicReplies[0]));
    const snapshot = nonEmptyRichSnapshot(1, 'Revised text');
    await act(() => mockTopicScreenProps!.session.commands.composer.changeSnapshot(snapshot));
    await act(async () => mockTopicScreenProps!.actions.submitReply(snapshot, acceptSubmission));
    expect(read().topicReplies[0].contentMarkdown).toBe('Revised text');
  } finally {
    await act(async () => {
      pause.resolve();
      await pending;
    });
  }
  expect(visibleReplyIds()).toContain(128);
  expect(read().topicReplies[0].contentMarkdown).toBe('Revised text');
});

it.each(['oldest', 'newest', 'jump'] as const)(
  '[TOPIC-03, WRITE-02] keeps an edit from %s when switching order before the receipt',
  async (entry) => {
    const stream = replyStream(61);
    const post = (id: number) => ({
      ...replyPost(id),
      topic_id: 42,
      username: 'alice',
      can_edit: true,
      raw: 'Old text'
    });
    const write = Promise.withResolvers<void>();
    const writes: string[] = [];
    const page = Promise.withResolvers<void>();
    const reads = jest.fn(() => page.promise);
    const order = entry === 'newest' ? 'oldest' : 'newest';
    const target = entry === 'oldest' ? 106 : 135;
    let paging = false;
    await mount(
      async (input) => {
        const url = new URL(input);
        if (url.pathname === '/t/42/posts.json') {
          const ids = url.searchParams.getAll('post_ids[]').map(Number);
          return jsonTextResponse({ post_stream: { posts: ids.map(post) } });
        }
        if (url.pathname === '/t/42/' + (target - 99) + '.json')
          return jsonTextResponse({
            ...body,
            archetype: 'regular',
            posts_count: stream.length,
            post_stream: { stream, posts: [post(target)] }
          });
        if (paging) await reads();
        return jsonTextResponse({
          ...body,
          archetype: 'regular',
          posts_count: stream.length,
          post_stream: { stream, posts: stream.slice(0, 31).map(post) }
        });
      },
      undefined,
      async (url, init) => {
        if (url.endsWith('/csrf')) return Response.json({ csrf: 'fixture' });
        if (init?.method !== 'PUT') return Response.json(post(target));
        writes.push(new URL(url).pathname);
        await write.promise;
        return Response.json({ post: { ...post(target), raw: 'Revised text', cooked: '<p>Revised text</p>' } });
      }
    );
    const changeOrder = (value: 'oldest' | 'newest') =>
      act(() => mockTopicScreenProps!.session.commands.view.changeReplyOrder(value));
    await waitFor(() => expect(visibleReplyIds()).toContain(130));
    if (entry === 'newest') await changeOrder('newest');
    const row = () => read().topicReplies.find((r) => r.commentId === target);
    if (entry === 'jump') {
      expect(row()).toBeUndefined();
      await act(() => mockTopicScreenProps!.chrome.openTopic(topic, { kind: 'reply', target: { floor: target - 99 } }));
    }
    await waitFor(() => expect(row()?.canEdit).toBe(true));
    await act(async () => mockTopicScreenProps!.actions.editReply(row()!));
    const snapshot = nonEmptyRichSnapshot(1, 'Revised text');
    await act(() => mockTopicScreenProps!.session.commands.composer.changeSnapshot(snapshot));
    const submit = await actStart(() => mockTopicScreenProps!.actions.submitReply(snapshot, acceptSubmission));
    await waitFor(() => expect(writes).toEqual([`/posts/${target}.json`]));
    await act(() => mockTopicScreenProps!.session.commands.composer.toggle(false));
    await changeOrder(order);
    const rows = order === 'oldest' ? stream.slice(1) : stream.slice(1).reverse();
    await waitFor(() => expect(visibleReplyIds()).toEqual(rows.slice(0, 30)));
    paging = true;
    const more = await actStart(() => read().loadMoreReplies());
    await waitFor(() => expect(reads).toHaveBeenCalledTimes(1));
    await actResolveAndWait(write, () => submit.pending);
    await actResolveAndWait(page, () => more.pending);
    expect(visibleReplyIds()).toEqual(rows);
    expect(row()?.contentMarkdown).toBe('Revised text');
    expect(writes).toHaveLength(1);
  }
);

function reactionSettings() {
  const settings = { discourse_reactions_enabled: true, discourse_reactions_reaction_for_like: 'heart' };
  return new Response(
    `<script id="data-preloaded" type="application/json">${JSON.stringify({
      siteSettings: JSON.stringify(settings)
    })}</script>`,
    { headers: { 'content-type': 'text/html' } }
  );
}

it.each([
  { action: 'refreshReplies', floor: 30, timing: 'before' },
  { action: 'refreshReplies', floor: 30, timing: 'during' },
  { action: 'refreshTopic', floor: 31, timing: 'during' },
  { action: 'refreshReplies', floor: 33, timing: 'during' },
  { action: 'refreshTopic', floor: 30, timing: 'switch accounts during' },
  { action: 'refreshTopic', floor: 30, timing: 'after' }
] as const)(
  '[TOPIC-04, WRITE-03] scopes a like on floor $floor to its account ($timing $action)',
  async ({ action, floor, timing }) => {
    const stream = replyStream(81);
    const target = stream[floor - 1];
    const pause = Promise.withResolvers<void>();
    const waitForRead = jest.fn(() => pause.promise);
    const write = Promise.withResolvers<void>();
    const writes: string[] = [];
    let refreshing = false;
    const post = (id: number, liked = false) => ({
      ...replyPost(id),
      ...(refreshing && !liked && { cooked: `<p>Updated ${id}</p>` }),
      actions_summary: [{ id: 2, count: liked ? 7 : 0, can_act: true, acted: liked }],
      like_count: liked ? 7 : 0,
      reactions: liked ? [{ id: 'heart', type: 'emoji', count: 7 }] : [],
      current_user_reaction: liked ? { id: 'heart', can_undo: true } : null
    });
    const { view, Harness, account } = await mount(
      async (input) => {
        const url = new URL(input);
        if (url.pathname === '/t/42/posts.json') {
          const posts = url.searchParams.getAll('post_ids[]').map((id) => post(Number(id)));
          if (refreshing && timing !== 'before') await waitForRead();
          return jsonTextResponse({ post_stream: { posts } });
        }
        if (refreshing && timing === 'before') await waitForRead();
        return jsonTextResponse({
          ...body,
          posts_count: stream.length,
          post_stream: { stream, posts: stream.slice(0, 31).map((id) => post(id)) }
        });
      },
      undefined,
      async (url, init) => {
        if (url.endsWith('/latest')) return reactionSettings();
        if (url.endsWith('/csrf')) return Response.json({ csrf: 'fixture' });
        writes.push(`${init?.method} ${new URL(url).pathname}`);
        if (timing === 'before') await write.promise;
        return jsonTextResponse(post(target, true));
      }
    );
    await waitFor(() => expect(visibleReplyIds()).toContain(stream[30]));
    await loadNextReplies();
    expect(visibleReplyIds()).toContain(stream[32]);
    const row = () => read().topicReplies.find((reply) => reply.commentId === target);
    const confirmed = { liked: true, likeCount: 7, currentUserReaction: { id: 'heart' } };
    const react = () => mockTopicScreenProps!.actions.reactToPost(target);
    const earlyWrite = timing === 'before' ? (await actStart(react)).pending : undefined;
    if (earlyWrite) await waitFor(() => expect(writes).toHaveLength(1));
    async function confirmLike() {
      await actResolveAndWait(write, () =>
        expect(earlyWrite ?? react()).resolves.toMatchObject({ receipt: 'confirmed' })
      );
      await waitFor(() => expect(row()).toMatchObject(confirmed));
    }
    const anchor = { floor: 30, commentId: stream[29], offset: 12, lastVisible: { floor: 33, commentId: stream[32] } };
    const gateway = account().read.readGateway;
    const getTopic = jest.spyOn(gateway, 'getTopic');
    const getReplies = jest.spyOn(gateway, 'getReplies');
    refreshing = true;
    const { pending } = await actStart(() => mockTopicScreenProps!.chrome[action](anchor));
    try {
      await waitFor(() => expect(waitForRead).toHaveBeenCalled());
      if (timing !== 'after') await confirmLike();
      if (timing === 'switch accounts during') {
        refreshing = false;
        await actAndWait(() => switchLinuxDoAccount(account(), 'bob'));
      }
    } finally {
      await actResolveAndWait(pause, () => pending);
    }
    if (timing === 'after') await confirmLike();
    expect(writes).toEqual([`PUT /discourse-reactions/posts/${target}/custom-reactions/heart/toggle.json`]);
    if (timing === 'switch accounts during') {
      await waitFor(() => expect(row()).toMatchObject({ liked: false, currentUserReaction: null }));
      expect(visibleReplyIds()).toEqual(stream.slice(1, 31));
      return;
    }
    await waitFor(() => expect(row()?.contentHtml).toContain(`Updated ${target}`));
    expect(row()).toMatchObject(confirmed);
    expect(visibleReplyIds()).toEqual(stream.slice(1, 61));
    expect(read().replyNextCursor).toEqual({ kind: 'cursor', page: 3, offset: 60 });
    expect(read().readingEntry.location).toMatchObject({ kind: 'reply', target: { commentId: anchor.commentId } });
    expect(getTopic.mock.calls.length + getReplies.mock.calls.length).toBeLessThanOrEqual(2);
    if (floor > 31) return;
    expect(read().topicDetail?.replies.find((reply) => reply.commentId === target)).toMatchObject(confirmed);
    await view.rerender(<Harness holdTopic />);
    await view.rerender(<Harness />);
    await waitFor(() => expect(visibleReplyIds()).toEqual(stream.slice(1, 31)));
    expect(row()).toMatchObject(confirmed);
    expect(row()?.contentHtml).toContain(`Updated ${target}`);
  }
);

it.each(['refreshReplies', 'refreshTopic'] as const)(
  '[TOPIC-04] reports changes only for the %s menu action',
  async (action) => {
    const stream = replyStream(3);
    const { notify } = await mount(async () =>
      jsonTextResponse({ ...body, posts_count: stream.length, post_stream: { stream, posts: stream.map(replyPost) } })
    );
    await waitFor(() => expect(visibleReplyIds()).toEqual([101, 102]));
    notify.mockClear();
    await actAndWait(() => mockTopicScreenProps!.chrome[action]());
    expect(notify.mock.calls).toEqual([['已是最新']]);
    stream.push(103);
    await actAndWait(() => mockTopicScreenProps!.chrome[action]());
    await waitFor(() => expect(visibleReplyIds()).toEqual([101, 102, 103]));
    expect(notify.mock.calls).toEqual([['已是最新'], [action === 'refreshTopic' ? '主题已更新' : '评论已更新']]);
    await act(() => read().refreshWholeTopic());
    expect(notify).toHaveBeenCalledTimes(2);
  }
);

it.each(['refreshReplies', 'refreshTopic'] as const)(
  '[TOPIC-04] keeps only missing replies in an incomplete linux.do %s stream',
  async (action) => {
    const mixed = action === 'refreshTopic';
    const stream = replyStream(mixed ? 4 : 3);
    let updated = false;
    let allDeleted = false;
    const { notify } = await mount(async (url) => {
      if (url.includes('/posts.json')) {
        const posts = allDeleted ? [deletedPost(101), deletedPost(102)] : [deletedPost(101)];
        return jsonTextResponse({ post_stream: { posts } });
      }
      const posts = (updated ? (mixed ? [100, 103] : [100]) : stream).map(replyPost);
      return jsonTextResponse({ ...body, posts_count: stream.length, post_stream: { stream, posts } });
    });
    await waitFor(() => expect(visibleReplyIds()).toEqual(stream.slice(1)));
    updated = true;
    notify.mockClear();
    const removedAnchor = action === 'refreshReplies' ? { floor: 2, commentId: 101, offset: 12 } : undefined;
    await actAndWait(() => mockTopicScreenProps!.chrome[action](removedAnchor));
    await waitFor(() => expect(read().repliesError?.retryable).toBe(true));
    const expected = mixed ? [102, 103] : [102];
    expect(visibleReplyIds()).toEqual(expected);
    expect(read().topicDetail?.replies.map((reply) => reply.commentId)).toEqual(expected);
    if (removedAnchor) {
      expect(read().readingEntry.location).toMatchObject({ kind: 'reply', target: { commentId: 102 } });
      await act(() => read().readingEntry.onViewportConfirmed());
    }
    expect(notify.mock.calls).toEqual([
      [removedAnchor ? '原回复已删除，部分评论未更新，请重试' : '部分评论未更新，请重试']
    ]);
    allDeleted = true;
    await act(() => read().retryReplies());
    await waitFor(() => expect(read().repliesError).toBeNull());
    expect(visibleReplyIds()).toEqual(mixed ? [103] : []);
    expect(read().topicDetail?.replies.map((reply) => reply.commentId)).toEqual(mixed ? [103] : []);
  }
);

it.each(['deleted', 'placeholder', 'unavailable'] as const)(
  '[TOPIC-04] applies explicit deletion evidence while another linux.do reply is missing (%s)',
  async (kind) => {
    const stream = replyStream(4);
    const deletion =
      kind === 'placeholder'
        ? { ...replyPost(101), user_deleted: true, cooked: '<p>帖子已被作者删除</p>' }
        : deletedPost(101);
    const remaining = kind === 'placeholder' ? [101, 102, 103] : [102, 103];
    let batch: ReturnType<typeof replyPost>[] | undefined;
    await mount(async (url) => {
      const unavailable = kind === 'unavailable' && batch?.length === 1 && batch[0] === deletion;
      if (url.includes('/posts.json')) {
        if (unavailable) return jsonTextResponse({}, { status: 503 });
        return jsonTextResponse({ post_stream: { posts: batch } });
      }
      const posts = unavailable ? [replyPost(100), deletion] : (batch ? [100] : stream).map(replyPost);
      return jsonTextResponse({ ...body, posts_count: stream.length, post_stream: { stream, posts } });
    });
    await waitFor(() => expect(visibleReplyIds()).toEqual([101, 102, 103]));
    batch = [replyPost(101)];
    await act(() => read().refreshTopicReplies());
    await waitFor(() => expect(read().repliesError?.retryable).toBe(true));
    batch = [deletion];
    await act(() => read().retryReplies());
    expect(visibleReplyIds()).toEqual(remaining);
    expect(read().topicDetail?.replies.map((reply) => reply.commentId)).toEqual(remaining);
    if (kind === 'placeholder') expect(read().topicReplies[0]?.contentHtml).toContain('帖子已被作者删除');
    expect(read().repliesError?.retryable).toBe(true);
    batch = [deletion, replyPost(102), replyPost(103)];
    await act(() => read().retryReplies());
    await waitFor(() => expect(read().repliesError).toBeNull());
    expect(visibleReplyIds()).toEqual(remaining);
  }
);

it('[TOPIC-03] retracts a deleted preview reply without advancing a still incomplete interval', async () => {
  const stream = replyStream(4);
  let posts = [100, 101, 103].map(replyPost);
  let available = false;
  await mount(async (url) => {
    if (url.includes('/posts.json'))
      return available
        ? jsonTextResponse({ post_stream: { posts: [replyPost(102)] } })
        : jsonTextResponse({ post_stream: { posts: [] } });
    return jsonTextResponse({ ...body, posts_count: stream.length, post_stream: { stream, posts } });
  });
  await waitFor(() => expect(visibleReplyIds()).toEqual([101, 103]));
  posts = [replyPost(100), deletedPost(101), replyPost(103)];
  await loadNextReplies();
  expect(visibleReplyIds()).toEqual([103]);
  expect(read().replyNextCursor).toMatchObject({ kind: 'cursor', page: 1, offset: 0 });
  available = true;
  await loadNextReplies();
  expect(visibleReplyIds()).toEqual([102, 103]);
  expect(read().replyNextCursor).toBeUndefined();
});

it('[TOPIC-03] honors a deletion returned while filling an incomplete opening preview', async () => {
  const stream = replyStream(4);
  const posts = [replyPost(100), { ...replyPost(101), post_number: undefined }, replyPost(103)];
  await mount(async (url) => {
    if (url.includes('/posts.json')) return jsonTextResponse({ post_stream: { posts: [deletedPost(101)] } });
    return jsonTextResponse({ ...body, posts_count: stream.length, post_stream: { stream, posts } });
  });
  await waitFor(() => expect(visibleReplyIds()).toContain(103));
  expect(visibleReplyIds()).toEqual([103]);
  expect(read().replyNextCursor).toMatchObject({ kind: 'cursor', page: 1, offset: 0 });
});

it.each(['topic', 'reply', 'other topic'] as const)(
  '[TOPIC-04] scopes a quote read denial to its target (%s)',
  async (kind) => {
    const stream = replyStream(3);
    const reference = { source: 'linuxdo' as const, topicId: kind === 'other topic' ? '43' : topic.id, postNumber: 3 };
    const reason = kind === 'reply' ? '当前用户组不可查看该回复' : '当前用户组不可查看该主题';
    const { requests } = await mount(async (url) => {
      if (url.includes('/3.json')) return jsonTextResponse({ errors: [reason] }, { status: 403 });
      return jsonTextResponse({
        ...body,
        posts_count: stream.length,
        post_stream: { stream, posts: [100, 101].map(replyPost) }
      });
    });
    await waitFor(() => expect(visibleReplyIds()).toEqual([101]));
    await actAndWait(() =>
      read().toggleTopicBodyQuote({ reference, instanceKey: topicQuotedPostInstanceKey(topic.id, reference) })
    );
    await waitFor(() => expect(requests.some((url) => url.includes('/3.json'))).toBe(true));
    await waitFor(() => expect(read().loadingQuotedFloors).toEqual({}));
    expect(read().topicDetail?.accessRequirement?.type).toBe(kind === 'topic' ? 'permission' : undefined);
    expect(visibleReplyIds()).toEqual(kind === 'topic' ? [] : [101]);
  }
);

it.each(['whole', 'manual', 'edge', 'target', 'partial'] as const)(
  '[TOPIC-04] stops a linux.do %s read on explicit loss of topic access',
  async (mode) => {
    let restricted = false;
    let partial = false;
    const stream = replyStream(3);
    const { requests } = await mount(async (url) => {
      if (restricted) return jsonTextResponse({ errors: ['当前用户组不可查看该主题'] }, { status: 403 });
      if (url.includes('/posts.json')) return jsonTextResponse({ post_stream: { posts: [replyPost(101)] } });
      const posts = (partial ? [100] : mode === 'edge' || mode === 'target' ? [100, 101] : stream).map(replyPost);
      return jsonTextResponse({ ...body, posts_count: stream.length, post_stream: { stream, posts } });
    });
    await waitFor(() => expect(visibleReplyIds()).toEqual(mode === 'edge' || mode === 'target' ? [101] : [101, 102]));
    if (mode === 'partial') {
      partial = true;
      await act(() => read().refreshTopicReplies());
      await waitFor(() => expect(read().repliesError?.retryable).toBe(true));
    }
    const before = requests.length;
    restricted = true;
    if (mode === 'whole') await act(() => read().refreshWholeTopic());
    else if (mode === 'edge') await loadNextReplies();
    else if (mode === 'target') await actAndWait(() => read().requestLocation({ kind: 'reply', target: { floor: 3 } }));
    else if (mode === 'partial') await act(() => read().retryReplies());
    else await act(() => read().refreshTopicReplies());
    expect(requests.slice(before).filter((url) => url.includes('/t/42'))).toHaveLength(1);
    expect(read().topicDetail?.accessRequirement?.type).toBe('permission');
    expect(visibleReplyIds()).toEqual([]);
    expect(read().repliesError).toBeNull();
  }
);

it('[TOPIC-04] prevents an older opening response from undoing a later linux.do access denial', async () => {
  const stream = replyStream(3);
  const waiting = Promise.withResolvers<void>();
  const pause = Promise.withResolvers<void>();
  let refresh = false;
  let restricted = false;
  await mount(async () => {
    if (restricted) return jsonTextResponse({ errors: ['当前用户组不可查看该主题'] }, { status: 403 });
    if (refresh) {
      waiting.resolve();
      await pause.promise;
    }
    return jsonTextResponse({
      ...body,
      posts_count: stream.length,
      post_stream: { stream, posts: stream.map(replyPost) }
    });
  });
  await waitFor(() => expect(visibleReplyIds()).toEqual([101, 102]));
  refresh = true;
  const { pending } = await actStart(() => read().refreshWholeTopic());
  await waiting.promise;
  try {
    restricted = true;
    await act(() => read().refreshTopicReplies());
    expect(read().topicDetail?.accessRequirement?.type).toBe('permission');
  } finally {
    await actResolveAndWait(pause, () => pending);
  }
  expect(read().topicDetail?.accessRequirement?.type).toBe('permission');
  expect(visibleReplyIds()).toEqual([]);
  restricted = false;
  await act(() => read().refreshWholeTopic());
  expect(visibleReplyIds()).toEqual([101, 102]);
});

it.each(['manual', 'whole', 'target'] as const)(
  '[TOPIC-04] honors a topic denial during a linux.do %s posts batch',
  async (mode) => {
    const stream = replyStream(4);
    let refresh = false;
    await mount(async (url) => {
      if (url.includes('/posts.json'))
        return jsonTextResponse({ errors: ['当前用户组不可查看该主题'] }, { status: 403 });
      const posts = (refresh ? [100, 101, 103] : [100, 101]).map(replyPost);
      return jsonTextResponse({ ...body, posts_count: stream.length, post_stream: { stream, posts } });
    });
    await waitFor(() => expect(visibleReplyIds()).toEqual([101]));
    refresh = true;
    if (mode === 'whole') await act(() => read().refreshWholeTopic());
    else if (mode === 'target') await actAndWait(() => read().requestLocation({ kind: 'reply', target: { floor: 4 } }));
    else await act(() => read().refreshTopicReplies());
    expect(read().topicDetail?.accessRequirement?.type).toBe('permission');
    expect(visibleReplyIds()).toEqual([]);
    expect(read().repliesError).toBeNull();
  }
);

it.each(['plain', 'posts', 'reply with topic link'] as const)(
  '[TOPIC-04] retains readable linux.do content on a %s 403 without topic-level denial',
  async (refusal) => {
    const stream = replyStream(3);
    let refresh = false;
    await mount(async (url) => {
      if (refresh && refusal === 'plain') return jsonTextResponse({}, { status: 403 });
      if (url.includes('/posts.json')) {
        const reason = refusal === 'posts' ? '当前用户组不可查看该回复' : '当前用户组不可查看该回复，请查看该主题。';
        return jsonTextResponse({ errors: [reason] }, { status: 403 });
      }
      const posts = (refresh ? [100] : stream).map(replyPost);
      return jsonTextResponse({ ...body, posts_count: stream.length, post_stream: { stream, posts } });
    });
    await waitFor(() => expect(visibleReplyIds()).toEqual([101, 102]));
    refresh = true;
    await act(() => read().refreshTopicReplies());
    expect(read().topicDetail?.accessRequirement).toBeUndefined();
    expect(visibleReplyIds()).toEqual([101, 102]);
  }
);

it('uses the refreshed linux.do reply set on first reverse sort (TOPIC-03)', async () => {
  const stream = replyStream(3);
  await mount(async () =>
    jsonTextResponse({ ...body, posts_count: stream.length, post_stream: { stream, posts: stream.map(replyPost) } })
  );
  await waitFor(() => expect(visibleReplyIds()).toEqual([101, 102]));
  stream.push(103);
  await act(() => read().refreshTopicReplies());
  await waitFor(() => expect(visibleReplyIds()).toEqual([101, 102, 103]));
  await act(() => mockTopicScreenProps!.session.commands.view.changeReplyOrder('newest'));
  await waitFor(() => expect(visibleReplyIds()).toEqual([103, 102, 101]));
  expect(read().replyNextCursor).toBeUndefined();
});

it('fills the gap before a retained preview reply with retry (TOPIC-03)', async () => {
  const stream = replyStream(57);
  let available = false;
  await mountSparseJump(stream, 57, [101, 156], () => available);
  await waitFor(() => expect(visibleReplyIds()).toEqual([101, 156]));
  available = true;
  await loadNextReplies();
  expect(visibleReplyIds()).toEqual([...stream.slice(1, 31), 156]);
  expect(read().repliesError?.retryable).toBe(true);
  await act(() => read().retryReplies());
  expect(visibleReplyIds()).toEqual(stream.slice(1));
  expect(read().repliesError).toBeNull();
});

it('rejects the previous prepend when a later jump changes its upper bound (TOPIC-03)', async () => {
  const stream = replyStream(25);
  await mount(async (input) => {
    const url = new URL(input);
    if (url.pathname === '/t/42/posts.json')
      return jsonTextResponse({
        post_stream: { posts: url.searchParams.getAll('post_ids[]').map(Number).map(replyPost) }
      });
    const target = /^\/t\/42\/(\d+)\.json$/.exec(url.pathname);
    const posts = target ? [replyPost(Number(target[1]) + 99)] : [100, 101].map(replyPost);
    return jsonTextResponse({ ...body, posts_count: stream.length, post_stream: { stream, posts } });
  });
  await waitFor(() => expect(visibleReplyIds()).toEqual([101]));
  await actAndWait(() => read().requestLocation({ kind: 'reply', target: { floor: 11 } }));
  await waitFor(() => expect(visibleReplyIds()).toEqual([110]));
  const previous = read().loadPreviousReplies;
  await actAndWait(() => read().requestLocation({ kind: 'reply', target: { floor: 21 } }));
  await waitFor(() => expect(visibleReplyIds()).toEqual([120]));
  await actAndWait(() => expect(previous()).resolves.toBe('stale'));
  await act(() => read().loadPreviousReplies());
  expect(visibleReplyIds()).toEqual(stream.slice(1, 21));
});

it('protects loaded linux.do pages when the newest index shrinks and recovers on retry (TOPIC-03)', async () => {
  let stream = [100, 101, 102, 103];
  await mount(async (input) =>
    new URL(input).pathname === '/t/42/posts.json'
      ? jsonTextResponse({ post_stream: { posts: [replyPost(103)] } })
      : jsonTextResponse({ ...body, posts_count: 4, post_stream: { stream, posts: [100, 101, 102].map(replyPost) } })
  );
  await waitFor(() => expect(visibleReplyIds()).toEqual([101, 102]));
  await loadNextReplies();
  await waitFor(() => expect(visibleReplyIds()).toEqual([101, 102, 103]));
  const observed = visibleReplyIds();
  expect(read().replyRowsPartial).toBe(false);
  stream = [100, 101];
  await act(() => mockTopicScreenProps!.session.commands.view.changeReplyOrder('newest'));
  await waitFor(() => expect(read().repliesError).toBeTruthy());
  expect({ rows: visibleReplyIds(), partial: read().replyRowsPartial }).toEqual({ rows: observed, partial: true });
  stream = [100, 101, 102, 103];
  await act(() => read().retryReplies());
  await waitFor(() => expect(visibleReplyIds()).toEqual([103, 102, 101]));
  expect(read().repliesError).toBeNull();
  expect(read().replyRowsPartial).toBe(false);
});

it.each([101, 102])('replaces sparse linux.do replies after hydration of %i recovers (TOPIC-03)', async (gap) => {
  const stream = replyStream(32);
  const embedded = stream.filter((id) => id !== gap);
  let available = false;
  await mountReplyWindow(stream, embedded.map(replyPost), (ids) => (available ? ids.map(replyPost) : undefined));
  await waitFor(() => expect(visibleReplyIds()).toEqual(embedded.slice(1)));
  expect(read().replyRowsPartial).toBe(true);
  expect(read().replyNextCursor).toMatchObject({ page: 1, offset: 0, requireComplete: true });
  available = true;
  await loadNextReplies();
  await waitFor(() => expect(visibleReplyIds()).toEqual(stream.slice(1)));
  expect(read().replyRowsPartial).toBe(true);
  expect(read().replyNextCursor).toMatchObject({ page: 2, offset: 30, requireComplete: true });
  await loadNextReplies();
  await waitFor(() => expect(visibleReplyIds()).toEqual(stream.slice(1)));
  expect(read().replyRowsPartial).toBe(false);
  expect(read().replyNextCursor).toBeUndefined();
});

it('keeps the linux.do reply preview retryable when the indexed read still omits a visible reply (TOPIC-03)', async () => {
  const first = { id: 101, username: 'reader', cooked: '<p>可读正文</p>', created_at: topic.createdAt };
  let status: 'unavailable' | 'empty' | 'complete' = 'unavailable';
  await mount(async (input) => {
    if (new URL(input).pathname === '/t/42/posts.json') {
      if (status === 'unavailable') return jsonTextResponse({}, { status: 503 });
      return jsonTextResponse({ post_stream: { posts: status === 'empty' ? [] : [{ ...first, post_number: 2 }] } });
    }
    return jsonTextResponse({
      ...body,
      posts_count: 3,
      post_stream: {
        stream: [100, 101, 102],
        posts: [...body.post_stream.posts, first, { ...first, id: 102, post_number: 3 }]
      }
    });
  });
  await waitFor(() => expect(visibleReplyIds()).toEqual([101, 102]));
  status = 'empty';
  await loadNextReplies();
  expect(visibleReplyIds()).toEqual([101, 102]);
  expect(read().replyRowsPartial).toBe(true);
  expect(read().replyNextCursor).toMatchObject({ kind: 'cursor', page: 1, offset: 0 });
  status = 'complete';
  await loadNextReplies();
  await waitFor(() => expect(mockTopicScreenProps!.read.topicReplies.map((row) => row.floor)).toEqual([2, 3]));
  expect(read().replyRowsPartial).toBe(false);
  expect(read().replyNextCursor).toBeUndefined();
});

it('manually verifies the NodeSeek Topic and refreshes its original authenticated detail', async () => {
  let handoff: 'closed' | 'open' | 'resuming' = 'closed';
  const nodeTopic: Topic = { ...topic, source: 'nodeseek', url: 'https://www.nodeseek.com/post-42-1', replyCount: 0 };
  const detail: TopicDetail = { ...nodeTopic, contentHtml: '<p>body</p>', replies: [], replyCompleteness: 'complete' };
  const challenge = Object.assign(new Error('NodeSeek 需要完成 Cloudflare 验证'), {
    source: 'nodeseek',
    reason: 'cloudflare'
  });
  const getTopic = jest.fn<ReturnType<ReadGateway['getTopic']>, Parameters<ReadGateway['getTopic']>>(async () => {
    if (handoff !== 'resuming') throw challenge;
    return prepareTopicContent({ ...detail, title: 'Recovered NodeSeek Topic' });
  });
  const verify = jest
    .fn<ReturnType<RequestReadVerification>, Parameters<RequestReadVerification>>(async () => true)
    .mockResolvedValueOnce(false);
  const { view, Harness } = await mount(undefined, {
    topic: nodeTopic,
    verify,
    gateway: {
      getTopic,
      getReadPlan: (source, operation) =>
        resolveForumReadPlan(
          source,
          operation,
          true,
          source === 'nodeseek'
            ? {
                source,
                authenticated: true,
                sessionTransitionPending: handoff !== 'closed',
                identityKey: 'nodeseek:fixture',
                identityTrust: 'confirmed',
                sessionEpoch: 0,
                sourceEnabled: true,
                ...(handoff === 'resuming' ? { foregroundReadDuringHandoff: true } : {})
              }
            : undefined
        )
    }
  });
  await waitFor(() => expect(verify).toHaveBeenCalledTimes(1));
  expect(verify.mock.calls[0]![2].explicit).toBeUndefined();
  await fireEvent.press(view.getByText('去验证'));
  expect(verify).toHaveBeenCalledTimes(2);
  const [site, message, ticket] = verify.mock.calls[1]!;
  expect([site, message, ticket.explicit]).toEqual(['nodeseek', challenge.message, true]);
  handoff = 'open';
  await view.rerender(<Harness />);
  expect(ticket.isCurrent?.()).toBe(true);

  handoff = 'resuming';
  const previous = getTopic.mock.calls.length;
  await actAndWait(() => expect(ticket.resume(new AbortController().signal)).resolves.toBe('completed'));
  expect(getTopic.mock.calls.slice(previous).map(([, request]) => request?.plan?.cacheScope)).toEqual([
    'authenticated:0'
  ]);
  handoff = 'closed';
  await view.rerender(<Harness />);
  await waitFor(() => expect(view.getByText('Recovered NodeSeek Topic')).toBeTruthy());
  expect(view.queryByText('去验证')).toBeNull();
});

it('closes reply reads and writes after the saved opening is denied, then restores them on refresh', async () => {
  let restricted = false;
  let recovered = false;
  const posts = [
    ...body.post_stream.posts,
    ...Array.from({ length: 31 }, (_, index) => ({
      id: 101 + index,
      post_number: 2 + index,
      username: 'reader',
      cooked: `<p>回复 ${index + 1}</p>`,
      created_at: topic.createdAt
    }))
  ];
  const { view, navigationRef, account, requests, notify } = await mount(async (url) => {
    if (restricted) return jsonTextResponse({ errors: ['当前用户组不可查看该主题'] }, { status: 403 });
    if (url.includes('/posts.json')) return jsonTextResponse({ post_stream: { posts: [posts.at(-1)] } });
    return jsonTextResponse(
      recovered
        ? {
            ...body,
            posts_count: posts.length,
            post_stream: { posts: posts.slice(0, 31), stream: posts.map(({ id }) => id) }
          }
        : body
    );
  });
  await waitFor(() => expect(view.getByText('Recovered topic')).toBeTruthy());
  expect(mockTopicScreenProps?.actions.decisionFor({ action: 'reply' })).toEqual({ allowed: true, reason: 'allowed' });
  const detailKey = mockTopicScreenProps!.read.topicQueryKey;
  const epoch = account().read.forumSessionEpochs.linuxdo;
  const plan = account().read.readGateway.getReadPlan('linuxdo', 'replies');
  const replyKey = forumQueryKeys.replies(detailKey, 'oldest', plan.cacheScope);
  const initial = {
    pages: [
      {
        position: { kind: 'start' },
        items: [{ author: 'reader', commentId: 101, contentHtml: '原回复', createdAt: topic.createdAt }],
        currentPage: 1,
        currentOffset: 0,
        hasMore: true,
        nextPage: 2,
        nextOffset: 30,
        completeness: 'complete'
      }
    ]
  };
  await act(() => appQueryClient.setQueryData(replyKey, initial));
  await waitFor(() => expect(read().replyNextCursor).toBeDefined());
  const oldActions = mockTopicScreenProps!.read;

  await act(() => navigationRef.navigate('TopicComposer', { kind: 'edit', source: 'linuxdo', topicId: '42' }));
  restricted = true;
  await act(async () => {
    const ticket = await account().write.ensureWritableSession('linuxdo');
    refreshEditedTopic(
      appQueryClient,
      () => ({ ...account().read.readGateway, ...account().write, notify }),
      ticket,
      '42',
      'saved'
    );
    navigationRef.goBack();
  });
  await waitFor(() => expect(view.getByText('受限帖子')).toBeTruthy());
  expect(account().read.forumSessionEpochs.linuxdo).toBe(epoch);
  expect(mockTopicScreenProps?.article.topic?.accessRequirement?.type).toBe('permission');
  expect(mockTopicScreenProps?.actions.decisionFor({ action: 'reply' })).toEqual({
    allowed: false,
    reason: 'object-forbidden'
  });
  const denied = mockTopicScreenProps!.read;
  const before = requests.length;
  await actAndWait(() => expect(denied.loadMoreReplies({ silent: true })).resolves.toBe('stale'));
  await actAndWait(() => expect(oldActions.loadMoreReplies({ silent: true })).resolves.toBe('stale'));
  await actAndWait(() => expect(oldActions.loadPreviousReplies({ silent: true })).resolves.toBe('stale'));
  await actAndWait(() => expect(oldActions.refreshTopicReplies()).resolves.toBe('stale'));
  await actAndWait(() =>
    expect(oldActions.requestLocation({ kind: 'reply', target: { floor: 50 } })).resolves.toBe('stale')
  );
  expect(denied.replyNextCursor).toBeUndefined();
  expect(denied.replyPreviousCursor).toBeUndefined();
  expect(denied.topicReplies).toEqual([]);
  expect(requests.slice(before)).toEqual([]);
  expect(appQueryClient.getQueryData(replyKey)).toBeUndefined();

  restricted = false;
  recovered = true;
  await act(() => denied.refreshWholeTopic());
  await waitFor(() => expect(read().replyNextCursor).toBeDefined());
  expect(mockTopicScreenProps?.read.topicReplies.find((row) => row.commentId === 101)?.contentHtml).toContain('回复 1');
  expect(mockTopicScreenProps?.actions.decisionFor({ action: 'reply' })).toEqual({ allowed: true, reason: 'allowed' });
  await loadNextReplies();
  expect(visibleReplyIds()).toContain(131);
  expect(read().replyNextCursor).toBeUndefined();
});

async function returnToForum(view: Awaited<ReturnType<typeof mount>>['view']) {
  await waitFor(() => expect(view.getByTestId('verification-webview')).toBeTruthy());
  const challenge = view.getByTestId('verification-webview');
  await fireEvent(challenge, 'loadStart', { nativeEvent: { url: 'https://cdk.linux.do/login', loading: true } });
  for (const message of cdkReadyMessages('https://cdk.linux.do/login:1234'))
    await fireEvent(challenge, 'message', message);
  await waitFor(() =>
    expect(view.getByTestId('verification-webview').props.source.uri).toBe('https://linux.do/latest')
  );
  const observe = (hasSessionInitialization: boolean) =>
    fireEvent(
      view.getByTestId('verification-webview'),
      'message',
      linuxDoWebViewMessage('https://linux.do', {
        documentKey: 'https://linux.do/latest:1235',
        userAgent: 'Saved fixture browser UA',
        status: 'logged-in',
        hasChallengeMarker: false,
        hasSessionInitialization
      })
    );
  await observe(false);
  return () => observe(true);
}

it('opens security verification for like configuration and token challenges without submitting a like', async () => {
  const configUrl = 'https://linux.do/latest';
  let configBlocked = true;
  const { view, account, requests } = await mount(
    async () =>
      Response.json({
        ...body,
        post_stream: {
          posts: [{ ...body.post_stream.posts[0], actions_summary: [{ id: 2, can_act: true }] }]
        }
      }),
    undefined,
    async (url) =>
      configBlocked || url.endsWith('/session/csrf')
        ? new Response('<title>Just a moment...</title>', {
            status: 403,
            headers: { 'cf-mitigated': 'challenge', 'content-type': 'text/html' }
          })
        : reactionSettings()
  );
  await waitFor(() => expect(mockTopicScreenProps?.article.topic?.commentId).toBe(100));
  const epoch = account().read.forumSessionEpochs.linuxdo;
  const key = forumQueryKeys.interactionConfig(epoch);

  const { pending } = await actStart(() => mockTopicScreenProps!.actions.reactToPost(100));
  const hidden = await view.findByTestId('verification-webview', { includeHiddenElements: true });
  expect(hidden.props.source.uri).toBe(configUrl);
  mockVerificationInjectJavaScript.mockClear();
  await fireEvent(hidden, 'loadEnd');
  const script = mockVerificationInjectJavaScript.mock.calls.at(-1)?.[0];
  const postMessage = jest.fn<void, [string]>();
  runInNewContext(script, {
    window: { ReactNativeWebView: { postMessage } },
    location: new URL(configUrl),
    document: {
      title: 'Just a moment...',
      body: { innerText: 'Verify you are human' },
      querySelector: () => null,
      querySelectorAll: () => []
    },
    navigator: {},
    performance,
    clearTimeout
  });
  expect(postMessage).toHaveBeenCalledTimes(1);
  await fireEvent(hidden, 'httpError', { nativeEvent: { url: configUrl, statusCode: 403 } });
  await fireEvent(hidden, 'message', { nativeEvent: { url: configUrl, data: postMessage.mock.calls[0]![0] } });
  await actAndWait(() => expect(pending).resolves.toMatchObject({ receipt: 'not-sent' }));

  expect(await view.findByText('linux.do 安全验证')).toBeTruthy();
  expect((await view.findByTestId('verification-webview')).props.source.uri).toBe('https://cdk.linux.do/');
  expect(appQueryClient.getQueryData(key)).toBeUndefined();
  const completeInitialization = await returnToForum(view);
  configBlocked = false;
  const before = requests.length;
  await fireEvent.press(view.getByText('检测并继续'));
  await completeInitialization();
  await waitFor(() => expect(appQueryClient.getQueryData(key)).toMatchObject({ reactionForLike: 'heart' }));
  expect(requests.slice(before)).toEqual([configUrl]);
  expect(requests.some((url) => /\/session\/csrf|\/discourse-reactions\/|\/post_actions/.test(url))).toBe(false);
  expect(account().read.forumSessionEpochs.linuxdo).toBe(epoch);
  await waitFor(() => expect(view.queryByTestId('verification-webview')).toBeNull());

  const beforeToken = requests.length;
  await actAndWait(() =>
    expect(mockTopicScreenProps!.actions.reactToPost(100)).resolves.toMatchObject({ receipt: 'not-sent' })
  );
  expect(await view.findByText('linux.do 安全验证')).toBeTruthy();
  expect((await view.findByTestId('verification-webview')).props.source.uri).toBe('https://cdk.linux.do/');
  expect(
    requests.slice(beforeToken).filter((url) => /\/session\/csrf|\/discourse-reactions\/|\/post_actions/.test(url))
  ).toEqual(['https://linux.do/session/csrf']);
});

it('cancels a long-image export when opening login revokes private topic reads at the same epoch', async () => {
  const capture = Promise.withResolvers<Awaited<ReturnType<typeof captureLongTopicImage>>>();
  jest.mocked(captureLongTopicImage).mockClear().mockReturnValueOnce(capture.promise);
  jest.mocked(saveLocalImageFileToLibrary).mockClear();
  const release = jest.fn();
  const privateText = 'Private fixture article';
  const publicText = 'Anonymous replacement article';
  const { view, account } = await mount(async (_url, init) =>
    Response.json({
      ...body,
      post_stream: {
        posts: body.post_stream.posts.map((post) => ({
          ...post,
          cooked: `<p>${init?.credentials === 'omit' ? publicText : privateText}</p>`
        }))
      }
    })
  );
  const captured = { uri: 'file:///synthetic-private-artifact.png', release };
  try {
    await waitFor(() => expect(view.getByText('Recovered topic')).toBeTruthy());
    expect(account().read.readGateway.getReadPlan('linuxdo', 'topic')).toMatchObject({ lane: 'authenticated' });
    const epoch = account().read.forumSessionEpochs.linuxdo;
    await act(() => mockTopicScreenProps?.chrome.share!());
    await fireEvent.press(view.getByRole('button', { name: '生成长图' }));
    expect(view.getByText(privateText)).toBeTruthy();
    await fireEvent(view.getByTestId('topic-share-content'), 'contentSizeChange', 360, 1000);
    await fireEvent.press(view.getByRole('button', { name: '保存到相册' }));
    await waitFor(() => expect(captureLongTopicImage).toHaveBeenCalledTimes(1));
    const [, signal] = jest.mocked(captureLongTopicImage).mock.calls[0]!;

    await act(async () => account().center.handleAccountCenterCommand({ type: 'open-login', site: 'linuxdo' }));
    expect(account().read.forumSessionEpochs.linuxdo).toBe(epoch);
    expect(account().read.readGateway.getReadPlan('linuxdo', 'topic')).toMatchObject({ lane: 'public' });
    await waitFor(() => expect(mockTopicScreenProps?.article.topic?.contentHtml).toContain(publicText));
    await act(async () => capture.resolve(captured));

    expect(signal.aborted).toBe(true);
    expect(saveLocalImageFileToLibrary).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
    expect(view.queryByRole('header', { name: '正文长图', includeHiddenElements: true })).toBeNull();
  } finally {
    capture.resolve(captured);
    await view.unmount();
    await saveAccountSessionSnapshot(linuxDoSnapshot(), { isCurrent: () => true, completeHandoff: true });
  }
});

it.each(['author', 'topic', 'settings', 'edit'])(
  'ignores queued %s navigation after leaving the topic and permits revisiting after return',
  async (destination) => {
    const { view, navigationRef } = await mount(async (url) =>
      jsonTextResponse(
        url.includes('/t/43.json')
          ? { ...body, id: 43, title: 'Related topic' }
          : destination === 'edit'
            ? { ...body, details: { can_edit: true } }
            : body
      )
    );
    await waitFor(() => expect(view.getByText('Recovered topic')).toBeTruthy());
    const chrome = mockTopicScreenProps?.chrome;
    if (!chrome) throw new Error('Expected the mounted Topic route navigation actions');
    if (destination === 'edit' && !chrome.editTopic) throw new Error('Expected the editable topic action');
    const author: UserReference = testForumUser('linuxdo', '7', 'author');
    const openDestination =
      destination === 'author'
        ? () => chrome.openUser(author)
        : destination === 'topic'
          ? () => chrome.openTopic({ ...topic, id: '43', url: 'https://linux.do/t/43' })
          : destination === 'edit'
            ? chrome.editTopic!
            : chrome.openReadingSettings;
    const routeName =
      destination === 'author'
        ? 'User'
        : destination === 'topic'
          ? 'Topic'
          : destination === 'edit'
            ? 'TopicComposer'
            : 'ReadingSettings';
    await act(() => {
      openDestination();
      openDestination();
      chrome.openUser({ ...author, id: '8', username: 'another-author' });
      chrome.back();
    });
    expect(navigationRef.getRootState()?.routes.map((route) => route.name)).toEqual(['Topic', routeName]);
    if (destination === 'author') expect(view.getByText('用户 author')).toBeTruthy();
    if (destination === 'edit') expect(view.getByText('编辑帖子 42')).toBeTruthy();
    await act(() => navigationRef.goBack());
    expect(view.getByText('Recovered topic')).toBeTruthy();
    await act(() => openDestination());
    expect(navigationRef.getRootState()?.routes.map((route) => route.name)).toEqual(['Topic', routeName]);
  }
);

it('keeps a queued favorite tap from a covered topic from changing local data', async () => {
  const { view, navigationRef, readerCommit } = await mount(async () => jsonTextResponse(body));
  await waitFor(() => expect(view.getByText('Recovered topic')).toBeTruthy());
  const chrome = mockTopicScreenProps!.chrome;
  await act(() => {
    chrome.openReadingSettings();
    expect(navigationRef.getCurrentRoute()?.name).toBe('ReadingSettings');
    chrome.toggleFavorite?.();
  });
  expect(readerCommit).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'favorite' }));

  await act(() => navigationRef.goBack());
  await act(() => mockTopicScreenProps!.chrome.toggleFavorite?.());
  expect(readerCommit).toHaveBeenCalledWith(expect.objectContaining({ type: 'favorite', enabled: true }));
});

it.each(['private_message', 'regular'])(
  'only opens local history and favorite after a notification topic is confirmed regular (%s)',
  async (archetype) => {
    const response = Promise.withResolvers<Response>();
    const readTopic = jest.fn<ReturnType<Fetcher>, Parameters<Fetcher>>(() => response.promise);
    const preview = await notificationAdapters.linuxdo.loadDetail(
      {
        source: 'linuxdo',
        id: 'mention:42',
        kind: 'mention',
        actor: { name: 'alice' },
        title: 'Mention in a topic',
        unread: false,
        createdAt: topic.createdAt,
        target: { type: 'topic-post', topicId: '42', postId: '100', postNumber: 1, url: topic.url }
      },
      {
        identityKey: 'linuxdo:alice',
        userId: 'alice',
        fetcher: async () => Response.json({ id: 100, topic_id: 42, cooked: '<p>mention</p>' })
      }
    );
    if (!preview.topic) throw new Error('Missing notification topic fixture');
    const { view, readerCommit } = await mount(readTopic, undefined, undefined, {
      topic: preview.topic
    });
    await waitFor(() => expect(readTopic).toHaveBeenCalled());
    expect(mockTopicScreenProps?.chrome.toggleFavorite).toBeUndefined();
    expect(readerCommit).not.toHaveBeenCalled();

    await act(() => response.resolve(Response.json({ ...body, archetype })));
    await view.findByText('Recovered topic');
    const favorite = mockTopicScreenProps?.chrome.toggleFavorite;
    if (archetype === 'private_message') {
      expect(favorite).toBeUndefined();
      expect(readerCommit).not.toHaveBeenCalled();
    } else {
      expect(favorite).toBeDefined();
      expect(readerCommit.mock.calls.filter(([command]) => command.type === 'visit')).toHaveLength(1);
      await act(() => favorite?.());
      expect(readerCommit).toHaveBeenCalledWith(expect.objectContaining({ type: 'favorite', enabled: true }));
    }
  }
);

it.each([
  { name: 'private message became public', opening: 'private_message', current: 'regular', canEdit: true, writes: 0 },
  {
    name: 'exact post lost edit permission',
    opening: 'private_message',
    current: 'private_message',
    canEdit: false,
    writes: 0
  },
  {
    name: 'confirmed private message',
    opening: 'private_message',
    current: 'private_message',
    canEdit: true,
    writes: 2
  },
  { name: 'closed public topic', opening: 'regular', current: 'regular', canEdit: true, writes: 2 }
])(
  'checks the topic and post before editing or uploading from Topic when $name',
  async ({ opening, current, canEdit, writes }) => {
    const edited = {
      id: 101,
      topic_id: 42,
      post_number: 2,
      username: 'alice',
      can_edit: true,
      cooked: '<p>Old text</p>',
      raw: 'Old text',
      created_at: topic.createdAt
    };
    const initialData = {
      ...body,
      archetype: opening,
      closed: true,
      details: {},
      posts_count: 2,
      highest_post_number: 2,
      post_stream: { stream: [100, 101], posts: [...body.post_stream.posts, edited] }
    };
    const privateTopic = opening === 'private_message';
    const preview = privateTopic
      ? await notificationAdapters.linuxdo.loadDetail(
          privateConversationMessage('42', {
            source: 'linuxdo',
            id: 'pm:42',
            actor: { name: 'alice' },
            title: 'Private fixture',
            unread: false,
            createdAt: topic.createdAt
          }),
          {
            identityKey: 'linuxdo:alice',
            userId: 'alice',
            username: 'alice',
            fetcher: async () => Response.json(initialData)
          }
        )
      : undefined;
    if (privateTopic && !preview?.topic) throw new Error('Missing notification topic fixture');
    const entry = preview?.topic
      ? { ...preview.topic, privateMessageScope: { identityKey: 'linuxdo:alice', sessionEpoch: 0 } }
      : topic;
    let topicData = initialData;
    const dispatched: string[] = [];
    const { view } = await mount(
      async () => Response.json(topicData),
      undefined,
      async (url, init) => {
        const withUrl = (response: Response) => withResponseUrl(response, url);
        if (url.endsWith('/csrf')) return Response.json({ csrf: 'fixture' });
        if (url.endsWith('/latest')) return withUrl(new Response('<html></html>'));
        if (url.endsWith('/site.json'))
          return withUrl(Response.json({ site_settings: { authorized_extensions: 'png', max_image_size_kb: 4096 } }));
        if (url.endsWith('/session/current.json'))
          return withUrl(Response.json({ current_user: { id: 1, username: 'alice' } }));
        if (init?.method === 'GET' || !init?.method) return Response.json(edited);
        dispatched.push(`${init.method} ${new URL(String(url)).pathname}`);
        return mockUploadReceipt(
          Response.json(
            init.method === 'PUT'
              ? { post: { ...edited, raw: 'Revised text', cooked: '<p>Revised text</p>' } }
              : { short_url: 'upload://edit.png' }
          ),
          url
        );
      },
      { topic: entry }
    );
    await view.findByText('Recovered topic');
    const reply = await waitFor(() => {
      const post = mockTopicScreenProps?.read.topicReplies.find(({ commentId }) => commentId === 101);
      if (!post) throw new Error('Fixture reply is missing from Topic');
      return post;
    });
    await act(async () => mockTopicScreenProps!.actions.editReply(reply));
    expect(mockTopicScreenProps?.session.state.replyComposerIntent.kind).toBe('edit');
    const snapshot = nonEmptyRichSnapshot(1, 'Revised text');
    await act(() => mockTopicScreenProps!.session.commands.composer.changeSnapshot(snapshot));
    const currentPost = { ...edited, can_edit: canEdit };
    topicData = {
      ...initialData,
      archetype: current,
      post_stream: { ...initialData.post_stream, posts: [...body.post_stream.posts, currentPost] }
    };
    jest.mocked(DocumentPicker.getDocumentAsync).mockResolvedValueOnce({
      canceled: false,
      assets: [{ uri: 'file:///edit.png', name: 'edit.png', mimeType: 'image/png', lastModified: 0 }]
    });
    await actAndWait(() => mockTopicScreenProps!.actions.uploadReplyImageMarkup());
    await act(async () => mockTopicScreenProps!.actions.submitReply(snapshot, acceptSubmission));
    expect(dispatched).toEqual(writes ? ['POST /uploads.json', 'PUT /posts/101.json'] : []);
    if (!writes) expect(mockTopicScreenProps?.session.state.replyContent).toBe('Revised text');
    else {
      await act(() => mockTopicScreenProps!.session.commands.view.changeReplyOrder('newest'));
      await waitFor(() => expect(read().topicReplies[0]?.contentMarkdown).toBe('Revised text'));
    }
  }
);

it('keeps a covered topic from opening the browser through either of its existing link actions', async () => {
  const { view, navigationRef } = await mount(async () => jsonTextResponse(body));
  await waitFor(() => expect(view.getByText('Recovered topic')).toBeTruthy());
  const openOriginal = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
  const openBrowser = jest.spyOn(WebBrowser, 'openBrowserAsync').mockRejectedValue(new Error('test browser'));
  const { chrome, html } = mockTopicScreenProps!;
  const externalUrl = 'https://example.invalid/forum-help';
  const pressExternalLink = () =>
    html.htmlRenderersProps.a?.onPress?.(
      { stopPropagation: jest.fn() } as never,
      externalUrl,
      {} as never,
      {} as never
    );

  await act(() => {
    chrome.openReadingSettings();
    expect(navigationRef.getCurrentRoute()?.name).toBe('ReadingSettings');
    chrome.openOriginal(topic.url);
    pressExternalLink();
  });
  expect({ original: openOriginal.mock.calls.length, browser: openBrowser.mock.calls.length }).toEqual({
    original: 0,
    browser: 0
  });

  await act(() => navigationRef.goBack());
  await act(() => {
    mockTopicScreenProps!.chrome.openOriginal(topic.url);
    pressExternalLink();
  });
  expect(openOriginal).toHaveBeenCalledWith(topic.url);
  expect(openBrowser).toHaveBeenCalledWith(externalUrl);
});

it('[TOPIC-01, TOPIC-03] rejects same-topic jumps outside the active visit and keeps mounted HTML links usable', async () => {
  const stream = replyStream(3);
  const { view, Harness, navigationRef } = await mountReplyWindow(stream, stream.map(replyPost), (ids) =>
    ids.map(replyPost)
  );
  await waitFor(() => expect(visibleReplyIds()).toEqual([101, 102]));
  const { chrome, html, session } = mockTopicScreenProps!;
  const wake = jest.spyOn(session.commands.position, 'interact');
  const jump = () => chrome.openTopic(topic, { kind: 'opening' });
  const pressLink = () => {
    html.htmlRenderersProps.a?.onPress?.(
      { stopPropagation: jest.fn() } as never,
      'https://linux.do/t/42/3',
      {} as never,
      {} as never
    );
  };
  await act(() => session.commands.view.changeReplyFilter('images'));
  const before = navigationRef.getCurrentRoute()?.params;
  await view.rerender(<Harness active={false} />);
  await act(() => {
    jump();
    pressLink();
  });
  expect(wake).not.toHaveBeenCalled();
  await view.rerender(<Harness />);
  await act(jump);
  expect(wake).not.toHaveBeenCalled();
  expect(navigationRef.getCurrentRoute()?.params).toEqual(before);
  expect(mockTopicScreenProps!.session.state.filters.replyFilter).toBe('images');
  expect(mockTopicScreenProps!.html.htmlRenderers).toBe(html.htmlRenderers);
  expect(mockTopicScreenProps!.html.htmlRenderersProps).toBe(html.htmlRenderersProps);
  await act(pressLink);
  expect(wake).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(read().readingEntry.targetReplyKey).toBe('comment:102'));
  expect(mockTopicScreenProps!.session.state.filters.replyFilter).toBe('all');
});

it('retains the real route detail transport when the app backgrounds and displays its original result on return', async () => {
  const response = Promise.withResolvers<Response>();
  let signal: AbortSignal | undefined;
  const transport = jest.fn(async (_url: string, init?: RequestInit) => {
    signal = init?.signal ?? undefined;
    return response.promise;
  });
  const { view, Harness } = await mount(transport);
  await waitFor(() => expect(transport).toHaveBeenCalledTimes(1));
  expect(mockTopicScreenProps?.actions.decisionFor({ action: 'reply' })).toEqual({
    allowed: false,
    reason: 'object-forbidden'
  });
  await view.rerender(<Harness active={false} />);
  expect(signal?.aborted).toBe(false);
  await act(async () => response.resolve(jsonTextResponse(body)));
  await view.rerender(<Harness />);
  await waitFor(() => expect(view.getByText('Recovered topic')).toBeTruthy());
  expect(mockTopicScreenProps?.actions.decisionFor({ action: 'reply' })).toEqual({ allowed: true, reason: 'allowed' });
  expect(transport).toHaveBeenCalledTimes(1);
});

it('presents backgrounded route target verification once on return and resumes the exact window', async () => {
  const firstTarget = Promise.withResolvers<Response>();
  const targetPath = '/t/42/90.json';
  const targetPost = {
    id: 190,
    post_number: 90,
    username: 'bob',
    cooked: '<p>Target reply</p>',
    created_at: topic.createdAt
  };
  const loaded = { ...body, archetype: 'regular', posts_count: 2 };
  const targets = jest
    .fn<ReturnType<Fetcher>, Parameters<Fetcher>>()
    .mockReturnValueOnce(firstTarget.promise)
    .mockImplementation(async () =>
      Response.json({
        ...loaded,
        post_stream: { stream: [100, 190], posts: [...body.post_stream.posts, targetPost] }
      })
    );
  const { view, Harness, account } = await mount(
    (url, init) => (new URL(url).pathname === targetPath ? targets(url, init) : Promise.resolve(Response.json(loaded))),
    undefined,
    undefined,
    { topic, location: { kind: 'reply', target: { floor: 90 } } }
  );
  const before = jest.mocked(setLinuxDoCookieResponseBarrier).mock.calls.length;
  await waitFor(() => expect(targets).toHaveBeenCalledTimes(1));
  await view.rerender(<Harness active={false} />);
  await act(() =>
    firstTarget.resolve(new Response('challenge', { status: 403, headers: { 'cf-mitigated': 'challenge' } }))
  );
  await waitFor(() => expect(mockTopicScreenProps?.read.loadingMoreReplies).toBe(false));
  expect(account().hosts.linuxDoVerificationVisible).toBe(false);
  expect(targets).toHaveBeenCalledTimes(1);

  await view.rerender(<Harness />);
  await waitFor(() => expect(account().hosts.linuxDoVerificationVisible).toBe(true));
  expect(targets).toHaveBeenCalledTimes(1);
  expect(
    jest
      .mocked(setLinuxDoCookieResponseBarrier)
      .mock.calls.slice(before)
      .filter(([blocked, reason]) => blocked && reason === 'surface-open')
  ).toHaveLength(1);
  const initialize = await returnToForum(view);
  await fireEvent.press(view.getByText('检测并继续'));
  await initialize();
  await waitFor(() => expect(mockTopicScreenProps?.read.topicReplies.map((reply) => reply.floor)).toContain(90));
  expect(targets).toHaveBeenCalledTimes(2);
});

it('settles a backgrounded route at the original direct and hidden-browser deadlines without restarting on return', async () => {
  jest.useFakeTimers();
  mockStallHiddenRead = true;
  let mounted: Awaited<ReturnType<typeof mount>> | undefined;
  let signal: AbortSignal | undefined;
  const transport = jest.fn(async (_url: string, init?: RequestInit) => {
    signal = init?.signal ?? undefined;
    return new Promise<Response>(() => undefined);
  });
  try {
    mounted = await mount(transport);
    const { view, Harness } = mounted;
    expect(transport).toHaveBeenCalledTimes(1);
    await act(async () => jest.advanceTimersByTimeAsync(4_000));
    await view.rerender(<Harness active={false} />);
    expect(signal?.aborted).toBe(false);

    // The production direct transport gets 8 s; its real WebView fallback then gets 15 s.
    await act(async () => jest.advanceTimersByTimeAsync(3_999));
    expect(signal?.aborted).toBe(false);
    expect(view.queryByTestId('verification-webview')).toBeNull();
    await act(async () => jest.advanceTimersByTimeAsync(1));
    expect(signal?.aborted).toBe(true);
    expect(view.getByTestId('verification-webview')).toBeTruthy();
    await act(async () => jest.advanceTimersByTimeAsync(14_999));
    expect(view.queryByText('topic-error', { includeHiddenElements: true })).toBeNull();
    await act(async () => jest.advanceTimersByTimeAsync(1));
    expect(
      view.getByLabelText('linux.do 页面读取超时', { includeHiddenElements: true }).props.accessibilityState
    ).toEqual({
      busy: false
    });

    await view.rerender(<Harness />);
    await act(async () => jest.advanceTimersByTimeAsync(1_000));
    expect(view.getByLabelText('linux.do 页面读取超时').props.accessibilityState).toEqual({ busy: false });
    expect(view.queryByTestId('verification-webview')).toBeNull();
    expect(transport).toHaveBeenCalledTimes(1);
  } finally {
    await mounted?.view.unmount();
    mockStallHiddenRead = false;
    jest.useRealTimers();
  }
});

it('resumes the first cold linux.do read after navigation cancels it and returns to the retained route', async () => {
  let signal: AbortSignal | undefined;
  const transport = jest
    .fn<ReturnType<Fetcher>, Parameters<Fetcher>>()
    .mockImplementationOnce((_url, init) => {
      signal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new DOMException('Canceled fixture read', 'AbortError')), {
          once: true
        });
      });
    })
    .mockResolvedValueOnce(jsonTextResponse(body));
  const mountsBefore = mockTopicScreenMount.mock.calls.length;
  const { view } = await mount(transport);
  await waitFor(() => expect(transport).toHaveBeenCalledTimes(1));
  expect(mockTopicScreenMount).toHaveBeenCalledTimes(mountsBefore + 1);
  expect(view.getByText('topic-pending').props.accessibilityState).toEqual({ busy: true });
  await fireEvent.press(view.getByText('离开详情'));
  expect(signal?.aborted).toBe(true);
  expect(mockTopicScreenMount).toHaveBeenCalledTimes(mountsBefore + 1);
  await fireEvent.press(view.getByText('返回详情'));
  await waitFor(() => expect(view.getByText('Recovered topic').props.accessibilityState).toEqual({ busy: false }));
  expect(mockTopicScreenMount).toHaveBeenCalledTimes(mountsBefore + 1);
  expect(transport).toHaveBeenCalledTimes(2);
});

it('reopens Account verification after cancellation and explicitly refreshes the current Topic once', async () => {
  const { view, requests, allow } = await mount();
  await waitFor(() => expect(view.getByText('topic-error')).toBeTruthy());
  await fireEvent.press(view.getByText('取消验证'));
  await act(async () => fireEvent.press(view.getByText('去验证')));
  await waitFor(() => expect(view.getByText('检测并继续')).toBeTruthy());
  await fireEvent.press(view.getByText('取消验证'));
  await act(async () => fireEvent.press(view.getByText('去验证')));
  await waitFor(() => expect(view.getByText('检测并继续')).toBeTruthy());
  const completeInitialization = await returnToForum(view);
  const before = requests.length;
  allow();
  await fireEvent.press(view.getByText('检测并继续'));
  expect(view.getByTestId('verification-webview')).toBeTruthy();
  expect(requests).toHaveLength(before);
  await completeInitialization();
  await waitFor(() => expect(view.getByText('Recovered topic')).toBeTruthy());
  expect(requests.slice(before)).toEqual([expect.stringContaining('/t/42.json')]);
  expect(view.queryByText('检测并继续')).toBeNull();
  const confirmed = requests.length;
  await fireEvent.press(view.getByText('离开详情'));
  await fireEvent.press(view.getByText('返回详情'));
  await waitFor(() => expect(view.getByText('Recovered topic')).toBeTruthy());
  expect(requests).toHaveLength(confirmed);
});

it('discards a late whole-topic refresh when verification is closed and can verify again', async () => {
  const pending = Promise.withResolvers<Response>();
  let attempt = 'challenge';
  let canceledSignal: AbortSignal | null | undefined;
  const { view } = await mount(async (_url, init) => {
    if (attempt === 'challenge') {
      return new Response('<title>Just a moment...</title>', {
        status: 403,
        headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' }
      });
    }
    if (attempt === 'pending') {
      canceledSignal = init?.signal;
      return pending.promise;
    }
    return Response.json({ ...body, title: 'Fresh verification result' });
  });
  try {
    await view.findByText('topic-error', { includeHiddenElements: true });
    await fireEvent.press(view.getByText('取消验证'));
    await act(async () => fireEvent.press(view.getByText('去验证')));
    const initialize = await returnToForum(view);
    attempt = 'pending';
    await fireEvent.press(view.getByText('检测并继续'));
    await initialize();
    await waitFor(() => expect(canceledSignal).toBeTruthy());

    await fireEvent.press(view.getByText('取消验证'));
    expect(canceledSignal?.aborted).toBe(true);
    await act(() => pending.resolve(Response.json({ ...body, title: 'Canceled verification result' })));
    expect(mockTopicScreenProps?.article.topic?.title).not.toBe('Canceled verification result');

    await act(async () => fireEvent.press(view.getByText('去验证')));
    const initializeAgain = await returnToForum(view);
    attempt = 'fresh';
    await fireEvent.press(view.getByText('检测并继续'));
    await initializeAgain();
    expect(await view.findByText('Fresh verification result')).toBeTruthy();
    expect(view.queryByText('检测并继续')).toBeNull();
  } finally {
    pending.resolve(Response.json(body));
    await view.unmount();
  }
});

it.each(['background', 'identity', 'source', 'route'] as const)(
  'drops a pending manual recovery after %s changes',
  async (exit) => {
    const { view, Harness, requests, allow, account } = await mount();
    await waitFor(() => expect(view.getByText('topic-error')).toBeTruthy());
    await fireEvent.press(view.getByText('取消验证'));
    await actAndWait(() => fireEvent.press(view.getByText('去验证')));
    expect(account().hosts.linuxDoVerificationVisible).toBe(true);
    await waitFor(() => expect(view.getByText('检测并继续')).toBeTruthy());
    const completeInitialization = await returnToForum(view);
    const handoff = Promise.withResolvers<void>();
    const beginHandoff = jest.fn(() => handoff.promise);
    jest.mocked(setLinuxDoCookieResponseBarrier).mockImplementationOnce(beginHandoff);
    allow();
    await fireEvent.press(view.getByText('检测并继续'));
    await completeInitialization();
    await waitFor(() => expect(beginHandoff).toHaveBeenCalledTimes(1));
    const before = requests.length;
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    if (exit === 'identity') {
      await act(async () => {
        await switchLinuxDoAccount(account(), 'bob');
        await jest.advanceTimersByTimeAsync(0);
      });
    } else if (exit === 'route') await fireEvent.press(view.getByText('离开详情'));
    else await view.rerender(<Harness active={exit !== 'background'} enabled={exit !== 'source'} />);
    if (exit === 'identity') {
      // The new account owns a fresh read even while the prior handoff is still blocked.
      await waitFor(() => expect(view.getByText('Recovered topic')).toBeTruthy());
    } else expect(requests).toHaveLength(before);
    const beforeRelease = requests.length;
    await actResolveAndWait(handoff, () => jest.advanceTimersByTimeAsync(0));
    expect(requests).toHaveLength(beforeRelease);
    if (exit !== 'identity') expect(view.queryByText('Recovered topic')).toBeNull();
  }
);
