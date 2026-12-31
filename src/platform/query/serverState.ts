import { hashKey, QueryClient, type QueryKey } from '@tanstack/react-query';
import { userProfileIdentity } from '@/domain/forum/entityKeys';
import type { SearchSort } from '@/domain/forum/feed';
import type { SearchRequestFilter } from '@/domain/forum/searchFilters';
import { accountUserIdentityKey } from '@/domain/session/siteSessionState';
import type { WritableSessionTicket } from '@/domain/session/writableSessionGate';
import { isRecord } from '@/domain/shared/record';
import {
  isSessionSource,
  sourceValues,
  type DiscourseSource,
  type NotificationSource
} from '@/domain/forum/sourceCatalog';
import type { FeedSource, ReplyOrder, ReplyWindowPosition, Source } from '@/domain/forum/models';
import type { ReaderPageRequest } from '@/domain/reader/readerRecordState';
import { authenticatedReadScope, type AggregateForumReadPlan, type ForumReadPlan } from '@/domain/forum/readPlan';

const libraryQueryRoot = ['reader-library'] as const;
const libraryCollectionKey = (collection: ReaderPageRequest['collection']) =>
  [...libraryQueryRoot, collection] as const;
const librarySourceSetKey = (sources: readonly Source[]) => sources.slice().sort().join('|');

export const readerLibraryQueryKeys = {
  all: libraryQueryRoot,
  collection: libraryCollectionKey,
  categories: (collection: ReaderPageRequest['collection'], sources: readonly Source[]) =>
    [...libraryCollectionKey(collection), 'categories', librarySourceSetKey(sources)] as const,
  page: ({ collection, sources, source, category, legacyCategoryKey }: Omit<ReaderPageRequest, 'after'>) =>
    [
      ...libraryCollectionKey(collection),
      librarySourceSetKey(sources),
      source,
      legacyCategoryKey ? [category, legacyCategoryKey] : category
    ] as const
};

type AccountDataSource = import('@/domain/session/siteSessionState').SessionSite;
type AccountDataKind =
  'homepage-overview' | 'overview' | 'attendance' | 'credits' | 'stardust-credits' | 'ldc-account' | 'ldc-transactions';

const accountDataPrefix = (source: AccountDataSource, kind: AccountDataKind) =>
  ['forum', source, 'account-data', kind] as const;
const levelProfilePrefix = (source: Source) => ['forum', source, 'level'] as const;

type FeedKeyOptions = {
  category?: string;
  feedFilter?: string;
};
type SearchKeyOptions = {
  filter?: SearchRequestFilter;
  lane: 'pages' | 'preview';
  query: string;
  sort: SearchSort;
};

function readIdentity(plan: ForumReadPlan) {
  return { sessionEpoch: plan.sessionEpoch, readPlanScope: plan.cacheScope };
}

function listIdentity(plan: ForumReadPlan | AggregateForumReadPlan) {
  if (plan.source !== 'all') return readIdentity(plan);
  const sessionEpoch = Object.fromEntries(
    plan.sites.filter((site) => isSessionSource(site.source)).map((site) => [site.source, site.sessionEpoch])
  );
  return { sessionEpoch, readPlanScope: plan.cacheScope, ...aggregateSources(plan.sites.map((site) => site.source)) };
}

type NotificationScope = { source: NotificationSource; identityKey: string; sessionEpoch: number };
type NotificationListScope = { source: NotificationSource | 'all'; identityKey: string };

export function forumQueryKind(key: QueryKey) {
  return key[0] === 'forum' && typeof key[2] === 'string' ? key[2] : undefined;
}

// A partial query match must distinguish a source set from every superset, even when empty.
function aggregateSources(enabled: readonly Source[]) {
  return { enabledSources: Object.fromEntries(sourceValues.map((site) => [site, enabled.includes(site)])) };
}

// Presentation suffixes (a group, a fast first page) do not change membership.
export function topicListFor(key: QueryKey, { source, sessionEpoch, identityKey }: WritableSessionTicket) {
  const [, site, , scope, section] = key;
  if (!isRecord(scope)) return;
  const kind = forumQueryKind(key);
  if (site === 'all' && kind === 'feed') {
    if (
      isRecord(scope.enabledSources) &&
      scope.enabledSources[source] === true &&
      isRecord(scope.sessionEpoch) &&
      scope.sessionEpoch[source] === sessionEpoch
    )
      return 'feed';
    return;
  }
  if (site !== source || scope.sessionEpoch !== sessionEpoch) return;
  if (kind === 'feed') return 'feed';
  if (kind === 'search' && (scope.lane === 'preview' || scope.lane === 'pages')) return scope.lane;
  if (
    kind !== 'user' ||
    typeof scope.userId !== 'string' ||
    accountUserIdentityKey(source, scope.userId) !== identityKey
  )
    return;
  if (section === 'topics' || section === 'refresh') return section;
  if (!section && key.length === 4) return 'profile';
}

const feedPrefix = (source: FeedSource) => ['forum', source, 'feed'] as const;
const topicPrefix = (source: Source) => ['forum', source, 'topic'] as const;

// Only these window descendants publish pages that can receive a confirmed reply change.
const replyPageReads = ['refresh', 'target-floor', 'rebuild-start'] as const;
const replyPageRead = (key: QueryKey, kind: (typeof replyPageReads)[number]) => [...key, kind] as const;

function replyWindowKind(key: QueryKey, length: number) {
  if (key.length === length) return 'window';
  if (replyPageReads.some((kind) => key[length] === kind)) return 'staged';
}

// Prefixes are only for selecting views. A single read must supply its access plan.
export const forumQueryScopes = {
  topic: (source: Source, sessionEpoch: number, topicId: string) =>
    [...topicPrefix(source), { sessionEpoch, topicId }] as const,
  quotes: (source: Source, sessionEpoch: number, topicId: string) =>
    ['forum', source, 'topic-reply', { sessionEpoch, topicId }] as const,
  user: (source: Source, sessionEpoch: number, userId: string) =>
    ['forum', source, 'user', { sessionEpoch, userId }] as const
};

export const forumQueryKeys = {
  feedPrefix,
  aggregateFeed: (enabled: readonly Source[]) => [...feedPrefix('all'), aggregateSources(enabled)] as const,
  all: ['forum'] as const,
  linuxDoPollCapabilities: (identityKey: string | undefined, sessionEpoch: number | undefined) =>
    ['forum', 'linuxdo', 'poll-capabilities', { identityKey, sessionEpoch }] as const,
  linuxDoUploadRules: (identityKey: string, sessionEpoch: number) =>
    ['forum', 'linuxdo', 'upload-rules', { identityKey, sessionEpoch }] as const,
  source: (source: FeedSource) => ['forum', source] as const,
  v2exNodeDirectory: ['forum', 'v2ex', 'node-directory'] as const,
  searchAuthorLabels: (plan: ForumReadPlan) =>
    ['forum', plan.source, 'search-author-labels', readIdentity(plan)] as const,
  accountDataPrefix,
  nodeSeekHomepage: (userId: string, sessionEpoch: number) =>
    [...accountDataPrefix('nodeseek', 'homepage-overview'), { userId, sessionEpoch }] as const,
  accountData: ({ plan, kind, userId }: { plan: ForumReadPlan; kind: AccountDataKind; userId: string }) => {
    if (!isSessionSource(plan.source)) throw new Error('当前来源不支持账号读取');
    return [...accountDataPrefix(plan.source, kind), { userId, ...readIdentity(plan) }] as const;
  },
  categories: (plan: ForumReadPlan) => ['forum', plan.source, 'categories', readIdentity(plan)] as const,
  feed: (plan: ForumReadPlan | AggregateForumReadPlan, { category, feedFilter }: FeedKeyOptions = {}) =>
    [
      ...feedPrefix(plan.source),
      { category: category || null, ...listIdentity(plan), feedFilter: feedFilter || null }
    ] as const,
  search: (plan: ForumReadPlan, { filter, lane, query, sort }: SearchKeyOptions) =>
    ['forum', plan.source, 'search', { lane, ...readIdentity(plan), filter: filter || null, query, sort }] as const,
  searchTags: (plan: ForumReadPlan, query: string, categoryId?: string) =>
    ['forum', plan.source, 'search-tags', { categoryId: categoryId || null, ...readIdentity(plan), query }] as const,
  searchUsers: (plan: ForumReadPlan, term: string, categoryId?: string) =>
    ['forum', plan.source, 'search-users', { categoryId: categoryId || null, ...readIdentity(plan), term }] as const,
  semanticSearch: (plan: ForumReadPlan, query: string) =>
    ['forum', plan.source, 'semantic-search', { ...readIdentity(plan), query }] as const,
  topic: (plan: ForumReadPlan, topicId: string, expectPrivateMessage?: boolean) =>
    [
      ...topicPrefix(plan.source),
      { ...(expectPrivateMessage ? { expectPrivateMessage } : {}), ...readIdentity(plan), topicId }
    ] as const,
  replies: (topicQueryKey: readonly unknown[], order: ReplyOrder, readPlanScope: string, windowOwner?: string) =>
    [...topicQueryKey, 'replies', { order, readPlanScope, ...(windowOwner ? { windowOwner } : {}) }] as const,
  openingRefresh: (topicKey: QueryKey) => [...topicKey, 'edit-refresh'] as const,
  replyPageRead,
  replyRefresh: (repliesQueryKey: readonly unknown[], position: ReplyWindowPosition, limit: number) =>
    [...replyPageRead(repliesQueryKey, 'refresh'), { limit, position }] as const,
  reply: (plan: ForumReadPlan, topicId: string, postNumber: number) =>
    ['forum', plan.source, 'topic-reply', { ...readIdentity(plan), postNumber, topicId }] as const,
  user: (plan: ForumReadPlan, id: string, username?: string) =>
    [
      'forum',
      plan.source,
      'user',
      { ...readIdentity(plan), ...userProfileIdentity(plan.source, id, username) }
    ] as const,
  userResolution: (plan: ForumReadPlan, username: string) =>
    ['forum', plan.source, 'user-resolution', { ...readIdentity(plan), username: username.trim() }] as const,
  userRefresh: (userKey: QueryKey, owner: string) => [...userKey, 'refresh', { owner }] as const,
  userLane: (userKey: readonly unknown[], lane: 'topics' | 'replies') => [...userKey, lane] as const,
  emojiUrls: (source: DiscourseSource | null) => ['forum', source || 'none', 'emoji-urls'] as const,
  interactionConfig: (sessionEpoch: number) => ['forum', 'linuxdo', 'interaction-config', { sessionEpoch }] as const,
  notifications: (source: NotificationSource | 'all') => ['forum', source, 'notifications'] as const,
  notificationList: ({
    categoryId,
    identityKey,
    source,
    unreadOnly
  }: NotificationListScope & { categoryId?: string | null; unreadOnly: boolean }) =>
    ['forum', source, 'notifications', 'list', { categoryId: categoryId || null, identityKey, unreadOnly }] as const,
  notificationCategories: ({ identityKey, source }: NotificationListScope) =>
    ['forum', source, 'notifications', 'categories', { identityKey }] as const,
  notificationDetail: ({
    identityKey,
    notificationId,
    sessionEpoch,
    source
  }: NotificationScope & { notificationId: string }) =>
    ['forum', source, 'notifications', 'detail', { identityKey, notificationId, sessionEpoch }] as const,
  notificationSnapshot: ({ identityKey, sessionEpoch, source }: NotificationScope) =>
    ['forum', source, 'notifications', 'snapshot', { identityKey, sessionEpoch }] as const,
  levelProfilePrefix,
  levelProfile: (plan: ForumReadPlan) => [...levelProfilePrefix(plan.source), readIdentity(plan)] as const
};

export function notificationQueries(
  source: NotificationListScope['source'],
  include: (owner: { identityKey?: string; snapshot: boolean }) => boolean
) {
  return {
    queryKey: forumQueryKeys.notifications(source),
    predicate: ({ queryKey }: { queryKey: QueryKey }) => {
      const [, , , kind, scope] = queryKey;
      const identityKey =
        scope && typeof scope === 'object' && 'identityKey' in scope && typeof scope.identityKey === 'string'
          ? scope.identityKey
          : undefined;
      return include({ identityKey, snapshot: kind === 'snapshot' });
    }
  };
}

export const forumMutationKeys = {
  topic: (source: Source, topicId: string) => ['forum', source, 'mutation', 'topic', topicId] as const
};

// One poll may be embedded in several topics. Select both windows and staged
// reads in a single pass, without visiting every topic's descendants separately.
export function authenticatedTopicViews(client: QueryClient, source: Source, sessionEpoch: number) {
  const readPlanScope = authenticatedReadScope(sessionEpoch);
  const prefix = [...topicPrefix(source), { sessionEpoch, readPlanScope }];
  const details: QueryKey[] = [];
  const replies: QueryKey[] = [];
  for (const { queryKey: key } of client.getQueryCache().findAll({ queryKey: prefix })) {
    if (key.length === 4 || (key.length === 5 && key[4] === 'edit-refresh')) {
      details.push(key);
    } else if (
      key[4] === 'replies' &&
      isRecord(key[5]) &&
      key[5].readPlanScope === readPlanScope &&
      replyWindowKind(key, 6)
    ) {
      replies.push(key);
    }
  }
  return { details, replies };
}

// Refresh, target and rebuild queries belong to the same window as their parent.
export function forumReplyWindowOwner(key: QueryKey): string | undefined {
  if (key[0] !== 'forum' || key[2] !== 'topic' || key[4] !== 'replies') return;
  const options = key[5];
  if (isRecord(options) && typeof options.windowOwner === 'string') return options.windowOwner;
}

export function forumReplyWindowKeys(
  queryClient: QueryClient,
  topicKey: QueryKey,
  readPlanScope: string,
  includeStaged = false
): QueryKey[] {
  const windows: QueryKey[] = [];
  for (const order of ['oldest', 'newest'] as const) {
    const shared = forumQueryKeys.replies(topicKey, order, readPlanScope);
    windows.push(shared);
    for (const { queryKey } of queryClient.getQueryCache().findAll({ queryKey: shared })) {
      const kind = replyWindowKind(queryKey, shared.length);
      if (!kind || (kind === 'staged' && !includeStaged)) continue;
      const owner = forumReplyWindowOwner(queryKey);
      if (owner === undefined && kind === 'window') continue;
      const window = forumQueryKeys.replies(topicKey, order, readPlanScope, owner);
      if (hashKey(queryKey.slice(0, shared.length)) === hashKey(window)) windows.push(queryKey);
    }
  }
  return windows;
}

export function createAppQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        refetchOnMount: false,
        refetchOnReconnect: false,
        refetchOnWindowFocus: false,
        retry: false,
        staleTime: Infinity
      },
      mutations: { retry: false }
    }
  });
}

export const appQueryClient = createAppQueryClient();
