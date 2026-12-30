import { topicKey } from '@/domain/forum/entityKeys';
import { balanceTopicsBySource, hasFeedContinuation } from '@/domain/forum/feed';
import { sortTopicsByTime } from '@/domain/forum/html';
import type {
  Source,
  FeedSource,
  SourceFeedFilter,
  Topic,
  Category,
  CategoriesResponse,
  AggregateFeedCursor,
  FeedCursor,
  FeedResponse,
  FeedSourcePosition
} from '@/domain/forum/models';
import { pagePosition, nextPagePosition, type PagePosition } from '@/domain/forum/pagination';
import {
  sourceDiagnosticSummary,
  copySourceDiagnosticSummary,
  mergeSourceDiagnosticSummaries
} from '@/platform/diagnostics/sourceDiagnosticSummary';
import { RequestCanceledError } from '@/platform/network/request';
import { isCanceledRequest } from '@/platform/network/errors';
import { getNodeSeekCategories, getNodeSeekFeed } from '@/sources/nodeseek/reader';
import { getLinuxDoCategories, getLinuxDoFeed } from '@/sources/linuxdo/reader';
import { getV2exCategories, getV2exFeed } from '@/sources/v2ex/reader';
import { getYaohuoCategoriesDirect, getYaohuoFeedDirect } from '@/sources/yaohuo/reader';
import {
  applyFeedTopicUpdate,
  mergeTopicsWithLinuxDoMetadata,
  stripLinuxDoTopicReading
} from '@/sources/linuxdo/feedReadingEvidence';
import type { PreparedRead } from './forumSourceReadAttempt';
import { collectSourceResults } from './readAggregation';
import type { ReadOwner, ReadRequest, SiteReadAccess } from './readSession';
import type { RetainedFeedWindow } from './feedPages';

export type CategoryRequest = ReadRequest & { source: Source; v2exNodeDirectory?: boolean };
type Directory = CategoryRequest & SiteReadAccess & { yaohuoLocalCategories?: boolean };
export type FeedRequest = ReadRequest & {
  source: FeedSource;
  page?: number;
  cursor?: FeedCursor;
  category?: string;
  categories?: readonly Category[];
  feedFilter?: SourceFeedFilter;
  limit?: number;
  visiblePrefix?: readonly Topic[];
  /** Completed sites to leave untouched while adding or retrying a source. */
  retained?: RetainedFeedWindow;
  previousPins?: readonly Topic[];
};
type List = FeedRequest & SiteReadAccess & { source: Source; siteScope?: string };
type Aggregate = FeedRequest & {
  sites: readonly [Source, string][];
  isCurrent: () => boolean;
  onProgress?: (response: FeedResponse) => void;
  readSite: (source: Source, position: PagePosition) => Promise<PreparedRead<FeedResponse<string>>>;
};

function checkSource(source: Source, items: readonly { source: Source }[]) {
  if (items.some((item) => item.source !== source)) throw new Error('返回内容与请求来源不一致');
}

function sourceCategories(input: Directory): Promise<CategoriesResponse> {
  const { source, fetcher, signal, timeoutMs } = input;
  const shared = { fetcher, signal, timeoutMs };
  switch (source) {
    case 'nodeseek':
      return getNodeSeekCategories({
        ...shared,
        authenticated: input.nodeSeekAuthenticated,
        nodeSeekUserAgent: input.nodeSeekUserAgent
      });
    case 'linuxdo':
      return getLinuxDoCategories({ ...shared, linuxDoAccess: input.discourseAuth });
    case 'v2ex':
      return getV2exCategories({ ...shared, v2exNodeDirectory: input.v2exNodeDirectory });
    case 'yaohuo':
      return getYaohuoCategoriesDirect(fetcher, { signal, timeoutMs, localOnly: input.yaohuoLocalCategories });
  }
}

export async function getCategories(input: Directory): Promise<CategoriesResponse> {
  const page = await sourceCategories(input);
  checkSource(input.source, page.items);
  return page;
}

function providerPage(input: List, position: PagePosition, owner: ReadOwner) {
  const { source, fetcher, signal, timeoutMs } = input;
  const { category, feedFilter, limit } = input;
  const params = { fetcher, signal, timeoutMs, category, ...position, cursor: position.cursor };
  switch (source) {
    case 'nodeseek':
      return getNodeSeekFeed({
        ...params,
        feedFilter: feedFilter === 'replyTime' || feedFilter === 'postTime' ? feedFilter : undefined,
        authenticated: input.nodeSeekAuthenticated,
        nodeSeekUserAgent: input.nodeSeekUserAgent
      });
    case 'v2ex':
      return getV2exFeed({
        ...params,
        limit,
        feedFilter: feedFilter === 'all' || feedFilter === 'hot' || feedFilter === 'latest' ? feedFilter : undefined
      });
    case 'linuxdo':
      return getLinuxDoFeed({
        ...params,
        limit,
        previousPins: owner === 'request' ? input.previousPins : undefined,
        linuxDoAccess: input.discourseAuth,
        linuxDoFilter:
          feedFilter === 'replyTime' || feedFilter === 'postTime' || feedFilter === 'all' ? undefined : feedFilter,
        aggregateHead: owner === 'provider' && position.page === 1 && !position.cursor
      });
    case 'yaohuo':
      return getYaohuoFeedDirect({
        ...params,
        limit,
        yaohuoFetcher: fetcher,
        categories: input.categories,
        scope: input.siteScope
      });
  }
}

export async function getFeedSource(input: List, position: PagePosition, owner: ReadOwner) {
  const page = await providerPage(input, position, owner);
  checkSource(input.source, page.items);
  if (page.topicUpdates) checkSource(input.source, page.topicUpdates);
  return page;
}

async function aggregate(
  current: () => boolean,
  sites: Source[],
  read: (source: Source) => Promise<PreparedRead<FeedResponse<string>>>,
  done: (source: Source, value: FeedResponse<string>) => void
) {
  const accepted: PreparedRead<FeedResponse<string>>[] = [];
  const results = await Promise.allSettled(
    sites.map(async (source) => {
      const result = await read(source);
      if (current()) {
        done(source, result.page);
        accepted.push(result);
      }
      return result.page;
    })
  );
  // A reusable site owns its route independently. Losing that route cancels
  // this composition before it can commit recoveries or a failed-site cursor.
  if (!current() || results.some((result) => result.status === 'rejected' && isCanceledRequest(result.reason)))
    throw new RequestCanceledError();
  // The provider budget ends after parsing and source validation. A recovery
  // may outlast it and cannot turn a usable page into a transport failure.
  for (const result of accepted) await result.accept?.(current);
  if (!current()) throw new RequestCanceledError();
  return collectSourceResults(results, sites);
}

function scopeOf(input: FeedRequest, sites: readonly [Source, string][]) {
  return JSON.stringify([sites, input.category ?? '', input.feedFilter ?? '']);
}

function localPage(items: Topic[], binding: string, page: number, limit: number, next: PagePosition | undefined) {
  if (items.length > limit) {
    const nextCursor: FeedCursor = { kind: 'remainder', items: items.slice(limit), binding, page, next };
    return { items: items.slice(0, limit), hasMore: true, nextPage: page, nextCursor };
  }
  return { items, hasMore: !!next, nextPage: next?.page ?? null, nextCursor: next?.cursor ?? null };
}

export async function getFeed(input: List & { beforeRequest?: () => Promise<void> }): Promise<FeedResponse> {
  const { source, limit = 30 } = input;
  const binding = scopeOf(input, [[source, input.siteScope ?? 'public']]);
  const { cursor } = input;
  const continuation = typeof cursor === 'object';
  if (continuation && cursor.kind === 'remainder' && cursor.binding === binding) {
    return { ...localPage(cursor.items, binding, cursor.page, limit, cursor.next), errors: {}, validSources: [] };
  }
  const position = pagePosition(continuation ? 1 : (input.page ?? 1), continuation ? undefined : cursor);
  if (!position) return { items: [], errors: {}, hasMore: false, nextPage: null };
  if (input.beforeRequest) await input.beforeRequest();
  const page = await getFeedSource(input, position, 'request');
  if (source === 'linuxdo') return page;
  const next = nextPagePosition(page, position);
  return copySourceDiagnosticSummary({ ...page, ...localPage(page.items, binding, position.page, limit, next) }, page);
}

function advance(prior: FeedSourcePosition, page: FeedResponse<string>, pinned: Set<string>): FeedSourcePosition {
  const { source } = prior;
  const continuation = nextPagePosition(page, prior.continuation!);
  const updates = new Map(page.topicUpdates?.map((row) => [topicKey(row), row]));
  const candidates = mergeTopicsWithLinuxDoMetadata(prior.buffer, page.items);
  for (const row of [...page.items, ...updates.values()]) if (row.pinned) pinned.add(topicKey(row));
  const buffer = candidates
    .filter((row) => !pinned.has(topicKey(row)))
    .map((row) => {
      const update = updates.get(topicKey(row));
      return update ? applyFeedTopicUpdate(row, update) : row;
    });
  return { source, buffer, continuation, manualContinuation: page.manualContinuation };
}

function unshown(rows: Topic[], excluded: Set<string>) {
  return rows
    .filter((row) => !excluded.has(topicKey(row)))
    .map((row) => (row.source === 'linuxdo' ? stripLinuxDoTopicReading(row) : row));
}

function rank(items: Topic[]) {
  return balanceTopicsBySource(sortTopicsByTime(items));
}

export async function getAggregateFeed(input: Aggregate): Promise<FeedResponse> {
  const { cursor, limit = 30 } = input;
  const sites = input.sites.map(([source]) => source);
  const binding = scopeOf(input, input.sites);
  const old =
    typeof cursor === 'object' && cursor.kind === 'aggregate' && cursor.binding === binding ? cursor : undefined;
  const retained = cursor ? undefined : input.retained;
  const previous = old ?? retained?.nextCursor;
  const page = old ? (input.page ?? 1) : (retained?.throughPage ?? 1);
  const pinned = new Set(previous?.pinnedKeys);
  const states = new Map<Source, FeedSourcePosition>();
  const keep = new Set(retained?.retainedSources);
  for (const source of sites) {
    const prior = previous?.states.find((s) => s.source === source);
    states.set(
      source,
      prior
        ? {
            ...prior,
            buffer: unshown(prior.buffer, pinned)
          }
        : { source, buffer: [], continuation: old || keep.has(source) ? undefined : { page: 1 } }
    );
  }
  const available = () => [...states.values()].flatMap((s) => (keep.has(s.source) ? [] : s.buffer));

  const reads = sites.filter((source) => {
    const lane = states.get(source)!;
    return !keep.has(source) && lane.continuation && lane.failed !== 'parse' && lane.buffer.length < limit;
  });
  const valid = new Set<Source>();
  const parseFailures = new Set<Source>();
  const visible = new Map<string, Topic>();
  if (input.onProgress) {
    for (const item of input.visiblePrefix ?? []) {
      if (states.has(item.source) && !item.pinned && visible.size < limit) visible.set(topicKey(item), item);
    }
  }
  const { fulfilled, errors, facts } = await aggregate(
    input.isCurrent,
    reads,
    (source) => input.readSite(source, states.get(source)!.continuation!),
    (source, response) => {
      if (response.errors[source]) return;
      if (sourceDiagnosticSummary(response)?.isParseEmpty) {
        parseFailures.add(source);
        return;
      }
      valid.add(source);
      const next = advance(states.get(source)!, response, pinned);
      states.set(source, next);
      if (!input.onProgress) return;
      const partial = rank(next.buffer).slice(0, Math.floor(limit / sites.length));
      if (!partial.length) return;
      for (const item of partial) {
        if (visible.size < limit || visible.has(topicKey(item))) visible.set(topicKey(item), item);
      }
      input.onProgress({ items: [...visible.values()], errors: {} });
    }
  );
  for (const source of parseFailures) {
    errors[source] = { kind: 'ordinary', reason: 'parse_empty', message: '列表解析失败，请重试', retryable: true };
  }
  for (const source of sites) {
    if (retained?.errors[source]) {
      errors[source] = retained.errors[source];
      facts.partialErrorCount++;
    }
    const error = errors[source];
    if (!error) continue;
    states.set(source, { ...states.get(source)!, failed: error.reason === 'parse_empty' ? 'parse' : 'request' });
  }
  const all = rank(available());
  let items = all.slice(0, limit);
  if (retained) {
    const fixed = retained.items.filter((row) => states.has(row.source));
    // New sites may fill vacant slots. A full window leaves their rows buffered.
    items = [...fixed, ...all.slice(0, Math.max(0, page * limit - fixed.length))];
  } else if (visible.size) {
    const candidates = new Map(all.map((row) => [topicKey(row), row]));
    const fixed: Topic[] = [];
    for (const key of visible.keys()) {
      const current = candidates.get(key);
      if (current) fixed.push(current);
      candidates.delete(key);
    }
    items = [...fixed, ...candidates.values()].slice(0, limit);
  }
  const shown = new Set(items.map(topicKey));
  const positions = [...states.values()].map((lane) => ({
    ...lane,
    buffer: unshown(lane.buffer, shown)
  }));
  const hasMore = hasFeedContinuation(positions);
  const retryable = (old || retained || valid.size) && positions.some((lane) => lane.failed && lane.continuation);
  const nextCursor: AggregateFeedCursor | undefined =
    hasMore || retryable ? { kind: 'aggregate', binding, states: positions, pinnedKeys: [...pinned] } : undefined;
  const updates = fulfilled.flatMap((p) => (sourceDiagnosticSummary(p)?.isParseEmpty ? [] : (p.topicUpdates ?? [])));
  const result: FeedResponse = {
    items,
    errors,
    validSources: sites.filter((source) => valid.has(source)),
    hasMore,
    nextPage: hasMore ? page + 1 : null,
    nextCursor,
    ...(updates.length && { topicUpdates: updates }),
    ...(hasMore && positions.some((s) => s.manualContinuation) && { manualContinuation: true })
  };
  return mergeSourceDiagnosticSummaries(result, 'aggregate-feed', fulfilled, {
    ...facts,
    partialErrorCount: facts.partialErrorCount + parseFailures.size,
    validCount: items.length,
    isParseEmpty: !items.length && !valid.size && parseFailures.size > 0,
    ...(!items.length && valid.size && { isExpectedEmpty: true })
  });
}
