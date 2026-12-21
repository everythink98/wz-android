import { topicKey } from '@/domain/reader/readerData';
import { getNodeSeekCategories, getNodeSeekFeed } from '@/sources/nodeseek/reader';
import { getV2exCategories, getV2exFeed } from '@/sources/v2ex/reader';
import { getYaohuoCategoriesDirect, getYaohuoFeedDirect } from '@/sources/yaohuo/reader';
import {
  applyFeedTopicUpdate,
  mergeTopicsWithLinuxDoMetadata,
  stripLinuxDoTopicReading
} from '@/sources/linuxdo/feedReadingEvidence';
import { getLinuxDoCategories, getLinuxDoFeed, type LinuxDoReadAuth } from '@/sources/linuxdo/reader';
import { isDiscourseSource, sourceValues } from '@/domain/forum/sourceCatalog';
import { balanceTopicsBySource, hasFeedContinuation } from '@/domain/forum/feed';
import { nextPagePosition, pagePosition, type PagePosition } from '@/domain/forum/pagination';
import type {
  CategoriesResponse,
  Category,
  DiscourseFeedFilter,
  AggregateFeedCursor,
  FeedCursor,
  FeedResponse,
  FeedSourcePosition,
  FeedSource,
  NodeSeekFeedFilter,
  Source,
  SourceFeedFilter,
  Topic,
  V2exFeedFilter
} from '@/domain/forum/models';
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  RequestCanceledError,
  type Fetcher,
  type RequestOptions
} from '@/platform/network/request';
import { markDiagnosticStage } from '@/platform/diagnostics/diagnostics';
import { normalizeDiagnosticReason, type DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import { isRecord, sortTopicsByTime } from '@/domain/forum/html';
import {
  copySourceDiagnosticSummary,
  mergeSourceDiagnosticSummaries,
  sourceDiagnosticSummary
} from '@/platform/diagnostics/sourceDiagnosticSummary';
import { runForumSourceReadAggregateAttempt, runForumSourceReadAttempt } from './forumSourceReadAttempt';
import {
  unsupportedSourceRead,
  collectSourceResults,
  READ_PREPARATION_BUDGET_MS,
  prepareReadUserAgent,
  readWithinAggregateSourceBudget,
  unavailableSourceRead,
  type ReadPreparation
} from './readAggregation';

type AggregateReadOptions = RequestOptions & {
  fetcherForSource?: (source: Source) => Fetcher;
  nodeSeekAuthenticated?: boolean;
  nodeSeekUserAgent?: string;
  discourseAuth?: LinuxDoReadAuth;
  diagnosticTrace?: DiagnosticTrace;
  preparation?: ReadPreparation;
  includedSources?: readonly Source[];
  unavailableSources?: readonly Source[];
};

type LegacyAggregatePosition = {
  bind?: string;
  buffers?: Partial<Record<Source, Topic[]>>;
  nextPages?: Partial<Record<Source, number | null>>;
  sourceCursors?: Partial<Record<Source, string | null>>;
  pinnedTopicKeys?: string[];
  manualSources?: Source[];
};

type AggregateFeedSourcePlan = Readonly<FeedSourcePosition> &
  ({ kind: 'buffer-only' } | { kind: 'fetch'; request: PagePosition });

function aggregateFeedCursorBinding(
  sources: readonly Source[],
  scopes: Partial<Record<Source, string>> | undefined,
  discourseAuth: LinuxDoReadAuth | undefined,
  nodeSeekAuthenticated: boolean | undefined,
  category: string | undefined,
  feedFilter: SourceFeedFilter | undefined
) {
  const directScopes = {
    linuxdo:
      discourseAuth?.authenticated === true
        ? JSON.stringify([
            'authenticated',
            discourseAuth.identityKey,
            discourseAuth.sessionEpoch,
            discourseAuth.categoryCacheScope,
            discourseAuth.readingScope
          ])
        : 'public',
    nodeseek: nodeSeekAuthenticated ? 'authenticated' : 'public',
    v2ex: 'public',
    yaohuo: 'public'
  };
  return JSON.stringify([
    sources.map((source) => [source, scopes?.[source] ?? directScopes[source]]),
    category?.trim() || '',
    feedFilter || ''
  ]);
}

function excludePinnedTopics(items: Topic[], pinnedKeys = new Set<string>()) {
  for (const topic of items) {
    if (topic.pinned === true) pinnedKeys.add(topicKey(topic));
  }
  return pinnedKeys.size ? items.filter((topic) => !pinnedKeys.has(topicKey(topic))) : items;
}

function isCursorTopic(value: unknown, source: Source): value is Topic {
  return (
    isRecord(value) &&
    value.source === source &&
    typeof value.id === 'string' &&
    Boolean(value.id.trim()) &&
    typeof value.title === 'string' &&
    Boolean(value.title.trim()) &&
    typeof value.url === 'string' &&
    Boolean(value.url.trim()) &&
    typeof value.createdAt === 'string'
  );
}

function deliverOriginalPage(result: FeedResponse<string>, page: number, limit: number, binding: string): FeedResponse {
  if (result.items.length <= limit) return result;
  return copySourceDiagnosticSummary<FeedResponse>(
    {
      ...result,
      items: result.items.slice(0, limit),
      hasMore: true,
      nextPage: page,
      nextCursor: {
        kind: 'remainder',
        binding,
        page,
        items: result.items.slice(limit),
        next: nextPagePosition(result, { page })
      }
    },
    result
  );
}

// Old page numbers can still be supplied by a restored caller. Unbound input never owns rows or pins.
function legacyAggregatePosition(
  cursor: string,
  sources: readonly Source[],
  binding: string
): AggregateFeedCursor | undefined {
  try {
    const data = JSON.parse(decodeURIComponent(cursor)) as LegacyAggregatePosition;
    if (!isRecord(data) || ('bind' in data && data.bind !== binding)) return;
    const bound = data.bind === binding;
    const states = sources.map<FeedSourcePosition>((source) => {
      const token = data.sourceCursors?.[source];
      const continuation = pagePosition(data.nextPages?.[source], typeof token === 'string' ? token : undefined);
      const rows = data.buffers?.[source];
      return {
        source,
        continuation,
        buffer: bound && Array.isArray(rows) ? rows : [],
        ...(bound && continuation && Array.isArray(data.manualSources) && data.manualSources.includes(source)
          ? { manualContinuation: true }
          : {})
      };
    });
    if (!bound && !states.some((state) => state.continuation)) return;
    return {
      kind: 'aggregate',
      binding,
      states,
      pinnedKeys: bound && Array.isArray(data.pinnedTopicKeys) ? data.pinnedTopicKeys : []
    };
  } catch {
    return;
  }
}

function aggregatePosition(cursor: FeedCursor | undefined, sources: readonly Source[], binding: string) {
  const position = typeof cursor === 'string' ? legacyAggregatePosition(cursor, sources, binding) : cursor;
  if (
    position?.kind !== 'aggregate' ||
    position.binding !== binding ||
    position.states.length !== sources.length ||
    position.states.some((state, index) => state.source !== sources[index])
  )
    return;
  const pinnedKeys = new Set(
    position.pinnedKeys.filter(
      (key) => typeof key === 'string' && sources.some((source) => key.startsWith(source + ':'))
    )
  );
  const states = position.states.map((state) => ({
    ...state,
    buffer: excludePinnedTopics(
      state.buffer.filter((topic) => isCursorTopic(topic, state.source)),
      pinnedKeys
    ).map(stripLinuxDoTopicReading)
  }));
  return { states, pinnedKeys };
}

function includedAggregateSources(includedSources: readonly Source[] | undefined, sources: readonly Source[]) {
  const included = new Set(includedSources || sources);
  return sources.filter((source) => included.has(source));
}

function readSourceFeed({
  source,
  mode,
  discourseAuth,
  feedFilter,
  ...options
}: RequestOptions & {
  source: Source;
  mode: 'direct' | 'aggregate';
  page: number;
  limit: number;
  cursor?: string;
  category?: string;
  categories?: readonly Category[];
  yaohuoScope?: string;
  feedFilter?: SourceFeedFilter;
  authenticated?: boolean;
  nodeSeekUserAgent?: string;
  discourseAuth?: LinuxDoReadAuth;
}): Promise<FeedResponse<string>> {
  const { category, cursor, fetcher, limit, page, signal, timeoutMs } = options;
  if (isDiscourseSource(source)) {
    return getLinuxDoFeed({
      linuxDoAccess: discourseAuth,
      aggregateHead: mode === 'aggregate' && page === 1 && !cursor,
      category,
      cursor,
      fetcher,
      linuxDoFilter: feedFilter as DiscourseFeedFilter | undefined,
      limit,
      page,
      signal,
      timeoutMs
    });
  }
  if (source === 'nodeseek')
    return getNodeSeekFeed({ ...options, feedFilter: feedFilter as NodeSeekFeedFilter | undefined });
  if (source === 'v2ex') return getV2exFeed({ ...options, feedFilter: feedFilter as V2exFeedFilter | undefined });
  if (source === 'yaohuo')
    return getYaohuoFeedDirect({
      category,
      categories: options.categories,
      page,
      cursor,
      scope: options.yaohuoScope,
      limit,
      yaohuoFetcher: fetcher,
      signal,
      timeoutMs
    });
  return unsupportedSourceRead(source);
}

export async function getFeed({
  source,
  page = 1,
  limit = source === 'yaohuo' ? 30 : 20,
  cursor,
  category,
  categories,
  feedFilter,
  fetcher,
  fetcherForSource,
  nodeSeekAuthenticated,
  nodeSeekUserAgent,
  discourseAuth,
  diagnosticTrace,
  preparation = { deadline: Date.now() + READ_PREPARATION_BUDGET_MS },
  includedSources,
  unavailableSources,
  aggregateFeedScopes,
  signal,
  timeoutMs,
  onProgress
}: AggregateReadOptions & {
  source: FeedSource;
  page?: number;
  limit?: number;
  cursor?: FeedCursor;
  category?: string;
  categories?: readonly Category[];
  feedFilter?: SourceFeedFilter;
  aggregateFeedScopes?: Partial<Record<Source, string>>;
  onProgress?: (response: FeedResponse) => void;
}): Promise<FeedResponse> {
  const options = {
    authenticated: nodeSeekAuthenticated,
    page,
    limit,
    cursor: typeof cursor === 'string' ? cursor : undefined,
    category,
    categories,
    yaohuoScope: aggregateFeedScopes?.yaohuo,
    fetcher,
    nodeSeekUserAgent,
    signal,
    timeoutMs
  };
  if (source === 'all') {
    return runForumSourceReadAggregateAttempt(
      fetcher || fetch,
      async (aggregateFetcher, scopeFetcher) => {
        const unavailableSourceSet = new Set(unavailableSources);
        const sources = includedAggregateSources(includedSources, sourceValues).filter(
          (item) => !unavailableSourceSet.has(item)
        );
        const binding = aggregateFeedCursorBinding(
          sources,
          aggregateFeedScopes,
          discourseAuth,
          nodeSeekAuthenticated,
          category,
          feedFilter
        );
        const resumed = aggregatePosition(cursor, sources, binding);
        const sourceStates = resumed?.states ?? sources.map<FeedSourcePosition>((source) => ({ source, buffer: [] }));
        const pinnedKeys = new Set(resumed?.pinnedKeys);
        const currentPage = cursor && !resumed ? 1 : page;
        const continuing = Boolean(resumed);
        const bufferedItems = sourceStates.flatMap((state) => state.buffer);
        const hasRetryableCursor = continuing && hasFeedContinuation(sourceStates);
        const plans = sourceStates.map<AggregateFeedSourcePlan>((state) => {
          const { continuation } = state;
          if (continuing && (!continuation || state.buffer.length >= limit)) {
            return { ...state, kind: 'buffer-only' };
          }
          return {
            ...state,
            kind: 'fetch',
            request: continuation ?? { page: currentPage }
          };
        });
        const adapterLimit = limit < 30 ? limit * sources.length : limit;
        let visibleItems: Topic[] = [];
        const previewLimit = Math.floor(limit / Math.max(1, sources.length));
        const results = await Promise.allSettled(
          plans.map((plan): Promise<FeedResponse<string>> => {
            const item = plan.source;
            if (plan.kind === 'buffer-only') {
              return Promise.resolve({ items: [], errors: {} });
            }
            const startedAt = Date.now();
            return readWithinAggregateSourceBudget(
              item,
              signal,
              (sourceSignal) => {
                const readSource = (sourceFetcher: Fetcher) =>
                  readSourceFeed({
                    ...options,
                    source: item,
                    mode: 'aggregate',
                    discourseAuth,
                    cursor: plan.request.cursor,
                    fetcher: sourceFetcher,
                    limit: item === 'v2ex' ? limit : adapterLimit,
                    page: plan.request.page,
                    signal: sourceSignal
                  });
                const sourceFetcher = fetcherForSource ? scopeFetcher(fetcherForSource(item)) : aggregateFetcher;
                return item === 'linuxdo' || item === 'nodeseek'
                  ? runForumSourceReadAttempt(item, sourceFetcher, readSource, () => !sourceSignal.aborted)
                  : readSource(sourceFetcher);
              },
              {
                prepare: prepareReadUserAgent(item, 'feed', nodeSeekUserAgent, discourseAuth?.userAgent),
                preparation,
                trace: diagnosticTrace,
                timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS
              }
            ).then(
              (value) => {
                if (
                  onProgress &&
                  currentPage === 1 &&
                  !continuing &&
                  !signal?.aborted &&
                  value.items.length &&
                  previewLimit
                ) {
                  // Reserve each source's share so already visible posts survive the final balanced page.
                  const previewCandidates = excludePinnedTopics(value.items);
                  const preview = sortTopicsByTime(mergeTopicsWithLinuxDoMetadata([], previewCandidates)).slice(
                    0,
                    previewLimit
                  );
                  if (preview.length) {
                    visibleItems = mergeTopicsWithLinuxDoMetadata(visibleItems, preview);
                    onProgress({ items: visibleItems, errors: {} });
                  }
                }
                if (diagnosticTrace) {
                  markDiagnosticStage(diagnosticTrace, 'transport', {
                    source: item,
                    state: 'success',
                    latencyMs: Date.now() - startedAt
                  });
                }
                return value;
              },
              (error) => {
                const aggregateTimedOut =
                  typeof error === 'object' &&
                  error !== null &&
                  (error as { reason?: unknown }).reason === 'aggregate_timeout';
                const reason = aggregateTimedOut ? 'timeout' : normalizeDiagnosticReason(error);
                if (diagnosticTrace) {
                  markDiagnosticStage(diagnosticTrace, 'transport', {
                    source: item,
                    state: reason === 'timeout' || reason === 'canceled' ? reason : 'failure',
                    reason,
                    latencyMs: Date.now() - startedAt
                  });
                }
                throw error;
              }
            );
          })
        );
        if (signal?.aborted) throw new RequestCanceledError();
        const { errors, facts, fulfilled } = collectSourceResults(results, sources);
        const incomingItems = fulfilled.flatMap((response) => response.items);
        const incomingUpdates = fulfilled.flatMap((response) => response.topicUpdates ?? []);
        const updatesByKey = new Map<string, Topic>();
        for (const update of incomingUpdates) {
          const key = topicKey(update);
          if (update.pinned === true) pinnedKeys.add(key);
          const existing = updatesByKey.get(key);
          updatesByKey.set(key, existing ? applyFeedTopicUpdate(existing, update) : update);
        }
        const matchedUpdateKeys = new Set<string>();
        const applyMatchingUpdate = (topic: Topic) => {
          const key = topicKey(topic);
          const update = updatesByKey.get(key);
          if (!update) return topic;
          matchedUpdateKeys.add(key);
          return applyFeedTopicUpdate(topic, update);
        };
        const updatedBufferedItems = bufferedItems.map(applyMatchingUpdate);
        const candidates = [...updatedBufferedItems, ...incomingItems];
        const unpinnedCandidates = excludePinnedTopics(candidates, pinnedKeys);
        const mergedCandidates = mergeTopicsWithLinuxDoMetadata([], unpinnedCandidates).map(applyMatchingUpdate);
        const items = sortTopicsByTime(mergedCandidates);
        const balanced = balanceTopicsBySource(items).slice(0, limit);
        const balancedKeys = new Set(balanced.map(topicKey));
        const visiblePreferred = visibleItems.filter((item) => balancedKeys.has(topicKey(item)));
        const selected = mergeTopicsWithLinuxDoMetadata(visiblePreferred, balanced);
        const selectedKeys = new Set(selected.map(topicKey));
        const nextBuffers: Partial<Record<Source, Topic[]>> = {};
        for (const item of items) {
          if (selectedKeys.has(topicKey(item))) {
            continue;
          }
          (nextBuffers[item.source] ??= []).push(item);
        }
        const forwardedTopicUpdates: Topic[] = [];
        for (const [key, update] of updatesByKey.entries()) {
          if (matchedUpdateKeys.has(key)) continue;
          forwardedTopicUpdates.push(update);
        }
        const nextStates = plans.map<FeedSourcePosition>((plan, index) => {
          const result = results[index];
          const buffer = nextBuffers[plan.source]?.map(stripLinuxDoTopicReading) ?? [];
          if (result?.status === 'fulfilled') {
            const continuation =
              plan.kind === 'fetch' ? nextPagePosition(result.value, plan.request) : plan.continuation;
            const manualContinuation =
              plan.kind === 'fetch' ? result.value.manualContinuation : plan.manualContinuation;
            return {
              source: plan.source,
              buffer,
              continuation,
              manualContinuation
            };
          }
          const aggregateTimedOut =
            result?.status === 'rejected' &&
            typeof result.reason === 'object' &&
            result.reason !== null &&
            (result.reason as { reason?: unknown }).reason === 'aggregate_timeout';
          return {
            source: plan.source,
            buffer,
            manualContinuation: plan.manualContinuation,
            continuation:
              plan.kind === 'fetch' && (hasRetryableCursor || fulfilled.length > 0 || aggregateTimedOut)
                ? plan.request
                : undefined
          };
        });
        const nextCursor: AggregateFeedCursor | undefined = hasFeedContinuation(nextStates)
          ? { kind: 'aggregate', binding, states: nextStates, pinnedKeys: [...pinnedKeys] }
          : undefined;
        // Draining a full buffer does not consume the protected source position.
        const manualContinuation = nextStates.some(
          (state) => state.manualContinuation && state.continuation && state.buffer.length < limit
        );
        const response: FeedResponse = {
          items: selected,
          ...(forwardedTopicUpdates.length ? { topicUpdates: forwardedTopicUpdates } : {}),
          errors,
          validSources: plans
            .filter((plan, i) => {
              const r = results[i];
              return (
                plan.kind === 'fetch' &&
                r?.status === 'fulfilled' &&
                !r.value.errors?.[plan.source] &&
                sourceDiagnosticSummary(r.value)?.isParseEmpty !== true
              );
            })
            .map((plan) => plan.source),
          hasMore: Boolean(nextCursor),
          ...(manualContinuation ? { manualContinuation: true } : {}),
          nextPage: nextCursor ? currentPage + 1 : null,
          nextCursor
        };
        return mergeSourceDiagnosticSummaries(response, 'aggregate-feed', fulfilled, {
          ...facts,
          candidateCount: selected.length + facts.droppedCount,
          validCount: selected.length,
          hasRepeatedCursor:
            facts.hasRepeatedCursor ||
            (continuing &&
              !selected.length &&
              nextStates.every(
                (state, index) =>
                  state.continuation?.page === sourceStates[index]?.continuation?.page &&
                  state.continuation?.cursor === sourceStates[index]?.continuation?.cursor
              )),
          isExpectedEmpty:
            selected.length === 0 &&
            (candidates.length > unpinnedCandidates.length ||
              (facts.droppedCount === 0 && (currentPage > 1 || Boolean(category) || Boolean(nextCursor))))
        });
      },
      () => signal?.aborted !== true
    );
  }
  const keepsOriginalPage = source === 'nodeseek' || (source === 'v2ex' && !category && feedFilter !== 'latest');
  const binding = keepsOriginalPage
    ? aggregateFeedCursorBinding(
        [source],
        aggregateFeedScopes,
        discourseAuth,
        nodeSeekAuthenticated,
        category,
        feedFilter
      )
    : '';
  if (cursor && typeof cursor !== 'string') {
    if (
      keepsOriginalPage &&
      cursor.kind === 'remainder' &&
      cursor.binding === binding &&
      cursor.page === page &&
      cursor.items.length &&
      cursor.items.every((topic) => isCursorTopic(topic, source))
    ) {
      return deliverOriginalPage(
        {
          items: cursor.items,
          errors: {},
          hasMore: Boolean(cursor.next),
          nextPage: cursor.next?.page ?? null,
          nextCursor: cursor.next?.cursor ?? null
        },
        page,
        limit,
        binding
      );
    }
    options.page = 1;
  }
  const result = await readSourceFeed({ ...options, source, mode: 'direct', discourseAuth, feedFilter });
  return keepsOriginalPage ? deliverOriginalPage(result, options.page, limit, binding) : result;
}

export async function getCategories({
  source = 'all',
  v2exNodeDirectory,
  fetcher,
  fetcherForSource,
  nodeSeekAuthenticated,
  nodeSeekUserAgent,
  discourseAuth,
  yaohuoLocalCategories,
  diagnosticTrace,
  preparation = { deadline: Date.now() + READ_PREPARATION_BUDGET_MS },
  includedSources,
  unavailableSources,
  signal,
  timeoutMs
}: AggregateReadOptions & {
  source?: FeedSource;
  v2exNodeDirectory?: boolean;
  yaohuoLocalCategories?: boolean;
} = {}): Promise<CategoriesResponse> {
  const readSourceCategories = (item: Source, sourceFetcher: Fetcher): Promise<CategoriesResponse> => {
    if (signal?.aborted) return Promise.reject(new RequestCanceledError());
    if (unavailableSources?.includes(item)) return unavailableSourceRead(item);
    return readWithinAggregateSourceBudget(
      item,
      signal,
      (sourceSignal) => {
        const readSource = (activeFetcher: Fetcher) =>
          getSourceCategories({
            source: item,
            v2exNodeDirectory,
            nodeSeekAuthenticated,
            nodeSeekUserAgent,
            discourseAuth,
            yaohuoLocalCategories,
            fetcher: activeFetcher,
            signal: sourceSignal,
            timeoutMs
          });
        return source === 'all' && (item === 'linuxdo' || item === 'nodeseek')
          ? runForumSourceReadAttempt(item, sourceFetcher, readSource, () => !sourceSignal.aborted)
          : readSource(sourceFetcher);
      },
      {
        prepare: prepareReadUserAgent(item, 'categories', nodeSeekUserAgent, discourseAuth?.userAgent),
        preparation,
        trace: diagnosticTrace
      }
    );
  };
  if (source === 'all') {
    return runForumSourceReadAggregateAttempt(
      fetcher || fetch,
      async (aggregateFetcher, scopeFetcher) => {
        const sources = includedAggregateSources(includedSources, sourceValues);
        const results = await Promise.allSettled(
          sources.map((item) =>
            readSourceCategories(item, fetcherForSource ? scopeFetcher(fetcherForSource(item)) : aggregateFetcher)
          )
        );
        if (signal?.aborted) throw new RequestCanceledError();
        const { errors, facts, fulfilled } = collectSourceResults(results, sources);
        const items = fulfilled.flatMap((response) => response.items);
        return mergeSourceDiagnosticSummaries({ items, errors }, 'aggregate-categories', fulfilled, {
          ...facts,
          candidateCount: items.length + facts.droppedCount,
          validCount: items.length
        });
      },
      () => signal?.aborted !== true
    );
  }
  return readSourceCategories(source, fetcher || fetch);
}

export function getSourceCategories({
  source,
  v2exNodeDirectory,
  fetcher,
  nodeSeekAuthenticated,
  nodeSeekUserAgent,
  discourseAuth,
  yaohuoLocalCategories,
  signal,
  timeoutMs
}: NonNullable<Parameters<typeof getCategories>[0]> & { source: Source }): Promise<CategoriesResponse> {
  if (signal?.aborted) return Promise.reject(new RequestCanceledError());
  if (source === 'yaohuo')
    return getYaohuoCategoriesDirect(fetcher, { signal, timeoutMs, localOnly: yaohuoLocalCategories });
  if (isDiscourseSource(source)) {
    return getLinuxDoCategories({ linuxDoAccess: discourseAuth, fetcher, signal, timeoutMs });
  }
  const options = { authenticated: nodeSeekAuthenticated, fetcher, nodeSeekUserAgent, signal, timeoutMs };
  if (source === 'nodeseek') return getNodeSeekCategories(options);
  if (source === 'v2ex') return getV2exCategories({ ...options, v2exNodeDirectory });
  return unsupportedSourceRead(source);
}

export { applyFeedTopicUpdate };
