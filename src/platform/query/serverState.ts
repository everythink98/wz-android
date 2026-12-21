import { hashKey, queryOptions, QueryClient, type QueryKey } from '@tanstack/react-query';
import type { SearchSort } from '@/domain/forum/feed';
import type { LinuxDoPollCapabilities } from '@/domain/forum/linuxDoPoll';
import type { SourceSearchFilter } from '@/domain/forum/searchFilters';
import { isRecord } from '@/domain/forum/html';
import {
  isSessionSource,
  sourceValues,
  type DiscourseSource,
  type NotificationSource
} from '@/domain/forum/sourceCatalog';
import type { FeedSource, ReplyOrder, Source } from '@/domain/forum/models';
import type { ReaderPageRequest } from '@/domain/reader/readerRecordState';
import type { AggregateForumReadPlan, ForumReadPlan } from '@/domain/forum/readPlan';
import { shareReadResult } from './queryEntry';

const libraryQueryRoot = ['reader-library'] as const;
const libraryCollectionKey = (collection: ReaderPageRequest['collection']) =>
  [...libraryQueryRoot, collection] as const;
const librarySourceSetKey = (sources: readonly Source[]) => sources.slice().sort().join('|');

export const readerLibraryQueryKeys = {
  all: libraryQueryRoot,
  collection: libraryCollectionKey,
  categories: (collection: ReaderPageRequest['collection'], sources: readonly Source[]) =>
    [...libraryCollectionKey(collection), 'categories', librarySourceSetKey(sources)] as const,
  page: ({ collection, sources, source, category }: Omit<ReaderPageRequest, 'after'>) =>
    [...libraryCollectionKey(collection), librarySourceSetKey(sources), source, category] as const
};

export const accountQueryKeys = {
  snapshot: (source: Source) => ['account', source, 'snapshot'] as const
};

type AccountDataSource = import('@/domain/session/siteSessionState').SessionSite;
type AccountDataKind =
  'homepage-overview' | 'overview' | 'attendance' | 'credits' | 'stardust-credits' | 'ldc-account' | 'ldc-transactions';

const accountDataPrefix = (source: AccountDataSource, kind: AccountDataKind) =>
  ['forum', source, 'account-data', kind] as const;
const levelProfilePrefix = (source: Source) => ['forum', source, 'level'] as const;

export function linuxDoPollCapabilitiesQuery(
  identityKey: string | undefined,
  sessionEpoch: number | undefined,
  queryFn: (context: { signal: AbortSignal }) => Promise<LinuxDoPollCapabilities>
) {
  return queryOptions({
    queryKey: forumQueryKeys.linuxDoPollCapabilities(identityKey, sessionEpoch),
    staleTime: 5 * 60_000,
    queryFn
  });
}

type FeedKeyOptions = {
  category?: string;
  feedFilter?: string;
};
type SearchKeyOptions = {
  filter?: SourceSearchFilter;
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

export function topicListFor(key: QueryKey, source: Source, epoch: number) {
  const [root, owner, kind, filters, lane] = key;
  if (root !== 'forum' || (owner !== source && owner !== 'all')) return;
  if (isRecord(filters)) {
    const session = filters.sessionEpoch;
    const listEpoch = isRecord(session) ? session[source] : session;
    if (listEpoch !== undefined && listEpoch !== epoch) return;
  }
  if (kind === 'feed') {
    const enabled = isRecord(filters) && filters.enabledSources;
    if (isRecord(enabled) && !enabled[source]) return;
    return 'feed';
  }
  if (kind === 'search' || kind === 'semantic-search') return 'search';
  if (kind === 'user' && lane === 'topics') return 'user-topics';
}

const feedPrefix = (source: FeedSource) => ['forum', source, 'feed'] as const;

// Only these window descendants publish pages that can receive a confirmed reply change.
const replyPageReads = ['refresh', 'target-floor', 'rebuild-start'] as const;
const replyPageRead = (key: QueryKey, kind: (typeof replyPageReads)[number]) => [...key, kind] as const;

// Prefixes are only for selecting views. A single read must supply its access plan.
export const forumQueryScopes = {
  topic: (source: Source, sessionEpoch: number, topicId: string) =>
    ['forum', source, 'topic', { sessionEpoch, topicId }] as const,
  quotes: (source: Source, sessionEpoch: number, topicId: string) =>
    ['forum', source, 'topic-reply', { sessionEpoch, topicId }] as const,
  user: (source: Source, sessionEpoch: number, userId: string) =>
    ['forum', source, 'user', { sessionEpoch, userId }] as const,
  feeds: (source: AccountDataSource, sessionEpoch: number) =>
    [
      [...feedPrefix(source), { sessionEpoch }],
      [...feedPrefix('all'), { sessionEpoch: { [source]: sessionEpoch } }]
    ] as const,
  search: (source: Source, sessionEpoch: number, lane: SearchKeyOptions['lane']) =>
    ['forum', source, 'search', { sessionEpoch, lane }] as const
};

export const forumQueryKeys = {
  feedPrefix,
  aggregate: (kind: 'categories' | 'feed', enabled: readonly Source[]) =>
    ['forum', 'all', kind, aggregateSources(enabled)] as const,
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
  categories: (plan: ForumReadPlan | AggregateForumReadPlan) =>
    ['forum', plan.source, 'categories', listIdentity(plan)] as const,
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
      'forum',
      plan.source,
      'topic',
      { ...(expectPrivateMessage ? { expectPrivateMessage } : {}), ...readIdentity(plan), topicId }
    ] as const,
  replies: (topicQueryKey: readonly unknown[], order: ReplyOrder, readPlanScope: string, windowOwner?: string) =>
    [...topicQueryKey, 'replies', { order, readPlanScope, ...(windowOwner ? { windowOwner } : {}) }] as const,
  openingRefresh: (topicKey: QueryKey) => [...topicKey, 'edit-refresh'] as const,
  replyPageRead,
  replyRefresh: (repliesQueryKey: readonly unknown[], page: number, offset: number | null, limit: number) =>
    [...replyPageRead(repliesQueryKey, 'refresh'), { limit, offset, page }] as const,
  reply: (plan: ForumReadPlan, topicId: string, postNumber: number) =>
    ['forum', plan.source, 'topic-reply', { ...readIdentity(plan), postNumber, topicId }] as const,
  user: (plan: ForumReadPlan, userId: string) =>
    ['forum', plan.source, 'user', { ...readIdentity(plan), userId }] as const,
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

// Refresh, target and rebuild queries belong to the same window as their parent.
export function forumReplyWindowOwner(key: QueryKey): string | undefined {
  if (key[0] !== 'forum' || key[2] !== 'topic' || key[4] !== 'replies') return;
  const options = key[5];
  if (options && typeof options === 'object' && 'windowOwner' in options && typeof options.windowOwner === 'string')
    return options.windowOwner;
}

export function forumReplyWindowKeys(
  queryClient: QueryClient,
  topicKey: QueryKey,
  readPlanScope: string,
  includeStaged = false
): QueryKey[] {
  return (['oldest', 'newest'] as const).flatMap((order): QueryKey[] => {
    const shared = forumQueryKeys.replies(topicKey, order, readPlanScope);
    return [
      shared,
      ...queryClient
        .getQueryCache()
        .findAll({
          queryKey: shared,
          predicate: ({ queryKey }) => {
            const staged = queryKey.length > shared.length;
            if (staged && (!includeStaged || !replyPageReads.some((kind) => queryKey[shared.length] === kind)))
              return false;
            const owner = forumReplyWindowOwner(queryKey);
            return (
              (owner !== undefined || staged) &&
              hashKey(queryKey.slice(0, shared.length)) ===
                hashKey(forumQueryKeys.replies(topicKey, order, readPlanScope, owner))
            );
          }
        })
        .map(({ queryKey }) => queryKey)
    ];
  });
}

// A read has one publication point, whether it was started by a screen, prefetch or recovery.
// Reply windows preserve page identity when pages are prepended.
class ForumQueryClient extends QueryClient {
  override getQueryDefaults(key: QueryKey) {
    const defaults = super.getQueryDefaults(key);
    const kind = forumQueryKind(key);
    const window = kind === 'topic' && key[4] === 'replies';
    if (
      window ||
      (kind === 'topic' && key.length === 4) ||
      kind === 'topic-reply' ||
      kind === 'feed' ||
      (kind === 'search' && key[1] === 'yaohuo') ||
      (kind === 'user' && (key[4] === 'topics' || key[4] === 'refresh'))
    ) {
      defaults.structuralSharing = shareReadResult(this, key, !window);
    }
    return defaults;
  }
}

export function createAppQueryClient(): QueryClient {
  const client = new ForumQueryClient({
    defaultOptions: {
      queries: {
        refetchOnMount: false,
        refetchOnReconnect: false,
        refetchOnWindowFocus: false,
        retry: false,
        staleTime: Infinity
      },
      mutations: {
        retry: false
      }
    }
  });
  return client;
}

export const appQueryClient = createAppQueryClient();
