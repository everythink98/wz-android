import { isOrdinaryHome, type FeedPageReads, type RestoringFeedSession } from './feedPageReads';
import { prepareForumRead } from './forumSourceReadAttempt';
import {
  getCategories as getForumCategories,
  getFeed as getForumFeed,
  getAggregateFeed,
  getFeedSource,
  type CategoryRequest,
  type FeedRequest
} from './feedRead';
import type { YaohuoTopicPage } from '@/domain/forum/yaohuoTopicManagement';
import type { UserDetailsRequest, UserActivityRequest } from './sourceRead';
import type { TopicSearchRequest } from './searchRead';
import type {
  searchLinuxDoSemantic as searchLinuxDoSemanticDirect,
  searchLinuxDoTags,
  searchLinuxDoUsers
} from '@/sources/linuxdo/search';
import { resolveNodeSeekUser as resolveNodeSeekUserDirect } from '@/sources/nodeseek/reader';
import { getLinuxDoEmojiUrls, type LinuxDoOptions } from '@/sources/linuxdo/reader';
import { getLinuxDoNewTopics } from '@/sources/linuxdo/feed';
import type { NewTopicListener, NewTopicSession } from '@/sources/linuxdo/newTopics';
import { DEFAULT_REQUEST_TIMEOUT_MS, RequestCanceledError, withRequestBeforeSend } from '@/platform/network/request';
import { createAccountDataReads } from './accountDataReads';
import type { ReadGatewayReadContext, SiteReadAccess } from './readSession';
import {
  createSiteReader,
  siteScope,
  type SiteReadDependencies,
  type RestoringFeedAccess,
  type ReadResultContext
} from './siteRead';
import { createTopicReads } from './topicReads';
import { sourceErrorFromUnknown } from './sourceErrors';
import { markDiagnosticStage } from '@/platform/diagnostics/diagnostics';
import type { DiagnosticOperation, DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import type { FeedResponse, Source } from '@/domain/forum/models';
import {
  sameReadAccess,
  restoringFeedPlan,
  type AggregateForumReadPlan,
  type ForumReadOperation,
  type ForumReadPlan
} from '@/domain/forum/readPlan';
import { sourcesInCatalogOrder, type DiscourseSource, type SessionSource } from '@/domain/forum/sourceCatalog';
import { getLinuxDoTopicReading } from '@/sources/linuxdo/reading';
import type { TopicCreationSource } from '@/domain/forum/topicComposer';
import type { PagePosition } from '@/domain/forum/pagination';

export { getTopic, getReplies } from './topicReads';

const loadSourceRead = () => import('./sourceRead');
const loadSearchRead = () => import('./searchRead');
const loadLinuxDoSearch = () => import('@/sources/linuxdo/search');

const loadLinuxDoInteractionConfigModule = () => import('@/sources/linuxdo/interactionConfig');
const loadLinuxDoNewTopics = () => import('@/sources/linuxdo/newTopics');
const loadLinuxDoTopicCreation = () => import('@/sources/linuxdo/topicCreation');
const loadLinuxDoTopicEditing = () => import('@/sources/linuxdo/topicEditing');
const loadNodeSeekTopicEditing = () => import('@/sources/nodeseek/topicEditing');
const loadYaohuoTopicEditing = () => import('@/sources/yaohuo/topicEditing');

type ReadGatewayDependencies = SiteReadDependencies & {
  getRestoringFeedSession?: (source: SessionSource) => RestoringFeedSession | undefined;
};
type ManagedResolveNodeSeekUserOptions = {
  signal?: AbortSignal;
  username: string;
};
type ManagedDiscourseOptions = Pick<LinuxDoOptions, 'signal' | 'timeoutMs'> & {
  source: DiscourseSource;
};
type ManagedTagOptionSearchOptions = Pick<
  NonNullable<Parameters<typeof searchLinuxDoTags>[0]>,
  'categoryId' | 'limit' | 'query'
> &
  ManagedDiscourseOptions;
type ManagedUserOptionSearchOptions = Pick<Parameters<typeof searchLinuxDoUsers>[0], 'categoryId' | 'limit' | 'term'> &
  ManagedDiscourseOptions;
type ManagedSemanticTopicSearchOptions = Omit<
  NonNullable<Parameters<typeof searchLinuxDoSemanticDirect>[1]>,
  'fetcher' | 'linuxDoAccess'
> & { query: string; source: 'linuxdo' };
type FeedContext = ReadResultContext & {
  plan: ForumReadPlan | AggregateForumReadPlan;
  pageReads: FeedPageReads;
  acceptAggregate?: (page: FeedResponse) => boolean;
};

export function createReadGateway<Dependencies extends ReadGatewayDependencies>(dependencies: Dependencies) {
  let linuxDoSubscription: { scope: string; identityKey: string; session: NewTopicSession } | undefined;
  const { read, captureSite, getReadPlan, getReadPlans, getReadingBatch, feedReadingScope, trackAggregateFeed } =
    createSiteReader(dependencies);
  const currentEnabledSources = dependencies.getVisibleContentSources;

  function readFeedProvider(
    options: FeedRequest,
    plan: ForumReadPlan,
    position: PagePosition,
    signal: AbortSignal,
    parent?: DiagnosticTrace,
    restoring?: RestoringFeedAccess
  ) {
    const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    const target = { ...options, source: plan.source, signal, timeoutMs, limit: Math.max(30, options.limit ?? 30) };
    return prepareForumRead((defer) => {
      const page = { owner: 'provider' as const, defer, timeoutMs, restoring };
      return read(
        target,
        {
          diagnostic: 'getFeed',
          operation: 'feed',
          page,
          context: { plan, trace: parent }
        },
        (input) => getFeedSource(input, position, page.owner)
      );
    });
  }

  async function composeFeed(options: FeedRequest, page?: FeedContext) {
    const { trace, complete, cancel, fail } = trackAggregateFeed(page);
    if (page?.plan.source !== 'all' || page.plan.operation !== 'feed') return cancel(true);
    const plans = new Map(page.plan.sites.map((site) => [site.source, site]));
    // Blocked sites still belong to the selection. Only ready sites own rows and cursors.
    const currentSites = () => {
      const enabled = currentEnabledSources();
      const sources = sourcesInCatalogOrder(enabled);
      if (sources.length !== plans.size || sources.some((source) => !plans.has(source))) return;
      const current = sources.map((source) => captureSite(source, 'feed', enabled));
      if (current.every(({ plan }) => sameReadAccess(plans.get(plan.source)!, plan, 'all'))) return current;
    };
    const current = currentSites();
    if (!current) return cancel(true);
    if (options.signal?.aborted) return cancel(false);
    const isCurrent = () => !options.signal?.aborted && !!currentSites();
    const linuxDo =
      options.opening?.phase === 'joining' && options.opening.sources.includes('linuxdo')
        ? undefined
        : current.find(
            ({ plan }) => plan.source === 'linuxdo' && plan.state === 'ready' && plan.lane === 'authenticated'
          );
    const readingRequest = linuxDo && dependencies.reading.startRequest();
    const scope = linuxDo && feedReadingScope(linuxDo.plan, linuxDo.session);
    try {
      const result = await getAggregateFeed({
        ...options,
        sites: current
          .filter(({ plan }) => plan.state === 'ready')
          .map(({ plan, session }) => [plan.source, siteScope(plan, session)]),
        isCurrent,
        readSite: (source, position) => {
          const site = plans.get(source)!;
          return page.pageReads.read(site, position, (signal) =>
            readFeedProvider(options, site, position, signal, trace)
          );
        }
      });
      // The page and its reading evidence are accepted together.
      if (!isCurrent() || page.acceptAggregate?.(result) === false) throw new RequestCanceledError();
      return complete(result, readingRequest, scope, options.signal);
    } catch (error) {
      const stale = !currentSites();
      if (stale || error instanceof RequestCanceledError || options.signal?.aborted) return cancel(stale, error);
      return fail(error, sourceErrorFromUnknown('all', error));
    }
  }

  const readUserProfile = <Options extends UserDetailsRequest | UserActivityRequest, T>(
    options: Options,
    operation: (input: Options & SiteReadAccess) => Promise<T>,
    context?: ReadGatewayReadContext
  ) => read(options, { diagnostic: 'getUserProfile', operation: 'user-profile', context }, operation);

  const readDiscourse = <Request extends ManagedDiscourseOptions, T>(
    diagnostic: DiagnosticOperation,
    operation: ForumReadOperation,
    { source, ...options }: Request,
    load: (input: Omit<Request, 'source'> & Pick<LinuxDoOptions, 'linuxDoAccess' | 'fetcher'>) => Promise<T>,
    context?: ReadGatewayReadContext
  ) =>
    read({ source, signal: options.signal }, { diagnostic, operation, context }, ({ discourseAuth, fetcher }) =>
      load({ ...options, linuxDoAccess: discourseAuth, fetcher })
    );

  return {
    reading: dependencies.reading,
    ...createAccountDataReads(read, dependencies.readSessionRuntimeSnapshot),
    ...createTopicReads(read, dependencies.readSessionRuntimeSnapshot),
    getTopicReading(id: string, options: { signal?: AbortSignal; trackVisit?: boolean } = {}) {
      return read(
        { source: 'linuxdo', signal: options.signal },
        { diagnostic: 'getTopic', operation: 'topic' },
        ({ fetcher, discourseAuth }) =>
          getLinuxDoTopicReading(id, { ...options, fetcher, linuxDoAccess: discourseAuth })
      );
    },
    getReadingBatch,
    getReadPlan,
    getReadPlans,
    watchLinuxDoNewTopics(listener: NewTopicListener, plan: Extract<ForumReadPlan, { state: 'ready' }>) {
      const { signal, sessionSignal = signal } = listener;
      const { identityKey } = dependencies.readSessionRuntimeSnapshot('linuxdo');
      const isCurrent = () => {
        if (
          plan.source !== 'linuxdo' ||
          signal.aborted ||
          sessionSignal.aborted ||
          listener.backgroundWindow?.() === 'expired'
        )
          return false;
        const current = captureSite('linuxdo', 'feed');
        // Restoring a local account candidate doesn't replace an anonymous feed.
        // Only a signed subscription belongs to a particular identity.
        return (
          sameReadAccess(plan, current.plan) &&
          (plan.lane !== 'authenticated' || current.session?.identityKey === identityKey)
        );
      };
      const finishCatchUp = () => {
        if (listener.cursor !== undefined) listener.onCaughtUp?.();
      };
      if (!isCurrent()) return finishCatchUp();
      if (plan.lane !== 'authenticated') linuxDoSubscription = undefined;
      else if (linuxDoSubscription?.scope !== plan.cacheScope || linuxDoSubscription.identityKey !== identityKey)
        linuxDoSubscription = { scope: plan.cacheScope, identityKey, session: {} };
      const session = linuxDoSubscription?.session;
      // The separate MessageBus host never receives forum cookies or participates in session expiry.
      void loadLinuxDoNewTopics()
        .then(({ watchLinuxDoNewTopics, readLinuxDoSubscription }) =>
          watchLinuxDoNewTopics(listener, {
            userAgent: dependencies.linuxDoUserAgent(),
            isCurrent,
            session,
            fetcher: withRequestBeforeSend(dependencies.anonymousFetcher, () => {
              if (!isCurrent()) throw new RequestCanceledError();
            }),
            loadSubscription:
              plan.lane === 'authenticated'
                ? (userAgent, owner = sessionSignal) =>
                    read(
                      { source: 'linuxdo', signal: owner },
                      { diagnostic: 'getFeed', operation: 'feed', context: { plan } },
                      ({ fetcher, signal }) => readLinuxDoSubscription(fetcher, signal, userAgent)
                    )
                : undefined
          })
        )
        .catch(finishCatchUp);
    },
    getLinuxDoNewTopics(
      { ids, category, signal }: { ids: string[]; category?: string; signal: AbortSignal },
      plan: ForumReadPlan
    ) {
      return read(
        { source: 'linuxdo', signal },
        { diagnostic: 'getFeed', operation: 'feed', context: { plan } },
        ({ fetcher, discourseAuth, signal }) =>
          getLinuxDoNewTopics(ids, {
            category,
            signal,
            fetcher,
            linuxDoAccess: discourseAuth
          })
      );
    },
    getCategories(options: CategoryRequest, context?: ReadGatewayReadContext) {
      return read(options, { diagnostic: 'getCategories', operation: 'categories', context }, getForumCategories);
    },
    prepareRestoredFeed(
      site: SessionSource,
      pageReads: FeedPageReads,
      options: Pick<FeedRequest, 'source' | 'categories' | 'category' | 'feedFilter'>
    ) {
      // Only ordinary home pages. A private filter, continuation or subscription
      // cannot borrow the probe's transport.
      if ((options.source !== 'all' && options.source !== site) || !isOrdinaryHome(options)) return;
      const check = dependencies.getRestoringFeedSession?.(site);
      if (!check || check.signal.aborted) return;
      const session = dependencies.readSessionRuntimeSnapshot(site);
      const plan = restoringFeedPlan(session, session);
      if (!plan || session.identityTrust !== 'unknown') return;
      const ready = check.ready.then(
        (matches) =>
          matches &&
          (async (url?: string) => {
            if (!(await matches(url))) return false;
            const current = dependencies.readSessionRuntimeSnapshot(site);
            return (
              (url !== undefined || current.identityTrust === 'confirmed') && !!restoringFeedPlan(current, session)
            );
          })
      );
      pageReads.stage(plan, { ...check, ready }, (signal, matches) => {
        const restoring = { ...session, matches };
        if (options.source === 'all') return readFeedProvider(options, plan, { page: 1 }, signal, undefined, restoring);
        return prepareForumRead((defer) =>
          read(
            { ...options, source: site, signal, limit: 30 },
            {
              diagnostic: 'getFeed',
              operation: 'feed',
              page: { owner: 'request', defer, restoring },
              context: { plan }
            },
            getForumFeed
          )
        );
      });
      return true;
    },
    getFeed(
      ...[options, context]:
        | [options: FeedRequest & { source: Source }, context?: ReadGatewayReadContext]
        | [options: FeedRequest, context: FeedContext]
    ) {
      const source = options.source;
      const page = context && 'pageReads' in context ? context : undefined;
      if (source === 'all') return composeFeed(options, page);
      const { plan } = context ?? {};
      if (plan?.source === 'all') return Promise.reject(new RequestCanceledError());
      return read(
        { ...options, source },
        { diagnostic: 'getFeed', operation: 'feed', page: { owner: 'request' }, context: { ...context, plan } },
        async ({ trace, ...input }, isCurrent) => {
          const pageReads = page?.pageReads;
          const firstSite = plan && !input.cursor && (input.page ?? 1) === 1 ? plan : undefined;
          if (firstSite && pageReads) {
            await pageReads.admit(firstSite, input.signal);
            const prepared = await pageReads.take(firstSite, input.signal);
            if (prepared) {
              await prepared.accept?.(isCurrent);
              return prepared.page;
            }
          }
          const response = await getForumFeed(input);
          if (firstSite && pageReads && isCurrent()) pageReads.rememberGuest(firstSite, response);
          return response;
        }
      );
    },
    getEmojiUrls(
      { background, ...options }: ManagedDiscourseOptions & { background?: boolean },
      context?: ReadGatewayReadContext
    ) {
      return readDiscourse(
        'getEmojiUrls',
        'emoji',
        options,
        (input) =>
          getLinuxDoEmojiUrls(
            background ? { ...input, browserFetchIntent: { owner: 'topic', priority: 'background' } } : input
          ),
        context
      );
    },
    getLinuxDoInteractionConfig(
      options: Pick<LinuxDoOptions, 'signal' | 'timeoutMs'> = {},
      context?: ReadGatewayReadContext
    ) {
      return read(
        { source: 'linuxdo', signal: options.signal },
        { diagnostic: 'getLinuxDoInteractionConfig', operation: 'interaction-config', context },
        async ({ discourseAuth, fetcher, trace }) => {
          const { loadLinuxDoInteractionConfig } = await loadLinuxDoInteractionConfigModule();
          const config = await loadLinuxDoInteractionConfig({
            ...options,
            fetcher,
            userAgent: discourseAuth?.userAgent
          });
          markDiagnosticStage(trace, 'parse', {
            source: 'linuxdo',
            state: 'confirmed',
            isReactionsEnabled: config.reactionsEnabled,
            isBoostsEnabled: config.boostsEnabled,
            itemCount: config.enabledReactions.length,
            count: config.maxBoostsPerPost
          });
          return config;
        }
      );
    },
    searchTopics(options: TopicSearchRequest, context?: ReadGatewayReadContext) {
      return read(options, { diagnostic: 'searchTopics', operation: 'search', context }, async (input) =>
        (await loadSearchRead()).searchTopics(input)
      );
    },
    searchTagOptions(request: ManagedTagOptionSearchOptions, context?: ReadGatewayReadContext) {
      return readDiscourse(
        'searchTagOptions',
        'search-tags',
        request,
        async (input) => (await loadLinuxDoSearch()).searchLinuxDoTags(input),
        context
      );
    },
    searchUserOptions(request: ManagedUserOptionSearchOptions, context?: ReadGatewayReadContext) {
      return readDiscourse(
        'searchUserOptions',
        'search-users',
        request,
        async (input) => (await loadLinuxDoSearch()).searchLinuxDoUsers(input),
        context
      );
    },
    searchSemanticTopics(request: ManagedSemanticTopicSearchOptions, context?: ReadGatewayReadContext) {
      return readDiscourse(
        'searchSemanticTopics',
        'semantic-search',
        request,
        async ({ query, ...options }) => (await loadLinuxDoSearch()).searchLinuxDoSemantic(query, options),
        context
      );
    },
    getLinuxDoTopicCreationContext(
      options: { source: 'linuxdo'; signal?: AbortSignal },
      context?: ReadGatewayReadContext
    ) {
      return read(
        options,
        { diagnostic: 'getTopicCreationContext', operation: 'topic-creation-context', context },
        async ({ discourseAuth, fetcher, signal }) => {
          const { loadLinuxDoTopicCreationContext } = await loadLinuxDoTopicCreation();
          return loadLinuxDoTopicCreationContext({
            fetcher,
            userAgent: discourseAuth?.userAgent || '',
            expectedIdentityKey: discourseAuth?.identityKey,
            signal
          });
        }
      );
    },
    getYaohuoTopicManagement(page: YaohuoTopicPage, authorId: string, signal: AbortSignal) {
      return read(
        { source: 'yaohuo', signal },
        { diagnostic: 'getYaohuoTopicManagement', operation: 'topic-edit-context' },
        async ({ fetcher, signal }) =>
          (await loadYaohuoTopicEditing()).loadYaohuoTopicManagement(page, authorId, {
            fetcher,
            userAgent: '',
            signal
          })
      );
    },
    getTopicEditContext(
      options: {
        source: TopicCreationSource;
        topicId: string;
        identityKey: string;
        userAgent: string;
        signal?: AbortSignal;
      },
      context?: ReadGatewayReadContext
    ) {
      return read(
        options,
        { diagnostic: 'getTopicEditContext', operation: 'topic-edit-context', context },
        async ({ fetcher }) => {
          const input = { ...options, fetcher };
          return options.source === 'linuxdo'
            ? (await loadLinuxDoTopicEditing()).loadLinuxDoTopicEditContext(input)
            : options.source === 'nodeseek'
              ? (await loadNodeSeekTopicEditing()).loadNodeSeekTopicEditContext(input)
              : (await loadYaohuoTopicEditing()).loadYaohuoTopicEditContext(input);
        }
      );
    },
    getUserDetails(options: UserDetailsRequest, context?: ReadGatewayReadContext) {
      return readUserProfile(options, async (input) => (await loadSourceRead()).getUserDetails(input), context);
    },
    getUserTopics(options: UserActivityRequest, context?: ReadGatewayReadContext) {
      return readUserProfile(options, async (input) => (await loadSourceRead()).getUserTopics(input), context);
    },
    getUserReplies(options: UserActivityRequest, context?: ReadGatewayReadContext) {
      return readUserProfile(options, async (input) => (await loadSourceRead()).getUserReplies(input), context);
    },
    resolveNodeSeekUser(options: ManagedResolveNodeSeekUserOptions, context?: ReadGatewayReadContext) {
      return read(
        { source: 'nodeseek', signal: options.signal },
        { diagnostic: 'resolveUser', operation: 'user-resolution', context },
        ({ fetcher, nodeSeekAuthenticated, nodeSeekUserAgent, signal }) =>
          resolveNodeSeekUserDirect(options.username, {
            authenticated: nodeSeekAuthenticated,
            fetcher,
            nodeSeekUserAgent,
            signal
          })
      );
    }
  };
}

export type ReadGateway = ReturnType<typeof createReadGateway>;

export type TopicReadGateway = Pick<
  ReadGateway,
  | 'getReadPlan'
  | 'getReadPlans'
  | 'getTopic'
  | 'getReplies'
  | 'getReply'
  | 'getTopicExtras'
  | 'getYaohuoOpeningPage'
  | 'getTopicReading'
  | 'reading'
  | 'getLinuxDoInteractionConfig'
  | 'getEmojiUrls'
  | 'getYaohuoTopicManagement'
>;
export type FeedReadGateway = Partial<Pick<ReadGateway, 'prepareRestoredFeed'>> &
  Pick<ReadGateway, 'getReadPlan' | 'getCategories' | 'reading' | 'watchLinuxDoNewTopics' | 'getLinuxDoNewTopics'> & {
    getFeed(options: FeedRequest & { signal: AbortSignal }, context: FeedContext): Promise<FeedResponse>;
  };
export type SearchReadGateway = Pick<
  ReadGateway,
  'getReadPlan' | 'getCategories' | 'searchTopics' | 'searchSemanticTopics' | 'searchTagOptions' | 'searchUserOptions'
>;
export type UserReadGateway = Pick<
  ReadGateway,
  'getReadPlan' | 'resolveNodeSeekUser' | 'getUserDetails' | 'getUserTopics' | 'getUserReplies'
>;
