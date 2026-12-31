import { LINUX_DO_NEW_TOPIC_LIMIT } from '@/domain/forum/feedOptions';
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  RequestCanceledError,
  RequestTimeoutError,
  withAbortableTimeout
} from '@/platform/network/request';
import type { AccessRequirement, DiscourseFeedFilter, FeedResponse, Topic } from '@/domain/forum/models';
import { sortTopicsByCreatedAt } from '@/domain/forum/html';
import { isRecord } from '@/domain/shared/record';
import {
  stripLinuxDoTopicReading,
  mergeTopicsWithLinuxDoMetadata,
  applyFeedTopicUpdate,
  recordLinuxDoFeedReading,
  readingEvidenceForTopic,
  setLinuxDoResponseReadingEvidence,
  mergeSameResponseDuplicateLinuxDoTopic
} from './feedReadingEvidence';
import { shouldUpdateAccessRequirement } from '@/domain/forum/accessRequirements';
import { LINUXDO_BASE_URL as BASE_URL, linuxDoFeedParams, linuxDoFeedPath, linuxDoFeedRoute } from './protocol';
import { annotateSourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import { discourseOriginalPoster, discourseUsersById } from '@/sources/discourse/model';
import { sourceErrorFromUnknown } from '@/sources/sourceErrors';
import {
  LIST_PAGE_SIZE,
  categoryMapForTopics,
  categoryPinPath,
  fetchLinuxDoJson,
  isCurrentReader,
  normalizeTopic,
  readCategoryMap,
  type LinuxDoCategoryMap,
  type LinuxDoOptions,
  type LinuxDoReadAuth
} from './reader';

const LATEST_PINS_TIMEOUT_MS = 1_500;
const LINUXDO_FEED_CURSOR_SEEN_LIMIT = 200;
const LINUXDO_FEED_HISTORY_LIMIT = 64;
const LINUXDO_FEED_MAX_STALLED_PAGES = 2;
const LINUXDO_FEED_MAX_OVERLAP_PAGES = 6;

function linuxDoResponseReadingScope(access?: LinuxDoReadAuth): string | null {
  if (access?.authenticated !== true) return null;
  return (
    access.readingScope?.trim() || access.identityKey?.trim() || access.categoryCacheScope?.trim() || 'authenticated'
  );
}

type LinuxDoFeedCursorBinding = {
  source: 'linuxdo';
  identity: string;
  session: string;
  filter: string;
};

type LinuxDoFeedCursorPosition = {
  page: number;
  offset: number;
  firstId?: string;
};

type LinuxDoFeedCursorState = {
  seenIds: Set<string>;
  pinIds: Set<string>;
  pinnedIds: Set<string>;
  accessById: Map<string, AccessRequirement>;
  pageHistory: Set<string>;
};

type LinuxDoFeedCursor = LinuxDoFeedCursorPosition &
  LinuxDoFeedCursorState & {
    origin: 'legacy' | 'restart' | 'cursor';
  };

type LinuxDoFeedScan =
  | {
      kind: 'reading';
      page: number;
      categories: LinuxDoCategoryMap;
      overlapPages: number;
      invalidPages: number;
    }
  | {
      kind: 'ready';
      manualContinuation?: true;
      nextPosition?: LinuxDoFeedCursorPosition;
    };

function linuxDoFeedRows(data: Record<string, unknown> | undefined) {
  return isRecord(data?.topic_list) && Array.isArray(data.topic_list.topics) ? data.topic_list.topics : [];
}

function isLinuxDoFeedPin(raw: Record<string, unknown>, category?: string, sitePins = false) {
  if (raw.unpinned === true ? !sitePins : raw.pinned !== true) return false;
  if (!category) return raw.pinned_globally === true;
  return !/^\d+$/.test(category) || String(raw.category_id) === String(Number(category));
}

function normalizeLinuxDoFeedRows(
  rows: unknown[],
  data: Record<string, unknown> | undefined,
  categoryMap: LinuxDoCategoryMap,
  category?: string,
  sitePins = false,
  readingScope: string | null = null
) {
  const users = discourseUsersById(data?.users);
  const byId = new Map<string, Topic>();
  let validCount = 0;
  for (const raw of rows) {
    if (!isRecord(raw)) continue;
    const topic = normalizeTopic(raw, categoryMap, discourseOriginalPoster(raw, users));
    if (!topic) continue;
    // Forum feed endpoints list ordinary topics even when they omit the archetype.
    topic.isPrivateMessage ??= false;
    topic.pinned = isLinuxDoFeedPin(raw, category, sitePins) || undefined;
    recordLinuxDoFeedReading(topic, raw, readingScope);
    validCount++;
    const previous = byId.get(topic.id);
    byId.set(topic.id, previous ? mergeSameResponseDuplicateLinuxDoTopic(previous, topic) : topic);
  }
  return { byId, droppedCount: rows.length - validCount };
}

// Discourse includes descendants unless the request explicitly opts out with no_subcategories.
export function matchesLinuxDoFeedCategory(
  category: string | undefined,
  id: string | undefined,
  parentCategory?: (id: string) => string | undefined
) {
  if (!category || category === id) return true;
  const seen = new Set<string>();
  while (id && !seen.has(id)) {
    seen.add(id);
    id = parentCategory?.(id);
    if (id === category) return true;
  }
  return false;
}

// Discourse returns a single page for the entire set of IDs, even when it advertises another page.
export async function getLinuxDoNewTopics(
  ids: readonly string[],
  options: LinuxDoOptions & { category?: string }
): Promise<FeedResponse<string>> {
  const requested = new Set(ids);
  if (
    !requested.size ||
    requested.size > LINUX_DO_NEW_TOPIC_LIMIT ||
    ids.some((id) => !/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id)))
  )
    throw new Error('新帖编号无效');
  const data = await fetchLinuxDoJson<Record<string, unknown>>(
    linuxDoFeedPath(),
    { ...linuxDoFeedParams(1, options.category), topic_ids: [...requested].join(',') },
    options,
    { requireObject: true }
  );
  if (!isRecord(data.topic_list) || !Array.isArray(data.topic_list.topics))
    throw new Error('linux.do 新帖列表无法解析');
  const rows = linuxDoFeedRows(data);
  const categoryMap = await categoryMapForTopics(data, rows, options);
  const { byId, droppedCount } = normalizeLinuxDoFeedRows(
    rows,
    data,
    categoryMap,
    options.category,
    options.linuxDoAccess?.authenticated === true,
    linuxDoResponseReadingScope(options.linuxDoAccess)
  );
  if (droppedCount || [...byId.keys()].some((id) => !requested.has(id))) throw new Error('linux.do 新帖列表无法确认');
  const items = [...byId.values()].filter(
    (topic) =>
      !topic.isPrivateMessage &&
      matchesLinuxDoFeedCategory(options.category, topic.categoryId, (id) => categoryMap.get(id)?.parentId)
  );
  return { items: sortTopicsByCreatedAt(items), errors: {}, hasMore: false };
}

type LinuxDoUpstreamContinuation =
  { kind: 'none' } | { kind: 'points-back' } | { kind: 'advances'; nextPage: number; explicitPage?: number };

function parseLinuxDoUpstreamContinuation(
  rawUrl: unknown,
  filter: DiscourseFeedFilter,
  category: string | undefined,
  currentUpstreamPage: number
): LinuxDoUpstreamContinuation {
  if (typeof rawUrl !== 'string') return { kind: 'none' };
  const trimmed = rawUrl.trim();
  if (!trimmed) return { kind: 'none' };
  let target: URL;
  try {
    target = new URL(trimmed, BASE_URL);
  } catch {
    return { kind: 'none' };
  }
  if (target.origin !== BASE_URL) return { kind: 'none' };
  const { segment: baseSegment, subset } = linuxDoFeedRoute(filter);
  const pathPattern = new RegExp(`^\\/(?:c\\/[^/]+(?:\\/[^/]+)*\\/l\\/)?${baseSegment}(?:\\.json)?$`);
  if (!pathPattern.test(target.pathname)) return { kind: 'none' };
  if (subset && target.searchParams.has('subset') && target.searchParams.get('subset') !== subset) {
    return { kind: 'none' };
  }
  if (category) {
    const expectedCategory = /^\d+$/.test(category) ? String(Number(category)) : category;
    if (target.searchParams.has('category') && target.searchParams.get('category') !== expectedCategory) {
      return { kind: 'none' };
    }
    const pathCategoryIdMatch = target.pathname.match(/^\/c\/(?:[^/]+\/)*(\d+)\/l\//);
    if (pathCategoryIdMatch && /^\d+$/.test(category) && pathCategoryIdMatch[1] !== expectedCategory) {
      return { kind: 'none' };
    }
  }
  const pages = target.searchParams.getAll('page');
  if (pages.length > 1) return { kind: 'none' };
  if (pages.length === 1) {
    const rawPage = pages[0]!.trim();
    if (!rawPage) return { kind: 'none' };
    if (/^\d+$/.test(rawPage)) {
      const targetUpstreamPage = Number(rawPage);
      if (!Number.isSafeInteger(targetUpstreamPage)) return { kind: 'none' };
      if (targetUpstreamPage <= currentUpstreamPage) {
        return { kind: 'points-back' };
      }
      return { kind: 'advances', nextPage: targetUpstreamPage + 1, explicitPage: targetUpstreamPage };
    }
    return { kind: 'advances', nextPage: currentUpstreamPage + 2 };
  }
  const beforeValues = target.searchParams.getAll('before');
  if (beforeValues.length === 1 && beforeValues[0]!.trim()) {
    return { kind: 'advances', nextPage: currentUpstreamPage + 2 };
  }
  return { kind: 'none' };
}

function hasValidLinuxDoPinContinuation(rawUrl: unknown, currentFilterPage: number) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const target = new URL(rawUrl.trim(), BASE_URL);
    if (target.origin !== BASE_URL) return false;
    if (!/^\/filter(?:\.json)?$/.test(target.pathname)) return false;
    const pages = target.searchParams.getAll('page');
    if (pages.length === 1 && /^\d+$/.test(pages[0]!.trim())) {
      const nextPage = Number(pages[0]!.trim());
      return Number.isSafeInteger(nextPage) && nextPage > currentFilterPage;
    }
    return pages.length === 1 && Boolean(pages[0]!.trim());
  } catch {
    return false;
  }
}

type LinuxDoPinPages = { pages: Record<string, unknown>[]; observed: Set<string> };

async function readLinuxDoPinPages(
  options: LinuxDoOptions,
  { pages, observed }: LinuxDoPinPages,
  categoryMap: LinuxDoCategoryMap,
  category?: string
) {
  const signedIn = options.linuxDoAccess?.authenticated === true;
  const slug = signedIn && category ? categoryPinPath(category, categoryMap) : category;
  if (category && !slug) return false;
  const query = slug ? `in:pinned =category:${slug}` : 'in:pinned';
  for (let page = 0; isCurrentReader(options); page++) {
    // The signed-in activity list omits read pins. The pin index retains them and checks permissions.
    const data = await fetchLinuxDoJson<Record<string, unknown>>(
      signedIn ? '/filter.json' : linuxDoFeedPath('latest'),
      signedIn ? { q: query, ...(page ? { page } : {}) } : category ? { category } : undefined,
      options
    );
    if (!isCurrentReader(options) || !isRecord(data?.topic_list) || !Array.isArray(data.topic_list.topics))
      return false;
    pages.push(data);
    const previous = observed.size;
    for (const row of data.topic_list.topics) {
      if (!isRecord(row) || (typeof row.id !== 'number' && typeof row.id !== 'string')) return false;
      observed.add(String(row.id));
    }
    const more = data.topic_list.more_topics_url;
    if (!signedIn || more == null || more === '') return true;
    if (observed.size === previous || !hasValidLinuxDoPinContinuation(more, page)) return false;
  }
  return false;
}

function previousPublicPins(previous: readonly Topic[], observed: Set<string>, category?: string) {
  const candidates = new Map<string, Topic>();
  for (const pin of previous) {
    if (pin.source !== 'linuxdo' || !pin.pinned || pin.isPrivateMessage || pin.accessRequirement) continue;
    if (category && /^\d+$/.test(category) && pin.categoryId !== String(Number(category))) continue;
    if (!observed.has(pin.id)) candidates.set(pin.id, stripLinuxDoTopicReading(pin));
  }
  return candidates;
}

async function readLinuxDoFeedWindow({
  options,
  upstreamPage,
  filter,
  knownCategories,
  pinRead
}: {
  options: LinuxDoOptions & { category?: string; previousPins?: readonly Topic[] };
  upstreamPage: number;
  filter: DiscourseFeedFilter;
  knownCategories: LinuxDoCategoryMap;
  pinRead: 'none' | 'after-latest' | 'parallel';
}) {
  const { category, signal } = options;
  const signedIn = options.linuxDoAccess?.authenticated === true;
  const readingScope = linuxDoResponseReadingScope(options.linuxDoAccess);
  const timeout = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  // Finish optional work before the owning site deadline can discard a valid ordinary list.
  const siteDeadline = timeout > 0 ? Date.now() + timeout - 1 : Infinity;
  const pendingLatest = fetchLinuxDoJson<Record<string, unknown>>(
    linuxDoFeedPath(filter),
    linuxDoFeedParams(upstreamPage, category, filter),
    options
  );
  const pinController = pinRead === 'parallel' ? new AbortController() : undefined;
  const cancelPinRead = () => pinController?.abort();
  if (pinController) signal?.addEventListener('abort', cancelPinRead, { once: true });
  const index: LinuxDoPinPages = { pages: [], observed: new Set() };
  let previousPins = options.previousPins;
  const pinFailure = (error: unknown) => {
    const { kind, reason } = sourceErrorFromUnknown('linuxdo', error);
    if (kind !== 'ordinary') previousPins = undefined;
    if (isCurrentReader(options)) {
      if (kind === 'login-expired') options.linuxDoAccess?.onAccountFailure?.('http-401');
      else if (reason === 'account-recheck-required') options.linuxDoAccess?.onAccountFailure?.(reason);
    }
    return false;
  };
  const pendingPins = pinController
    ? readLinuxDoPinPages({ ...options, signal: pinController.signal }, index, knownCategories).catch(pinFailure)
    : undefined;

  try {
    const data = await pendingLatest;
    const topics = linuxDoFeedRows(data);
    const deadline = Math.min(siteDeadline, Date.now() + LATEST_PINS_TIMEOUT_MS);
    const readOptional = <T>(read: (child: AbortSignal) => Promise<T>) => {
      const timeoutMs = deadline - Date.now();
      return timeoutMs > 0
        ? withAbortableTimeout(read, { signal, timeoutMs })
        : Promise.reject<T>(new RequestTimeoutError());
    };
    // The main rows and pin index belong to one window, including when the optional catalog failed.
    let catalog: Promise<LinuxDoCategoryMap> | undefined;
    let catalogFailed = false;
    const window = {
      pinCategory: signedIn && pinRead === 'after-latest' ? category : undefined,
      readCatalog: () =>
        (catalog ??=
          pinRead === 'none'
            ? readCategoryMap(options)
            : readOptional((child) => readCategoryMap({ ...options, signal: child })).catch((error: unknown) => {
                catalogFailed = true;
                if (sourceErrorFromUnknown('linuxdo', error).kind !== 'ordinary') previousPins = undefined;
                throw error;
              }))
    };
    let categoryMap = await categoryMapForTopics(data, topics, options, knownCategories, window);
    const { byId, droppedCount } = normalizeLinuxDoFeedRows(
      topics,
      data,
      categoryMap,
      category,
      filter === 'latest' && signedIn,
      readingScope
    );
    let indexed: Topic[] = [];
    let indexIncomplete = false;
    if (pinRead !== 'none' && byId.size && !signal?.aborted) {
      const complete = await readOptional(
        (child) => pendingPins ?? readLinuxDoPinPages({ ...options, signal: child }, index, categoryMap, category)
      ).catch(pinFailure);
      cancelPinRead();
      if (!isCurrentReader(options)) throw new RequestCanceledError();
      indexIncomplete = !complete;
      for (const page of index.pages) {
        const scoped = linuxDoFeedRows(page).filter(
          (row) => isRecord(row) && isLinuxDoFeedPin(row, category, signedIn)
        );
        categoryMap = await categoryMapForTopics(page, scoped, options, categoryMap, window);
        const { byId: pins, droppedCount: invalid } = normalizeLinuxDoFeedRows(
          scoped,
          page,
          categoryMap,
          category,
          signedIn,
          readingScope
        );
        if (invalid) indexIncomplete = true;
        for (const pin of pins.values()) indexed.push(pin);
      }
      if (catalogFailed) indexIncomplete = true;
      if (index.pages.length > 1) indexed = mergeTopicsWithLinuxDoMetadata([], indexed);
    }
    if (!isCurrentReader(options)) throw new RequestCanceledError();
    const fallback =
      indexIncomplete && previousPins?.length ? previousPublicPins(previousPins, index.observed, category) : undefined;
    const rawMoreTopicsUrl = isRecord(data.topic_list) ? data.topic_list.more_topics_url : undefined;
    const continuation: LinuxDoUpstreamContinuation = topics.length
      ? parseLinuxDoUpstreamContinuation(rawMoreTopicsUrl, filter, category, upstreamPage - 1)
      : { kind: 'none' };
    return { continuation, categoryMap, byId, indexed, indexIncomplete, fallback, droppedCount };
  } finally {
    if (pinController) {
      cancelPinRead();
      signal?.removeEventListener('abort', cancelPinRead);
    }
  }
}

function legacyLinuxDoFeedPosition(page: number, limit: number): LinuxDoFeedCursorPosition {
  const safePage = Number.isSafeInteger(page) && page >= 1 ? page : 1;
  const start = (safePage - 1) * limit;
  return {
    page: Math.floor(start / LIST_PAGE_SIZE) + 1,
    offset: start % LIST_PAGE_SIZE
  };
}

function parseCursorStrings(value: unknown, items = new Set<string>()) {
  if (Array.isArray(value)) {
    for (const raw of value) {
      const item = typeof raw === 'string' ? raw.trim() : '';
      if (item) items.add(item);
    }
  }
  return items;
}

function parseCursorHistory(value: unknown) {
  const items = parseCursorStrings(value);
  return items.size > LINUXDO_FEED_HISTORY_LIMIT ? new Set([...items].slice(-LINUXDO_FEED_HISTORY_LIMIT)) : items;
}

function appendHistory(history: Set<string>, entry: string) {
  history.add(entry);
  if (history.size > LINUXDO_FEED_HISTORY_LIMIT) history.delete(history.values().next().value!);
}

function parseCursorAccessMap(value: unknown) {
  const map = new Map<string, AccessRequirement>();
  if (!isRecord(value)) return map;
  for (const [rawId, rawAccess] of Object.entries(value)) {
    const id = rawId.trim();
    if (!id || !isRecord(rawAccess)) continue;
    const type = rawAccess.type;
    const label = rawAccess.label;
    if ((type !== 'login' && type !== 'level' && type !== 'permission') || typeof label !== 'string') continue;
    const detail = typeof rawAccess.detail === 'string' ? rawAccess.detail : undefined;
    map.set(id, detail === undefined ? { type, label } : { type, label, detail });
  }
  return map;
}

function initialFeedCursor(position: LinuxDoFeedCursorPosition, origin: 'legacy' | 'restart'): LinuxDoFeedCursor {
  return {
    ...position,
    origin,
    seenIds: new Set(),
    pinIds: new Set(),
    pinnedIds: new Set(),
    accessById: new Map(),
    pageHistory: new Set()
  };
}

function linuxDoFeedCursorBinding(
  access: LinuxDoReadAuth | undefined,
  filter: DiscourseFeedFilter,
  category?: string
): LinuxDoFeedCursorBinding {
  const authenticated = access?.authenticated === true;
  const identity = authenticated
    ? access.identityKey?.trim() || access.readingScope?.trim() || 'authenticated'
    : 'anonymous';
  const session =
    access?.sessionEpoch !== undefined && Number.isSafeInteger(access.sessionEpoch)
      ? String(access.sessionEpoch)
      : access?.categoryCacheScope?.trim() ||
        access?.readingScope?.trim() ||
        (authenticated ? 'authenticated' : 'public');
  return {
    source: 'linuxdo',
    identity,
    session,
    filter: `${filter}:${category?.trim() || ''}`
  };
}

function cursorBindingMatches(raw: unknown, expected: LinuxDoFeedCursorBinding) {
  return (
    isRecord(raw) &&
    raw.source === expected.source &&
    raw.identity === expected.identity &&
    raw.session === expected.session &&
    raw.filter === expected.filter
  );
}

function computeLinuxDoPageFingerprint(topics: readonly Topic[]) {
  const sorted = topics.map((item) => item.id).sort();
  const ids = sorted.join(',');
  let hashA = 0x811c9dc5;
  let hashB = 0x9e3779b9;
  for (let index = 0; index < ids.length; index++) {
    const code = ids.charCodeAt(index);
    hashA = Math.imul(hashA ^ code, 0x01000193) >>> 0;
    hashB = Math.imul(hashB ^ (code + index), 0x85ebca6b) >>> 0;
  }
  return `${sorted.length}:${sorted[0] ?? ''}:${sorted.at(-1) ?? ''}:${hashA.toString(36)}:${hashB.toString(36)}`;
}

function decodeLinuxDoFeedCursor(
  cursor: string | null | undefined,
  page: number,
  limit: number,
  binding: LinuxDoFeedCursorBinding
): LinuxDoFeedCursor {
  const fallback = (legacyPage = page) => initialFeedCursor(legacyLinuxDoFeedPosition(legacyPage, limit), 'legacy');
  const trimmed = typeof cursor === 'string' ? cursor.trim() : '';
  if (!trimmed) return fallback();
  if (/^[1-9]\d*$/.test(trimmed)) {
    const legacyPage = Number(trimmed);
    return Number.isSafeInteger(legacyPage) ? fallback(legacyPage) : fallback();
  }
  try {
    const parsed: unknown = JSON.parse(decodeURIComponent(trimmed));
    if (!isRecord(parsed)) return fallback();
    if ('bind' in parsed && !cursorBindingMatches(parsed.bind, binding)) {
      return initialFeedCursor({ page: 1, offset: 0 }, 'restart');
    }
    const upstreamPage = parsed.page;
    if (typeof upstreamPage !== 'number' || !Number.isSafeInteger(upstreamPage) || upstreamPage < 1) {
      return fallback();
    }
    const offset =
      typeof parsed.offset === 'number' && Number.isSafeInteger(parsed.offset) && parsed.offset >= 0
        ? parsed.offset
        : 0;
    const firstId = typeof parsed.firstId === 'string' ? parsed.firstId.trim() : '';
    const pinIds = parseCursorStrings(parsed.pinIds);
    return {
      page: upstreamPage,
      offset,
      ...(firstId ? { firstId } : {}),
      origin: 'cursor',
      seenIds: parseCursorStrings(parsed.seenIds),
      pinIds,
      pinnedIds: parseCursorStrings(parsed.pinnedIds, new Set(pinIds)),
      accessById: parseCursorAccessMap(parsed.accessById),
      pageHistory: parseCursorHistory(parsed.pageHistory)
    };
  } catch {
    return fallback();
  }
}

function encodeLinuxDoFeedCursor(
  position: LinuxDoFeedCursorPosition,
  state: LinuxDoFeedCursorState,
  binding: LinuxDoFeedCursorBinding,
  limit: number
) {
  const maxSeen = Math.max(LINUXDO_FEED_CURSOR_SEEN_LIMIT, limit);
  const retainedSeenIds = Array.from(state.seenIds).slice(-maxSeen);
  const retainedPinIds = Array.from(state.pinIds).slice(-maxSeen);
  const retainedPinIdSet = new Set(retainedPinIds);
  const retainedIdSet = new Set([...retainedSeenIds, ...retainedPinIds]);
  const retainedPinnedIds = Array.from(state.pinnedIds).filter(
    (id) => retainedIdSet.has(id) && !retainedPinIdSet.has(id)
  );
  const retainedAccessEntries = Array.from(state.accessById.entries()).filter(([id]) => retainedIdSet.has(id));
  const retainedPageHistory = [...state.pageHistory];
  return encodeURIComponent(
    JSON.stringify({
      v: 2,
      bind: binding,
      page: position.page,
      offset: position.offset,
      ...(position.firstId ? { firstId: position.firstId } : {}),
      seenIds: retainedSeenIds,
      ...(retainedPinIds.length ? { pinIds: retainedPinIds } : {}),
      ...(retainedPinnedIds.length ? { pinnedIds: retainedPinnedIds } : {}),
      ...(retainedAccessEntries.length ? { accessById: Object.fromEntries(retainedAccessEntries) } : {}),
      ...(retainedPageHistory.length ? { pageHistory: retainedPageHistory } : {})
    })
  );
}

export async function getLinuxDoFeed(
  options: LinuxDoOptions & {
    aggregateHead?: boolean;
    /** Supplied only from the current account, session, filter and category's first page. */
    previousPins?: readonly Topic[];
    page?: number;
    limit?: number;
    category?: string;
    linuxDoFilter?: DiscourseFeedFilter;
  } = {}
): Promise<FeedResponse<string>> {
  const page =
    typeof options.page === 'number' && Number.isSafeInteger(options.page) && options.page >= 1 ? options.page : 1;
  const limit = options.limit || 30;
  const linuxDoFilter = options.linuxDoFilter || 'latest';
  const authenticated = options.linuxDoAccess?.authenticated === true;
  const cursorBinding = linuxDoFeedCursorBinding(options.linuxDoAccess, linuxDoFilter, options.category);
  const startCursor = decodeLinuxDoFeedCursor(options.cursor, page, limit, cursorBinding);
  const { seenIds, pinIds, pinnedIds, accessById, pageHistory } = startCursor;
  const initialKnownCount = seenIds.size + pinIds.size;
  const currentItems = new Map<string, Topic>();
  const topicUpdatesById = new Map<string, Topic>();
  let droppedCount = 0;
  let pins: Topic[] = [];
  let pinIndex: FeedResponse['pinIndex'];
  let fallbackPins: Map<string, Topic> | undefined;

  const alreadyListed = (topic: Topic) => seenIds.has(topic.id) || pinIds.has(topic.id);

  const resumeOffset = (topics: Topic[]) => {
    if (startCursor.offset <= initialKnownCount) return 0;
    // A moving page may contain old entries before the cursor anchor.
    const boundary = topics.findIndex(
      (topic) => topic.id === startCursor.firstId || (initialKnownCount > 0 && alreadyListed(topic))
    );
    return boundary >= 0 ? boundary : startCursor.offset;
  };

  const recordTopicMetadata = (topic: Topic) => {
    if (topic.pinned === true) pinnedIds.add(topic.id);
    if (topic.accessRequirement && shouldUpdateAccessRequirement(accessById.get(topic.id), topic.accessRequirement)) {
      accessById.set(topic.id, topic.accessRequirement);
    }
  };

  const recordTopicUpdate = (topic: Topic, firstLatest: boolean, isKnownCompletedPage: boolean) => {
    if (firstLatest && pinIds.has(topic.id)) return;
    const wasPinned = pinnedIds.has(topic.id);
    const candidate = options.aggregateHead && (topic.pinned || wasPinned) ? stripLinuxDoTopicReading(topic) : topic;
    const previousAccess = accessById.get(candidate.id);
    const gainedPin = !wasPinned && candidate.pinned === true;
    const updatedAccess = shouldUpdateAccessRequirement(previousAccess, candidate.accessRequirement);
    const candidateEvidence = readingEvidenceForTopic(candidate);
    const hasExplicitReadingObservation =
      authenticated &&
      !candidate.isPrivateMessage &&
      (candidate.reading?.lastReadPostNumber !== undefined ||
        Boolean(candidateEvidence?.requiresBackfillConfirmation) ||
        Boolean(candidateEvidence?.malformedReading) ||
        (!isKnownCompletedPage && Boolean(candidate.reading || candidateEvidence)));

    if (!gainedPin && !updatedAccess && !hasExplicitReadingObservation) return;
    if (gainedPin) pinnedIds.add(candidate.id);
    const nextAccess = updatedAccess ? candidate.accessRequirement : previousAccess;
    if (updatedAccess && candidate.accessRequirement) {
      accessById.set(candidate.id, candidate.accessRequirement);
    }
    const target = currentItems.has(candidate.id) ? currentItems : topicUpdatesById;
    const existing = target.get(candidate.id);
    if (existing) {
      target.set(candidate.id, applyFeedTopicUpdate(existing, candidate));
      return;
    }
    const updateTopic: Topic = {
      ...candidate,
      ...(wasPinned || candidate.pinned ? { pinned: true } : {}),
      ...(nextAccess ? { accessRequirement: nextAccess } : {})
    };
    setLinuxDoResponseReadingEvidence(updateTopic, candidateEvidence);
    topicUpdatesById.set(candidate.id, updateTopic);
  };

  let scan: LinuxDoFeedScan =
    0 < limit
      ? {
          kind: 'reading',
          page: startCursor.page,
          categories: new Map(),
          overlapPages: 0,
          invalidPages: 0
        }
      : { kind: 'ready' };

  while (scan.kind === 'reading') {
    if (options.signal?.aborted) throw new RequestCanceledError();
    const firstLatest =
      (page === 1 || startCursor.origin === 'restart') &&
      startCursor.origin !== 'cursor' &&
      scan.page === 1 &&
      linuxDoFilter === 'latest';
    const pinRead = firstLatest
      ? authenticated && page === 1 && !options.category
        ? 'parallel'
        : 'after-latest'
      : 'none';
    const {
      continuation: upstreamContinuation,
      categoryMap,
      byId,
      indexed,
      indexIncomplete,
      fallback,
      droppedCount: droppedInWindow
    } = await readLinuxDoFeedWindow({
      options,
      upstreamPage: scan.page,
      filter: linuxDoFilter,
      knownCategories: scan.categories,
      pinRead
    });
    if (indexIncomplete) {
      pinIndex = 'incomplete';
      fallbackPins = fallback;
    }
    // A later upstream window may contain a new restriction or an explicit unpin.
    if (fallbackPins?.size) {
      for (const [id, pin] of fallbackPins) {
        if (byId.has(id) || (pin.categoryId && categoryMap.get(pin.categoryId)?.accessRequirement))
          fallbackPins.delete(id);
      }
    }
    droppedCount += droppedInWindow;
    const pageUnique = [...byId.values()];
    if (firstLatest && indexed.length && !options.signal?.aborted) {
      pins = indexed.map((pin) => {
        const latest = byId.get(pin.id);
        return latest ? applyFeedTopicUpdate(latest, pin) : pin;
      });
      for (const pin of pins) {
        pinIds.add(pin.id);
        recordTopicMetadata(pin);
      }
    }

    const upstreamHasNext = upstreamContinuation.kind === 'advances';

    // A completed page can outlive the bounded set of seen topic IDs.
    const isResumingPartialStartPage = scan.page === startCursor.page && startCursor.offset > 0;
    const fullPageFingerprint = pageUnique.length > 0 ? computeLinuxDoPageFingerprint(pageUnique) : null;
    const isKnownCompletedPage =
      !isResumingPartialStartPage && fullPageFingerprint !== null && pageHistory.has(fullPageFingerprint);

    const sliceStart = scan.page === startCursor.page ? resumeOffset(pageUnique) : 0;
    const remaining = limit - currentItems.size;
    const fresh: Topic[] = [];
    for (let index = 0; index < sliceStart && index < pageUnique.length; index++) {
      const topic = pageUnique[index]!;
      if (alreadyListed(topic)) recordTopicUpdate(topic, firstLatest, isKnownCompletedPage);
    }
    let overflow: LinuxDoFeedCursorPosition | undefined;
    for (let index = sliceStart; index < pageUnique.length; index++) {
      const topic = pageUnique[index]!;
      if (isKnownCompletedPage || alreadyListed(topic) || (options.aggregateHead && topic.pinned)) {
        recordTopicUpdate(topic, firstLatest, isKnownCompletedPage);
      } else if (fresh.length === remaining) {
        overflow = { page: scan.page, offset: index, firstId: topic.id };
        break;
      } else if (fresh.length < remaining) {
        fresh.push(topic);
      }
    }
    // Cursor order matters. Apply updates to known IDs before recording fresh metadata and hidden pins.
    for (const topic of fresh) {
      currentItems.set(topic.id, topic);
      seenIds.add(topic.id);
      recordTopicMetadata(topic);
    }
    const consumedEnd = overflow?.offset ?? pageUnique.length;
    for (let index = sliceStart; index < consumedEnd; index++) seenIds.add(pageUnique[index]!.id);

    if (!overflow && fullPageFingerprint && !isKnownCompletedPage) {
      appendHistory(pageHistory, fullPageFingerprint);
    }

    const hasDisplayableNewItems = fresh.length > 0;
    const nextInvalidPages = pageUnique.length === 0 ? scan.invalidPages + 1 : 0;
    const nextOverlapPages = hasDisplayableNewItems ? 0 : scan.overlapPages + 1;

    // Aggregate head returns the first usable upstream page after removing pins and duplicates.
    if (currentItems.size >= limit || (options.aggregateHead && hasDisplayableNewItems)) {
      const nextPosition =
        overflow ?? (upstreamHasNext ? { page: upstreamContinuation.nextPage, offset: 0 } : undefined);
      scan = { kind: 'ready', nextPosition };
    } else if (
      !upstreamHasNext ||
      (upstreamContinuation.explicitPage === undefined && nextInvalidPages >= LINUXDO_FEED_MAX_STALLED_PAGES)
    ) {
      scan = { kind: 'ready' };
    } else if (nextOverlapPages >= LINUXDO_FEED_MAX_OVERLAP_PAGES) {
      scan = {
        kind: 'ready',
        manualContinuation: true,
        nextPosition: { page: upstreamContinuation.nextPage, offset: 0 }
      };
    } else {
      scan = {
        kind: 'reading',
        page: upstreamContinuation.nextPage,
        categories: categoryMap,
        overlapPages: nextOverlapPages,
        invalidPages: nextInvalidPages
      };
    }
  }

  for (const pin of fallbackPins?.values() ?? []) {
    if (alreadyListed(pin)) continue;
    pins.push(pin);
    pinIds.add(pin.id);
    recordTopicMetadata(pin);
  }
  const items = [...pins, ...currentItems.values()];
  for (let index = 0; topicUpdatesById.size && index < items.length; index++) {
    const item = items[index]!;
    const update = topicUpdatesById.get(item.id);
    if (update) {
      items[index] = applyFeedTopicUpdate(item, update);
      topicUpdatesById.delete(item.id);
    }
  }
  const topicUpdates = topicUpdatesById.size ? [...topicUpdatesById.values()] : undefined;
  const hasMore = Boolean(scan.nextPosition);
  const nextCursor = scan.nextPosition
    ? encodeLinuxDoFeedCursor(scan.nextPosition, startCursor, cursorBinding, limit)
    : null;
  const result: FeedResponse<string> = {
    items,
    ...(pinIndex && { pinIndex }),
    ...(topicUpdates ? { topicUpdates } : {}),
    errors: {},
    hasMore,
    ...(scan.manualContinuation ? { manualContinuation: true } : {}),
    nextPage: hasMore ? page + 1 : null,
    nextCursor
  };
  return annotateSourceDiagnosticSummary(result, {
    parserVariant: 'discourse-feed',
    candidateCount: result.items.length + droppedCount,
    validCount: result.items.length,
    droppedCount,
    isExpectedEmpty:
      result.items.length === 0 && droppedCount === 0 && (page > 1 || Boolean(options.category) || hasMore),
    isParseEmpty: page === 1 && !options.category && !hasMore && result.items.length === 0 && droppedCount === 0,
    hasRepeatedCursor: Boolean(nextCursor && nextCursor === options.cursor)
  });
}
